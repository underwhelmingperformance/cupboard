import { type Logger } from '@cupboard/logger';
import { NixSha256Hash } from '@cupboard/nix-store/hash';
import { NarInfo } from '@cupboard/nix-store/narinfo';
import {
	type CacheAccessMode,
	type CacheName,
	type CacheScope,
	type NarInfoGeneration,
	type NixSha256HashString,
	storedReferencesSchema,
	type StorePathHash,
	type StorePathString,
	type TenantId
} from '@cupboard/nix-store/scalars';
import { byCodeUnit, StorePath } from '@cupboard/nix-store/store-path';
import { type CacheMetadataEntry } from '@cupboard/protocol/cache-metadata';
import {
	type AuthorizationDetails,
	isCoveredByToken
} from '@cupboard/protocol/grants';
import {
	type ReuseViewName,
	type ReuseViewRevision,
	type ReuseViewSelector
} from '@cupboard/protocol/reuse-views';
import {
	and,
	eq,
	getTableColumns,
	inArray,
	isNull,
	notExists,
	type SQL,
	sql
} from 'drizzle-orm';
import { type DrizzleD1Database } from 'drizzle-orm/d1';
import { z } from 'zod';

import {
	type CacheId,
	cacheScopeFromRow,
	cacheSelectorsCondition,
	type ResolvedCache
} from '../db/cache.ts';
import { authorisedByPathGeneration } from '../db/cache-generation.ts';
import * as d1Schema from '../db/d1-schema.ts';
import * as schema from '../db/schema.ts';
import {
	readWithOneRetry,
	sharedFactsRefusal,
	type SharedFactsStep
} from '../db/transient.ts';
import {
	MetadataCandidateBudgetExceededError,
	MetadataNarInfoInvalidError,
	MetadataNarInfoTooLargeError,
	StoredReferencesInvalidError,
	StoredSignaturesInvalidError
} from '../errors.ts';
import { narObjectKey } from '../http/http.ts';
import { parseStored } from '../http/parse.ts';
import { renderCacheMetadataEntry } from '../read/metadata-read.ts';

import { batchNonEmpty, presentNarObjects } from './bulk.ts';
import { CandidateBudget, candidateRowSchema } from './candidate-budget.ts';
import { type ServerContext } from './context.ts';
import { inFlightUploadSelect } from './in-flight-upload.ts';
import { type JsonRowList, jsonRowLists, jsonValueLists } from './json-list.ts';
import { ReuseAuthority, type ReuseViewMembership } from './reuse-authority.ts';
import { reuseViewSelectorsFromRows } from './reuse-view-selectors.ts';
import {
	type SemanticFields,
	semanticVersionCount
} from './semantic-version.ts';
import { storedSignaturesSchema } from './signing-keys.ts';
import {
	hasSubrequestsFor,
	requireSubrequestsFor
} from './subrequest-slice.ts';

/**
The most distinct NARs one store path may have among its backed copies
before a lookup stops. The probe heads one object for each distinct NAR, so
this bounds the R2 requests one path costs; copies that agree share one NAR
and cost one head however many caches hold them. A path over the limit is
served as a miss without the probe, which its disagreeing copies would make
it in any case.
*/
export const reuseDistinctNarLimit = 16;

/**
The D1 calls a batch probe makes before its NAR heads: one batch each for
the committed edges, the blob metadata and the tenant ownership of its
candidates. Each list is bound as one parameter, so the count does not grow
with the batch.
*/
export const reuseViewProbeD1CallsPerChunk = 3;

type CandidateRow = typeof schema.narInfos.$inferSelect;

/**
A committed narinfo row in a cache that a reuse view includes.
*/
export interface ViewCandidate extends SemanticFields {
	readonly storePathHash: StorePathHash;
	readonly cacheId: CacheId;
	readonly cache: CacheScope;
}

const viewCandidateRowSchema = candidateRowSchema.extend({
	cacheKind: z.enum(['default', 'named']),
	cacheName: z.string().nullable()
});

export interface ViewCandidates {
	readonly access: CacheAccessMode;
	readonly rows: readonly ViewCandidate[];
}

interface GateSnapshot {
	readonly tenant: TenantId;
	readonly revision: ReuseViewRevision;
	readonly access: CacheAccessMode;
	readonly candidates: readonly CandidateRow[];
}

interface GateBatchSnapshot {
	readonly tenant: TenantId;
	readonly revision: ReuseViewRevision;
	readonly access: CacheAccessMode;
	readonly candidates: readonly CandidateRow[];
	readonly inputBytes: number;
}

type BatchVerificationOptions =
	| { readonly metadata: true; readonly inputBytes: number }
	| { readonly metadata?: false };

export type ReuseViewMetadataBatch =
	| {
			readonly kind: 'ready';
			readonly revision: ReuseViewRevision;
			readonly access: CacheAccessMode;
			readonly entries: Iterable<CacheMetadataEntry>;
	  }
	| { readonly kind: 'changed' }
	| { readonly kind: 'unavailable' };

interface BlobFields {
	readonly fileHash: NixSha256HashString;
	readonly fileSize: number;
	readonly compression: 'zstd';
	readonly incarnation: number;
}

interface VerifiedCandidates {
	readonly candidates: readonly CandidateRow[];
	readonly blobs: ReadonlyMap<string, BlobFields>;
}

