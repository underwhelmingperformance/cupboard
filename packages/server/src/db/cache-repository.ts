import { CacheInfo } from '@cupboard/nix-store/cache-info';
import {
	type CacheAccessMode,
	type CacheGeneration,
	type CachePriority,
	cachePrioritySchema,
	type CacheScope,
	type GraceSeconds,
	type TtlSeconds
} from '@cupboard/nix-store/scalars';
import { isoTimestamp } from '@cupboard/protocol/scalars';
import { and, desc, eq, isNotNull, isNull, lt } from 'drizzle-orm';

import type { SchemaDatabase } from '../do/context.ts';
import {
	CacheAlreadyExistsError,
	CacheIdentityMissingError,
	CacheNotFoundError
} from '../errors.ts';

import {
	cacheIdentityCondition,
	cacheScopeFromRow,
	type ResolvedCache
} from './cache.ts';
import * as schema from './schema.ts';

export interface CacheCreation {
	readonly access: CacheAccessMode;
	readonly priority: CachePriority;
	readonly defaultRootTtlSeconds?: TtlSeconds;
	readonly graceSeconds?: GraceSeconds;
}

interface CacheIdentityRow {
	readonly id: ResolvedCache['id'];
	readonly kind: 'default' | 'named';
	readonly name: string | null;
	readonly access: CacheAccessMode;
	readonly generation: CacheGeneration;
}

const identityColumns = {
	id: schema.cacheIdentities.id,
	kind: schema.cacheIdentities.kind,
	name: schema.cacheIdentities.name,
	access: schema.cacheIdentities.access,
	generation: schema.cacheIdentities.generation
};

/**
Reads and writes the `cache_identity` rows that hold each cache's scope,
access and surrogate key.
*/
export class CacheRepository {
	readonly #database: SchemaDatabase;
	constructor(database: SchemaDatabase) {
		this.#database = database;
	}

	private resolved(row: CacheIdentityRow): ResolvedCache {
		return {
			id: row.id,
			scope: cacheScopeFromRow(row),
			access: row.access,
			generation: row.generation
		};
	}

	/**
	The live cache for this scope, or undefined when the tenant has none.

	Deleting a cache leaves its row in place so the rows referring to it still
	resolve. Lookups here skip a deleted row, so a cache name registered again
	gets an identity of its own.
	*/
	resolve(scope: CacheScope): ResolvedCache | undefined {
		const row = this.#database
			.select(identityColumns)
			.from(schema.cacheIdentities)
			.where(
				and(
					cacheIdentityCondition(
						schema.cacheIdentities.kind,
						schema.cacheIdentities.name,
						scope
					),
					isNull(schema.cacheIdentities.deletedAt)
				)
			)
			.get();

		return row === undefined ? undefined : this.resolved(row);
	}

	require(scope: CacheScope): ResolvedCache {
		const cache = this.resolve(scope);

		if (cache === undefined) {
			throw new CacheNotFoundError(scope);
		}

		return cache;
	}

	/**
	Every live cache of the tenant, in identity order.
	*/
	live(): ResolvedCache[] {
		return this.#database
			.select(identityColumns)
			.from(schema.cacheIdentities)
			.where(isNull(schema.cacheIdentities.deletedAt))
			.orderBy(schema.cacheIdentities.id)
			.all()
			.map((row) => this.resolved(row));
	}

	/**
	Whether a cache of this scope was deleted at or after `since`. A scope has
	at most one live cache, so its newest deleted identity has the latest
	deletion, and the check reads that one row.
	*/
	wasDeletedSince(scope: CacheScope, since: Date): boolean {
		const newest = this.#database
			.select({ deletedAt: schema.cacheIdentities.deletedAt })
			.from(schema.cacheIdentities)
			.where(
				and(
					cacheIdentityCondition(
						schema.cacheIdentities.kind,
						schema.cacheIdentities.name,
						scope
					),
					isNotNull(schema.cacheIdentities.deletedAt)
				)
			)
			.orderBy(desc(schema.cacheIdentities.id))
			.limit(1)
			.get();

		return (
			newest?.deletedAt != undefined && newest.deletedAt >= isoTimestamp(since)
		);
	}

	/**
	Whether the cache of this scope that had `generation` was deleted. A name
	that was removed, registered again and removed again has a deleted
	identity for each generation.
	*/
	wasDeletedAtGeneration(
		scope: CacheScope,
		generation: CacheGeneration
	): boolean {
		const deleted = this.#database
			.select({ id: schema.cacheIdentities.id })
			.from(schema.cacheIdentities)
			.where(
				and(
					cacheIdentityCondition(
						schema.cacheIdentities.kind,
						schema.cacheIdentities.name,
						scope
					),
					isNotNull(schema.cacheIdentities.deletedAt),
					eq(schema.cacheIdentities.generation, generation)
				)
			)
			.limit(1)
			.get();

		return deleted !== undefined;
	}

