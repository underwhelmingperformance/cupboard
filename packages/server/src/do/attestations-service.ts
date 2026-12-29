import { type Logger, rootLogger } from '@cupboard/logger';
import { NixSha256Hash } from '@cupboard/nix-store/hash';
import {
	type CacheScope,
	isSameCacheScope,
	type NarInfoGeneration,
	type NixSha256HashString,
	type PredicateType,
	predicateTypeSchema,
	type Sha256HexDigest,
	sha256HexDigestSchema,
	type StorePathHash,
	storePathHashSchema
} from '@cupboard/nix-store/scalars';
import { StorePath } from '@cupboard/nix-store/store-path';
import {
	attestationAttachOverheadSubrequests,
	type AttestationAttachPathsResponseInput,
	attestationAttachPathSubrequests,
	type AttestationAttachResponseInput,
	type AttestationBundleDecisionInput,
	type AttestationBundleNegotiateRequest,
	type AttestationBundleNegotiateResponseInput,
	type AttestationDecisionInput,
	type AttestationDescriptorInput,
	type AttestationListInput,
	type AttestationNegotiateRequest,
	type AttestationNegotiateResponseInput
} from '@cupboard/protocol/attestations';
import { type IsoTimestamp, isoTimestamp } from '@cupboard/protocol/scalars';
import { type UploadId, uploadIdSchema } from '@cupboard/protocol/upload';
import { mapWithConcurrency } from '@cupboard/shared/concurrency';
import {
	decodeDsseStatement,
	DsseDecodeError,
	inTotoStatementSchema
} from '@cupboard/shared/in-toto';
import {
	and,
	eq,
	exists,
	inArray,
	isNull,
	lte,
	or,
	type SQL,
	sql
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { StatusCodes } from 'http-status-codes';
import { z } from 'zod';

import { md5Hex } from '../crypto/crypto.ts';
import {
	type CacheId,
	cacheIdentityCondition,
	cacheScopeFromRow,
	type ResolvedCache
} from '../db/cache.ts';
import {
	authorisedByPathGeneration,
	currentCacheGenerationReference
} from '../db/cache-generation.ts';
import * as d1Schema from '../db/d1-schema.ts';
import * as schema from '../db/schema.ts';
import { sharedFactsRefusal } from '../db/transient.ts';
import {
	AttestationBundleInvalidError,
	AttestationBundleTooLargeError,
	AttestationDigestMismatchError,
	AttestationInheritanceSourceChangedError,
	AttestationPathNotFoundError,
	AttestationSubjectMismatchError,
	AttestationUploadCacheMismatchError,
	AttestationUploadExpiredError,
	AttestationUploadNotFoundError,
	CacheRemovedDuringPushError,
	InvalidPushIdError,
	ObjectIncarnationReservationContendedError,
	QuotaExceededError,
	SubrequestSliceExceededError,
	TenantUsageMissingError,
	TenantWritesStoppedError,
	UploadedObjectNotFoundError
} from '../errors.ts';
import {
	boundedBody,
	boundedBodyHeaders,
	keepAliveIn
} from '../http/bounded-body.ts';
import {
	attestationListObjectKey,
	attestationStagingObjectKey,
	casObjectKey,
	isNotModified,
	objectEtag,
	parseAttestationDigestName,
	type R2ObjectKey,
	uncachedNotFoundResponse,
	verifyClaimLeaseMs
} from '../http/http.ts';
import { parseRequestValue } from '../http/parse.ts';
import { remainingReadBudgetMs } from '../http/read-deadline.ts';
import {
	type EligibleRetryClock,
	type RetryExhaustion,
	RetryPolicy
} from '../policy/retry.ts';
import {
	isListOfCommittedGeneration,
	listGenerationMetadataKey,
	recordedListGeneration
} from '../read/attestation-generation.ts';
import { authorisedNarInfoVersions } from '../read/read.ts';

import { armAlarmNoLaterThan, type MaintenanceProgress } from './alarm.ts';
import {
	type AttestationCasService,
	type AttestationReference,
	type AttestationReferenceOutcome,
	type MeasuredAttestationBundle
} from './attestation-cas-service.ts';
import {
	batchNonEmpty,
	deleteObjects,
	maxOutgoingConnections
} from './bulk.ts';
import { type CacheRegistrationService } from './cache-registration-service.ts';
import { type ServerContext } from './context.ts';
import { jsonRowList, jsonValueLists } from './json-list.ts';
import { type NarInfoObjectsService } from './narinfo-objects-service.ts';
import {
	InheritanceCursor,
	ProtectedInheritanceService
} from './protected-inheritance-service.ts';
import { RetryClockService } from './retry-clock-service.ts';
import { isRowBudgetExhausted } from './row-budget.ts';
import {
	hasSubrequestsFor,
	requireSubrequestsFor
} from './subrequest-slice.ts';

export { listGenerationMetadataKey } from '../read/attestation-generation.ts';

interface AttestationBundle {
	readonly predicateType: PredicateType;
	readonly subjects: readonly {
		readonly name: string;
		readonly digest: Sha256HexDigest;
	}[];
}

interface ValidatedAttestationBundle {
	readonly predicateType: PredicateType;
	readonly size: number;
}
type PreparedAttestationBundle = {
	readonly cache: ResolvedCache;
	readonly validated: ValidatedAttestationBundle;
} & (
	| { readonly isPromoted: false }
	| { readonly isPromoted: true; readonly incarnation: number }
);

interface PendingAttestationUpload {
	readonly cache: ResolvedCache;
	readonly row: typeof schema.pendingAttestations.$inferSelect;
}

// One batch selects the reference generation, reads its bundles and reads the
// destination's references.
export const inheritanceLookupSubrequests = 1;

// Updating the destination's list reads its descriptors from D1. It can also
// head the stored list and put a new one in R2.
export const inheritanceListSubrequests = 3;

// A bundle costs one CAS head, one batch that revalidates the source and reads
// the reservation's inputs, and one reservation batch.
export const inheritedBundleSubrequests = 3;

// The most bundles that one attempt tries to reference. An attempt that reaches
// this limit returns its path to the queue, so the other due paths get a turn.
export const maxInheritedBundlesPerPass = 64;

// How many source pages an attempt reads between saves of its cursor. If the
// runtime stops the object during an attempt, the next attempt reads at most
// this many pages again.
const pagesPerCursorSave = 16;

// The most queued paths that one maintenance pass reads.
export const inheritanceDrainPageSize = 100;

const inheritanceDiagnosticTtlMs = 7 * 24 * 60 * 60_000;
const inheritanceContinuationDelayMs = 1;

/**
How an inheritance attempt ended. `budget-exhausted` means that the pass has
no subrequests or rows left and the path has more work. `bundle-limit-reached`
means that the path has more work after `maxInheritedBundlesPerPass` bundles.
`lease-contended` means that the CAS object of a source bundle has a pending
incarnation, and the attempt waits for its writer. `superseded` means the path
no longer has the queued generation.
*/
type InheritanceResult =
	| 'complete'
	| 'over-quota'
	| 'lease-contended'
	| 'budget-exhausted'
	| 'bundle-limit-reached'
	| 'superseded';

function shouldKeepQueued(result: InheritanceResult): boolean {
	return (
		result === 'budget-exhausted' ||
		result === 'bundle-limit-reached' ||
		result === 'lease-contended'
	);
}

/**
Records the source cursor that an inheritance attempt reads. The drain keeps
this object so it can read the cursor after the attempt returns or throws.
*/
class InheritanceAttempt {
	#cursor: InheritanceCursor | undefined;

	track(cursor: InheritanceCursor): void {
		this.#cursor = cursor;
	}

	/**
	Returns the deferral count that the next write of `row` builds on. A pause
	writes this value, and a deferral writes it plus one. The value is 0 once
	the attempt has saved a position that differs from the read position,
	because that save resets the stored count.
	*/
	deferralsBefore(row: { readonly deferrals: number }): number {
		return this.#cursor?.hasSavedDifferentPosition === true ? 0 : row.deferrals;
	}
}

/**
A queued path that the drain removed from the queue.
*/
export interface DequeuedInheritance {
	readonly cacheId: CacheId;
	readonly storePathHash: StorePathHash;
	readonly generation: NarInfoGeneration;
	readonly narHash: NixSha256HashString;
}

/**
The result of one drain pass, and the paths that it removed from the queue.
*/
export interface InheritanceDrainOutcome {
	readonly progress: MaintenanceProgress;
	readonly dequeued: readonly DequeuedInheritance[];
}

export interface InheritanceSourceRow {
	readonly storePathHash: StorePathHash;
	readonly narHash: NixSha256HashString;
	readonly predicateType: PredicateType;
	readonly digest: Sha256HexDigest;
	readonly size: number | null;
	readonly incarnation: number | null;
	readonly alreadyInherited: boolean;
	readonly available: boolean;
}

// A protected source remains available to the destination after its own
// reads are revoked.
function isSourceAvailable(
	source: { readonly servable: boolean; readonly readable: boolean },
	isProtected: boolean
): boolean {
	return source.servable && (isProtected || source.readable);
}

/**
One committed path that inherits attestations. The path and NAR hash come
from the committed narinfo row.
*/
export interface InheritanceRequest {
	readonly cache: ResolvedCache;
	readonly storePathHash: StorePathHash;
	readonly generation: NarInfoGeneration;
	readonly narHash: NixSha256HashString;
	readonly claimOwner?: string;
}

type InheritanceSource = Extract<
	NonNullable<ReturnType<ProtectedInheritanceService['nextSource']>>,
	{ readonly scope: CacheScope }
>;

interface InheritanceSourcePage {
	readonly source: InheritanceSource;
	readonly referenceGeneration: NarInfoGeneration;
	readonly rows: readonly InheritanceSourceRow[];
}

/**
What an attempt knows about the destination's list object:

- `unknown`: the attempt has not looked for destination references.
- `unneeded`: the destination has no references for this generation.
- `unverified`: the destination has references that this attempt did not
  create. The attempt that created them can have stopped before it wrote the
  list.
- `stale`: this attempt created a reference, which the list does not include.
*/
type InheritedListState = 'unknown' | 'unneeded' | 'unverified' | 'stale';

/**
The state of one attempt while it walks the sources of a path.
*/
class InheritanceWalk {
	#listState: InheritedListState = 'unknown';
	readonly request: InheritanceRequest;
	readonly cursor: InheritanceCursor;
	bundleAttempts = 0;

	constructor(request: InheritanceRequest, cursor: InheritanceCursor) {
		this.request = request;
		this.cursor = cursor;
	}

	get listState(): InheritedListState {
		return this.#listState;
	}

	recordLookup(hasReferences: boolean): void {
		if (this.#listState === 'stale') {
			return;
		}

		this.#listState = hasReferences ? 'unverified' : 'unneeded';
	}

	recordReference(): void {
		this.#listState = 'stale';
	}
}

import { CacheClosureService } from './cache-closure-service.ts';

/**
How an attestation list or bundle is served: its media type, its cache
policy, and the operation in the record of a truncated body.
*/
interface ServedTenantObject {
	readonly contentType: string;
	readonly cacheControl: string;
	readonly operation: string;
}

export class AttestationsService {
	readonly #context: ServerContext;
	readonly #registration: CacheRegistrationService;
	readonly #attestationCas: AttestationCasService;
	readonly #narInfoObjects: NarInfoObjectsService;
	readonly #now: () => number;
	constructor(
		context: ServerContext,
		registration: CacheRegistrationService,
		attestationCas: AttestationCasService,
		narInfoObjects: NarInfoObjectsService,
		// Fake timers replace the global `Date`. A `Date.now` reference taken
		// here keeps the clock that was in place when the object was built.
		now: () => number = () => Date.now()
	) {
		this.#context = context;
		this.#registration = registration;
		this.#attestationCas = attestationCas;
		this.#narInfoObjects = narInfoObjects;
		this.#now = now;
	}

	private async finaliseAttach(
		cache: ResolvedCache,
		pending: typeof schema.pendingAttestations.$inferSelect & {
			readonly storePathHash: StorePathHash;
		},
		measured: MeasuredAttestationBundle,
		parsed: AttestationBundle
	): Promise<AttestationAttachResponseInput> {
		const tenant = this.#context.requireTenant();
		const narInfoFilter = and(
			eq(schema.narInfos.cacheId, cache.id),
			eq(schema.narInfos.storePathHash, pending.storePathHash)
		);
		const narInfoRow = this.#context.db
			.select()
			.from(schema.narInfos)
			.where(narInfoFilter)
			.get();

		if (narInfoRow === undefined) {
			await this.clearPendingUploadAndStaging(pending);
			throw new AttestationPathNotFoundError(pending.storePathHash);
		}

		// One round-trip covers every independent in-gate read the decision needs:
		// the committed-reference edge that fixes the captured generation, the
		// tenant's status, and the usage and presence counters the quota check
		// consults before a CAS object is promoted.
		const committedReferenceFilter = and(
			eq(d1Schema.blobReference.tenant, tenant),
			cacheIdentityCondition(
				d1Schema.blobReference.cacheKind,
				d1Schema.blobReference.cacheName,
				cache.scope
			),
			eq(d1Schema.blobReference.storePathHash, narInfoRow.storePathHash),
			eq(d1Schema.blobReference.generation, narInfoRow.generation),
			eq(d1Schema.blobReference.narHash, narInfoRow.narHash)
		);
		const tenantStatusFilter = eq(d1Schema.tenant.id, tenant);
		const usageFilter = eq(d1Schema.tenantUsage.tenant, tenant);
		const presenceFilter = and(
			eq(d1Schema.tenantCasBlob.tenant, tenant),
			eq(d1Schema.tenantCasBlob.digest, measured.digest)
		);
		const [committedRows, statusRows, usageRows, ownedRows] =
			await this.#context.d1.batch([
				this.#context.d1
					.select({ narHash: d1Schema.blobReference.narHash })
					.from(d1Schema.blobReference)
					.where(committedReferenceFilter),
				this.#context.d1
					.select({ status: d1Schema.tenant.status })
					.from(d1Schema.tenant)
					.where(tenantStatusFilter),
				this.#context.d1
					.select({
						bytes: d1Schema.tenantUsage.bytes,
						casBytes: d1Schema.tenantUsage.casBytes,
						quotaBytes: d1Schema.tenantUsage.quotaBytes
					})
					.from(d1Schema.tenantUsage)
					.where(usageFilter),
				this.#context.d1
					.select({ digest: d1Schema.tenantCasBlob.digest })
					.from(d1Schema.tenantCasBlob)
					.where(presenceFilter)
			]);

		if (committedRows.length === 0) {
			await this.clearPendingUploadAndStaging(pending);
			throw new AttestationPathNotFoundError(pending.storePathHash);
		}

		const expectedSubject = narHashDigestHex(narInfoRow.narHash);
		const matchingSubject = parsed.subjects.find(
			(subject) => subject.digest === expectedSubject
		);

		if (matchingSubject === undefined) {
			await this.clearPendingUploadAndStaging(pending);
			throw new AttestationSubjectMismatchError(
				narInfoRow.narHash,
				parsed.subjects[0]?.digest ?? ''
			);
		}

		if (statusRows[0]?.status !== 'active') {
			await this.clearPendingUploadAndStaging(pending);
			throw new TenantWritesStoppedError(tenant, statusRows[0]?.status);
		}

		const usage = usageRows[0];

		// Refuse before `promoteMeasuredBundle` writes the CAS object.
		if (usage === undefined) {
			await this.clearPendingUploadAndStaging(pending);
			throw new TenantUsageMissingError(tenant);
		}

		if (
			this.#attestationCas.overQuotaForCharge(
				usage,
				ownedRows.length > 0,
				measured.size
			)
		) {
			await this.clearPendingUploadAndStaging(pending);
			throw new QuotaExceededError(tenant);
		}

		const incarnation = await this.#attestationCas.promoteMeasuredBundle(
			pending.r2Key,
			measured
		);

		const reference: AttestationReference = {
			cache: cache.scope,
			storePathHash: narInfoRow.storePathHash,
			generation: narInfoRow.generation,
			predicateType: parsed.predicateType,
			digest: measured.digest
		};
		const outcome = await this.#attestationCas.reserveReferenceAndCharge(
			reference,
			measured.size,
			incarnation
		);

		if (outcome === 'over-quota') {
			await this.clearPendingUploadAndStaging(pending);
			throw new QuotaExceededError(tenant);
		}

		// The staged bundle remains, so a retry promotes it again.
		if (outcome === 'object-changed') {
			throw new ObjectIncarnationReservationContendedError();
		}

		await this.materialiseList(
			cache,
			pending.storePathHash,
			narInfoRow.generation
		);
		this.#context.db
			.update(schema.pendingAttestations)
			.set({ predicateType: parsed.predicateType })
			.where(eq(schema.pendingAttestations.id, pending.id))
			.run();

		return {
			storePathHash: pending.storePathHash,
			digest: measured.digest,
			predicateType: parsed.predicateType,
			status: outcome === 'already-present' ? 'already-present' : 'attached'
		};
	}

	private async pendingUpload(
		cacheScope: CacheScope,
		uploadId: UploadId
	): Promise<PendingAttestationUpload> {
		const pending = this.#context.db
			.select()
			.from(schema.pendingAttestations)
			.where(eq(schema.pendingAttestations.id, uploadId))
			.get();

		if (pending === undefined) {
			throw new AttestationUploadNotFoundError(uploadId);
		}

		const cache = this.#context.cacheRepository.resolvedForId(pending.cacheId);

		if (!isSameCacheScope(cache.scope, cacheScope)) {
			throw new AttestationUploadCacheMismatchError(
				uploadId,
				cache.scope,
				cacheScope
			);
		}

		// A cache registered again after a removal has the removed cache's scope,
		// so the scope comparison cannot tell the two apart. A request through
		// another cache's scope is refused above, as for a live upload. The
		// upload was negotiated before the removal, so its push started before
		// the removal.
		if (this.#context.cacheRepository.isRemoved(pending.cacheId)) {
			throw new CacheRemovedDuringPushError(cache.scope);
		}

		const now = isoTimestamp(new Date());

		if (pending.expiresAt < now) {
			await this.clearPendingUploadAndStaging(pending);
			throw new AttestationUploadExpiredError(uploadId);
		}

		return { cache, row: pending };
	}

	private async clearPendingUploadAndStaging(
		pending: typeof schema.pendingAttestations.$inferSelect
	): Promise<void> {
		await this.#context.env.BLOBS.delete(pending.r2Key);
		this.#context.db
			.delete(schema.pendingAttestations)
			.where(eq(schema.pendingAttestations.id, pending.id))
			.run();
	}

	/**
	Whether the cache holds a live attestation reference to the bundle.

	An `attestation_ref` row records the narinfo generation but not the cache
	generation. Join it to `blob_ref` on the tenant, cache identity, path and
	narinfo generation, then apply the lifecycle-generation predicate. This
	excludes references from an earlier cache incarnation after the cache name
	is reused.

	The inner join also excludes a reference after path retirement has removed
	its reference edge, even if attestation cleanup has not yet removed the
	reference.
	*/
	private async hasOwnBundleReferenceInCache(
		cache: ResolvedCache,
		digest: Sha256HexDigest
	): Promise<boolean> {
		const tenant = this.#context.requireTenant();

		const reference = d1Schema.attestationReference;
		const blob = d1Schema.blobReference;
		const lifecycle = d1Schema.cacheLifecycle;
		const referenceIdentity = and(
			eq(reference.tenant, tenant),
			cacheIdentityCondition(
				reference.cacheKind,
				reference.cacheName,
				cache.scope
			),
			eq(reference.digest, digest),
			eq(reference.readable, true)
		);
		const blobIdentity = and(
			eq(blob.tenant, reference.tenant),
			cacheIdentityCondition(blob.cacheKind, blob.cacheName, cache.scope),
			eq(blob.storePathHash, reference.storePathHash),
			eq(blob.generation, reference.generation)
		);
		const lifecycleIdentity = and(
			eq(lifecycle.tenant, tenant),
			cacheIdentityCondition(
				lifecycle.cacheKind,
				lifecycle.cacheName,
				cache.scope
			),
			eq(blob.cacheGeneration, lifecycle.generation)
		);
		const references = await this.#context.d1
			.select({
				digest: sql<Sha256HexDigest>`attestation_ref_storage.digest`.as(
					'digest'
				),
				available: authorisedByPathGeneration().mapWith(Boolean).as('available')
			})
			.from(sql`${reference} cross join ${blob} cross join ${lifecycle}`)
			.where(and(referenceIdentity, blobIdentity, lifecycleIdentity))
			.limit(65)
			.all();

		if (references.some((candidate) => candidate.available)) {
			return true;
		}
		if (references.length > 64) {
			throw sharedFactsRefusal(
				rootLogger(),
				tenant,
				'bundle-reference-read',
				new Error('Path read authority demotion is pending. Retry the read.')
			);
		}
		return false;
	}

	/**
	Returns the greatest narinfo generation among the reference edges for this
	tenant, cache identity and path that the current cache generation authorises,
	or `undefined` when it authorises none.

	A recommit can leave an earlier edge behind until the drain retires it.
	Narinfo generations increase and never repeat for a stored name and path,
	so the greatest authorised generation identifies the current commit.
	Advancing the cache generation excludes every edge from the previous cache
	incarnation.
	*/
	private async authorisedNarInfoGeneration(
		cache: ResolvedCache,
		storePathHash: StorePathHash
	): Promise<NarInfoGeneration | undefined> {
		const versions = await authorisedNarInfoVersions(
			this.#context.d1,
			this.#context.requireTenant(),
			cache.scope,
			[storePathHash]
		);
		return versions.get(storePathHash)?.generation;
	}

	private async availableBundleIncarnation(
		digest: Sha256HexDigest
	): Promise<number | undefined> {
		const row = await this.#context.d1
			.select({ incarnation: d1Schema.casObject.incarnation })
			.from(d1Schema.casObject)
			.where(eq(d1Schema.casObject.digest, digest))
			.get();

		if (row === undefined) {
			return undefined;
		}

		return (await this.#context.env.BLOBS.head(
			casObjectKey(digest, row.incarnation)
		)) === null
			? undefined
			: row.incarnation;
	}

	private async descriptorsFor(
		cache: ResolvedCache,
		storePathHash: StorePathHash,
		generation: NarInfoGeneration
	): Promise<AttestationDescriptorInput[]> {
		const tenant = this.#context.requireTenant();
		const rows = await this.#context.d1
			.select({
				digest: d1Schema.attestationReference.digest,
				predicateType: d1Schema.attestationReference.predicateType,
				size: d1Schema.casObject.size
			})
			.from(d1Schema.attestationReference)
			.innerJoin(
				d1Schema.casObject,
				eq(d1Schema.attestationReference.digest, d1Schema.casObject.digest)
			)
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
			.all();

		return rows
			.map((row) => ({
				digest: row.digest,
				predicateType: row.predicateType,
				size: row.size
			}))
			.toSorted((left, right) =>
				`${left.predicateType}:${left.digest}` >
				`${right.predicateType}:${right.digest}`
					? 1
					: -1
			);
	}

	// This method serves attestation lists and bundles. Every tenant that
	// attaches the same bundle shares one CAS object, so the response has no
	// `Last-Modified`.
	private async serveTenantObject(
		request: Request,
		key: string,
		served: ServedTenantObject,
		isServable?: (object: R2Object) => boolean
	): Promise<Response> {
		const object = await this.#context.env.BLOBS.get(key);

		if (object === null) {
			return uncachedNotFoundResponse();
		}

		if (isServable !== undefined && !isServable(object)) {
			return uncachedNotFoundResponse();
		}

		const headers = boundedBodyHeaders(
			new Headers({
				'cache-control': served.cacheControl,
				'content-type': served.contentType,
				etag: objectEtag(object)
			}),
			object.size
		);

		if (isNotModified(request, headers)) {
			return new Response(undefined, {
				status: StatusCodes.NOT_MODIFIED,
				headers
			});
		}

		if (request.method === 'HEAD') {
			return new Response(undefined, { headers });
		}

		return new Response(
			boundedBody(
				object.body,
				object.size,
				remainingReadBudgetMs(),
				{
					operation: served.operation,
					objectKey: key,
					reader: { kind: 'client', status: StatusCodes.OK }
				},
				keepAliveIn(this.#context.ctx)
			),
			{ headers }
		);
	}

	private async filedReferenceKeys(
		cache: ResolvedCache,
		digests: readonly Sha256HexDigest[]
	): Promise<Set<string>> {
		if (digests.length === 0) {
			return new Set();
		}

		const tenant = this.#context.requireTenant();
		const queries = jsonValueLists([...new Set(digests)]).map((list) => {
			const filter = and(
				eq(d1Schema.attestationReference.tenant, tenant),
				cacheIdentityCondition(
					d1Schema.attestationReference.cacheKind,
					d1Schema.attestationReference.cacheName,
					cache.scope
				),
				inArray(d1Schema.attestationReference.digest, list)
			);

			return this.#context.d1
				.select({
					storePathHash: d1Schema.attestationReference.storePathHash,
					generation: d1Schema.attestationReference.generation,
					digest: d1Schema.attestationReference.digest
				})
				.from(d1Schema.attestationReference)
				.where(filter);
		});

		const pages = await batchNonEmpty(this.#context.d1, queries);

		return new Set(
			pages
				.flat()
				.map((edge) =>
					attestationReferenceKey(
						edge.storePathHash,
						edge.generation,
						edge.digest
					)
				)
		);
	}

	private async availableDigests(
		digests: readonly Sha256HexDigest[]
	): Promise<Set<Sha256HexDigest>> {
		if (digests.length === 0) {
			return new Set();
		}

		const queries = jsonValueLists([...new Set(digests)]).map((list) =>
			this.#context.d1
				.select({
					digest: d1Schema.casObject.digest,
					incarnation: d1Schema.casObject.incarnation
				})
				.from(d1Schema.casObject)
				.where(inArray(d1Schema.casObject.digest, list))
		);

		const recordedPages = await batchNonEmpty(this.#context.d1, queries);
		const recorded = recordedPages.flat();
		const present = await mapWithConcurrency(
			recorded,
			maxOutgoingConnections,
			async (object) =>
				(await this.#context.env.BLOBS.head(
					casObjectKey(object.digest, object.incarnation)
				)) === null
					? undefined
					: object.digest
		);

		return new Set(
			present.filter(
				(digest): digest is Sha256HexDigest => digest !== undefined
			)
		);
	}

	private inheritanceSourceQuery(request: {
		readonly cache: ResolvedCache;
		readonly source: CacheScope;
		readonly referenceGeneration: NarInfoGeneration | SQL;
		readonly narHash: NixSha256HashString;
		readonly destinationGeneration?: NarInfoGeneration;
		readonly candidates: SQL;
		readonly limit: number;
	}) {
		const rawReference = d1Schema.attestationReference;
		const rawIdentity = cacheIdentityCondition(
			rawReference.cacheKind,
			rawReference.cacheName,
			request.source
		);
		const rawFilter = and(
			eq(rawReference.tenant, this.#context.requireTenant()),
			rawIdentity,
			eq(rawReference.generation, request.referenceGeneration),
			request.candidates
		);
		const rawPage = this.#context.d1
			.select()
			.from(rawReference)
			.where(rawFilter)
			.orderBy(rawReference.predicateType, rawReference.digest)
			.limit(request.limit)
			.as('inheritance_source_reference');
		const reference = rawPage;
		const blob = d1Schema.blobReference;
		const destination = alias(
			rawReference,
			'destination_inheritance_reference'
		);
		const destinationFilter = and(
			eq(destination.tenant, this.#context.requireTenant()),
			cacheIdentityCondition(
				destination.cacheKind,
				destination.cacheName,
				request.cache.scope
			),
			eq(destination.storePathHash, reference.storePathHash),
			request.destinationGeneration === undefined
				? undefined
				: eq(destination.generation, request.destinationGeneration),
			eq(destination.predicateType, reference.predicateType),
			eq(destination.digest, reference.digest)
		);
		const destinationQuery = this.#context.d1
			.select({ digest: destination.digest })
			.from(destination)
			.where(destinationFilter)
			.limit(1);
		const alreadyInherited =
			request.destinationGeneration === undefined
				? sql<boolean>`false`
				: exists(destinationQuery).mapWith(Boolean);

		const sameSourceReference = and(
			eq(blob.tenant, this.#context.requireTenant()),
			cacheIdentityCondition(blob.cacheKind, blob.cacheName, request.source),
			eq(blob.storePathHash, reference.storePathHash),
			eq(blob.generation, reference.generation)
		);
		const destinationIdentity = cacheIdentityCondition(
			reference.cacheKind,
			reference.cacheName,
			request.cache.scope
		);
		const allowedSource = or(
			eq(d1Schema.cacheLifecycle.access, 'public'),
			destinationIdentity
		);
		const servable = sql<boolean>`coalesce(${and(
			currentCacheGenerationReference(),
			eq(blob.narHash, request.narHash),
			allowedSource
		)}, false)`
			.mapWith(Boolean)
			.as('servable');
		const readable = sql<boolean>`coalesce(${and(
			eq(reference.readable, true),
			authorisedByPathGeneration()
		)}, false)`
			.mapWith(Boolean)
			.as('readable');
		const lifecycle = and(
			eq(d1Schema.cacheLifecycle.tenant, this.#context.requireTenant()),
			cacheIdentityCondition(
				d1Schema.cacheLifecycle.cacheKind,
				d1Schema.cacheLifecycle.cacheName,
				request.source
			)
		);

		return this.#context.d1
			.select({
				storePathHash: reference.storePathHash,
				narHash: sql<NixSha256HashString>`${request.narHash}`,
				predicateType: reference.predicateType,
				digest: reference.digest,
				size: d1Schema.casObject.size,
				incarnation: d1Schema.casObject.incarnation,
				alreadyInherited,
				servable,
				readable
			})
			.from(reference)
			.leftJoin(blob, sameSourceReference)
			.leftJoin(
				d1Schema.casObject,
				eq(d1Schema.casObject.digest, reference.digest)
			)
			.leftJoin(d1Schema.cacheLifecycle, lifecycle)
			.orderBy(reference.predicateType, reference.digest);
	}

	private sourceReferenceQuery(
		source: CacheScope,
		storePathHash: StorePathHash,
		upper: number,
		cursor: number,
		isReferenceComplete: boolean
	) {
		const blob = d1Schema.blobReference;
		const sourceIdentity = cacheIdentityCondition(
			blob.cacheKind,
			blob.cacheName,
			source
		);
		const after = isReferenceComplete
			? sql`${blob.generation} > ${cursor}`
			: sql`${blob.generation} >= ${cursor}`;
		const filter = and(
			eq(blob.tenant, this.#context.requireTenant()),
			sourceIdentity,
			eq(blob.storePathHash, storePathHash),
			sql`${blob.generation} <= ${upper}`,
			after
		);

		return this.#context.d1
			.select({ generation: blob.generation })
			.from(blob)
			.where(filter)
			.orderBy(blob.generation)
			.limit(1);
	}

	private async drainCacheInheritances(
		logger: Logger,
		cache: ResolvedCache,
		rows: readonly (typeof schema.attestationInheritances.$inferSelect)[],
		state: {
			readonly clock: EligibleRetryClock;
			readonly dequeued: DequeuedInheritance[];
		}
	): Promise<{
		readonly hasProgressed: boolean;
		readonly isBudgetExhausted: boolean;
	}> {
		const { clock, dequeued } = state;
		const policy = new RetryPolicy('inheritance');
		const stale = rows.filter(
			(row) => !this.isQueuedGenerationCurrent(cache, row)
		);
		const current = rows.filter((row) =>
			this.isQueuedGenerationCurrent(cache, row)
		);

		for (const row of stale) {
			this.dequeueInheritance(row, dequeued);
		}

		const live = current.map((row) => ({
			...row,
			retryStartedActiveMs:
				row.retryStartedActiveMs ?? clock.elapsedAt(this.#now())
		}));

		let hasProgressed = stale.length > 0;

		for (const [index, candidate] of live.entries()) {
			if (index > 0 && isRowBudgetExhausted()) {
				return { hasProgressed, isBudgetExhausted: true };
			}

			const row = this.startInheritanceAttempt(candidate);
			if (row === undefined) {
				continue;
			}
			const eligibleAgeMs = clock.ageAt(
				row.retryStartedActiveMs ?? 0,
				this.#now()
			);
			const reason = policy.exhaustion({
				failures: row.attempts,
				eligibleAgeMs
			});
			if (reason !== undefined) {
				this.exhaustInheritance(
					logger,
					row,
					{ reason, failures: row.attempts },
					dequeued
				);
				hasProgressed = true;
				continue;
			}

			const attempt = new InheritanceAttempt();

			try {
				const result = await this.inheritFromTenant(
					logger,
					{
						cache,
						storePathHash: row.storePathHash,
						generation: row.generation,
						narHash: row.narHash,
						claimOwner: row.claimOwner ?? undefined
					},
					attempt
				);

				if (
					result === 'budget-exhausted' ||
					result === 'bundle-limit-reached'
				) {
					// Reaching a limit is not a failed attempt.
					this.restoreInheritanceRow(row, attempt.deferralsBefore(row));
					hasProgressed = true;

					if (result === 'budget-exhausted') {
						return { hasProgressed, isBudgetExhausted: true };
					}

					continue;
				}

				if (result === 'lease-contended') {
					const deferrals = attempt.deferralsBefore(row) + 1;
					const deferredAt = this.#now();
					const delayMs = policy.delayAfterDeferrals(
						deferrals,
						clock.ageAt(row.retryStartedActiveMs ?? 0, deferredAt)
					);
					const retryAt = isoTimestamp(new Date(deferredAt + delayMs));
					this.updateInheritanceRow(row, {
						attempts: row.attempts,
						deferrals,
						notBefore: retryAt
					});
					hasProgressed = true;
					continue;
				}

				if (result !== 'complete') {
					logger.warn('attestation inheritance incomplete', {
						cache: cache.scope,
						storePathHash: row.storePathHash,
						reason: result
					});
				}

				this.dequeueInheritance(row, dequeued);
			} catch (error) {
				if (
					error instanceof SubrequestSliceExceededError ||
					error instanceof TenantWritesStoppedError
				) {
					this.restoreInheritanceRow(row, attempt.deferralsBefore(row));
					if (error instanceof TenantWritesStoppedError) {
						await new RetryClockService(this.#context).read();
					}
					return { hasProgressed, isBudgetExhausted: true };
				}
				await this.recordInheritanceFailure(logger, row, clock, dequeued);
			}

			hasProgressed = true;
		}

		return { hasProgressed, isBudgetExhausted: false };
	}

	// A newer generation of the path owns the list once it commits.
	private async updateInheritedList(walk: InheritanceWalk): Promise<void> {
		const { listState, request } = walk;
		const { cache, storePathHash, generation } = request;

		if (listState === 'unknown' || listState === 'unneeded') {
			return;
		}

		await this.#context.criticalSection(async () => {
			if (!this.isQueuedGenerationCurrent(cache, request)) {
				return;
			}

			if (listState === 'stale') {
				await this.materialiseList(cache, storePathHash, generation);
				return;
			}

			await this.repairList(cache, storePathHash, generation);
		});
	}

	private isQueuedGenerationCurrent(
		cache: ResolvedCache,
		queued: {
			readonly storePathHash: StorePathHash;
			readonly generation: NarInfoGeneration;
			readonly narHash: NixSha256HashString;
			readonly claimOwner?: string | null;
		}
	): boolean {
		const [narInfo] = this.#narInfoObjects.narInfoRowsFor(cache, [
			queued.storePathHash
		]);

		if (typeof queued.claimOwner === 'string') {
			const queue = schema.attestationInheritances;
			const owned = and(
				eq(queue.cacheId, cache.id),
				eq(queue.storePathHash, queued.storePathHash),
				eq(queue.generation, queued.generation),
				eq(queue.claimOwner, queued.claimOwner)
			);
			if (
				this.#context.db.select().from(queue).where(owned).get() === undefined
			) {
				return false;
			}
		}
		return (
			narInfo?.generation === queued.generation &&
			narInfo.narHash === queued.narHash
		);
	}

	private inheritanceClaimFilter(
		row: typeof schema.attestationInheritances.$inferSelect
	): SQL | undefined {
		const table = schema.attestationInheritances;
		const owner =
			row.claimOwner === null
				? and(isNull(table.claimOwner), eq(table.notBefore, row.notBefore))
				: eq(table.claimOwner, row.claimOwner);
		return and(
			eq(table.cacheId, row.cacheId),
			eq(table.storePathHash, row.storePathHash),
			eq(table.generation, row.generation),
			owner
		);
	}

	private startInheritanceAttempt(
		row: typeof schema.attestationInheritances.$inferSelect
	): typeof schema.attestationInheritances.$inferSelect | undefined {
		const table = schema.attestationInheritances;
		const now = isoTimestamp(new Date(this.#now()));
		const notBefore = isoTimestamp(new Date(this.#now() + verifyClaimLeaseMs));
		const due = and(
			this.inheritanceClaimFilter(row),
			lte(table.notBefore, now)
		);
		return this.#context.db
			.update(table)
			.set({
				claimOwner: crypto.randomUUID(),
				retryStartedActiveMs: row.retryStartedActiveMs,
				notBefore
			})
			.where(due)
			.returning()
			.all()
			.at(0);
	}

	private restoreInheritanceRow(
		row: typeof schema.attestationInheritances.$inferSelect,
		deferrals: number
	): void {
		const retryAt = new Date(this.#now() + inheritanceContinuationDelayMs);
		this.updateInheritanceRow(row, {
			attempts: row.attempts,
			deferrals,
			notBefore: isoTimestamp(retryAt)
		});
	}

	private updateInheritanceRow(
		row: typeof schema.attestationInheritances.$inferSelect,
		values: {
			readonly attempts: number;
			readonly deferrals?: number;
			readonly notBefore: IsoTimestamp;
			readonly retryStartedActiveMs?: number | null;
		}
	): void {
		const table = schema.attestationInheritances;

		this.#context.db
			.update(table)
			.set({ ...values, claimOwner: sql`null` })
			.where(this.inheritanceClaimFilter(row))
			.run();
	}

	private dequeueInheritance(
		row: typeof schema.attestationInheritances.$inferSelect,
		dequeued: DequeuedInheritance[]
	): void {
		const table = schema.attestationInheritances;

		this.#context.db
			.delete(table)
			.where(this.inheritanceClaimFilter(row))
			.run();
		dequeued.push({
			cacheId: row.cacheId,
			storePathHash: row.storePathHash,
			generation: row.generation,
			narHash: row.narHash
		});
	}

	private exhaustInheritance(
		logger: Logger,
		row: typeof schema.attestationInheritances.$inferSelect,
		outcome: { readonly reason: RetryExhaustion; readonly failures: number },
		dequeued: DequeuedInheritance[]
	): void {
		const exhaustedAt = isoTimestamp(new Date(this.#now()));
		const expiresAt = isoTimestamp(
			new Date(this.#now() + inheritanceDiagnosticTtlMs)
		);
		const current = and(
			eq(schema.narInfos.cacheId, row.cacheId),
			eq(schema.narInfos.storePathHash, row.storePathHash),
			eq(schema.narInfos.generation, row.generation),
			eq(schema.narInfos.narHash, row.narHash)
		);
		const ownsClaim = this.#context.db
			.select()
			.from(schema.attestationInheritances)
			.where(this.inheritanceClaimFilter(row))
			.get();
		if (ownsClaim === undefined) {
			return;
		}
		this.#context.db.transaction(() => {
			this.#context.db
				.update(schema.narInfos)
				.set({ inheritanceExhausted: true })
				.where(current)
				.run();

			this.#context.db
				.insert(schema.attestationInheritanceFailures)
				.values({
					cacheId: row.cacheId,
					storePathHash: row.storePathHash,
					generation: row.generation,
					category: 'inheritance-failed',
					exhaustion: outcome.reason,
					failures: outcome.failures,
					exhaustedAt,
					expiresAt
				})
				.onConflictDoNothing()
				.run();
			this.dequeueInheritance(row, dequeued);
		});
		logger.warn('attestation inheritance exhausted', {
			cacheId: row.cacheId,
			storePathHash: row.storePathHash,
			generation: row.generation,
			category: 'inheritance-failed',
			exhaustion: outcome.reason,
			failures: outcome.failures
		});
	}

	private async recordInheritanceFailure(
		logger: Logger,
		row: typeof schema.attestationInheritances.$inferSelect,
		clock: EligibleRetryClock,
		dequeued: DequeuedInheritance[]
	): Promise<void> {
		const now = this.#now();
		const startedAt = row.retryStartedActiveMs ?? clock.elapsedAt(now);
		const decision = new RetryPolicy('inheritance').afterFailure({
			failures: row.attempts,
			eligibleAgeMs: clock.ageAt(startedAt, now)
		});
		if (decision.kind === 'exhausted') {
			this.exhaustInheritance(
				logger,
				row,
				{ reason: decision.reason, failures: decision.failures },
				dequeued
			);
			return;
		}
		const notBefore = isoTimestamp(new Date(now + decision.delayMs));
		this.updateInheritanceRow(row, {
			attempts: decision.failures,
			deferrals: 0,
			retryStartedActiveMs: row.retryStartedActiveMs,
			notBefore
		});
		logger.warn('attestation inheritance failed', {
			cacheId: row.cacheId,
			storePathHash: row.storePathHash,
			generation: row.generation,
			failures: decision.failures,
			category: 'inheritance-failed'
		});
		await armAlarmNoLaterThan(
			this.#context.ctx.storage,
			now + decision.delayMs
		);
	}

	private async checkBundleCharge(
		digest: Sha256HexDigest,
		size: number
	): Promise<void> {
		const tenant = this.#context.requireTenant();
		const presenceFilter = and(
			eq(d1Schema.tenantCasBlob.tenant, tenant),
			eq(d1Schema.tenantCasBlob.digest, digest)
		);
		const [statuses, usages, owned] = await this.#context.d1.batch([
			this.#context.d1
				.select({ status: d1Schema.tenant.status })
				.from(d1Schema.tenant)
				.where(eq(d1Schema.tenant.id, tenant)),
			this.#context.d1
				.select({
					bytes: d1Schema.tenantUsage.bytes,
					casBytes: d1Schema.tenantUsage.casBytes,
					quotaBytes: d1Schema.tenantUsage.quotaBytes
				})
				.from(d1Schema.tenantUsage)
				.where(eq(d1Schema.tenantUsage.tenant, tenant)),
			this.#context.d1
				.select({ digest: d1Schema.tenantCasBlob.digest })
				.from(d1Schema.tenantCasBlob)
				.where(presenceFilter)
		]);
		if (statuses[0]?.status !== 'active') {
			throw new TenantWritesStoppedError(tenant, statuses[0]?.status);
		}
		const usage = usages[0];
		if (usage === undefined) {
			throw new TenantUsageMissingError(tenant);
		}
		if (
			this.#attestationCas.overQuotaForCharge(usage, owned.length > 0, size)
		) {
			throw new QuotaExceededError(tenant);
		}
	}

	private async groupedUploadLocked(
		cacheScope: CacheScope,
		uploadId: UploadId,
		expected?: PendingAttestationUpload
	): Promise<PendingAttestationUpload> {
		const upload = await this.pendingUpload(cacheScope, uploadId);
		const cache = this.#context.cacheRepository.require(cacheScope);
		if (
			cache.id !== upload.cache.id ||
			upload.row.storePathHash !== null ||
			(expected !== undefined &&
				(cache.id !== expected.cache.id ||
					cache.generation !== expected.cache.generation ||
					upload.row.digest !== expected.row.digest ||
					upload.row.r2Key !== expected.row.r2Key ||
					upload.row.createdAt !== expected.row.createdAt))
		) {
			throw new AttestationUploadNotFoundError(uploadId);
		}
		return { cache, row: upload.row };
	}

	private async eligibleBundlePaths(
		cache: ResolvedCache,
		storePathHashes: readonly StorePathHash[]
	): Promise<readonly (typeof schema.narInfos.$inferSelect)[]> {
		const rows = this.#narInfoObjects.narInfoRowsFor(cache, [
			...new Set(storePathHashes)
		]);
		const versions = await authorisedNarInfoVersions(
			this.#context.d1,
			this.#context.requireTenant(),
			cache.scope,
			storePathHashes
		);
		return rows.filter((row) => {
			const version = versions.get(row.storePathHash);
			return (
				version?.generation === row.generation &&
				version.narHash === row.narHash &&
				version.cacheGeneration === cache.generation
			);
		});
	}

	private async reusableBundleLocked(
		upload: PendingAttestationUpload,
		storePathHashes: readonly StorePathHash[]
	): Promise<PreparedAttestationBundle | undefined> {
		const { cache, row: pending } = upload;
		const uploadId = pending.id;
		const known =
			pending.validatedBundleJson === null
				? undefined
				: validatedAttestationBundleSchema.parse(
						JSON.parse(pending.validatedBundleJson)
					);
		if (known === undefined) {
			return undefined;
		}
		const eligible = await this.eligibleBundlePaths(cache, storePathHashes);
		for (const row of eligible) {
			this.requirePendingSubject(uploadId, row);
		}
		if (eligible.length > 0) {
			await this.checkBundleCharge(pending.digest, known.size);
		}
		const incarnation = await this.availableBundleIncarnation(pending.digest);
		if (
			incarnation !== undefined &&
			(await this.#attestationCas.reuseBundleIncarnation(
				pending.digest,
				incarnation
			))
		) {
			return { cache, validated: known, isPromoted: true, incarnation };
		}
		return undefined;
	}

	private async prepareMeasuredBundleLocked(
		upload: PendingAttestationUpload,
		storePathHashes: readonly StorePathHash[],
		measured: MeasuredAttestationBundle,
		parsed: AttestationBundle
	): Promise<PreparedAttestationBundle> {
		const { cache, row: pending } = upload;
		const eligible = await this.eligibleBundlePaths(cache, storePathHashes);
		const uploadId = pending.id;
		const subjects = new Set(parsed.subjects.map((subject) => subject.digest));
		for (const row of eligible) {
			if (!subjects.has(narHashDigestHex(row.narHash))) {
				throw new AttestationSubjectMismatchError(
					row.narHash,
					parsed.subjects[0]?.digest ?? '',
					StorePath.basename(row.storePath)
				);
			}
		}
		const validated = {
			predicateType: parsed.predicateType,
			size: measured.size
		};
		if (eligible.length === 0) {
			return { cache, validated, isPromoted: false };
		}
		await this.checkBundleCharge(pending.digest, measured.size);
		const incarnation = await this.#attestationCas.promoteMeasuredBundle(
			pending.r2Key,
			measured,
			{ restoreMissingObject: true }
		);
		const subjectRows = jsonRowList(parsed.subjects);
		this.#context.db.transaction((transaction) => {
			transaction
				.delete(schema.pendingAttestationSubjects)
				.where(eq(schema.pendingAttestationSubjects.uploadId, uploadId))
				.run();
			transaction
				.insert(schema.pendingAttestationSubjects)
				.select(
					subjectRows.insertSource([
						sql`${uploadId}`,
						subjectRows.column('name'),
						subjectRows.column('digest')
					])
				)
				.onConflictDoNothing()
				.run();
			transaction
				.update(schema.pendingAttestations)
				.set({ validatedBundleJson: JSON.stringify(validated) })
				.where(eq(schema.pendingAttestations.id, uploadId))
				.run();
		});
		return { cache, validated, isPromoted: true, incarnation };
	}

	private async prepareBundle(
		cacheScope: CacheScope,
		uploadId: UploadId,
		storePathHashes: readonly StorePathHash[]
	): Promise<PreparedAttestationBundle> {
		const preparation = await this.#context.criticalSection(async () => {
			const upload = await this.groupedUploadLocked(cacheScope, uploadId);
			const bundle = await this.reusableBundleLocked(upload, storePathHashes);
			return { upload, bundle };
		});
		if (preparation.bundle !== undefined) {
			return preparation.bundle;
		}
		let measured: MeasuredAttestationBundle;
		try {
			measured = await this.#attestationCas.measureStagedBundle(
				preparation.upload.row.r2Key
			);
		} catch (error) {
			if (!(error instanceof UploadedObjectNotFoundError)) {
				throw error;
			}
			return this.#context.criticalSection(async () => {
				const upload = await this.groupedUploadLocked(
					cacheScope,
					uploadId,
					preparation.upload
				);
				await this.clearPendingUploadAndStaging(upload.row);
				throw new AttestationUploadNotFoundError(uploadId);
			});
		}
		if (measured.digest !== preparation.upload.row.digest) {
			return this.#context.criticalSection(async () => {
				const upload = await this.groupedUploadLocked(
					cacheScope,
					uploadId,
					preparation.upload
				);
				await this.clearPendingUploadAndStaging(upload.row);
				throw new AttestationDigestMismatchError(
					upload.row.digest,
					measured.digest
				);
			});
		}
		const parsed = parseAttestationBundle(measured.bytes);
		return this.#context.criticalSection(async () => {
			const upload = await this.groupedUploadLocked(
				cacheScope,
				uploadId,
				preparation.upload
			);
			return this.prepareMeasuredBundleLocked(
				upload,
				storePathHashes,
				measured,
				parsed
			);
		});
	}

	private requirePendingSubject(
		uploadId: UploadId,
		row: typeof schema.narInfos.$inferSelect
	): void {
		const subjectName = StorePath.basename(row.storePath);
		const narDigest = narHashDigestHex(row.narHash);
		const filter = and(
			eq(schema.pendingAttestationSubjects.uploadId, uploadId),
			eq(schema.pendingAttestationSubjects.narDigest, narDigest)
		);
		const subject = this.#context.db
			.select({ digest: schema.pendingAttestationSubjects.narDigest })
			.from(schema.pendingAttestationSubjects)
			.where(filter)
			.get();
		if (subject === undefined) {
			throw new AttestationSubjectMismatchError(row.narHash, '', subjectName);
		}
	}

	private async attachBundlePathLocked(
		uploadId: UploadId,
		bundle: PreparedAttestationBundle,
		storePathHash: StorePathHash
	): Promise<AttestationAttachPathsResponseInput['paths'][number]> {
		const pending = await this.pendingUpload(bundle.cache.scope, uploadId);
		const cache = this.#context.cacheRepository.require(bundle.cache.scope);
		if (cache.id !== bundle.cache.id || pending.cache.id !== cache.id) {
			throw new AttestationUploadNotFoundError(uploadId);
		}
		const expiresAt = isoTimestamp(new Date(Date.now() + 15 * 60 * 1000));
		this.#context.db
			.update(schema.pendingAttestations)
			.set({ expiresAt })
			.where(eq(schema.pendingAttestations.id, uploadId))
			.run();
		const result = {
			storePathHash,
			digest: pending.row.digest,
			predicateType: bundle.validated.predicateType
		};
		const row = this.#narInfoObjects.narInfoRowsFor(cache, [storePathHash])[0];
		const versions = await authorisedNarInfoVersions(
			this.#context.d1,
			this.#context.requireTenant(),
			cache.scope,
			[storePathHash]
		);
		const version = versions.get(storePathHash);
		if (
			row === undefined ||
			!bundle.isPromoted ||
			cache.generation !== bundle.cache.generation ||
			version?.generation !== row.generation ||
			version.narHash !== row.narHash ||
			version.cacheGeneration !== cache.generation
		) {
			return { ...result, status: 'unservable' };
		}
		this.requirePendingSubject(uploadId, row);
		const outcome = await this.#attestationCas.reserveReferenceAndCharge(
			{
				cache: cache.scope,
				storePathHash,
				generation: row.generation,
				predicateType: bundle.validated.predicateType,
				digest: result.digest
			},
			bundle.validated.size,
			bundle.incarnation
		);
		if (outcome === 'over-quota') {
			throw new QuotaExceededError(this.#context.requireTenant());
		}
		if (outcome === 'object-changed') {
			throw new ObjectIncarnationReservationContendedError();
		}
		await this.materialiseList(cache, storePathHash, row.generation);
		return {
			...result,
			status: outcome === 'already-present' ? 'already-present' : 'attached'
		};
	}

	private destinationReferenceQuery(request: InheritanceRequest) {
		const { cache, storePathHash, generation } = request;
		const referenceTable = d1Schema.attestationReference;
		const filter = and(
			eq(referenceTable.tenant, this.#context.requireTenant()),
			cacheIdentityCondition(
				referenceTable.cacheKind,
				referenceTable.cacheName,
				cache.scope
			),
			eq(referenceTable.storePathHash, storePathHash),
			eq(referenceTable.generation, generation)
		);

		return this.#context.d1
			.select({ path: referenceTable.storePathHash })
			.from(referenceTable)
			.where(filter)
			.limit(1);
	}

	/**
	Reads the next page of one source's bundles. A source is one committed
	generation of the path in one cache, and one batch reads the next reference
	generation of that source, its bundles, and whether the destination has any
	bundle.
	*/
	private async readSourcePage(
		request: InheritanceRequest,
		source: InheritanceSource,
		upper: number
	): Promise<{
		readonly referenceGeneration: NarInfoGeneration | undefined;
		readonly rows: readonly InheritanceSourceRow[];
		readonly hasExisting: boolean;
	}> {
		const { cache, storePathHash, narHash, generation } = request;
		const referenceTable = d1Schema.attestationReference;
		const destinationIdentity = cacheIdentityCondition(
			referenceTable.cacheKind,
			referenceTable.cacheName,
			cache.scope
		);
		const existingFilter = and(
			eq(referenceTable.tenant, this.#context.requireTenant()),
			destinationIdentity,
			eq(referenceTable.storePathHash, storePathHash),
			eq(referenceTable.generation, generation)
		);
		const existingQuery = this.#context.d1
			.select({ path: referenceTable.storePathHash })
			.from(referenceTable)
			.where(existingFilter)
			.limit(1);
		const position = source.queue;
		const referenceQuery = this.sourceReferenceQuery(
			source.scope,
			storePathHash,
			upper,
			position.sourceReferenceGeneration,
			position.sourceReferenceComplete
		);
		const afterCursor =
			position.sourcePredicateType === undefined ||
			position.sourceDigest === undefined
				? undefined
				: sql`(${referenceTable.predicateType}, ${referenceTable.digest}) > (${position.sourcePredicateType}, ${position.sourceDigest})`;
		const otherSource = sql`not (${destinationIdentity} and ${eq(referenceTable.generation, generation)})`;
		const filter =
			and(
				eq(referenceTable.storePathHash, storePathHash),
				otherSource,
				afterCursor
			) ?? sql`false`;
		// The page query embeds the reference query as a subquery, so one batch
		// reads the generation and the bundles of that generation.
		const [references, rows, existing] = await this.#context.d1.batch([
			referenceQuery,
			this.inheritanceSourceQuery({
				cache,
				source: source.scope,
				narHash,
				referenceGeneration: sql`${referenceQuery}`,
				destinationGeneration: generation,
				candidates: filter,
				limit: maxInheritedBundlesPerPass + 1
			}),
			existingQuery
		]);
		const referenceGeneration = references[0]?.generation;
		const isProtected =
			referenceGeneration !== undefined &&
			rows.length > 0 &&
			new ProtectedInheritanceService(this.#context).isReferenceProtected(
				cache,
				storePathHash,
				generation,
				source.cacheId,
				referenceGeneration
			);

		return {
			referenceGeneration,
			rows: rows.map(
				({ servable, readable, ...row }): InheritanceSourceRow => ({
					...row,
					available: isSourceAvailable({ servable, readable }, isProtected)
				})
			),
			hasExisting: existing.length > 0
		};
	}

	private async putList(
		key: R2ObjectKey,
		body: string,
		generation: NarInfoGeneration
	): Promise<void> {
		await this.#context.env.BLOBS.put(key, body, {
			httpMetadata: {
				contentType: 'application/json; charset=utf-8',
				cacheControl: 'no-store'
			},
			// Readers validate the published response body against a strict
			// schema. Store the narinfo generation in R2 custom metadata so the
			// response schema does not change.
			customMetadata: {
				[listGenerationMetadataKey]: String(generation)
			}
		});
	}

	/**
	Writes the list of a path that has references for `generation`, unless the
	stored list already has the same generation and content.
	*/
	private async repairList(
		cache: ResolvedCache,
		storePathHash: StorePathHash,
		generation: NarInfoGeneration
	): Promise<void> {
		const key = this.listKey(cache, storePathHash);
		const descriptors = await this.descriptorsFor(
			cache,
			storePathHash,
			generation
		);
		const body = attestationListBody(descriptors);
		const etag = await md5Hex(body);

		// Read the stored object inside the ordered mutation, after any abandoned
		// write for the key has finished.
		await this.#context.objectWrites.write([key], async () => {
			if (descriptors.length === 0) {
				await this.#context.env.BLOBS.delete(key);
				return;
			}

			const stored = await this.#context.env.BLOBS.head(key);

			// The list is always written with a single put, so its ETag is the MD5
			// of its bytes.
			if (
				stored?.etag === etag &&
				recordedListGeneration(stored) === generation
			) {
				return;
			}

			await this.putList(key, body, generation);
		});
	}

	/**
	Checks one source bundle again and references it from the destination. The
	caller has read the bundle's CAS object as `object`.
	*/
	private async referenceSourceBundle(
		logger: Logger,
		walk: InheritanceWalk,
		page: InheritanceSourcePage,
		row: InheritanceSourceRow,
		object: R2Object | null | undefined
	): Promise<
		| Exclude<AttestationReferenceOutcome, 'object-changed'>
		| 'superseded'
		| 'unavailable'
		| 'lease-contended'
	> {
		const { request, cursor } = walk;
		const { cache, storePathHash, narHash, generation } = request;
		const { source: cohort, referenceGeneration } = page;
		const sourceService = new ProtectedInheritanceService(this.#context);
		const destinationIdentity = cacheIdentityCondition(
			d1Schema.attestationReference.cacheKind,
			d1Schema.attestationReference.cacheName,
			cache.scope
		);
		const otherSource = sql`not (${destinationIdentity} and ${eq(d1Schema.attestationReference.generation, generation)})`;

		// Source access and reference generations can change during the CAS
		// head. Revalidate them inside the destination write gate.
		return this.#context.criticalSection(async () => {
			if (!this.isQueuedGenerationCurrent(cache, request)) {
				return 'superseded';
			}

			const sourceFilter =
				and(
					eq(d1Schema.attestationReference.storePathHash, storePathHash),
					eq(d1Schema.attestationReference.predicateType, row.predicateType),
					eq(d1Schema.attestationReference.digest, row.digest),
					otherSource
				) ?? sql`false`;
			const currentSource = sourceService.nextSource(
				cache,
				storePathHash,
				narHash,
				generation,
				cursor
			);
			if (
				currentSource?.scope === undefined ||
				currentSource.cacheId !== cohort.cacheId ||
				currentSource.generation !== cohort.generation
			) {
				return 'unavailable';
			}
			const isProtected = sourceService.isReferenceProtected(
				cache,
				storePathHash,
				generation,
				currentSource.cacheId,
				referenceGeneration
			);
			const availableSource = this.inheritanceSourceQuery({
				cache,
				source: currentSource.scope,
				narHash,
				referenceGeneration,
				candidates: sourceFilter,
				limit: 1
			}).as('available_inheritance_source');
			const registry = and(
				eq(d1Schema.objectIncarnation.kind, 'cas'),
				eq(d1Schema.objectIncarnation.objectId, availableSource.digest)
			);
			// Drizzle maps D1 batch rows by column name, so every column in this
			// select needs a distinct name.
			const registryIncarnation = sql<
				number | null
			>`${d1Schema.objectIncarnation.incarnation}`.as('registry_incarnation');
			const sourceQuery = this.#context.d1
				.select({
					size: availableSource.size,
					incarnation: availableSource.incarnation,
					servable: availableSource.servable,
					readable: availableSource.readable,
					registryIncarnation,
					registryState: d1Schema.objectIncarnation.state
				})
				.from(availableSource)
				.leftJoin(d1Schema.objectIncarnation, registry);
			const reference = {
				cache: cache.scope,
				storePathHash,
				generation,
				predicateType: row.predicateType,
				digest: row.digest
			};
			const [[source], ...reservationRows] = await this.#context.d1.batch([
				sourceQuery,
				...this.#attestationCas.reservationReads(reference)
			]);

			if (
				source === undefined ||
				!isSourceAvailable(source, isProtected) ||
				source.registryState === 'absent'
			) {
				return 'unavailable';
			}
			if (source.registryState === 'pending') {
				return 'lease-contended';
			}
			if (
				source.incarnation !== row.incarnation ||
				(source.registryIncarnation !== null &&
					source.registryIncarnation !== row.incarnation)
			) {
				throw new AttestationInheritanceSourceChangedError(row.digest);
			}
			if (
				object == undefined ||
				source.size === null ||
				source.incarnation === null
			) {
				logger.warn('attestation inheritance source missing', {
					cache: cache.scope,
					storePathHash,
					digest: row.digest
				});
				return 'unavailable';
			}

			const reserved = await this.#attestationCas.reserveReferenceAndCharge(
				reference,
				source.size,
				source.incarnation,
				{ reference, rows: reservationRows }
			);
			if (reserved === 'object-changed') {
				throw new AttestationInheritanceSourceChangedError(row.digest);
			}
			return reserved;
		});
	}

	/**
	Inherits the bundles of one page. Returns a result when the attempt has to
	end, or undefined when the walk can move past the page.
	*/
	private async inheritSourcePage(
		logger: Logger,
		walk: InheritanceWalk,
		page: InheritanceSourcePage
	): Promise<InheritanceResult | undefined> {
		const { cursor } = walk;
		let hasReferenced = false;

		for (const row of page.rows.slice(0, maxInheritedBundlesPerPass)) {
			const position = {
				sourcePredicateType: row.predicateType,
				sourceDigest: row.digest
			};

			if (!row.available || row.alreadyInherited) {
				cursor.move(position);
				continue;
			}

			if (walk.bundleAttempts >= maxInheritedBundlesPerPass) {
				return 'bundle-limit-reached';
			}

			if (
				!hasSubrequestsFor(
					inheritedBundleSubrequests + inheritanceListSubrequests
				)
			) {
				return 'budget-exhausted';
			}

			walk.bundleAttempts += 1;
			cursor.save();
			const object =
				row.incarnation === null
					? undefined
					: await this.#context.env.BLOBS.head(
							casObjectKey(row.digest, row.incarnation)
						);
			const outcome = await this.referenceSourceBundle(
				logger,
				walk,
				page,
				row,
				object
			);

			if (
				outcome === 'superseded' ||
				outcome === 'over-quota' ||
				outcome === 'lease-contended'
			) {
				return outcome;
			}

			if (outcome === 'referenced') {
				walk.recordReference();
				hasReferenced = true;
			} else if (outcome === 'already-present') {
				walk.recordLookup(true);
			}

			cursor.move(position);
		}

		if (hasReferenced) {
			cursor.save();
		}

		return undefined;
	}

	/**
	Walks the sources of a queued path from its cursor until no source remains
	or a limit stops the attempt.
	*/
	private async inheritSources(
		logger: Logger,
		walk: InheritanceWalk
	): Promise<InheritanceResult> {
		const { request, cursor } = walk;
		const { cache, storePathHash, narHash, generation } = request;
		const sources = new ProtectedInheritanceService(this.#context);
		let hasVisitedSource = false;
		let unsavedPages = 0;

		for (;;) {
			const source = sources.nextSource(
				cache,
				storePathHash,
				narHash,
				generation,
				cursor
			);

			if (source === undefined) {
				if (walk.listState === 'unknown') {
					const existing = await this.destinationReferenceQuery(request).all();
					walk.recordLookup(existing.length > 0);
				}

				return 'complete';
			}

			if (hasVisitedSource && isRowBudgetExhausted()) {
				return 'budget-exhausted';
			}

			hasVisitedSource = true;
			const upper =
				source.cacheId === cache.id
					? Math.min(source.generation, generation - 1)
					: source.generation;
			const hasReadSource =
				source.queue.sourceReferenceComplete &&
				source.queue.sourceReferenceGeneration >= upper;

			if (hasReadSource || source.scope === undefined) {
				sources.advanceSource(cursor, source);
				continue;
			}

			if (
				!hasSubrequestsFor(
					inheritanceLookupSubrequests + inheritanceListSubrequests
				)
			) {
				return 'budget-exhausted';
			}

			if (unsavedPages >= pagesPerCursorSave) {
				cursor.save();
				unsavedPages = 0;
			}

			const page = await this.readSourcePage(request, source, upper);
			unsavedPages += 1;

			if (!this.isQueuedGenerationCurrent(cache, request)) {
				return 'superseded';
			}

			walk.recordLookup(page.hasExisting);

			if (page.referenceGeneration === undefined) {
				sources.advanceSource(cursor, source);
				continue;
			}

			cursor.move({
				sourceReferenceGeneration: page.referenceGeneration,
				sourceReferenceComplete: false
			});
			const result = await this.inheritSourcePage(logger, walk, {
				source,
				referenceGeneration: page.referenceGeneration,
				rows: page.rows
			});

			if (result !== undefined) {
				return result;
			}

			if (page.rows.length > maxInheritedBundlesPerPass) {
				continue;
			}

			cursor.move({
				sourceReferenceComplete: true,
				sourcePredicateType: undefined,
				sourceDigest: undefined
			});

			if (page.referenceGeneration >= upper) {
				sources.advanceSource(cursor, source);
			}
		}
	}

	/**
	Updates the list for the references that a failed attempt created or found,
	and saves its cursor. Errors are logged, because the caller reports the error
	that stopped the attempt.
	*/
	private async finishFailedWalk(
		logger: Logger,
		walk: InheritanceWalk
	): Promise<void> {
		const { cache, storePathHash, generation } = walk.request;

		try {
			await this.updateInheritedList(walk);
		} catch {
			logger.warn('attestation inheritance list write failed', {
				cacheId: cache.id,
				storePathHash,
				generation,
				category: 'inheritance-list-write-failed'
			});
		}

		try {
			walk.cursor.save();
		} catch (saveError) {
			logger.warn('attestation inheritance cursor write failed', {
				cacheId: cache.id,
				storePathHash,
				generation,
				error: saveError
			});
		}
	}

	// The cache's generation is part of the key, so a cache created after a
	// deletion of the same name never writes over what its predecessor left.
	listKey(cache: ResolvedCache, storePathHash: StorePathHash): R2ObjectKey {
		return attestationListObjectKey(
			this.#context.requireTenant(),
			storePathHash,
			cache.scope,
			cache.generation
		);
	}

	/**
	Queues a committed path for attestation inheritance and arms the alarm
	that drains the queue. The commit does not wait for inheritance. A path is
	not queued when no source cache can have attestations for it.
	*/
	async queueInheritance(
		cache: ResolvedCache,
		storePathHash: StorePathHash,
		generation: NarInfoGeneration,
		narHash: NixSha256HashString,
		uploadId?: UploadId
	): Promise<void> {
		const current = this.#narInfoObjects
			.narInfoRowsFor(cache, [storePathHash])
			.at(0);
		if (current?.generation === generation && current.inheritanceExhausted) {
			return;
		}

		const protectedInheritance = new ProtectedInheritanceService(this.#context);

		if (
			!protectedInheritance.mayHaveAttestedSource(cache, storePathHash, narHash)
		) {
			return;
		}

		const now = this.#now();
		const notBefore = isoTimestamp(new Date(now));
		this.#context.db.transaction((tx) => {
			tx.insert(schema.attestationInheritances)
				.values({
					cacheId: cache.id,
					storePathHash,
					generation,
					narHash,
					notBefore,
					...protectedInheritance.workFacts(tx, uploadId)
				})
				.onConflictDoNothing()
				.run();
		});
		await armAlarmNoLaterThan(this.#context.ctx.storage, now);
	}

	/**
	When the queue next has a path that the drain may attempt, or `undefined`
	when the queue is empty. The maintenance scheduler arms the alarm for this
	time, so a scheduled retry is not lost when an earlier alarm runs first.
	*/
	nextInheritanceAt(): number | undefined {
		const diagnostic = this.#context.db
			.select({ expiresAt: schema.attestationInheritanceFailures.expiresAt })
			.from(schema.attestationInheritanceFailures)
			.orderBy(schema.attestationInheritanceFailures.expiresAt)
			.limit(1)
			.get();
		const expiresAt =
			diagnostic === undefined ? undefined : Date.parse(diagnostic.expiresAt);
		if (new RetryClockService(this.#context).isBlocked()) {
			return expiresAt;
		}
		const row = this.#context.db
			.select({ notBefore: schema.attestationInheritances.notBefore })
			.from(schema.attestationInheritances)
			.orderBy(schema.attestationInheritances.notBefore)
			.limit(1)
			.get();
		if (row === undefined) {
			return expiresAt;
		}
		return Math.min(Date.parse(row.notBefore), expiresAt ?? Infinity);
	}

	/**
	Inherits attestations for one page of queued paths. A path leaves the
	queue when inheritance ends, when its narinfo row no longer has the queued
	generation. A path whose
	inheritance runs out of subrequests stays queued for the next pass.
	*/
	async drainInheritanceQueue(
		logger: Logger
	): Promise<InheritanceDrainOutcome> {
		const table = schema.attestationInheritances;
		const now = isoTimestamp(new Date(this.#now()));
		const expired = this.#context.db
			.select()
			.from(schema.attestationInheritanceFailures)
			.where(lte(schema.attestationInheritanceFailures.expiresAt, now))
			.orderBy(schema.attestationInheritanceFailures.expiresAt)
			.limit(inheritanceDrainPageSize)
			.all();
		for (const row of expired) {
			this.#context.db
				.delete(schema.attestationInheritanceFailures)
				.where(
					and(
						eq(schema.attestationInheritanceFailures.cacheId, row.cacheId),
						eq(
							schema.attestationInheritanceFailures.storePathHash,
							row.storePathHash
						),
						eq(schema.attestationInheritanceFailures.generation, row.generation)
					)
				)
				.run();
		}

		const queued = this.#context.db
			.select()
			.from(table)
			.where(lte(table.notBefore, now))
			.orderBy(
				table.notBefore,
				table.cacheId,
				table.storePathHash,
				table.generation
			)
			.limit(inheritanceDrainPageSize)
			.all();
		if (queued.length === 0) {
			return {
				progress: expired.length > 0 ? 'progressed' : 'stalled',
				dequeued: []
			};
		}
		const clock = await new RetryClockService(this.#context).read();
		if (!clock?.isActive) {
			return { progress: 'progressed', dequeued: [] };
		}

		const byCache = Map.groupBy(queued, (row) => row.cacheId);
		const dequeued: DequeuedInheritance[] = [];
		let hasProgressed = false;

		for (const [cacheId, rows] of byCache) {
			const outcome = await this.drainCacheInheritances(
				logger,
				this.#context.cacheRepository.resolvedForId(cacheId),
				rows,
				{ clock, dequeued }
			);

			hasProgressed ||= outcome.hasProgressed;

			if (outcome.isBudgetExhausted || isRowBudgetExhausted()) {
				break;
			}
		}

		return { progress: hasProgressed ? 'progressed' : 'stalled', dequeued };
	}

	async inheritFromTenant(
		logger: Logger,
		request: InheritanceRequest,
		attempt?: InheritanceAttempt
	): Promise<InheritanceResult> {
		const { cache, storePathHash, generation, narHash } = request;
		if (!this.isQueuedGenerationCurrent(cache, request)) {
			return 'superseded';
		}
		if (
			!hasSubrequestsFor(
				inheritanceLookupSubrequests + inheritanceListSubrequests
			)
		) {
			return 'budget-exhausted';
		}

		const queue = schema.attestationInheritances;
		const queueFilter =
			and(
				eq(queue.cacheId, cache.id),
				eq(queue.storePathHash, storePathHash),
				eq(queue.generation, generation),
				eq(queue.narHash, narHash),
				request.claimOwner === undefined
					? undefined
					: eq(queue.claimOwner, request.claimOwner)
			) ?? sql`false`;
		const cursor = InheritanceCursor.read(this.#context.db, queueFilter);

		if (cursor === undefined) {
			return 'superseded';
		}

		attempt?.track(cursor);
		const walk = new InheritanceWalk(request, cursor);
		let result: InheritanceResult;

		try {
			result = await this.inheritSources(logger, walk);

			if (shouldKeepQueued(result)) {
				cursor.save();
			}
		} catch (error) {
			await this.finishFailedWalk(logger, walk);

			throw error;
		}

		await this.updateInheritedList(walk);

		return this.isQueuedGenerationCurrent(cache, request)
			? result
			: 'superseded';
	}

	async negotiateBundles(
		cacheScope: CacheScope,
		body: AttestationBundleNegotiateRequest
	): Promise<AttestationBundleNegotiateResponseInput> {
		if (!(await this.#context.pushCredentials().verify(body.pushId))) {
			throw new InvalidPushIdError();
		}
		if (body.bundles.length === 0) {
			return { bundles: [] };
		}
		this.#registration.refusePushOfRemovedCache(cacheScope, body.pushId);
		const cache = await this.#registration.forWrite(cacheScope);
		const bundles: AttestationBundleDecisionInput[] = [];
		const digests = new Set(body.bundles.map((bundle) => bundle.digest));
		for (const digest of digests) {
			const uploadId = uploadIdSchema.parse(crypto.randomUUID());
			const now = new Date();
			const expiresAt = isoTimestamp(new Date(now.getTime() + 15 * 60 * 1000));
			const r2Key = attestationStagingObjectKey(body.pushId, uploadId);
			const isAuthorised = await this.hasOwnBundleReferenceInCache(
				cache,
				digest
			);
			const incarnation = isAuthorised
				? await this.availableBundleIncarnation(digest)
				: undefined;
			const existing =
				incarnation === undefined
					? undefined
					: await this.#context.env.BLOBS.get(
							casObjectKey(digest, incarnation)
						);
			new CacheClosureService(this.#context).assertWritable(cache);
			this.#context.db
				.insert(schema.pendingAttestations)
				.values({
					id: uploadId,
					cacheId: cache.id,
					digest,
					r2Key,
					createdAt: isoTimestamp(now),
					expiresAt
				})
				.run();
			if (existing != undefined) {
				await this.#context.env.BLOBS.put(r2Key, existing.body, {
					sha256: digest
				});
				bundles.push({ action: 'reuse', digest, uploadId, expiresAt });
				continue;
			}
			bundles.push({ action: 'upload', digest, uploadId, r2Key, expiresAt });
		}
		return { bundles };
	}

	async attachPaths(
		cacheScope: CacheScope,
		uploadId: UploadId,
		storePathHashes: readonly StorePathHash[]
	): Promise<AttestationAttachPathsResponseInput> {
		requireSubrequestsFor(
			attestationAttachOverheadSubrequests +
				storePathHashes.length * attestationAttachPathSubrequests,
			'attestation attachment'
		);
		const bundle = await this.prepareBundle(
			cacheScope,
			uploadId,
			storePathHashes
		);
		const paths = await Array.fromAsync(storePathHashes, (storePathHash) =>
			this.#context.criticalSection(() =>
				this.attachBundlePathLocked(uploadId, bundle, storePathHash)
			)
		);
		const { row: pending } = await this.pendingUpload(cacheScope, uploadId);
		return { paths, expiresAt: pending.expiresAt };
	}

	async negotiate(
		cacheScope: CacheScope,
		body: AttestationNegotiateRequest
	): Promise<AttestationNegotiateResponseInput> {
		if (!(await this.#context.pushCredentials().verify(body.pushId))) {
			throw new InvalidPushIdError();
		}

		if (body.bundles.length === 0) {
			return { bundles: [] };
		}

		this.#registration.refusePushOfRemovedCache(cacheScope, body.pushId);
		const cache = await this.#registration.forWrite(cacheScope);
		const storePathHashes = [
			...new Set(body.bundles.map((bundle) => bundle.storePathHash))
		];
		const narInfoRows = this.#narInfoObjects.narInfoRowsFor(
			cache,
			storePathHashes
		);

		const committed = await this.#narInfoObjects.committedReferences(
			cache,
			narInfoRows
		);
		const rowByStorePathHash = new Map<
			StorePathHash,
			(typeof narInfoRows)[number]
		>();

		for (const row of narInfoRows) {
			rowByStorePathHash.set(row.storePathHash, row);
		}

		// Only a committed row can skip, so the set-wise own-reference and
		// availability reads need cover just those bundles' digests.
		const skipCandidates = body.bundles.filter((bundle) =>
			committed.has(bundle.storePathHash)
		);
		const candidateDigests = skipCandidates.map((bundle) => bundle.digest);
		const [filedReferenceKeys, availableDigests] = await Promise.all([
			this.filedReferenceKeys(cache, candidateDigests),
			this.availableDigests(candidateDigests)
		]);

		const bundles: AttestationDecisionInput[] = [];

		for (const bundle of body.bundles) {
			const row = committed.has(bundle.storePathHash)
				? rowByStorePathHash.get(bundle.storePathHash)
				: undefined;
			const isAlreadyHeld =
				row !== undefined &&
				filedReferenceKeys.has(
					attestationReferenceKey(
						row.storePathHash,
						row.generation,
						bundle.digest
					)
				) &&
				availableDigests.has(bundle.digest);

			if (isAlreadyHeld) {
				bundles.push({
					action: 'skip',
					storePathHash: bundle.storePathHash,
					digest: bundle.digest
				});
				continue;
			}

			const uploadId = uploadIdSchema.parse(crypto.randomUUID());
			const now = new Date();
			const expiresAt = new Date(now.getTime() + 15 * 60 * 1000);
			const r2Key = attestationStagingObjectKey(body.pushId, uploadId);

			new CacheClosureService(this.#context).assertWritable(cache);
			this.#context.db
				.insert(schema.pendingAttestations)
				.values({
					id: uploadId,
					cacheId: cache.id,
					storePathHash: bundle.storePathHash,
					digest: bundle.digest,
					r2Key,
					createdAt: isoTimestamp(now),
					expiresAt: isoTimestamp(expiresAt)
				})
				.run();

			bundles.push({
				action: 'upload',
				storePathHash: bundle.storePathHash,
				digest: bundle.digest,
				uploadId,
				r2Key,
				expiresAt: isoTimestamp(expiresAt)
			});
		}

		return { bundles };
	}

	async attach(
		cacheScope: CacheScope,
		uploadId: UploadId
	): Promise<AttestationAttachResponseInput> {
		const { cache, row: pending } = await this.pendingUpload(
			cacheScope,
			uploadId
		);

		if (pending.storePathHash === null) {
			throw new AttestationUploadNotFoundError(uploadId);
		}

		if (pending.predicateType !== null) {
			return {
				storePathHash: pending.storePathHash,
				digest: pending.digest,
				predicateType: pending.predicateType,
				status: 'already-present'
			};
		}

		let measured: MeasuredAttestationBundle;

		try {
			measured = await this.#attestationCas.measureStagedBundle(pending.r2Key);
		} catch (error) {
			if (error instanceof AttestationBundleTooLargeError) {
				await this.clearPendingUploadAndStaging(pending);
			}

			throw error;
		}

		if (measured.digest !== pending.digest) {
			await this.clearPendingUploadAndStaging(pending);
			throw new AttestationDigestMismatchError(pending.digest, measured.digest);
		}

		const parsed = parseAttestationBundle(measured.bytes);
		const pendingPath = { ...pending, storePathHash: pending.storePathHash };

		// Do not reject inside blockConcurrencyWhile; Cloudflare would break the
		// Durable Object's input gate. Rethrow after leaving the callback.
		const finalised = await this.#context.criticalSection(async () => {
			try {
				const value = await this.finaliseAttach(
					cache,
					pendingPath,
					measured,
					parsed
				);

				return { ok: true as const, value };
			} catch (error: unknown) {
				return { ok: false as const, error };
			}
		});

		if (finalised.ok) {
			return finalised.value;
		}

		throw finalised.error;
	}

	async handleServeList(
		request: Request,
		cacheScope: CacheScope,
		hash: string
	): Promise<Response> {
		const storePathHash = parseRequestValue(storePathHashSchema, hash);
		const cache = this.#context.cacheRepository.require(cacheScope);
		const committed = await this.authorisedNarInfoGeneration(
			cache,
			storePathHash
		);

		if (committed === undefined) {
			return uncachedNotFoundResponse();
		}

		return this.serveTenantObject(
			request,
			this.listKey(cache, storePathHash),
			{
				contentType: 'application/json; charset=utf-8',
				cacheControl: 'no-store',
				operation: 'attestation-list.body'
			},
			(object) => isListOfCommittedGeneration(object, cache, committed)
		);
	}

	async handleServeBundle(
		request: Request,
		cacheScope: CacheScope,
		digestParameter: string
	): Promise<Response> {
		const digest = parseRequestValue(
			sha256HexDigestSchema,
			parseAttestationDigestName(digestParameter)
		);
		const cache = this.#context.cacheRepository.require(cacheScope);

		if (!(await this.hasOwnBundleReferenceInCache(cache, digest))) {
			return uncachedNotFoundResponse();
		}

		const incarnation = await this.availableBundleIncarnation(digest);

		if (incarnation === undefined) {
			return uncachedNotFoundResponse();
		}

		return this.serveTenantObject(request, casObjectKey(digest, incarnation), {
			contentType: 'application/vnd.dev.sigstore.bundle+json',
			cacheControl: 'public, max-age=31536000, immutable',
			operation: 'attestation-bundle.body'
		});
	}

	/**
	Of these stored list objects, the ones that still describe the generation
	this cache's narinfo row holds for the path.

	This is the read path's own test, `isListOfCommittedGeneration`, with the
	local row standing in for the D1 edge the read compares against. A list
	object records a generation and no NAR hash, so the comparison is by
	generation alone, and an object with no recorded generation is treated
	exactly as a read of this cache would treat it.
	*/
	currentListObjects(
		cache: ResolvedCache,
		objects: ReadonlyMap<StorePathHash, R2Object>
	): ReadonlySet<StorePathHash> {
		const generations = new Map(
			this.#narInfoObjects
				.narInfoRowsFor(cache, objects.keys().toArray())
				.map((row) => [row.storePathHash, row.generation])
		);
		const current = new Set<StorePathHash>();

		for (const [storePathHash, object] of objects) {
			const generation = generations.get(storePathHash);

			if (
				generation !== undefined &&
				isListOfCommittedGeneration(object, cache, generation)
			) {
				current.add(storePathHash);
			}
		}

		return current;
	}

	async materialiseList(
		cache: ResolvedCache,
		storePathHash: StorePathHash,
		generation?: NarInfoGeneration
	): Promise<void> {
		const key = this.listKey(cache, storePathHash);
		const committedRow =
			generation === undefined
				? await this.#narInfoObjects.committedNarInfoRow(cache, storePathHash)
				: undefined;
		const resolvedGeneration = generation ?? committedRow?.generation;

		// The list object is path-keyed, so its mutations order behind any
		// abandoned mutation of the same key, exactly as the narinfo objects do.
		if (resolvedGeneration === undefined) {
			await this.#context.objectWrites.write([key], () =>
				this.#context.env.BLOBS.delete(key)
			);
			return;
		}

		const descriptors = await this.descriptorsFor(
			cache,
			storePathHash,
			resolvedGeneration
		);

		if (descriptors.length === 0) {
			await this.#context.objectWrites.write([key], () =>
				this.#context.env.BLOBS.delete(key)
			);
			return;
		}

		await this.#context.objectWrites.write([key], () =>
			this.putList(key, attestationListBody(descriptors), resolvedGeneration)
		);
	}

	/**
	Removes the list objects when the retired narinfo generation was the last
	committed generation for each path. One bulk call can remove all of these
	objects because no later generation uses them.
	*/
	async discardLists(
		cache: ResolvedCache,
		storePathHashes: readonly StorePathHash[]
	): Promise<void> {
		if (storePathHashes.length === 0) {
			return;
		}

		const keys = [...new Set(storePathHashes)].map((storePathHash) =>
			this.listKey(cache, storePathHash)
		);

		await this.#context.objectWrites.write(keys, () =>
			deleteObjects(this.#context.env.BLOBS, keys)
		);
	}

	/**
	Removes the list object of a retired narinfo generation, and preserves an
	object that belongs to a later generation of the same path.

	An object with no recorded generation was written before this server
	recorded one, so it describes a generation older than the recommit that
	kept the path. Remove it too.

	Call head inside the ordered mutation, after any abandoned publication for
	the key has settled. If head runs before that wait, it can observe the old
	object while an abandoned publication is about to replace it. Deleting
	based on that observation would remove the newly published list.
	*/
	async discardListOfGeneration(
		cache: ResolvedCache,
		storePathHash: StorePathHash,
		generation: NarInfoGeneration
	): Promise<void> {
		const key = this.listKey(cache, storePathHash);

		await this.#context.objectWrites.write([key], async () => {
			const object = await this.#context.env.BLOBS.head(key);

			if (object === null) {
				return;
			}

			const recorded = recordedListGeneration(object);

			if (recorded !== undefined && recorded !== generation) {
				return;
			}

			await this.#context.env.BLOBS.delete(key);
		});
	}

	async removeReferencesForDigest(
		digest: Sha256HexDigest,
		fenceIncarnation: number
	): Promise<void> {
		// The reaper routes here on a single head()===null observation. Re-check inside
		// this Durable Object, the single writer of the tenant's rows: a concurrent
		// re-promote may have restored the shared object, in which case its references
		// are valid and must not be stripped. Unlike the re-materialisable narinfo
		// demote, stripping a reference and crediting quota cannot be undone.
		if (
			(await this.#context.env.BLOBS.head(
				casObjectKey(digest, fenceIncarnation)
			)) !== null
		) {
			return;
		}

		const tenant = this.#context.requireTenant();
		const references = await this.#context.d1
			.select({
				cacheKind: d1Schema.attestationReference.cacheKind,
				cacheName: d1Schema.attestationReference.cacheName,
				storePathHash: d1Schema.attestationReference.storePathHash,
				generation: d1Schema.attestationReference.generation,
				predicateType: d1Schema.attestationReference.predicateType,
				digest: d1Schema.attestationReference.digest
			})
			.from(d1Schema.attestationReference)
			.where(
				and(
					eq(d1Schema.attestationReference.tenant, tenant),
					eq(d1Schema.attestationReference.digest, digest)
				)
			)
			.all();
		const touchedPaths = new Map<ResolvedCache['id'], Set<StorePathHash>>();

		for (const reference of references) {
			const cache = this.#context.cacheRepository.require(
				cacheScopeFromRow({
					kind: reference.cacheKind,
					name: reference.cacheName
				})
			);
			await this.#attestationCas.removeCapturedReference(
				{ ...reference, cache: cache.scope },
				fenceIncarnation
			);
			const paths = touchedPaths.get(cache.id) ?? new Set<StorePathHash>();
			paths.add(reference.storePathHash);
			touchedPaths.set(cache.id, paths);
		}

		for (const [cacheId, storePathHashes] of touchedPaths) {
			const cache = this.#context.cacheRepository.resolvedForId(cacheId);
			for (const storePathHash of storePathHashes) {
				await this.materialiseList(cache, storePathHash);
			}
		}
	}
}

