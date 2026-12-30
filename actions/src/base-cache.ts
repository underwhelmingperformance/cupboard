import { type ServedPathsLookup } from '@cupboard/nix';
import { parseTenantCacheUrl } from '@cupboard/nix-store/cache-url';
import { type StorePathString } from '@cupboard/nix-store/scalars';
import { canonicalHref } from '@cupboard/nix-store/url';
import { type AccessKeySecret } from '@cupboard/protocol/access-keys';
import { StatusCodes } from 'http-status-codes';

import { type inspectCommandOptions } from './cupboard-run.ts';
import {
	BaseCacheInvalidError,
	CacheAvailabilityQueryError
} from './errors.ts';
import { basicCredentialForAccessKey, provided } from './options.ts';
import { availableCachePaths } from './publish-plan.ts';

const notFoundStatus: number = StatusCodes.NOT_FOUND;

type PublicationScope = 'none' | 'outputs' | 'built' | 'closure';

/**
Returns the canonical URL of the base cache, or `undefined` when the run does
not use one. A `closure` publication copies complete closures into the
destination, so it ignores the base cache.

@throws BaseCacheInvalidError when `value` is not a cache of the tenant.
*/
export function tenantBaseCache(
	value: string | undefined,
	tenantUrl: URL,
	publish: PublicationScope
): string | undefined {
	const baseCache = provided(value);

	if (
		baseCache === undefined ||
		(publish !== 'outputs' && publish !== 'built')
	) {
		return undefined;
	}

	let url: URL;
	let baseTenantUrl: URL;

	try {
		url = new URL(baseCache);
		baseTenantUrl = parseTenantCacheUrl(url).tenantUrl;
	} catch (error) {
		throw new BaseCacheInvalidError(error);
	}

	if (canonicalHref(baseTenantUrl) !== canonicalHref(tenantUrl)) {
		throw new BaseCacheInvalidError();
	}

	return canonicalHref(url);
}

/**
Returns the base cache of a run that publishes to the cache at `destination`,
as `tenantBaseCache` does.

@throws BaseCacheInvalidError also when `value` is the destination.
*/
export function resolveBaseCache(
	value: string | undefined,
	destination: URL,
	publish: PublicationScope
): string | undefined {
	const baseCache = tenantBaseCache(
		value,
		parseTenantCacheUrl(destination).tenantUrl,
		publish
	);

	if (baseCache === canonicalHref(destination)) {
		throw new BaseCacheInvalidError();
	}

	return baseCache;
}

/**
Whether the installed cupboard accepts `--base-cache`. `resolve-cupboard` can
select an earlier release, which copies the paths of the reference source into
the destination.
*/
export async function hasBaseCacheSupport(
	inspect: typeof inspectCommandOptions,
	cupboardPath: string,
	signal: AbortSignal | undefined
): Promise<boolean> {
	const options = await inspect(cupboardPath, ['plan', 'cohort'], signal);

	return options.has('--base-cache');
}

/**
Returns the paths that the cache at `source` serves. A cache that does not
exist yet responds with 404 and serves no paths. Any other failure is an error.
*/
export async function sourceServedPaths(
	source: string,
	paths: readonly StorePathString[],
	options: {
		readonly accessKey: AccessKeySecret | '';
		readonly fetcher?: typeof fetch;
		readonly signal?: AbortSignal;
	}
): Promise<ReadonlySet<StorePathString>> {
	const { tenantUrl, cache } = parseTenantCacheUrl(new URL(source));

	try {
		return await availableCachePaths({
			baseUrl: tenantUrl,
			cache,
			paths,
			...(options.accessKey !== '' && {
				credentials: basicCredentialForAccessKey(options.accessKey)
			}),
			...(options.fetcher !== undefined && { fetcher: options.fetcher }),
			...(options.signal !== undefined && { signal: options.signal })
		});
	} catch (error) {
		if (
			error instanceof CacheAvailabilityQueryError &&
			error.status === notFoundStatus
		) {
			return new Set();
		}
		throw error;
	}
}

/**
Builds a {@link ServedPathsLookup} for a base cache. Non-cancellation failures
log a warning and return an empty set so the affected paths are published.
*/
export function baseCacheServedLookup(
	baseCache: string,
	options: {
		readonly accessKey: AccessKeySecret | '';
		readonly fetcher?: typeof fetch;
		readonly signal?: AbortSignal;
		readonly onWarning: (message: string) => void;
	}
): ServedPathsLookup {
	return async (paths) => {
		options.signal?.throwIfAborted();

		let served: ReadonlySet<StorePathString>;
		try {
			served = await sourceServedPaths(baseCache, paths, {
				accessKey: options.accessKey,
				...(options.fetcher !== undefined && { fetcher: options.fetcher }),
				...(options.signal !== undefined && { signal: options.signal })
			});
		} catch (error) {
			if (options.signal?.aborted === true) {
				throw error;
			}

			const detail = error instanceof Error ? error.message : String(error);
			options.onWarning(
				`Could not check the base cache ${baseCache}; publishing the affected paths (${detail}).`
			);
			return new Set();
		}

		options.signal?.throwIfAborted();

		return served;
	};
}