function recordedObjectVersions(
	candidates: readonly CandidateRow[],
	blobs: ReadonlyMap<string, BlobFields>
): { readonly narHash: NixSha256HashString; readonly incarnation: number }[] {
	return candidates.flatMap((candidate) => {
		const blob = blobs.get(candidate.narHash);

		return blob === undefined
			? []
			: { narHash: candidate.narHash, incarnation: blob.incarnation };
	});
}

/**
One candidate version, as the edge lookup compares it.

SQL compares a row list column by column, and a comparison against NULL
never matches, so the default cache's absent name uses an empty string
and the statement reads the column through `coalesce`. A cache name has at
least one character, so no named cache collides with that.
*/
interface CandidateVersion {
	readonly cacheKind: CacheScope['kind'];
	readonly cacheName: string;
	readonly storePathHash: StorePathHash;
	readonly generation: NarInfoGeneration;
}

function listedCacheName(scope: CacheScope): string {
	return scope.kind === 'named' ? scope.name : '';
}

/**
How many distinct NARs each path has among `candidates`, which is the number
of heads its probe costs.
*/
function distinctNarCounts(
	candidates: readonly CandidateRow[]
): ReadonlyMap<StorePathHash, number> {
	const narHashesByPath = new Map<StorePathHash, Set<NixSha256HashString>>();

	for (const candidate of candidates) {
		const narHashes = narHashesByPath.get(candidate.storePathHash) ?? new Set();
		narHashes.add(candidate.narHash);
		narHashesByPath.set(candidate.storePathHash, narHashes);
	}

	return new Map(
		narHashesByPath
			.entries()
			.map(([storePathHash, narHashes]) => [storePathHash, narHashes.size])
	);
}

/**
The backed candidates without those of any path over
`reuseDistinctNarLimit`. Each path over the limit is logged once.
*/
function withinDistinctNarLimit(
	logger: Logger,
	view: ReuseViewName,
	backed: readonly CandidateRow[]
): CandidateRow[] {
	const overLimit = new Set(
		distinctNarCounts(backed)
			.entries()
			.filter(([, distinctNars]) => distinctNars > reuseDistinctNarLimit)
			.map(([storePathHash]) => storePathHash)
	);

	for (const storePathHash of overLimit) {
		logger.warn('reuse lookup exceeded the distinct NAR limit', {
			view,
			storePathHash,
			limit: reuseDistinctNarLimit
		});
	}

	return backed.filter((candidate) => !overLimit.has(candidate.storePathHash));
}

function candidateKey(
	candidate: Pick<CandidateRow, 'cacheId' | 'storePathHash'>
): string {
	return JSON.stringify([candidate.cacheId, candidate.storePathHash]);
}

// The identity of one committed version, as an edge row and a candidate row
// each describe it. A default cache has no stored name, and the key uses an
// empty string for it so both sides agree.
function versionKey(version: {
	readonly cacheKind: CacheScope['kind'] | null;
	readonly cacheName: string | null;
	readonly storePathHash: StorePathHash;
	readonly generation: NarInfoGeneration;
	readonly narHash: NixSha256HashString;
}): string {
	return JSON.stringify([
		version.cacheKind,
		version.cacheName ?? '',
		version.storePathHash,
		version.generation,
		version.narHash
	]);
}

/**
Builds the query for the committed reference edges of one list of candidate
versions. The versions travel as a row list, so the query binds the same
parameters however many caches hold the path.

The parameter test imports this builder and inspects the statement it makes.
*/
export function reuseEdgeSelect(
	database: DrizzleD1Database<typeof d1Schema>,
	tenant: TenantId,
	access: CacheAccessMode,
	versions: JsonRowList<CandidateVersion>
) {
	const blob = d1Schema.blobReference;
	const lifecycle = d1Schema.cacheLifecycle;
	const candidateRows = versions.insertSource([
		sql`${versions.column('cacheKind')} as cache_kind`,
		sql`${versions.column('cacheName')} as cache_name`,
		sql`${versions.column('storePathHash')} as store_path_hash`,
		sql`${versions.column('generation')} as generation`
	]);
	const candidateIdentity = and(
		eq(lifecycle.tenant, tenant),
		eq(lifecycle.cacheKind, sql`requested_versions.cache_kind`),
		sql`${lifecycle.cacheName} is nullif(requested_versions.cache_name, '')`,
		eq(lifecycle.access, access)
	);
	const edgeIdentity = and(
		eq(blob.tenant, tenant),
		eq(blob.cacheKind, lifecycle.cacheKind),
		sql`${blob.cacheName} is ${lifecycle.cacheName}`,
		eq(blob.cacheGeneration, lifecycle.generation),
		eq(blob.storePathHash, sql`requested_versions.store_path_hash`),
		eq(blob.generation, sql`requested_versions.generation`),
		authorisedByPathGeneration()
	);
	return database
		.select({
			cacheKind: sql<CacheScope['kind']>`blob_ref_storage.cache_kind`.as(
				'cache_kind'
			),
			cacheName: sql<CacheName | null>`blob_ref_storage.cache_name`.as(
				'cache_name'
			),
			storePathHash: sql<StorePathHash>`blob_ref_storage.store_path_hash`.as(
				'store_path_hash'
			),
			generation: sql<NarInfoGeneration>`blob_ref_storage.generation`.as(
				'generation'
			),
			narHash: sql<NixSha256HashString>`blob_ref_storage.nar_hash`.as(
				'nar_hash'
			)
		})
		.from(
			sql`(${candidateRows}) requested_versions cross join ${lifecycle} cross join ${blob}`
		)
		.where(and(candidateIdentity, edgeIdentity));
}