	/**
	The most recently deleted cache of this scope, or undefined when no cache
	of the scope has been deleted. A teardown that began under the previous
	build is keyed by name and is resumed through this lookup.
	*/
	lastDeleted(scope: CacheScope): ResolvedCache | undefined {
		const row = this.#database
			.select(identityColumns)
			.from(schema.cacheIdentities)
			.where(
				and(
					cacheIdentityCondition(
						schema.cacheIdentities.kind,
						schema.cacheIdentities.name,
						scope
					),
					isNotNull(schema.cacheIdentities.deletedAt)
				)
			)
			.orderBy(desc(schema.cacheIdentities.id))
			.limit(1)
			.get();

		return row === undefined ? undefined : this.resolved(row);
	}

	create(scope: CacheScope, configuration: CacheCreation): ResolvedCache {
		const created = this.#database
			.insert(schema.cacheIdentities)
			.values({
				kind: scope.kind,
				...(scope.kind === 'named' && { name: scope.name }),
				access: configuration.access,
				priority: configuration.priority,
				defaultRootTtlSeconds: configuration.defaultRootTtlSeconds,
				graceSeconds: configuration.graceSeconds,
				createdAt: isoTimestamp(new Date())
			})
			.onConflictDoNothing()
			.returning(identityColumns)
			.all()
			.at(0);

		if (created === undefined) {
			throw new CacheAlreadyExistsError(scope);
		}

		return this.resolved(created);
	}

	resolveOrCreate(scope: CacheScope, access: CacheAccessMode): ResolvedCache {
		const existing = this.resolve(scope);

		if (existing !== undefined) {
			return existing;
		}

		if (scope.kind === 'default') {
			throw new CacheIdentityMissingError(scope);
		}

		this.#database
			.insert(schema.cacheIdentities)
			.values({
				kind: 'named',
				name: scope.name,
				access,
				priority: cachePrioritySchema.parse(CacheInfo.default.priority),
				createdAt: isoTimestamp(new Date())
			})
			.onConflictDoNothing()
			.run();

		return this.require(scope);
	}

	setAccess(cache: ResolvedCache, access: CacheAccessMode): ResolvedCache {
		if (cache.access === access) {
			return cache;
		}

		this.#database
			.update(schema.cacheIdentities)
			.set({ access })
			.where(eq(schema.cacheIdentities.id, cache.id))
			.run();

		return { ...cache, access };
	}

	scopeForId(id: ResolvedCache['id']): CacheScope {
		return this.resolvedForId(id).scope;
	}

	/**
	The cache identified by a row's `cache_id`, including deleted caches.
	*/
	resolvedForId(id: ResolvedCache['id']): ResolvedCache {
		const row = this.#database
			.select(identityColumns)
			.from(schema.cacheIdentities)
			.where(eq(schema.cacheIdentities.id, id))
			.get();

		if (row === undefined) {
			throw new CacheIdentityMissingError({ id });
		}

		return this.resolved(row);
	}

	/**
	Whether the cache has been removed. A removed cache keeps its rows until
	the teardown drain deletes them, and code that reaches such a row through
	the cache's id treats the row as absent.
	*/
	isRemoved(id: ResolvedCache['id']): boolean {
		return (
			this.#database
				.select({ id: schema.cacheIdentities.id })
				.from(schema.cacheIdentities)
				.where(
					and(
						eq(schema.cacheIdentities.id, id),
						isNotNull(schema.cacheIdentities.deletedAt)
					)
				)
				.get() !== undefined
		);
	}

	/**
	Whether the cache with `id` has been removed and its name now belongs to
	`cache`.
	*/
	wasReplacedBy(id: ResolvedCache['id'], cache: ResolvedCache): boolean {
		return (
			this.isRemoved(id) && this.resolve(this.scopeForId(id))?.id === cache.id
		);
	}

	/**
	Records on the identity the generation `cache_lifecycle` holds for the
	cache. The row is created at the first generation, so a name registered
	again after a deletion has to take the generation the deletion advanced.
	Continue with the returned cache: the input still carries its earlier
	generation and would address the previous cache's objects.
	*/
	stampGeneration(
		cache: ResolvedCache,
		generation: CacheGeneration
	): ResolvedCache {
		this.#database
			.update(schema.cacheIdentities)
			.set({ generation })
			.where(
				and(
					eq(schema.cacheIdentities.id, cache.id),
					isNull(schema.cacheIdentities.deletedAt),
					lt(schema.cacheIdentities.generation, generation)
				)
			)
			.run();

		return {
			...cache,
			generation: cache.generation > generation ? cache.generation : generation
		};
	}
}
