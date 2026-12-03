import { type StorePathHash } from '@cupboard/nix-store/scalars';
import {
	type AttestationInfoEntry,
	attestationInfoMaxListBytes,
	attestationInfoMaxResponseBytes,
	type AttestationInfoRequest,
	type AttestationInfoResponse,
	attestationListSchema
} from '@cupboard/protocol/attestations';
import {
	attestationListInvalidErrorCode,
	attestationListTooLargeErrorCode,
	readScopeChangedErrorCode
} from '@cupboard/protocol/contract';
import { chunk } from '@cupboard/shared/collections';
import { mapWithConcurrency } from '@cupboard/shared/concurrency';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { type Context } from 'hono';

import * as d1Schema from '../db/d1-schema.ts';
import { logGroupRefusal } from '../db/transient.ts';
import { maxOutgoingConnections } from '../do/bulk.ts';
import {
	AttestationInfoHttpError,
	SharedFactsUnavailableError
} from '../errors.ts';
import {
	boundedBody,
	cancelUnread,
	keepAliveIn
} from '../http/bounded-body.ts';
import { attestationListObjectKey } from '../http/http.ts';
import { remainingReadBudgetMs } from '../http/read-deadline.ts';
import { isListOfCommittedGeneration } from '../read/attestation-generation.ts';
import { authorisedNarInfoVersions } from '../read/read.ts';

import { type WorkerHonoEnv } from './hono-env.ts';
import {
	cacheReadScopeVersion,
	revalidateCacheReadAuthority,
	revalidateCacheReadScope
} from './read-scope.ts';

function scopeChanged(): AttestationInfoHttpError {
	return new AttestationInfoHttpError(
		readScopeChangedErrorCode,
		'The cache changed during attestation discovery. Refresh the discovery page before retrying.'
	);
}

async function* entriesFor(
	context: Context<WorkerHonoEnv>,
	request: AttestationInfoRequest
): AsyncGenerator<AttestationInfoEntry> {
	const scope = context.get('readScope');
	const tenant = context.get('tenant');
	const versions = await authorisedNarInfoVersions(
		drizzleD1(context.env.CUPBOARD_DB, { schema: d1Schema }),
		tenant,
		scope.scope,
		request.storePathHashes,
		context.get('logger')
	);
	for (const group of chunk(request.storePathHashes, maxOutgoingConnections)) {
		let entries: AttestationInfoEntry[];
		try {
			entries = await mapWithConcurrency(
				group,
				maxOutgoingConnections,
				async (hash): Promise<AttestationInfoEntry> => {
					const version = versions.get(hash);
					if (version === undefined) {
						return { storePathHash: hash, status: 'missing' };
					}
					const key = attestationListObjectKey(
						tenant,
						hash,
						scope.scope,
						version.cacheGeneration
					);
					let object: R2ObjectBody | null;
					try {
						object = await context.env.BLOBS.get(key);
					} catch (error) {
						throw new SharedFactsUnavailableError(error);
					}
					const found = {
						storePathHash: hash,
						status: 'found',
						narHash: version.narHash
					} as const;
					if (object === null) {
						return { ...found, attestations: [] };
					}
					if (!isListOfCommittedGeneration(object, scope, version.generation)) {
						await object.body.cancel();
						return { ...found, attestations: [] };
					}
					if (object.size > attestationInfoMaxListBytes) {
						await cancelUnread(object.body);
						throw new AttestationInfoHttpError(
							attestationListTooLargeErrorCode,
							'The attestation list exceeds 1 MiB.',
							hash
						);
					}
					let bytes: ArrayBuffer;
					try {
						bytes = await new Response(
							boundedBody(
								object.body,
								object.size,
								remainingReadBudgetMs(),
								{
									operation: 'attestation-info.body',
									objectKey: key,
									reader: { kind: 'server' }
								},
								keepAliveIn(context.executionCtx)
							)
						).arrayBuffer();
					} catch (error) {
						throw new SharedFactsUnavailableError(error);
					}
					let value: unknown;
					try {
						value = JSON.parse(
							new TextDecoder('utf-8', {
								fatal: true,
								ignoreBOM: false
							}).decode(bytes)
						);
					} catch (error) {
						throw new AttestationInfoHttpError(
							attestationListInvalidErrorCode,
							'The cache returned an invalid attestation list.',
							hash,
							error
						);
					}
					const list = attestationListSchema.safeParse(value);
					if (!list.success) {
						throw new AttestationInfoHttpError(
							attestationListInvalidErrorCode,
							'The cache returned an invalid attestation list.',
							hash,
							list.error
						);
					}
					return {
						...found,
						attestations: list.data.attestations.filter(
							(descriptor) =>
								request.predicateTypes === undefined ||
								request.predicateTypes.includes(descriptor.predicateType)
						)
					};
				}
			);
		} catch (error) {
			const refusal: unknown = logGroupRefusal(
				context.get('logger'),
				tenant,
				'attestation-list-read',
				error
			);
			throw refusal;
		}
		yield* entries;
	}
}

async function attestationPage(
	version: string,
	requested: readonly StorePathHash[],
	source: AsyncIterable<AttestationInfoEntry> | Iterable<AttestationInfoEntry>
): Promise<AttestationInfoResponse> {
	const entries: AttestationInfoEntry[] = [];
	const utf8 = new TextEncoder();
	let bytes = utf8.encode(
		JSON.stringify({ scopeVersion: version, entries: [] })
	).byteLength;
	for await (const entry of source) {
		const entryBytes =
			utf8.encode(JSON.stringify(entry)).byteLength +
			(entries.length > 0 ? 1 : 0);
		const continuationBytes = utf8.encode(
			`,"nextIndex":${String(entries.length + 1)}`
		).byteLength;
		if (
			bytes + entryBytes + continuationBytes >
			attestationInfoMaxResponseBytes
		) {
			break;
		}
		entries.push(entry);
		bytes += entryBytes;
	}
	return {
		scopeVersion: version,
		entries,
		...(entries.length < requested.length && { nextIndex: entries.length })
	};
}

export async function answerAttestationInfo(
	context: Context<WorkerHonoEnv>,
	request: AttestationInfoRequest
): Promise<AttestationInfoResponse> {
	const version = cacheReadScopeVersion(context);
	if (
		request.expectedScopeVersion !== undefined &&
		request.expectedScopeVersion !== version
	) {
		throw scopeChanged();
	}
	const source = context.get('isCacheDeleted')
		? request.storePathHashes.map((storePathHash): AttestationInfoEntry => ({
				storePathHash,
				status: 'missing'
			}))
		: entriesFor(context, request);
	const page = await attestationPage(version, request.storePathHashes, source);
	await revalidateCacheReadScope(context, version, scopeChanged());
	await revalidateCacheReadAuthority(context);
	return page;
}