/**
The NAR URL a view's narinfo advertises, relative to the base URL the reader
addressed the view with.

The NAR remains under the view's stable route. The route resolves the view
again and applies the same access check as the narinfo request.
*/
function narUrlForView(
	narHash: NixSha256HashString,
	incarnation: number
): string {
	const key = narObjectKey(narHash, incarnation);

	return key;
}

/**
Resolves narinfos through a reuse view. Unlike ordinary narinfo reads, this
path enters the Durable Object so it can fence the view revision and local
candidate generations. Shared D1 and R2 reads run outside the input gate,
followed by a synchronous revalidation under the gate.
*/
export class ReuseViewLookupService {
	readonly #context: ServerContext;
	constructor(context: ServerContext) {
		this.#context = context;
	}

	/**
	The cache a candidate belongs to.

	A candidate reached this service through a join on `cache_identity`, so a
	null here means the row refers to no cache and the repository refuses it.
	*/
	private candidateCache(
		candidate: Pick<CandidateRow, 'cacheId'>
	): ResolvedCache {
		return this.#context.cacheRepository.resolvedForId(candidate.cacheId);
	}

	private candidateVersionKey(candidate: CandidateRow): string {
		const scope = this.#context.cacheRepository.scopeForId(candidate.cacheId);

		return versionKey({
			cacheKind: scope.kind,
			cacheName: listedCacheName(scope),
			storePathHash: candidate.storePathHash,
			generation: candidate.generation,
			narHash: candidate.narHash
		});
	}

	// Bind only the key columns: a candidate row also includes the narinfo's
	// references and signatures, which the list would otherwise include.
	private candidateVersions(
		candidates: readonly CandidateRow[]
	): CandidateVersion[] {
		return candidates.map((candidate) => {
			const scope = this.#context.cacheRepository.scopeForId(candidate.cacheId);

			return {
				cacheKind: scope.kind,
				cacheName: listedCacheName(scope),
				storePathHash: candidate.storePathHash,
				generation: candidate.generation
			};
		});
	}

	/**
	The narinfo rows for paths matching `hashFilter` in every selected cache.

	The selectors use one bound list, so a view of any width reads its
	candidates in one statement, and the primary key gives at most one row per
	cache and path.
	*/
	private candidateRows(
		selectors: readonly ReuseViewSelector[],
		access: CacheAccessMode,
		hashFilter: SQL
	): CandidateRow[] {
		return this.#context.db
			.select(getTableColumns(schema.narInfos))
			.from(schema.narInfos)
			.innerJoin(
				schema.cacheIdentities,
				eq(schema.cacheIdentities.id, schema.narInfos.cacheId)
			)
			.where(this.candidateFilter(selectors, access, hashFilter))
			.orderBy(schema.narInfos.storePathHash, schema.narInfos.cacheId)
			.all();
	}

	private candidateFilter(
		selectors: readonly ReuseViewSelector[],
		access: CacheAccessMode,
		hashFilter: SQL
	): SQL | undefined {
		return and(hashFilter, this.includedCacheFilter(selectors, access));
	}

	// A view includes only live caches with its own access.
	private includedCacheFilter(
		selectors: readonly ReuseViewSelector[],
		access: CacheAccessMode
	): SQL | undefined {
		return and(
			eq(schema.cacheIdentities.access, access),
			isNull(schema.cacheIdentities.deletedAt),
			cacheSelectorsCondition(
				schema.cacheIdentities.kind,
				schema.cacheIdentities.name,
				selectors
			)
		);
	}

	private membership(
		view: ReuseViewName,
		access: CacheAccessMode
	): ReuseViewMembership {
		const caches = this.#context.db
			.select({
				kind: schema.cacheIdentities.kind,
				name: schema.cacheIdentities.name
			})
			.from(schema.cacheIdentities)
			.where(this.includedCacheFilter(this.viewSelectors(view), access))
			.all();

		return {
			view,
			access,
			caches: caches.map((cache) => cacheScopeFromRow(cache))
		};
	}

	// Measures the candidate rows of `storePathHashes` in the view's caches and
	// returns their size in the rendered metadata page. Throws
	// `MetadataCandidateBudgetExceededError` when they exceed the budget.
	private metadataCandidateBytes(
		selectors: readonly ReuseViewSelector[],
		access: CacheAccessMode,
		storePathHashes: readonly StorePathHash[]
	): number {
		const budget = new CandidateBudget();

		for (const hashes of jsonValueLists(storePathHashes)) {
			const rows = this.#context.db
				.select({ bytes: CandidateBudget.rowBytes })
				.from(schema.narInfos)
				.innerJoin(
					schema.cacheIdentities,
					eq(schema.cacheIdentities.id, schema.narInfos.cacheId)
				)
				.where(
					this.candidateFilter(
						selectors,
						access,
						inArray(schema.narInfos.storePathHash, hashes)
					)
				)
				.limit(budget.rowLimit)
				.all();
			budget.add(rows);
		}

		return budget.bytes;
	}

