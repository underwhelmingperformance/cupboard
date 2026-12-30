import { withReadAuthentication } from '@cupboard/nix';
import {
	ReadRefusalError,
	ReadResponseInvalidError,
	type ReadRpc,
	readRpc,
	type ReadRpcOptions,
	type ReuseViewReadRpc,
	reuseViewReadRpc
} from '@cupboard/nix/read-rpc';
import {
	cacheUrl,
	parseTenantCacheUrl,
	reuseViewUrl
} from '@cupboard/nix-store/cache-url';
import {
	type CacheScope,
	type StorePathHash,
	type StorePathString
} from '@cupboard/nix-store/scalars';
import { StorePath } from '@cupboard/nix-store/store-path';
import { canonicalHref } from '@cupboard/nix-store/url';
import {
	cacheAvailabilityMaxPaths,
	reuseViewAvailabilityMaxPaths
} from '@cupboard/protocol/cache-availability';
import { basicAuthHeader, type BasicCredential } from '@cupboard/shared/http';
import { keepAliveFetch } from '@cupboard/shared/keep-alive-fetch';
import { lookupInPages, type ProbeFetchOptions } from '@cupboard/shared/paging';
import { loggedUrl } from '@cupboard/shared/retry';
import { StatusCodes } from 'http-status-codes';

import type { CacheTarget } from '../cache-target.ts';

import type {
	DestinationProbes,
	ReuseSource
} from './availability-partition.ts';
import {
	BaseCacheInvalidError,
	DestinationProbeResponseError,
	PrivateViewReadRefusedError,
	ReferenceCacheSourceInvalidError
} from './destination-probe-errors.ts';

const readRefusalStatuses: ReadonlySet<number> = new Set([
	StatusCodes.UNAUTHORIZED,
	StatusCodes.FORBIDDEN
]);
const notFoundStatus: number = StatusCodes.NOT_FOUND;
const maximumConcurrentProbes = 4;
const maximumProbeResponseBytes = 16 * 1024 * 1024;

export interface DestinationProbeOptions {
	readonly paths: readonly StorePathString[];
	readonly credentials?: BasicCredential;
	readonly fetcher?: typeof fetch;
	readonly signal?: AbortSignal;
	/**
	The deadline timer and backoff random source of each request.
	*/
	readonly probe?: ProbeFetchOptions;
}

export function destinationServedPaths(
	options: DestinationProbeOptions & {
		readonly baseUrl: URL;
		readonly cache: CacheScope;
	}
): Promise<ReadonlySet<StorePathString>> {
	return availablePathsAt(
		cacheUrl(options.baseUrl, options.cache),
		readRpc,
		{
			...options,
			fetcher: withReadAuthentication(options.fetcher ?? keepAliveFetch, {
				tenantUrl: options.baseUrl
			})
		},
		cacheAvailabilityMaxPaths
	);
}

/**
Returns the paths that a reference source or base cache serves. A cache that
does not exist yet serves no paths, so a 404 gives an empty set.
*/
export async function sourceServedPaths(
	options: DestinationProbeOptions & {
		readonly baseUrl: URL;
		readonly cache: CacheScope;
	}
): Promise<ReadonlySet<StorePathString>> {
	try {
		return await destinationServedPaths(options);
	} catch (error) {
		if (
			error instanceof DestinationProbeResponseError &&
			error.status === notFoundStatus
		) {
			return new Set();
		}

		throw error;
	}
}

/**
Reuse-view results permit publication by reference; they do not show that the
destination cache serves or retains a path.
*/
export async function viewServedPaths(
	options: DestinationProbeOptions & {
		readonly baseUrl: URL;
		readonly view: string;
	}
): Promise<ReadonlySet<StorePathString>> {
	try {
		return await availablePathsAt(
			reuseViewUrl(options.baseUrl, options.view.trim()),
			reuseViewReadRpc,
			{
				...options,
				fetcher: withReadAuthentication(options.fetcher ?? keepAliveFetch, {
					tenantUrl: options.baseUrl
				})
			},
			reuseViewAvailabilityMaxPaths
		);
	} catch (error) {
		if (
			error instanceof DestinationProbeResponseError &&
			readRefusalStatuses.has(error.status)
		) {
			throw new PrivateViewReadRefusedError(error.url, error.status);
		}
		throw error;
	}
}

export interface TenantProbeOptions {
	readonly baseUrl: URL;
	readonly cache: CacheScope;
	readonly view?: string;
	readonly referenceSource?: ReuseSource;
	/**
	The cache that every consumer of the destination also reads.
	*/
	readonly baseCache?: CacheScope;
	/**
	The credential for reads of the destination cache.
	*/
	readonly credentials?: BasicCredential;
	/**
	The credential for reads of the view, reference source or base cache.
	Without it, those reads send no credential, because the destination's
	credential is for a different cache.
	*/
	readonly viewCredentials?: BasicCredential;
	readonly fetcher?: typeof fetch;
	/**
	The deadline timer and backoff random source of each request.
	*/
	readonly probe?: ProbeFetchOptions;
}

