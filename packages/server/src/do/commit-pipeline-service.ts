import { type Logger } from '@cupboard/logger';
import { narFingerprint } from '@cupboard/nix-store/narinfo';
import { type NarInfo } from '@cupboard/nix-store/narinfo';
import {
	type NarInfoGeneration,
	narInfoGenerationSchema,
	nixSha256HashSchema,
	type NixSha256HashString,
	referenceSet,
	type RootName,
	type SigningKeyGeneration,
	signingKeyGenerationSchema,
	storedReferencesSchema,
	type StorePathHash,
	type StorePathString,
	type TenantId
} from '@cupboard/nix-store/scalars';
import { StorePath } from '@cupboard/nix-store/store-path';
import { type IsoTimestamp, isoTimestamp } from '@cupboard/protocol/scalars';
import { type TenantStatus } from '@cupboard/protocol/tenants';
import {
	type CommitBlobDeclaration,
	type CommitResponse,
	type SessionId,
	type UploadGraceFact,
	type UploadId,
	type UploadPathNegotiation
} from '@cupboard/protocol/upload';
import { mapWithConcurrency } from '@cupboard/shared/concurrency';
import {
	and,
	eq,
	exists,
	gte,
	inArray,
	isNotNull,
	isNull,
	ne,
	notExists,
	or,
	sql
} from 'drizzle-orm';
import { type BatchItem } from 'drizzle-orm/batch';
import { z } from 'zod';

import {
	referenceableObjectVersion,
	registryAllowsIncarnation
} from '../blob/object-incarnation.ts';
import { signNixFingerprint } from '../crypto/crypto.ts';
import {
	cacheIdentityColumns,
	cacheIdentityCondition,
	type ResolvedCache
} from '../db/cache.ts';
import {
	currentCacheGeneration,
	pathReferenceReadability
} from '../db/cache-generation.ts';
import * as d1Schema from '../db/d1-schema.ts';
import * as schema from '../db/schema.ts';
import {
	BlobDeclarationConflictError,
	CacheNotFoundError,
	knownServerError,
	NarTooLargeError,
	QuotaExceededError,
	SubrequestTimeoutError,
	TenantUsageMissingError,
	TenantWritesStoppedError,
	UploadCacheMismatchError,
	UploadedObjectNotFoundError,
	UploadExpiredError,
	UploadNotFoundError
} from '../errors.ts';
import {
	narObjectKey,
	type R2ObjectKey,
	verifiableMaxBytes
} from '../http/http.ts';
import type { MaintenanceQueueMessage } from '../routing/scheduled.ts';

import { armAlarmNoLaterThan } from './alarm.ts';
import { type AttestationsService } from './attestations-service.ts';
import { batchNonEmpty, maxOutgoingConnections } from './bulk.ts';
import { CacheClosureService } from './cache-closure-service.ts';
import {
	type MaterialiseOutcome,
	type ReserveOutcome,
	type SchemaWriter,
	type ServerContext
} from './context.ts';
import {
	capturedGraceFact,
	type ConfirmedGrace,
	confirmGrace,
	type GraceDecision,
	parseStoredGraceDecision,
	storedGraceDeadlines
} from './grace-decision.ts';
import { hourlyDeadline } from './hourly-deadline.ts';
import { type JsonValueList, jsonValueLists } from './json-list.ts';
import {
	deletePathTargets,
	existingRootIncarnationKey,
	insertLiveRootTargets,
	warnRootMissing
} from './live-root-targets.ts';
import { type NarInfoObjectsService } from './narinfo-objects-service.ts';
import { PathReadAuthorityService } from './path-read-authority-service.ts';
import { ProtectedInheritanceService } from './protected-inheritance-service.ts';
import { PublicationStore } from './publication-store.ts';
import { ReservationCharges } from './reservation-charges.ts';
import { type RetentionService } from './retention-service.ts';
import {
	readableReferenceSelect,
	type ReusableReference,
	reusableReference,
	type ReuseAuthority
} from './reuse-authority.ts';
import { type SigningKeysService } from './signing-keys-service.ts';
import { affordableSubrequestOperations } from './subrequest-slice.ts';
import { parseStoredUploadPathMetadata } from './upload-metadata.ts';
import { UploadRetrySchedule } from './upload-retry-schedule.ts';
import {
	isAwaitingVerdict,
	type UploadStateService
} from './upload-state-service.ts';
import {
	sendCacheRemovedVerdict,
	sendUploadVerdict
} from './upload-verdict.ts';

// Keep this shorter than `verifyBackstopDelayMs`. When the alarm backstop
// fires, the previous queue request must be stale so the alarm can send again.
export const verifyRequestStaleMs = 45_000;

// Every deferral stores this deadline. The alarm reissues verification when a
// queue message is lost, dead-lettered, or forgotten after instance eviction.
export const verifyBackstopKey = 'maintenance:verify-pending';
export const verifyBackstopDelayMs = 60_000;

type PendingUploadRow = typeof schema.pendingUploads.$inferSelect;

/**
Reports a final commit response immediately, or tells the caller to wait for
the verification pass.
*/
// Include `grace` only when the client negotiated grace facts. Older clients
// must receive the original frame shape.
export type CommitOutcome =
	| {
			readonly kind: 'settled';
			readonly response: CommitResponse;
			readonly grace?: UploadGraceFact;
	  }
	| {
			readonly kind: 'deferred';
			readonly storePathHash: StorePathHash;
			readonly narHash: NixSha256HashString;
			readonly grace?: UploadGraceFact;
	  };

/**
An upload that gives way to another upload of the same path.
*/
export interface ConcedingUpload {
	readonly uploadId: UploadId;
	readonly metadata: UploadPathNegotiation;
	readonly stagingKey: R2ObjectKey;
	readonly graceDecision?: GraceDecision;
	readonly attachRootName?: RootName;
	// The verification claim that must still own the upload's row when the
	// row is cleared.
	readonly owner?: string;
}

/**
The result of {@link CommitPipelineService.concedeToCommittedWinner}. A
`conceded` upload gave way to the committed winner, whose NAR hash is
`narHash`. `cleared` is the upload's row, or undefined when the row was gone
or another claim owned it. A `contended` upload stays pending.
*/
export type Concession =
	| {
			readonly kind: 'conceded';
			readonly narHash: NixSha256HashString;
			readonly grace: UploadGraceFact;
			readonly cleared: PendingUploadRow | undefined;
	  }
	| { readonly kind: 'contended' };

export interface TenantAccount {
	readonly status: (typeof d1Schema.tenant.$inferSelect)['status'];
	// Null when the tenant has no `tenant_usage` row.
	readonly usageTenant: TenantId | null;
	readonly bytes: number | null;
	readonly casBytes: number | null;
	readonly quotaBytes: number | null;
}

// What a caller read about a reservation before its input gate: whether a
// commit of the generation was charged in D1, and the mark of recent charges
// that it took before that read.
export interface ReservationRead {
	readonly generation: NarInfoGeneration;
	readonly isCharged: boolean;
	readonly mark: number;
}

// A failed upload gives up its claim on the reservation. An abandoned
// reservation has no upload that can complete it, and the committing upload
// takes the path's row next.
export interface ReservationRelease {
	readonly uploadId: UploadId;
	readonly cache: ResolvedCache;
	readonly path: Pick<UploadPathNegotiation, 'storePathHash' | 'narHash'>;
	readonly generation: NarInfoGeneration;
	readonly reason: 'failed-upload' | 'abandoned-reservation';
	readonly read: ReservationRead;
	readonly isStillSettleable?: () => boolean;
}

// `stale-read` keeps the row: a commit of the reservation was charged after
// the caller's read, so the read cannot show whether the row is committed.
export type ReservationReleaseResult =
	'reclaimed' | 'committed-current' | 'superseded' | 'shared' | 'stale-read';

// The columns the charge batch's leading read returns. `TenantAccount` is a
// superset, so `refuseUnmeteredTenant` accepts either.
interface ChargeGateRow {
	readonly status: TenantAccount['status'];
	readonly usageTenant: TenantId | null;
}

interface ChargeBatchResult {
	readonly gate: ChargeGateRow | undefined;
	// One value per entry, in entry order: whether its reference exists.
	readonly isReferenced: readonly boolean[];
}

type PublicationColumns = Pick<
	typeof d1Schema.publication.$inferInsert,
	'uploadId'
>;

interface CanonicalBlobFacts {
	readonly fileHash: NixSha256HashString;
	readonly fileSize: number;
	readonly compression: (typeof d1Schema.blobState.$inferSelect)['compression'];
	readonly incarnation: number;
}

interface MaterialisationCharge {
	readonly cache: ResolvedCache;
	readonly metadata: UploadPathNegotiation;
	readonly generation: NarInfoGeneration;
	readonly blob: CanonicalBlobFacts;
	readonly publication: PublicationColumns;
	readonly recoveryDeadline?: string;
}

export interface MaterialiseRequest {
	readonly uploadId?: UploadId;
	readonly cache: ResolvedCache;
	readonly metadata: UploadPathNegotiation;
	readonly generation: NarInfoGeneration;
	readonly probe: MaterialisationProbe;
	readonly mustOwnBlob: boolean;
	/**
	Apply this negotiated decision in the same gate as materialisation.
	`undefined` identifies a legacy row and grants no grace.
	*/
	readonly graceDecision: GraceDecision | undefined;
	/**
	Attach the path to the run root selected at negotiation while the
	materialised generation is still protected by the gate. `undefined` means
	that the push selected no run root.
	*/
	readonly attachRootName: RootName | undefined;
	/**
	Return false to report `gone` without charging. This runs inside the flush
	gate and must stay synchronous so no event can change the row between this
	check and the generation fence.
	*/
	readonly isStillSettleable?: () => boolean;
	/**
	Replace a committed row whose NAR the caller found missing. The flush
	charges `generation` while that row stays, and only a charge that succeeds
	replaces it, in the same gate and transaction.
	*/
	readonly replacement?: NarInfoReplacement;
}

type NarInfoRow = typeof schema.narInfos.$inferSelect;

/**
The planned replacement of a path's committed row by an upload of another
NAR. `row` is the upload's row at a generation that no other commit of the
path can take. The charge of that generation cannot reach D1 after
`chargeDeadline`. `removeLost` removes the cleanup that the plan queued for
the generation, removes `lost` and queues its cleanup, all in the given
transaction. It returns false, and writes nothing, when the path's row has
changed or the cleanup is no longer queued.
*/
export interface NarInfoReplacement {
	readonly lost: NarInfoRow;
	readonly row: typeof schema.narInfos.$inferInsert & {
		readonly generation: NarInfoGeneration;
		readonly sigsJson: string;
	};
	readonly chargeDeadline: IsoTimestamp;
	readonly removeLost: (handle: SchemaWriter) => boolean;
}

/**
The inputs of {@link CommitPipelineService.planReplacement}.
`recoveryDeadline` is the upload's recovery deadline, which the charge
statements enforce with D1's clock. `queueCleanup` records the cleanup of
the planned generation in the plan's transaction.
*/
export interface ReplacementPlanInput {
	readonly retentionEpoch: number;
	readonly recoveryDeadline: IsoTimestamp | undefined;
	readonly isStillOwned: () => boolean;
	readonly queueCleanup: (
		handle: SchemaWriter,
		row: NarInfoReplacement['row'],
		chargeDeadline: IsoTimestamp
	) => void;
}

// An upload without a recovery deadline gets a deadline for its replacement
// charge, so that the cleanup of the planned generation runs after any charge
// can reach D1.
const replacementChargeWindowMs = 60 * 60 * 1000;

export type BatchedMaterialiseOutcome =
	| MaterialiseOutcome
	| { readonly kind: 'gone' }
	// The invocation's allowance cannot cover this request, or the charge batch
	// refused it because the probed object version can no longer be referenced.
	// The caller leaves the upload pending so a later verification pass can
	// complete the commit.
	| { readonly kind: 'deferred' };

type ChargeOutcome =
	| { readonly kind: 'charged' }
	| { readonly kind: 'object-changed' }
	| { readonly kind: 'over-quota' }
	| {
			readonly kind: 'tenant-inactive';
			readonly tenantStatus: TenantStatus | undefined;
	  };

type BatchChargeOutcome =
	| Extract<ChargeOutcome, { kind: 'tenant-inactive' }>
	| { readonly kind: 'charged'; readonly isReferenced: readonly boolean[] }
	| { readonly kind: 'retry-individually' };

interface PendingMaterialise {
	readonly request: MaterialiseRequest;
	readonly resolve: (outcome: BatchedMaterialiseOutcome) => void;
	readonly reject: (error: unknown) => void;
}

// A failed combined charge batch falls back to one D1 batch per item.
// Reserve one call per item, the combined attempt, and the account read.
const subrequestsPerMaterialise = 1;
const materialiseFlushOverheadSubrequests = 2;

// A flush handles at most this many requests to stay below D1's parameter
// limit. The remaining subrequest slice can reduce the batch further.
const materialiseFlushCap = 32;