	private candidateRowFilter(candidate: CandidateRow): SQL | undefined {
		return and(
			eq(schema.narInfos.cacheId, candidate.cacheId),
			eq(schema.narInfos.storePathHash, candidate.storePathHash)
		);
	}

	private viewSelectors(view: ReuseViewName): ReuseViewSelector[] {
		return reuseViewSelectorsFromRows(
			view,
			this.#context.db
				.select({
					kind: schema.nativeReuseViewSelectors.kind,
					cacheName: schema.nativeReuseViewSelectors.cacheName,
					prefix: schema.nativeReuseViewSelectors.prefix
				})
				.from(schema.nativeReuseViewSelectors)
				.where(eq(schema.nativeReuseViewSelectors.view, view))
				.all()
		);
	}

	// Read the view revision and candidates in one input-gate snapshot.
	private snapshotCandidates(
		view: ReuseViewName,
		access: CacheAccessMode,
		storePathHash: StorePathHash
	): GateSnapshot | undefined {
		const viewRow = this.#context.db
			.select({
				access: schema.reuseViews.access,
				revision: schema.reuseViews.revision
			})
			.from(schema.reuseViews)
			.where(eq(schema.reuseViews.name, view))
			.get();

		if (viewRow?.access !== access) {
			return undefined;
		}

		const selectors = this.viewSelectors(view);
		const candidates = this.candidateRows(
			selectors,
			viewRow.access,
			eq(schema.narInfos.storePathHash, storePathHash)
		);

		return {
			tenant: this.#context.requireTenant(),
			revision: viewRow.revision,
			access: viewRow.access,
			candidates
		};
	}

	private snapshotCandidateBatch(
		view: ReuseViewName,
		access: CacheAccessMode,
		storePathHashes: readonly StorePathHash[],
		options: { readonly metadata?: boolean } = {}
	): GateBatchSnapshot | undefined {
		const viewRow = this.#context.db
			.select({
				access: schema.reuseViews.access,
				revision: schema.reuseViews.revision
			})
			.from(schema.reuseViews)
			.where(eq(schema.reuseViews.name, view))
			.get();

		if (viewRow?.access !== access) {
			return undefined;
		}

		const selectors = this.viewSelectors(view);

		const inputBytes =
			options.metadata === true
				? this.metadataCandidateBytes(
						selectors,
						viewRow.access,
						storePathHashes
					)
				: 0;

		const candidates = jsonValueLists(storePathHashes).flatMap((hashes) =>
			this.candidateRows(
				selectors,
				viewRow.access,
				inArray(schema.narInfos.storePathHash, hashes)
			)
		);

		return {
			tenant: this.#context.requireTenant(),
			revision: viewRow.revision,
			access: viewRow.access,
			candidates,
			inputBytes
		};
	}