export function tenantProbesFor(
	options: TenantProbeOptions
): DestinationProbes {
	if (
		options.referenceSource !== undefined &&
		options.view !== undefined &&
		options.view.trim() !== ''
	) {
		throw new ReferenceCacheSourceInvalidError();
	}

	const shared = {
		baseUrl: options.baseUrl,
		...(options.credentials !== undefined && {
			credentials: options.credentials
		}),
		...(options.fetcher !== undefined && { fetcher: options.fetcher }),
		...(options.probe !== undefined && { probe: options.probe })
	};
	const source =
		options.referenceSource ??
		(options.view === undefined
			? undefined
			: { kind: 'view' as const, view: options.view });

	const reference = {
		baseUrl: options.baseUrl,
		...(options.viewCredentials !== undefined && {
			credentials: options.viewCredentials
		}),
		...(options.fetcher !== undefined && { fetcher: options.fetcher }),
		...(options.probe !== undefined && { probe: options.probe })
	};
	const { baseCache } = options;

	return {
		destinationServed: (paths) =>
			destinationServedPaths({ ...shared, paths, cache: options.cache }),
		baseServed: (paths) =>
			baseCache === undefined
				? Promise.resolve(new Set())
				: sourceServedPaths({ ...reference, paths, cache: baseCache }),
		viewServed: async (paths) => {
			if (source === undefined) {
				return new Set();
			}

			if (source.kind === 'view') {
				return viewServedPaths({ ...reference, paths, view: source.view });
			}

			return sourceServedPaths({ ...reference, paths, cache: source.cache });
		}
	};
}

export function cacheReferenceSource(
	baseUrl: URL,
	referenceUrl: URL
): ReuseSource {
	const target = parseTenantCacheUrl(referenceUrl);
	if (canonicalHref(target.tenantUrl) !== canonicalHref(baseUrl)) {
		throw new ReferenceCacheSourceInvalidError();
	}
	return { kind: 'cache', cache: target.cache };
}

/**
Returns the scope of a base cache. The base cache must belong to the
destination's tenant and differ from the destination.
*/
export function baseCacheScope(destination: CacheTarget, url: URL): CacheScope {
	const target = parseTenantCacheUrl(url);
	const isSameTenant =
		canonicalHref(target.tenantUrl) === canonicalHref(destination.tenantUrl);
	const isDestination =
		canonicalHref(cacheUrl(target.tenantUrl, target.cache)) ===
		canonicalHref(cacheUrl(destination.tenantUrl, destination.cache));

	if (!isSameTenant || isDestination) {
		throw new BaseCacheInvalidError(url);
	}

	return target.cache;
}

// Cache indexes paths by their hash component. Send one request per distinct
// hash and apply its result to every path in that group.
function pathsByStorePathHash(
	paths: readonly StorePathString[]
): ReadonlyMap<StorePathHash, readonly StorePathString[]> {
	const grouped = new Map<StorePathHash, StorePathString[]>();
	const uniquePaths = new Set(paths);

	for (const storePath of uniquePaths) {
		const hash = StorePath.hash(storePath);
		const matching = grouped.get(hash) ?? [];
		matching.push(storePath);
		grouped.set(hash, matching);
	}

	return grouped;
}

// Creates the client for the probes at a cache URL or at a view URL.
type AvailabilityClient = (
	url: URL,
	options: ReadRpcOptions
) => { readonly missingPaths: MissingPaths };

async function availablePathsAt(
	probeUrl: URL,
	client: AvailabilityClient,
	options: DestinationProbeOptions,
	maximumBatchSize: number
): Promise<Set<StorePathString>> {
	const pathsByHash = pathsByStorePathHash(options.paths);

	if (pathsByHash.size === 0) {
		return new Set();
	}

	const hashes = pathsByHash.keys().toArray();
	const url = new URL(canonicalHref(probeUrl));
	const rpcOptions = {
		fetcher: options.fetcher ?? keepAliveFetch,
		...(options.credentials !== undefined && {
			headers: basicAuthHeader(options.credentials)
		}),
		maximumResponseBytes: maximumProbeResponseBytes,
		description: `destination availability response from ${url.href}`
	};
	const { missingPaths } = client(url, rpcOptions);
	const target = `${url.href}/api/v1/missing-paths`;
	const availability = await lookupInPages(hashes, {
		pageSize: maximumBatchSize,
		concurrency: maximumConcurrentProbes,
		deadline: {
			target: { url: loggedUrl(target) },
			replaySafety: 'replay-safe',
			...(options.signal !== undefined && { signal: options.signal }),
			...options.probe
		},
		request: async (batch, signal) => {
			const missing = new Set(
				await queryMissingStorePathHashes(missingPaths, target, batch, signal)
			);
			return batch.map((hash) => (missing.has(hash) ? 'missing' : 'available'));
		}
	});
	const available = new Set<StorePathString>();

	for (const [index, matchingPaths] of pathsByHash
		.values()
		.toArray()
		.entries()) {
		if (availability[index] !== 'available') {
			continue;
		}

		for (const storePath of matchingPaths) {
			available.add(storePath);
		}
	}

	return available;
}

type MissingPaths = ReadRpc['missingPaths'] | ReuseViewReadRpc['missingPaths'];

async function queryMissingStorePathHashes(
	missingPaths: MissingPaths,
	target: string,
	storePathHashes: readonly StorePathHash[],
	signal: AbortSignal
): Promise<readonly StorePathHash[]> {
	try {
		const answer = await missingPaths(
			{ storePathHashes: [...storePathHashes] },
			{ signal }
		);

		return answer.missingStorePathHashes;
	} catch (error) {
		if (
			error instanceof ReadRefusalError ||
			error instanceof ReadResponseInvalidError
		) {
			throw new DestinationProbeResponseError(target, error.status, error);
		}

		throw error;
	}
}