// Bound winner re-resolution so repeated recommits cannot pin one request.
const concedeAttemptLimit = 3;

class MaterialiseFlushOutcomeMissingError extends Error {
	constructor() {
		super('materialise flush produced no outcome for a request');
		this.name = 'MaterialiseFlushOutcomeMissingError';
	}
}

/**
Facts read before materialisation enters the input gate. The gate rechecks
the generation and offboarding state, and the charge batch makes the final
tenant-status and quota decisions. Callers recover from stale ownership in
the same way as a concurrent deletion.
*/
export interface MaterialisationProbe {
	readonly blob: CanonicalBlobFacts | undefined;
	readonly isCanonicalPresent: boolean;
	readonly isOwned: boolean;
}

export interface PrefetchedMaterialisationFacts {
	readonly blob: CanonicalBlobFacts | undefined;
	readonly isOwned: boolean;
}

export interface PrefetchedCommitFacts {
	readonly materialisation: PrefetchedMaterialisationFacts;
	readonly reuseReferences: readonly ReusableReference[];
}

const chargedReferenceRowsSchema = z.array(
	z.object({ narHash: nixSha256HashSchema })
);

/**
Whether a stored `references_json` is the set that `expected` lists, as JSON from
`referenceSet`. A list that cannot be parsed is not the set.
*/
function isStoredReferenceSet(stored: string, expected: string): boolean {
	let json: unknown;

	try {
		json = JSON.parse(stored);
	} catch {
		return false;
	}

	const references = storedReferencesSchema.safeParse(json);

	return (
		references.success &&
		JSON.stringify(referenceSet(references.data)) === expected
	);
}

/**
The build-input columns of a narinfo row that a publication with `metadata`
creates. Metadata without build inputs leaves both columns null.
*/
function buildInputColumns(
	metadata: UploadPathNegotiation
): Pick<
	typeof schema.narInfos.$inferInsert,
	'buildInputsJson' | 'buildInputsVersion'
> {
	if (metadata.buildInputs === undefined) {
		return {};
	}

	return {
		buildInputsJson: JSON.stringify(referenceSet(metadata.buildInputs)),
		buildInputsVersion: metadata.buildInputsVersion
	};
}

function settledOutcome(
	charged: ChargeOutcome,
	narInfo: NarInfo
): BatchedMaterialiseOutcome {
	switch (charged.kind) {
		case 'charged': {
			return { kind: 'materialised', narInfo };
		}
		case 'object-changed': {
			return { kind: 'deferred' };
		}
		case 'over-quota':
		case 'tenant-inactive': {
			return charged;
		}
	}
}

function isOverQuota(
	account: TenantAccount,
	isOwned: boolean,
	fileSize: number
): boolean {
	if (isOwned || account.quotaBytes === null) {
		return false;
	}

	return (
		(account.bytes ?? 0) + (account.casBytes ?? 0) + fileSize >
		account.quotaBytes
	);
}

export class CommitPipelineService {
	// A pending row is durable before this timestamp is set, so one recent queue
	// request covers later deferrals until verification takes its snapshot. Use a
	// timestamp rather than a boolean so a lost request cannot suppress retries.
	private verifyRequestedAt: number | undefined;

	private readonly materialiseQueue: PendingMaterialise[] = [];
	private materialiseDrain: Promise<void> | undefined;
	private readonly reservationCharges = new ReservationCharges();

	// Counts the commits of each upload that are running in this instance. A
	// client can resend a commit while the first one still runs.
	private readonly runningCommits = new Map<UploadId, number>();
	readonly #context: ServerContext;
	private readonly signingKeysService: SigningKeysService;
	readonly #uploadState: UploadStateService;
	readonly #narInfoObjects: NarInfoObjectsService;
	readonly #retention: RetentionService;
	readonly #attestations: AttestationsService;

	constructor(
		context: ServerContext,
		signingKeysService: SigningKeysService,
		uploadState: UploadStateService,
		narInfoObjects: NarInfoObjectsService,
		retention: RetentionService,
		attestations: AttestationsService
	) {
		this.#context = context;
		this.signingKeysService = signingKeysService;
		this.#uploadState = uploadState;
		this.#narInfoObjects = narInfoObjects;
		this.#retention = retention;
		this.#attestations = attestations;
	}

	// Read the session ID at notification time so a reconnect receives the
	// verdict. Exclude the committing session because it receives the result as
	// the response to its commit frame.
	private notifyUploadWaiters(
		uploadId: UploadId,
		excludeSessionId: SessionId | null | undefined,
		status: 'committed' | 'already-present'
	): void {
		const row = this.#context.db
			.select({
				id: schema.pendingUploads.id,
				sessionId: schema.pendingUploads.sessionId,
				cacheId: schema.pendingUploads.cacheId,
				metadataJson: schema.pendingUploads.metadataJson,
				graceDecisionJson: schema.pendingUploads.graceDecisionJson
			})
			.from(schema.pendingUploads)
			.where(eq(schema.pendingUploads.id, uploadId))
			.get();
		const sessionId = row?.sessionId;

		if (
			row === undefined ||
			sessionId === undefined ||
			sessionId === null ||
			sessionId === excludeSessionId
		) {
			return;
		}

		sendUploadVerdict(
			this.#context,
			sessionId,
			row,
			status === 'committed' ? 'servable' : 'absent'
		);
	}

	// A declaration is written once. A verification pass may already have claimed
	// the upload with the first declaration, so a later commit cannot replace it.
	private requireSameDeclaration(
		pending: PendingUploadRow,
		blob: CommitBlobDeclaration
	): void {
		if (
			pending.declaredFileHash !== null &&
			(pending.declaredFileHash !== blob.fileHash ||
				pending.declaredFileSize !== blob.fileSize)
		) {
			throw new BlobDeclarationConflictError(pending.id);
		}
	}

	// Extends the pending row for the commit and stores the commit's blob
	// declaration, in one statement. The caller must have read `pending` in the
	// same synchronous turn. An admitted publication already has both the expiry
	// and the declaration, so its row is not written.
	private renewPendingUpload(
		pending: PendingUploadRow,
		blob: CommitBlobDeclaration | undefined
	): void {
		const expiresAt = isoTimestamp(
			new Date(pending.recoveryDeadline ?? Date.now() + 15 * 60 * 1000)
		);
		const declaration =
			blob !== undefined && pending.declaredFileHash === null
				? { declaredFileHash: blob.fileHash, declaredFileSize: blob.fileSize }
				: undefined;

		if (
			declaration === undefined &&
			pending.acceptedExpiresAt !== null &&
			pending.expiresAt === expiresAt
		) {
			return;
		}

		this.#context.db
			.update(schema.pendingUploads)
			.set({
				...declaration,
				acceptedExpiresAt: pending.acceptedExpiresAt ?? pending.expiresAt,
				expiresAt
			})
			.where(eq(schema.pendingUploads.id, pending.id))
			.run();
	}

	private async commitReusedBlob(
		logger: Logger,
		cache: ResolvedCache,
		uploadId: UploadId,
		metadata: UploadPathNegotiation,
		retentionEpoch: number,
		graceDecision: GraceDecision | undefined,
		attachRootName: RootName | undefined,
		probe: MaterialisationProbe,
		committingSessionId: SessionId | undefined,
		isProbeFromPrefetch: boolean
	): Promise<CommitOutcome> {
		const canonicalKey = narObjectKey(metadata.narHash);
		const reserved = await this.reserveNarInfoRow(
			cache,
			metadata,
			retentionEpoch
		);

		if (reserved.kind === 'cache-removed') {
			return this.refuseRemovedCache(
				logger,
				cache,
				uploadId,
				committingSessionId
			);
		}

		if (reserved.kind === 'lost') {
			return this.concedeToWinner(
				logger,
				cache,
				uploadId,
				metadata,
				canonicalKey,
				graceDecision,
				attachRootName,
				committingSessionId
			);
		}

		// `mine` includes a replay of this upload. Reuse its generation; conceding
		// would incorrectly treat this upload as a competing winner.
		const generation = reserved.generation;

		let outcome = await this.materialiseBatched(logger, {
			uploadId,
			cache,
			metadata,
			generation,
			probe,
			mustOwnBlob: true,
			graceDecision,
			attachRootName
		});

		// A sibling in the same batch may have established ownership after the
		// prefetch. Re-probe once before treating this result as over quota.
		if (isProbeFromPrefetch && outcome.kind === 'over-quota') {
			const freshProbe = await this.probeMaterialisation(metadata);
			outcome = await this.materialiseBatched(logger, {
				uploadId,
				cache,
				metadata,
				generation,
				probe: freshProbe,
				mustOwnBlob: true,
				graceDecision,
				attachRootName
			});
		}

		if (outcome.kind === 'deferred') {
			this.#uploadState.markUploadPending(uploadId);

			return {
				kind: 'deferred',
				storePathHash: metadata.storePathHash,
				narHash: metadata.narHash,
				...(graceDecision?.reportsGrace === true && {
					grace: capturedGraceFact(graceDecision)
				})
			};
		}

		if (outcome.kind === 'materialised') {
			// Publish the narinfo object before clearing the saga marker. A crash
			// between those operations must leave the commit available for recovery.
			await this.#narInfoObjects.publishNarInfoObject(
				cache,
				metadata.storePathHash,
				generation,
				metadata.narHash,
				outcome.narInfo
			);
			await this.#attestations.queueInheritance(
				cache,
				metadata.storePathHash,
				generation,
				metadata.narHash,
				uploadId
			);

