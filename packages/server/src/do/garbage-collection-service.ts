import { type Logger, rootLogger } from '@cupboard/logger';
import {
	storedReferencesSchema,
	storePathBasenameSchema,
	type StorePathHash,
	storePathHashSchema
} from '@cupboard/nix-store/scalars';
import {
	publicationStagingKey,
	publicationStagingPrefix
} from '@cupboard/protocol/publication';
import {
	type IsoTimestamp,
	isoTimestamp,
	isoTimestampSchema
} from '@cupboard/protocol/scalars';
import { pushIdSchema, uploadIdSchema } from '@cupboard/protocol/upload';
import { type PushId } from '@cupboard/protocol/upload';
import { chunk } from '@cupboard/shared/collections';
import {
	and,
	asc,
	eq,
	getTableName,
	gt,
	inArray,
	lt,
	lte,
	notExists,
	type SQL,
	sql
} from 'drizzle-orm';

import { type PushCredentialIssuer } from '../blob/push-credential.ts';
import { wellFormedPushId } from '../blob/push-id.ts';
import { type CacheId, type ResolvedCache } from '../db/cache.ts';
import * as schema from '../db/schema.ts';
import {
	GarbageCollectionBarrierMissingError,
	MarkEdgesIncompleteError,
	PushIdSigningKeyMissingError,
	StoredBuildInputsInvalidError,
	StoredBuildInputsJsonMalformedError,
	StoredBuildInputsNotArrayError,
	StoredReferencesInvalidError,
	StoredReferencesJsonMalformedError,
	StoredReferencesNotArrayError,
	TenantNotConfiguredError
} from '../errors.ts';
import {
	narObjectKey,
	type R2ObjectKey,
	r2ObjectKeySchema,
	type RequestOrigin,
	stagingKeyPushSegment,
	stagingPrefix
} from '../http/http.ts';

import {
	deleteObjects,
	maxOutgoingConnections,
	maxR2DeleteKeys
} from './bulk.ts';
import { type CacheAdminService } from './cache-admin-service.ts';
import {
	hasNarInfoCounts,
	projectedStorePathCount
} from './cache-listing-projection.ts';
import {
	type GarbageCollectionOutcome,
	type GarbageCollectionTarget,
	type SchemaWriter,
	type ServerContext
} from './context.ts';
import { type DeletionQueueService } from './deletion-queue-service.ts';
import {
	GarbageCollectionInputs,
	type ScanDecision
} from './garbage-collection-inputs.ts';
import { inFlightUploadSelect } from './in-flight-upload.ts';
import { jsonRowLists, jsonValueLists } from './json-list.ts';
import { collectableFamilyCondition } from './refresh-sessions-service.ts';
import { type RetentionService } from './retention-service.ts';
import { RootReleaseService } from './root-releases.ts';
import { isRowBudgetExhausted, rowsRemaining } from './row-budget.ts';

/**
The items one phase step reads before the pass consults its row budget.

The budget decides how much of a backlog one invocation clears. A step
always runs whole, so this decides only by how much a step can overshoot
the budget: a larger step spends fewer statements per item and overshoots
by more.

Do not size a step from the rows the budget has left. A row is not an
item: each phase spends several rows per item it reads, by a factor that
differs per phase, so a step sized that way spends a multiple of the
budget.
*/
export const phaseStepSize = 128;

/**
The references and build inputs after which a mark step takes no further
path. It bounds the frontier rows that one step can queue, because every path
of the step can list up to `phaseStepSize` paths that no other path lists.
*/
const maxEdgesPerMarkStep = 8 * phaseStepSize;

/**
The rows that queuing one path in the stored frontier spends: the element of
the bound list, the table row and its index entry.
*/
const rowsPerQueuedPath = 3;

/**
The most paths, and the most references and build inputs, that a cache can
have for a pass to decide it in memory. Such a scan runs as one step and does
not stop when the row budget is spent, so these limits bound its memory and the
time for which the object serves no request.
*/
export const maxInMemoryPaths = 20_000;
const maxInMemoryEdges = 1_000_000;

/**
The most paths that an in-memory scan deletes. Deleting a path writes several
rows, so a cache with more unreachable paths goes to the resumable scan, which
spreads the deletions over several invocations.
*/
export const maxInMemoryDeletions = 2000;

// The roots one expiry step inspects. A step size like `phaseStepSize`; the
// row budget decides how many steps a pass runs.
export const maxRootsExpiredPerRun = 32;

// A cursor that sorts after every store-path hash.
const clearedScanCursor = '~';

/**
Reachability comes from retention targets, grace entries, and the references
and build inputs of reachable narinfo rows. Seed queries and expected barrier
trigger names share this list, so adding a seed source also requires its write
barrier. A new edge column of `narinfo` must also be added to the column list
of `garbage_collection_barrier_narinfo_update`.
*/
const reachabilitySources = [
	{
		role: 'seed',
		phase: 'roots',
		table: schema.retentionRootTargets,
		cacheId: schema.retentionRootTargets.cacheId,
		storePathHash: schema.retentionRootTargets.storePathHash
	},
	{
		role: 'seed',
		phase: 'grace',
		table: schema.retentionGrace,
		cacheId: schema.retentionGrace.cacheId,
		storePathHash: schema.retentionGrace.storePathHash
	},
	{
		role: 'edge',
		table: schema.narInfos
	}
] as const;

type SeedSource = Extract<
	(typeof reachabilitySources)[number],
	{ role: 'seed' }
>;

// The seed phases of the scan, in the order the scan runs them.
export const seedSources: readonly SeedSource[] = reachabilitySources.filter(
	(source): source is SeedSource => source.role === 'seed'
);

/**
Selects the distinct paths of a seed source in one cache that sort after
`cursor`, one page and one more path at a time, so the caller can tell
whether the phase has more. Several roots can retain the same path, so each
path takes only one place in the page. The cost test imports this builder
to check its query plan.
*/
export function seedPageSelect(
	database: SchemaWriter,
	source: SeedSource,
	cacheId: CacheId,
	cursor: string
) {
	return database
		.selectDistinct({ storePathHash: source.storePathHash })
		.from(source.table)
		.where(
			and(eq(source.cacheId, cacheId), sql`${source.storePathHash} > ${cursor}`)
		)
		.orderBy(asc(source.storePathHash))
		.limit(phaseStepSize + 1);
}

const barrierTriggerPrefix = 'garbage_collection_barrier_';

/**
The expected write-barrier triggers and the tables they protect.
*/
export const barrierTriggers: readonly {
	readonly name: string;
	readonly table: string;
}[] = reachabilitySources.flatMap((source) => {
	const table = getTableName(source.table);

	return (['insert', 'update'] as const).map((statement) => ({
		name: `${barrierTriggerPrefix}${table}_${statement}`,
		table
	}));
});

const inputTriggerPrefix = 'garbage_collection_input_';

/**
The triggers that mark the collection inputs of a cache as changed, and
the tables that they watch. Migration 0078 creates them.

While one of them is missing, writes to its table set no flag. A migration
that restores a missing input trigger must therefore also set
`inputs_changed` on every row of `garbage_collection_input`.
*/
export const inputTriggers: readonly {
	readonly name: string;
	readonly table: string;
}[] = (
	[
		['cache_identity', 'insert'],
		['cache_identity', 'grace_managed'],
		['cache_identity', 'undelete'],
		['cache_close_event', 'insert'],
		['narinfo', 'insert'],
		['narinfo', 'update'],
		['narinfo', 'delete'],
		['retention_root_target', 'insert'],
		['retention_root_target', 'update'],
		['retention_root_target', 'delete'],
		['retention_grace', 'insert'],
		['retention_grace', 'update'],
		['retention_grace', 'delete'],
		['pending_upload', 'update'],
		['pending_upload', 'delete']
	] as const
).map(([table, event]) => ({
	name: `${inputTriggerPrefix}${table}_${event}`,
	table
}));

const graceProjectionTriggerPrefix = 'retention_grace_by_deadline_';

/**
The triggers that keep `retention_grace_by_deadline` equal to
`retention_grace`. The skip decision reads grace deadlines from the
projection, and the maintenance wake reads them from `retention_grace`. If
the two disagree, a grace deadline can wake the tenant on every cron without
starting a scan.
*/
export const graceProjectionTriggers: readonly {
	readonly name: string;
	readonly table: string;
}[] = (['insert', 'update', 'delete'] as const).map((event) => ({
	name: `${graceProjectionTriggerPrefix}${event}`,
	table: 'retention_grace'
}));

/**
Every trigger that collection depends on. Without the barrier triggers, a
scan can delete reachable paths. Without the input triggers, a pass can
skip a cache whose inputs have changed.
*/
export const collectionTriggers: readonly {
	readonly name: string;
	readonly table: string;
}[] = [...barrierTriggers, ...inputTriggers, ...graceProjectionTriggers];

// Delete at most one R2 batch from each pending table. Deleted rows disappear
// from the next indexed expiry query, so the existing alarm continuation drains
// the remainder without a separate cursor.
export const maxPendingRowsDeletedPerRun = 1000;

/**
The lengths of a narinfo row's references and build inputs. The mark phase
walks them as one sequence: the references, then the build inputs.
*/
interface EdgeCounts {
	readonly references: number;
	readonly buildInputs: number;
}

/**
One entry of that sequence: the column that it comes from and its JSON path
in the column.
*/
interface EdgePosition {
	readonly column: 'references' | 'build-inputs';
	readonly path: string;
}

interface MarkEdge extends EdgePosition {
	readonly entry: unknown;
}

/**
The edges of a narinfo row as store-path hashes. The value has kind `too-many`
with the row's edge count when the row has more edges than the reader accepts,
and is `invalid` when its stored columns are not lists of store path basenames.
*/
type EdgeList =
	| 'invalid'
	| { readonly kind: 'too-many'; readonly edgeCount: number }
	| {
			readonly kind: 'edges';
			readonly references: readonly StorePathHash[];
			readonly buildInputs: readonly StorePathHash[];
	  };

type ResolvedEdgeList = Extract<EdgeList, { readonly kind: 'edges' }>;

interface MarkWalkPosition {
	markStorePathHash: StorePathHash | undefined;
	referenceCursor: number;
}

/**
The progress of one run of mark steps. `queue` contains the paths that the run
discovered and has not marked. `resolved` contains every path that the run has
marked, queued, or found to need neither, so the run looks each one up once.
*/
interface MarkRun {
	readonly position: MarkWalkPosition;
	readonly queue: Set<StorePathHash>;
	readonly resolved: Set<StorePathHash>;
}

type MarkWalkStop = 'frontier-empty' | 'paused';

type StoredScan = typeof schema.garbageCollectionScans.$inferSelect;

/**
The state of a scan up to the end of its expiry phases. It is stored only when
the scan outlives them in one invocation.
*/
type ScanStart = Pick<StoredScan, 'phase' | 'cursor' | 'allowEmptyCollection'>;

const newScan: ScanStart = {
	phase: 'expire-roots',
	cursor: '',
	allowEmptyCollection: false
};

interface ExpiryProgress {
	scan: ScanStart;
	rootsExpired: number;
	rootTargetsExpired: number;
	hasMoreExpiredRoots: boolean;
}

interface UnreachableCollection {
	readonly rootsExpired: number;
	readonly rootTargetsExpired: number;
	readonly pathsCollected: number;
	readonly hasMoreExpiredRoots: boolean;
	readonly hasMoreWork: boolean;
}