	// A local narinfo row can describe a generation that is still reserved.
	// Require the exact committed edge, tenant ownership, blob metadata, and a
	// live canonical object before using a candidate.
	private async verifyOffGate(
		logger: Logger,
		view: ReuseViewName,
		snapshot: GateSnapshot
	): Promise<VerifiedCandidates> {
		const { tenant, candidates } = snapshot;
		const [first] = candidates;

		if (first === undefined) {
			return { candidates: [], blobs: new Map() };
		}

		const uniqueHashes = [
			...new Set(candidates.map((candidate) => candidate.narHash))
		];
		// The whole candidate set travels as one row list, so the statement count
		// comes from the statement and a path held by many caches costs the
		// invocation no more than a path held by one.
		const edgeQueries = jsonRowLists(this.candidateVersions(candidates)).map(
			(versions) =>
				reuseEdgeSelect(this.#context.d1, tenant, snapshot.access, versions)
		);
		const [edgeResults, states, owned] = await this.sharedFacts(
			logger,
			tenant,
			'reuse-view-reference-read',
			() =>
				Promise.all([
					readWithOneRetry(() => batchNonEmpty(this.#context.d1, edgeQueries)),
					readWithOneRetry(() =>
						batchNonEmpty(
							this.#context.d1,
							jsonValueLists(uniqueHashes).map((narHashes) =>
								this.#context.d1
									.select({
										narHash: d1Schema.blobState.narHash,
										fileHash: d1Schema.blobState.fileHash,
										fileSize: d1Schema.blobState.fileSize,
										compression: d1Schema.blobState.compression,
										incarnation: d1Schema.blobState.incarnation
									})
									.from(d1Schema.blobState)
									.where(inArray(d1Schema.blobState.narHash, narHashes))
							)
						)
					),
					readWithOneRetry(() =>
						batchNonEmpty(
							this.#context.d1,
							jsonValueLists(uniqueHashes).map((narHashes) =>
								this.#context.d1
									.select({ narHash: d1Schema.tenantBlob.narHash })
									.from(d1Schema.tenantBlob)
									.where(
										and(
											eq(d1Schema.tenantBlob.tenant, tenant),
											inArray(d1Schema.tenantBlob.narHash, narHashes)
										)
									)
							)
						)
					)
				])
		);

		// The edge rows come back in no guaranteed order, so match candidates on
		// the full version key and not by position.
		const committedVersions = new Set(
			edgeResults.flat().map((edge) => versionKey(edge))
		);
		const committedCaches = new Set(
			candidates
				.filter((candidate) =>
					committedVersions.has(this.candidateVersionKey(candidate))
				)
				.map((candidate) => candidate.cacheId)
		);
		const blobs = new Map(
			states.flat().map((state) => [
				state.narHash,
				{
					fileHash: state.fileHash,
					fileSize: state.fileSize,
					compression: state.compression,
					incarnation: state.incarnation
				}
			])
		);
		const ownedHashes = new Set(owned.flat().map((row) => row.narHash));
		const backed = withinDistinctNarLimit(
			logger,
			view,
			candidates.filter(
				(candidate) =>
					committedCaches.has(candidate.cacheId) &&
					blobs.has(candidate.narHash) &&
					ownedHashes.has(candidate.narHash)
			)
		);
		const presentHashes = await this.sharedFacts(
			logger,
			tenant,
			'reuse-view-object-probe',
			() =>
				presentNarObjects(
					this.#context.env.BLOBS,
					recordedObjectVersions(backed, blobs)
				)
		);

		return {
			candidates: backed.filter((candidate) =>
				presentHashes.has(candidate.narHash)
			),
			blobs
		};
	}

	private async verifyCandidates(
		logger: Logger,
		view: ReuseViewName,
		tenant: TenantId,
		access: CacheAccessMode,
		candidates: readonly CandidateRow[],
		options: BatchVerificationOptions = {}
	): Promise<VerifiedCandidates> {
		if (candidates.length === 0) {
			return { candidates: [], blobs: new Map() };
		}

		const uniqueHashes = [
			...new Set(candidates.map((candidate) => candidate.narHash))
		];
		const edgeQueries = jsonRowLists(this.candidateVersions(candidates)).map(
			(versions) => reuseEdgeSelect(this.#context.d1, tenant, access, versions)
		);
		const stateQueries = jsonValueLists(uniqueHashes).map((narHashes) =>
			this.#context.d1
				.select({
					narHash: d1Schema.blobState.narHash,
					fileHash: d1Schema.blobState.fileHash,
					fileSize: d1Schema.blobState.fileSize,
					compression: d1Schema.blobState.compression,
					incarnation: d1Schema.blobState.incarnation
				})
				.from(d1Schema.blobState)
				.where(inArray(d1Schema.blobState.narHash, narHashes))
		);
		const ownershipQueries = jsonValueLists(uniqueHashes).map((narHashes) =>
			this.#context.d1
				.select({ narHash: d1Schema.tenantBlob.narHash })
				.from(d1Schema.tenantBlob)
				.where(
					and(
						eq(d1Schema.tenantBlob.tenant, tenant),
						inArray(d1Schema.tenantBlob.narHash, narHashes)
					)
				)
		);
		const [edgePages, statePages, ownershipPages] = await this.sharedFacts(
			logger,
			tenant,
			'reuse-view-reference-read',
			() =>
				Promise.all([
					readWithOneRetry(() => batchNonEmpty(this.#context.d1, edgeQueries)),
					readWithOneRetry(() => batchNonEmpty(this.#context.d1, stateQueries)),
					readWithOneRetry(() =>
						batchNonEmpty(this.#context.d1, ownershipQueries)
					)
				])
		);

		const committedCandidates = new Set(
			edgePages.flat().map((edge) => versionKey(edge))
		);
		const blobs = new Map(
			statePages.flat().map((state) => [
				state.narHash,
				{
					fileHash: state.fileHash,
					fileSize: state.fileSize,
					compression: state.compression,
					incarnation: state.incarnation
				}
			])
		);
		const ownedHashes = new Set(
			ownershipPages.flat().map((row) => row.narHash)
		);

		const committed = candidates.filter(
			(candidate) =>
				committedCandidates.has(this.candidateVersionKey(candidate)) &&
				blobs.has(candidate.narHash) &&
				ownedHashes.has(candidate.narHash)
		);
		const backed =
			options.metadata === true
				? committed
				: withinDistinctNarLimit(logger, view, committed);
		const metadataHeads = new Set(backed.map((candidate) => candidate.narHash))
			.size;

		if (options.metadata === true && !hasSubrequestsFor(metadataHeads)) {
			throw new MetadataCandidateBudgetExceededError(
				candidates.length,
				options.inputBytes
			);
		}

		requireSubrequestsFor(
			options.metadata === true
				? metadataHeads
				: distinctNarCounts(backed)
						.values()
						.reduce((heads, count) => heads + count, 0),
			options.metadata === true
				? 'reuse-view metadata probe'
				: 'reuse-view availability probe'
		);
		const presentHashes = await this.sharedFacts(
			logger,
			tenant,
			'reuse-view-object-probe',
			() =>
				presentNarObjects(
					this.#context.env.BLOBS,
					recordedObjectVersions(backed, blobs)
				)
		);

		return {
			candidates: backed.filter((candidate) =>
				presentHashes.has(candidate.narHash)
			),
			blobs
		};
	}

	// Revalidate the view revision and each surviving candidate under the input
	// gate. A concurrent view edit, recommit, or deletion then produces a miss
	// instead of serving a stale generation. Do not recheck candidates already
	// rejected off-gate: churn in an unusable row must not create a negative Nix
	// cache entry. Revision numbers also survive deletion, so recreating a view
	// cannot match a revision captured before deletion.
	private revalidateSnapshot(
		snapshot: GateSnapshot,
		view: ReuseViewName,
		verified: VerifiedCandidates
	): VerifiedCandidates | undefined {
		const viewRow = this.#context.db
			.select({
				access: schema.reuseViews.access,
				revision: schema.reuseViews.revision
			})
			.from(schema.reuseViews)
			.where(eq(schema.reuseViews.name, view))
			.get();

		if (
			viewRow?.revision !== snapshot.revision ||
			viewRow.access !== snapshot.access
		) {
			return undefined;
		}

		for (const candidate of verified.candidates) {
			const current = this.#context.db
				.select({
					access: schema.cacheIdentities.access,
					deletedAt: schema.cacheIdentities.deletedAt,
					generation: schema.narInfos.generation,
					narHash: schema.narInfos.narHash
				})
				.from(schema.narInfos)
				.innerJoin(
					schema.cacheIdentities,
					eq(schema.cacheIdentities.id, schema.narInfos.cacheId)
				)
				.where(this.candidateRowFilter(candidate))
				.get();

			if (
				current?.access !== snapshot.access ||
				current.deletedAt !== null ||
				current.generation !== candidate.generation ||
				current.narHash !== candidate.narHash
			) {
				return undefined;
			}
		}

		return verified;
	}

	private revalidateCandidates(
		snapshot: GateBatchSnapshot,
		view: ReuseViewName,
		verified: VerifiedCandidates
	): VerifiedCandidates | undefined {
		const viewRow = this.#context.db
			.select({
				access: schema.reuseViews.access,
				revision: schema.reuseViews.revision
			})
			.from(schema.reuseViews)
			.where(eq(schema.reuseViews.name, view))
			.get();

		if (
			viewRow?.revision !== snapshot.revision ||
			viewRow.access !== snapshot.access
		) {
			return undefined;
		}

		const candidatePaths = verified.candidates.map((candidate) => ({
			cacheId: candidate.cacheId,
			storePathHash: candidate.storePathHash
		}));
		const currentRows = jsonRowLists(candidatePaths).flatMap((candidateBatch) =>
			this.#context.db
				.select({
					access: schema.cacheIdentities.access,
					cacheId: schema.narInfos.cacheId,
					deletedAt: schema.cacheIdentities.deletedAt,
					storePathHash: schema.narInfos.storePathHash,
					generation: schema.narInfos.generation,
					narHash: schema.narInfos.narHash
				})
				.from(schema.narInfos)
				.innerJoin(
					schema.cacheIdentities,
					eq(schema.cacheIdentities.id, schema.narInfos.cacheId)
				)
				.where(
					candidateBatch.matches({
						cacheId: schema.narInfos.cacheId,
						storePathHash: schema.narInfos.storePathHash
					})
				)
				.all()
		);
		const currentByCandidate = new Map(
			currentRows.map((current) => [candidateKey(current), current])
		);

		for (const candidate of verified.candidates) {
			const current = currentByCandidate.get(candidateKey(candidate));

			if (
				current?.access !== snapshot.access ||
				current.deletedAt !== null ||
				current.generation !== candidate.generation ||
				current.narHash !== candidate.narHash
			) {
				return undefined;
			}
		}

		return verified;
	}

	private hasSingleSemanticCandidate(
		logger: Logger,
		view: ReuseViewName,
		storePathHash: StorePathHash,
		candidates: readonly CandidateRow[]
	): boolean {
		if (candidates.length === 0) {
			return false;
		}

		if (semanticVersionCount(storePathHash, candidates) > 1) {
			logger.warn('reuse lookup found conflicting candidates', {
				view,
				storePathHash,
				caches: candidates
					.map((candidate) =>
						this.#context.cacheRepository.scopeForId(candidate.cacheId)
					)
					.map((cache) => JSON.stringify(cache))
					.toSorted(byCodeUnit)
			});

			return false;
		}

		return true;
	}

	private renderSingleCandidate(
		logger: Logger,
		view: ReuseViewName,
		storePathHash: StorePathHash,
		settled: VerifiedCandidates
	): NarInfo | undefined {
		if (
			!this.hasSingleSemanticCandidate(
				logger,
				view,
				storePathHash,
				settled.candidates
			)
		) {
			return undefined;
		}

		const referencesFault = (cause: Error): StoredReferencesInvalidError =>
			new StoredReferencesInvalidError(storePathHash, cause);
		const ordered = settled.candidates
			.map((candidate) => ({
				candidate,
				cacheId: this.candidateCache(candidate).id
			}))
			.toSorted((left, right) => left.cacheId - right.cacheId)
			.map((entry) => entry.candidate);
		const row = ordered[0];

		if (row === undefined) {
			return undefined;
		}

		const blob = settled.blobs.get(row.narHash);

		if (blob === undefined) {
			return undefined;
		}

		const signaturesFault = (cause: Error): StoredSignaturesInvalidError =>
			new StoredSignaturesInvalidError(storePathHash, cause);
		const signatures = [
			...new Set(
				ordered.flatMap((candidate) =>
					parseStored(
						storedSignaturesSchema,
						candidate.sigsJson,
						signaturesFault
					)
				)
			)
		].toSorted(byCodeUnit);

		return new NarInfo(
			new StorePath(row.storePath),
			narUrlForView(row.narHash, blob.incarnation),
			blob.compression,
			NixSha256Hash.parse(blob.fileHash),
			blob.fileSize,
			NixSha256Hash.parse(row.narHash),
			row.narSize,
			parseStored(storedReferencesSchema, row.referencesJson, referencesFault),
			row.deriver ?? undefined,
			row.ca ?? undefined,
			signatures
		);
	}

	private *renderMetadataEntries(
		logger: Logger,
		view: ReuseViewName,
		storePaths: readonly StorePathString[],
		settled: VerifiedCandidates
	): Generator<CacheMetadataEntry> {
		const candidatesByHash = Map.groupBy(
			settled.candidates,
			(candidate) => candidate.storePathHash
		);

		for (const storePath of storePaths) {
			let entry: CacheMetadataEntry;

			try {
				const hash = StorePath.hash(storePath);
				const narInfo = this.renderSingleCandidate(logger, view, hash, {
					candidates: candidatesByHash.get(hash) ?? [],
					blobs: settled.blobs
				});
				entry = renderCacheMetadataEntry(storePath, narInfo);
			} catch (error) {
				if (
					error instanceof MetadataNarInfoTooLargeError ||
					error instanceof MetadataNarInfoInvalidError
				) {
					throw error;
				}

				throw new MetadataNarInfoInvalidError(storePath, error);
			}

			yield entry;
		}
	}

	// A shared-state fault must remain distinguishable from a missing path. The
	// latter can make Nix rebuild a path that the cache still has.
	private async sharedFacts<T>(
		logger: Logger,
		tenant: TenantId,
		step: SharedFactsStep,
		read: () => Promise<T>
	): Promise<T> {
		try {
			return await read();
		} catch (error) {
			throw sharedFactsRefusal(logger, tenant, step, error);
		}
	}

	/**
	Returns the view's access and the committed narinfo rows for
	`storePathHashes` in the live caches that `view` includes, ordered by path
	and cache identity. `canSupply` decides from the view's access whether the
	caller can use the view's rows at all. When it refuses, or when the tenant
	has no such view, this returns `undefined` without reading any narinfo row,
	so the view's rows do not count towards `budget`.

	This reads the same candidates as a lookup through the view, from the
	tenant object's SQLite alone: it does not check the committed edges in D1
	or the NAR objects in R2. SQLite finds the rows of each hash through an
	index that starts with the hash, so the rows read grow with the caches
	that contain a path, not with the caches that the view includes.

	Each row counts towards `budget`, the candidate budget of a metadata
	lookup, as SQLite reads it. At the first row that takes the request over
	the budget, this throws `MetadataCandidateBudgetExceededError` and reads
	no further rows.
	*/
	committedViewCandidates(
		view: ReuseViewName,
		storePathHashes: readonly StorePathHash[],
		canSupply: (access: CacheAccessMode) => boolean,
		budget: CandidateBudget
	): ViewCandidates | undefined {
		const viewRow = this.#context.db
			.select({ access: schema.reuseViews.access })
			.from(schema.reuseViews)
			.where(eq(schema.reuseViews.name, view))
			.get();

		if (viewRow === undefined || !canSupply(viewRow.access)) {
			return undefined;
		}

		const selectors = this.viewSelectors(view);
		const committed = notExists(
			inFlightUploadSelect(this.#context.db, schema.narInfos.cacheId)
		);
		const columns = schema.narInfos;
		const caches = schema.cacheIdentities;
		const reads: z.infer<typeof viewCandidateRowSchema>[][] = [];
		// Without `INDEXED BY`, SQLite can choose an index whose order does not
		// match the `ORDER BY`. It then sorts the rows and reads all of them
		// before the budget counts the first.
		const narInfoSource = sql`${schema.narInfos} INDEXED BY narinfo_store_path_hash_cache_idx`;

		for (const hashes of jsonValueLists(storePathHashes)) {
			const listed = inArray(columns.storePathHash, hashes);
			const filter = and(
				this.candidateFilter(selectors, viewRow.access, listed),
				committed
			);
			const read = this.#context.collectCandidateRows(
				sql`
				SELECT ${columns.storePathHash} AS storePathHash,
				       ${columns.cacheId} AS cacheId,
				       ${caches.kind} AS cacheKind,
				       ${caches.name} AS cacheName,
				       ${columns.storePath} AS storePath,
				       ${columns.narHash} AS narHash,
				       ${columns.narSize} AS narSize,
				       ${columns.referencesJson} AS referencesJson,
				       ${columns.deriver} AS deriver,
				       ${columns.ca} AS ca,
				       ${CandidateBudget.rowBytes} AS candidateBytes
				FROM ${narInfoSource}
				INNER JOIN ${schema.cacheIdentities} ON ${eq(caches.id, columns.cacheId)}
				WHERE ${filter}
				ORDER BY ${columns.storePathHash}, ${columns.cacheId}
			`,
				viewCandidateRowSchema,
				budget
			);
			reads.push(read);
		}

		return {
			access: viewRow.access,
			rows: reads
				.flat()
				.map(({ cacheKind, cacheName, candidateBytes: _, ...row }) => ({
					...row,
					cache: cacheScopeFromRow({ kind: cacheKind, name: cacheName })
				}))
		};
	}

	/**
	Builds the authority that decides which stored NARs a push into
	`destination` may reuse. The authority includes the membership of each
	reuse view that the grants cover for `view:content-read`.
	*/
	reuseAuthority(
		destination: CacheScope,
		grants: AuthorizationDetails
	): ReuseAuthority {
		// Only a view grant can make a view's membership matter. A wildcard grant
		// already covers every cache for `cache:content-read`.
		if (grants.every((grant) => grant.type !== 'cupboard_view')) {
			return new ReuseAuthority({ destination, grants, views: [] });
		}

		const views = this.#context.db
			.select({
				name: schema.reuseViews.name,
				access: schema.reuseViews.access
			})
			.from(schema.reuseViews)
			.all()
			.filter((view) =>
				isCoveredByToken(grants, 'view:content-read', { view: view.name })
			)
			.map((view) => this.membership(view.name, view.access));

		return new ReuseAuthority({ destination, grants, views });
	}

	/**
	Returns a virtual narinfo when every usable source agrees on the path.
	Unknown views, absent or conflicting candidates, a path with more
	distinct NARs than `reuseDistinctNarLimit`, and concurrent mutations
	return `undefined`. Shared-state failures throw a retryable error instead
	of appearing to be a missing path.
	*/
	async lookup(
		logger: Logger,
		view: ReuseViewName,
		access: CacheAccessMode,
		storePathHash: StorePathHash
	): Promise<NarInfo | undefined> {
		const snapshot = await this.#context.criticalSection(() =>
			Promise.resolve(this.snapshotCandidates(view, access, storePathHash))
		);

		if (snapshot === undefined || snapshot.candidates.length === 0) {
			return undefined;
		}

		const verified = await this.verifyOffGate(logger, view, snapshot);
		const settled = await this.#context.criticalSection(() =>
			Promise.resolve(this.revalidateSnapshot(snapshot, view, verified))
		);

		if (settled === undefined) {
			return undefined;
		}

		return this.renderSingleCandidate(logger, view, storePathHash, settled);
	}

	/**
	Renders complete narinfos from one verified view snapshot. A mutation
	invalidates the batch explicitly, so the caller can retry the request.
	Entries render as the caller consumes them to permit a bounded response.
	*/
	async metadata(
		logger: Logger,
		view: ReuseViewName,
		access: CacheAccessMode,
		storePaths: readonly StorePathString[]
	): Promise<ReuseViewMetadataBatch> {
		const uniqueHashes = [
			...new Set(storePaths.map((storePath) => StorePath.hash(storePath)))
		];
		const snapshot = await this.#context.criticalSection(() =>
			Promise.resolve(
				this.snapshotCandidateBatch(view, access, uniqueHashes, {
					metadata: true
				})
			)
		);

		if (snapshot === undefined) {
			return { kind: 'unavailable' };
		}

		const verified = await this.verifyCandidates(
			logger,
			view,
			snapshot.tenant,
			snapshot.access,
			snapshot.candidates,
			{ metadata: true, inputBytes: snapshot.inputBytes }
		);
		const settled = await this.#context.criticalSection(() =>
			Promise.resolve(this.revalidateCandidates(snapshot, view, verified))
		);

		if (settled === undefined) {
			return { kind: 'changed' };
		}

		return {
			kind: 'ready',
			revision: snapshot.revision,
			access: snapshot.access,
			entries: this.renderMetadataEntries(logger, view, storePaths, settled)
		};
	}

	/**
	Deduplicates the requested hashes and returns those without one verified,
	unambiguous candidate. A concurrent view mutation invalidates the complete
	batch rather than mixing revisions. The Worker sends one chunk of a page
	per request, sized so the batch's worst-case heads fit this invocation's
	subrequest slice (`chunked-availability.ts`).
	*/
	async missingStorePathHashes(
		logger: Logger,
		view: ReuseViewName,
		access: CacheAccessMode,
		storePathHashes: readonly StorePathHash[]
	): Promise<StorePathHash[]> {
		const uniqueHashes = [...new Set(storePathHashes)];
		const snapshot = await this.#context.criticalSection(() =>
			Promise.resolve(this.snapshotCandidateBatch(view, access, uniqueHashes))
		);

		if (snapshot === undefined || snapshot.candidates.length === 0) {
			return uniqueHashes;
		}

		const verified = await this.verifyCandidates(
			logger,
			view,
			snapshot.tenant,
			snapshot.access,
			snapshot.candidates
		);
		const settled = await this.#context.criticalSection(() =>
			Promise.resolve(this.revalidateCandidates(snapshot, view, verified))
		);

		if (settled === undefined) {
			return uniqueHashes;
		}

		const candidatesByHash = Map.groupBy(
			settled.candidates,
			(candidate) => candidate.storePathHash
		);

		return uniqueHashes.filter(
			(storePathHash) =>
				!this.hasSingleSemanticCandidate(
					logger,
					view,
					storePathHash,
					candidatesByHash.get(storePathHash) ?? []
				)
		);
	}
}
