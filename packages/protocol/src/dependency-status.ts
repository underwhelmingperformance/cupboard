import {
	cacheScopeSchema,
	storePathHashSchema
} from '@cupboard/nix-store/scalars';
import { z } from 'zod';

import { buildInputsVersionSchema } from './build-inputs.ts';
import { reuseViewNameSchema } from './reuse-views.ts';

// The most hashes that one dependency-status request may contain. The tenant
// object answers a larger request with `UPLOAD_REQUEST_LIMIT_EXCEEDED` and
// HTTP 413 before it reads any narinfo or cache rows.
export const dependencyStatusMaxPaths = 1024;

// A server that accepts declared `sources` lists this capability in the
// `x-cupboard-read-capabilities` header of its cache reads, including the
// `nix-cache-info` of a private cache that it refuses without credentials. A
// client sends `sources` only to a server that lists it, because an older
// server's strict schema rejects the field.
export const dependencySourcesCapability = 'dependency-sources-v1';

// A server that lists `dependencySourcesCapability` refuses a request without
// `sources` with this code and HTTP 400. It suggests sources only from the
// sources that a request declares, and the clients that do not send `sources`
// rely on suggestions from any cache of the tenant that the token may reuse
// NARs from.
export const dependencySourcesRequiredErrorCode = 'DEPENDENCY_SOURCES_REQUIRED';

// The most sources that one dependency-status request may declare. For each
// absent hash, the tenant object probes each declared cache and reads the
// path's rows once for each declared reuse view.
export const dependencyStatusMaxSources = 16;

/**
A cache or reuse view of the tenant from which a run may copy dependency
outputs, such as the run's reference source or one of its read caches.
Declaring a reuse view declares every live cache that it includes.
*/
export const dependencySourceSchema = z.discriminatedUnion('kind', [
	z.strictObject({ kind: z.literal('cache'), cache: cacheScopeSchema }),
	z.strictObject({ kind: z.literal('view'), view: reuseViewNameSchema })
]);
export type DependencySource = z.output<typeof dependencySourceSchema>;

// The longest source in compact JSON is a named cache whose name has the 63
// characters that `cacheNamePattern` allows, inside 51 bytes of JSON.
const dependencySourceMaxBytes = 51 + 63;

// In compact JSON, a full page is the 22-byte `{"storePathHashes":[]}`, 34
// bytes for each quoted 32-character hash, and a comma between hashes. The
// declared sources add the 13-byte `,"sources":[]`, each source, and a comma
// between sources. The limit is twice that, so a client may also send
// whitespace.
export const dependencyStatusMaxRequestBytes =
	2 *
	(22 +
		35 * dependencyStatusMaxPaths -
		1 +
		13 +
		(dependencySourceMaxBytes + 1) * dependencyStatusMaxSources -
		1);

// A `.max` on `storePathHashes` would answer a larger request with a 400
// validation error. Clients expect the typed 413 that the tenant object
// returns. `sources` is optional here so that the tenant object can refuse a
// request without it with `DEPENDENCY_SOURCES_REQUIRED` and a message that
// says what to update.
export const dependencyStatusRequestSchema = z.strictObject({
	storePathHashes: z.array(storePathHashSchema),
	sources: z
		.array(dependencySourceSchema)
		.max(dependencyStatusMaxSources)
		.optional()
});

/**
The state of one dependency output in the destination cache.

- `absent`: the cache has no narinfo row for the path. `source`, when
  present, is a live cache of the tenant among the request's `sources`, other
  than the destination. It has a committed row for the path, and the
  caller's token may reuse NARs from it. When several declared caches have
  the path, `source` is the first of them in the order of `sources`, and a
  declared reuse view supplies its caches in identity order. When the rows of
  those caches describe different versions of the path, the entry has no
  `source`, as a read through a reuse view refuses such a path. The caches
  of a declared view can therefore prevent a copy from the reference source.
  A private cache is a source only for a private destination. A destination
  that does not exist has the access that a write would create it with. The
  source is a hint: the commit of a copy decides again whether the token may
  reuse the NAR. `via`, present with `source`, is the declared source that
  includes it: the cache itself, or the declared reuse view through which a
  client can read it. Earlier servers send `source` without `via`.
- `in-flight`: an upload of the path into the cache is pending or
  committing, whether or not it has reserved its narinfo row.
- `present`: the cache has a committed row without recorded build inputs.
- `recorded`: the cache has a committed row with build inputs recorded by
  the client algorithm `buildInputsVersion`.
*/
const dependencyStatusEntrySchema = z.discriminatedUnion('state', [
	z.strictObject({
		storePathHash: storePathHashSchema,
		state: z.literal('absent'),
		source: cacheScopeSchema.optional(),
		via: dependencySourceSchema.optional()
	}),
	z.strictObject({
		storePathHash: storePathHashSchema,
		state: z.literal('in-flight')
	}),
	z.strictObject({
		storePathHash: storePathHashSchema,
		state: z.literal('present')
	}),
	z.strictObject({
		storePathHash: storePathHashSchema,
		state: z.literal('recorded'),
		buildInputsVersion: buildInputsVersionSchema
	})
]);
export type DependencyStatusEntry = z.output<
	typeof dependencyStatusEntrySchema
>;

/**
One entry for each requested hash, in request order.
*/
export const dependencyStatusResponseSchema = z.strictObject({
	paths: z.array(dependencyStatusEntrySchema).max(dependencyStatusMaxPaths)
});
export type DependencyStatusResponse = z.output<
	typeof dependencyStatusResponseSchema
>;
