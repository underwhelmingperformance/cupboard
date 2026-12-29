import { rootLogger } from '@cupboard/logger';
import {
	type CacheScope,
	isSameCacheScope,
	type NarInfoGeneration,
	type NixSha256HashString,
	type StorePathHash,
	type TenantId
} from '@cupboard/nix-store/scalars';
import { type IsoTimestamp, isoTimestamp } from '@cupboard/protocol/scalars';
import { type DeletePathResponseInput } from '@cupboard/protocol/upload';
import {
	and,
	asc,
	desc,
	eq,
	exists,
	gt,
	inArray,
	isNull,
	lt,
	lte,
	min,
	notExists,
	or,
	type SQL,
	sql
} from 'drizzle-orm';
import { type DrizzleD1Database } from 'drizzle-orm/d1';
import { z } from 'zod';

import {
	type CacheId,
	cacheIdentityColumns,
	cacheIdentityCondition,
	cacheScopeFromRow,
	type ResolvedCache
} from '../db/cache.ts';
import {
	authorisedByCacheGeneration,
	currentCacheGenerationReference,
	referencedCacheLifecycle,
	revokedByCacheGeneration,
	secondCacheGeneration,
	secondCacheReadRevision
} from '../db/cache-generation.ts';
import { writeCacheLifecycle } from '../db/cache-lifecycle-write.ts';
import * as d1Schema from '../db/d1-schema.ts';
import * as schema from '../db/schema.ts';
import {
	CacheNotFoundError,
	PathReadAuthorityMigrationPendingError
} from '../errors.ts';
import { type RequestOrigin } from '../http/http.ts';

import { armAlarmNoLaterThan } from './alarm.ts';
import {
	type AttestationCasService,
	type AttestationReference
} from './attestation-cas-service.ts';
import { type AttestationsService } from './attestations-service.ts';
import { chunk, drainStatementBatches } from './bulk.ts';
import {
	type CachePurgePriority,
	CachePurgeQueueService
} from './cache-purge-queue-service.ts';
import { cacheLifecycleFilter } from './cache-registration-service.ts';
import { type SchemaWriter, type ServerContext } from './context.ts';
import {
	type JsonRowList,
	jsonRowList,
	jsonRowLists,
	type JsonValueList,
	jsonValueLists
} from './json-list.ts';
import { maintenancePassSubrequests } from './maintenance-eligibility-service.ts';
import { type NarInfoObjectsService } from './narinfo-objects-service.ts';
import {
	PathReadAuthorityService,
	reclaimPathReadFence
} from './path-read-authority-service.ts';
import {
	inheritanceAcceptedBeforeDeletion,
	pendingAcceptedBeforeDeletion,
	ProtectedInheritanceService
} from './protected-inheritance-service.ts';
import {
	affordableSubrequestOperations,
	hasSubrequestsFor,
	subrequestsAvailable
} from './subrequest-slice.ts';

// A queued narinfo deletion keeps the source edge while another eligible cache
// still needs its attestations. The destination has a pending upload until its
// inheritance row is queued, so both states protect the source during commit.
// Private sources are available only to a newer generation in the same cache.
//
// The unary `+` removes the TEXT affinity of `store_path_hash`. With the
// affinity, SQLite converts the `json_extract` side and cannot search
// `pending_upload_inheritance_path_idx` by the path.
export function deferredDeletionCondition(now: IsoTimestamp): SQL<boolean> {
	const deletion = schema.narInfoDeletions;
	const pending = schema.pendingUploads;
	const inheritance = schema.attestationInheritances;
	const crossCache = crossCacheInheritanceCondition(now);

	const ordinary =
		sql`(${crossCache} or exists (select 1 from ${pending} where ${pending.cacheId} = ${deletion.cacheId} and ${pending.narHash} = ${deletion.narHash} and (${pending.expiresAt} > ${now} or ${pending.verdict} = 'committing') and json_extract(${pending.metadataJson}, '$.storePathHash') = +${deletion.storePathHash}) or exists (select 1 from ${inheritance} where ${inheritance.cacheId} = ${deletion.cacheId} and ${inheritance.storePathHash} = ${deletion.storePathHash} and ${inheritance.narHash} = ${deletion.narHash} and ${inheritance.generation} > ${deletion.generation}))`.mapWith(
			Boolean
		);
	const captured = sql`exists (select 1 from ${pending} where json_extract(${pending.metadataJson}, '$.storePathHash') = +${deletion.storePathHash} and ${pending.narHash} = ${deletion.narHash} and (${pending.cacheId} = ${deletion.cacheId} or exists (select 1 from ${schema.cacheIdentities} where ${schema.cacheIdentities.id} = ${deletion.cacheId} and ${schema.cacheIdentities.access} = 'public')) and (${pending.expiresAt} > ${now} or ${pending.verdict} = 'committing') and ${pendingAcceptedBeforeDeletion()}) or exists (select 1 from ${inheritance} where ${inheritance.storePathHash} = ${deletion.storePathHash} and ${inheritance.narHash} = ${deletion.narHash} and ((${inheritance.cacheId} = ${deletion.cacheId} and ${inheritance.generation} > ${deletion.generation}) or (${inheritance.cacheId} != ${deletion.cacheId} and exists (select 1 from ${schema.cacheIdentities} where ${schema.cacheIdentities.id} = ${deletion.cacheId} and ${schema.cacheIdentities.access} = 'public'))) and (${inheritanceAcceptedBeforeDeletion()}))`;
	return sql`case when ${deletion.explicit} then ${captured} else ${ordinary} end`.mapWith(
		Boolean
	);
}

function crossCacheInheritanceCondition(now: IsoTimestamp): SQL<boolean> {
	const deletion = schema.narInfoDeletions;
	const pending = schema.pendingUploads;
	const inheritance = schema.attestationInheritances;
	const identities = schema.cacheIdentities;
	const publicSource = sql`exists (select 1 from ${identities} where ${identities.id} = ${deletion.cacheId} and ${identities.access} = 'public')`;

	return sql`(${publicSource} and (exists (select 1 from ${pending} where json_extract(${pending.metadataJson}, '$.storePathHash') = +${deletion.storePathHash} and ${pending.narHash} = ${deletion.narHash} and ${pending.cacheId} != ${deletion.cacheId} and (${pending.expiresAt} > ${now} or ${pending.verdict} = 'committing')) or exists (select 1 from ${inheritance} where ${inheritance.storePathHash} = ${deletion.storePathHash} and ${inheritance.narHash} = ${deletion.narHash} and ${inheritance.cacheId} != ${deletion.cacheId})))`.mapWith(
		Boolean
	);
}

// The time at which garbage collection runs again because a pending upload that
// defers a withdrawn narinfo deletion expires.
export const gcDeferralWakeKey = 'maintenance:gc-deferral-wake';

function deletionKey(entry: {
	readonly storePathHash: StorePathHash;
	readonly generation: NarInfoGeneration;
}): string {
	return JSON.stringify([entry.storePathHash, entry.generation]);
}

const purgePriorities: readonly CachePurgePriority[] = ['urgent', 'routine'];

function purgePriority(deletion: {
	readonly explicit: boolean;
}): CachePurgePriority {
	return deletion.explicit ? 'urgent' : 'routine';
}

export interface TornDownNarInfo {
	readonly storePathHash: StorePathHash;
	readonly generation: NarInfoGeneration;
	readonly narHash: NixSha256HashString;
}

/**
A narinfo version to queue for deletion. `hasAttestations` is the flag of the
removed narinfo row. A version without it is queued as one that may have
attestations.
*/
export interface EnqueuedNarInfo extends TornDownNarInfo {
	readonly hasAttestations?: boolean;
}

/**
A queued narinfo deletion that a flush or a teardown retires. `explicit` is
true for a deletion that a user requested, whose cache purges are urgent.
*/
export interface QueuedNarInfoDeletion extends TornDownNarInfo {
	readonly explicit: boolean;
}

/**
What one queued narinfo deletion retired: the queue entry, and whether a
later commit of the same path owned the published object and so kept it.
*/
export interface RetiredNarInfo {
	readonly queued: typeof schema.narInfoDeletions.$inferSelect;
	readonly wasNewerCommitted: boolean;
}