			const status = await this.publicationStatus(
				cache,
				uploadId,
				metadata,
				generation
			);
			this.notifyUploadWaiters(uploadId, committingSessionId, status);
			await this.#uploadState.clearPendingUpload(uploadId, {
				logger,
				outcome: 'servable'
			});

			return {
				kind: 'settled',
				response: {
					storePathHash: metadata.storePathHash,
					narHash: metadata.narHash,
					status
				},
				...(graceDecision?.reportsGrace === true && {
					grace:
						outcome.graceRetainUntil === undefined
							? {}
							: { retainUntil: outcome.graceRetainUntil }
				})
			};
		}

		if (outcome.kind === 'superseded') {
			return this.concedeToWinner(
				logger,
				cache,
				uploadId,
				metadata,
				canonicalKey,
				graceDecision,
				attachRootName,
				committingSessionId
			);
		}

		if (outcome.kind === 'tenant-inactive') {
			// The tenant can be resumed, so another started commit of the
			// reservation can still complete it.
			const read = await this.readReservation(cache, metadata, generation);
			const release = await this.#context.criticalSection(() =>
				this.releaseReservation({
					uploadId,
					cache,
					path: metadata,
					generation,
					reason: 'failed-upload',
					read
				})
			);
			if (release === 'stale-read') {
				return this.deferToVerification(uploadId, metadata, graceDecision);
			}
			await this.#uploadState.clearPendingUpload(uploadId, {
				logger,
				outcome: 'absent'
			});

			throw new TenantWritesStoppedError(
				this.#context.requireTenant(),
				outcome.tenantStatus
			);
		}

		// The probe can report a missing canonical NAR after another saga has already
		// committed this generation. Check the current generation before reclaiming
		// it, and apply grace and root retention before releasing the same gate.
		const confirmed = await this.releaseFailedReservation(
			cache,
			uploadId,
			metadata,
			generation,
			graceDecision,
			attachRootName
		);

		if (confirmed === 'stale-read') {
			return this.deferToVerification(uploadId, metadata, graceDecision);
		}

		if (confirmed !== undefined) {
			await this.#attestations.queueInheritance(
				cache,
				metadata.storePathHash,
				generation,
				metadata.narHash,
				uploadId
			);
			const status = await this.publicationStatus(
				cache,
				uploadId,
				metadata,
				generation
			);
			this.notifyUploadWaiters(uploadId, committingSessionId, status);
			await this.#uploadState.clearPendingUpload(uploadId, {
				logger,
				outcome: 'servable'
			});

			return {
				kind: 'settled',
				response: {
					storePathHash: metadata.storePathHash,
					narHash: metadata.narHash,
					status
				},
				...(graceDecision?.reportsGrace === true && {
					grace: confirmed.matched ? confirmed.fact : {}
				})
			};
		}

		await this.#uploadState.clearPendingUpload(uploadId, {
			logger,
			outcome: 'absent'
		});

		if (outcome.kind === 'over-quota') {
			throw new QuotaExceededError(this.#context.requireTenant());
		}
		throw new UploadedObjectNotFoundError(canonicalKey);
	}

	// This read is advisory. The charge batch rechecks tenant status and quota
	// after any await; a missing tenant fails closed there.
	private async tenantAccount(
		tenant: TenantId
	): Promise<TenantAccount | undefined> {
		return this.#context.d1
			.select({
				status: d1Schema.tenant.status,
				usageTenant: d1Schema.tenantUsage.tenant,
				bytes: d1Schema.tenantUsage.bytes,
				casBytes: d1Schema.tenantUsage.casBytes,
				quotaBytes: d1Schema.tenantUsage.quotaBytes
			})
			.from(d1Schema.tenant)
			.leftJoin(
				d1Schema.tenantUsage,
				eq(d1Schema.tenantUsage.tenant, d1Schema.tenant.id)
			)
			.where(eq(d1Schema.tenant.id, tenant))
			.get();
	}

	// Only an unexpired upload can keep a competing reservation alive. Otherwise
	// a retry must reclaim the abandoned row instead of waiting for verification.
	private hasLiveRival(
		cache: ResolvedCache,
		narHash: NixSha256HashString,
		uploadId: UploadId,
		nowIso: IsoTimestamp
	): boolean {
		const awaitingVerdict = or(
			isNull(schema.pendingUploads.verdict),
			or(
				eq(schema.pendingUploads.verdict, 'committing'),
				eq(schema.pendingUploads.verdict, 'pending')
			)
		);
		const rivalFilter = and(
			eq(schema.pendingUploads.cacheId, cache.id),
			eq(schema.pendingUploads.narHash, narHash),
			ne(schema.pendingUploads.id, uploadId),
			gte(schema.pendingUploads.expiresAt, nowIso),
			awaitingVerdict
		);
		const rival = this.#context.db
			.select({ id: schema.pendingUploads.id })
			.from(schema.pendingUploads)
			.where(rivalFilter)
			.get();

		return rival !== undefined;
	}

	// Whether a commit that finds an uncommitted reservation of its path waits
	// for verification. It waits while a live upload or another started commit
	// shares the reservation. Otherwise no upload can complete the reservation,
	// and the commit reclaims it so retries do not wait for the periodic
	// recovery scan. A started commit past its expiry still shares the
	// reservation.
	private async defersToReservation(
		uploadId: UploadId,
		cache: ResolvedCache,
		row: typeof schema.narInfos.$inferSelect,
		nowIso: IsoTimestamp
	): Promise<boolean> {
		if (this.hasLiveRival(cache, row.narHash, uploadId, nowIso)) {
			this.#uploadState.markUploadPending(uploadId);
			return true;
		}
		const read = await this.readReservation(cache, row, row.generation);
		const release = await this.#context.criticalSection(() =>
			this.releaseReservation({
				uploadId,
				cache,
				path: row,
				generation: row.generation,
				reason: 'abandoned-reservation',
				read
			})
		);
		if (release !== 'shared' && release !== 'stale-read') {
			return false;
		}
		this.#uploadState.markUploadPending(uploadId);
		return true;
	}

	// A release read can go stale when a commit of the reservation is charged
	// after it. The upload keeps its pending row, and verification decides its
	// outcome with a new read.
	private deferToVerification(
		uploadId: UploadId,
		metadata: UploadPathNegotiation,
		graceDecision: GraceDecision | undefined
	): CommitOutcome {
		this.#uploadState.markUploadPending(uploadId);
		return {
			kind: 'deferred',
			storePathHash: metadata.storePathHash,
			narHash: metadata.narHash,
			...(graceDecision?.reportsGrace === true && {
				grace: capturedGraceFact(graceDecision)
			})
		};
	}

	// Confirms grace for a committed row when Nix can fetch it, and returns
	// undefined when Nix cannot. The availability read repairs a missing narinfo
	// object when the row's NAR is present. Demotion can delete the object during
	// that read without changing the row, so the path is watched for demotion
	// until grace is confirmed.
	private async confirmServedGrace(
		cache: ResolvedCache,
		row: typeof schema.narInfos.$inferSelect,
		graceDecision: GraceDecision | undefined
	): Promise<ConfirmedGrace | undefined> {
		return this.#context.narInfoDemotions.watching(
			cache.id,
			[row.storePathHash],
			async (demotions) => {
				if (
					!(await this.servesGeneration(cache, row, row.generation)) ||
					demotions.wasDemoted(row.storePathHash)
				) {
					return;
				}

				return confirmGrace(
					this.#context,
					this.#retention,
					cache,
					row.storePathHash,
					row.generation,
					row.narHash,
					graceDecision
				);
			}
		);
	}

	// Releases the reservation of an upload whose materialisation failed. When a
	// commit of the generation was charged and Nix can fetch the path, the
	// upload's grace and root decisions apply to that generation. The charge
	// read cannot show whether the NAR is still present, so the path's
	// availability is read as well. Demotion deletes the narinfo object without
	// changing the row, so the path is watched for demotion from the
	// availability read until the gate decides. Returns undefined when the upload
	// fails, and `stale-read` when a later pass must decide.
	private async releaseFailedReservation(
		cache: ResolvedCache,
		uploadId: UploadId,
		metadata: UploadPathNegotiation,
		generation: NarInfoGeneration,
		graceDecision: GraceDecision | undefined,
		attachRootName: RootName | undefined
	): Promise<ConfirmedGrace | 'stale-read' | undefined> {
		return this.#context.narInfoDemotions.watching(
			cache.id,
			[metadata.storePathHash],
			async (demotions) => {
				const read = await this.readReservation(cache, metadata, generation);
				const isServed =
					read.isCharged &&
					(await this.servesGeneration(cache, metadata, generation));

				return this.#context.criticalSection(async () => {
					const reclaim = await this.releaseReservation({
						uploadId,
						cache,
						path: metadata,
						generation,
						reason: 'failed-upload',
						read
					});

					if (reclaim === 'stale-read') {
						return reclaim;
					}
					if (reclaim !== 'committed-current') {
						return;
					}
					// The upload fails, so it stops sharing the charged reservation, as it
					// does when `releaseReservation` decides the failure.
					if (!isServed || demotions.wasDemoted(metadata.storePathHash)) {
						this.#uploadState.releaseStartedCommit(uploadId);
						return;
					}

					// This upload's captured retention decisions have not run. Apply them
					// while the winning generation is still protected by the identity
					// check.
					this.attachRootTarget(
						cache,
						attachRootName,
						metadata.storePathHash,
						metadata.storePath,
						graceDecision?.retentionEpoch ?? 0
					);

					return confirmGrace(
						this.#context,
						this.#retention,
						cache,
						metadata.storePathHash,
						generation,
						metadata.narHash,
						graceDecision
					);
				});
			}
		);
	}

	// Nix signatures cover the uncompressed NAR identity, not its compressed
	// encoding. The compressed file hash and size are therefore unnecessary here.
	private async narInfoSignatures(metadata: UploadPathNegotiation): Promise<{
		readonly sigsJson: string;
		readonly signatureGeneration: SigningKeyGeneration;
	}> {
		const signingKeys = await this.signingKeysService.signingKeys();
		const fingerprint = narFingerprint(
			new StorePath(metadata.storePath),
			metadata.narHash,
			metadata.narSize,
			metadata.references
		);
		const signatures = await Promise.all(
			signingKeys.map((key) =>
				signNixFingerprint(key.privateJwk, fingerprint, key.publicKey.name)
			)
		);
		return {
			sigsJson: JSON.stringify(signatures.map((signature) => signature.value)),
			signatureGeneration: signingKeyGenerationSchema.parse(
				Math.max(0, ...signingKeys.map((key) => key.generation))
			)
		};
	}

	private nextGeneration(
		handle: SchemaWriter,
		cache: ResolvedCache,
		storePathHash: StorePathHash
	): NarInfoGeneration {
		const seq = handle
			.select({ next: schema.generationSeq.nextGeneration })
			.from(schema.generationSeq)
			.where(
				and(
					cacheIdentityCondition(
						schema.generationSeq.cacheKind,
						schema.generationSeq.cacheName,
						cache.scope
					),
					eq(schema.generationSeq.storePathHash, storePathHash)
				)
			)
			.get();
		return seq?.next ?? narInfoGenerationSchema.parse(0);
	}

	// Moves the path's generation sequence past `generation`.
	private advanceGeneration(
		handle: SchemaWriter,
		cache: ResolvedCache,
		storePathHash: StorePathHash,
		generation: NarInfoGeneration
	): void {
		const nextGeneration = narInfoGenerationSchema.parse(generation + 1);
		const sequence = handle.insert(schema.generationSeq).values({
			...cacheIdentityColumns(cache.scope),
			storePathHash,
			nextGeneration
		});

		// Each cache kind has its own partial unique index, so name the matching
		// conflict target.
		if (cache.scope.kind === 'default') {
			sequence
				.onConflictDoUpdate({
					target: schema.generationSeq.storePathHash,
					targetWhere: sql`${schema.generationSeq.cacheKind} = 'default'`,
					set: { nextGeneration }
				})
				.run();
			return;
		}

		sequence
			.onConflictDoUpdate({
				target: [
					schema.generationSeq.cacheName,
					schema.generationSeq.storePathHash
				],
				targetWhere: sql`${schema.generationSeq.cacheKind} = 'named'`,
				set: { nextGeneration }
			})
			.run();
	}

	private async ownsHash(
		tenant: TenantId,
		narHash: NixSha256HashString
	): Promise<boolean> {
		const owned = await this.#context.d1
			.select({ narHash: d1Schema.tenantBlob.narHash })
			.from(d1Schema.tenantBlob)
			.where(
				and(
					eq(d1Schema.tenantBlob.tenant, tenant),
					eq(d1Schema.tenantBlob.narHash, narHash)
				)
			)
			.get();

		return owned !== undefined;
	}

	private async canonicalBlobFacts(
		narHashes: readonly NixSha256HashString[]
	): Promise<Map<NixSha256HashString, CanonicalBlobFacts>> {
		const pages = await batchNonEmpty(
			this.#context.d1,
			jsonValueLists(narHashes).map((list) =>
				this.#context.d1
					.select({
						narHash: d1Schema.blobState.narHash,
						fileHash: d1Schema.blobState.fileHash,
						fileSize: d1Schema.blobState.fileSize,
						compression: d1Schema.blobState.compression,
						incarnation: d1Schema.blobState.incarnation
					})
					.from(d1Schema.blobState)
					.where(
						and(
							inArray(d1Schema.blobState.narHash, list),
							this.currentStateRow()
						)
					)
			)
		);

		return new Map(
			pages.flat().map((row) => [
				row.narHash,
				{
					fileHash: row.fileHash,
					fileSize: row.fileSize,
					compression: row.compression,
					incarnation: row.incarnation
				}
			])
		);
	}

	// A state row that the registry contradicts belongs to a retired object
	// version, which a new reference must not use.
	private currentStateRow() {
		return registryAllowsIncarnation(
			this.#context.d1,
			'nar',
			d1Schema.blobState.narHash,
			d1Schema.blobState.incarnation
		);
	}

	private ownedNarHashSelect(
		tenant: TenantId,
		narHashes: JsonValueList<NixSha256HashString>
	) {
		return this.#context.d1
			.select({ narHash: d1Schema.tenantBlob.narHash })
			.from(d1Schema.tenantBlob)
			.where(
				and(
					eq(d1Schema.tenantBlob.tenant, tenant),
					inArray(d1Schema.tenantBlob.narHash, narHashes)
				)
			);
	}

	// Keep the usage updates, reference and ownership inserts, and reaper disarm
	// in one batch. Their predicates make a replay idempotent and refuse every
	// write unless the tenant is still active and has a usage row, and unless
	// the probed object version can still be referenced. The first edge
	// also fixes the publisher: local finalisation can stop after D1 commits, so
	// recording the identity later would let a retry change the publishing run.
	// The inserts need the usage-row predicate as much as the updates do: without
	// it they would store an edge that the updates never charged.
	private chargeStatements(
		tenant: TenantId,
		charge: MaterialisationCharge,
		now: IsoTimestamp
	): BatchItem<'sqlite'>[] {
		const { cache, metadata, generation, blob, publication } = charge;
		const usageRowPresent = exists(
			this.#context.d1
				.select({ one: sql`1` })
				.from(d1Schema.tenantUsage)
				.where(eq(d1Schema.tenantUsage.tenant, tenant))
		);
		const chargeableTenantFilter = and(
			charge.recoveryDeadline === undefined
				? undefined
				: sql`strftime('%Y-%m-%dT%H:%M:%fZ', 'now') < ${charge.recoveryDeadline}`,
			eq(d1Schema.tenant.id, tenant),
			eq(d1Schema.tenant.status, 'active'),
			usageRowPresent
		);
		const tenantChargeable = exists(
			this.#context.d1
				.select({ one: d1Schema.tenant.id })
				.from(d1Schema.tenant)
				.where(chargeableTenantFilter)
		);
		const edgeFilter = and(
			eq(d1Schema.blobReference.tenant, tenant),
			cacheIdentityCondition(
				d1Schema.blobReference.cacheKind,
				d1Schema.blobReference.cacheName,
				cache.scope
			),
			eq(d1Schema.blobReference.storePathHash, metadata.storePathHash),
			eq(d1Schema.blobReference.generation, generation)
		);
		const edgeMissing = notExists(
			this.#context.d1
				.select({ one: sql`1` })
				.from(d1Schema.blobReference)
				.where(edgeFilter)
		);
		const objectReferenceable = referenceableObjectVersion(this.#context.d1, {
			kind: 'nar',
			narHash: metadata.narHash,
			incarnation: blob.incarnation
		});
		const presenceFilter = and(
			eq(d1Schema.tenantBlob.tenant, tenant),
			eq(d1Schema.tenantBlob.narHash, metadata.narHash)
		);
		const presenceMissing = notExists(
			this.#context.d1
				.select({ one: sql`1` })
				.from(d1Schema.tenantBlob)
				.where(presenceFilter)
		);
		const creditNarInfoFilter = and(
			eq(d1Schema.tenantUsage.tenant, tenant),
			edgeMissing,
			tenantChargeable,
			objectReferenceable
		);
		const creditBytesFilter = and(
			eq(d1Schema.tenantUsage.tenant, tenant),
			presenceMissing,
			tenantChargeable,
			objectReferenceable
		);
		const graceClearFilter = and(
			eq(d1Schema.blobState.narHash, metadata.narHash),
			eq(d1Schema.blobState.incarnation, blob.incarnation),
			isNotNull(d1Schema.blobState.deleteAfter),
			tenantChargeable,
			objectReferenceable
		);
		const cacheIdentity = cacheIdentityColumns(cache.scope);

		return [
			this.#context.d1
				.update(d1Schema.tenantUsage)
				.set({
					narinfos: sql`${d1Schema.tenantUsage.narinfos} + 1`,
					updatedAt: now
				})
				.where(creditNarInfoFilter),
			this.#context.d1
				.update(d1Schema.tenantUsage)
				.set({
					bytes: sql`${d1Schema.tenantUsage.bytes} + ${blob.fileSize}`,
					blobs: sql`${d1Schema.tenantUsage.blobs} + 1`,
					updatedAt: now
				})
				.where(creditBytesFilter),
			this.#context.d1
				.insert(d1Schema.publication)
				.select((qb) =>
					qb
						.select({
							tenant: sql<TenantId>`${tenant}`.as('tenant'),
							cacheKind: sql<
								typeof cacheIdentity.cacheKind
							>`${cacheIdentity.cacheKind}`.as('cache_kind'),
							cacheName: sql<
								typeof cacheIdentity.cacheName
							>`${cacheIdentity.cacheName}`.as('cache_name'),
							storePathHash: sql<StorePathHash>`${metadata.storePathHash}`.as(
								'store_path_hash'
							),
							generation: sql<number>`${generation}`.as('generation'),
							narHash: sql<NixSha256HashString>`${metadata.narHash}`.as(
								'nar_hash'
							),
							uploadId: sql`${publication.uploadId ?? sql`null`}`.as(
								'upload_id'
							),
							cacheGeneration: currentCacheGeneration(tenant, cache.scope).as(
								'cache_generation'
							)
						})
						.from(d1Schema.tenant)
						.where(
							and(chargeableTenantFilter, edgeMissing, objectReferenceable)
						)
				)
				.onConflictDoNothing(),
			this.#context.d1
				.insert(d1Schema.blobReference)
				.select((qb) =>
					qb
						.select({
							tenant: sql<TenantId>`${tenant}`.as('tenant'),
							cacheKind: sql<
								typeof cacheIdentity.cacheKind
							>`${cacheIdentity.cacheKind}`.as('cache_kind'),
							cacheName: sql<
								typeof cacheIdentity.cacheName
							>`${cacheIdentity.cacheName}`.as('cache_name'),
							storePathHash: sql<StorePathHash>`${metadata.storePathHash}`.as(
								'store_path_hash'
							),
							generation: sql<number>`${generation}`.as('generation'),
							narHash: sql<NixSha256HashString>`${metadata.narHash}`.as(
								'nar_hash'
							),
							readable: pathReferenceReadability(
								tenant,
								cache.scope,
								metadata.storePathHash,
								generation
							).as('readable'),
							cacheGeneration: currentCacheGeneration(tenant, cache.scope).as(
								'cache_generation'
							)
						})
						.from(d1Schema.tenant)
						.where(and(chargeableTenantFilter, objectReferenceable))
				)
				.onConflictDoNothing(),
			this.#context.d1
				.insert(d1Schema.tenantBlob)
				.select((qb) =>
					qb
						.select({
							tenant: sql<TenantId>`${tenant}`.as('tenant'),
							narHash: sql<NixSha256HashString>`${metadata.narHash}`.as(
								'nar_hash'
							),
							fileSize: sql<number>`${blob.fileSize}`.as('file_size')
						})
						.from(d1Schema.tenant)
						.where(and(chargeableTenantFilter, objectReferenceable))
				)
				.onConflictDoNothing(),
			this.#context.d1
				.update(d1Schema.blobState)
				.set({ deleteAfter: sql`null` })
				.where(graceClearFilter)
		];
	}

	// A refused entry writes nothing, and neither does a replay. The reference
	// exists after a charge or a replay and is missing after a refusal, so this
	// read follows the entry's writes and tells them apart.
	private chargedReferenceSelect(
		tenant: TenantId,
		charge: MaterialisationCharge
	) {
		const { cache, metadata, generation } = charge;

		return this.#context.d1
			.select({ narHash: d1Schema.blobReference.narHash })
			.from(d1Schema.blobReference)
			.where(
				and(
					eq(d1Schema.blobReference.tenant, tenant),
					cacheIdentityCondition(
						d1Schema.blobReference.cacheKind,
						d1Schema.blobReference.cacheName,
						cache.scope
					),
					eq(d1Schema.blobReference.storePathHash, metadata.storePathHash),
					eq(d1Schema.blobReference.generation, generation),
					eq(d1Schema.blobReference.narHash, metadata.narHash)
				)
			);
	}

	// The leading read of a charge batch: the status the statements are gated
	// on, and whether the usage row they require exists. It selects no counter
	// column. `verify-fault-isolation.workers.test.ts` matches this statement's
	// SQL prefix to fail the in-gate read alone, and the prefix differs from
	// the advisory account read only after the second column.
	private tenantChargeGateSelect(tenant: TenantId) {
		return this.#context.d1
			.select({
				status: d1Schema.tenant.status,
				usageTenant: d1Schema.tenantUsage.tenant
			})
			.from(d1Schema.tenant)
			.leftJoin(
				d1Schema.tenantUsage,
				eq(d1Schema.tenantUsage.tenant, d1Schema.tenant.id)
			)
			.where(eq(d1Schema.tenant.id, tenant));
	}

	// Status keeps precedence: a tenant that is not active is reported as
	// inactive, not as unmetered.
	private refuseUnmeteredTenant(
		tenant: TenantId,
		gate: ChargeGateRow | undefined
	): void {
		if (gate?.status === 'active' && gate.usageTenant === null) {
			throw new TenantUsageMissingError(tenant);
		}
	}

	private async runChargeBatch(
		tenant: TenantId,
		charges: readonly MaterialisationCharge[],
		now: IsoTimestamp
	): Promise<ChargeBatchResult> {
		const references = charges.map((charge) =>
			this.chargedReferenceSelect(tenant, charge)
		);
		const record = () => {
			for (const charge of charges) {
				this.reservationCharges.record({
					cacheId: charge.cache.id,
					storePathHash: charge.metadata.storePathHash,
					generation: charge.generation
				});
			}
		};
		let results;
		try {
			results = await this.#context.d1.batch([
				this.tenantChargeGateSelect(tenant),
				...charges.flatMap((charge) =>
					this.chargeStatements(tenant, charge, now)
				),
				...references
			]);
		} catch (error) {
			// A batch that outlasts its bound can still reach D1.
			const timeout = knownServerError(error);

			if (
				timeout instanceof SubrequestTimeoutError &&
				timeout.abandoned !== undefined
			) {
				void timeout.abandoned.finally(record);
			}
			throw error;
		} finally {
			record();
		}
		const [gate, ...rest] = results;

		return {
			gate: gate.at(0),
			isReferenced: rest
				.slice(rest.length - references.length)
				.map((rows) => chargedReferenceRowsSchema.parse(rows).length > 0)
		};
	}

	// The database quota check rolls back the whole charge batch, so an edge
	// cannot be recorded without its corresponding usage charge.
	private async reserveEdgeAndCharge(
		tenant: TenantId,
		charge: MaterialisationCharge
	): Promise<ChargeOutcome> {
		await new PathReadAuthorityService(this.#context).requireWritable();

		const { metadata, blob } = charge;
		const now = isoTimestamp(new Date());

		let charged: ChargeBatchResult;

		try {
			charged = await this.runChargeBatch(tenant, [charge], now);
		} catch (error) {
			// Concurrent commits can both pass the advisory quota check. Re-read
			// after a failed charge to distinguish that race from a storage fault.
			const account = await this.tenantAccount(tenant);
			const isOwned = await this.ownsHash(tenant, metadata.narHash);

			if (
				account !== undefined &&
				isOverQuota(account, isOwned, blob.fileSize)
			) {
				return { kind: 'over-quota' };
			}

			throw error;
		}

		if (charged.gate?.status !== 'active') {
			return { kind: 'tenant-inactive', tenantStatus: charged.gate?.status };
		}

		this.refuseUnmeteredTenant(tenant, charged.gate);

		return {
			kind: charged.isReferenced.at(0) === true ? 'charged' : 'object-changed'
		};
	}

	// D1 executes these statements sequentially, so two requests for the same
	// hash charge the blob once. If one request exceeds quota, the batch rolls
	// back and the flush retries each request separately to isolate the failure.
	private async reserveEdgesAndCharge(
		tenant: TenantId,
		charges: readonly MaterialisationCharge[]
	): Promise<BatchChargeOutcome> {
		await new PathReadAuthorityService(this.#context).requireWritable();

		const now = isoTimestamp(new Date());

		let charged: ChargeBatchResult;

		try {
			charged = await this.runChargeBatch(tenant, charges, now);
		} catch {
			return { kind: 'retry-individually' };
		}

		if (charged.gate?.status !== 'active') {
			return { kind: 'tenant-inactive', tenantStatus: charged.gate?.status };
		}

		this.refuseUnmeteredTenant(tenant, charged.gate);

		return { kind: 'charged', isReferenced: charged.isReferenced };
	}

	// Do not postpone an existing future deadline when more work is deferred.
	// Once a stored deadline is due, start a new backstop cycle.
	private async armVerifyBackstop(now: number): Promise<void> {
		const storage = this.#context.ctx.storage;
		const dueAt = now + verifyBackstopDelayMs;
		const existing = await storage.get<number>(verifyBackstopKey);
		const effective =
			existing !== undefined && existing > now
				? Math.min(existing, dueAt)
				: dueAt;

		if (existing !== effective) {
			await storage.put(verifyBackstopKey, effective);
		}

		await armAlarmNoLaterThan(storage, effective);
	}

	private materialiseFence(
		request: MaterialiseRequest,
		account: TenantAccount | undefined
	):
		| {
				readonly outcome: Exclude<MaterialiseOutcome, { kind: 'materialised' }>;
		  }
		| { readonly narInfo: NarInfo; readonly blob: CanonicalBlobFacts } {
		const { cache, metadata, generation, probe } = request;

		// A tenant can stop accepting writes after the Worker admits this commit.
		// Recheck inside the gate so no new edge can land behind the offboarding
		// drain and keep a shared blob alive.
		if (this.#context.offboarding || account?.status !== 'active') {
			return {
				outcome: {
					kind: 'tenant-inactive',
					tenantStatus: this.#context.offboarding
						? 'offboarding'
						: account?.status
				}
			};
		}

		if (probe.blob === undefined || !probe.isCanonicalPresent) {
			return { outcome: { kind: 'blob-gone' } };
		}

		// Reuse depends on the tenant's existing ownership record. If deletion has
		// removed it and credited the bytes back, require a fresh upload.
		if (request.mustOwnBlob && !probe.isOwned) {
			return { outcome: { kind: 'blob-gone' } };
		}

		const row = this.#context.db
			.select()
			.from(schema.narInfos)
			.where(
				and(
					eq(schema.narInfos.cacheId, cache.id),
					eq(schema.narInfos.storePathHash, metadata.storePathHash)
				)
			)
			.get();

		// Fence on both generation and hash so a recommit cannot attach this edge
		// to a replacement narinfo row. A planned replacement charges its own
		// generation while the row that it replaces stays.
		const expected = request.replacement?.lost ?? {
			generation,
			narHash: metadata.narHash
		};
		if (
			row?.generation !== expected.generation ||
			row.narHash !== expected.narHash ||
			this.#context.cacheRepository.isRemoved(cache.id)
		) {
			return { outcome: { kind: 'superseded' } };
		}

		// Charge the canonical size. It can differ from the staged encoding size
		// used during negotiation; the charge batch checks quota again.
		if (isOverQuota(account, probe.isOwned, probe.blob.fileSize)) {
			return { outcome: { kind: 'over-quota' } };
		}

		return {
			narInfo: this.#narInfoObjects.buildNarInfo(
				request.replacement?.row ?? row,
				probe.blob
			),
			blob: probe.blob
		};
	}

	private async processMaterialiseFlushLocked(
		requests: readonly MaterialiseRequest[],
		account: TenantAccount | undefined
	): Promise<(BatchedMaterialiseOutcome | undefined)[]> {
		const outcomes: (BatchedMaterialiseOutcome | undefined)[] = Array.from({
			length: requests.length
		});
		const chargeable: {
			readonly index: number;
			readonly request: MaterialiseRequest;
			readonly narInfo: NarInfo;
			readonly blob: CanonicalBlobFacts;
			readonly publication: PublicationColumns;
		}[] = [];

		const replaced = new Set<string>();
		for (const [index, request] of requests.entries()) {
			if (
				request.isStillSettleable !== undefined &&
				!request.isStillSettleable()
			) {
				outcomes[index] = { kind: 'gone' };
				continue;
			}

			// Only one upload of a flush can replace a path's row.
			const replacedKey = `${String(request.cache.id)} ${request.metadata.storePathHash}`;
			if (request.replacement !== undefined && replaced.has(replacedKey)) {
				outcomes[index] = { kind: 'superseded' };
				continue;
			}
			if (request.replacement !== undefined) {
				replaced.add(replacedKey);
			}

			if (
				request.graceDecision?.recoveryDeadline !== undefined &&
				Date.parse(request.graceDecision.recoveryDeadline) <= Date.now()
			) {
				outcomes[index] = { kind: 'gone' };
				continue;
			}
			const fenced = this.materialiseFence(request, account);

			if ('outcome' in fenced) {
				outcomes[index] = fenced.outcome;
				continue;
			}

			chargeable.push({
				index,
				request,
				narInfo: fenced.narInfo,
				blob: fenced.blob,
				publication: { uploadId: request.uploadId }
			});
		}

		if (chargeable.length === 0) {
			return outcomes;
		}

		const tenant = this.#context.requireTenant();
		const charged = await this.reserveEdgesAndCharge(
			tenant,
			chargeable.map((charge) => ({
				cache: charge.request.cache,
				metadata: charge.request.metadata,
				generation: charge.request.generation,
				blob: charge.blob,
				publication: charge.publication,
				recoveryDeadline:
					charge.request.replacement?.chargeDeadline ??
					charge.request.graceDecision?.recoveryDeadline
			}))
		);

		if (charged.kind === 'retry-individually') {
			for (const charge of chargeable) {
				const single = await this.reserveEdgeAndCharge(tenant, {
					cache: charge.request.cache,
					metadata: charge.request.metadata,
					generation: charge.request.generation,
					blob: charge.blob,
					publication: charge.publication,
					recoveryDeadline:
						charge.request.replacement?.chargeDeadline ??
						charge.request.graceDecision?.recoveryDeadline
				});
				outcomes[charge.index] = settledOutcome(single, charge.narInfo);
			}
		} else if (charged.kind === 'charged') {
			for (const [position, charge] of chargeable.entries()) {
				outcomes[charge.index] =
					charged.isReferenced[position] === true
						? { kind: 'materialised', narInfo: charge.narInfo }
						: { kind: 'deferred' };
			}
		} else {
			for (const charge of chargeable) {
				outcomes[charge.index] = charged;
			}
		}

		for (const charge of chargeable) {
			const { replacement } = charge.request;
			if (
				replacement !== undefined &&
				outcomes[charge.index]?.kind === 'materialised' &&
				!this.replaceLostRow(replacement)
			) {
				outcomes[charge.index] = { kind: 'superseded' };
			}
		}

		this.applyCapturedGrace(requests, outcomes);
		this.applyRootAttach(requests, outcomes);

		return outcomes;
	}

	// Replaces the lost row with the upload's row in one transaction, after the
	// charge of the upload's generation succeeded.
	private replaceLostRow(replacement: NarInfoReplacement): boolean {
		return this.#context.db.transaction((tx) => {
			if (!replacement.removeLost(tx)) {
				return false;
			}
			tx.insert(schema.narInfos).values(replacement.row).run();
			return true;
		});
	}

	// Apply the negotiated grace decision before releasing the generation fence.
	// This prevents collection from observing a committed path without its
	// deadline. A zero duration still marks the cache as grace-managed.
	private applyCapturedGrace(
		requests: readonly MaterialiseRequest[],
		outcomes: (BatchedMaterialiseOutcome | undefined)[]
	): void {
		const settledAt = Date.now();
		const managedCaches = new Map<ResolvedCache['id'], ResolvedCache>();
		const extensions = new Map<
			string,
			{
				readonly cache: ResolvedCache;
				readonly retainUntil: IsoTimestamp;
				readonly entries: {
					readonly index: number;
					readonly hash: StorePathHash;
				}[];
			}
		>();

		for (const [index, request] of requests.entries()) {
			const outcome = outcomes[index];

			if (outcome?.kind !== 'materialised') {
				continue;
			}

			const graceSeconds = request.graceDecision?.graceSeconds;
			const close = new CacheClosureService(this.#context).firstClose(
				request.cache,
				request.graceDecision?.retentionEpoch ?? 0
			);

			if (graceSeconds === undefined && close === undefined) {
				continue;
			}

			managedCaches.set(request.cache.id, request.cache);

			if (graceSeconds === 0 && close === undefined) {
				continue;
			}

			const candidate =
				close?.graceUntil ?? hourlyDeadline(settledAt, graceSeconds ?? 0);
			const retainUntil =
				request.graceDecision?.publicationId === undefined
					? candidate
					: new PublicationStore(this.#context).graceDeadline(
							request.graceDecision.publicationId,
							candidate
						);
			const key = `${String(request.cache.id)} ${retainUntil}`;
			const group = extensions.get(key) ?? {
				cache: request.cache,
				retainUntil,
				entries: []
			};

			group.entries.push({ index, hash: request.metadata.storePathHash });
			extensions.set(key, group);
		}

		for (const cache of managedCaches.values()) {
			this.#retention.markCacheGraceManaged(cache);
		}

		for (const group of extensions.values()) {
			const hashes = group.entries.map((entry) => entry.hash);

			this.#retention.extendGraceDeadlines(
				group.cache,
				hashes,
				group.retainUntil
			);

			// The upsert is monotonic. Report the stored maximum, which may come
			// from an earlier grace decision or a root transition.
			const stored = storedGraceDeadlines(
				this.#context.db,
				group.cache,
				hashes
			);

			for (const entry of group.entries) {
				const outcome = outcomes[entry.index];
				const retainUntil = stored.get(entry.hash);

				if (retainUntil !== undefined && outcome?.kind === 'materialised') {
					outcomes[entry.index] = { ...outcome, graceRetainUntil: retainUntil };
				}
			}
		}
	}

	// Attach the negotiated run root before releasing the generation fence. A
	// replay is harmless because root targets are additive and idempotent. Do not
	// alter the root expiry or run a grace transition here. The insert is
	// chunked because one run can exceed the per-request root-write limit.
	private applyRootAttach(
		requests: readonly MaterialiseRequest[],
		outcomes: readonly (BatchedMaterialiseOutcome | undefined)[]
	): void {
		const byRoot = new Map<
			string,
			{
				readonly cache: ResolvedCache;
				readonly rootName: RootName;
				readonly targets: {
					readonly storePathHash: StorePathHash;
					readonly storePath: StorePathString;
				}[];
			}
		>();

		for (const [index, request] of requests.entries()) {
			if (
				outcomes[index]?.kind !== 'materialised' ||
				request.attachRootName === undefined ||
				new CacheClosureService(this.#context).firstClose(
					request.cache,
					request.graceDecision?.retentionEpoch ?? 0
				) !== undefined
			) {
				continue;
			}

			const key = `${String(request.cache.id)} ${request.attachRootName}`;
			const group = byRoot.get(key) ?? {
				cache: request.cache,
				rootName: request.attachRootName,
				targets: []
			};
			group.targets.push({
				storePathHash: request.metadata.storePathHash,
				storePath: request.metadata.storePath
			});
			byRoot.set(key, group);
		}

		for (const { cache, rootName, targets } of byRoot.values()) {
			const root = existingRootIncarnationKey(
				this.#context.db,
				cache.id,
				rootName
			);

			if (root === undefined) {
				warnRootMissing({ cacheId: cache.id, name: rootName }, targets.length);
				continue;
			}

			insertLiveRootTargets(
				this.#context.db,
				this.#retention,
				cache,
				root,
				targets
			);
		}
	}

	// Take the batch only after entering the gate. The wait for the gate collects
	// concurrent requests without a timer, and callers resume only after the gate
	// has released. If the flush fails, reject every request it took; their saga
	// markers remain available for recovery.
	private async flushMaterialiseQueue(logger: Logger): Promise<void> {
		let batch: PendingMaterialise[] = [];
		let outcomes: (BatchedMaterialiseOutcome | undefined)[] = [];

		try {
			// Page the flush within the invocation's remaining subrequest allowance.
			// Requests beyond the affordable page return `deferred`; their pending
			// uploads remain available for a verification pass.
			const affordable = Math.min(
				materialiseFlushCap,
				affordableSubrequestOperations(
					subrequestsPerMaterialise,
					materialiseFlushOverheadSubrequests
				)
			);

			if (affordable === 0) {
				this.deferQueuedMaterialisations();

				return;
			}

			// Read the account outside the gate. The charge batch rechecks any value
			// that becomes stale before this flush runs.
			const account = await this.tenantAccount(this.#context.requireTenant());

			await this.#context.criticalSection(async () => {
				batch = this.materialiseQueue.splice(0, affordable);
				outcomes = await this.processMaterialiseFlushLocked(
					batch.map((item) => item.request),
					account
				);
			});
		} catch (error) {
			// If the gate failed before taking a batch, every queued request was
			// waiting on this drain and must be rejected.
			const failed = batch.length > 0 ? batch : [...this.materialiseQueue];

			if (batch.length === 0) {
				this.materialiseQueue.length = 0;
			}

			logger.error('materialise flush failed', {
				settles: failed.length,
				error
			});

			for (const item of failed) {
				item.reject(error);
			}

			return;
		}

		for (const [index, item] of batch.entries()) {
			const outcome = outcomes[index];

			if (outcome === undefined) {
				item.reject(new MaterialiseFlushOutcomeMissingError());
				continue;
			}

			item.resolve(outcome);
		}
	}

	// Answer every request still queued. This queue contains callers waiting for
	// a response. The pending rows contain the durable work.
	private deferQueuedMaterialisations(): void {
		const queued = [...this.materialiseQueue];
		this.materialiseQueue.length = 0;

		for (const item of queued) {
			item.resolve({ kind: 'deferred' });
		}
	}

	// Call only inside the input gate, through `releaseReservation`. Reclaim the
	// row only if its generation and hash still match and no committed edge
	// exists for that identity. Old edges can survive deletion and recommit until
	// the deletion backlog drains.
	private async reclaimReservedRow(
		cache: ResolvedCache,
		storePathHash: StorePathHash,
		generation: NarInfoGeneration,
		narHash: NixSha256HashString,
		isCharged: boolean,
		isStillSettleable?: () => boolean
	): Promise<'reclaimed' | 'committed-current' | 'superseded'> {
		const current = this.#context.db
			.select({
				generation: schema.narInfos.generation,
				narHash: schema.narInfos.narHash
			})
			.from(schema.narInfos)
			.where(
				and(
					eq(schema.narInfos.cacheId, cache.id),
					eq(schema.narInfos.storePathHash, storePathHash)
				)
			)
			.get();

		if (current === undefined) {
			return 'reclaimed';
		}

		if (
			current.generation !== generation ||
			current.narHash !== narHash ||
			this.#context.cacheRepository.isRemoved(cache.id)
		) {
			return 'superseded';
		}

		if (isStillSettleable !== undefined && !isStillSettleable()) {
			return 'superseded';
		}

		if (isCharged) {
			return 'committed-current';
		}

		await this.#narInfoObjects.deleteNarInfoObject(cache, storePathHash);

		if (isStillSettleable !== undefined && !isStillSettleable()) {
			return 'superseded';
		}

		// Delete the grace deadline with the reserved row. A dangling deadline could
		// otherwise retain a later generation of the same path.
		this.#context.db.transaction((tx) => {
			tx.delete(schema.narInfos)
				.where(
					and(
						eq(schema.narInfos.cacheId, cache.id),
						eq(schema.narInfos.storePathHash, storePathHash),
						eq(schema.narInfos.generation, generation),
						eq(schema.narInfos.narHash, narHash)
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
		});

		return 'reclaimed';
	}

	private async decideRelease(
		request: ReservationRelease
	): Promise<ReservationReleaseResult> {
		const { uploadId, cache, path, generation, read } = request;
		const isCharged = read.isCharged && read.generation === generation;
		if (
			!isCharged &&
			this.reservationCharges.isChargedSince(
				{
					cacheId: cache.id,
					storePathHash: path.storePathHash,
					generation
				},
				read.mark
			)
		) {
			return 'stale-read';
		}
		if (this.#uploadState.hasOtherStartedCommit(uploadId, cache, path)) {
			const row = this.#context.db
				.select({
					generation: schema.narInfos.generation,
					narHash: schema.narInfos.narHash
				})
				.from(schema.narInfos)
				.where(
					and(
						eq(schema.narInfos.cacheId, cache.id),
						eq(schema.narInfos.storePathHash, path.storePathHash)
					)
				)
				.get();
			if (this.#context.cacheRepository.isRemoved(cache.id)) {
				return 'superseded';
			}
			return isCharged &&
				row?.generation === generation &&
				row.narHash === path.narHash
				? 'committed-current'
				: 'shared';
		}
		const result = await this.reclaimReservedRow(
			cache,
			path.storePathHash,
			generation,
			path.narHash,
			isCharged,
			request.isStillSettleable
		);
		if (result === 'reclaimed') {
			deletePathTargets(this.#context.db, cache.id, path.storePathHash);
		}
		return result;
	}

	private async drainMaterialiseQueue(logger: Logger): Promise<void> {
		try {
			while (this.materialiseQueue.length > 0) {
				await this.flushMaterialiseQueue(logger);
			}
		} catch (error) {
			// Nothing awaits this drain, so a request left queued here would leave
			// its caller waiting for a flush that will not run. Reject them instead.
			logger.error('materialise drain failed', {
				settles: this.materialiseQueue.length,
				error
			});

			const stranded = [...this.materialiseQueue];
			this.materialiseQueue.length = 0;

			for (const item of stranded) {
				item.reject(error);
			}
		} finally {
			this.materialiseDrain = undefined;
		}
	}

	// Lists the upload in `runningUploads` while `body` runs.
	private async whileRunning(
		logger: Logger,
		uploadId: UploadId,
		body: () => Promise<CommitOutcome>
	): Promise<CommitOutcome> {
		this.runningCommits.set(
			uploadId,
			(this.runningCommits.get(uploadId) ?? 0) + 1
		);
		try {
			return await body();
		} catch (error) {
			await this.armBackstopAfterFailure(logger, uploadId);
			throw error;
		} finally {
			const remaining = (this.runningCommits.get(uploadId) ?? 1) - 1;
			if (remaining === 0) {
				this.runningCommits.delete(uploadId);
			} else {
				this.runningCommits.set(uploadId, remaining);
			}
		}
	}

	// A failed commit can leave its row waiting for a verdict with no queue
	// request for it. The caller rethrows the commit's own error, so a failure
	// here is logged and not thrown.
	private async armBackstopAfterFailure(
		logger: Logger,
		uploadId: UploadId
	): Promise<void> {
		try {
			const row = this.#context.db
				.select({ verdict: schema.pendingUploads.verdict })
				.from(schema.pendingUploads)
				.where(eq(schema.pendingUploads.id, uploadId))
				.get();
			if (row === undefined || !isAwaitingVerdict(row)) {
				return;
			}
			await this.armVerifyBackstop(Date.now());
		} catch (error) {
			logger.warn('verification backstop not armed after a failed commit', {
				uploadId,
				error
			});
		}
	}

	// A commit that resolved its cache before the cache was removed reaches its
	// reservation afterwards. The upload is concluded as absent, and the client
	// receives the same refusal as a commit that starts after the removal.
	// Another session recorded on the upload is told that the cache was removed.
	private async refuseRemovedCache(
		logger: Logger,
		cache: ResolvedCache,
		uploadId: UploadId,
		committingSessionId: SessionId | undefined
	): Promise<never> {
		const pending = this.#context.db
			.select()
			.from(schema.pendingUploads)
			.where(eq(schema.pendingUploads.id, uploadId))
			.get();
		const cleared =
			pending === undefined
				? undefined
				: await this.#uploadState.clearPendingUploadAndStaging(
						uploadId,
						pending.r2Key,
						pending.narHash,
						{ logger, outcome: 'absent' }
					);
		if (
			cleared?.sessionId !== undefined &&
			cleared.sessionId !== null &&
			cleared.sessionId !== committingSessionId
		) {
			sendCacheRemovedVerdict(this.#context, cleared.sessionId, cleared);
		}

		throw new CacheNotFoundError(cache.scope);
	}

	/**
	Reads tenant-wide account facts once for a commit batch. The charge batch
	still makes the authoritative status and quota decision for each entry.
	*/
	async readTenantAccount(): Promise<TenantAccount | undefined> {
		return this.tenantAccount(this.#context.requireTenant());
	}

	/**
	Attaches a committed path to the run root selected at negotiation. Call
	this only while the winning row's identity is proven; retries are
	idempotent by cache, root, and store-path hash. A root that no longer
	exists gets no target.
	*/
	attachRootTarget(
		cache: ResolvedCache,
		rootName: RootName | null | undefined,
		storePathHash: StorePathHash,
		storePath: StorePathString,
		retentionEpoch = 0
	): void {
		if (
			rootName === null ||
			rootName === undefined ||
			new CacheClosureService(this.#context).firstClose(
				cache,
				retentionEpoch
			) !== undefined ||
			this.#context.cacheRepository.isRemoved(cache.id)
		) {
			return;
		}

		const root = existingRootIncarnationKey(
			this.#context.db,
			cache.id,
			rootName
		);

		if (root === undefined) {
			warnRootMissing({ cacheId: cache.id, name: rootName }, 1);

			return;
		}

		insertLiveRootTargets(this.#context.db, this.#retention, cache, root, [
			{ storePathHash, storePath }
		]);
	}

	// The global reaper owns any promoted canonical blob left without an edge;
	// conceding clears only the losing upload's private staging object.
	async concedeToWinner(
		logger: Logger,
		cache: ResolvedCache,
		uploadId: UploadId,
		metadata: UploadPathNegotiation,
		stagingKey: R2ObjectKey,
		graceDecision?: GraceDecision,
		attachRootName?: RootName,
		committingSessionId?: SessionId
	): Promise<CommitOutcome> {
		// The charge fence reports a removed cache's row as superseded, and the
		// removed cache's path stays committed until its teardown retires it.
		if (this.#context.cacheRepository.isRemoved(cache.id)) {
			return this.refuseRemovedCache(
				logger,
				cache,
				uploadId,
				committingSessionId
			);
		}

		const concession = await this.concedeToCommittedWinner(logger, cache, {
			uploadId,
			metadata,
			stagingKey,
			graceDecision,
			attachRootName
		});

		if (concession.kind === 'contended') {
			return {
				kind: 'deferred',
				storePathHash: metadata.storePathHash,
				narHash: metadata.narHash,
				...(graceDecision?.reportsGrace === true && {
					grace: capturedGraceFact(graceDecision)
				})
			};
		}

		return {
			kind: 'settled',
			response: {
				storePathHash: metadata.storePathHash,
				narHash: concession.narHash,
				status: 'already-present'
			},
			...(graceDecision?.reportsGrace === true && { grace: concession.grace })
		};
	}

	/**
	Gives way to the committed winner of the upload's path. The upload's
	retention decision and root apply to the winner, and the upload's row and
	staging object are cleared with outcome `servable`.

	Do not concede until the winning generation has both a committed edge and a
	narinfo object. Until then the winner can still fail, so the result is
	`contended` and the upload stays available for verification.
	*/
	async concedeToCommittedWinner(
		logger: Logger,
		cache: ResolvedCache,
		upload: ConcedingUpload
	): Promise<Concession> {
		const { uploadId, metadata, graceDecision } = upload;

		// A recommit can replace the winner while its object is repaired. Retry a
		// bounded number of times, then leave the upload for verification so churn
		// cannot pin this request indefinitely.
		for (let attempt = 0; attempt < concedeAttemptLimit; attempt += 1) {
			const winner = await this.#narInfoObjects.committedNarInfoRow(
				cache,
				metadata.storePathHash
			);

			// Apply this upload's retention decision to the winner before deleting
			// the pending row that stores the decision.
			const confirmed =
				winner === undefined
					? undefined
					: await this.confirmServedGrace(cache, winner, graceDecision);

			// Keep the pending upload while the winning saga has no committed edge,
			// and while the winner has lost its NAR. Verification resolves both
			// contenders, and it replaces a winner whose NAR is missing.
			if (winner === undefined || confirmed === undefined) {
				return { kind: 'contended' };
			}

			// The winner can change while its object is repaired. Confirm its
			// generation before applying retention or reporting success.
			if (!confirmed.matched) {
				continue;
			}

			this.attachRootTarget(
				cache,
				upload.attachRootName,
				winner.storePathHash,
				winner.storePath,
				graceDecision?.retentionEpoch ?? 0
			);

			const cleared = await this.#uploadState.clearPendingUploadAndStaging(
				uploadId,
				upload.stagingKey,
				metadata.narHash,
				{ logger, outcome: 'servable' },
				upload.owner
			);

			return {
				kind: 'conceded',
				narHash: winner.narHash,
				grace: confirmed.fact,
				cleared
			};
		}

		// Preserve the pending row and its retention decision after repeated
		// generation changes. Verification can arbitrate after the churn subsides.
		return { kind: 'contended' };
	}

	/**
	Lists the uploads whose commits are running in this instance. Verification
	must not claim their rows. A reset or move of the object discards this list
	together with the commits that were running, so a `committing` row that is
	not listed has no running commit and verification may claim it at once.
	*/
	runningUploads(): readonly UploadId[] {
		return this.runningCommits.keys().toArray();
	}

	/**
	Arms the backstop when a new instance starts with uploads marked
	`committing` and no backstop deadline is stored. Such an upload belongs to a
	commit that a reset or move of the object cut off, or waits for a verdict
	that a queue message lost with the old instance would have produced. The
	deadline is when the first claimable upload becomes ready, and the alarm's
	backstop pass then requests verification. The backstop pass deletes a
	deadline that no claimable upload needs, so none is stored then. This uses
	only local storage, so it cannot delay initialisation on a queue send.
	*/
	async armRecoveryBackstop(): Promise<void> {
		const running = this.runningUploads();
		if (!this.#uploadState.hasCommittingUploads(running)) {
			return;
		}
		const storage = this.#context.ctx.storage;
		if ((await storage.get<number>(verifyBackstopKey)) !== undefined) {
			return;
		}
		const dueAt = new UploadRetrySchedule(this.#context).freshAt(running);
		if (dueAt === undefined) {
			return;
		}
		await storage.put(verifyBackstopKey, dueAt);
		await armAlarmNoLaterThan(storage, dueAt);
	}

	// Clear the guard before the pass takes its snapshot. A row deferred after
	// that snapshot needs a new queue request.
	onVerificationPassStarted(): void {
		this.verifyRequestedAt = undefined;
	}

	// Coalesce deferrals onto one recent queue request. A failed send clears the
	// guard immediately; an unclaimed request becomes eligible for retry after
	// `verifyRequestStaleMs`.
	async requestVerification(logger: Logger, tenant: TenantId): Promise<void> {
		const now = Date.now();

		// The backstop arms regardless of the single-flight guard: a deferral
		// that coalesces onto an outstanding message still needs the alarm to
		// cover that message being lost.
		await this.armVerifyBackstop(now);

		if (
			this.verifyRequestedAt !== undefined &&
			now - this.verifyRequestedAt < verifyRequestStaleMs
		) {
			return;
		}

		this.verifyRequestedAt = now;
		const message: MaintenanceQueueMessage = { kind: 'tenant-verify', tenant };

		try {
			await this.#context.env.MAINTENANCE_QUEUE.send(message);
		} catch {
			this.verifyRequestedAt = undefined;
			logger.warn('verification request not enqueued', {
				kind: 'tenant-verify',
				reason: 'queue-send-failed'
			});
		}
	}

	async commit(
		logger: Logger,
		cache: ResolvedCache,
		uploadId: UploadId,
		authority: ReuseAuthority,
		// Batch callers may reuse these advisory reads. The charge batch still
		// makes the authoritative status and quota decision.
		advisory?: {
			readonly prefetched?: PrefetchedMaterialisationFacts;
			readonly account?: TenantAccount;
			readonly reuseReferences?: readonly ReusableReference[];
		},
		blob?: CommitBlobDeclaration,
		// The session that sent the commit receives the returned result, so it is
		// excluded from the frames that the commit sends to the upload's session.
		committingSessionId?: SessionId,
		// Called with the upload's store path hash as soon as the pipeline has
		// read it from the pending row. The row can be gone by the time that
		// the commit fails.
		onStorePathHash?: (storePathHash: StorePathHash) => void
	): Promise<CommitOutcome> {
		// Do not defer a commit after offboarding begins. It could otherwise be
		// restored after the drain has removed this tenant's references.
		if (this.#context.offboarding) {
			throw new TenantWritesStoppedError(
				this.#context.requireTenant(),
				'offboarding'
			);
		}

		const pending = this.#context.db
			.select()
			.from(schema.pendingUploads)
			.where(eq(schema.pendingUploads.id, uploadId))
			.get();

		if (pending === undefined) {
			throw new UploadNotFoundError(uploadId);
		}

		if (pending.cacheId !== cache.id) {
			// The teardown drain deletes a removed cache's uploads later. Only a
			// session of the cache now registered under the removed cache's name
			// learns that the upload is gone. Every other session receives the
			// refusal for a live upload of another cache.
			if (this.#context.cacheRepository.wasReplacedBy(pending.cacheId, cache)) {
				throw new UploadNotFoundError(uploadId);
			}

			throw new UploadCacheMismatchError(
				uploadId,
				this.#context.cacheRepository.scopeForId(pending.cacheId),
				cache.scope
			);
		}

		new PublicationStore(this.#context).assertLive(uploadId);
		const graceDecision = parseStoredGraceDecision(pending.graceDecisionJson);
		const nowIso = isoTimestamp(new Date());

		// A `committing` or `pending` upload stays live after expiry, as in the
		// garbage-collection sweep. Verification may still be resuming it, and a
		// resent commit must not delete its row and staged bytes.
		const isLiveCommit =
			pending.verdict === 'committing' || pending.verdict === 'pending';

		if (!isLiveCommit && pending.expiresAt < nowIso) {
			await this.#uploadState.clearPendingUploadAndStaging(
				uploadId,
				pending.r2Key,
				pending.narHash,
				{ logger, outcome: 'absent' }
			);

			throw new UploadExpiredError(uploadId);
		}

		if (blob !== undefined) {
			this.requireSameDeclaration(pending, blob);
		}

		this.renewPendingUpload(pending, blob);

		const metadata = parseStoredUploadPathMetadata(
			uploadId,
			pending.metadataJson
		);
		onStorePathHash?.(metadata.storePathHash);
		const tenant = this.#context.requireTenant();
		const account = advisory?.account ?? (await this.tenantAccount(tenant));

		// Refuse here as well as at the charge. A deferred upload is published or
		// refused by a later verification pass, which has no verdict for this
		// refusal; the client would wait until the upload expired.
		this.refuseUnmeteredTenant(tenant, account);

		const existingNarInfo = this.#context.db
			.select()
			.from(schema.narInfos)
			.where(
				and(
					eq(schema.narInfos.cacheId, cache.id),
					eq(schema.narInfos.storePathHash, metadata.storePathHash)
				)
			)
			.get();

		if (existingNarInfo !== undefined) {
			// Preserve this upload's durable saga marker and staged bytes while
			// verification is still responsible for the reserved row.
			if (pending.verdict === 'committing' || pending.verdict === 'pending') {
				// A reuse commit can crash before its first queue request. A retry must
				// request verification instead of waiting for the scheduled backstop.
				await this.requestVerification(logger, this.#context.requireTenant());

				return {
					kind: 'deferred',
					storePathHash: metadata.storePathHash,
					narHash: metadata.narHash,
					...(graceDecision?.reportsGrace === true && {
						grace: capturedGraceFact(graceDecision)
					})
				};
			}

			// A committed path that cannot be served has lost its NAR. The commit
			// goes on with this upload's bytes, and verification restores the NAR or
			// replaces the path's row.
			const isCommitted = await this.#narInfoObjects.hasCommittedReference(
				cache,
				existingNarInfo
			);
			// Apply this upload's retention decision to the winner before deleting
			// the pending row that stores the decision.
			const confirmed = isCommitted
				? await this.confirmServedGrace(cache, existingNarInfo, graceDecision)
				: undefined;
			if (confirmed !== undefined) {
				// The row can change during the reference check and object repair. If
				// its identity moved, keep the decision for verification to apply to
				// the current winner.
				if (!confirmed.matched) {
					this.#uploadState.markUploadPending(uploadId);
					await this.requestVerification(logger, this.#context.requireTenant());

					return {
						kind: 'deferred',
						storePathHash: metadata.storePathHash,
						narHash: metadata.narHash,
						...(graceDecision?.reportsGrace === true && {
							grace: capturedGraceFact(graceDecision)
						})
					};
				}

				this.attachRootTarget(
					cache,
					pending.attachRootName,
					existingNarInfo.storePathHash,
					existingNarInfo.storePath,
					pending.retentionEpoch
				);

				await this.#uploadState.clearPendingUploadAndStaging(
					uploadId,
					pending.r2Key,
					metadata.narHash,
					{ logger, outcome: 'servable' }
				);

				return {
					kind: 'settled',
					response: {
						storePathHash: metadata.storePathHash,
						narHash: existingNarInfo.narHash,
						status: 'already-present'
					},
					...(graceDecision?.reportsGrace === true && { grace: confirmed.fact })
				};
			}

			if (
				!isCommitted &&
				(await this.defersToReservation(
					uploadId,
					cache,
					existingNarInfo,
					nowIso
				))
			) {
				await this.requestVerification(logger, this.#context.requireTenant());

				return {
					kind: 'deferred',
					storePathHash: metadata.storePathHash,
					narHash: metadata.narHash,
					...(graceDecision?.reportsGrace === true && {
						grace: capturedGraceFact(graceDecision)
					})
				};
			}
		}

		const canonicalKey = narObjectKey(metadata.narHash);
		const isReuse = pending.r2Key === canonicalKey;

		const [probe, stagedObject, reuseReferences] = await Promise.all([
			this.probeMaterialisation(metadata, advisory?.prefetched),
			isReuse ? undefined : this.#context.env.BLOBS.head(pending.r2Key),
			isReuse
				? (advisory?.reuseReferences ??
					this.#uploadState.readableReferences([metadata.narHash]))
				: []
		]);

		// The reference that permitted reuse at negotiation can be removed before
		// commit. An explicit deletion after this upload was accepted protects the
		// upload, as it does for attestation inheritance. Any other loss refuses
		// the commit as for a vanished blob, so the client negotiates again.
		if (
			isReuse &&
			!authority.permitsAny(reuseReferences) &&
			!authority.permitsAny(
				new ProtectedInheritanceService(
					this.#context
				).deletedSourcesAfterAcceptance(uploadId, metadata.storePathHash)
			)
		) {
			await this.#uploadState.clearPendingUpload(uploadId, {
				logger,
				outcome: 'absent'
			});

			throw new UploadedObjectNotFoundError(pending.r2Key);
		}

		const stagedSize =
			pending.r2Key === canonicalKey
				? probe.isCanonicalPresent
					? (probe.blob?.fileSize ?? 0)
					: undefined
				: (stagedObject?.size ?? undefined);

		if (stagedSize === undefined) {
			if (pending.r2Key === canonicalKey) {
				await this.#uploadState.markCanonicalNarMissing(metadata.narHash);
			}

			throw new UploadedObjectNotFoundError(pending.r2Key);
		}

		// Avoid verification when the advisory facts already prove this charge
		// exceeds quota. An existing canonical encoding can have a different size,
		// so materialisation checks its size again.
		const estimate = probe.blob?.fileSize ?? stagedSize;

		if (
			account !== undefined &&
			isOverQuota(account, probe.isOwned, estimate)
		) {
			throw new QuotaExceededError(tenant);
		}

		const outcome = await this.whileRunning(logger, uploadId, async () => {
			// Store the saga marker before any reservation or handoff. After a
			// crash, verification can distinguish this work from an upload still
			// receiving bytes and resume it.
			this.#uploadState.markUploadCommitting(uploadId);

			// Canonical bytes passed verification when they entered the CAS, so
			// reuse does not decode them again.
			if (pending.r2Key === canonicalKey) {
				return this.commitReusedBlob(
					logger,
					cache,
					uploadId,
					metadata,
					pending.retentionEpoch,
					graceDecision,
					pending.attachRootName ?? undefined,
					probe,
					committingSessionId,
					advisory?.prefetched !== undefined
				);
			}

			// Fresh bytes cannot be served before verification. Reject a NAR
			// above the verifier's hard limit; defer every other fresh upload to
			// the same queue.
			if (metadata.narSize > verifiableMaxBytes) {
				await this.#uploadState.clearPendingUploadAndStaging(
					uploadId,
					pending.r2Key,
					metadata.narHash,
					{ logger, outcome: 'absent' }
				);

				throw new NarTooLargeError(metadata.narSize, verifiableMaxBytes);
			}

			// Reserve the row before verification so a root can retain it during
			// the verification window. The verification pass repeats this
			// idempotently.
			const reserved = await this.reserveNarInfoRow(
				cache,
				metadata,
				pending.retentionEpoch
			);
			if (reserved.kind === 'cache-removed') {
				return this.refuseRemovedCache(
					logger,
					cache,
					uploadId,
					committingSessionId
				);
			}

			return {
				kind: 'deferred',
				storePathHash: metadata.storePathHash,
				narHash: metadata.narHash,
				...(graceDecision?.reportsGrace === true && {
					grace: capturedGraceFact(graceDecision)
				})
			};
		});

		// Request verification only once the commit has stopped running. A pass
		// that the request starts earlier would skip the upload.
		if (outcome.kind === 'deferred') {
			await this.requestVerification(logger, tenant);
		}
		return outcome;
	}

	/**
	Plans the replacement of `lost`, a committed row whose NAR the caller
	found missing, by a row for the upload. The upload's row takes the path's
	next generation, and the sequence moves past it, so no other commit of the
	path can take that generation. The path keeps `lost` until the charge of
	the upload's generation succeeds, which replaces it (see
	{@link MaterialiseRequest.replacement}).

	The charge can reach D1 after the flush stops waiting for it, or before a
	reset that prevents the replacement. The plan therefore queues the cleanup
	of the planned generation, which runs after the charge's deadline unless
	the replacement removes it. Returns `undefined` when the path's row is no
	longer `lost` or the caller no longer owns the upload.
	*/
	async planReplacement(
		cache: ResolvedCache,
		metadata: UploadPathNegotiation,
		lost: NarInfoRow,
		input: ReplacementPlanInput
	): Promise<Omit<NarInfoReplacement, 'removeLost'> | undefined> {
		const now = new Date();
		const chargeDeadline =
			input.recoveryDeadline ??
			isoTimestamp(new Date(now.getTime() + replacementChargeWindowMs));
		const { sigsJson, signatureGeneration } =
			await this.narInfoSignatures(metadata);
		if (!input.isStillOwned()) {
			return;
		}
		return this.#context.db.transaction((tx) => {
			const current = tx
				.select()
				.from(schema.narInfos)
				.where(
					and(
						eq(schema.narInfos.cacheId, cache.id),
						eq(schema.narInfos.storePathHash, metadata.storePathHash)
					)
				)
				.get();
			if (
				!input.isStillOwned() ||
				current?.generation !== lost.generation ||
				current.narHash !== lost.narHash
			) {
				return;
			}
			const generation = this.nextGeneration(tx, cache, metadata.storePathHash);
			this.advanceGeneration(tx, cache, metadata.storePathHash, generation);
			const row = {
				cacheId: cache.id,
				storePathHash: metadata.storePathHash,
				storePath: metadata.storePath,
				narHash: metadata.narHash,
				narSize: metadata.narSize,
				referencesJson: JSON.stringify(referenceSet(metadata.references)),
				deriver: metadata.deriver,
				ca: metadata.ca,
				...buildInputColumns(metadata),
				sigsJson,
				generation,
				signatureGeneration,
				createdAt: isoTimestamp(now),
				retentionEpoch: input.retentionEpoch,
				hasAttestations: false
			};
			input.queueCleanup(tx, row, chargeDeadline);
			return { lost: current, row, chargeDeadline };
		});
	}

	// Reserve the row before writing its committed edge. A reservation alone is
	// not servable. Generate its identity in the same transaction, and never
	// reuse a generation after deletion.
	async reserveNarInfoRow(
		cache: ResolvedCache,
		metadata: UploadPathNegotiation,
		retentionEpoch: number
	): Promise<ReserveOutcome>;
	async reserveNarInfoRow(
		cache: ResolvedCache,
		metadata: UploadPathNegotiation,
		retentionEpoch: number,
		isStillOwned: () => boolean
	): Promise<ReserveOutcome | undefined>;
	async reserveNarInfoRow(
		cache: ResolvedCache,
		metadata: UploadPathNegotiation,
		retentionEpoch: number,
		isStillOwned?: () => boolean
	): Promise<ReserveOutcome | undefined> {
		const now = isoTimestamp(new Date());
		const { sigsJson, signatureGeneration } =
			await this.narInfoSignatures(metadata);
		if (isStillOwned?.() === false) {
			return;
		}

		const referencesJson = JSON.stringify(referenceSet(metadata.references));

		// Read, stamp, and advance the generation atomically. The sequence survives
		// deletion, so a recommit cannot reuse an old edge identity.
		return this.#context.db.transaction((tx) => {
			if (isStillOwned?.() === false) {
				return;
			}

			if (this.#context.cacheRepository.isRemoved(cache.id)) {
				return { kind: 'cache-removed' };
			}

			const generation = this.nextGeneration(tx, cache, metadata.storePathHash);
			const inserted = tx
				.insert(schema.narInfos)
				.values({
					cacheId: cache.id,
					storePathHash: metadata.storePathHash,
					storePath: metadata.storePath,
					narHash: metadata.narHash,
					narSize: metadata.narSize,
					referencesJson,
					deriver: metadata.deriver,
					ca: metadata.ca,
					...buildInputColumns(metadata),
					sigsJson,
					generation,
					signatureGeneration,
					retentionEpoch,
					createdAt: now,
					hasAttestations: false
				} satisfies typeof schema.narInfos.$inferInsert)
				.onConflictDoNothing()
				.returning()
				.all();

			if (inserted.length > 0) {
				this.advanceGeneration(tx, cache, metadata.storePathHash, generation);
				return { kind: 'reserved', generation };
			}

			const existing = tx
				.select()
				.from(schema.narInfos)
				.where(
					and(
						eq(schema.narInfos.cacheId, cache.id),
						eq(schema.narInfos.storePathHash, metadata.storePathHash)
					)
				)
				.get();

			if (existing === undefined) {
				return { kind: 'lost', narHash: metadata.narHash };
			}

			// Treat the row as the same narinfo version only when its store path,
			// NAR identity, references, deriver, and content address match. Compare
			// the references as sets, because a row written before uploads
			// deduplicated them can list one twice. A row with unreadable
			// references is another version. Do not compare signatures: key rotation
			// can re-sign the same version. Do not compare build inputs either: the
			// publication that created the row decided them, and a later publication
			// of the same version keeps the row and its build inputs.
			const isMine =
				existing.narHash === metadata.narHash &&
				existing.narSize === metadata.narSize &&
				existing.storePath === metadata.storePath &&
				isStoredReferenceSet(existing.referencesJson, referencesJson) &&
				(existing.deriver ?? undefined) === metadata.deriver &&
				(existing.ca ?? undefined) === metadata.ca;

			if (isMine) {
				return { kind: 'mine', generation: existing.generation };
			}

			return { kind: 'lost', narHash: existing.narHash };
		});
	}

	// Keep D1 and R2 probe reads outside the input gate. The returned facts are
	// advisory and may be stale by the time materialisation acquires the gate.
	async probeMaterialisation(
		metadata: UploadPathNegotiation,
		prefetched?: PrefetchedMaterialisationFacts
	): Promise<MaterialisationProbe> {
		// Promotion disarms the reaper before these prefetched facts are used. The
		// charge batch still fences status and quota, and a stale ownership result is
		// re-probed once if it would reject the commit.
		if (prefetched !== undefined) {
			const isCanonicalPresent =
				prefetched.blob !== undefined &&
				(await this.#context.env.BLOBS.head(
					narObjectKey(metadata.narHash, prefetched.blob.incarnation)
				)) !== null;

			return {
				blob: prefetched.blob,
				isCanonicalPresent,
				isOwned: prefetched.isOwned
			};
		}

		const tenant = this.#context.requireTenant();
		const canonicalFilter = and(
			eq(d1Schema.blobState.narHash, metadata.narHash),
			this.currentStateRow()
		);
		const ownedFilter = and(
			eq(d1Schema.tenantBlob.tenant, tenant),
			eq(d1Schema.tenantBlob.narHash, metadata.narHash)
		);

		// Read the shared blob row and tenant ownership edge in one D1 batch. The
		// persisted `incarnation` value identifies the object version to use in the
		// physical R2 key.
		const d1Rows = await this.#context.d1.batch([
			this.#context.d1
				.select({
					fileHash: d1Schema.blobState.fileHash,
					fileSize: d1Schema.blobState.fileSize,
					compression: d1Schema.blobState.compression,
					incarnation: d1Schema.blobState.incarnation
				})
				.from(d1Schema.blobState)
				.where(canonicalFilter),
			this.#context.d1
				.select({ narHash: d1Schema.tenantBlob.narHash })
				.from(d1Schema.tenantBlob)
				.where(ownedFilter)
		]);

		const [blobRows, ownedRows] = d1Rows;
		const blob = blobRows[0];
		const isCanonicalPresent =
			blob !== undefined &&
			(await this.#context.env.BLOBS.head(
				narObjectKey(metadata.narHash, blob.incarnation)
			)) !== null;

		return {
			blob,
			isCanonicalPresent,
			isOwned: ownedRows.length > 0
		};
	}

	// Prefetch canonical and ownership facts for a claimed set. These values can
	// become stale across the set, so callers must still use the authoritative
	// charge fence and the ownership retry.
	async prefetchMaterialisationFacts(
		narHashes: readonly NixSha256HashString[]
	): Promise<Map<NixSha256HashString, PrefetchedMaterialisationFacts>> {
		const tenant = this.#context.requireTenant();
		const unique = [...new Set(narHashes)];

		const [blobByHash, ownedPages] = await Promise.all([
			this.canonicalBlobFacts(unique),
			batchNonEmpty(
				this.#context.d1,
				jsonValueLists(unique).map((list) =>
					this.ownedNarHashSelect(tenant, list)
				)
			)
		]);
		const ownedHashes = new Set(ownedPages.flat().map((row) => row.narHash));

		return new Map(
			unique.map((narHash) => [
				narHash,
				{ blob: blobByHash.get(narHash), isOwned: ownedHashes.has(narHash) }
			])
		);
	}

	/**
	Prefetches the facts of {@link prefetchMaterialisationFacts} for a commit
	batch, and the readable references that decide whether each reuse commit
	is still permitted. The ownership and reference reads share one D1 batch.
	*/
	async prefetchCommitFacts(
		narHashes: readonly NixSha256HashString[]
	): Promise<Map<NixSha256HashString, PrefetchedCommitFacts>> {
		const tenant = this.#context.requireTenant();
		const unique = [...new Set(narHashes)];

		const [blobByHash, pages] = await Promise.all([
			this.canonicalBlobFacts(unique),
			mapWithConcurrency(
				jsonValueLists(unique),
				maxOutgoingConnections,
				(list) =>
					this.#context.d1.batch([
						this.ownedNarHashSelect(tenant, list),
						readableReferenceSelect(this.#context.d1, tenant, list)
					])
			)
		]);
		const ownedHashes = new Set(
			pages.flatMap(([owned]) => owned.map((row) => row.narHash))
		);
		const references = Map.groupBy(
			pages.flatMap(([, rows]) => rows.map((row) => reusableReference(row))),
			(reference) => reference.narHash
		);

		return new Map(
			unique.map((narHash) => [
				narHash,
				{
					materialisation: {
						blob: blobByHash.get(narHash),
						isOwned: ownedHashes.has(narHash)
					},
					reuseReferences: references.get(narHash) ?? []
				}
			])
		);
	}

	async publicationStatus(
		cache: ResolvedCache,
		uploadId: UploadId,
		metadata: UploadPathNegotiation,
		generation: NarInfoGeneration
	): Promise<'committed' | 'already-present'> {
		const tenant = this.#context.requireTenant();
		const publisher = await this.#context.d1
			.select({ uploadId: d1Schema.publication.uploadId })
			.from(d1Schema.publication)
			.where(
				and(
					eq(d1Schema.publication.tenant, tenant),
					cacheIdentityCondition(
						d1Schema.publication.cacheKind,
						d1Schema.publication.cacheName,
						cache.scope
					),
					eq(d1Schema.publication.cacheGeneration, cache.generation),
					eq(d1Schema.publication.storePathHash, metadata.storePathHash),
					eq(d1Schema.publication.generation, generation),
					eq(d1Schema.publication.narHash, metadata.narHash),
					eq(d1Schema.publication.uploadId, uploadId)
				)
			)
			.get();

		return publisher === undefined ? 'already-present' : 'committed';
	}

	// A generation is committed only when its exact D1 edge and narinfo object
	// both exist. Shared blob presence cannot prove that a superseded generation
	// committed. A true result lets crash recovery finish marker and retention
	// bookkeeping without decoding the upload again. Keep these remote reads
	// outside the input gate.
	async isGenerationCommitted(
		cache: ResolvedCache,
		metadata: UploadPathNegotiation,
		generation: NarInfoGeneration
	): Promise<boolean> {
		const [isCharged, isCurrentObject] = await Promise.all([
			this.isGenerationCharged(cache, metadata, generation),
			this.#narInfoObjects.isCurrentPublishedVersion(
				cache,
				metadata.storePathHash,
				generation,
				metadata.narHash
			)
		]);

		return isCharged && isCurrentObject;
	}

	// Whether a commit of the generation charged its exact D1 edge. The commit
	// publishes the narinfo object after the charge, so a charged generation can
	// still lack its object.
	async isGenerationCharged(
		cache: ResolvedCache,
		metadata: Pick<UploadPathNegotiation, 'storePathHash' | 'narHash'>,
		generation: NarInfoGeneration
	): Promise<boolean> {
		const tenant = this.#context.requireTenant();
		const edge = await this.#context.d1
			.select({ narHash: d1Schema.blobReference.narHash })
			.from(d1Schema.blobReference)
			.where(
				and(
					eq(d1Schema.blobReference.tenant, tenant),
					cacheIdentityCondition(
						d1Schema.blobReference.cacheKind,
						d1Schema.blobReference.cacheName,
						cache.scope
					),
					eq(d1Schema.blobReference.storePathHash, metadata.storePathHash),
					eq(d1Schema.blobReference.generation, generation),
					eq(d1Schema.blobReference.narHash, metadata.narHash)
				)
			)
			.get();

		return edge !== undefined;
	}

	// Share one input gate and charge batch across concurrent socket and
	// verification settlements. The charge batch validates the advisory probe;
	// callers publish the returned narinfo only after the gate has released.
	async materialiseBatched(
		logger: Logger,
		request: MaterialiseRequest
	): Promise<BatchedMaterialiseOutcome> {
		return new Promise<BatchedMaterialiseOutcome>((resolve, reject) => {
			this.materialiseQueue.push({ request, resolve, reject });
			this.materialiseDrain ??= this.drainMaterialiseQueue(logger);
		});
	}

	/**
	Whether Nix can fetch `generation` of the path with `path.narHash` as its
	NAR. A charged generation can have lost its NAR, and the charge read does
	not show that, so callers that answer from a charge check this as well.
	The availability read repairs a missing narinfo object when the NAR is
	present. Call it outside the input gate.

	The answer can go stale before the caller's gate: a replacement upload can
	make the path servable after this read. The caller then treats a served
	path as unserved, which is harmless, because its client negotiates the
	path again and finds it present.
	*/
	async servesGeneration(
		cache: ResolvedCache,
		path: Pick<UploadPathNegotiation, 'storePathHash' | 'narHash'>,
		generation: NarInfoGeneration
	): Promise<boolean> {
		const versions = await this.#narInfoObjects.servableNarInfoVersions(cache, [
			path.storePathHash
		]);
		const served = versions.get(path.storePathHash);

		return served?.generation === generation && served.narHash === path.narHash;
	}

	/**
	Reads, before the caller's input gate, whether a commit of the reserved
	generation was charged in D1. A charged generation is committed even
	before its narinfo object is published, and it stays committed while the
	path's row keeps it. Pass the result to {@link releaseReservation} inside
	the gate.
	*/
	async readReservation(
		cache: ResolvedCache,
		path: Pick<UploadPathNegotiation, 'storePathHash' | 'narHash'>,
		generation: NarInfoGeneration
	): Promise<ReservationRead> {
		const mark = this.reservationCharges.mark();
		const isCharged = await this.isGenerationCharged(cache, path, generation);
		return { generation, isCharged, mark };
	}

	/**
	Releases an upload's reservation of a path's narinfo row. Every caller that
	gives up a reservation goes through this method. Call it inside the input
	gate that decides the outcome, with the result of
	{@link readReservation} for the same generation.

	The read decides the outcome only while it is current. The charge batch is
	the only writer of reference edges, so a read that showed no charge is
	current unless the batch charged a commit of the reservation after the
	read. The result is then `stale-read`, and the row stays.

	Started commits of the same path and NAR share one reservation, so the row
	stays while another started commit uses it. The result is then
	`committed-current` when the read showed the generation charged, and
	`shared` otherwise. Without another started commit, the row is reclaimed
	unless it has changed or its commit was charged.

	A reclaim removes the path from every retention root in the same gate. The
	path has no row afterwards, so every target belongs to the reclaimed
	reservation. Once the gate reopens, a newer generation of the path can
	attach its own targets, which a later removal would take.

	A failed upload stops counting as a started commit of the reservation when
	the result fails it. Another upload of the reservation that fails before
	this upload clears its pending row then reclaims the row, which neither
	upload would otherwise do.
	*/
	async releaseReservation(
		request: ReservationRelease
	): Promise<ReservationReleaseResult> {
		const result = await this.decideRelease(request);
		if (
			result !== 'committed-current' &&
			result !== 'stale-read' &&
			request.reason === 'failed-upload' &&
			request.isStillSettleable?.() !== false
		) {
			this.#uploadState.releaseStartedCommit(request.uploadId);
		}
		return result;
	}
}
