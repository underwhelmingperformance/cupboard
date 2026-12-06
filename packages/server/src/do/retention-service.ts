import {
	type GraceSeconds,
	type RootName,
	type StorePathHash,
	type TtlSeconds
} from '@cupboard/nix-store/scalars';
import { type RootRetentionOverride } from '@cupboard/protocol/caches';
import type { CacheRootRetention } from '@cupboard/protocol/retention';
import { type IsoTimestamp, isoTimestamp } from '@cupboard/protocol/scalars';
import { and, eq, inArray, lte, sql } from 'drizzle-orm';

import { type ResolvedCache } from '../db/cache.ts';
import * as schema from '../db/schema.ts';

import { type SchemaWriter, type ServerContext } from './context.ts';
import { jsonRowLists, jsonValueLists } from './json-list.ts';
import { RetentionRuleService } from './retention-rule-service.ts';

interface ClosedRootGrace {
	readonly retentionEpoch: number;
	readonly retainUntil: IsoTimestamp;
}

interface GraceTransition {
	readonly storePathHash: StorePathHash;
	readonly anchorIso: IsoTimestamp;
}

export class RetentionService {
	private readonly rules: RetentionRuleService;
	readonly #context: ServerContext;

	constructor(context: ServerContext) {
		this.#context = context;
		this.rules = new RetentionRuleService(context);
	}

	private narinfoBackedHashes(
		cache: ResolvedCache,
		storePathHashes: readonly StorePathHash[],
		writer: SchemaWriter,
		bounds: {
			readonly retentionEpoch?: number | undefined;
			readonly createdAtOrBefore?: IsoTimestamp;
		} = {}
	): StorePathHash[] {
		const backed = new Set<StorePathHash>();

		for (const hashes of jsonValueLists(storePathHashes)) {
			const rows = writer
				.select({ storePathHash: schema.narInfos.storePathHash })
				.from(schema.narInfos)
				.where(
					and(
						eq(schema.narInfos.cacheId, cache.id),
						inArray(schema.narInfos.storePathHash, hashes),
						bounds.retentionEpoch === undefined
							? undefined
							: lte(schema.narInfos.retentionEpoch, bounds.retentionEpoch),
						bounds.createdAtOrBefore === undefined
							? undefined
							: lte(schema.narInfos.createdAt, bounds.createdAtOrBefore)
					)
				)
				.all();

			for (const row of rows) {
				backed.add(row.storePathHash);
			}
		}

		return storePathHashes.filter((storePathHash) => backed.has(storePathHash));
	}

	private extendGraceDeadlineEntries(
		cache: ResolvedCache,
		entries: readonly {
			readonly storePathHash: StorePathHash;
			readonly retainUntil: IsoTimestamp;
		}[],
		writer: SchemaWriter
	): void {
		for (const rows of jsonRowLists(entries)) {
			writer
				.insert(schema.retentionGrace)
				.select(
					rows.insertSource([
						sql`${cache.id}`,
						rows.column('storePathHash'),
						rows.column('retainUntil')
					])
				)
				.onConflictDoUpdate({
					target: [
						schema.retentionGrace.cacheId,
						schema.retentionGrace.storePathHash
					],
					set: { retainUntil: sql`excluded.retain_until` },
					setWhere: sql`excluded.retain_until > ${schema.retentionGrace.retainUntil}`
				})
				.run();
		}
	}

	resolveRootRetention(
		cache: ResolvedCache,
		name: RootName
	): CacheRootRetention {
		return this.rootRetentionResolver(cache)(name);
	}

	/**
	Returns a function that resolves the inherited retention of a root in
	`cache`. The function reads the cache's default root lifetime and its root
	prefix overrides on its first call, and later calls reuse them, so several
	roots written together read those rows once.
	*/
	rootRetentionResolver(
		cache: ResolvedCache
	): (name: RootName) => CacheRootRetention {
		let settings:
			| {
					readonly ttlSeconds: TtlSeconds | null | undefined;
					readonly overrides: readonly RootRetentionOverride[];
			  }
			| undefined;

		return (name) => {
			settings ??= {
				ttlSeconds: this.#context.db
					.select({
						ttlSeconds: schema.cacheIdentities.defaultRootTtlSeconds
					})
					.from(schema.cacheIdentities)
					.where(eq(schema.cacheIdentities.id, cache.id))
					.get()?.ttlSeconds,
				// The longest matching prefix wins.
				overrides: this.rules
					.listForCache(cache)
					.toSorted(
						(left, right) => right.rootPrefix.length - left.rootPrefix.length
					)
			};
			const override = settings.overrides.find(({ rootPrefix }) =>
				name.startsWith(rootPrefix)
			);

			if (override !== undefined) {
				return override.retention;
			}

			if (settings.ttlSeconds === undefined || settings.ttlSeconds === null) {
				return { kind: 'permanent' };
			}

			return { kind: 'duration', seconds: settings.ttlSeconds };
		};
	}