const attestationSubjectSchema = z.object({
	name: z.string().optional(),
	digest: z.object({ sha256: sha256HexDigestSchema })
});
const attestationStatementSchema = inTotoStatementSchema({
	sha256: sha256HexDigestSchema,
	predicateType: predicateTypeSchema
})
	.extend({ subject: z.array(attestationSubjectSchema).min(1) })
	.transform((statement) => ({
		predicateType: statement.predicateType,
		subjects: statement.subject.map((subject) => ({
			name: subject.name ?? '',
			digest: subject.digest.sha256
		}))
	}));

function attestationListBody(
	descriptors: AttestationDescriptorInput[]
): string {
	const list: AttestationListInput = { attestations: descriptors };

	return `${JSON.stringify(list)}\n`;
}

function parseAttestationBundle(bytes: Uint8Array): AttestationBundle {
	try {
		return decodeDsseStatement(bytes, attestationStatementSchema).statement;
	} catch (error) {
		if (error instanceof DsseDecodeError) {
			throw new AttestationBundleInvalidError();
		}

		throw error;
	}
}

function narHashDigestHex(narHash: NixSha256HashString): Sha256HexDigest {
	return NixSha256Hash.parse(narHash).digestHex();
}

function attestationReferenceKey(
	storePathHash: StorePathHash,
	generation: NarInfoGeneration,
	digest: Sha256HexDigest
): string {
	return `${storePathHash} ${String(generation)} ${digest}`;
}

const validatedAttestationBundleSchema = z.strictObject({
	predicateType: predicateTypeSchema,
	size: z.number().int().positive()
});
