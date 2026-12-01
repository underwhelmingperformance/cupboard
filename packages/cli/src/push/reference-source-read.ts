import { parseTenantCacheUrl } from '@cupboard/nix-store/cache-url';
import { InvalidTenantCacheUrlError } from '@cupboard/nix-store/errors';
import {
	type CacheAccessMode,
	type CacheScope,
	isSameCacheScope
} from '@cupboard/nix-store/scalars';
import { canonicalHref, withoutTrailingSlashes } from '@cupboard/nix-store/url';
import { type DependencySource } from '@cupboard/protocol/dependency-status';
import { reuseViewNameSchema } from '@cupboard/protocol/reuse-views';

import { type ContentReadGrantIntent } from '../auth/attenuate.ts';

interface ReferenceDestination {
	readonly tenantUrl: URL;
	readonly cache: CacheScope;
}

interface SourceResource {
	readonly tenantUrl: URL;
	readonly intent: ContentReadGrantIntent;
}

function reuseViewResource(source: URL): SourceResource | undefined {
	const segments = withoutTrailingSlashes(source.pathname).split('/');

	if (segments.at(-2) !== 'reuse' || segments.at(-4) !== 't') {
		return undefined;
	}

	const view = reuseViewNameSchema.safeParse(
		decodeURIComponent(segments.at(-1) ?? '')
	);

	if (!view.success) {
		return undefined;
	}

	const tenantUrl = new URL(source);
	tenantUrl.pathname = segments.slice(0, -2).join('/');

	return { tenantUrl, intent: { view: view.data } };
}

function sourceResource(source: URL): SourceResource | undefined {
	const view = reuseViewResource(source);

	if (view !== undefined) {
		return view;
	}

	try {
		const { tenantUrl, cache } = parseTenantCacheUrl(source);

		return { tenantUrl, intent: { cache } };
	} catch (error) {
		if (error instanceof InvalidTenantCacheUrlError) {
			return undefined;
		}

		throw error;
	}
}

/**
Returns the content-read grant to request for a recognised private cache or
reuse view in the destination's tenant. The destination, a public, unrecognised or
other-tenant source returns an empty intent.
*/
async function referenceSourceReadIntent(
	source: URL,
	destination: ReferenceDestination,
	fetchAccess: (url: URL) => Promise<CacheAccessMode>
): Promise<ContentReadGrantIntent> {
	const resource = sourceResource(source);

	if (
		resource === undefined ||
		canonicalHref(resource.tenantUrl) !==
			canonicalHref(destination.tenantUrl) ||
		(resource.intent.cache !== undefined &&
			isSameCacheScope(resource.intent.cache, destination.cache))
	) {
		return {};
	}

	if ((await fetchAccess(source)) === 'public') {
		return {};
	}

	return resource.intent;
}

/**
Returns the caches and reuse views of the destination's tenant among
`sources`, in order and each once, as a dependency-status request declares
them. The destination itself, unrecognised URLs and sources in other tenants
are left out.
*/
export function dependencySources(
	sources: readonly URL[],
	destination: ReferenceDestination
): readonly DependencySource[] {
	const declared = new Map<string, DependencySource>();

	for (const source of sources) {
		const declaredSource = dependencySourceOf(source, destination);

		if (declaredSource === undefined) {
			continue;
		}

		declared.set(dependencySourceKey(declaredSource), declaredSource);
	}

	return declared.values().toArray();
}

/**
Returns the cache or reuse view of the destination's tenant that `source`
refers to, as a dependency-status request declares it. Returns `undefined`
for the destination itself, an unrecognised URL and a source in another
tenant.
*/
export function dependencySourceOf(
	source: URL,
	destination: ReferenceDestination
): DependencySource | undefined {
	const resource = sourceResource(source);

	if (
		resource === undefined ||
		canonicalHref(resource.tenantUrl) !== canonicalHref(destination.tenantUrl)
	) {
		return undefined;
	}

	return dependencySource(resource.intent, destination);
}

/**
Returns a key that two dependency sources share exactly when they refer to
the same cache or reuse view.
*/
export function dependencySourceKey(source: DependencySource): string {
	if (source.kind === 'view') {
		return `view:${source.view}`;
	}

	return source.cache.kind === 'default'
		? 'cache:default'
		: `cache:named:${source.cache.name}`;
}

function dependencySource(
	{ cache, view }: ContentReadGrantIntent,
	destination: ReferenceDestination
): DependencySource | undefined {
	if (view !== undefined) {
		return { kind: 'view', view };
	}

	if (cache === undefined || isSameCacheScope(cache, destination.cache)) {
		return undefined;
	}

	return { kind: 'cache', cache };
}

/**
The read grants that a push requests for its private reference sources, and
those sources.
*/
export interface ReferenceSourceReads {
	readonly intents: readonly ContentReadGrantIntent[];
	readonly sources: readonly URL[];
}

/**
Returns the read grants for a set of reference sources. Each distinct source
is probed once, and sources that need no grant are left out.
*/
export async function referenceSourceReadIntents(
	sources: readonly URL[],
	destination: ReferenceDestination,
	fetchAccess: (url: URL) => Promise<CacheAccessMode>
): Promise<ReferenceSourceReads> {
	const distinct = new Map(
		sources.map((source) => [canonicalHref(source), source])
	);
	const intents: ContentReadGrantIntent[] = [];
	const readSources: URL[] = [];

	for (const source of distinct.values()) {
		const intent = await referenceSourceReadIntent(
			source,
			destination,
			fetchAccess
		);

		if (intent.cache === undefined && intent.view === undefined) {
			continue;
		}

		intents.push(intent);
		readSources.push(source);
	}

	return { intents, sources: readSources };
}