/**
The result of {@link DeletionQueueService.retireQueuedNarInfoEdge}: the queue
has no such entry, the entry is deferred for inheritance, or its edge was
retired.
*/
export type QueuedNarInfoRetirement =
	| { readonly kind: 'absent' }
	| { readonly kind: 'deferred'; readonly wasObjectDeleted: boolean }
	| { readonly kind: 'retired'; readonly retired: RetiredNarInfo };

// The paths one retirement chunk covers. A larger chunk amortises the D1 calls
// but can make two R2 calls for each path whose list belongs to an older
// generation, so the subrequest calculation uses that worst case.
export const maxFencedRetireRows = 45;

// Limit each flush to a few retirement batches. An alarm continues any backlog
// without keeping the critical section open for the entire queue.
const teardownChunksPerFlush = 4;
export const maxNarInfoDeletionsFlushedPerRun =
	teardownChunksPerFlush * maxFencedRetireRows;

// D1 compares a charge's deadline with its own clock, which can differ from
// this object's clock.
const replacementCleanupMarginMs = 10 * 60 * 1000;

// The replacement cleanups that one garbage collection queues for deletion.
const maxReplacementCleanupsQueuedPerRun = 1000;

// One query finds the attestation references of every path in a chunk.
const attestationQuerySubrequestsPerChunk = 1;

// Retiring one attestation reference runs one batch: the edge delete, the
// quota credit, the presence delete and the path fence reclaim.
const attestationRetirementSubrequests = 1;

// After retiring all attestation references, the chunk credits usage, deletes
// edges, updates presence accounting and queues exact-cache purges. A chunk
// contains at most `maxFencedRetireRows` paths, so all of its distinct NAR
// hashes fit in one presence batch.
const narInfoRetirementBaseSubrequests = 5;
const supersededListSubrequests = 2;

export function narInfoRetirementSubrequests(paths: number): number {
	return narInfoRetirementBaseSubrequests + paths * supersededListSubrequests;
}

// The maximum number of attestation references that one invocation can retire
// after paying the fixed cost for the path. Both the cron and the alarm run
// garbage collection, so the bound includes the leading call of a fresh pass.
function maxSinglePathAttestationRetirements(
	subrequestAllowance: number
): number {
	return Math.floor(
		(maintenancePassSubrequests(subrequestAllowance, 'fresh') -
			attestationQuerySubrequestsPerChunk -
			narInfoRetirementSubrequests(1)) /
			attestationRetirementSubrequests
	);
}

/**
Builds the query for the attestation references filed against the exact
narinfo generations of one retirement chunk. The parameter test imports this
builder.
*/
export function capturedReferenceSelect(
	database: DrizzleD1Database<typeof d1Schema>,
	tenant: TenantId,
	cache: CacheScope,
	batch: JsonRowList<TornDownNarInfo>,
	limit: number
) {
	return database
		.select({
			storePathHash: d1Schema.attestationReference.storePathHash,
			generation: d1Schema.attestationReference.generation,
			predicateType: d1Schema.attestationReference.predicateType,
			digest: d1Schema.attestationReference.digest
		})
		.from(d1Schema.attestationReference)
		.where(
			and(
				eq(d1Schema.attestationReference.tenant, tenant),
				cacheIdentityCondition(
					d1Schema.attestationReference.cacheKind,
					d1Schema.attestationReference.cacheName,
					cache
				),
				batch.matches({
					storePathHash: d1Schema.attestationReference.storePathHash,
					generation: d1Schema.attestationReference.generation
				})
			)
		)
		.limit(limit);
}

/**
Builds the query for the edges of one cache that still reference a retired
chunk's NAR hashes. The hashes travel as a list, so the query binds the same
parameters however many the chunk retired.

The parameter test imports this builder and inspects the statement it makes.
*/
export function cacheReferenceSelect(
	database: DrizzleD1Database<typeof d1Schema>,
	tenant: TenantId,
	cache: CacheScope,
	narHashes: JsonValueList<NixSha256HashString>
) {
	return database
		.select({ narHash: d1Schema.blobReference.narHash })
		.from(d1Schema.blobReference)
		.innerJoin(d1Schema.cacheLifecycle, referencedCacheLifecycle())
		.where(
			and(
				eq(d1Schema.blobReference.tenant, tenant),
				cacheIdentityCondition(
					d1Schema.blobReference.cacheKind,
					d1Schema.blobReference.cacheName,
					cache
				),
				inArray(d1Schema.blobReference.narHash, narHashes),
				authorisedByCacheGeneration()
			)
		);
}

/**
Builds statements to retire one chunk of narinfo references and their
publication records. The quota update counts only references matched by
the reference deletion.

The parameter test imports this builder so it inspects the production
statements instead of maintaining a separate filter.
*/
export function fencedEdgeRetirement(
	database: DrizzleD1Database<typeof d1Schema>,
	tenant: TenantId,
	cache: CacheScope,
	batch: JsonRowList<TornDownNarInfo>,
	now: IsoTimestamp
) {
	const edgeFilter = and(
		eq(d1Schema.blobReference.tenant, tenant),
		cacheIdentityCondition(
			d1Schema.blobReference.cacheKind,
			d1Schema.blobReference.cacheName,
			cache
		),
		batch.matches({
			storePathHash: d1Schema.blobReference.storePathHash,
			generation: d1Schema.blobReference.generation
		})
	);
	const edgeCount = database
		.select({ count: sql<number>`count(*)` })
		.from(d1Schema.blobReference)
		.where(edgeFilter);

	return {
		creditUpdate: database
			.update(d1Schema.tenantUsage)
			.set({
				narinfos: sql`${d1Schema.tenantUsage.narinfos} - (${edgeCount})`,
				updatedAt: now
			})
			.where(eq(d1Schema.tenantUsage.tenant, tenant)),
		edgeDelete: database.delete(d1Schema.blobReference).where(edgeFilter),
		fenceDelete: reclaimPathReadFence(database, tenant, cache, batch),
		publicationDelete: database.delete(d1Schema.publication).where(
			and(
				eq(d1Schema.publication.tenant, tenant),
				cacheIdentityCondition(
					d1Schema.publication.cacheKind,
					d1Schema.publication.cacheName,
					cache
				),
				batch.matches({
					storePathHash: d1Schema.publication.storePathHash,
					generation: d1Schema.publication.generation
				})
			)
		)
	};
}

// The credit update and presence delete use the same filter in one transaction.
// Keep the update first so its subqueries measure the rows that the delete will
// remove. Exported for the D1 parameter-limit test.
export function teardownPresenceBatch(
	d1: DrizzleD1Database<typeof d1Schema>,
	tenant: TenantId,
	narHashes: JsonValueList<NixSha256HashString>,
	now: IsoTimestamp
) {
	const stillReferenced = d1
		.select({ narHash: d1Schema.blobReference.narHash })
		.from(d1Schema.blobReference)
		.where(
			and(
				eq(d1Schema.blobReference.tenant, tenant),
				eq(d1Schema.blobReference.narHash, d1Schema.tenantBlob.narHash)
			)
		);
	const droppableFilter = and(
		eq(d1Schema.tenantBlob.tenant, tenant),
		inArray(d1Schema.tenantBlob.narHash, narHashes),
		notExists(stillReferenced)
	);
	const droppedBytes = sql`coalesce((select sum(${d1Schema.tenantBlob.fileSize}) from ${d1Schema.tenantBlob} where ${droppableFilter}), 0)`;
	const droppedCount = sql`coalesce((select count(*) from ${d1Schema.tenantBlob} where ${droppableFilter}), 0)`;

	return {
		update: d1
			.update(d1Schema.tenantUsage)
			.set({
				bytes: sql`${d1Schema.tenantUsage.bytes} - ${droppedBytes}`,
				blobs: sql`${d1Schema.tenantUsage.blobs} - ${droppedCount}`,
				updatedAt: now
			})
			.where(eq(d1Schema.tenantUsage.tenant, tenant)),
		presenceDelete: d1.delete(d1Schema.tenantBlob).where(droppableFilter)
	};
}

export class DeletionQueueService {
	readonly #context: ServerContext;
	readonly #attestationCas: AttestationCasService;
	readonly #attestations: AttestationsService;
	readonly #narInfoObjects: NarInfoObjectsService;
	readonly #cachePurges: CachePurgeQueueService;
	constructor(
		context: ServerContext,
		attestationCas: AttestationCasService,
		attestations: AttestationsService,
		narInfoObjects: NarInfoObjectsService,
		cachePurges: CachePurgeQueueService = new CachePurgeQueueService(context)
	) {
		this.#context = context;
		this.#attestationCas = attestationCas;
		this.#attestations = attestations;
		this.#narInfoObjects = narInfoObjects;
		this.#cachePurges = cachePurges;
	}