interface ExpiredRowCollection {
	readonly pendingUploadsDeleted: number;
	readonly pendingAttestationsDeleted: number;
	readonly hasMorePendingRows: boolean;
	readonly hasMoreWork: boolean;
	readonly stagingKeys: readonly R2ObjectKey[];
}

interface VisitedCache {
	readonly cache: ResolvedCache;
	readonly retirementRecheck?: {
		readonly incarnation: string;
		readonly revision: number;
	};
	readonly rootsExpired: number;
	readonly pathsCollected: number;
	readonly hasMoreExpiredRoots: boolean;
	readonly wasScanned: boolean;
	// Whether the scan of this cache, or the cleaning of its close history, has
	// more work.
	readonly hasMoreScanWork: boolean;
	// Whether this pass completed a scan of the cache and no write changed its
	// inputs during the scan, or the cache needs no scan.
	readonly isGraphCurrent: boolean;
	// When the minimum interval allows a scan that the cache needs.
	readonly scanAllowedAt?: IsoTimestamp;
}

interface ReachabilityCollection {
	// The caches that the pass looked at, in order, scanned or not.
	readonly visited: readonly VisitedCache[];
	// Whether the target has more work: a scan in progress, or a later cache
	// of a tenant-wide collection.
	readonly hasMoreWork: boolean;
}

interface ExpiredRefreshFamilyCollection {
	readonly familiesDeleted: number;
	readonly hasMoreWork: boolean;
	readonly membersDeleted: number;
}

// An upload credential can write any key below `staging/<pushId>/`, including
// keys without pending rows. Preserve young objects because their row may not
// exist in the snapshot yet. Pending-row reaping owns tracked keys, and the R2
// lifecycle rule removes anything this bounded orphan scan does not reach.
const orphanStagingGraceMs = 15 * 60 * 1000;

// R2 limits one list page to 1,000 keys.
const orphanListPageSize = 1000;

// Bound each orphan scan. Later collections and the R2 lifecycle rule remove
// any remaining objects.
const maxOrphanReclaim = 1000;

// R2 listing itself consumes a subrequest even when every object is tracked or
// too young to reclaim. Stop before one maintenance pass can scan an unbounded
// staging namespace; later passes and the lifecycle rule provide recovery.
export const maxOrphanListPages = maxOutgoingConnections;

const orphanStagingResumeStorageKey = 'maintenance:orphan-staging-resume-key';

function basenameStorePathHash(basename: string): StorePathHash {
	return storePathHashSchema.parse(basename.slice(0, basename.indexOf('-')));
}

// The hashes of a JSON array of store path basenames, or undefined when the
// text is not such an array.
function listedStorePathHashes(
	json: string
): readonly StorePathHash[] | undefined {
	const basenames = storedReferencesSchema.safeParse(JSON.parse(json));

	return basenames.success
		? basenames.data.map((basename) => basenameStorePathHash(basename))
		: undefined;
}

function sum(values: readonly number[]): number {
	return values.reduce((total, value) => total + value, 0);
}

interface StagingCollectionBudget {
	pages: number;
	keys: number;
}
interface OrphanStagingScan {
	readonly keys: R2ObjectKey[];
	// Undefined when the scan reached the end of the prefix, so the next scan
	// starts again from the beginning.
	readonly resumeAfter: string | undefined;
	readonly wasCapped: boolean;
}

// Every tenant lists the same `staging/` prefix, and a staging key does not
// contain the tenant. Only the push ID's HMAC shows which tenant staged the
// object, so this tenant deletes only keys under its own push IDs. Expiry
// does not matter: an expired push ID still belongs to its tenant.
class StagingKeyOwnership {
	private issuer: PushCredentialIssuer | undefined;
	private readonly owned = new Map<PushId, Promise<boolean>>();
	readonly #resolveIssuer: () => PushCredentialIssuer;

	constructor(resolveIssuer: () => PushCredentialIssuer) {
		this.#resolveIssuer = resolveIssuer;
	}

	isOwn(key: string): Promise<boolean> {
		const segment = stagingKeyPushSegment(key);
		const pushId =
			segment === undefined ? undefined : wellFormedPushId(segment);

		if (pushId === undefined) {
			return Promise.resolve(false);
		}

		const known = this.owned.get(pushId);

		if (known !== undefined) {
			return known;
		}

		this.issuer ??= this.#resolveIssuer();
		const owned = this.issuer.isIssuedToTenant(pushId);
		this.owned.set(pushId, owned);

		return owned;
	}
}

import { CacheClosureService } from './cache-closure-service.ts';

export class GarbageCollectionService {
	private readonly inputs: GarbageCollectionInputs;
	private readonly releases: RootReleaseService;
	readonly #context: ServerContext;
	readonly #deletionQueue: DeletionQueueService;
	readonly #cacheAdmin: Pick<CacheAdminService, 'scheduleManagedRetirement'>;

	constructor(
		context: ServerContext,
		deletionQueue: DeletionQueueService,
		retention: RetentionService,
		cacheAdmin: Pick<CacheAdminService, 'scheduleManagedRetirement'>
	) {
		this.#context = context;
		this.#deletionQueue = deletionQueue;
		this.#cacheAdmin = cacheAdmin;
		this.inputs = new GarbageCollectionInputs(context);
		this.releases = new RootReleaseService(context, retention);
	}

	/**
	Ends the scan of a cache. The `clear` phase deletes its marks and frontier
	in steps, and the scan row goes once they are gone.
	*/
	private finishScan(cache: ResolvedCache): void {
		this.updateScan(cache, {
			phase: 'clear',
			// An earlier release reads an unknown phase as `collect`. This cursor
			// sorts after every store-path hash, so its collect step deletes no
			// path while the marks are partly deleted.
			cursor: clearedScanCursor,
			markStorePathHash: sql`null`,
			referenceCursor: -1
		});
	}

	/**
	Deletes up to one step of the marks of a cache, then, once no mark is left,
	up to one step of its frontier. Returns whether both are now empty.
	*/
	private deleteScanStateStep(cache: ResolvedCache): boolean {
		if (this.deletePathStep(schema.garbageCollectionMarks, cache)) {
			return false;
		}

		return !this.deletePathStep(schema.garbageCollectionFrontier, cache);
	}

	// Deletes up to `phaseStepSize` rows of the cache from a table keyed by
	// cache and store-path hash, in hash order. Returns whether rows of the
	// cache can remain.
	private deletePathStep(
		table:
			| typeof schema.garbageCollectionMarks
			| typeof schema.garbageCollectionFrontier,
		cache: ResolvedCache
	): boolean {
		const last = this.#context.db
			.select({ storePathHash: table.storePathHash })
			.from(table)
			.where(eq(table.cacheId, cache.id))
			.orderBy(asc(table.storePathHash))
			.limit(1)
			.offset(phaseStepSize - 1)
			.get();

		this.#context.db
			.delete(table)
			.where(
				and(
					eq(table.cacheId, cache.id),
					last === undefined
						? undefined
						: lte(table.storePathHash, last.storePathHash)
				)
			)
			.run();

		return last !== undefined;
	}

	private saveScanStart(
		cache: ResolvedCache,
		{ phase, cursor, allowEmptyCollection }: ScanStart
	): void {
		const set = { phase, cursor, allowEmptyCollection };

		this.#context.db
			.insert(schema.garbageCollectionScans)
			.values({ cacheId: cache.id, ...set })
			.onConflictDoUpdate({
				target: schema.garbageCollectionScans.cacheId,
				set
			})
			.run();
	}

	private isBeingTornDown(cache: ResolvedCache): boolean {
		return (
			this.#context.db
				.select({ cacheId: schema.cacheTeardowns.cacheId })
				.from(schema.cacheTeardowns)
				.where(eq(schema.cacheTeardowns.cacheId, cache.id))
				.get() !== undefined
		);
	}

	private scanRow(cache: ResolvedCache): StoredScan | undefined {
		return this.#context.db
			.select()
			.from(schema.garbageCollectionScans)
			.where(eq(schema.garbageCollectionScans.cacheId, cache.id))
			.get();
	}

	private updateScan(
		cache: ResolvedCache,
		set: Partial<
			Pick<
				typeof schema.garbageCollectionScans.$inferInsert,
				| 'phase'
				| 'cursor'
				| 'referenceCursor'
				| 'allowEmptyCollection'
				| 'presentSeedHash'
			>
		> & {
			readonly markStorePathHash?: StorePathHash | SQL;
		}
	): void {
		this.#context.db
			.update(schema.garbageCollectionScans)
			.set(set)
			.where(eq(schema.garbageCollectionScans.cacheId, cache.id))
			.run();
	}

	private expireRoots(
		cache: ResolvedCache,
		now: IsoTimestamp
	): {
		rootsExpired: number;
		rootsInspected: number;
		hasMoreExpiredRoots: boolean;
	} {
		const rootPage = maxRootsExpiredPerRun;
		const closure = new CacheClosureService(this.#context);
		const hasMoreClosedRoots = closure.materialiseRoots(cache, rootPage);

		// Expire roots even when no unreachable path is collected. Permanent roots
		// have a null expiry and cannot match this query.
		const expiredRootCandidates = this.#context.db
			.select({
				name: schema.retentionRoots.name,
				expiresAt: schema.retentionRoots.expiresAt,
				closeGraceUntil: schema.retentionRoots.closeGraceUntil,
				retentionEpoch: schema.retentionRoots.retentionEpoch,
				incarnation: schema.retentionRoots.incarnation
			})
			.from(schema.retentionRoots)
			.where(
				and(
					eq(schema.retentionRoots.cacheId, cache.id),
					lte(schema.retentionRoots.expiresAt, now)
				)
			)
			.orderBy(
				asc(schema.retentionRoots.expiresAt),
				asc(schema.retentionRoots.name)
			)
			.limit(rootPage + 1)
			.all();
		const expiredRoots = expiredRootCandidates.slice(0, rootPage);

		// Each expired root becomes a release of its incarnation, and the root
		// row goes, so the root leaves the listing at once. The release records
		// the deadline that the root's expiry grants: the close's deadline for a
		// root that a close expired, and otherwise the grace period from the
		// recorded expiry, so a late collection does not extend retention. The
		// drain grants it to the paths whose narinfo rows exist now.
		this.#context.db.transaction((tx) => {
			const gracePeriodFrom = this.releases.gracePeriods(cache, tx);

			for (const root of expiredRoots) {
				// The query matches only roots with an expiry. The parse fails the
				// transaction on a root without one, so no root is deleted without
				// its release.
				const expiresAt = isoTimestampSchema.parse(root.expiresAt);

				this.releases.record(
					tx,
					{
						cacheId: cache.id,
						name: root.name,
						incarnation: root.incarnation ?? undefined
					},
					now,
					() =>
						root.closeGraceUntil === null
							? gracePeriodFrom(expiresAt)
							: {
									retainUntil: root.closeGraceUntil,
									closeRetentionEpoch: root.retentionEpoch
								}
				);
			}

			const nameLists = jsonValueLists(expiredRoots.map((root) => root.name));

			for (const names of nameLists) {
				tx.delete(schema.retentionRoots)
					.where(
						and(
							eq(schema.retentionRoots.cacheId, cache.id),
							inArray(schema.retentionRoots.name, names)
						)
					)
					.run();
			}
		});

		// An event on a page that the cursor has passed can lose its last root
		// in this step.
		if (expiredRoots.length > 0) {
			closure.restartHistory(cache);
		}

