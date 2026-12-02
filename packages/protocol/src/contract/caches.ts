import { cacheNameSchema, cacheScopeSchema } from '@cupboard/nix-store/scalars';
import { z } from 'zod';

import {
	cacheCloseResponseSchema,
	cacheCreationDefaultsSchema,
	cacheListInputSchema,
	cacheListResponseSchema,
	cachePutBodySchema,
	cacheRemoveResponseSchema,
	cacheRetirementBodySchema,
	cacheSummarySchema,
	cacheUpdateBodySchema
} from '../caches.ts';

import { baseProcedure } from './base.ts';
import { cacheClosedError } from './cache-scoped.ts';

const forceQuerySchema = z
	.strictObject({ force: z.boolean().default(false) })
	.default({ force: false });

const retentionMigrationPendingError = {
	CACHE_RETENTION_MIGRATION_PENDING: { status: 409 }
};

// The tenant object counts each cache's store paths in a projection, and a
// migration fills it for paths that existed before it. Until the migration
// completes, the procedures that declare this error answer 503 with
// `Retry-After`.
export const listingProjectionPendingError = {
	CACHE_LISTING_PROJECTION_PENDING: { status: 503 }
};

// The default cache cannot be closed, so it cannot have an idle lifetime.
const idleCloseNamedOnlyError = {
	CACHE_IDLE_CLOSE_NAMED_ONLY: { status: 400 }
};

const cacheAlreadyExistsError = {
	CACHE_ALREADY_EXISTS: {
		status: 409,
		data: z.strictObject({ cache: cacheScopeSchema })
	}
};

const namedCacheUpdateSchema = z.intersection(
	cacheUpdateBodySchema,
	z.strictObject({ cacheName: cacheNameSchema })
);

