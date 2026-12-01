import { type StorePathString } from '@cupboard/nix-store/scalars';
import {
	type CacheMetadataEntry,
	cacheMetadataMaxNarInfoBytes,
	cacheMetadataMaxResponseBytes,
	type CacheMetadataResponse
} from '@cupboard/protocol/cache-metadata';

import {
	MetadataNarInfoInvalidError,
	MetadataNarInfoTooLargeError
} from '../errors.ts';

const utf8 = new TextEncoder();

/**
Builds the metadata page for `requested` from the entries of `source`, in
request order. The page ends early, with `nextIndex`, before an entry that
would take the response over its byte limit.
*/
export async function cacheMetadataPage(
	scopeVersion: string,
	requested: readonly StorePathString[],
	source: AsyncIterable<CacheMetadataEntry> | Iterable<CacheMetadataEntry>,
	onPage?: (page: CacheMetadataResponse) => void
): Promise<CacheMetadataResponse> {
	const entries: CacheMetadataEntry[] = [];
	let isPartial = false;
	let bytes = utf8.encode(
		JSON.stringify({ scopeVersion, entries: [] })
	).byteLength;
	for await (const entry of source) {
		if (entry.storePath !== requested[entries.length]) {
			throw new MetadataNarInfoInvalidError(
				requested[entries.length],
				new Error(
					'The metadata entries do not match the requested store paths in order'
				)
			);
		}
		if (
			entry.status === 'found' &&
			utf8.encode(entry.narinfo).byteLength > cacheMetadataMaxNarInfoBytes
		) {
			throw new MetadataNarInfoTooLargeError(
				entry.storePath,
				cacheMetadataMaxNarInfoBytes
			);
		}
		const entryBytes =
			utf8.encode(JSON.stringify(entry)).byteLength +
			(entries.length > 0 ? 1 : 0);
		const continuationBytes = utf8.encode(
			`,"nextIndex":${String(entries.length + 1)}`
		).byteLength;
		if (
			bytes + entryBytes + continuationBytes >
			cacheMetadataMaxResponseBytes
		) {
			if (entries.length === 0) {
				throw new MetadataNarInfoTooLargeError(
					entry.storePath,
					cacheMetadataMaxResponseBytes
				);
			}
			isPartial = true;
			break;
		}
		entries.push(entry);
		bytes += entryBytes;
	}
	const unprocessed = requested[entries.length];
	if (!isPartial && unprocessed !== undefined) {
		throw new MetadataNarInfoInvalidError(
			unprocessed,
			new Error(
				'The metadata source ended before every requested store path was processed'
			)
		);
	}
	const response: CacheMetadataResponse = {
		scopeVersion,
		entries,
		...(isPartial && { nextIndex: entries.length })
	};
	onPage?.(response);
	return response;
}