		const hasMoreHistory = closure.cleanHistory(cache, rootPage);
		const hasMoreExpiredRoots =
			hasMoreClosedRoots ||
			hasMoreHistory ||
			expiredRootCandidates.length > expiredRoots.length;

		return {
			rootsExpired: expiredRoots.length,
			rootsInspected: expiredRoots.length,
			hasMoreExpiredRoots
		};
	}

	private insertFrontier(
		cache: ResolvedCache,
		storePathHashes: readonly StorePathHash[]
	): void {
		for (const hashes of jsonValueLists(storePathHashes)) {
			this.#context.db
				.insert(schema.garbageCollectionFrontier)
				.select(hashes.insertSource([sql`${cache.id}`, hashes.element()]))
				.onConflictDoNothing()
				.run();
		}
	}

	// The paths that have a narinfo row in the cache.
	private presentPaths(
		cache: ResolvedCache,
		storePathHashes: readonly StorePathHash[]
	): readonly StorePathHash[] {
		return jsonValueLists(storePathHashes).flatMap((hashes) =>
			this.#context.db
				.select({ storePathHash: schema.narInfos.storePathHash })
				.from(schema.narInfos)
				.where(
					and(
						eq(schema.narInfos.cacheId, cache.id),
						inArray(schema.narInfos.storePathHash, hashes)
					)
				)
				.all()
				.map((row) => row.storePathHash)
		);
	}

	/**
	One of the paths that has a narinfo row in the cache, or undefined when
	none has. Each seed step checks its own page until one has such a path, so
	a step reads at most one page.
	*/
	private presentPath(
		cache: ResolvedCache,
		storePathHashes: readonly StorePathHash[]
	): StorePathHash | undefined {
		for (const hashes of jsonValueLists(storePathHashes)) {
			const present = this.#context.db
				.select({ storePathHash: schema.narInfos.storePathHash })
				.from(schema.narInfos)
				.where(
					and(
						eq(schema.narInfos.cacheId, cache.id),
						inArray(schema.narInfos.storePathHash, hashes)
					)
				)
				.limit(1)
				.get();

			if (present !== undefined) {
				return present.storePathHash;
			}
		}

		return undefined;
	}

	/**
	Whether the seed that the seed phases found present still has a narinfo
	row. A failed settle can delete a reserved row after its seed page was
	read.
	*/
	private isSeedStillPresent(cache: ResolvedCache, scan: StoredScan): boolean {
		if (scan.presentSeedHash === null) {
			return false;
		}

		return (
			this.#context.db
				.select({ one: sql`1` })
				.from(schema.narInfos)
				.where(
					and(
						eq(schema.narInfos.cacheId, cache.id),
						eq(schema.narInfos.storePathHash, scan.presentSeedHash)
					)
				)
				.get() !== undefined
		);
	}

	private advanceSeed(
		cache: ResolvedCache,
		source: SeedSource,
		scan: StoredScan
	): void {
		const rows = seedPageSelect(
			this.#context.db,
			source,
			cache.id,
			scan.cursor
		).all();
		const batch = rows.slice(0, phaseStepSize);
		const hashes = batch.map((row) => row.storePathHash);

		this.insertFrontier(cache, hashes);

		const presentSeedHash =
			scan.presentSeedHash ?? this.presentPath(cache, hashes);
		const seed = presentSeedHash === undefined ? {} : { presentSeedHash };

		if (rows.length > batch.length) {
			this.updateScan(cache, {
				cursor: batch.at(-1)?.storePathHash ?? scan.cursor,
				...seed
			});

			return;
		}

		const next = seedSources[seedSources.indexOf(source) + 1];

		this.updateScan(cache, {
			phase: next?.phase ?? 'mark',
			cursor: '',
			...seed
		});
	}

	private existingMarks(
		cache: ResolvedCache,
		storePathHashes: readonly StorePathHash[]
	): ReadonlySet<StorePathHash> {
		const marks = new Set<StorePathHash>();

		for (const hashes of jsonValueLists(storePathHashes)) {
			const rows = this.#context.db
				.select({ storePathHash: schema.garbageCollectionMarks.storePathHash })
				.from(schema.garbageCollectionMarks)
				.where(
					and(
						eq(schema.garbageCollectionMarks.cacheId, cache.id),
						inArray(schema.garbageCollectionMarks.storePathHash, hashes)
					)
				)
				.all();

			for (const row of rows) {
				marks.add(row.storePathHash);
			}
		}

		return marks;
	}

	private edgeHash(
		storePathHash: StorePathHash,
		edge: MarkEdge
	): StorePathHash {
		try {
			return basenameStorePathHash(storePathBasenameSchema.parse(edge.entry));
		} catch (error) {
			const cause = error instanceof Error ? error : new Error(String(error));

			if (edge.column === 'build-inputs') {
				throw new StoredBuildInputsInvalidError(storePathHash, cause);
			}

			throw new StoredReferencesInvalidError(storePathHash, cause);
		}
	}

	/**
	Reads the entries at `positions` from one narinfo row, in order. The query
	reads the row once and each listed entry once. A `json_each` over a whole
	column reads every entry of the column on every step, so a path with N
	entries would cost about N² / `phaseStepSize` rows over one scan.

	A new edge source also needs barrier triggers. Otherwise writes to it after
	marking could make paths reachable without re-queuing them.
	*/
	private readEdges(
		cache: ResolvedCache,
		storePathHash: StorePathHash,
		positions: readonly EdgePosition[]
	): readonly MarkEdge[] {
		if (positions.length === 0) {
			return [];
		}

		const rows = this.#context.db.all<{ entry: unknown }>(sql`
			SELECT CASE json_extract(step.value, '$.column')
			         WHEN 'build-inputs'
			         THEN json_extract(
			           ${schema.narInfos.buildInputsJson},
			           json_extract(step.value, '$.path')
			         )
			         ELSE json_extract(
			           ${schema.narInfos.referencesJson},
			           json_extract(step.value, '$.path')
			         )
			       END AS entry
			FROM ${schema.narInfos}
			CROSS JOIN json_each(${JSON.stringify(positions)}) AS step
			WHERE ${schema.narInfos.cacheId} = ${cache.id}
			  AND ${schema.narInfos.storePathHash} = ${storePathHash}
			ORDER BY step.key
		`);

		if (rows.length !== positions.length) {
			throw new MarkEdgesIncompleteError(
				storePathHash,
				positions.length,
				rows.length
			);
		}

		return positions.map((position, index) => ({
			...position,
			entry: rows[index]?.entry
		}));
	}

	/**
	Checks that the path's references and build inputs are JSON arrays and
	returns their lengths. A path without a narinfo row has no edges.
	*/
	private edgeCounts(
		cache: ResolvedCache,
		storePathHash: StorePathHash
	): EdgeCounts {
		const shape = this.#context.db
			.select({
				referencesValid: sql<number>`json_valid(${schema.narInfos.referencesJson})`,
				referencesType: sql<string | null>`CASE
					WHEN json_valid(${schema.narInfos.referencesJson})
					THEN json_type(${schema.narInfos.referencesJson})
				END`,
				buildInputsValid: sql<
					number | null
				>`json_valid(${schema.narInfos.buildInputsJson})`,
				buildInputsType: sql<string | null>`CASE
					WHEN json_valid(${schema.narInfos.buildInputsJson})
					THEN json_type(${schema.narInfos.buildInputsJson})
				END`,
				referenceCount: sql<number | null>`CASE
					WHEN json_valid(${schema.narInfos.referencesJson})
					THEN json_array_length(${schema.narInfos.referencesJson})
				END`,
				buildInputCount: sql<number | null>`CASE
					WHEN json_valid(${schema.narInfos.buildInputsJson})
					THEN json_array_length(${schema.narInfos.buildInputsJson})
				END`
			})
			.from(schema.narInfos)
			.where(
				and(
					eq(schema.narInfos.cacheId, cache.id),
					eq(schema.narInfos.storePathHash, storePathHash)
				)
			)
			.get();

		if (shape === undefined) {
			return { references: 0, buildInputs: 0 };
		}

		if (shape.referencesValid !== 1) {
			throw new StoredReferencesJsonMalformedError(storePathHash);
		}

		if (shape.referencesType !== 'array') {
			throw new StoredReferencesNotArrayError(storePathHash);
		}

		const references = shape.referenceCount ?? 0;

		if (shape.buildInputsValid === null) {
			return { references, buildInputs: 0 };
		}

		if (shape.buildInputsValid !== 1) {
			throw new StoredBuildInputsJsonMalformedError(storePathHash);
		}

		if (shape.buildInputsType !== 'array') {
			throw new StoredBuildInputsNotArrayError(storePathHash);
		}

		return { references, buildInputs: shape.buildInputCount ?? 0 };
	}

	/**
	Reads the edges of the paths that have a narinfo row, in one row read for
	each. A path without a narinfo row has no entry in the result. The text of
	a row with more than `maxEdges` edges stays in SQLite.
	*/
	private readEdgeLists(
		cache: ResolvedCache,
		storePathHashes: readonly StorePathHash[],
		maxEdges: number
	): ReadonlyMap<StorePathHash, EdgeList> {
		const { referencesJson, buildInputsJson } = schema.narInfos;
		const lists = new Map<StorePathHash, EdgeList>();

		for (const hashes of jsonValueLists(storePathHashes)) {
			const rows = this.#context.db.all<{
				storePathHash: StorePathHash;
				edgeCount: number | null;
				referencesJson: string | null;
				buildInputsJson: string | null;
			}>(sql`
				SELECT storePathHash, edgeCount,
				       CASE WHEN edgeCount <= ${maxEdges} THEN referencesText END AS referencesJson,
				       CASE WHEN edgeCount <= ${maxEdges} THEN buildInputsText END AS buildInputsJson
				FROM (
				  SELECT ${schema.narInfos.storePathHash} AS storePathHash,
				         ${referencesJson} AS referencesText,
				         ${buildInputsJson} AS buildInputsText,
				         CASE WHEN json_valid(${referencesJson})
				                   AND coalesce(json_valid(${buildInputsJson}), 1)
				         THEN CASE WHEN json_type(${referencesJson}) = 'array'
				                        AND coalesce(json_type(${buildInputsJson}), 'array') = 'array'
				              THEN json_array_length(${referencesJson})
				                   + coalesce(json_array_length(${buildInputsJson}), 0)
				              END
				         END AS edgeCount
				  FROM ${schema.narInfos}
				  WHERE ${schema.narInfos.cacheId} = ${cache.id}
				    AND ${inArray(schema.narInfos.storePathHash, hashes)}
				)
			`);

			for (const row of rows) {
				if (row.edgeCount === null) {
					lists.set(row.storePathHash, 'invalid');
					continue;
				}

				if (row.referencesJson === null) {
					lists.set(row.storePathHash, {
						kind: 'too-many',
						edgeCount: row.edgeCount
					});
					continue;
				}

				const references = listedStorePathHashes(row.referencesJson);
				const buildInputs =
					row.buildInputsJson === null
						? []
						: listedStorePathHashes(row.buildInputsJson);

				lists.set(
					row.storePathHash,
					references === undefined || buildInputs === undefined
						? 'invalid'
						: { kind: 'edges', references, buildInputs }
				);
			}
		}

		return lists;
	}

	/**
	Walks the frontier until the budget is spent or the mark completes.

	The run keeps the paths that it discovers, and its position in the edges of
	a path that needs several steps, in memory. It writes both once, when the
	run stops, so a path that the run discovers and marks never enters the
	stored frontier. A step that throws can leave a path marked before its edges
	are queued, so both are also written before the error propagates. The run
	and these writes share one transaction. When one of the writes fails, the
	transaction rolls back the run's marks, so the next pass repeats the run;
	committing the marks alone would leave edges of marked paths unqueued.
	*/
	private advanceMark(
		cache: ResolvedCache,
		scan: StoredScan
	): { readonly complete: boolean } {
		type MarkRunEnd =
			| { readonly kind: MarkWalkStop }
			| { readonly kind: 'failed'; readonly error: unknown };

		const walk: MarkRun = {
			position: {
				markStorePathHash: scan.markStorePathHash ?? undefined,
				referenceCursor: scan.referenceCursor
			},
			queue: new Set(),
			resolved: new Set()
		};
		const failure: { step?: { readonly error: unknown } } = {};
		let run: MarkRunEnd;

		try {
			run = this.#context.db.transaction((): MarkRunEnd => {
				let stop: MarkWalkStop;

				try {
					stop = this.walkFrontier(cache, walk);
				} catch (error) {
					failure.step = { error };
					this.saveMarkRun(cache, scan, walk);

					return { kind: 'failed', error };
				}

				if (stop === 'paused') {
					this.saveMarkRun(cache, scan, walk);
				}

				return { kind: stop };
			});
		} catch (error) {
			if (failure.step === undefined) {
				throw error;
			}

			rootLogger().warn('mark walk position write failed', {
				cache: cache.scope,
				error
			});
			throw failure.step.error;
		}

		if (run.kind === 'failed') {
			throw run.error;
		}

		if (run.kind === 'paused') {
			return { complete: false };
		}

		return { complete: this.finishMark(cache, scan) };
	}

	private saveMarkRun(
		cache: ResolvedCache,
		scan: StoredScan,
		{ position, queue }: MarkRun
	): void {
		this.insertFrontier(cache, [...queue]);

		if (
			position.markStorePathHash === (scan.markStorePathHash ?? undefined) &&
			position.referenceCursor === scan.referenceCursor
		) {
			return;
		}

		this.updateScan(cache, {
			markStorePathHash: position.markStorePathHash ?? sql`null`,
			referenceCursor: position.referenceCursor
		});
	}

	/**
	Runs mark steps until the frontier is empty or the budget is spent. The
	budget is consulted after a step, so the first one always runs. The run
	stops while the budget still covers the frontier rows that `saveMarkRun`
	writes for the queued paths.
	*/
	private walkFrontier(cache: ResolvedCache, run: MarkRun): MarkWalkStop {
		for (;;) {
			const { markStorePathHash } = run.position;

			if (markStorePathHash !== undefined) {
				this.markEdgePage(cache, run, markStorePathHash);
			} else if (!this.markFrontierPage(cache, run)) {
				return 'frontier-empty';
			}

			if (rowsRemaining() <= rowsPerQueuedPath * run.queue.size) {
				return 'paused';
			}
		}
	}

	private frontierPage(
		cache: ResolvedCache,
		run: MarkRun
	): readonly StorePathHash[] {
		if (run.queue.size > 0) {
			return run.queue.values().take(phaseStepSize).toArray();
		}

		return this.#context.db
			.select({
				storePathHash: schema.garbageCollectionFrontier.storePathHash
			})
			.from(schema.garbageCollectionFrontier)
			.where(eq(schema.garbageCollectionFrontier.cacheId, cache.id))
			.orderBy(asc(schema.garbageCollectionFrontier.storePathHash))
			.limit(phaseStepSize)
			.all()
			.map((row) => row.storePathHash);
	}

	/**
	Marks a page of queued paths and queues the paths that they refer to.
	Returns false when no path is queued.

	The page ends before a path that has too many edges for one step, or whose
	stored edges are invalid. When that path comes first, the step only marks
	it and moves the walk position to it, and `markEdgePage` then walks its
	edges or reports the fault.
	*/
	private markFrontierPage(cache: ResolvedCache, run: MarkRun): boolean {
		const queued = this.frontierPage(cache, run);
		const [first] = queued;

		if (first === undefined) {
			return false;
		}

		const lists = this.readEdgeLists(cache, queued, phaseStepSize);
		const page: StorePathHash[] = [];
		const references: StorePathHash[] = [];
		const buildInputs: StorePathHash[] = [];

		for (const storePathHash of queued) {
			const edges = lists.get(storePathHash);

			if (
				edges === 'invalid' ||
				edges?.kind === 'too-many' ||
				references.length + buildInputs.length >= maxEdgesPerMarkStep
			) {
				break;
			}

			page.push(storePathHash);
			references.push(...(edges?.references ?? []));
			buildInputs.push(...(edges?.buildInputs ?? []));
		}

		if (page.length === 0) {
			this.recordMarks(cache, run, [first]);
			run.position.markStorePathHash = first;
			run.position.referenceCursor = -1;

			return true;
		}

		// Queue the page's children before marking and removing the page from the
		// frontier. A lookup failure in `queueUnmarked` commits inside `advanceMark`
		// without a per-path cursor, so removing the page first would orphan its
		// unmarked children on the next pass.
		const pageSet = new Set(page);
		this.queueUnmarked(cache, run, {
			references: references.filter((hash) => !pageSet.has(hash)),
			buildInputs: buildInputs.filter((hash) => !pageSet.has(hash))
		});
		this.recordMarks(cache, run, page);

		return true;
	}

	// Walks one step of the edges of a marked path.
	private markEdgePage(
		cache: ResolvedCache,
		run: MarkRun,
		storePathHash: StorePathHash
	): void {
		const { position } = run;
		const counts = this.edgeCounts(cache, storePathHash);
		const edgeCount = counts.references + counts.buildInputs;
		const first = position.referenceCursor + 1;
		const end = Math.min(first + phaseStepSize, edgeCount);
		const positions: EdgePosition[] = [];

		for (let index = first; index < end; index += 1) {
			positions.push(
				index < counts.references
					? { column: 'references', path: `$[${String(index)}]` }
					: {
							column: 'build-inputs',
							path: `$[${String(index - counts.references)}]`
						}
			);
		}

		const references: StorePathHash[] = [];
		const buildInputs: StorePathHash[] = [];

		for (const edge of this.readEdges(cache, storePathHash, positions)) {
			const hash = this.edgeHash(storePathHash, edge);

			if (edge.column === 'build-inputs') {
				buildInputs.push(hash);
				continue;
			}

			references.push(hash);
		}

		this.queueUnmarked(cache, run, { references, buildInputs });

		if (end < edgeCount) {
			position.referenceCursor = end - 1;

			return;
		}

		position.markStorePathHash = undefined;
		position.referenceCursor = -1;
	}

	private recordMarks(
		cache: ResolvedCache,
		run: MarkRun,
		storePathHashes: readonly StorePathHash[]
	): void {
		for (const hashes of jsonValueLists(storePathHashes)) {
			this.#context.db
				.insert(schema.garbageCollectionMarks)
				.select(hashes.insertSource([sql`${cache.id}`, hashes.element()]))
				.onConflictDoNothing()
				.run();
			this.#context.db
				.delete(schema.garbageCollectionFrontier)
				.where(
					and(
						eq(schema.garbageCollectionFrontier.cacheId, cache.id),
						inArray(schema.garbageCollectionFrontier.storePathHash, hashes)
					)
				)
				.run();
		}

		for (const storePathHash of storePathHashes) {
			run.queue.delete(storePathHash);
			run.resolved.add(storePathHash);
		}
	}

	/**
	Queues the references without a mark, and the build inputs that have no
	mark and have a narinfo row in the cache.

	Build inputs are often absent from the cache, and many paths list the same
	absent inputs. Queuing an absent one would write a mark for it on every
	scan. The scan does not need that mark. When an absent input is published
	during the mark or collect phase, the narinfo insert barrier queues it. When
	it is published earlier, the walk of the path that needs it finds it present.
	*/
	private queueUnmarked(
		cache: ResolvedCache,
		run: MarkRun,
		edges: {
			readonly references: readonly StorePathHash[];
			readonly buildInputs: readonly StorePathHash[];
		}
	): void {
		const unresolved = new Set(
			[...edges.references, ...edges.buildInputs].filter(
				(hash) => !run.resolved.has(hash)
			)
		);

		for (const hash of unresolved) {
			run.resolved.add(hash);
		}

		const marked = this.existingMarks(cache, [...unresolved]);

		for (const hash of marked) {
			unresolved.delete(hash);
		}

		for (const hash of edges.references) {
			if (unresolved.delete(hash)) {
				run.queue.add(hash);
			}
		}

		const presentInputs = this.presentPaths(cache, [...unresolved]);

		for (const hash of presentInputs) {
			run.queue.add(hash);
		}
	}

	/**
	An empty cursor means collection has not started. Preserve a non-empty
	cursor when returning from marking so collection resumes after the last
	scanned hash and does not repeat the empty-cache guard.

	The guard confirms the present seed that the seed phases recorded. The
	marks cannot decide it: the narinfo insert barrier marks every path that
	arrives during the scan, whether or not anything retains it. When the
	recorded seed has lost its narinfo row, the scan ends without collecting.
	The deletion sets `inputs_changed`, so the next scan seeds again and
	decides the cache.
	*/
	private finishMark(cache: ResolvedCache, scan: StoredScan): boolean {
		if (
			scan.cursor === '' &&
			!scan.allowEmptyCollection &&
			!this.isSeedStillPresent(cache, scan)
		) {
			this.finishScan(cache);
			return true;
		}

		this.updateScan(cache, {
			phase: 'collect',
			markStorePathHash: sql`null`,
			referenceCursor: -1
		});
		return false;
	}

	private hasQueuedPaths(cache: ResolvedCache): boolean {
		return (
			this.#context.db
				.select({ one: sql`1` })
				.from(schema.garbageCollectionFrontier)
				.where(eq(schema.garbageCollectionFrontier.cacheId, cache.id))
				.limit(1)
				.get() !== undefined
		);
	}

	// A mark for the narinfo row considered by the outer query.
	private markedPath(cache: ResolvedCache) {
		return this.#context.db
			.select({ one: sql`1` })
			.from(schema.garbageCollectionMarks)
			.where(
				and(
					eq(schema.garbageCollectionMarks.cacheId, cache.id),
					eq(
						schema.garbageCollectionMarks.storePathHash,
						schema.narInfos.storePathHash
					)
				)
			);
	}

	/**
	Deletes the narinfo rows of the cache that meet `condition` and have no
	upload in flight, and queues exactly the deleted versions for deletion.
	Returns their number.
	*/
	private deletePaths(
		cache: ResolvedCache,
		now: IsoTimestamp,
		condition: SQL | undefined
	): number {
		return this.#context.db.transaction((tx) => {
			const settled = notExists(
				inFlightUploadSelect(this.#context.db, cache.id)
			);
			const collected = tx
				.delete(schema.narInfos)
				.where(and(eq(schema.narInfos.cacheId, cache.id), condition, settled))
				.returning({
					storePathHash: schema.narInfos.storePathHash,
					narHash: schema.narInfos.narHash,
					generation: schema.narInfos.generation
				})
				.all();

			this.#deletionQueue.enqueueNarInfoDeletions(tx, cache, collected, now);

			return collected.length;
		});
	}

	private resolveInMemoryEdges(
		cache: ResolvedCache,
		storePathHash: StorePathHash,
		listed: EdgeList | undefined,
		remainingEdges: number
	): ResolvedEdgeList | undefined {
		if (listed === undefined || listed === 'invalid') {
			return undefined;
		}

		if (listed.kind === 'edges') {
			return listed;
		}

		if (listed.edgeCount > remainingEdges) {
			return undefined;
		}

		const full = this.readEdgeLists(cache, [storePathHash], remainingEdges).get(
			storePathHash
		);

		return full === undefined || full === 'invalid' || full.kind !== 'edges'
			? undefined
			: full;
	}

	/**
	Selects the paths of the cache that nothing retains, or returns undefined
	when memory is the wrong place to decide them: the cache has too many
	edges, or a retained path has stored edges that are not valid.

	The seeds are read as a property of each narinfo row, so the cost does not
	depend on how many roots retain the same path. A seed or an edge that the
	cache has no narinfo row for reaches nothing and is ignored.
	*/
	private unreachablePaths(
		cache: ResolvedCache,
		canCollectWithoutSeeds: boolean
	): readonly StorePathHash[] | undefined {
		const seedCondition = sql.join(
			seedSources.map(
				(source) => sql`EXISTS (
					SELECT 1 FROM ${source.table}
					WHERE ${source.cacheId} = ${cache.id}
					  AND ${source.storePathHash} = ${schema.narInfos.storePathHash}
				)`
			),
			sql` OR `
		);
		const rows = this.#context.db.all<{
			storePathHash: StorePathHash;
			isSeed: number;
		}>(sql`
			SELECT ${schema.narInfos.storePathHash} AS storePathHash, (${seedCondition}) AS isSeed
			FROM ${schema.narInfos}
			WHERE ${schema.narInfos.cacheId} = ${cache.id}
			ORDER BY ${schema.narInfos.storePathHash}
		`);
		const queue = rows
			.filter((row) => row.isSeed === 1)
			.map((row) => row.storePathHash);

		if (!canCollectWithoutSeeds && queue.length === 0) {
			return [];
		}

		const unreached = new Set(rows.map((row) => row.storePathHash));

		for (const seed of queue) {
			unreached.delete(seed);
		}

		let edgeCount = 0;

		while (queue.length > 0) {
			const page = queue.splice(-phaseStepSize);
			const lists = this.readEdgeLists(cache, page, maxEdgesPerMarkStep);

			for (const storePathHash of page) {
				const edges = this.resolveInMemoryEdges(
					cache,
					storePathHash,
					lists.get(storePathHash),
					maxInMemoryEdges - edgeCount
				);

				if (edges === undefined) {
					return undefined;
				}

				edgeCount += edges.references.length + edges.buildInputs.length;

				if (edgeCount > maxInMemoryEdges) {
					return undefined;
				}

				for (const hash of [...edges.references, ...edges.buildInputs]) {
					if (unreached.delete(hash)) {
						queue.push(hash);
					}
				}
			}
		}

		return [...unreached];
	}

	/**
	Decides and collects a whole cache in one step without storing marks or a
	frontier, and returns the number of paths collected. Returns undefined,
	having written nothing, when the resumable scan must decide the cache.

	The scan must have expired its roots and grace deadlines and not have
	seeded yet. This method must stay synchronous: no request can then write
	between the reads and the deletions, which is why it needs no barrier. When
	stored edges are invalid, the resumable scan reports the fault and keeps
	the position that a later pass continues from.
	*/
	private collectInMemory(
		cache: ResolvedCache,
		now: IsoTimestamp,
		scan: ScanStart
	): number | undefined {
		if (
			scan.phase !== 'roots' ||
			scan.cursor !== '' ||
			isRowBudgetExhausted() ||
			!hasNarInfoCounts(this.#context.db) ||
			projectedStorePathCount(this.#context.db, cache) > maxInMemoryPaths
		) {
			return undefined;
		}

		const unreachable = this.unreachablePaths(cache, scan.allowEmptyCollection);

		if (
			unreachable === undefined ||
			unreachable.length > maxInMemoryDeletions
		) {
			return undefined;
		}

		return sum(
			chunk(unreachable, phaseStepSize)
				.flatMap((page) => jsonValueLists(page))
				.map((hashes) =>
					this.deletePaths(
						cache,
						now,
						inArray(schema.narInfos.storePathHash, hashes)
					)
				)
		);
	}

	/**
	Collects the unreachable paths of one step.

	The step reads a page and deletes from that page. A delete that searched
	for collectable paths itself would scan past every marked path until it
	found its limit, however far that is.
	*/
	private advanceCollect(
		cache: ResolvedCache,
		now: IsoTimestamp,
		cursor: string
	): {
		readonly pathsCollected: number;
		readonly complete: boolean;
	} {
		const page = phaseStepSize;
		const rows = this.#context.db
			.select({
				storePathHash: schema.narInfos.storePathHash,
				narHash: schema.narInfos.narHash,
				generation: schema.narInfos.generation
			})
			.from(schema.narInfos)
			.where(
				and(
					eq(schema.narInfos.cacheId, cache.id),
					sql`${schema.narInfos.storePathHash} > ${cursor}`
				)
			)
			.orderBy(asc(schema.narInfos.storePathHash))
			.limit(page + 1)
			.all();
		const batch = rows.slice(0, page);
		let pathsCollected = 0;

		// Unprocessed frontier rows can reference a candidate for deletion.
		// Keep this condition even if the caller changes the phase order.
		const markIsCurrent = notExists(
			this.#context.db
				.select({ one: sql`1` })
				.from(schema.garbageCollectionFrontier)
				.where(eq(schema.garbageCollectionFrontier.cacheId, cache.id))
		);

		const unmarked = notExists(this.markedPath(cache));

		for (const paths of jsonRowLists(batch)) {
			const condition = and(
				paths.matches({
					storePathHash: schema.narInfos.storePathHash,
					generation: schema.narInfos.generation
				}),
				unmarked,
				markIsCurrent
			);
			pathsCollected += this.deletePaths(cache, now, condition);
		}

		if (rows.length > batch.length) {
			this.updateScan(cache, {
				cursor: batch.at(-1)?.storePathHash ?? cursor
			});
		} else {
			this.finishScan(cache);
		}

		return { pathsCollected, complete: rows.length <= batch.length };
	}

	// Deletes one step of the grace deadlines that have passed and reports
	// whether any remain.
	private expireGraceStep(
		cache: ResolvedCache,
		now: IsoTimestamp
	): { readonly hasMoreDeadlines: boolean } {
		const page = phaseStepSize;
		const due = this.#context.db
			.select({ storePathHash: schema.retentionGrace.storePathHash })
			.from(schema.retentionGrace)
			.where(
				and(
					eq(schema.retentionGrace.cacheId, cache.id),
					lte(schema.retentionGrace.retainUntil, now)
				)
			)
			.orderBy(asc(schema.retentionGrace.storePathHash))
			.limit(page);
		const expired = this.#context.db
			.delete(schema.retentionGrace)
			.where(
				and(
					eq(schema.retentionGrace.cacheId, cache.id),
					inArray(schema.retentionGrace.storePathHash, due)
				)
			)
			.returning({ storePathHash: schema.retentionGrace.storePathHash })
			.all();

		if (expired.length < page) {
			return { hasMoreDeadlines: false };
		}

		const remaining = this.#context.db
			.select({ one: sql`1` })
			.from(schema.retentionGrace)
			.where(
				and(
					eq(schema.retentionGrace.cacheId, cache.id),
					lte(schema.retentionGrace.retainUntil, now)
				)
			)
			.limit(1)
			.get();

		return { hasMoreDeadlines: remaining !== undefined };
	}

	/**
	SQLite drops a table's triggers when a migration rebuilds it. Do not
	collect against marks, or decide that a cache needs no scan, until every
	collection trigger is restored.
	*/
	private assertTriggersPresent(): void {
		const present = new Set(
			this.#context.db
				.all<{ name: string }>(
					sql`SELECT name FROM sqlite_master
					    WHERE type = 'trigger'
					      AND (name GLOB ${`${barrierTriggerPrefix}*`}
					        OR name GLOB ${`${inputTriggerPrefix}*`}
					        OR name GLOB ${`${graceProjectionTriggerPrefix}*`})`
				)
				.map((row) => row.name)
		);
		const missing = collectionTriggers
			.map((trigger) => trigger.name)
			.filter((name) => !present.has(name));

		if (missing.length > 0) {
			throw new GarbageCollectionBarrierMissingError(missing);
		}
	}

	/**
	Advances the collection scan of one cache. When the scan starts in this
	invocation, or the input flag was clear before it, the flag is clear
	afterwards.

	This method must stay synchronous. No request can write while it runs, so
	every write to an input table during the call is the scan's own, which the
	scan already accounts for. The explicit return type makes an `async`
	version fail to compile.
	*/
	private collectUnreachable(
		cache: ResolvedCache,
		now: IsoTimestamp
	): UnreachableCollection {
		const stored = this.scanRow(cache);

		// A pass that skipped the cache can leave the close-history cursor in
		// the middle of the events. The scan's root expiry must read the events
		// from the first one, or it misses an event that a removed root needed.
		if (stored === undefined) {
			new CacheClosureService(this.#context).restartHistory(cache);
		}

		const isAccounted =
			stored === undefined || this.inputs.state(cache)?.inputsChanged === false;
		let advanced: Omit<UnreachableCollection, 'hasMoreWork'>;

		try {
			advanced = this.advanceScan(cache, now, stored);
		} catch (error) {
			// Without a scan row, only the flag makes the next pass scan the cache.
			if (isAccounted && this.scanRow(cache) !== undefined) {
				this.inputs.clearChanged(cache);
			}

			throw error;
		}

		const hasMoreWork = this.scanRow(cache) !== undefined;

		if (!hasMoreWork) {
			this.inputs.recordCompletion(cache, now, {
				shouldClearChanged: isAccounted
			});
		} else if (
			isAccounted &&
			this.inputs.state(cache)?.inputsChanged !== false
		) {
			this.inputs.clearChanged(cache);
		}

		return { ...advanced, hasMoreWork };
	}

	private advanceRootExpiry(
		cache: ResolvedCache,
		now: IsoTimestamp,
		progress: ExpiryProgress
	): void {
		const { scan } = progress;
		const expired = this.expireRoots(cache, now);
		// The scan seeds only after every release of the cache is drained, so the
		// paths of a root that expires in this scan can be collected in it once
		// their grace has passed.
		const drained = expired.hasMoreExpiredRoots
			? undefined
			: this.releases.drain(cache);

		progress.rootsExpired += expired.rootsExpired;
		progress.rootTargetsExpired += drained?.targetsReleased ?? 0;
		// Report what the last step saw, not what any step saw: a later step can
		// finish the roots an earlier one left behind.
		progress.hasMoreExpiredRoots =
			expired.hasMoreExpiredRoots || drained?.hasMore === true;
		progress.scan = {
			...scan,
			allowEmptyCollection:
				scan.allowEmptyCollection ||
				expired.rootsExpired > 0 ||
				this.cacheGraceManaged(cache),
			...(!progress.hasMoreExpiredRoots && { phase: 'expire-grace' })
		};
	}

	private advanceGraceExpiry(
		cache: ResolvedCache,
		now: IsoTimestamp,
		progress: ExpiryProgress
	): void {
		const { scan } = progress;
		const expired = this.expireGraceStep(cache, now);
		// The seed phases need a cache without marks or frontier rows. A mark that
		// a discarded scan left would stop this scan from following the marked
		// path's references. The seed phases queue every root target and grace
		// path again, so no frontier row is needed.
		const isCleared =
			!expired.hasMoreDeadlines && this.deleteScanStateStep(cache);

		progress.scan = {
			...scan,
			allowEmptyCollection:
				scan.allowEmptyCollection || this.cacheGraceManaged(cache),
			...(isCleared && { phase: 'roots' })
		};
	}

	/**
	Runs the expiry phases, and returns whether they are complete with budget
	left. The caller stores `progress.scan`.
	*/
	private advanceExpiry(
		cache: ResolvedCache,
		now: IsoTimestamp,
		progress: ExpiryProgress
	): boolean {
		while (
			progress.scan.phase === 'expire-roots' ||
			progress.scan.phase === 'expire-grace'
		) {
			if (progress.scan.phase === 'expire-roots') {
				this.advanceRootExpiry(cache, now, progress);
			} else {
				this.advanceGraceExpiry(cache, now, progress);
			}

			if (isRowBudgetExhausted()) {
				return false;
			}
		}

		return true;
	}

	/**
	Advances one cache's collection scan until the invocation's row budget is
	spent, leaving the phase it stopped in recorded for the next invocation.

	The scan row is written only when the scan outlives the expiry phases of
	this invocation: when the budget is spent, when a step throws, or when the
	resumable scan takes over from the in-memory one.

	The phases draw on one budget in sequence, so an expensive early phase can
	leave a later one nothing to spend. That does not starve the later phase,
	because the input of each phase drains within a scan: a root expires once,
	a grace row is deleted as it is processed, the seed set is fixed when the
	scan starts, the mark frontier shrinks as paths are marked, and a collected
	path is deleted. The expensive phase is therefore cheap on the next
	invocation, which follows immediately because the pass re-arms its alarm
	while work remains.
	*/
	private advanceScan(
		cache: ResolvedCache,
		now: IsoTimestamp,
		stored: StoredScan | undefined
	): Omit<UnreachableCollection, 'hasMoreWork'> {
		const progress: ExpiryProgress = {
			scan: stored ?? newScan,
			rootsExpired: 0,
			rootTargetsExpired: 0,
			hasMoreExpiredRoots: false
		};
		const save = (): void => {
			if (progress.scan !== stored) {
				this.saveScanStart(cache, progress.scan);
			}
		};
		let isExpiryComplete: boolean;
		let collectedInMemory: number | undefined;

		try {
			isExpiryComplete = this.advanceExpiry(cache, now, progress);
			collectedInMemory = isExpiryComplete
				? this.collectInMemory(cache, now, progress.scan)
				: undefined;
		} catch (error) {
			save();
			throw error;
		}

		const { rootsExpired, rootTargetsExpired, hasMoreExpiredRoots } = progress;
		const expired = { rootsExpired, rootTargetsExpired, hasMoreExpiredRoots };

		if (collectedInMemory !== undefined) {
			// The barrier can have queued paths since an earlier invocation stored
			// the scan, so a stored scan still ends through the `clear` phase.
			if (stored !== undefined) {
				this.finishScan(cache);
				this.advanceStoredScan(cache, now);
			}

			return { ...expired, pathsCollected: collectedInMemory };
		}

		save();

		return {
			...expired,
			pathsCollected: isExpiryComplete ? this.advanceStoredScan(cache, now) : 0
		};
	}

	/**
	Advances the seed, mark, collect and clear phases of the stored scan until
	the budget is spent or the scan ends. Returns the number of paths
	collected.
	*/
	private advanceStoredScan(cache: ResolvedCache, now: IsoTimestamp): number {
		let pathsCollected = 0;
		let scan = this.scanRow(cache);

		while (scan !== undefined) {
			pathsCollected += this.advanceStoredPhase(cache, now, scan);

			if (isRowBudgetExhausted()) {
				break;
			}

			scan = this.scanRow(cache);
		}

		return pathsCollected;
	}

	private advanceStoredPhase(
		cache: ResolvedCache,
		now: IsoTimestamp,
		scan: StoredScan
	): number {
		if (scan.phase === 'clear') {
			if (this.deleteScanStateStep(cache)) {
				this.#context.db
					.delete(schema.garbageCollectionScans)
					.where(eq(schema.garbageCollectionScans.cacheId, cache.id))
					.run();
			}

			return 0;
		}

		const seedSource = seedSources.find(
			(candidate) => candidate.phase === scan.phase
		);

		if (seedSource !== undefined) {
			this.advanceSeed(cache, seedSource, scan);

			return 0;
		}

		if (scan.phase === 'mark') {
			this.advanceMark(cache, scan);

			return 0;
		}

		// Preserve the collection cursor while following newly queued references.
		if (this.hasQueuedPaths(cache)) {
			this.updateScan(cache, { phase: 'mark' });

			return 0;
		}

		return this.advanceCollect(cache, now, scan.cursor).pathsCollected;
	}

	private cacheGraceManaged(cache: ResolvedCache): boolean {
		const row = this.#context.db
			.select({ graceManaged: schema.cacheIdentities.graceManaged })
			.from(schema.cacheIdentities)
			.where(eq(schema.cacheIdentities.id, cache.id))
			.get();

		return row?.graceManaged ?? false;
	}

	// Pending rows own their staging keys. The orphan scan must not delete those
	// objects even when the rows appear after its R2 listing began.
	private trackedStagingKeys(keys: readonly string[]): ReadonlySet<string> {
		const tracked = new Set<string>();
		const uniqueKeys = [...new Set(keys)].map((key) =>
			r2ObjectKeySchema.parse(key)
		);

		for (const keys of jsonValueLists(uniqueKeys)) {
			const uploadMatches = this.#context.db
				.select({ r2Key: schema.pendingUploads.r2Key })
				.from(schema.pendingUploads)
				.where(
					and(
						inArray(schema.pendingUploads.r2Key, keys),
						sql`(${schema.pendingUploads.recoveryDeadline} IS NULL OR ${schema.pendingUploads.recoveryDeadline} > ${new Date().toISOString()})`
					)
				)
				.all();
			const attestationMatches = this.#context.db
				.select({ r2Key: schema.pendingAttestations.r2Key })
				.from(schema.pendingAttestations)
				.where(inArray(schema.pendingAttestations.r2Key, keys))
				.all();

			for (const match of [...uploadMatches, ...attestationMatches]) {
				tracked.add(match.r2Key);
			}
		}

		const operationIds = keys.flatMap((key) => {
			if (!key.startsWith(publicationStagingPrefix)) {
				return [];
			}
			const parsed = uploadIdSchema.safeParse(
				key.split('/', 4)[3]?.replace(/\.nar\.zst$/u, '')
			);
			return parsed.success ? parsed.data : [];
		});
		for (const page of jsonValueLists(operationIds)) {
			const operations = this.#context.db
				.select()
				.from(schema.publicationOperations)
				.where(
					and(
						inArray(schema.publicationOperations.id, page),
						eq(schema.publicationOperations.state, 'accepted'),
						sql`${schema.publicationOperations.recoveryDeadline} > ${new Date().toISOString()}`
					)
				)
				.all();
			for (const operation of operations) {
				const key = publicationStagingKey(
					this.#context.requireTenant(),
					pushIdSchema.parse(operation.pushId),
					operation.id
				);
				if (keys.includes(key)) {
					tracked.add(key);
				}
			}
		}

		return tracked;
	}

	// Require both an absent pending row and an age beyond the upload grace. The
	// age check protects an in-flight upload whose row was missing from the snapshot.
	private isReclaimableOrphan(
		object: R2Object,
		tracked: ReadonlySet<string>,
		orphanBefore: number
	): boolean {
		return !tracked.has(object.key) && object.uploaded.getTime() < orphanBefore;
	}

	private async orphanStagingResumeKey(
		prefix: string
	): Promise<string | undefined> {
		const stored = await this.#context.ctx.storage.get(
			prefix === stagingPrefix
				? orphanStagingResumeStorageKey
				: `${orphanStagingResumeStorageKey}:v2`
		);

		return typeof stored === 'string' ? stored : undefined;
	}

	private async saveOrphanStagingResumeKey(
		resumeAfter: string | undefined,
		prefix: string
	): Promise<void> {
		if (resumeAfter === undefined) {
			await this.#context.ctx.storage.delete(
				prefix === stagingPrefix
					? orphanStagingResumeStorageKey
					: `${orphanStagingResumeStorageKey}:v2`
			);
			return;
		}

		await this.#context.ctx.storage.put(
			prefix === stagingPrefix
				? orphanStagingResumeStorageKey
				: `${orphanStagingResumeStorageKey}:v2`,
			resumeAfter
		);
	}

	// List staging objects from the stored resume key until the object or page
	// cap is reached. Load tracked rows only after finding an object, so an empty
	// staging prefix reads no rows. Later passes and the lifecycle rule handle
	// the remainder.
	private async collectOrphanStagingKeys(
		orphanBefore: number,
		prefix: string,
		budget: StagingCollectionBudget
	): Promise<OrphanStagingScan> {
		const keys: R2ObjectKey[] = [];
		const ownership = new StagingKeyOwnership(() =>
			this.#context.pushCredentials()
		);
		const startAfter = await this.orphanStagingResumeKey(prefix);
		let resumeAfter = startAfter;
		let cursor: string | undefined;

		do {
			const listed = await this.#context.env.BLOBS.list({
				prefix,
				limit: orphanListPageSize,
				...(cursor === undefined ? { startAfter } : { cursor })
			});
			budget.pages -= 1;
			const tracked = this.trackedStagingKeys(
				listed.objects.map((object) => object.key)
			);

			for (const object of listed.objects) {
				if (budget.keys === 0) {
					return { keys, resumeAfter, wasCapped: true };
				}

				if (
					this.isReclaimableOrphan(object, tracked, orphanBefore) &&
					(prefix === stagingPrefix
						? await ownership.isOwn(object.key)
						: !(await this.hasPublicationLease(object.key)))
				) {
					keys.push(r2ObjectKeySchema.parse(object.key));
					budget.keys -= 1;
				}

				resumeAfter = object.key;
			}

			cursor = listed.truncated ? listed.cursor : undefined;

			if (cursor !== undefined && budget.pages === 0) {
				return { keys, resumeAfter, wasCapped: true };
			}
		} while (cursor !== undefined);

		return { keys, resumeAfter: undefined, wasCapped: false };
	}

	private async hasPublicationLease(key: string): Promise<boolean> {
		const segment = key.split('/', 3)[2];
		if (segment === undefined) {
			return false;
		}
		const push = wellFormedPushId(segment);
		return (
			push !== undefined && (await this.#context.pushCredentials().verify(push))
		);
	}

	private async reclaimOrphanStaging(
		logger: Logger,
		now: Date,
		prefix: string,
		budget: StagingCollectionBudget
	): Promise<number> {
		if (budget.pages === 0 || budget.keys === 0) {
			return 0;
		}
		const orphanBefore = now.getTime() - orphanStagingGraceMs;
		let scan: OrphanStagingScan;

		try {
			scan = await this.collectOrphanStagingKeys(
				orphanBefore,
				prefix === publicationStagingPrefix
					? `${prefix}${this.#context.requireTenant()}/`
					: prefix,
				budget
			);
		} catch (error) {
			if (
				!(error instanceof TenantNotConfiguredError) &&
				!(error instanceof PushIdSigningKeyMissingError)
			) {
				throw error;
			}

			// Without the issuer, the scan cannot tell which keys belong to this
			// tenant. Skip the scan so the rest of the pass still completes.
			logger.warn('orphan staging scan cannot check push ID ownership', {
				error
			});

			return 0;
		}

		const { keys, resumeAfter, wasCapped } = scan;

		// Recheck tracking under the gate and delete outside it. A key that is
		// untracked at the recheck stays untracked during the delete:
		// - legacy negotiation creates a new key for every upload;
		// - this scan selected only `staging-v2/` keys whose push ID does not
		//   verify. New admission records an operation, and a repair records a
		//   pending row, only when the push ID verified before the gate and has
		//   not expired inside it;
		// - the recheck treats an accepted operation's key as tracked until its
		//   recovery deadline, and admission refuses a resend after that
		//   deadline inside the gate.
		for (const batch of chunk(keys, maxR2DeleteKeys)) {
			const untracked = await this.#context.criticalSection(() => {
				const tracked = this.trackedStagingKeys(batch);
				return Promise.resolve(batch.filter((key) => !tracked.has(key)));
			});
			await deleteObjects(this.#context.env.BLOBS, untracked);
		}
		await this.saveOrphanStagingResumeKey(resumeAfter, prefix);

		if (wasCapped) {
			logger.debug('orphan staging scan hit the per-run cap', {
				reclaimed: keys.length
			});
		}

		return keys.length;
	}

	private tenantCollectionCache(): ResolvedCache | undefined {
		const current = this.#context.db
			.select({ cache: schema.garbageCollectionTenantRuns.cacheId })
			.from(schema.garbageCollectionTenantRuns)
			.where(eq(schema.garbageCollectionTenantRuns.id, 1))
			.get();

		if (current !== undefined) {
			return this.#context.cacheRepository.resolvedForId(current.cache);
		}

		// nextCacheIdentity visits only larger identities. Start in the
		// same order so no cache is skipped.
		const first = this.#context.db
			.select({ cache: schema.garbageCollectionInputs.cacheId })
			.from(schema.garbageCollectionInputs)
			.orderBy(asc(schema.garbageCollectionInputs.cacheId))
			.limit(1)
			.get();

		if (first === undefined) {
			return undefined;
		}

		const cache = this.#context.cacheRepository.resolvedForId(first.cache);

		this.#context.db
			.insert(schema.garbageCollectionTenantRuns)
			.values({
				id: 1,
				cacheId: cache.id
			})
			.run();

		return cache;
	}

	private nextCacheIdentity(after: ResolvedCache): ResolvedCache | undefined {
		const row = this.#context.db
			.select({ cache: schema.garbageCollectionInputs.cacheId })
			.from(schema.garbageCollectionInputs)
			.where(gt(schema.garbageCollectionInputs.cacheId, after.id))
			.orderBy(asc(schema.garbageCollectionInputs.cacheId))
			.limit(1)
			.get();

		return row === undefined
			? undefined
			: this.#context.cacheRepository.resolvedForId(row.cache);
	}

	private saveTenantCollection(next: ResolvedCache | undefined): void {
		if (next === undefined) {
			this.#context.db
				.delete(schema.garbageCollectionTenantRuns)
				.where(eq(schema.garbageCollectionTenantRuns.id, 1))
				.run();
			return;
		}

		this.#context.db
			.update(schema.garbageCollectionTenantRuns)
			.set({ cacheId: next.id })
			.where(eq(schema.garbageCollectionTenantRuns.id, 1))
			.run();
	}

	private collectRefreshCredentialMaintenance(now: IsoTimestamp): boolean {
		for (const table of [
			schema.legacyRefreshTokenMembers,
			schema.legacyRefreshTokenFamilies,
			schema.legacyRefreshTokens
		]) {
			this.#context.db.run(
				sql`DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} ORDER BY id LIMIT ${phaseStepSize})`
			);
		}
		this.#context.db
			.run(sql`UPDATE refresh_session_member SET successor_envelope = NULL, successor_expires_at = NULL
			WHERE id IN (SELECT id FROM refresh_session_member INDEXED BY refresh_session_member_successor_expiry_idx
			WHERE successor_expires_at IS NOT NULL AND successor_expires_at < ${now}
			ORDER BY successor_expires_at, id LIMIT ${phaseStepSize})`);
		return (
			this.#context.db.all<{ present: number }>(
				sql`SELECT 1 AS present FROM refresh_token_member LIMIT 1`
			).length > 0 ||
			this.#context.db.all<{ present: number }>(
				sql`SELECT 1 AS present FROM refresh_token_family LIMIT 1`
			).length > 0 ||
			this.#context.db.all<{ present: number }>(
				sql`SELECT 1 AS present FROM refresh_token LIMIT 1`
			).length > 0 ||
			this.#context.db.all<{ present: number }>(
				sql`SELECT 1 AS present FROM refresh_session_member INDEXED BY refresh_session_member_successor_expiry_idx WHERE successor_expires_at IS NOT NULL AND successor_expires_at < ${now} LIMIT 1`
			).length > 0
		);
	}

	private collectExpiredSubjectNonces(now: IsoTimestamp): boolean {
		const expired = this.#context.db
			.select({ nonce: schema.consumedSubjectNonces.nonce })
			.from(schema.consumedSubjectNonces)
			.where(lte(schema.consumedSubjectNonces.expiresAt, now))
			.orderBy(asc(schema.consumedSubjectNonces.expiresAt))
			.limit(phaseStepSize);
		const deleted = this.#context.db
			.delete(schema.consumedSubjectNonces)
			.where(inArray(schema.consumedSubjectNonces.nonce, expired))
			.returning({ nonce: schema.consumedSubjectNonces.nonce })
			.all();

		return deleted.length === phaseStepSize;
	}

	/**
	Deletes expired refresh-token families a step at a time until the budget is
	spent or none is left. A family row is deleted only after its last member,
	so a partly deleted family is found again by the next pass without a
	cursor.
	*/
	private collectExpiredRefreshFamilies(
		now: IsoTimestamp
	): ExpiredRefreshFamilyCollection {
		let familiesDeleted = 0;
		let membersDeleted = 0;

		for (;;) {
			const step = this.collectExpiredRefreshFamilyStep(now);
			familiesDeleted += step.familiesDeleted;
			membersDeleted += step.membersDeleted;

			if (!step.hasMoreWork || isRowBudgetExhausted()) {
				return {
					familiesDeleted,
					membersDeleted,
					hasMoreWork: step.hasMoreWork
				};
			}
		}
	}

	// A family can hold more members than one step deletes. Delete a step's worth
	// from the oldest expired family and keep the family until every member is
	// gone.
	private collectExpiredRefreshFamilyStep(
		now: IsoTimestamp
	): ExpiredRefreshFamilyCollection {
		const page = phaseStepSize;

		return this.#context.db.transaction((transaction) => {
			const family = transaction
				.select({ id: schema.refreshTokenFamilies.id })
				.from(schema.refreshTokenFamilies)
				.where(
					and(
						lte(schema.refreshTokenFamilies.expiresAt, now),
						collectableFamilyCondition()
					)
				)
				.orderBy(
					asc(schema.refreshTokenFamilies.expiresAt),
					asc(schema.refreshTokenFamilies.id)
				)
				.limit(1)
				.get();

			if (family === undefined) {
				return { familiesDeleted: 0, hasMoreWork: false, membersDeleted: 0 };
			}

			const candidates = transaction
				.select({ id: schema.refreshTokenMembers.id })
				.from(schema.refreshTokenMembers)
				.where(eq(schema.refreshTokenMembers.familyId, family.id))
				.orderBy(
					asc(schema.refreshTokenMembers.generation),
					asc(schema.refreshTokenMembers.id)
				)
				.limit(page + 1)
				.all();

			if (candidates.length > 0) {
				const members = transaction
					.select({ id: schema.refreshTokenMembers.id })
					.from(schema.refreshTokenMembers)
					.where(eq(schema.refreshTokenMembers.familyId, family.id))
					.orderBy(
						asc(schema.refreshTokenMembers.generation),
						asc(schema.refreshTokenMembers.id)
					)
					.limit(page);

				transaction
					.delete(schema.refreshTokenMembers)
					.where(inArray(schema.refreshTokenMembers.id, members))
					.run();
			}

			if (candidates.length > page) {
				return { familiesDeleted: 0, hasMoreWork: true, membersDeleted: page };
			}

			transaction
				.delete(schema.refreshTokenFamilies)
				.where(eq(schema.refreshTokenFamilies.id, family.id))
				.run();

			const next = transaction
				.select({ id: schema.refreshTokenFamilies.id })
				.from(schema.refreshTokenFamilies)
				.where(
					and(
						lte(schema.refreshTokenFamilies.expiresAt, now),
						collectableFamilyCondition()
					)
				)
				.limit(1)
				.get();

			return {
				familiesDeleted: 1,
				hasMoreWork: next !== undefined,
				membersDeleted: candidates.length
			};
		});
	}

	private collectExpiredRows(
		log: Logger,
		now: IsoTimestamp
	): ExpiredRowCollection {
		const hasMoreRefreshCredentialMaintenance =
			this.collectRefreshCredentialMaintenance(now);
		const hasMoreReplacementCleanups =
			this.#deletionQueue.queueDueReplacementCleanups(now);
		const expiredRefreshFamilies = this.collectExpiredRefreshFamilies(now);
		const hasMoreExpiredArchives = this.#context.planArchives.deleteExpired(
			now,
			phaseStepSize
		);
		const hasMoreExpiredAccessKeys = this.#context.accessKeys.deleteExpired(
			now,
			phaseStepSize
		);
		const hasMoreExpiredSubjectNonces = this.collectExpiredSubjectNonces(now);

		if (expiredRefreshFamilies.hasMoreWork) {
			log.warn(
				'refresh-token family backlog remains after bounded collection',
				{
					membersDeleted: expiredRefreshFamilies.membersDeleted,
					familiesDeleted: expiredRefreshFamilies.familiesDeleted
				}
			);
		}

		// `pending` and `committing` are live commit states, even after expiry;
		// verification may still resume them. Reap only uploads without a verdict
		// and terminal `servable`, `mismatch`, or `over-quota` uploads.
		const expiredUploads = this.#context.db.all<
			Pick<
				typeof schema.pendingUploads.$inferSelect,
				'id' | 'narHash' | 'r2Key'
			>
		>(
			sql`DELETE FROM pending_upload
			    WHERE id IN (
			      SELECT id FROM pending_upload INDEXED BY pending_upload_terminal_expires_at_idx
			      WHERE expires_at < ${now}
			        AND (verdict IS NULL OR verdict = 'servable' OR verdict = 'mismatch' OR verdict = 'over-quota')
			      ORDER BY expires_at, id
			      LIMIT ${maxPendingRowsDeletedPerRun}
			    )
			    RETURNING id, nar_hash AS narHash, r2_key AS r2Key`
		);
		const dueAttestations = this.#context.db
			.select({ id: schema.pendingAttestations.id })
			.from(schema.pendingAttestations)
			.where(lt(schema.pendingAttestations.expiresAt, now))
			.orderBy(asc(schema.pendingAttestations.expiresAt))
			.limit(maxPendingRowsDeletedPerRun);
		const expiredAttestations = this.#context.db
			.delete(schema.pendingAttestations)
			.where(inArray(schema.pendingAttestations.id, dueAttestations))
			.returning({ r2Key: schema.pendingAttestations.r2Key })
			.all();
		// A step that filled its page may have left more behind. The alarm runs
		// the next one, which stops when it finds nothing.
		const hasMorePendingRows =
			expiredUploads.length === maxPendingRowsDeletedPerRun ||
			expiredAttestations.length === maxPendingRowsDeletedPerRun;

		if (hasMorePendingRows) {
			log.warn('pending staging backlog remains after bounded collection', {
				uploadsDeleted: expiredUploads.length,
				attestationsDeleted: expiredAttestations.length
			});
		}

		// Delete only private staging objects here. A reuse upload points at the
		// shared canonical NAR, whose lifetime is owned by the global reaper.
		const stagingKeys = [
			...expiredUploads
				.filter((upload) => upload.r2Key !== narObjectKey(upload.narHash))
				.map((upload) => upload.r2Key),
			...expiredAttestations.map((upload) => upload.r2Key)
		];

		return {
			pendingUploadsDeleted: expiredUploads.length,
			pendingAttestationsDeleted: expiredAttestations.length,
			hasMorePendingRows,
			hasMoreWork:
				hasMoreRefreshCredentialMaintenance ||
				hasMoreReplacementCleanups ||
				expiredRefreshFamilies.hasMoreWork ||
				hasMoreExpiredArchives ||
				hasMoreExpiredAccessKeys ||
				hasMoreExpiredSubjectNonces ||
				hasMorePendingRows,
			stagingKeys
		};
	}

	/**
	Advances the scan of one cache if it has a scan in progress, or needs a
	new one and the minimum interval allows it, and reads its
	managed-retirement state.

	A scan also deletes close events that no root or pending upload of an
	older retention epoch needs any more. Such an upload can expire after the
	scan completes, and deleting an expired terminal upload does not set the
	flag. A cache that is not scanned therefore still has one
	page of its close history cleaned, and a full page counts as more work,
	so that its managed retirement can complete.
	*/
	private visitCache(cache: ResolvedCache, now: IsoTimestamp): VisitedCache {
		const decision =
			this.scanRow(cache) === undefined
				? this.inputs.scanDecision(cache, now)
				: 'due';
		// The teardown drain deletes a removed cache's rows, including its scan
		// state, so a scan would only collect paths that the drain is deleting.
		// Once the drain has finished, a scan finds no rows, and the cache's
		// input row is then forgotten.
		if (decision === 'due' && this.isBeingTornDown(cache)) {
			return {
				cache,
				rootsExpired: 0,
				pathsCollected: 0,
				hasMoreExpiredRoots: false,
				wasScanned: false,
				hasMoreScanWork: false,
				isGraphCurrent: true
			};
		}
		const isDue = decision === 'due';
		const hasMoreHistory =
			!isDue &&
			new CacheClosureService(this.#context).cleanHistory(
				cache,
				maxRootsExpiredPerRun
			);
		const collected = isDue
			? this.collectUnreachable(cache, now)
			: {
					rootsExpired: 0,
					pathsCollected: 0,
					hasMoreExpiredRoots: false,
					hasMoreWork: false
				};
		const retirementRecheck = this.#context.db
			.select({
				incarnation: schema.managedCacheRetirements.incarnation,
				revision: schema.managedCacheRetirements.revision
			})
			.from(schema.managedCacheRetirements)
			.where(
				and(
					eq(schema.managedCacheRetirements.cacheId, cache.id),
					lte(schema.managedCacheRetirements.eligibleAfter, now)
				)
			)
			.get();
		const hasMoreScanWork = collected.hasMoreWork || hasMoreHistory;
		const afterVisit = isDue
			? this.decisionAfterScan(cache, collected.hasMoreWork)
			: decision;

		if (decision === 'current' && !hasMoreHistory) {
			this.inputs.forgetIfDeleted(cache);
		}

		return {
			cache,
			...(retirementRecheck !== undefined && { retirementRecheck }),
			rootsExpired: collected.rootsExpired,
			pathsCollected: collected.pathsCollected,
			hasMoreExpiredRoots: collected.hasMoreExpiredRoots,
			wasScanned: isDue,
			hasMoreScanWork,
			isGraphCurrent: !hasMoreScanWork && afterVisit === 'current',
			...(afterVisit === 'waiting' && {
				scanAllowedAt: this.inputs.scanAllowedAt(cache)
			})
		};
	}

	// A write between two invocations of a scan leaves the input flag set, so
	// the completed scan does not reflect the cache's current inputs.
	private decisionAfterScan(
		cache: ResolvedCache,
		hasMoreWork: boolean
	): ScanDecision {
		if (hasMoreWork) {
			return 'due';
		}

		return this.inputs.state(cache)?.inputsChanged === false
			? 'current'
			: 'waiting';
	}

	private collectReachability(
		target: GarbageCollectionTarget,
		now: IsoTimestamp
	): ReachabilityCollection {
		this.assertTriggersPresent();

		if (target.scope === 'cache') {
			const visit = this.visitCache(target.cache, now);

			return { visited: [visit], hasMoreWork: visit.hasMoreScanWork };
		}

		const visited: VisitedCache[] = [];
		let cache = this.tenantCollectionCache();

		while (cache !== undefined) {
			const visit = this.visitCache(cache, now);

			visited.push(visit);

			if (visit.hasMoreScanWork) {
				return { visited, hasMoreWork: true };
			}

			const next = this.nextCacheIdentity(cache);

			this.saveTenantCollection(next);

			if (next === undefined || visit.wasScanned || isRowBudgetExhausted()) {
				return { visited, hasMoreWork: next !== undefined };
			}

			cache = next;
		}

		return { visited, hasMoreWork: false };
	}

	// R2 narinfo keys do not include the narinfo generation. Keep the gate
	// between the live-generation check and object deletion so a recommit
	// cannot replace the object while an older queued deletion is in progress.
	private flushNarInfoDeletions(
		purgeOrigin: RequestOrigin | undefined,
		afterFlush: () => Promise<void> = () => Promise.resolve()
	): Promise<number> {
		return this.#context.criticalSection(async () => {
			const deleted =
				await this.#deletionQueue.flushQueuedNarInfoDeletions(purgeOrigin);

			await afterFlush();

			return deleted;
		});
	}

	// Delete R2 objects outside the critical section. The orphan scan then reads
	// current pending rows and applies the age fence, so a concurrent upload is
	// not mistaken for an orphan. A failed first delete must not discard the
	// collection counters or prevent that reconciliation.
	private async deleteStagingObjects(
		log: Logger,
		stagingKeys: readonly R2ObjectKey[]
	): Promise<void> {
		try {
			await deleteObjects(this.#context.env.BLOBS, stagingKeys);
		} catch (error) {
			log.warn(
				'staging object deletion failed; orphan reconciliation will retry it',
				{
					error,
					stagedKeys: stagingKeys.length
				}
			);
		}
	}

	/**
	Runs the bounded deletes of a pass without its reachability scan: expired
	rows, the narinfo deletion queue, and the staging objects of the deleted
	uploads. The alarm runs this when a pending upload that deferred a
	narinfo deletion expires, because that deletion is the only work due.
	Orphan staging reconciliation lists R2, and every full pass runs it, so
	this does not.
	*/
	async collectExpiredRowsWithoutScan(
		logger: Logger,
		purgeOrigin?: RequestOrigin
	): Promise<GarbageCollectionOutcome> {
		const log = logger.with({ job: 'garbage-collection' });
		const expired = this.collectExpiredRows(log, isoTimestamp(new Date()));
		const narInfosDeleted = await this.flushNarInfoDeletions(purgeOrigin);

		await this.deleteStagingObjects(log, expired.stagingKeys);

		return {
			retirementRechecks: [],
			pendingUploadsDeleted: expired.pendingUploadsDeleted,
			pendingAttestationsDeleted: expired.pendingAttestationsDeleted,
			rootsExpired: 0,
			pathsCollected: 0,
			hasMoreExpiredRoots: false,
			hasMoreWork: expired.hasMoreWork,
			narInfosDeleted,
			orphanStagingDeleted: 0
		};
	}

	async collectGarbage(
		logger: Logger,
		target: GarbageCollectionTarget,
		purgeOrigin?: RequestOrigin
	): Promise<GarbageCollectionOutcome> {
		const cache = target.scope === 'cache' ? target.cache : undefined;
		const log = logger.with({
			job: 'garbage-collection',
			...(cache !== undefined && { cache: cache.scope })
		});
		const startedAt = new Date();
		const now = isoTimestamp(startedAt);
		const expired = this.collectExpiredRows(log, now);
		const { visited, hasMoreWork } = this.collectReachability(target, now);
		const narInfosDeleted = await this.flushNarInfoDeletions(
			purgeOrigin,
			async () => {
				for (const visit of visited) {
					if (!visit.hasMoreScanWork) {
						await this.#cacheAdmin.scheduleManagedRetirement(
							visit.cache,
							purgeOrigin
						);
					}
				}
			}
		);

		await this.deleteStagingObjects(log, expired.stagingKeys);

		const budget: StagingCollectionBudget = {
			pages: maxOrphanListPages,
			keys: maxOrphanReclaim
		};
		const rotationKey = 'maintenance:orphan-staging-next-namespace';
		const hasV2First =
			(await this.#context.ctx.storage.get(rotationKey)) === true;
		const prefixes = hasV2First
			? [publicationStagingPrefix, stagingPrefix]
			: [stagingPrefix, publicationStagingPrefix];
		let orphanStagingDeleted = 0;
		for (const prefix of prefixes) {
			orphanStagingDeleted += await this.reclaimOrphanStaging(
				log,
				startedAt,
				prefix,
				budget
			);
		}
		await this.#context.ctx.storage.put(rotationKey, !hasV2First);

		return {
			retirementRechecks: visited.flatMap(
				({ cache, retirementRecheck, isGraphCurrent, scanAllowedAt }) =>
					retirementRecheck === undefined
						? []
						: {
								cacheId: cache.id,
								...retirementRecheck,
								cacheGraphComplete: isGraphCurrent,
								...(scanAllowedAt !== undefined && { scanAllowedAt }),
								pendingExpiryBacklog: expired.hasMorePendingRows
							}
			),
			pendingUploadsDeleted: expired.pendingUploadsDeleted,
			pendingAttestationsDeleted: expired.pendingAttestationsDeleted,
			rootsExpired: sum(visited.map((visit) => visit.rootsExpired)),
			pathsCollected: sum(visited.map((visit) => visit.pathsCollected)),
			hasMoreExpiredRoots: visited.some((visit) => visit.hasMoreExpiredRoots),
			hasMoreWork: expired.hasMoreWork || hasMoreWork,
			narInfosDeleted,
			orphanStagingDeleted
		};
	}

	/**
	Makes the next pass start a new scan of each cache of the target, whatever
	its inputs and however recently it was scanned. A scan in progress is
	discarded, because it may have marked a path before a later change
	released the path, and that scan would keep the path.

	Only the scan rows go here. The new scan deletes the marks and frontier
	rows that the discarded scan left, in steps, before its seed phases.
	*/
	requestScan(target: GarbageCollectionTarget): void {
		if (target.scope === 'cache') {
			this.#context.db
				.delete(schema.garbageCollectionScans)
				.where(eq(schema.garbageCollectionScans.cacheId, target.cache.id))
				.run();
			this.inputs.requestScan(target.cache.id);
			return;
		}

		this.#context.db.transaction((tx) => {
			tx.delete(schema.garbageCollectionScans).run();
			tx.delete(schema.garbageCollectionTenantRuns).run();
		});
		this.inputs.requestScan();
	}
}