	resolveGraceSeconds(cache: ResolvedCache): GraceSeconds | undefined {
		return (
			this.#context.db
				.select({ graceSeconds: schema.cacheIdentities.graceSeconds })
				.from(schema.cacheIdentities)
				.where(eq(schema.cacheIdentities.id, cache.id))
				.get()?.graceSeconds ?? undefined
		);
	}

	// Extend deadlines monotonically in one statement. ISO-8601 UTC strings compare
	// chronologically, so a concurrent or retried earlier event cannot shorten a
	// deadline. Callers can supply their transaction to make this update atomic
	// with the retention change that released the paths.
	extendGraceDeadlines(
		cache: ResolvedCache,
		storePathHashes: readonly StorePathHash[],
		retainUntil: IsoTimestamp,
		writer: SchemaWriter = this.#context.db
	): void {
		this.extendGraceDeadlineEntries(
			cache,
			storePathHashes.map((storePathHash) => ({
				storePathHash,
				retainUntil
			})),
			writer
		);
	}

	extendClosedRootGraceDeadlines(
		cache: ResolvedCache,
		storePathHashes: readonly StorePathHash[],
		grace: ClosedRootGrace,
		writer: SchemaWriter = this.#context.db
	): void {
		this.extendGraceDeadlines(
			cache,
			this.narinfoBackedHashes(cache, storePathHashes, writer, {
				retentionEpoch: grace.retentionEpoch
			}),
			grace.retainUntil,
			writer
		);
	}

	/**
	Grants a release's deadline to the released paths whose narinfo rows
	existed when the root released them. A row created later belongs to a
	path that was deleted and committed again, and a deletion drops the
	path's grace, so the new row gets no deadline from the release. A
	closed-root release also requires the row's retention epoch to be at
	most the closed root's.
	*/
	extendReleasedGraceDeadlines(
		cache: ResolvedCache,
		storePathHashes: readonly StorePathHash[],
		release: {
			readonly releasedAt: IsoTimestamp;
			readonly retainUntil: IsoTimestamp;
			readonly closeRetentionEpoch: number | undefined;
		},
		writer: SchemaWriter
	): void {
		this.extendGraceDeadlines(
			cache,
			this.narinfoBackedHashes(cache, storePathHashes, writer, {
				retentionEpoch: release.closeRetentionEpoch,
				createdAtOrBefore: release.releasedAt
			}),
			release.retainUntil,
			writer
		);
	}

	markCacheGraceManaged(
		cache: ResolvedCache,
		writer: SchemaWriter = this.#context.db
	): void {
		writer
			.update(schema.cacheIdentities)
			.set({ graceManaged: true })
			.where(
				and(
					eq(schema.cacheIdentities.id, cache.id),
					eq(schema.cacheIdentities.graceManaged, false)
				)
			)
			.run();
	}

	applyGraceTransition(
		cache: ResolvedCache,
		storePathHashes: readonly StorePathHash[],
		anchorIso: IsoTimestamp,
		writer: SchemaWriter = this.#context.db
	): void {
		this.applyGraceTransitions(
			cache,
			storePathHashes.map((storePathHash) => ({ storePathHash, anchorIso })),
			writer
		);
	}

	// Mark the cache as grace-managed even when its configured grace is zero
	// seconds. For several releases of one path, use the latest resulting deadline.
	// The caller can supply its transaction so removing retention and granting
	// grace cannot be separated by a crash.
	applyGraceTransitions(
		cache: ResolvedCache,
		transitions: readonly GraceTransition[],
		writer: SchemaWriter = this.#context.db
	): void {
		if (transitions.length === 0) {
			return;
		}

		const graceSeconds = this.resolveGraceSeconds(cache);

		if (graceSeconds === undefined) {
			return;
		}

		this.markCacheGraceManaged(cache, writer);

		if (graceSeconds === 0) {
			return;
		}

		// Deleting a path can leave retention targets after its narinfo row is gone.
		// Do not grant those hashes a deadline that a later recommit could inherit.
		// Read through the supplied writer so this check shares the caller's transaction.
		const latestAnchorByHash = new Map<StorePathHash, IsoTimestamp>();

		for (const transition of transitions) {
			const current = latestAnchorByHash.get(transition.storePathHash);

			if (current === undefined || transition.anchorIso > current) {
				latestAnchorByHash.set(transition.storePathHash, transition.anchorIso);
			}
		}

		const backed = this.narinfoBackedHashes(
			cache,
			latestAnchorByHash.keys().toArray(),
			writer
		);

		if (backed.length === 0) {
			return;
		}

		this.extendGraceDeadlineEntries(
			cache,
			backed.flatMap((storePathHash) => {
				const anchorIso = latestAnchorByHash.get(storePathHash);

				return anchorIso === undefined
					? []
					: {
							storePathHash,
							retainUntil: isoTimestamp(
								new Date(new Date(anchorIso).getTime() + graceSeconds * 1000)
							)
						};
			}),
			writer
		);
	}
}
