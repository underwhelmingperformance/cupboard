import {
	storePathHashSchema,
	storePathSchema
} from '@cupboard/nix-store/scalars';
import { StatusCodes } from 'http-status-codes';
import { z } from 'zod';

import {
	attestationInfoRequestSchema,
	attestationInfoResponseSchema
} from '../attestations.ts';
import {
	cacheAvailabilityRequestSchema,
	cacheAvailabilityResponseSchema,
	reuseViewAvailabilityRequestSchema
} from '../cache-availability.ts';
import {
	cacheMetadataRequestSchema,
	cacheMetadataResponseSchema
} from '../cache-metadata.ts';

import { type AuthzMeta, baseProcedure } from './base.ts';

/**
The cache changed between two pages of one traversal. The client must start
the traversal again.
*/
export const readScopeChangedErrorCode = 'READ_SCOPE_CHANGED';

/**
The request body is larger than the procedure accepts. `maxBytes` is the
limit.
*/
export const readRequestTooLargeErrorCode = 'READ_REQUEST_TOO_LARGE';
const readRequestTooLargeErrorDataSchema = z.strictObject({
	maxBytes: z.number().int().positive()
});

/**
A narinfo is larger than a metadata page can return. A smaller page does not
help, so the cache operator has to inspect the path.
*/
export const narInfoTooLargeErrorCode = 'NARINFO_TOO_LARGE';

/**
The cache has a narinfo that it cannot return as metadata. `storePath` is
the path when the server knows which one.
*/
export const narInfoInvalidErrorCode = 'NARINFO_INVALID';

/**
The paths in a metadata page of a reuse view have more candidate narinfos
than the server reads for one page. A smaller page can succeed. A single
path over the budget needs a reuse view with fewer sources.
*/
export const candidateBudgetExceededErrorCode = 'CANDIDATE_BUDGET_EXCEEDED';

/**
A path's attestation list is larger than discovery returns.
*/
export const attestationListTooLargeErrorCode = 'ATTESTATION_LIST_TOO_LARGE';

/**
A path's attestation list is not a valid list.
*/
export const attestationListInvalidErrorCode = 'ATTESTATION_LIST_INVALID';

const scopeChangedError = {
	[readScopeChangedErrorCode]: { status: StatusCodes.CONFLICT }
};

const requestTooLargeError = {
	[readRequestTooLargeErrorCode]: {
		status: StatusCodes.REQUEST_TOO_LONG,
		data: readRequestTooLargeErrorDataSchema
	}
};

const metadataErrors = {
	...scopeChangedError,
	...requestTooLargeError,
	[narInfoTooLargeErrorCode]: {
		status: StatusCodes.REQUEST_TOO_LONG,
		data: z.strictObject({ storePath: storePathSchema })
	},
	[narInfoInvalidErrorCode]: {
		status: StatusCodes.INTERNAL_SERVER_ERROR,
		data: z.strictObject({ storePath: storePathSchema.optional() })
	}
};

/**
The authority for a Nix read or a read probe of the cache in the request
path. `cache:read` authorises the read only while the cache is absent.
*/
export const cacheContentReadAuthority: AuthzMeta = {
	requires: 'cache:content-read',
	whileCacheAbsent: 'cache:read',
	resource: { cache: { fromPath: true } },
	replaySafety: 'replay-safe'
};

/**
The read probes of a cache. Paths are relative to the cache URL:
`/t/<tenant>` for the default cache and `/t/<tenant>/cache/<name>` for a
named cache. The control Worker serves them.

Every probe reveals facts about individual paths, so it needs
`cache:content-read`, which a public cache grants to every request. While
the cache is absent or removed, an answer has no content, and `cache:read`
also authorises it.
*/
export const readContract = {
	// Reports which of up to `cacheAvailabilityMaxPaths` paths are missing
	// from the cache.
	missingPaths: baseProcedure
		.meta(cacheContentReadAuthority)
		.route({ method: 'POST', path: '/api/v1/missing-paths' })
		.input(cacheAvailabilityRequestSchema)
		.output(cacheAvailabilityResponseSchema)
		.errors(requestTooLargeError),

	// The narinfos of a page of up to `cacheMetadataMaxPaths` paths. When the
	// whole page would exceed the response limit, the response ends early and
	// reports `nextIndex`.
	pathInfo: baseProcedure
		.meta(cacheContentReadAuthority)
		.route({ method: 'POST', path: '/api/v1/path-info' })
		.input(cacheMetadataRequestSchema)
		.output(cacheMetadataResponseSchema)
		.errors(metadataErrors),

	// The attestation descriptors of a page of up to `attestationInfoMaxPaths`
	// paths, filtered by predicate type.
	attestationInfo: baseProcedure
		.meta(cacheContentReadAuthority)
		.route({ method: 'POST', path: '/api/v1/attestation-info' })
		.input(attestationInfoRequestSchema)
		.output(attestationInfoResponseSchema)
		.errors({
			...scopeChangedError,
			...requestTooLargeError,
			[attestationListTooLargeErrorCode]: {
				status: StatusCodes.REQUEST_TOO_LONG,
				data: z.strictObject({ storePathHash: storePathHashSchema })
			},
			[attestationListInvalidErrorCode]: {
				status: StatusCodes.BAD_GATEWAY,
				data: z.strictObject({ storePathHash: storePathHashSchema })
			}
		})
};

/**
The authority for a Nix read or a read probe of the reuse view in the
request path.
*/
export const viewContentReadAuthority: AuthzMeta = {
	requires: 'view:content-read',
	resource: { view: { fromPath: true } },
	replaySafety: 'replay-safe'
};

/**
The read probes of a reuse view, with the same requests, responses and
errors as the probes of a cache. Paths are relative to the view URL,
`/t/<tenant>/reuse/<view>`. The tenant object serves them.

Every probe needs `view:content-read` on the view, which a public view
grants to every request.
*/
export const reuseViewReadContract = {
	// Reports which of up to `reuseViewAvailabilityMaxPaths` paths are missing
	// from every source of the view.
	missingPaths: baseProcedure
		.meta(viewContentReadAuthority)
		.route({ method: 'POST', path: '/api/v1/missing-paths' })
		.input(reuseViewAvailabilityRequestSchema)
		.output(cacheAvailabilityResponseSchema)
		.errors(requestTooLargeError),

	// The narinfos of a page of paths, chosen from the view's sources.
	pathInfo: baseProcedure
		.meta(viewContentReadAuthority)
		.route({ method: 'POST', path: '/api/v1/path-info' })
		.input(cacheMetadataRequestSchema)
		.output(cacheMetadataResponseSchema)
		.errors({
			...metadataErrors,
			[candidateBudgetExceededErrorCode]: {
				status: StatusCodes.REQUEST_TOO_LONG
			}
		})
};
