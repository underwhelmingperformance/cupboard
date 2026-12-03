import { type Logger } from '@cupboard/logger';
import { NarInfo } from '@cupboard/nix-store/narinfo';
import {
	type StorePathString,
	type TenantId
} from '@cupboard/nix-store/scalars';
import { StorePath } from '@cupboard/nix-store/store-path';
import {
	type CacheMetadataEntry,
	cacheMetadataMaxNarInfoBytes
} from '@cupboard/protocol/cache-metadata';
import { type DrizzleD1Database } from 'drizzle-orm/d1';

import { isNarInfoObjectOfCommit } from '../blob/narinfo-object-metadata.ts';
import * as d1Schema from '../db/d1-schema.ts';
import { logGroupRefusal } from '../db/transient.ts';
import { requireSubrequestsFor } from '../do/subrequest-slice.ts';
import {
	MetadataNarInfoInvalidError,
	MetadataNarInfoTooLargeError,
	SharedFactsUnavailableError
} from '../errors.ts';
import { boundedBody, type KeepAlive } from '../http/bounded-body.ts';
import { narInfoObjectKey, type R2ObjectKey } from '../http/http.ts';
import { remainingReadBudgetMs } from '../http/read-deadline.ts';

import { readFoundInGroups } from './found-reads.ts';
import {
	authorisedNarInfoVersions,
	type CacheNarInfoVersion,
	currentNarInfoVersion,
	type ReadScope
} from './read.ts';

const utf8 = new TextEncoder();

/**
Serialises a complete narinfo only when its full store path matches the
requested path. The per-narinfo bound applies before JSON encoding.
*/
export function renderCacheMetadataEntry(
	storePath: StorePathString,
	metadata: NarInfo | string | undefined
): CacheMetadataEntry {
	if (metadata === undefined) {
		return { storePath, status: 'missing' };
	}

	let narInfo: NarInfo;
	let narinfo: string;

	try {
		narInfo =
			typeof metadata === 'string' ? NarInfo.parseStored(metadata) : metadata;
		narinfo = narInfo.render();
	} catch (error) {
		throw new MetadataNarInfoInvalidError(storePath, error);
	}

	if (narInfo.storePath.value !== storePath) {
		throw new MetadataNarInfoInvalidError(
			storePath,
			new Error(
				`The narinfo describes ${narInfo.storePath.value}, not the requested store path`
			)
		);
	}

	if (utf8.encode(narinfo).byteLength > cacheMetadataMaxNarInfoBytes) {
		throw new MetadataNarInfoTooLargeError(
			storePath,
			cacheMetadataMaxNarInfoBytes
		);
	}

	return { storePath, status: 'found', narinfo };
}

async function sharedRead<T>(read: () => Promise<T>): Promise<T> {
	try {
		return await read();
	} catch (error) {
		throw new SharedFactsUnavailableError(error);
	}
}

async function boundedNarInfoText(
	object: R2ObjectBody,
	key: R2ObjectKey,
	storePath: StorePathString,
	keepAlive: KeepAlive
): Promise<string> {
	if (object.size > cacheMetadataMaxNarInfoBytes) {
		await sharedRead(() => object.body.cancel());
		throw new MetadataNarInfoTooLargeError(
			storePath,
			cacheMetadataMaxNarInfoBytes
		);
	}

	const bytes = await sharedRead(async () =>
		new Response(
			boundedBody(
				object.body,
				object.size,
				remainingReadBudgetMs(),
				{
					operation: 'path-info.body',
					objectKey: key,
					reader: { kind: 'server' }
				},
				keepAlive
			)
		).arrayBuffer()
	);

	try {
		return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(
			bytes
		);
	} catch (error) {
		throw new MetadataNarInfoInvalidError(storePath, error);
	}
}

/**
Reads the current committed narinfos in request order. Each group reads at
most six bounded R2 bodies before yielding its entries, so a caller can stop
after a response prefix without retaining every requested narinfo. Each body
ends at the current read's deadline.

When reads of a group fail, the function logs one refusal record for the
group, using `logger`, and throws the first failure.
*/
export async function* readCacheMetadata(
	logger: Logger,
	blobs: R2Bucket,
	database: DrizzleD1Database<typeof d1Schema>,
	tenant: TenantId,
	cache: ReadScope,
	storePaths: readonly StorePathString[],
	keepAlive: KeepAlive
): AsyncGenerator<CacheMetadataEntry> {
	const versions = await authorisedNarInfoVersions(
		database,
		tenant,
		cache.scope,
		storePaths.map((storePath) => StorePath.hash(storePath)),
		logger
	);
	const readEntry = async (
		storePath: StorePathString,
		current: CacheNarInfoVersion
	): Promise<CacheMetadataEntry> => {
		const hash = StorePath.hash(storePath);
		const key = narInfoObjectKey(tenant, hash, cache.scope, cache.generation);
		const object = await sharedRead(() => blobs.get(key));

		if (object === null) {
			return { storePath, status: 'missing' };
		}

		if (!isNarInfoObjectOfCommit(object, current)) {
			await sharedRead(() => object.body.cancel());
			return { storePath, status: 'missing' };
		}

		const text = await boundedNarInfoText(object, key, storePath, keepAlive);
		let narInfo: NarInfo;

		try {
			narInfo = NarInfo.parseStored(text);
		} catch (error) {
			throw new MetadataNarInfoInvalidError(storePath, error);
		}

		if (narInfo.narHash.toString() !== current.narHash) {
			throw new MetadataNarInfoInvalidError(
				storePath,
				new Error('The narinfo body disagrees with its committed NAR hash')
			);
		}

		return renderCacheMetadataEntry(storePath, narInfo);
	};

	yield* readFoundInGroups(storePaths, {
		version: (storePath) =>
			currentNarInfoVersion(
				versions,
				StorePath.hash(storePath),
				cache.generation
			),
		missing: (storePath) => ({ storePath, status: 'missing' }),
		read: readEntry,
		beforeGroup: (paths) => {
			requireSubrequestsFor(paths.length, 'cache metadata probe');
		},
		refusal: (failure) =>
			logGroupRefusal(logger, tenant, 'narinfo-object-read', failure)
	});
}
