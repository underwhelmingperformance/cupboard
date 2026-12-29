import {
	type CacheScope,
	type NixSha256HashString,
	type StorePathHash
} from '@cupboard/nix-store/scalars';

function cacheIdentity(cache: CacheScope): string {
	return cache.kind === 'default' ? 'default' : `named:${cache.name}`;
}

/**
The tag that every public response of one cache has. A single purge of this tag
invalidates all of the cache's responses, so removing a cache does not need a
purge for each of its paths.
*/
export function cacheScopeTag(tenant: string, cache: CacheScope): string {
	return `cache:${tenant}:${cacheIdentity(cache)}`;
}

/**
The `Cache-Tag` header of a cache's public response: `tag`, which identifies the
narinfo or NAR, and the cache's own tag.
*/
export function cacheTagHeader(
	tenant: string,
	cache: CacheScope,
	tag: string
): string {
	return [tag, cacheScopeTag(tenant, cache)].join(',');
}

export function narInfoCacheTag(
	tenant: string,
	cache: CacheScope,
	storePathHash: StorePathHash
): string {
	return `narinfo:${tenant}:${cacheIdentity(cache)}:${storePathHash}`;
}

/**
The tag for one cache's public response for a NAR hash. The object is shared
across caches, but each route requires an exact reference from the cache it
addresses. Retiring that cache's final reference can therefore purge its
response without invalidating another cache's route.
*/
export function narCacheTag(
	tenant: string,
	cache: CacheScope,
	narHash: NixSha256HashString
): string {
	return `nar:${tenant}:${cacheIdentity(cache)}:${narHash}`;
}

/**
The tag a NAR response carried before the tag named the cache. Responses
stored under it live for the NAR TTL, one year, so a purge queues this tag
beside the per-cache one until that long after the first deploy of the
per-cache tag; then it can go.
*/
export function legacyNarCacheTag(
	tenant: string,
	narHash: NixSha256HashString
): string {
	return `nar:${tenant}:${narHash}`;
}