	// The deferral state of the queued deletions for these entries.
	private deferralsOf(
		cache: ResolvedCache,
		entries: readonly TornDownNarInfo[]
	): ReadonlyMap<string, { readonly isWithdrawn: boolean }> {
		const table = schema.narInfoDeletions;
		const deferred = deferredDeletionCondition(isoTimestamp(new Date()));
		const rows = jsonRowLists(
			entries.map((entry) => ({
				storePathHash: entry.storePathHash,
				generation: entry.generation
			}))
		).flatMap((list) =>
			this.#context.db
				.select({
					storePathHash: table.storePathHash,
					generation: table.generation,
					isWithdrawn: table.withdrawn
				})
				.from(table)
				.where(
					and(
						eq(table.cacheId, cache.id),
						list.matches({
							storePathHash: table.storePathHash,
							generation: table.generation
						}),
						deferred
					)
				)
				.all()
		);

		return new Map(
			rows.map((row) => [deletionKey(row), { isWithdrawn: row.isWithdrawn }])
		);
	}

	// Stops serving the deferred generations while their edges stay for
	// inheritance, once for each entry. An object whose path has a newer
	// committed generation belongs to that generation and stays. Only the paths
	// whose object this deletes are purged.
	private async withdrawDeferredNarInfos(
		cache: ResolvedCache,
		deferred: readonly QueuedNarInfoDeletion[]
	): Promise<void> {
		if (deferred.length === 0 || !hasSubrequestsFor(1)) {
			return;
		}

		const storePathHashes = deferred.map((entry) => entry.storePathHash);
		const liveGenerations = new Map(
			this.#narInfoObjects
				.narInfoRowsFor(cache, storePathHashes)
				.map((row) => [row.storePathHash, row.generation] as const)
		);
		const removable = deferred.filter((entry) => {
			const live = liveGenerations.get(entry.storePathHash);

			return live === undefined || live === entry.generation;
		});
		await this.#narInfoObjects.deleteNarInfoObjects(
			cache,
			removable.map((entry) => entry.storePathHash)
		);
		await this.purgeNarInfosOf(cache, removable);
		await this.revokeReadAuthority(cache, deferred);
		await this.markWithdrawn(cache, deferred);
	}

	// Queues the narinfo purges of the entries, urgent for explicit deletions
	// and routine for the rest.
	private async purgeNarInfosOf(
		cache: ResolvedCache,
		entries: readonly QueuedNarInfoDeletion[]
	): Promise<void> {
		if (entries.length === 0) {
			return;
		}

		const purgeable = this.#cachePurges.purgeableCache(cache);

		if (purgeable === undefined) {
			return;
		}

		for (const priority of purgePriorities) {
			await this.#cachePurges.enqueueNarInfos(
				purgeable,
				entries
					.filter((entry) => purgePriority(entry) === priority)
					.map((entry) => entry.storePathHash),
				priority
			);
		}
	}

	// Revokes read authority for the explicit deletions among the entries and
	// queues urgent purges of their NARs, each hash once.
	private async revokeReadAuthority(
		cache: ResolvedCache,
		entries: readonly QueuedNarInfoDeletion[]
	): Promise<void> {
		const explicit = entries.filter((entry) => entry.explicit);

		if (explicit.length === 0) {
			return;
		}

		await new PathReadAuthorityService(this.#context).revoke(cache, explicit);
		await this.#cachePurges.enqueueNars(
			cache,
			[...new Set(explicit.map((entry) => entry.narHash))],
			'urgent'
		);
	}

	private async finishStorePathDeletion(
		cache: ResolvedCache,
		storePathHash: StorePathHash,
		generation: NarInfoGeneration,
		origin: RequestOrigin
	): Promise<DeletePathResponseInput> {
		const retirement = await this.retireQueuedNarInfoEdge(
			cache,
			storePathHash,
			generation
		);

		if (retirement.kind !== 'retired') {
			return {
				storePathHash,
				deleted: true,
				narScheduledForDeletion: false
			};
		}

		let isNarScheduledForDeletion = false;

		// The retired generation no longer authorises reads. Keep retirement
		// outside this catch so a failed deletion cannot be reported as success;
		// queued cleanup can retry the remaining work.
		try {
			({ narScheduledForDeletion: isNarScheduledForDeletion } =
				await this.cleanUpQueuedNarInfo(
					cache,
					storePathHash,
					generation,
					retirement.retired,
					origin
				));
		} catch {
			// The durable queue remains for garbage collection to retry.
		}

		return {
			storePathHash,
			deleted: true,
			narScheduledForDeletion: isNarScheduledForDeletion
		};
	}

	private async markWithdrawn(
		cache: ResolvedCache,
		entries: readonly TornDownNarInfo[]
	): Promise<void> {
		const table = schema.narInfoDeletions;

		const keys = entries.map((entry) => ({
			storePathHash: entry.storePathHash,
			generation: entry.generation
		}));

		for (const list of jsonRowLists(keys)) {
			this.#context.db
				.update(table)
				.set({ withdrawn: true })
				.where(
					and(
						eq(table.cacheId, cache.id),
						list.matches({
							storePathHash: table.storePathHash,
							generation: table.generation
						})
					)
				)
				.run();
		}

		await this.armDeferralWake();
	}

	private async retireBlobRefEdge(
		cache: ResolvedCache,
		storePathHash: StorePathHash,
		generation: NarInfoGeneration,
		narHash: NixSha256HashString
	): Promise<void> {
		const tenant = this.#context.requireTenant();
		const now = isoTimestamp(new Date());

		// Credit only while the captured edge still exists, then delete that exact
		// generation in the same transaction. A replay cannot credit it twice or
		// remove a newer edge.
		const edgeFilter = and(
			eq(d1Schema.blobReference.tenant, tenant),
			cacheIdentityCondition(
				d1Schema.blobReference.cacheKind,
				d1Schema.blobReference.cacheName,
				cache.scope
			),
			eq(d1Schema.blobReference.storePathHash, storePathHash),
			eq(d1Schema.blobReference.generation, generation)
		);
		const edgeExists = exists(
			this.#context.d1
				.select({ one: sql`1` })
				.from(d1Schema.blobReference)
				.where(edgeFilter)
		);
		const creditNarInfoFilter = and(
			eq(d1Schema.tenantUsage.tenant, tenant),
			edgeExists
		);

		const publicationFilter = and(
			eq(d1Schema.publication.tenant, tenant),
			cacheIdentityCondition(
				d1Schema.publication.cacheKind,
				d1Schema.publication.cacheName,
				cache.scope
			),
			eq(d1Schema.publication.storePathHash, storePathHash),
			eq(d1Schema.publication.generation, generation)
		);

		await this.#context.d1.batch([
			this.#context.d1
				.update(d1Schema.tenantUsage)
				.set({
					narinfos: sql`${d1Schema.tenantUsage.narinfos} - 1`,
					updatedAt: now
				})
				.where(creditNarInfoFilter),
			this.#context.d1.delete(d1Schema.blobReference).where(edgeFilter),
			this.#context.d1.delete(d1Schema.publication).where(publicationFilter),
			reclaimPathReadFence(
				this.#context.d1,
				tenant,
				cache.scope,
				jsonRowList([{ storePathHash }])
			)
		]);

		const hashReferencedFilter = and(
			eq(d1Schema.blobReference.tenant, tenant),
			eq(d1Schema.blobReference.narHash, narHash)
		);
		const presenceFilter = and(
			eq(d1Schema.tenantBlob.tenant, tenant),
			eq(d1Schema.tenantBlob.narHash, narHash)
		);
		const retainedReferenceFilter = and(
			hashReferencedFilter,
			currentCacheGenerationReference()
		);

		const [stillReferencedRows, presenceRows] = await this.#context.d1.batch([
			this.#context.d1
				.select({
					kind: d1Schema.blobReference.cacheKind,
					name: d1Schema.blobReference.cacheName
				})
				.from(d1Schema.blobReference)
				.innerJoin(d1Schema.cacheLifecycle, referencedCacheLifecycle())
				.where(retainedReferenceFilter),
			this.#context.d1
				.select({ fileSize: d1Schema.tenantBlob.fileSize })
				.from(d1Schema.tenantBlob)
				.where(presenceFilter)
		]);
		const hasExactReference = stillReferencedRows.some((row) =>
			isSameCacheScope(
				cacheScopeFromRow({ kind: row.kind, name: row.name }),
				cache.scope
			)
		);

		if (!hasExactReference) {
			await this.#cachePurges.enqueueNars(cache, [narHash]);
		}

		if (stillReferencedRows[0] !== undefined) {
			return;
		}

		// Credit the blob only while its presence row still exists, and remove that
		// row in the same transaction. A replay cannot credit the last edge twice.
		const presence = presenceRows[0];

		if (presence === undefined) {
			return;
		}

		const presenceExists = exists(
			this.#context.d1
				.select({ one: sql`1` })
				.from(d1Schema.tenantBlob)
				.where(presenceFilter)
		);
		const creditBytesFilter = and(
			eq(d1Schema.tenantUsage.tenant, tenant),
			presenceExists
		);

		await this.#context.d1.batch([
			this.#context.d1
				.update(d1Schema.tenantUsage)
				.set({
					bytes: sql`${d1Schema.tenantUsage.bytes} - ${presence.fileSize}`,
					blobs: sql`${d1Schema.tenantUsage.blobs} - 1`,
					updatedAt: now
				})
				.where(creditBytesFilter),
			this.#context.d1.delete(d1Schema.tenantBlob).where(presenceFilter)
		]);
	}

	// Queues a cache-tag purge for each hash that this cache no longer
	// references, urgent for the hashes in `urgentHashes`. The early return for
	// a private or removed cache also skips the D1 reference query.
	private async purgeRetiredNars(
		cache: ResolvedCache,
		narHashes: readonly NixSha256HashString[],
		urgentHashes: ReadonlySet<NixSha256HashString>
	): Promise<void> {
		if (narHashes.length === 0) {
			return;
		}

		const purgeable = this.#cachePurges.purgeableCache(cache);

		if (purgeable === undefined) {
			return;
		}

		const tenant = this.#context.requireTenant();
		const stillReferenced = new Set<NixSha256HashString>();

		for (const list of jsonValueLists(narHashes)) {
			const rows = await cacheReferenceSelect(
				this.#context.d1,
				tenant,
				cache.scope,
				list
			).all();

			for (const row of rows) {
				stillReferenced.add(row.narHash);
			}
		}

		const unreferenced = narHashes.filter(
			(narHash) => !stillReferenced.has(narHash)
		);

		for (const priority of purgePriorities) {
			await this.#cachePurges.enqueueNars(
				purgeable,
				unreferenced.filter(
					(narHash) =>
						(urgentHashes.has(narHash) ? 'urgent' : 'routine') === priority
				),
				priority
			);
		}
	}

	// Reports whether any tenant still has a committed reference to the hash. The
	// global reaper owns removal of the NAR object.
	private async blobHashUnreferenced(
		narHash: NixSha256HashString
	): Promise<boolean> {
		const referenced = await this.#context.d1
			.select({ narHash: d1Schema.blobReference.narHash })
			.from(d1Schema.blobReference)
			.where(eq(d1Schema.blobReference.narHash, narHash))
			.get();

		return referenced === undefined;
	}

	private clearQueuedNarInfoDeletion(
		cacheId: CacheId,
		storePathHash: StorePathHash,
		generation: NarInfoGeneration
	): void {
		this.#context.db
			.delete(schema.narInfoDeletions)
			.where(
				and(
					eq(schema.narInfoDeletions.cacheId, cacheId),
					eq(schema.narInfoDeletions.storePathHash, storePathHash),
					eq(schema.narInfoDeletions.generation, generation)
				)
			)
			.run();
	}

	/**
	Retires as many of one narinfo generation's attestation references as the
	available subrequests permit, and reports whether it retired them all.

	A path may have any number of references, so one invocation might not
	retire them all. When this returns false the caller keeps the queue entry,
	and garbage collection retires the remainder.

	The remaining subrequest slice and `maxSinglePathAttestationRetirements`
	jointly limit the page.
	*/
	private async retireAttestationRefs(
		cache: ResolvedCache,
		storePathHash: StorePathHash,
		generation: NarInfoGeneration
	): Promise<boolean> {
		const affordable = Math.min(
			maxSinglePathAttestationRetirements(
				this.#context.subrequestsPerInvocation
			),
			affordableSubrequestOperations(attestationRetirementSubrequests)
		);
		const tenant = this.#context.requireTenant();
		const references = await this.#context.d1
			.select({
				storePathHash: d1Schema.attestationReference.storePathHash,
				generation: d1Schema.attestationReference.generation,
				predicateType: d1Schema.attestationReference.predicateType,
				digest: d1Schema.attestationReference.digest
			})
			.from(d1Schema.attestationReference)
			.where(
				and(
					eq(d1Schema.attestationReference.tenant, tenant),
					cacheIdentityCondition(
						d1Schema.attestationReference.cacheKind,
						d1Schema.attestationReference.cacheName,
						cache.scope
					),
					eq(d1Schema.attestationReference.storePathHash, storePathHash),
					eq(d1Schema.attestationReference.generation, generation)
				)
			)
			// One reference more than this invocation may retire, so a surplus row
			// reports the path unfinished.
			.limit(affordable + 1)
			.all();
		const retiring = references.slice(0, affordable);

		for (const reference of retiring) {
			await this.#attestationCas.removeCapturedReference({
				...reference,
				cache: cache.scope
			});
		}

		return references.length <= affordable;
	}

	/**
	Retires one chunk of queued narinfo deletions. Returns the number of
	published narinfo objects removed, or `undefined` when the remaining D1
	allowance is too small for the complete chunk.

	Attestation references go first because their unbounded count determines
	whether the chunk can finish. The drain keeps back the fixed
	narinfo-retirement cost and retires only the references the rest of the
	allowance covers. A surplus reference stops the chunk before it retires the
	reference edges or clears the queue entries.

	The bundle route requires both an attestation reference and its matching
	generation-authorised reference edge. Removing references before the rest
	of the chunk therefore stops the bundle route serving the path
	immediately, even if the pass is interrupted.
	*/
	private async retireTornDownChunk(
		cache: ResolvedCache,
		tenant: TenantId,
		batch: readonly QueuedNarInfoDeletion[],
		now: IsoTimestamp
	): Promise<number | undefined> {
		// Start a chunk only when the remaining allowance covers its attestation
		// query and fixed narinfo-retirement work.
		const finishingSubrequests = narInfoRetirementSubrequests(batch.length);

		if (
			subrequestsAvailable() <
			attestationQuerySubrequestsPerChunk + finishingSubrequests
		) {
			return undefined;
		}

		// Reserve the fixed narinfo-retirement cost before selecting attestation
		// references. Read one additional reference to detect an unfinished chunk.
		const affordable = affordableSubrequestOperations(
			attestationRetirementSubrequests,
			attestationQuerySubrequestsPerChunk + finishingSubrequests
		);
		const references = await this.capturedAttestationReferences(
			tenant,
			cache,
			batch,
			affordable + 1
		);
		const retiring = references.slice(0, affordable);

		for (const reference of retiring) {
			await this.#attestationCas.removeCapturedReference(reference);
		}

		if (
			references.length > affordable ||
			subrequestsAvailable() < finishingSubrequests
		) {
			return undefined;
		}

		const storePathHashes = batch.map((entry) => entry.storePathHash);
		const liveRows = jsonValueLists(storePathHashes).flatMap((list) =>
			this.#context.db
				.select({
					storePathHash: schema.narInfos.storePathHash,
					generation: schema.narInfos.generation
				})
				.from(schema.narInfos)
				.where(
					and(
						eq(schema.narInfos.cacheId, cache.id),
						inArray(schema.narInfos.storePathHash, list)
					)
				)
				.all()
		);
		const liveGenerations = new Map(
			liveRows.map((row) => [row.storePathHash, row.generation] as const)
		);
		const removable = batch.filter((entry) => {
			const live = liveGenerations.get(entry.storePathHash);

			return live === undefined || live === entry.generation;
		});
		const superseded = batch.filter((entry) => !removable.includes(entry));

		await this.#narInfoObjects.deleteNarInfoObjects(
			cache,
			removable.map((entry) => entry.storePathHash)
		);

		await this.purgeNarInfosOf(cache, batch);

		// Compute the credit from edges that still exist, then delete those exact
		// generations in the same transaction. Replays cannot double-credit.
		for (const entries of jsonRowLists<TornDownNarInfo>(batch)) {
			const { creditUpdate, edgeDelete, publicationDelete, fenceDelete } =
				fencedEdgeRetirement(
					this.#context.d1,
					tenant,
					cache.scope,
					entries,
					now
				);

			await this.#context.d1.batch([
				creditUpdate,
				edgeDelete,
				publicationDelete,
				fenceDelete
			]);
		}

		// A shared hash retains its presence row until its final edge is retired.
		// The caller's critical section makes this Durable Object the sole writer
		// for the tenant's presence rows while the credit and delete run.
		//
		// Every hash in the claimed chunk fits in one presence batch. The statement
		// reserve above covers that batch.
		const retiredHashes = await drainStatementBatches(
			this.#context.d1,
			[...new Set(batch.map((entry) => entry.narHash))],
			(hashes) =>
				jsonValueLists(hashes).flatMap((list) => {
					const { update, presenceDelete } = teardownPresenceBatch(
						this.#context.d1,
						tenant,
						list,
						now
					);

					return [update, presenceDelete];
				})
		);

		await this.purgeRetiredNars(
			cache,
			retiredHashes,
			new Set(
				batch.filter((entry) => entry.explicit).map((entry) => entry.narHash)
			)
		);

		await this.discardRetiredLists(cache, removable, superseded);

		// Clear only the retired path and generation pairs. A later generation
		// keeps its queue entry, and clearing each completed chunk preserves
		// progress across a timeout.
		for (const entries of jsonRowLists<TornDownNarInfo>(batch)) {
			this.#context.db
				.delete(schema.narInfoDeletions)
				.where(
					and(
						eq(schema.narInfoDeletions.cacheId, cache.id),
						entries.matches({
							storePathHash: schema.narInfoDeletions.storePathHash,
							generation: schema.narInfoDeletions.generation
						})
					)
				)
				.run();
		}

		return removable.length;
	}

	// The attestation references filed against the exact narinfo generations this
	// chunk retires. Fetches at most one reference beyond the number the pass can
	// retire. The surplus row tells the caller to leave the chunk's queue entries
	// in place.
	private async capturedAttestationReferences(
		tenant: TenantId,
		cache: ResolvedCache,
		batch: readonly TornDownNarInfo[],
		limit: number
	): Promise<AttestationReference[]> {
		const references: AttestationReference[] = [];

		for (const entries of jsonRowLists(batch)) {
			const rows = await capturedReferenceSelect(
				this.#context.d1,
				tenant,
				cache.scope,
				entries,
				limit - references.length
			).all();

			references.push(...rows.map((row) => ({ ...row, cache: cache.scope })));

			if (references.length >= limit) {
				break;
			}
		}

		return references;
	}

	/**
	Removes the attestation list objects left by a retired chunk.

	`removable` contains paths for which the retired generation was the latest
	commit. One bulk call removes their lists. `superseded` contains paths with
	a later committed generation. For those paths, the method removes a list
	only if it still records the retired generation.

	Neither step reads the reference rows, so a replay after a crash between
	reference removal and list removal still discards the stale object.
	*/
	private async discardRetiredLists(
		cache: ResolvedCache,
		removable: readonly TornDownNarInfo[],
		superseded: readonly TornDownNarInfo[]
	): Promise<void> {
		await this.#attestations.discardLists(
			cache,
			removable.map((entry) => entry.storePathHash)
		);

		for (const entry of superseded) {
			await this.#attestations.discardListOfGeneration(
				cache,
				entry.storePathHash,
				entry.generation
			);
		}
	}

	enqueueNarInfoDeletion(
		handle: SchemaWriter,
		cache: ResolvedCache,
		entry: EnqueuedNarInfo,
		now: IsoTimestamp
	): void {
		this.enqueueNarInfoDeletions(handle, cache, [entry], now);
	}

	/**
	Queues narinfo versions for deletion, one statement per bound list. A
	version already queued keeps its `created_at` and takes the incoming NAR
	hash. It keeps its attestation flag when either entry has the flag.
	*/
	enqueueNarInfoDeletions(
		handle: SchemaWriter,
		cache: ResolvedCache,
		entries: readonly EnqueuedNarInfo[],
		now: IsoTimestamp
	): void {
		const queued = entries.map((entry) => ({
			storePathHash: entry.storePathHash,
			narHash: entry.narHash,
			generation: entry.generation,
			hasAttestations: entry.hasAttestations === false ? 0 : 1
		}));

		for (const rows of jsonRowLists(queued)) {
			handle
				.insert(schema.narInfoDeletions)
				.select(
					rows.insertSource([
						sql`${cache.id}`,
						rows.column('storePathHash'),
						rows.column('narHash'),
						rows.column('generation'),
						sql`${now}`,
						sql`0`,
						sql`null`,
						sql`null`,
						sql`0`,
						rows.column('hasAttestations')
					])
				)
				.onConflictDoUpdate({
					target: [
						schema.narInfoDeletions.cacheId,
						schema.narInfoDeletions.storePathHash,
						schema.narInfoDeletions.generation
					],
					// A conflicting row is the same deletion queued again, so it keeps
					// the time it was first queued. Its narinfo is withdrawn again if
					// the deletion is deferred.
					set: {
						narHash: sql`excluded.nar_hash`,
						withdrawn: false,
						hasAttestations: sql`max(${schema.narInfoDeletions.hasAttestations}, excluded.has_attestations)`
					}
				})
				.run();
		}
	}

	// The caller must hold the critical section. The row cap and the invocation's
	// subrequest allowance both bound one pass; an alarm resumes the remaining durable
	// queue entries.
	async flushQueuedNarInfoDeletions(
		origin?: RequestOrigin,
		limit: number = maxNarInfoDeletionsFlushedPerRun
	): Promise<number> {
		await new PathReadAuthorityService(this.#context).requireWritable();

		// Read the retirable entries first, in key order. Fill the rest of the
		// flush with deferred entries that have not been withdrawn yet. Each
		// deferred entry is therefore read for withdrawal once, and deferred
		// entries never take the place of retirable entries.
		const table = schema.narInfoDeletions;
		const deferred = deferredDeletionCondition(isoTimestamp(new Date()));
		const keyOrder = [table.cacheId, table.storePathHash, table.generation];
		const retirable = this.#context.db
			.select()
			.from(table)
			.where(sql`not ${deferred}`)
			.orderBy(...keyOrder)
			.limit(limit)
			.all();
		const toWithdraw =
			retirable.length < limit
				? this.#context.db
						.select()
						.from(table)
						.where(and(eq(table.withdrawn, false), deferred))
						.orderBy(...keyOrder)
						.limit(limit - retirable.length)
						.all()
				: [];
		const queued = [...retirable, ...toWithdraw];

		const byCache = new Map<CacheId, QueuedNarInfoDeletion[]>();

		for (const entry of queued) {
			const entries = byCache.get(entry.cacheId) ?? [];
			entries.push({
				storePathHash: entry.storePathHash,
				generation: entry.generation,
				narHash: entry.narHash,
				explicit: entry.explicit
			});
			byCache.set(entry.cacheId, entries);
		}

		// Every cache in this flush draws on the same invocation allowance, so a
		// cache that exhausts it leaves the rest of the queue for the next pass.
		let deleted = 0;

		for (const [cacheId, entries] of byCache) {
			deleted += await this.retireTornDownNarInfos(
				this.#context.cacheRepository.resolvedForId(cacheId),
				entries,
				origin
			);
		}

		return deleted;
	}

	/**
	Whether the next flush can do work: retire an entry, or withdraw the
	narinfo of a deferred entry that it has not withdrawn yet. A withdrawn
	entry becomes work again when its deferral ends.
	*/
	hasNarInfoDeletionWork(now: Date = new Date()): boolean {
		const table = schema.narInfoDeletions;
		const deferred = deferredDeletionCondition(isoTimestamp(now));
		const row = this.#context.db
			.select({ storePathHash: table.storePathHash })
			.from(table)
			.where(or(eq(table.withdrawn, false), sql`not ${deferred}`))
			.limit(1)
			.get();

		return row !== undefined;
	}

	/**
	The earliest time at which a pending upload that defers a withdrawn
	deletion expires, or `undefined` when no pending upload defers one.
	This includes another cache's upload when the source cache is public.
	The inheritance drain reports when it removes a queue row that deferred
	a deletion.
	*/
	earliestPendingDeferralEnd(now: Date = new Date()): number | undefined {
		const deletion = schema.narInfoDeletions;
		const pending = schema.pendingUploads;
		const identities = schema.cacheIdentities;
		const unexpired = gt(pending.expiresAt, isoTimestamp(now));
		const publicSource = sql`exists (select 1 from ${identities} where ${identities.id} = ${deletion.cacheId} and ${identities.access} = 'public')`;
		const eligibleCache = or(
			eq(pending.cacheId, deletion.cacheId),
			publicSource
		);
		const matchingNar = eq(pending.narHash, deletion.narHash);
		const matchingPath = sql`json_extract(${pending.metadataJson}, '$.storePathHash') = +${deletion.storePathHash}`;
		const matchingDeletion = and(eligibleCache, matchingNar, matchingPath);
		const row = this.#context.db
			.select({ expiresAt: sql<string | null>`min(${pending.expiresAt})` })
			.from(pending)
			.innerJoin(deletion, matchingDeletion)
			.where(and(unexpired, eq(deletion.withdrawn, true)))
			.get();

		return row?.expiresAt == undefined ? undefined : Date.parse(row.expiresAt);
	}

	/**
	Stores the time at which the first pending upload that defers a withdrawn
	deletion expires, and arms the alarm for that time. An earlier stored time
	remains, because garbage collection has not yet retired the deletions whose
	deferral ended then.
	*/
	async armDeferralWake(now: Date = new Date()): Promise<void> {
		const wakeAt = this.earliestPendingDeferralEnd(now);

		if (wakeAt === undefined) {
			return;
		}

		const stored = await this.deferralWakeAt();
		const next = stored === undefined ? wakeAt : Math.min(stored, wakeAt);

		await this.#context.ctx.storage.put(gcDeferralWakeKey, next);
		await armAlarmNoLaterThan(this.#context.ctx.storage, next);
	}

	/**
	The time at which garbage collection runs again for a withdrawn deletion,
	or `undefined` when no time is stored.
	*/
	async deferralWakeAt(): Promise<number | undefined> {
		const stored = z
			.number()
			.safeParse(await this.#context.ctx.storage.get(gcDeferralWakeKey));

		return stored.success ? stored.data : undefined;
	}

	async clearDeferralWake(): Promise<void> {
		const stored = await this.#context.ctx.storage.get(gcDeferralWakeKey);

		if (stored === undefined) {
			return;
		}

		await this.#context.ctx.storage.delete(gcDeferralWakeKey);
	}

	/**
	Whether removing this inheritance released a deletion for the same path
	and NAR in an earlier generation or a public source cache.
	*/
	hasDeletionReleasedByInheritance(
		cacheId: CacheId,
		storePathHash: StorePathHash,
		generation: NarInfoGeneration,
		narHash: NixSha256HashString
	): boolean {
		const table = schema.narInfoDeletions;
		const identities = schema.cacheIdentities;
		const publicSource = and(
			eq(identities.id, table.cacheId),
			eq(identities.access, 'public')
		);
		const publicSourceRow = this.#context.db
			.select({ one: sql`1` })
			.from(identities)
			.where(publicSource);
		const eligibleSource = or(
			and(eq(table.cacheId, cacheId), lt(table.generation, generation)),
			and(sql`${table.cacheId} != ${cacheId}`, exists(publicSourceRow))
		);
		const deferred = deferredDeletionCondition(isoTimestamp(new Date()));
		const row = this.#context.db
			.select({ storePathHash: table.storePathHash })
			.from(table)
			.where(
				and(
					eq(table.storePathHash, storePathHash),
					eq(table.narHash, narHash),
					eligibleSource,
					sql`not ${deferred}`
				)
			)
			.limit(1)
			.get();

		return row !== undefined;
	}

	// Select a real column because this driver returns undefined for a projected
	// SQL literal even when the query finds a row.
	hasQueuedNarInfoDeletions(): boolean {
		const row = this.#context.db
			.select({ storePathHash: schema.narInfoDeletions.storePathHash })
			.from(schema.narInfoDeletions)
			.limit(1)
			.get();

		return row !== undefined;
	}

	/**
	Removes one queued narinfo's published object, then retires its reference
	edge. Returns undefined when the queue has no such entry.

	Retire the edge before calling {@link blobHashUnreferenced}; otherwise
	this edge would still authorise the NAR. An object owned by a later
	publication is preserved. Callers reporting a deletion must propagate a
	failure here because the old edge may still authorise reads.

	The caller must hold the critical section.
	*/
	async retireQueuedNarInfoEdge(
		cache: ResolvedCache,
		storePathHash: StorePathHash,
		generation: NarInfoGeneration,
		shouldDeferForInheritance = true
	): Promise<QueuedNarInfoRetirement> {
		await new PathReadAuthorityService(this.#context).requireWritable();

		const now = isoTimestamp(new Date());
		const deferred = shouldDeferForInheritance
			? deferredDeletionCondition(now)
			: crossCacheInheritanceCondition(now);
		const found = this.#context.db
			.select({ queued: schema.narInfoDeletions, isDeferred: deferred })
			.from(schema.narInfoDeletions)
			.where(
				and(
					eq(schema.narInfoDeletions.cacheId, cache.id),
					eq(schema.narInfoDeletions.storePathHash, storePathHash),
					eq(schema.narInfoDeletions.generation, generation)
				)
			)
			.get();

		if (found === undefined) {
			return { kind: 'absent' };
		}

		const { queued } = found;

		const current = this.#context.db
			.select({ generation: schema.narInfos.generation })
			.from(schema.narInfos)
			.where(
				and(
					eq(schema.narInfos.cacheId, cache.id),
					eq(schema.narInfos.storePathHash, storePathHash)
				)
			)
			.get();
		const wasNewerCommitted =
			current !== undefined && current.generation !== queued.generation;

		if (!wasNewerCommitted) {
			await this.#narInfoObjects.deleteNarInfoObject(cache, storePathHash);
		}

		if (queued.explicit) {
			await this.revokeReadAuthority(cache, [queued]);
		}

		// The edge stays for inheritance, but readers stop receiving the queued
		// generation's narinfo.
		if (found.isDeferred) {
			if (!wasNewerCommitted) {
				await this.#cachePurges.enqueueNarInfos(
					cache,
					[storePathHash],
					purgePriority(queued)
				);
			}

			await this.markWithdrawn(cache, [queued]);

			return { kind: 'deferred', wasObjectDeleted: !wasNewerCommitted };
		}

		await this.retireBlobRefEdge(
			cache,
			storePathHash,
			queued.generation,
			queued.narHash
		);

		return { kind: 'retired', retired: { queued, wasNewerCommitted } };
	}

	// The caller must hold the critical section because the row check, object
	// deletion, edge retirement, and queue clear span asynchronous operations.
	async deleteQueuedNarInfo(
		cache: ResolvedCache,
		storePathHash: StorePathHash,
		generation: NarInfoGeneration,
		origin?: RequestOrigin
	): Promise<{ objectDeleted: boolean; narScheduledForDeletion: boolean }> {
		const retirement = await this.retireQueuedNarInfoEdge(
			cache,
			storePathHash,
			generation
		);

		if (retirement.kind === 'absent') {
			return { objectDeleted: false, narScheduledForDeletion: false };
		}

		if (retirement.kind === 'deferred') {
			return {
				objectDeleted: retirement.wasObjectDeleted,
				narScheduledForDeletion: false
			};
		}

		return this.cleanUpQueuedNarInfo(
			cache,
			storePathHash,
			generation,
			retirement.retired,
			origin
		);
	}

	/**
	Removes the cached copies, attestations and queue entry for a retired
	narinfo. The caller must have run {@link retireQueuedNarInfoEdge}, which
	removes the published object and the reference edge, and must hold the
	critical section.

	A path carrying more attestation references than one invocation may retire
	keeps its queue entry, so garbage collection retires the rest.
	*/
	async cleanUpQueuedNarInfo(
		cache: ResolvedCache,
		storePathHash: StorePathHash,
		generation: NarInfoGeneration,
		retired: RetiredNarInfo,
		_origin?: RequestOrigin
	): Promise<{ objectDeleted: boolean; narScheduledForDeletion: boolean }> {
		const { queued, wasNewerCommitted } = retired;

		// A newer generation keeps the path-keyed object and the attestation list
		// it owns. The captured generation's attestations still need to be retired.
		if (wasNewerCommitted) {
			await this.#cachePurges.enqueueNarInfos(
				cache,
				[storePathHash],
				purgePriority(queued)
			);

			const hasRetiredEveryReference = await this.retireAttestationRefs(
				cache,
				storePathHash,
				queued.generation
			);
			await this.#attestations.discardListOfGeneration(
				cache,
				storePathHash,
				queued.generation
			);

			const isNarScheduledForDeletion = await this.blobHashUnreferenced(
				queued.narHash
			);

			if (hasRetiredEveryReference) {
				this.clearQueuedNarInfoDeletion(cache.id, storePathHash, generation);
			}

			return {
				objectDeleted: false,
				narScheduledForDeletion: isNarScheduledForDeletion
			};
		}

		await this.#cachePurges.enqueueNarInfos(
			cache,
			[storePathHash],
			purgePriority(queued)
		);

		const hasRetiredEveryReference = await this.retireAttestationRefs(
			cache,
			storePathHash,
			queued.generation
		);
		// This is the latest generation for the path, so remove its list even if an
		// earlier attempt already removed the reference rows. The same call removes
		// a stale object left by an interrupted replay.
		await this.#attestations.discardLists(cache, [storePathHash]);

		// Re-check the live edges because another path may have committed the same
		// NAR after this row was removed. The global reaper owns NAR deletion.
		const isNarScheduledForDeletion = await this.blobHashUnreferenced(
			queued.narHash
		);

		if (hasRetiredEveryReference) {
			this.clearQueuedNarInfoDeletion(cache.id, storePathHash, generation);
		}

		return {
			objectDeleted: true,
			narScheduledForDeletion: isNarScheduledForDeletion
		};
	}

	/**
	Advances the lifecycle generation and records the cache as deleted in the
	same statement. This revokes a cache of any size before physical cleanup
	drains its edges. A cache with no lifecycle row yet takes one insert
	instead.

	A later cache with the same name uses the advanced generation. Its reads
	therefore exclude every edge left by the deleted cache.

	For a private cache, the deletion timestamp makes content reads return
	absent-object results and makes availability report every requested path as
	missing while path-keyed objects await teardown.
	`CacheRegistrationService.recordLifecycle` removes the timestamp when the
	cache name is registered again.

	The read revision advances with the generation. Both are in the Workers
	Cache key, so a response the deleted cache produced is not served to a
	reader of the next cache of this name.
	*/
	async revokeCacheGeneration(cache: ResolvedCache): Promise<void> {
		await writeCacheLifecycle(this.#context.d1, async (table) => {
			const tenant = this.#context.requireTenant();
			const now = isoTimestamp(new Date());
			const { scope, access } = cache;
			const update = this.#context.d1
				.update(table)
				.set({
					access,
					generation: sql`${table.generation} + 1`,
					readRevision: sql`${table.readRevision} + 1`,
					deletedAt: now,
					updatedAt: now
				})
				.where(
					and(
						cacheLifecycleFilter(tenant, scope, table),
						eq(table.generation, cache.generation),
						isNull(table.deletedAt)
					)
				);
			const revoked = await update.run();

			if (revoked.meta.changes > 0) {
				return;
			}

			const lifecycle = await this.#context.d1
				.select({ deletedAt: table.deletedAt })
				.from(table)
				.where(cacheLifecycleFilter(tenant, scope, table))
				.get();
			if (lifecycle !== undefined) {
				if (lifecycle.deletedAt !== null) {
					return;
				}
				throw new CacheNotFoundError(scope);
			}

			const insert = this.#context.d1
				.insert(table)
				.values({
					tenant,
					...cacheIdentityColumns(scope),
					access,
					generation: secondCacheGeneration,
					readRevision: secondCacheReadRevision,
					deletedAt: now,
					updatedAt: now
				})
				.onConflictDoNothing();
			const inserted = await insert.run();
			if (inserted.meta.changes === 0) {
				throw new CacheNotFoundError(scope);
			}
		});
	}

	/**
	Queues one bounded page of reference edges from an earlier cache generation.
	The ordinary retirement drain removes the edges and credits their usage.

	A commit inserts its edge inside the same critical section that a cache
	deletion runs in, and it records its local narinfo before that insert, so
	the local transaction that queues every narinfo normally covers every
	committed edge. This sweep finds the revoked edges an interrupted earlier
	deletion left, which would otherwise keep counting towards the tenant's
	usage indefinitely.

	The cache-generation predicate excludes the edges of the current cache of
	this name. Retirement then matches the exact narinfo generation, which is a
	separate number, so a queued deletion cannot remove a newer recommitted
	edge.

	Returns the number of edges queued. The caller must hold the critical
	section.
	*/
	async queueRevokedCacheEdges(
		cache: ResolvedCache,
		limit: number
	): Promise<number> {
		const tenant = this.#context.requireTenant();
		const page = await this.#context.d1
			.select({
				storePathHash: d1Schema.blobReference.storePathHash,
				generation: d1Schema.blobReference.generation,
				narHash: d1Schema.blobReference.narHash
			})
			.from(d1Schema.blobReference)
			.leftJoin(d1Schema.cacheLifecycle, referencedCacheLifecycle())
			.where(
				and(
					eq(d1Schema.blobReference.tenant, tenant),
					cacheIdentityCondition(
						d1Schema.blobReference.cacheKind,
						d1Schema.blobReference.cacheName,
						cache.scope
					),
					revokedByCacheGeneration()
				)
			)
			.limit(limit)
			.all();

		if (page.length === 0) {
			return 0;
		}

		const now = isoTimestamp(new Date());

		this.#context.db.transaction((tx) => {
			for (const edge of page) {
				this.enqueueNarInfoDeletion(tx, cache, edge, now);
			}
		});

		return page.length;
	}

	/**
	Retires queued narinfo deletions for one cache within the invocation's D1
	allowance. Returns the number of published narinfo objects removed.

	The caller must hold the critical section. Each chunk completes its
	attestation retirement, generation checks, object deletions, edge
	retirement, accounting, and queue clears before the next chunk starts, so
	a timeout can repeat at most one chunk. Exact generation filters make
	replays idempotent and preserve objects from later recommits.

	The durable queue retains every unprocessed entry for the next pass.
	*/
	async retireTornDownNarInfos(
		cache: ResolvedCache,
		entries: readonly QueuedNarInfoDeletion[],
		_origin?: RequestOrigin,
		shouldDeferForInheritance = true
	): Promise<number> {
		await new PathReadAuthorityService(this.#context).requireWritable();

		if (entries.length === 0) {
			return 0;
		}

		const tenant = this.#context.requireTenant();
		const now = isoTimestamp(new Date());

		let deletedObjects = 0;

		const deferrals = shouldDeferForInheritance
			? this.deferralsOf(cache, entries)
			: new Map<string, { readonly isWithdrawn: boolean }>();
		const retirable = entries.filter(
			(entry) => !deferrals.has(deletionKey(entry))
		);

		await this.withdrawDeferredNarInfos(
			cache,
			entries.filter(
				(entry) => deferrals.get(deletionKey(entry))?.isWithdrawn === false
			)
		);

		for (const batch of chunk(retirable, maxFencedRetireRows)) {
			const retired = await this.retireTornDownChunk(cache, tenant, batch, now);

			if (retired === undefined) {
				break;
			}

			deletedObjects += retired;
		}

		return deletedObjects;
	}

	async deleteStorePath(
		cacheScope: CacheScope,
		storePathHash: StorePathHash,
		origin: RequestOrigin
	): Promise<DeletePathResponseInput> {
		const cache = this.#context.cacheRepository.resolve(cacheScope);

		if (cache === undefined) {
			return {
				storePathHash,
				deleted: false,
				narScheduledForDeletion: false
			};
		}

		// Keep row removal and opportunistic object cleanup in one critical section
		// so healing cannot recreate the object between them.
		return this.#context.criticalSection(async () => {
			await this.#context.transitions.refresh();
			if (
				!(await this.#context.transitions.hasReached(
					'blob-reference-read-authority',
					'complete'
				))
			) {
				throw new PathReadAuthorityMigrationPendingError();
			}

			const row = this.#context.db
				.select()
				.from(schema.narInfos)
				.where(
					and(
						eq(schema.narInfos.cacheId, cache.id),
						eq(schema.narInfos.storePathHash, storePathHash)
					)
				)
				.get();

			if (row === undefined) {
				const deletion = schema.narInfoDeletions;
				const queued = this.#context.db
					.select({ generation: deletion.generation })
					.from(deletion)
					.where(
						and(
							eq(deletion.cacheId, cache.id),
							eq(deletion.storePathHash, storePathHash),
							eq(deletion.explicit, true)
						)
					)
					.orderBy(desc(deletion.generation))
					.get();
				if (queued !== undefined) {
					return this.finishStorePathDeletion(
						cache,
						storePathHash,
						queued.generation,
						origin
					);
				}
				return {
					storePathHash,
					deleted: false,
					narScheduledForDeletion: false
				};
			}

			// Remove the row and enqueue cleanup atomically. The durable queue prevents
			// an interrupted object deletion from restoring the path, and the NAR grace
			// period starts only after cleanup removes the object.
			const now = isoTimestamp(new Date());

			this.#context.db.transaction((tx) => {
				tx.delete(schema.narInfos)
					.where(
						and(
							eq(schema.narInfos.cacheId, cache.id),
							eq(schema.narInfos.storePathHash, storePathHash)
						)
					)
					.run();
				tx.delete(schema.retentionGrace)
					.where(
						and(
							eq(schema.retentionGrace.cacheId, cache.id),
							eq(schema.retentionGrace.storePathHash, storePathHash)
						)
					)
					.run();
				this.enqueueNarInfoDeletion(tx, cache, row, now);
				new ProtectedInheritanceService(this.#context).capture(
					tx,
					cache,
					row,
					now
				);
			});

			return this.finishStorePathDeletion(
				cache,
				storePathHash,
				row.generation,
				origin
			);
		});
	}

	/**
	Removes `row` while the path's row still has its generation and NAR hash,
	together with the path's grace deadline, and queues the row's cleanup.
	Returns whether the row was removed. Call it in the transaction that
	decides the removal.
	*/
	removeNarInfoRow(
		handle: SchemaWriter,
		row: typeof schema.narInfos.$inferSelect
	): boolean {
		const cache = this.#context.cacheRepository.resolvedForId(row.cacheId);
		const deleted = handle
			.delete(schema.narInfos)
			.where(
				and(
					eq(schema.narInfos.cacheId, cache.id),
					eq(schema.narInfos.storePathHash, row.storePathHash),
					eq(schema.narInfos.generation, row.generation),
					eq(schema.narInfos.narHash, row.narHash)
				)
			)
			.returning({
				storePathHash: schema.narInfos.storePathHash,
				narHash: schema.narInfos.narHash,
				generation: schema.narInfos.generation,
				hasAttestations: schema.narInfos.hasAttestations
			})
			.get();

		if (deleted === undefined) {
			return false;
		}

		handle
			.delete(schema.retentionGrace)
			.where(
				and(
					eq(schema.retentionGrace.cacheId, cache.id),
					eq(schema.retentionGrace.storePathHash, row.storePathHash)
				)
			)
			.run();
		this.enqueueNarInfoDeletion(
			handle,
			cache,
			deleted,
			isoTimestamp(new Date())
		);

		return true;
	}

	/**
	Records the generation of a planned replacement, whose charge can reach D1
	until `chargeDeadline`. Unless the replacement removes the entry, garbage
	collection queues the generation for narinfo deletion after the deadline.
	*/
	queueReplacementCleanup(
		handle: SchemaWriter,
		cache: ResolvedCache,
		entry: TornDownNarInfo,
		chargeDeadline: IsoTimestamp
	): void {
		const dueAt = new Date(
			Date.parse(chargeDeadline) + replacementCleanupMarginMs
		);
		handle
			.insert(schema.replacementChargeCleanups)
			.values({
				cacheId: cache.id,
				storePathHash: entry.storePathHash,
				generation: entry.generation,
				narHash: entry.narHash,
				dueAt: isoTimestamp(dueAt)
			})
			.run();
	}

	/**
	Removes the cleanup of a planned replacement. Returns false when the entry
	is gone because garbage collection has queued the generation for deletion.
	*/
	cancelReplacementCleanup(
		handle: SchemaWriter,
		cacheId: CacheId,
		storePathHash: StorePathHash,
		generation: NarInfoGeneration
	): boolean {
		const table = schema.replacementChargeCleanups;
		const removed = handle
			.delete(table)
			.where(
				and(
					eq(table.cacheId, cacheId),
					eq(table.storePathHash, storePathHash),
					eq(table.generation, generation)
				)
			)
			.returning({ generation: table.generation })
			.get();

		return removed !== undefined;
	}

	/**
	Queues the narinfo deletion of the replacement cleanups that are due at
	`now`, at most one page. Returns whether the page was full.
	*/
	queueDueReplacementCleanups(now: IsoTimestamp): boolean {
		const table = schema.replacementChargeCleanups;

		return this.#context.db.transaction((tx) => {
			const due = tx
				.select({
					cacheId: table.cacheId,
					storePathHash: table.storePathHash,
					generation: table.generation,
					narHash: table.narHash
				})
				.from(table)
				.where(lte(table.dueAt, now))
				.orderBy(asc(table.dueAt))
				.limit(maxReplacementCleanupsQueuedPerRun)
				.all();
			const byCache = Map.groupBy(due, (entry) => entry.cacheId);

			for (const [cacheId, rows] of byCache) {
				const entries = rows.map(({ storePathHash, generation, narHash }) => ({
					storePathHash,
					generation,
					narHash
				}));
				this.enqueueNarInfoDeletions(
					tx,
					this.#context.cacheRepository.resolvedForId(cacheId),
					entries,
					now
				);

				for (const list of jsonRowLists(entries)) {
					tx.delete(table)
						.where(
							and(
								eq(table.cacheId, cacheId),
								list.matches({
									storePathHash: table.storePathHash,
									generation: table.generation
								})
							)
						)
						.run();
				}
			}

			return due.length === maxReplacementCleanupsQueuedPerRun;
		});
	}

	/**
	The time at which the next replacement cleanup is due, or `undefined` when
	there is none.
	*/
	replacementCleanupDueAt(): number | undefined {
		const table = schema.replacementChargeCleanups;
		const row = this.#context.db
			.select({ dueAt: min(table.dueAt) })
			.from(table)
			.get();

		return row?.dueAt == undefined ? undefined : Date.parse(row.dueAt);
	}

	// The caller must hold the critical section. Remove the stale row and enqueue
	// cleanup atomically so an interrupted reconciliation cannot recreate the
	// path. Garbage collection retries any object cleanup left in the queue.
	async reconcileMissingNar(
		row: typeof schema.narInfos.$inferSelect,
		origin?: RequestOrigin,
		shouldDeferCleanup = false
	): Promise<boolean> {
		await new PathReadAuthorityService(this.#context).requireWritable();

		const cache = this.#context.cacheRepository.resolvedForId(row.cacheId);
		const wasRemoved = this.#context.db.transaction((tx) =>
			this.removeNarInfoRow(tx, row)
		);

		if (!wasRemoved || shouldDeferCleanup) {
			return wasRemoved;
		}

		try {
			await this.deleteQueuedNarInfo(
				cache,
				row.storePathHash,
				row.generation,
				origin
			);
		} catch {
			// The durable queue remains for garbage collection to retry.
		}

		return true;
	}

	/**
	Runs the queued cleanup of rows that {@link reconcileMissingNar} removed
	with deferred cleanup. Each row has its own critical section, so the input
	gate does not stay closed across every R2 delete. A failed row stays
	queued for garbage collection.

	Opens critical sections; do not call this from inside one.
	*/
	async cleanUpRemovedNarInfos(
		rows: readonly (typeof schema.narInfos.$inferSelect)[],
		origin?: RequestOrigin
	): Promise<void> {
		await new PathReadAuthorityService(this.#context).requireWritable();

		for (const row of rows) {
			const cache = this.#context.cacheRepository.resolvedForId(row.cacheId);

			try {
				await this.#context.criticalSection(() =>
					this.deleteQueuedNarInfo(
						cache,
						row.storePathHash,
						row.generation,
						origin
					)
				);
			} catch (error) {
				// The durable queue remains for garbage collection to retry.
				rootLogger().warn('removed narinfo cleanup failed', {
					cache: cache.scope,
					storePathHash: row.storePathHash,
					errorMessage: error instanceof Error ? error.message : String(error)
				});
			}
		}
	}
}