export const cachesContract = {
	defaults: {
		get: baseProcedure
			.meta({
				requires: 'cache:defaults-read',
				replaySafety: 'replay-safe',
				workBound: 'time'
			})
			.route({ method: 'GET', path: '/cache-defaults' })
			.output(cacheCreationDefaultsSchema),
		set: baseProcedure
			.meta({
				requires: 'cache:defaults-update',
				replaySafety: 'replay-safe',
				workBound: 'time'
			})
			.route({ method: 'PUT', path: '/cache-defaults' })
			.input(cacheCreationDefaultsSchema)
			.errors(retentionMigrationPendingError)
			.output(cacheCreationDefaultsSchema)
	},
	list: baseProcedure
		.meta({
			requires: 'cache:list',
			replaySafety: 'replay-safe',
			workBound: 'time'
		})
		.route({ method: 'GET', path: '/caches' })
		.input(cacheListInputSchema)
		.errors(listingProjectionPendingError)
		.output(cacheListResponseSchema),
	get: {
		inDefaultCache: baseProcedure
			.meta({
				requires: 'cache:read',
				resource: { cache: { fromPath: true } },
				replaySafety: 'replay-safe',
				workBound: 'time'
			})
			.route({ method: 'GET', path: '/cache' })
			.output(cacheSummarySchema),

		inNamedCache: baseProcedure
			.meta({
				requires: 'cache:read',
				resource: { cache: { field: 'cacheName' } },
				replaySafety: 'replay-safe',
				workBound: 'time'
			})
			.route({ method: 'GET', path: '/caches/{cacheName}' })
			.input(z.strictObject({ cacheName: cacheNameSchema }))
			.output(cacheSummarySchema)
	},

	put: {
		inDefaultCache: baseProcedure
			.meta({
				requires: 'cache:create',
				resource: { cache: { fromPath: true } },
				workBound: 'time'
			})
			.route({ method: 'PUT', path: '/cache' })
			.input(cachePutBodySchema)
			.errors({
				...cacheAlreadyExistsError,
				...idleCloseNamedOnlyError,
				...retentionMigrationPendingError
			})
			.output(cacheSummarySchema),

		inNamedCache: baseProcedure
			.meta({
				requires: 'cache:create',
				resource: { cache: { field: 'cacheName' } },
				workBound: 'time'
			})
			.route({ method: 'PUT', path: '/caches/{cacheName}' })
			.input(
				z.strictObject({
					cacheName: cacheNameSchema,
					...cachePutBodySchema.shape
				})
			)
			.errors({
				...cacheAlreadyExistsError,
				...retentionMigrationPendingError
			})
			.output(cacheSummarySchema)
	},

	update: {
		inDefaultCache: baseProcedure
			.meta({
				requires: 'cache:update',
				resource: { cache: { fromPath: true } },
				workBound: 'time'
			})
			.route({ method: 'PATCH', path: '/cache' })
			.input(cacheUpdateBodySchema)
			.errors({
				...cacheClosedError,
				...idleCloseNamedOnlyError,
				...retentionMigrationPendingError,
				CACHE_RETENTION_RULE_LIMIT_EXCEEDED: { status: 409 },
				CACHE_ACCESS_MIGRATION_PENDING: { status: 409 },
				...listingProjectionPendingError
			})
			.output(cacheSummarySchema),

		inNamedCache: baseProcedure
			.meta({
				requires: 'cache:update',
				resource: { cache: { field: 'cacheName' } },
				workBound: 'time'
			})
			.route({ method: 'PATCH', path: '/caches/{cacheName}' })
			.input(namedCacheUpdateSchema)
			.errors({
				...cacheClosedError,
				...retentionMigrationPendingError,
				CACHE_RETENTION_RULE_LIMIT_EXCEEDED: { status: 409 },
				CACHE_ACCESS_MIGRATION_PENDING: { status: 409 },
				...listingProjectionPendingError
			})
			.output(cacheSummarySchema)
	},

	close: baseProcedure
		.meta({
			requires: 'cache:close',
			resource: { cache: { field: 'cacheName' } },
			maintenance: true,
			replaySafety: 'replay-safe',
			workBound: 'time'
		})
		.route({ method: 'POST', path: '/caches/{cacheName}/close' })
		.input(z.strictObject({ cacheName: cacheNameSchema }))
		.errors(retentionMigrationPendingError)
		.output(cacheCloseResponseSchema),

	reopen: baseProcedure
		.meta({
			requires: 'cache:reopen',
			resource: { cache: { field: 'cacheName' } },
			maintenance: true,
			replaySafety: 'replay-safe',
			workBound: 'time'
		})
		.route({ method: 'POST', path: '/caches/{cacheName}/reopen' })
		.input(z.strictObject({ cacheName: cacheNameSchema }))
		.errors(listingProjectionPendingError)
		.output(cacheSummarySchema),

	retirement: baseProcedure
		.meta({
			requires: 'cache:retire',
			resource: { cache: { field: 'cacheName' } },
			maintenance: true,
			workBound: 'time'
		})
		.route({ method: 'PUT', path: '/caches/{cacheName}/retirement' })
		.input(
			z.strictObject({
				cacheName: cacheNameSchema,
				...cacheRetirementBodySchema.shape
			})
		)
		.errors({
			...cacheClosedError,
			CACHE_RETIREMENT_TTL_REQUIRED: { status: 409 },
			...listingProjectionPendingError
		})
		.output(cacheSummarySchema),

	// Removal keeps the default. A retry sent after the name was registered
	// again would tear down the new cache, and every call advances the cache
	// lifecycle generation.
	remove: baseProcedure
		.meta({
			requires: 'cache:delete',
			resource: { cache: { field: 'cacheName' } },
			maintenance: true,
			workBound: 'time'
		})
		.route({
			method: 'DELETE',
			path: '/caches/{cacheName}',
			// DELETE carries no body, so `force` is a query parameter.
			inputStructure: 'detailed'
		})
		.input(
			// The detailed shape also carries headers and body, so the top level
			// stays open; the parts we consume are strict.
			z.object({
				params: z.strictObject({ cacheName: cacheNameSchema }),
				query: forceQuerySchema
			})
		)
		.errors({
			CACHE_NOT_EMPTY: {
				status: 409,
				data: z.strictObject({ cache: cacheScopeSchema })
			},
			...listingProjectionPendingError
		})
		.output(cacheRemoveResponseSchema)
};
