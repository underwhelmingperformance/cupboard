import { type Logger, rootLogger } from '@cupboard/logger';
import {
	type CacheScope,
	type NarInfoGeneration,
	nixSha256HashSchema,
	type NixSha256HashString,
	type StorePathHash,
	storePathHashSchema,
	type TenantId
} from '@cupboard/nix-store/scalars';
import { type VerifyReportInput } from '@cupboard/protocol/reports';
import {
	type IsoTimestamp,
	isoTimestamp,
	isoTimestampSchema
} from '@cupboard/protocol/scalars';
import {
	type CommitBlobDeclaration,
	narInfoAvailabilitySubrequests,
	type SessionId,
	type UploadGraceFact,
	type UploadId,
	uploadIdSchema,
	type UploadPathNegotiation,
	type UploadStatusResponse
} from '@cupboard/protocol/upload';
import { mapWithConcurrency } from '@cupboard/shared/concurrency';
import {
	and,
	asc,
	eq,
	exists,
	getTableColumns,
	inArray,
	isNotNull,
	isNull,
	lte,
	ne,
	notInArray,
	or,
	type SQL,
	sql
} from 'drizzle-orm';
import { z } from 'zod';

import { type DeclaredNarVerification } from '../blob/nar-verify.ts';
import { recordedNarInfoMetadata } from '../blob/narinfo-object-metadata.ts';
import { registryAllowsIncarnation } from '../blob/object-incarnation.ts';
import {
	type CanonicalIncarnation,
	type StagedBlobPromotion
} from '../blob/promote-blob.ts';
import { r2BadDigestCode, r2ErrorCode } from '../blob/r2-errors.ts';
import {
	type CacheId,
	cacheScopeFromRow,
	type ResolvedCache
} from '../db/cache.ts';
import * as d1Schema from '../db/d1-schema.ts';
import * as schema from '../db/schema.ts';
import {
	ObjectIncarnationReservationContendedError,
	PublicationExpiryPendingError,
	PublicationStateChangedError,
	StagedObjectDigestMismatchError,
	StoredUploadMetadataInvalidError,
	SubrequestSliceExceededError,
	TenantWritesStoppedError,
	UploadedObjectNotFoundError
} from '../errors.ts';
import {
	maxVerificationRpcRows,
	narInfoObjectKey,
	narInfoObjectPrefix,
	narObjectKey,
	narObjectKeyPrefix,
	narObjectKeySuffix,
	type R2ObjectKey,
	type RequestOrigin
} from '../http/http.ts';
import { errorFacts } from '../observability/refusal-log.ts';
import {
	type EligibleRetryClock,
	type RetryFailureCategory,
	RetryPolicy
} from '../policy/retry.ts';

import { type AttestationsService } from './attestations-service.ts';
import { maxOutgoingConnections } from './bulk.ts';
import {
	type CommitPipelineService,
	type NarInfoReplacement,
	type PrefetchedMaterialisationFacts,
	type ReservationRead
} from './commit-pipeline-service.ts';
import { contendedRetryDelayMs } from './contended-retry.ts';
import { type SchemaDatabase, type ServerContext } from './context.ts';
import { type DeletionQueueService } from './deletion-queue-service.ts';
import { confirmGrace, parseStoredGraceDecision } from './grace-decision.ts';
import {
	type JsonValueList,
	jsonValueList,
	jsonValueLists
} from './json-list.ts';
import { type NarInfoObjectsService } from './narinfo-objects-service.ts';
import {
	logPromotionAttemptFailed,
	type PromotedPath,
	type PromotionRecord,
	type UploadConclusion
} from './promotion-record.ts';
import { PublicationStore } from './publication-store.ts';
import {
	ReconcileQueueService,
	type ReconcileTarget,
	subrequestsPerReconcileEdgeQuery,
	subrequestsPerReconcileProbe,
	subrequestsPerReconcileRemoval,
	subrequestsPerReconcileRestore
} from './reconcile-queue-service.ts';
import { liveNarInfoPage, pendingUploadOfLiveCache } from './removed-cache.ts';
import { type RetentionService } from './retention-service.ts';
import { RetryClockService } from './retry-clock-service.ts';
import {
	affordableSubrequestOperations,
	subrequestsAvailable
} from './subrequest-slice.ts';
import {
	type CanonicalBlob,
	parseStoredUploadPathMetadata
} from './upload-metadata.ts';
import { UploadRetrySchedule } from './upload-retry-schedule.ts';
import {
	type AbsentPublication,
	isAwaitingVerdict,
	type UploadStateService
} from './upload-state-service.ts';
import {
	sendCacheRemovedVerdict,
	sendConcededVerdict,
	sendUploadVerdict,
	uploadVerdictFrame
} from './upload-verdict.ts';
import {
	raceVerificationOperation,
	withRenewedVerificationClaim
} from './verification-claim-lease.ts';
import { WorkSequenceService } from './work-sequence-service.ts';

type NarInfoRow = typeof schema.narInfos.$inferSelect;
type PendingUploadRow = typeof schema.pendingUploads.$inferSelect;

// Before settling any rows, a pass reads the shared blob rows and the tenant's
// presence rows for the whole page. The page contains at most the number of
// distinct NAR hashes allowed in one `IN (...)` list, so each read requires one
// D1 call.
export const pendingSettlePrefetchSubrequests = 2;

const maxExpiredPublicationsPerRun = 25;
// Expiry reads its state again at most this many times when the state changes
// during its D1 and R2 reads.
const maxExpiryReads = 3;

// A claim reads this many claimable rows beyond the rows that it needs, so it
// can skip the expired rows of up to 25 operations, which is the number that
// one expiry run removes.
const claimWindowMargin = maxExpiredPublicationsPerRun;

const publicationExpiryCursorKey = 'maintenance:publication-expiry-cursor';

const publicationExpiryRetryKey = 'maintenance:publication-expiry-retry-at';

const publicationExpiryRetryMs = 10 * 60 * 1000;

const publicationExpiryCursorSchema = z.object({
	recoveryDeadline: z.string(),
	id: z.string()
});

// Classifying one committed-recovery candidate reads the path's committed
// reference edge. A reuse row skips this read.
const settleClassifySubrequests = 1;

// Preparing one row reads the NAR's current incarnation, the row's committed
// reference edge, and the shared blob row from which the narinfo is rendered.
const settlePrepareSubrequests = 3;

// Charging one commit probes the tenant's quota, then runs a D1 batch
// containing the status, usage, reference-edge and presence changes.
const settleChargeSubrequests = 2;

// Publication reads the shared blob row and publisher, writes the narinfo
// object, and removes the private staging object.
const settlePublishSubrequests = 4;

// Re-reading one row's shared blob row and presence row uses one D1 batch
// and one R2 head.
const settleRowProbeSubrequests = 2;

// Reclaiming a reserved narinfo row reads its reference edge and can remove
// its private staging object.
const settleReclaimSubrequests = 2;

// If charging reports that the tenant is over quota, the service reads the
// blob and presence rows again, charges a second time, and reclaims the
// reserved narinfo row. The row does not reach the publication read. The result
// is unknown until the first charge completes, so every row reserves enough
// calls for the more expensive result.
const settleOverQuotaSubrequests =
	settleRowProbeSubrequests +
	settleChargeSubrequests +
	settleReclaimSubrequests;

// If charging reports that the tenant is inactive, or the upload's object is
// missing, the service reads whether the generation was charged. For a charged
// generation it then checks that Nix can fetch the path, which can repair the
// path's narinfo object, and reads the generation's publisher.
const settleChargedReleaseSubrequests = 1 + narInfoAvailabilitySubrequests + 1;

/**
The maximum number of D1 and R2 calls needed to process one pending row without
decoding its NAR.

Every row uses the same maximum because the result is unknown before the
first charge completes.
*/
export const subrequestsPerPendingSettleRow =
	settleClassifySubrequests +
	settlePrepareSubrequests +
	settleChargeSubrequests +
	Math.max(
		settlePublishSubrequests,
		settleOverQuotaSubrequests,
		settleChargedReleaseSubrequests
	);

// Promotion reserves and activates an incarnation through D1, copies the
// staging bytes through R2, writes the blob row, and confirms the incarnation.
// A failure can also queue an object deletion.
const settlePromoteSubrequests = 17;

/**
The maximum number of D1 and R2 calls needed to apply one recorded verdict.

Applying a verdict runs the same reservation, charge and publication as
settling a row without a decode, and promotes the upload's bytes as well. It
skips the classification read, because the queue consumer has already
classified the row. A page of verdicts also requires the same prefetch as a
page of pending rows.

The maximum includes the cases in which charging reports that the tenant
is over quota or inactive.
*/
export const subrequestsPerRecordedVerdict =
	subrequestsPerPendingSettleRow -
	settleClassifySubrequests +
	settlePromoteSubrequests;

const pendingDecodeFreeCursorKey =
	'maintenance:verification-decode-free-cursor';

// Where the queue consumer's next claim continues reading when expired rows,
// or rows of another kind, fill the start of the readiness order.
const verificationClaimCursorKey = 'maintenance:verification-claim-cursor';

// The rotating cursor uses readiness and upload ID, in the query's order.
// Rescheduling or removing a row must not change the saved position.
export const recordedVerdictCursorKey = 'maintenance:verdict-drain-cursor';

/**
What one page of the verdict drain did. `applied` counts the verdicts that
completed their upload. `resolved` also counts verdicts that the page
discarded because they no longer applied. A page that resolved none is the
stall signal, since the number of recorded verdicts can rise while a page
runs. The page skips a verdict that another pass in this object is
applying, and `beingApplied` counts those verdicts. A page that skipped
every verdict that it read is not a stall.
*/
export interface RecordedVerdictPage {
	readonly applied: number;
	readonly resolved: number;
	/**
	The verdicts in the page that the page tried and left in place.
	*/
	readonly unresolved: number;
	/**
	The verdicts in the page that another pass in this object was applying.
	The page neither resolved them nor failed on them.
	*/
	readonly beingApplied: number;
}

function parseReadinessCursor(value: unknown): ReadinessCursor | undefined {
	const parsed = readinessCursorSchema.safeParse(value);

	return parsed.success ? parsed.data : undefined;
}

type DecodeFreeCandidateKind = 'reuse' | 'recovery';

const readinessCursorSchema = z.strictObject({
	id: uploadIdSchema,
	readyAt: z.union([z.literal(''), isoTimestampSchema])
});

type ReadinessCursor = z.infer<typeof readinessCursorSchema>;
type ReadyPendingUploadRow = PendingUploadRow & {
	readonly readyAt: string;
};

interface ClaimablePage {
	readonly now: Date;
	readonly limit: number;
	readonly filter?: SQL;
	readonly after?: ReadinessCursor;
	// The rows to read beyond `limit`. The default is `claimWindowMargin`.
	readonly margin?: number;
}

interface DecodeFreeCursorState {
	readonly next: DecodeFreeCandidateKind;
	readonly reuse?: ReadinessCursor;
	readonly recovery?: ReadinessCursor;
}

interface ClaimableWindow {
	readonly ids: readonly UploadId[];
	// The window's last row, when the window was full.
	readonly scannedTo?: ReadinessCursor;
}

interface DecodeFreeCandidatePage {
	readonly rows: readonly ReadyPendingUploadRow[];
	readonly scannedTo?: ReadinessCursor;
}

interface ClaimableTail {
	readonly start: ReadinessCursor;
	readonly window: ClaimableWindow;
	// Whether the scan reached the last claimable row, including a scan after
	// the stored position that starts again after the first window.
	readonly isScanEnd: boolean;
}

interface VerifyClaim {
	readonly batch: PendingVerificationBatch;
	readonly continuation?: ReadinessCursor;
	readonly isScanEnd: boolean;
	readonly now: Date;
}

// A scan through the claimable rows that reached the end while publication
// expiry waited for its retry time. `sequence` is the work sequence at that
// time.
interface FinishedScan {
	readonly until: number;
	readonly sequence: number;
}

function compareReadiness(
	left: ReadinessCursor,
	right: ReadinessCursor
): number {
	if (left.readyAt !== right.readyAt) {
		return left.readyAt < right.readyAt ? -1 : 1;
	}
	if (left.id === right.id) {
		return 0;
	}
	return left.id < right.id ? -1 : 1;
}

// Where the next claim's second window starts. When the batch took every row
// that the window yielded, the next claim continues after the window. When
// this window also reached the last claimable row, the next claim continues
// after its own first window. When the batch took some of the window's rows,
// the next claim continues after the last of them. When the batch took none,
// the next claim starts where this window started.
function tailContinuation(
	tail: ClaimableTail,
	batch: { readonly claims: readonly { readonly uploadId: UploadId }[] },
	pendings: readonly { readonly id: UploadId; readonly readyAt: string }[]
): ReadinessCursor | undefined {
	const claimed = new Set(batch.claims.map((claim) => claim.uploadId));
	if (tail.window.ids.every((id) => claimed.has(id))) {
		return tail.window.scannedTo;
	}
	const last = pendings.findLast(
		(pending) => claimed.has(pending.id) && tail.window.ids.includes(pending.id)
	);
	return last === undefined
		? tail.start
		: readinessCursorSchema.parse({ id: last.id, readyAt: last.readyAt });
}

// A page that reached its limit resumes after its last row. A shorter page
// resumes after its window when the window was full. When the window was not
// full, the scan reached the last claimable row, so the next claim wraps to the
// start.
function withDecodeFreePosition(
	state: DecodeFreeCursorState,
	kind: DecodeFreeCandidateKind,
	page: DecodeFreeCandidatePage,
	limit: number
): DecodeFreeCursorState {
	const last = page.rows.at(-1);
	const position =
		page.rows.length < limit && page.scannedTo !== undefined
			? page.scannedTo
			: last === undefined
				? undefined
				: readinessCursorSchema.parse({ id: last.id, readyAt: last.readyAt });
	const reuse = kind === 'reuse' ? position : state.reuse;
	const recovery = kind === 'recovery' ? position : state.recovery;
	return {
		next: state.next,
		...(reuse !== undefined && { reuse }),
		...(recovery !== undefined && { recovery })
	};
}

function parseDecodeFreeCursorState(value: unknown): DecodeFreeCursorState {
	if (typeof value !== 'object' || value === null) {
		return { next: 'reuse' };
	}

	const stored = value as Record<string, unknown>;
	const reuse = readinessCursorSchema.safeParse(stored.reuse);
	const recovery = readinessCursorSchema.safeParse(stored.recovery);
	const next = stored.next === 'recovery' ? 'recovery' : 'reuse';

	return {
		next,
		...(reuse.success && { reuse: reuse.data }),
		...(recovery.success && { recovery: recovery.data })
	};
}

function otherDecodeFreeCandidateKind(
	kind: DecodeFreeCandidateKind
): DecodeFreeCandidateKind {
	return kind === 'reuse' ? 'recovery' : 'reuse';
}

function edgeKey(
	cache: CacheScope,
	storePathHash: string,
	generation: NarInfoGeneration,
	narHash: string
): string {
	return JSON.stringify([cache, storePathHash, generation, narHash]);
}

// Returns the maximum D1 and R2 calls needed to repair an observation.
function repairSubrequests(observation: RowObservation): number {
	if (!observation.isNarPresent) {
		return subrequestsPerReconcileRemoval;
	}

	return observation.narInfoObject === 'current'
		? 0
		: subrequestsPerReconcileRestore;
}

function reconcileCandidates(
	observations: readonly (RowObservation | undefined)[]
): NarInfoRow[] {
	return observations
		.filter(
			(observation): observation is RowObservation =>
				observation !== undefined &&
				(!observation.isNarPresent || observation.narInfoObject !== 'current')
		)
		.map((observation) => observation.row);
}

/**
The state of a row's narinfo object. An `obsolete` object records the URL of
an earlier incarnation of the NAR, which recovery has replaced. An
`unrecorded` object was written before narinfo metadata existed.
Authenticated reads and the availability probe refuse such an object, but a
public read serves it.
*/
type NarInfoObjectState = 'current' | 'missing' | 'obsolete' | 'unrecorded';

interface ExpiryState {
	readonly operation?: typeof schema.publicationOperations.$inferSelect;
	readonly pending?: PendingUploadRow;
	readonly metadata?: UploadPathNegotiation;
	readonly cache?: ResolvedCache;
	readonly row?: NarInfoRow;
}

type ExpiryOutcome =
	| { readonly kind: 'done' | 'changed' }
	| {
			readonly kind: 'cleared';
			readonly cleared: PendingUploadRow;
			readonly verdict: 'servable' | 'absent';
	  };

// The state of the generation in the path's row, as expiry reads it before its
// gate: no charged commit, a charged commit whose narinfo object is published,
// or a charged commit that Nix cannot fetch because its NAR is missing. The
// read of an uncharged reservation goes to `releaseReservation` in the gate.
type ExpiryCommit =
	| { readonly kind: 'uncharged'; readonly read?: ReservationRead }
	| { readonly kind: 'servable' | 'unservable' };

// What a pass reads about an upload's charged generation before its gate:
// whether Nix can fetch the generation, and the upload's verdict when it can.
interface ChargedGeneration {
	readonly isServed: boolean;
	readonly verdict: 'servable' | 'absent';
}

const unservedGeneration: ChargedGeneration = {
	isServed: false,
	verdict: 'absent'
};

function expiryStateKey(state: ExpiryState): string {
	return JSON.stringify({
		operation: state.operation ?? 'none',
		pending: state.pending ?? 'none',
		cache:
			state.cache === undefined
				? 'none'
				: { id: state.cache.id, generation: state.cache.generation },
		row:
			state.row === undefined
				? 'none'
				: { generation: state.row.generation, narHash: state.row.narHash }
	});
}

interface RowObservation {
	readonly row: NarInfoRow;
	readonly isNarPresent: boolean;
	readonly narInfoObject: NarInfoObjectState;
}

function narInfoObjectState(
	object: R2Object | undefined,
	narKey: R2ObjectKey
): NarInfoObjectState {
	if (object === undefined) {
		return 'missing';
	}

	const narUrl = recordedNarInfoMetadata(object)?.narUrl;

	if (narUrl === undefined) {
		return 'unrecorded';
	}

	return narUrl === narKey ? 'current' : 'obsolete';
}

/**
Runs probes with the same outgoing-connection bound as reconciliation.
*/
export function mapVerificationProbes<T, U>(
	items: readonly T[],
	probe: (item: T, index: number) => Promise<U>
): Promise<U[]> {
	return mapWithConcurrency(items, maxOutgoingConnections, probe);
}

/**
The result of reconciling one row. `failed` means that a D1, R2 or narinfo
publication error interrupted the repair and the row still needs attention.
*/
type ReconcileOutcome = 'removed' | 'restored' | 'unchanged' | 'failed';

interface ReconcileCounts {
	readonly removed: number;
	readonly restored: number;
}

function reconcileCounts(outcome: ReconcileOutcome): ReconcileCounts {
	if (outcome === 'removed') {
		return { removed: 1, restored: 0 };
	}

	if (outcome === 'restored') {
		return { removed: 0, restored: 1 };
	}

	return { removed: 0, restored: 0 };
}

/**
The consumer must fetch and verify `r2Key` unless `reuse` is true. A reuse
claim refers to canonical bytes that were verified when they were promoted,
so the consumer must not decode them again. `blob` is the client's
declaration of the staged object's file hash and size, present only for a
fresh upload committed with one.
*/
export interface PendingVerification {
	readonly uploadId: UploadId;
	readonly storePathHash: StorePathHash;
	readonly r2Key: R2ObjectKey;
	readonly narHash: NixSha256HashString;
	readonly narSize: number;
	readonly reuse: boolean;
	readonly blob?: CommitBlobDeclaration;
	readonly recoveryDeadline?: string;
}

function promotionOf(
	verdict: Extract<HeldVerdict, { readonly kind: 'verified' | 'promoted' }>
): PromotionState {
	if (verdict.kind === 'promoted') {
		return { kind: 'already-promoted' };
	}

	if (verdict.canonicalWrite === undefined) {
		return { kind: 'copy' };
	}

	return { kind: 'written', incarnation: verdict.canonicalWrite.incarnation };
}

function copiedBlob(
	verification: DeclaredNarVerification
): CanonicalBlob | undefined {
	if (
		!verification.ok ||
		verification.fileHash === undefined ||
		verification.fileSize === undefined
	) {
		return undefined;
	}

	return { fileHash: verification.fileHash, fileSize: verification.fileSize };
}

function declaredBlob(
	pending: PendingUploadRow
): CommitBlobDeclaration | undefined {
	if (pending.declaredFileHash === null || pending.declaredFileSize === null) {
		return undefined;
	}

	return {
		fileHash: pending.declaredFileHash,
		fileSize: pending.declaredFileSize
	};
}

// A copy replaces the facts of the previous attempt. It keeps a reservation
// that an earlier fused write may still have used.
function copyAttempt(
	current: PromotionRecord | undefined,
	attempt: Omit<PromotionRecord, 'mode' | 'reservation'>
): PromotionRecord {
	return {
		mode: 'copy',
		...attempt,
		...(current?.reservation !== undefined && {
			reservation: current.reservation
		})
	};
}

// The written incarnation is live, so the upload no longer gives it up.
function withoutReservation(
	current: PromotionRecord | undefined,
	incarnation: number
): PromotionRecord {
	if (current === undefined) {
		return { mode: 'fused' };
	}

	if (current.reservation?.incarnation !== incarnation) {
		return current;
	}

	const { reservation: _activated, ...rest } = current;

	return rest;
}

// The facts of a fused write that a verdict reports. The write's incarnation
// stays reserved until a promotion activates it.
function writtenAttempt(
	owner: string,
	verdict: VerificationVerdict
): PromotionRecord | undefined {
	if (
		(verdict.kind !== 'verified' && verdict.kind !== 'abandoned') ||
		verdict.canonicalWrite === undefined
	) {
		return undefined;
	}

	const { incarnation, bytes, durationMs } = verdict.canonicalWrite;
	const code =
		verdict.kind === 'abandoned'
			? verdict.r2ErrorCode
			: !verdict.verification.ok &&
				  verdict.verification.reason === 'file-hash-mismatch'
				? r2BadDigestCode
				: undefined;

	return {
		mode: 'fused',
		bytes,
		durationMs,
		...(code !== undefined && { r2ErrorCode: code }),
		reservation: { incarnation, owner }
	};
}

// Returns `undefined` when the stored metadata cannot be read. A failure that
// the caller is already reporting can be that same unreadable metadata.
function storedStorePathHash(
	pending: PendingUploadRow
): StorePathHash | undefined {
	try {
		return parseStoredUploadPathMetadata(pending.id, pending.metadataJson)
			.storePathHash;
	} catch (error) {
		if (error instanceof StoredUploadMetadataInvalidError) {
			return undefined;
		}

		throw error;
	}
}

function promotedPath(
	pending: PendingUploadRow,
	metadata: UploadPathNegotiation
): PromotedPath {
	return {
		uploadId: pending.id,
		storePathHash: metadata.storePathHash,
		narHash: metadata.narHash
	};
}

/**
An object that the queue consumer wrote at a reserved incarnation for an
upload that will not be published from it.
*/
interface UnpublishedWrite {
	readonly narHash: NixSha256HashString;
	readonly incarnation: number;
}

interface HeldVerdicts {
	readonly abandoned: PendingUploadRow[];
	readonly unownedWrites: UnpublishedWrite[];
}

/**
The answer to a queue consumer that asks to write a declared upload's
canonical object itself. `revoked` means that the consumer's pass no longer
owns the claim. `declined` means that an earlier attempt for the upload
failed, so the consumer verifies it and the Durable Object copies it.
*/
export type CanonicalWriteReservation =
	| CanonicalIncarnation
	| { readonly kind: 'revoked' }
	| { readonly kind: 'declined' };

// The owner must accompany every later renewal and verdict. `truncated` means
// that the row or byte limit left work for another pass.
export interface PendingVerificationBatch {
	readonly owner: string;
	readonly claims: readonly PendingVerification[];
	readonly truncated: boolean;
}

type PendingVerificationChunk = Omit<PendingVerificationBatch, 'owner'>;

/**
The consumer's write of a declared upload's canonical object, made while it
verified the upload. The Durable Object reserved `incarnation` for the claim
owner before the consumer started writing. `bytes` counts the compressed
bytes that the consumer read, and `durationMs` is the time from the start of
the read until the write ended.
*/
export interface CanonicalWrite {
	readonly incarnation: number;
	readonly bytes: number;
	readonly durationMs: number;
}

// The queue consumer's verdict for one claimed upload. Older consumers can
// report `promoted` after writing the canonical object. Current consumers report
// `verified`. A `verified` verdict includes `canonicalWrite` when the consumer
// streamed the staged object into a reserved incarnation; the object exists
// only if verification succeeded. Otherwise the Durable Object copies the
// staged object. An `abandoned` verdict includes `canonicalWrite` when the
// write failed, and `r2ErrorCode` when an R2 error stopped it.
export type VerificationVerdict =
	| {
			readonly kind: 'verified';
			readonly verification: DeclaredNarVerification;
			readonly canonicalWrite?: CanonicalWrite;
	  }
	| { readonly kind: 'promoted' }
	| { readonly kind: 'missing' }
	| {
			readonly kind: 'abandoned';
			readonly canonicalWrite?: CanonicalWrite;
			readonly r2ErrorCode?: number;
	  };

/**
How a verified upload's canonical object comes to exist: the Durable Object
copies the staged object, the consumer has written it at a reserved
incarnation, or it already exists.
*/
export type PromotionState =
	| { readonly kind: 'copy' }
	| { readonly kind: 'written'; readonly incarnation: number }
	| { readonly kind: 'already-promoted' };

export interface VerificationResult {
	readonly uploadId: UploadId;
	readonly verdict: VerificationVerdict;
}

// The verdicts stored on an upload row until a pass can apply them. An
// `abandoned` result releases the lease immediately and is not stored.
const narVerificationSchema = z.union([
	z.strictObject({
		ok: z.literal(true),
		fileHash: nixSha256HashSchema.optional(),
		fileSize: z.number().optional()
	}),
	z.strictObject({
		ok: z.literal(false),
		reason: z.literal('nar-hash-mismatch'),
		actualNarHash: z.string()
	}),
	z.strictObject({
		ok: z.literal(false),
		reason: z.literal('nar-size-mismatch'),
		actualNarSize: z.number()
	}),
	z.strictObject({ ok: z.literal(false), reason: z.literal('undecodable') }),
	z.strictObject({
		ok: z.literal(false),
		reason: z.literal('file-size-mismatch'),
		actualFileSize: z.number()
	}),
	z.strictObject({
		ok: z.literal(false),
		reason: z.literal('file-hash-mismatch')
	})
]);

const canonicalWriteSchema = z.strictObject({
	incarnation: z.number().int().positive(),
	bytes: z.number().int().nonnegative(),
	durationMs: z.number().nonnegative()
});

const heldVerdictSchema = z.discriminatedUnion('kind', [
	z.strictObject({
		kind: z.literal('verified'),
		verification: narVerificationSchema,
		canonicalWrite: canonicalWriteSchema.optional()
	}),
	z.strictObject({ kind: z.literal('promoted') }),
	z.strictObject({ kind: z.literal('missing') })
]);

type HeldVerdict = z.output<typeof heldVerdictSchema>;

// The recorded owner fences verdict application. If the current claim owner
// differs, the verdict is stale and must not be applied.
const recordedVerdictSchema = z.strictObject({
	owner: z.string(),
	verdict: heldVerdictSchema
});

type RecordedVerdict = z.output<typeof recordedVerdictSchema>;

/**
Parses a recorded verdict, or returns `undefined` if this build cannot read
it.

The column contains text. JSON written by an older build can fail the current
schema, and malformed JSON fails during parsing. The caller clears either
value so the drain can continue with later verdicts.
*/
function parseRecordedVerdict(
	recordedVerdictJson: string | null
): RecordedVerdict | undefined {
	if (recordedVerdictJson === null) {
		return undefined;
	}

	let document: unknown;

	try {
		document = JSON.parse(recordedVerdictJson);
	} catch {
		return undefined;
	}

	const parsed = recordedVerdictSchema.safeParse(document);

	return parsed.success ? parsed.data : undefined;
}

interface HeldVerdictRow extends RecordedVerdict {
	readonly pending: ReadyPendingUploadRow;
}

/**
One page of held verdicts, with the number of verdicts the read discarded
because the row's claim moved on. A discarded verdict leaves the page but is
still work the pass completed.
*/
interface HeldVerdictPage {
	readonly held: readonly HeldVerdictRow[];
	readonly discarded: number;
}

interface PreparedSettle {
	readonly pending: typeof schema.pendingUploads.$inferSelect;
	readonly metadata: UploadPathNegotiation;
	readonly generation: NarInfoGeneration;
	readonly replacement?: NarInfoReplacement;
	readonly owner: string;
}

/**
The committed reference edges returned by a read and the store path hashes
included in that read. The edge is unknown for every excluded hash.
*/
interface CommittedEdges {
	readonly keys: ReadonlySet<string>;
	readonly covered: ReadonlySet<StorePathHash>;
}

/**
A verdict that is ready to materialise and the upload row from the start of
the pass. The row provides the values needed to fence the later clear.
*/
interface ReadyRecordedVerdict {
	readonly held: PendingUploadRow;
	readonly settle: PreparedSettle;
}

// `contended` leaves the upload pending until another upload's reservation of
// its path commits or fails.
type PreparedVerdict =
	| { readonly kind: 'ready'; readonly settle: PreparedSettle }
	| { readonly kind: 'applied' }
	| { readonly kind: 'ignored' }
	| { readonly kind: 'contended' };

type PreparedWithoutDecode =
	PreparedVerdict | { readonly kind: 'requires-decode' };

type PendingReservation =
	| {
			readonly kind: 'reserved';
			readonly generation: NarInfoGeneration;
			readonly replacement?: NarInfoReplacement;
	  }
	| { readonly kind: 'applied' }
	| { readonly kind: 'ignored' }
	| { readonly kind: 'contended' };

type FinaliseCommittedResult = 'continue' | 'applied' | 'ignored';
type PromotionResult = 'ready' | 'applied' | 'ignored';
type MaterialiseVerifiedResult = 'applied' | 'deferred' | 'ignored';

function claimableReadyAt() {
	return sql<string>`MAX(COALESCE(${schema.pendingUploads.settleRetryAfter}, ''), COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', ${schema.pendingUploads.claimedAt}, '+360 seconds'), ''))`;
}

// A lease older than `verifyClaimLeaseMs` belongs to a pass presumed dead, so
// another pass can claim the row again.
//
// A recorded verdict remains assigned to its claim owner after the lease
// expires. Sending the row to the queue consumer again would repeat the NAR
// decode. A client re-drive revokes the claim, which invalidates the recorded
// verdict and makes the row claimable again.
//
// A row whose commit is running in this instance is never claimable; see
// `CommitPipelineService.runningUploads`.
function claimableFilter(now: Date, running: readonly UploadId[]) {
	const nowIso = isoTimestamp(now);

	return and(
		sql`(${schema.pendingUploads.verdict} = 'pending' OR ${schema.pendingUploads.verdict} = 'committing') AND (${schema.pendingUploads.recordedVerdictJson} IS NULL OR ${schema.pendingUploads.claimOwner} IS NULL) AND ${schema.pendingUploads.settleExhaustion} IS NULL`,
		lte(claimableReadyAt(), nowIso),
		notRunning(running),
		pendingUploadOfLiveCache()
	);
}

function notRunning(running: readonly UploadId[]): SQL | undefined {
	return running.length === 0
		? undefined
		: notInArray(schema.pendingUploads.id, jsonValueList(running));
}

// Selects up to `size` claimable rows after `after`, in readiness order.
// SQLite does not seek the index on a row-value comparison with the readiness
// expression, so a position becomes two seeks: rows with the same readiness
// and a later ID, and rows with a later readiness.
function claimableWindowRows(
	now: Date,
	after: ReadinessCursor | undefined,
	size: number,
	running: readonly UploadId[]
): SQL {
	const columns = sql`${schema.pendingUploads.id} AS id, ${claimableReadyAt()} AS ready_at`;
	const source = sql`${schema.pendingUploads} INDEXED BY pending_upload_fresh_ready_idx`;
	const claimable = claimableFilter(now, running);
	if (after === undefined) {
		return sql`SELECT ${columns} FROM ${source}
			WHERE ${claimable} ORDER BY ${claimableReadyAt()}, ${schema.pendingUploads.id} LIMIT ${size}`;
	}
	const sameReadiness = sql`SELECT ${columns} FROM ${source}
		WHERE ${claimable} AND ${claimableReadyAt()} = ${after.readyAt} AND ${schema.pendingUploads.id} > ${after.id}
		ORDER BY ${schema.pendingUploads.id} LIMIT ${size}`;
	const laterReadiness = sql`SELECT ${columns} FROM ${source}
		WHERE ${claimable} AND ${claimableReadyAt()} > ${after.readyAt}
		ORDER BY ${claimableReadyAt()}, ${schema.pendingUploads.id} LIMIT ${size}`;
	return sql`SELECT id, ready_at FROM (SELECT * FROM (${sameReadiness}) UNION ALL SELECT * FROM (${laterReadiness}))
		ORDER BY ready_at, id LIMIT ${size}`;
}

/**
Builds the update that leases one page of pending uploads to a verification
pass.

The parameter test imports this builder and inspects the generated SQL
without executing it.
*/
export function buildLeaseUpdate(
	database: SchemaDatabase,
	uploadIds: JsonValueList<UploadId>,
	claimedAt: IsoTimestamp,
	owner: string
) {
	return database
		.update(schema.pendingUploads)
		.set({ claimedAt, claimOwner: owner, commitReleased: false })
		.where(inArray(schema.pendingUploads.id, uploadIds));
}

// Claims form a contiguous prefix in ID order. The row limit and cumulative
// uncompressed size of fresh rows bound the prefix. Reuse rows contribute zero
// bytes to the size. Always admit the first fresh row so a single NAR larger
// than `maxNarBytes` can make progress. `truncated` records that claimable rows
// remain.
function chunkClaims(
	pendings: readonly (typeof schema.pendingUploads.$inferSelect)[],
	limit: number,
	maxNarBytes?: number
): PendingVerificationChunk {
	const claims: PendingVerification[] = [];
	let bytes = 0;
	let hasFresh = false;

	for (const pending of pendings) {
		if (claims.length === limit) {
			return { claims, truncated: true };
		}

		const metadata = parseStoredUploadPathMetadata(
			pending.id,
			pending.metadataJson
		);
		const isReuse = pending.r2Key === narObjectKey(metadata.narHash);
		const cost = isReuse ? 0 : metadata.narSize;

		if (
			maxNarBytes !== undefined &&
			hasFresh &&
			cost > 0 &&
			bytes + cost > maxNarBytes
		) {
			return { claims, truncated: true };
		}

		const blob = isReuse ? undefined : declaredBlob(pending);

		claims.push({
			uploadId: pending.id,
			storePathHash: metadata.storePathHash,
			r2Key: pending.r2Key,
			narHash: metadata.narHash,
			narSize: metadata.narSize,
			reuse: isReuse,
			...(pending.recoveryDeadline !== null && {
				recoveryDeadline: pending.recoveryDeadline
			}),
			...(blob !== undefined && { blob })
		});
		bytes += cost;
		hasFresh ||= cost > 0;
	}

	return { claims, truncated: false };
}

export class VerificationService {
	private readonly retryPolicy = new RetryPolicy('verification');
	// Each application removes its own entry when it ends, so an entry means
	// that the application is still running in this object.
	private readonly applyingRecordedVerdicts = new Map<string, UploadId>();
	private finishedScan: FinishedScan | undefined;
	readonly #context: ServerContext;
	private readonly commitPipeline: CommitPipelineService;
	readonly #deletionQueue: DeletionQueueService;
	private readonly narInfoObjects: NarInfoObjectsService;
	private readonly uploadState: UploadStateService;
	readonly #retention: RetentionService;
	readonly #attestations: AttestationsService;
	constructor(
		context: ServerContext,
		commitPipeline: CommitPipelineService,
		deletionQueue: DeletionQueueService,
		narInfoObjects: NarInfoObjectsService,
		uploadState: UploadStateService,
		retention: RetentionService,
		attestations: AttestationsService
	) {
		this.#context = context;
		this.commitPipeline = commitPipeline;
		this.#deletionQueue = deletionQueue;
		this.narInfoObjects = narInfoObjects;
		this.uploadState = uploadState;
		this.#retention = retention;
		this.#attestations = attestations;
	}

	private settleNow(): Date {
		return new Date(this.#context.settleClock.now());
	}

	private async finishExhaustedUpload(
		logger: Logger,
		pending: PendingUploadRow,
		owner: string,
		signal?: AbortSignal
	): Promise<boolean> {
		if (storedStorePathHash(pending) === undefined) {
			// Without the stored metadata the pass cannot find the row's path, so it
			// releases no reservation.
			logger.warn('pending upload metadata cannot be read', {
				uploadId: pending.id,
				reason: 'stored-metadata-invalid'
			});

			return this.concludeExhaustedUpload(
				logger,
				pending,
				owner,
				{ verdict: 'absent', absentPublication: 'fail-publication' },
				signal
			);
		}
		const metadata = parseStoredUploadPathMetadata(
			pending.id,
			pending.metadataJson
		);
		const reserved = this.narInfoRow(pending.cacheId, metadata.storePathHash);
		const read =
			reserved?.narHash === metadata.narHash
				? await this.commitPipeline.readReservation(
						this.cache(pending.cacheId),
						metadata,
						reserved.generation
					)
				: undefined;
		const failed = {
			verdict: 'absent' as const,
			absentPublication: 'fail-publication' as const
		};
		const resolution = await this.watchingDemotion(
			pending,
			metadata,
			async (isDemoted) => {
				// The verdict of a charged generation applies while the path's row
				// keeps the generation, which the gate checks.
				const charged =
					read?.isCharged === true
						? await this.chargedGeneration(pending, metadata, read.generation)
						: unservedGeneration;
				return this.#context.criticalSection(async () => {
					if (!this.ownsActiveClaim(owner, pending, signal)) {
						return;
					}
					const row = this.narInfoRow(pending.cacheId, metadata.storePathHash);
					if (row?.narHash !== metadata.narHash) {
						return failed;
					}
					// The row changed after the read, so a later pass decides.
					if (read?.generation !== row.generation) {
						return;
					}
					const result = await this.commitPipeline.releaseReservation({
						uploadId: pending.id,
						cache: this.cache(pending.cacheId),
						path: metadata,
						generation: row.generation,
						reason: 'failed-upload',
						read,
						isStillSettleable: () =>
							this.ownsActiveClaim(owner, pending, signal)
					});
					if (
						result === 'stale-read' ||
						!this.ownsActiveClaim(owner, pending, signal)
					) {
						return;
					}
					if (result !== 'committed-current') {
						return failed;
					}
					// Nix cannot fetch the charged path. The upload gives up its share
					// of the reservation, and its retention decisions do not apply.
					if (!charged.isServed || isDemoted()) {
						this.uploadState.releaseStartedCommit(pending.id);
						return {
							verdict: 'absent' as const,
							absentPublication: 'keep-publication-accepted' as const
						};
					}
					const grace = parseStoredGraceDecision(pending.graceDecisionJson);
					const confirmed = confirmGrace(
						this.#context,
						this.#retention,
						this.cache(pending.cacheId),
						metadata.storePathHash,
						row.generation,
						metadata.narHash,
						grace
					);
					if (!confirmed.matched) {
						return;
					}
					this.commitPipeline.attachRootTarget(
						this.cache(pending.cacheId),
						pending.attachRootName,
						metadata.storePathHash,
						metadata.storePath,
						pending.retentionEpoch
					);
					await this.inheritAfterCommit(pending, metadata, row.generation);
					await new ReconcileQueueService(this.#context).enqueue(undefined, [
						{ cacheId: pending.cacheId, storePathHash: metadata.storePathHash }
					]);
					// The path is published with this upload's NAR. When another upload
					// made the charge, the verdict is `absent`, and the operation stays
					// accepted so that a resend is answered from the published path.
					return {
						verdict: charged.verdict,
						absentPublication: 'keep-publication-accepted' as const
					};
				});
			}
		);
		if (
			resolution === undefined ||
			!this.ownsActiveClaim(owner, pending, signal)
		) {
			return false;
		}

		return this.concludeExhaustedUpload(
			logger,
			pending,
			owner,
			resolution,
			signal
		);
	}

	private async concludeExhaustedUpload(
		logger: Logger,
		pending: PendingUploadRow,
		owner: string,
		resolution: {
			readonly verdict: UploadConclusion['outcome'] &
				UploadStatusResponse['status'];
			readonly absentPublication: AbsentPublication;
		},
		signal?: AbortSignal
	): Promise<boolean> {
		// A failed delete of a legacy upload's staged object keeps its row for
		// another attempt. A publication's staged object is deleted after the
		// clear has recorded the operation's outcome, and orphan staging collection
		// removes the object if that delete fails.
		const isPublication =
			new PublicationStore(this.#context).get(pending.id) !== undefined;
		if (!isPublication) {
			await this.deleteStagingObject(pending);
			signal?.throwIfAborted();
			if (!this.ownsActiveClaim(owner, pending, signal)) {
				return false;
			}
		}
		const didClearAndDelete = async () => {
			await this.uploadState.clearDeliveredNarRefresh(pending.id);
			if (!this.ownsActiveClaim(owner, pending, signal)) {
				return false;
			}
			const cleared = await this.uploadState.clearPendingUpload(
				pending.id,
				{ logger, outcome: resolution.verdict },
				owner,
				resolution.absentPublication
			);
			if (cleared === undefined) {
				return false;
			}
			this.notifyWaiters(cleared, resolution.verdict);
			if (isPublication) {
				await this.deleteStagingObjectBestEffort(pending, signal);
			}
			return true;
		};
		return isPublication
			? this.whileDeletingStaging(pending, didClearAndDelete)
			: didClearAndDelete();
	}

	private cache(cacheId: CacheId): ResolvedCache {
		return this.#context.cacheRepository.resolvedForId(cacheId);
	}

	private beginRetryRows(
		owner: string,
		rows: readonly PendingUploadRow[],
		clock: EligibleRetryClock
	): PendingUploadRow[] {
		const now = this.#context.settleClock.now();
		const eligible: PendingUploadRow[] = [];
		const awaitingFilter = or(
			eq(schema.pendingUploads.verdict, 'pending'),
			eq(schema.pendingUploads.verdict, 'committing')
		);

		for (const pending of rows) {
			const startedAt = pending.retryStartedActiveMs ?? clock.elapsedAt(now);
			const exhaustion = this.retryPolicy.exhaustion({
				failures: pending.settleFailures,
				eligibleAgeMs: clock.ageAt(startedAt, now)
			});
			const updated = this.#context.db
				.update(schema.pendingUploads)
				.set({
					retryStartedActiveMs: startedAt,
					...(exhaustion !== undefined && {
						settleExhaustion: exhaustion,
						settleRetryAfter: isoTimestamp(new Date(now)),
						recordedVerdictJson: sql`null`,
						claimedAt: sql`null`,
						claimOwner: sql`null`
					})
				})
				.where(
					and(
						eq(schema.pendingUploads.id, pending.id),
						eq(schema.pendingUploads.claimOwner, owner),
						sql`(${schema.pendingUploads.recoveryDeadline} IS NULL OR ${schema.pendingUploads.recoveryDeadline} > ${new Date().toISOString()})`,
						this.recordedVerdictFilter(pending),
						awaitingFilter
					)
				)
				.returning()
				.all();

			if (exhaustion === undefined) {
				eligible.push(...updated);
			}
		}

		return eligible;
	}

	private async inheritAfterCommit(
		pending: typeof schema.pendingUploads.$inferSelect,
		metadata: UploadPathNegotiation,
		generation: NarInfoGeneration
	): Promise<void> {
		await this.#attestations.queueInheritance(
			this.cache(pending.cacheId),
			metadata.storePathHash,
			generation,
			metadata.narHash,
			pending.id
		);
	}

	// Re-read the session after settlement awaits because `attachSession` can
	// move the waiter to a reconnected socket. A repair of a publication creates
	// a new pending row with the same ID and a new accepted sequence, and that
	// row's session waits for the repair. Read only the row of the same
	// acceptance, and use the captured row's session after settlement has
	// removed that row.
	private currentSessionId(pending: PendingUploadRow): SessionId | null {
		const row = this.#context.db
			.select({ sessionId: schema.pendingUploads.sessionId })
			.from(schema.pendingUploads)
			.where(
				and(
					eq(schema.pendingUploads.id, pending.id),
					eq(schema.pendingUploads.acceptedSequence, pending.acceptedSequence)
				)
			)
			.get();

		return row === undefined ? pending.sessionId : row.sessionId;
	}

	private async publicationVerdict(
		pending: PendingUploadRow,
		metadata: UploadPathNegotiation,
		generation: NarInfoGeneration
	): Promise<'servable' | 'absent'> {
		const status = await this.commitPipeline.publicationStatus(
			this.cache(pending.cacheId),
			pending.id,
			metadata,
			generation
		);
		return status === 'committed' ? 'servable' : 'absent';
	}

	// Whether Nix can fetch an upload's charged generation, and the verdict for
	// the upload when it can. Only the upload that made the charge receives
	// `servable`. Call it inside `watchingDemotion`, and treat the path as not
	// served when demotion removes it before the gate decides.
	private async chargedGeneration(
		pending: PendingUploadRow,
		metadata: UploadPathNegotiation,
		generation: NarInfoGeneration
	): Promise<ChargedGeneration> {
		const isServed = await this.commitPipeline.servesGeneration(
			this.cache(pending.cacheId),
			metadata,
			generation
		);
		if (!isServed) {
			return unservedGeneration;
		}

		return {
			isServed,
			verdict: await this.publicationVerdict(pending, metadata, generation)
		};
	}

	// Demotion deletes a narinfo object without changing the path's row, so a
	// gate that compares the row cannot detect it. Watch the path from the check
	// that the gate relies on until the gate decides.
	private async watchingDemotion<T>(
		pending: PendingUploadRow,
		metadata: UploadPathNegotiation,
		run: (isDemoted: () => boolean) => Promise<T>
	): Promise<T> {
		return this.#context.narInfoDemotions.watching(
			pending.cacheId,
			[metadata.storePathHash],
			(demotions) => run(() => demotions.wasDemoted(metadata.storePathHash))
		);
	}

	private notifyWaiters(
		pending: typeof schema.pendingUploads.$inferSelect,
		status: UploadStatusResponse['status']
	): void {
		const sessionId = this.currentSessionId(pending);

		if (sessionId === null) {
			return;
		}

		sendUploadVerdict(this.#context, sessionId, pending, status);
	}

	// A session that did not accept `conceded-verdict` receives `absent`.
	private notifyConceded(
		pending: PendingUploadRow,
		narHash: NixSha256HashString,
		grace: UploadGraceFact
	): void {
		const sessionId = this.currentSessionId(pending);

		if (sessionId === null) {
			return;
		}

		sendConcededVerdict(this.#context, sessionId, pending, narHash, grace);
	}

	// A session that did not accept `cache-removed-verdict` receives `absent`.
	private notifyCacheRemoved(pending: PendingUploadRow): void {
		const sessionId = this.currentSessionId(pending);

		if (sessionId === null) {
			return;
		}

		sendCacheRemovedVerdict(
			this.#context,
			sessionId,
			pending,
			uploadVerdictFrame(this.#context, pending, 'absent')
		);
	}

	private async prepareRecordedVerdict(
		logger: Logger,
		captured: PendingUploadRow,
		verification: DeclaredNarVerification,
		promotion: PromotionState,
		owner: string,
		signal?: AbortSignal
	): Promise<PreparedVerdict> {
		const uploadId = captured.id;
		await this.uploadState.migratePendingNarRefreshMarkers(uploadId);
		signal?.throwIfAborted();
		const pending = this.#context.db
			.select()
			.from(schema.pendingUploads)
			.where(
				and(
					eq(schema.pendingUploads.id, uploadId),
					eq(schema.pendingUploads.claimOwner, owner),
					sql`(${schema.pendingUploads.recoveryDeadline} IS NULL OR ${schema.pendingUploads.recoveryDeadline} > ${new Date().toISOString()})`,
					this.recordedVerdictFilter(captured)
				)
			)
			.get();

		if (pending === undefined || !isAwaitingVerdict(pending)) {
			return { kind: 'ignored' };
		}

		const metadata = parseStoredUploadPathMetadata(
			pending.id,
			pending.metadataJson
		);
		const effectivePromotion: PromotionState =
			pending.r2Key === narObjectKey(metadata.narHash)
				? { kind: 'already-promoted' }
				: promotion;
		const reservation = await this.reservePendingRow(
			logger,
			pending,
			metadata,
			owner,
			signal,
			verification.ok
		);

		if (reservation.kind !== 'reserved') {
			return reservation;
		}
		const { generation, replacement } = reservation;

		const finalised = await this.finaliseIfAlreadyCommitted(
			logger,
			pending,
			metadata,
			generation,
			owner,
			signal
		);

		if (finalised !== 'continue') {
			return { kind: finalised };
		}

		const promotionResult = await this.promoteForCommit(
			logger,
			pending,
			metadata,
			generation,
			verification,
			effectivePromotion,
			owner,
			signal
		);

		if (promotionResult !== 'ready') {
			return { kind: promotionResult };
		}

		return {
			kind: 'ready',
			settle: { pending, metadata, generation, replacement, owner }
		};
	}

	private async prepareWithoutDecode(
		logger: Logger,
		pending: typeof schema.pendingUploads.$inferSelect,
		owner: string,
		signal?: AbortSignal
	): Promise<PreparedWithoutDecode> {
		await this.uploadState.migratePendingNarRefreshMarkers(pending.id);
		signal?.throwIfAborted();

		if (!this.ownsActiveClaim(owner, pending, signal)) {
			return { kind: 'ignored' };
		}

		const metadata = parseStoredUploadPathMetadata(
			pending.id,
			pending.metadataJson
		);
		const isReuse = pending.r2Key === narObjectKey(metadata.narHash);

		if (!isReuse) {
			const reserved = this.narInfoRow(pending.cacheId, metadata.storePathHash);

			if (reserved === undefined) {
				return { kind: 'requires-decode' };
			}

			const isCommitted = await this.commitPipeline.isGenerationCommitted(
				this.cache(pending.cacheId),
				metadata,
				reserved.generation
			);

			if (!this.ownsActiveClaim(owner, pending, signal)) {
				return { kind: 'ignored' };
			}

			if (!isCommitted) {
				return { kind: 'requires-decode' };
			}
		} else if (!(await this.isCurrentNarPresent(metadata.narHash))) {
			await this.uploadState.markCanonicalNarMissing(metadata.narHash);
			throw new UploadedObjectNotFoundError(pending.r2Key);
		}

		const reservation = await this.reservePendingRow(
			logger,
			pending,
			metadata,
			owner,
			signal
		);

		if (reservation.kind !== 'reserved') {
			return reservation;
		}

		const finalised = await this.finaliseIfAlreadyCommitted(
			logger,
			pending,
			metadata,
			reservation.generation,
			owner,
			signal
		);

		if (finalised !== 'continue') {
			return { kind: finalised };
		}

		if (!isReuse) {
			return { kind: 'requires-decode' };
		}

		const promotion = await this.promoteForCommit(
			logger,
			pending,
			metadata,
			reservation.generation,
			{ ok: true },
			{ kind: 'already-promoted' },
			owner,
			signal
		);

		if (promotion !== 'ready') {
			return { kind: promotion };
		}

		return {
			kind: 'ready',
			settle: {
				pending,
				metadata,
				generation: reservation.generation,
				replacement: reservation.replacement,
				owner
			}
		};
	}

	private collectPreparedWithoutDecode(
		prepared: PreparedWithoutDecode,
		pending: PendingUploadRow,
		owner: string,
		ready: PreparedSettle[]
	): number {
		switch (prepared.kind) {
			case 'applied': {
				return 1;
			}
			case 'ready': {
				ready.push(prepared.settle);

				return 0;
			}
			case 'requires-decode': {
				this.releaseLease(pending.id, owner, pending);

				return 0;
			}
			case 'contended': {
				this.deferContended(pending, owner);

				return 0;
			}
			case 'ignored': {
				return 0;
			}
		}
	}

	/**
	Leaves an upload pending while another upload's reservation of its path
	has not committed, and retries it after {@link contendedRetryDelayMs}. An
	upload with a recorded verdict keeps its claim, so the retry applies the
	verdict without decoding the NAR again. Any other upload releases its
	claim.
	*/
	private deferContended(pending: PendingUploadRow, owner: string): void {
		const awaitingFilter = or(
			eq(schema.pendingUploads.verdict, 'pending'),
			eq(schema.pendingUploads.verdict, 'committing')
		);
		const hasRecordedVerdict = pending.recordedVerdictJson !== null;
		const now = this.#context.settleClock.now();
		const delayMs = contendedRetryDelayMs(Date.parse(pending.createdAt), now);
		const retryAt = isoTimestamp(new Date(now + delayMs));
		this.#context.db
			.update(schema.pendingUploads)
			.set({
				settleRetryAfter: retryAt,
				...(!hasRecordedVerdict && {
					claimedAt: sql`null`,
					claimOwner: sql`null`
				})
			})
			.where(
				and(
					eq(schema.pendingUploads.id, pending.id),
					eq(schema.pendingUploads.claimOwner, owner),
					sql`(${schema.pendingUploads.recoveryDeadline} IS NULL OR ${schema.pendingUploads.recoveryDeadline} > ${new Date().toISOString()})`,
					this.recordedVerdictFilter(pending),
					awaitingFilter
				)
			)
			.run();
	}

	// `isVerified` is whether the upload's bytes are valid. Only valid bytes
	// replace a committed path whose NAR is missing.
	private async reservePendingRow(
		logger: Logger,
		pending: typeof schema.pendingUploads.$inferSelect,
		metadata: UploadPathNegotiation,
		owner: string,
		signal?: AbortSignal,
		isVerified = true
	): Promise<PendingReservation> {
		if (!this.ownsActiveClaim(owner, pending, signal)) {
			return { kind: 'ignored' };
		}

		const reserved = await this.commitPipeline.reserveNarInfoRow(
			this.cache(pending.cacheId),
			metadata,
			pending.retentionEpoch,
			() => this.ownsActiveClaim(owner, pending, signal)
		);
		const replacement =
			isVerified && reserved?.kind === 'lost'
				? await this.planLostPathReplacement(pending, metadata, owner, signal)
				: undefined;

		if (
			reserved === undefined ||
			!this.ownsActiveClaim(owner, pending, signal)
		) {
			return { kind: 'ignored' };
		}

		if (replacement !== undefined) {
			return {
				kind: 'reserved',
				generation: replacement.row.generation,
				replacement
			};
		}

		if (isVerified && reserved.kind === 'lost') {
			return this.concedeToWinner(logger, pending, metadata, owner);
		}

		if (reserved.kind === 'lost' || reserved.kind === 'cache-removed') {
			const cleared = await this.uploadState.clearPendingUploadAndStaging(
				pending.id,
				pending.r2Key,
				metadata.narHash,
				{ logger, outcome: 'absent' },
				owner
			);

			if (cleared === undefined) {
				return { kind: 'ignored' };
			}

			if (reserved.kind === 'cache-removed') {
				this.notifyCacheRemoved(cleared);
			} else {
				this.notifyWaiters(cleared, 'absent');
			}

			return { kind: 'applied' };
		}

		return { kind: 'reserved', generation: reserved.generation };
	}

	/**
	Gives way to another upload of the path that reserved the path's row first.
	The concession waits until that upload is committed, because until then it
	can still fail verification and release the row. The session receives the
	winner's NAR hash in the verdict.
	*/
	private async concedeToWinner(
		logger: Logger,
		pending: PendingUploadRow,
		metadata: UploadPathNegotiation,
		owner: string
	): Promise<PendingReservation> {
		const concession = await this.commitPipeline.concedeToCommittedWinner(
			logger,
			this.cache(pending.cacheId),
			{
				uploadId: pending.id,
				metadata,
				stagingKey: pending.r2Key,
				graceDecision: parseStoredGraceDecision(pending.graceDecisionJson),
				attachRootName: pending.attachRootName ?? undefined,
				owner
			}
		);

		if (concession.kind === 'contended') {
			return concession;
		}

		if (concession.cleared === undefined) {
			return { kind: 'ignored' };
		}

		this.notifyConceded(
			concession.cleared,
			concession.narHash,
			concession.grace
		);

		return { kind: 'applied' };
	}

	/**
	Plans the replacement of the path's committed row by this upload when the
	row's NAR is missing. The row stays until the charge of the upload's own
	generation succeeds, and that charge's gate replaces it. A failed,
	refused or late charge therefore leaves the row as it was. A charge that
	reaches D1 without the replacement leaves an edge for the planned
	generation, which the plan's queued cleanup removes after the charge's
	deadline.

	The NAR is read before the plan, and the replacement checks only that the
	row is unchanged. Another upload can restore the NAR in place in between.
	The upload then replaces a served path with its own verified bytes for the
	same store path, after its own commit is durable, so the path stays
	served.
	*/
	private async planLostPathReplacement(
		pending: typeof schema.pendingUploads.$inferSelect,
		metadata: UploadPathNegotiation,
		owner: string,
		signal?: AbortSignal
	): Promise<NarInfoReplacement | undefined> {
		const cache = this.cache(pending.cacheId);
		const row = this.narInfoRow(cache.id, metadata.storePathHash);
		if (
			row === undefined ||
			row.narHash === metadata.narHash ||
			!(await this.narInfoObjects.hasCommittedReference(cache, row)) ||
			(await this.isCurrentNarPresent(row.narHash))
		) {
			return undefined;
		}
		const planned = await this.commitPipeline.planReplacement(
			cache,
			metadata,
			row,
			{
				retentionEpoch: pending.retentionEpoch,
				recoveryDeadline: parseStoredGraceDecision(pending.graceDecisionJson)
					?.recoveryDeadline,
				isStillOwned: () => this.ownsActiveClaim(owner, pending, signal),
				queueCleanup: (handle, replacement, chargeDeadline) => {
					this.#deletionQueue.queueReplacementCleanup(
						handle,
						cache,
						replacement,
						chargeDeadline
					);
				}
			}
		);
		if (planned === undefined) {
			return undefined;
		}
		return {
			...planned,
			// The transaction keeps every write that this makes, so check the lost
			// row before removing the cleanup.
			removeLost: (handle) => {
				const current = handle
					.select({
						generation: schema.narInfos.generation,
						narHash: schema.narInfos.narHash
					})
					.from(schema.narInfos)
					.where(
						and(
							eq(schema.narInfos.cacheId, cache.id),
							eq(schema.narInfos.storePathHash, planned.lost.storePathHash)
						)
					)
					.get();
				return (
					current?.generation === planned.lost.generation &&
					current.narHash === planned.lost.narHash &&
					this.#deletionQueue.cancelReplacementCleanup(
						handle,
						cache.id,
						planned.row.storePathHash,
						planned.row.generation
					) &&
					this.#deletionQueue.removeNarInfoRow(handle, planned.lost)
				);
			}
		};
	}

	// A crash can leave a committed generation and its pending marker after the
	// private staging bytes have been deleted. Re-decoding that row would turn a
	// successful upload into a mismatch, so finish the remaining bookkeeping from
	// the committed reference and narinfo object.
	private async finaliseIfAlreadyCommitted(
		logger: Logger,
		pending: typeof schema.pendingUploads.$inferSelect,
		metadata: UploadPathNegotiation,
		generation: NarInfoGeneration,
		owner: string,
		signal?: AbortSignal
	): Promise<FinaliseCommittedResult> {
		return this.watchingDemotion(pending, metadata, (isDemoted) =>
			this.finaliseIfCommittedWhileWatched(
				logger,
				pending,
				metadata,
				generation,
				owner,
				isDemoted,
				signal
			)
		);
	}

	// When the committed check finds the narinfo object and the NAR present, the
	// NAR can still go missing before the gate. Demotion then deletes the narinfo
	// object without changing the path's row, which the gate compares. The path
	// is therefore watched from the check until the gate, and a demoted path is
	// treated as not committed. The ordinary saga restores the NAR only when the
	// upload still has staged bytes; a reuse upload, or one whose staged bytes
	// are gone, ends as `absent`.
	private async finaliseIfCommittedWhileWatched(
		logger: Logger,
		pending: typeof schema.pendingUploads.$inferSelect,
		metadata: UploadPathNegotiation,
		generation: NarInfoGeneration,
		owner: string,
		isDemoted: () => boolean,
		signal?: AbortSignal
	): Promise<FinaliseCommittedResult> {
		const isCommitted = await this.commitPipeline.isGenerationCommitted(
			this.cache(pending.cacheId),
			metadata,
			generation
		);
		if (!this.ownsActiveClaim(owner, pending, signal)) {
			return 'ignored';
		}
		// The generation can be committed while its NAR is missing. Promotion
		// then restores the NAR from this upload's bytes.
		if (!isCommitted || !(await this.isCurrentNarPresent(metadata.narHash))) {
			return 'continue';
		}
		// The verdict applies while the path's row keeps the generation, which
		// the gate checks.
		const verdict = await this.publicationVerdict(
			pending,
			metadata,
			generation
		);
		return this.whileDeletingStaging(pending, async () => {
			const cleared = await this.#context.criticalSection(async () =>
				isDemoted()
					? 'continue'
					: this.finaliseIfAlreadyCommittedLocked(
							logger,
							pending,
							metadata,
							generation,
							verdict,
							owner,
							signal
						)
			);
			if (cleared === 'continue' || cleared === 'ignored') {
				return cleared;
			}

			this.notifyWaiters(cleared, verdict);
			await this.uploadState.concludeClearedUpload(cleared, {
				logger,
				outcome: verdict
			});
			await this.deleteStagingObjectBestEffort(pending, signal);

			return 'applied';
		});
	}

	private async finaliseIfAlreadyCommittedLocked(
		logger: Logger,
		pending: typeof schema.pendingUploads.$inferSelect,
		metadata: UploadPathNegotiation,
		generation: NarInfoGeneration,
		verdict: 'servable' | 'absent',
		owner: string,
		signal?: AbortSignal
	): Promise<'continue' | 'ignored' | PendingUploadRow> {
		if (!this.ownsActiveClaim(owner, pending, signal)) {
			return 'ignored';
		}

		// The flush applies captured grace after the durable charge. An interruption
		// between these operations leaves the committed generation and its pending
		// grace decision in different states. Reapply the decision before notifying
		// waiters and clearing the pending row. The identity check and monotonic
		// update make repeated application safe.
		const graceDecision = parseStoredGraceDecision(pending.graceDecisionJson);
		const confirmed = confirmGrace(
			this.#context,
			this.#retention,
			this.cache(pending.cacheId),
			metadata.storePathHash,
			generation,
			metadata.narHash,
			graceDecision
		);

		// The row moved during the committed-edge check, so the conclusion is
		// stale. Settling on it would report the wrong row and drop the grant. Let
		// the ordinary saga verify the current row under its authoritative charge
		// fence.
		if (!confirmed.matched) {
			return 'continue';
		}

		// Attach the run root while the confirmation's identity proof still applies.
		// The uninterrupted flush uses the same fence.
		this.commitPipeline.attachRootTarget(
			this.cache(pending.cacheId),
			pending.attachRootName,
			metadata.storePathHash,
			metadata.storePath,
			pending.retentionEpoch
		);

		await this.inheritAfterCommit(pending, metadata, generation);
		if (!this.ownsActiveClaim(owner, pending, signal)) {
			return 'ignored';
		}
		return (
			this.uploadState.clearPendingUploadRow(
				pending.id,
				{ logger, outcome: verdict },
				owner
			) ?? 'ignored'
		);
	}

	private async promoteForCommit(
		logger: Logger,
		pending: typeof schema.pendingUploads.$inferSelect,
		metadata: UploadPathNegotiation,
		generation: NarInfoGeneration,
		verification: DeclaredNarVerification,
		promotion: PromotionState,
		owner: string,
		signal?: AbortSignal
	): Promise<PromotionResult> {
		signal?.throwIfAborted();

		if (!verification.ok) {
			const didApply = await this.failReservedUpload(
				logger,
				pending,
				metadata,
				generation,
				'mismatch',
				owner,
				signal
			);
			return didApply ? 'applied' : 'ignored';
		}

		// Stream the R2 write outside the input gate. A replacement owner reserves
		// a greater object version and cannot adopt bytes from the revoked owner.
		// Re-enter the gate to check ownership before activating the object and
		// writing `blob_state`.
		if (promotion.kind !== 'already-promoted') {
			if (!this.ownsActiveClaim(owner, pending, signal)) {
				return 'ignored';
			}

			const isStillOwned = () => this.ownsActiveClaim(owner, pending, signal);
			const startedAt = Date.now();
			let staged: StagedBlobPromotion | undefined;

			try {
				staged =
					promotion.kind === 'written'
						? await this.uploadState.stageWrittenBlob(
								metadata,
								promotion.incarnation,
								owner,
								isStillOwned
							)
						: await this.uploadState.stageStagingBlob(
								pending.r2Key,
								metadata,
								copiedBlob(verification),
								owner,
								isStillOwned
							);
			} catch (error) {
				if (promotion.kind === 'written') {
					throw error;
				}

				const isMismatch = error instanceof StagedObjectDigestMismatchError;
				const code = r2ErrorCode(isMismatch ? error.cause : error);
				const attempt = {
					bytes: verification.fileSize ?? 0,
					durationMs: Date.now() - startedAt,
					...(code !== undefined && { r2ErrorCode: code })
				};
				this.uploadState.recordPromotion(pending.id, owner, (current) =>
					copyAttempt(current, attempt)
				);

				if (!isMismatch) {
					logPromotionAttemptFailed(logger, promotedPath(pending, metadata), {
						mode: 'copy',
						outcome: 'failed',
						...attempt
					});

					throw error;
				}

				const didApply = await this.failReservedUpload(
					logger,
					pending,
					metadata,
					generation,
					'mismatch',
					owner,
					signal
				);
				return didApply ? 'applied' : 'ignored';
			}

			if (
				staged === undefined ||
				!this.ownsActiveClaim(owner, pending, signal)
			) {
				return 'ignored';
			}

			if (promotion.kind === 'copy') {
				const attempt = {
					bytes: staged.canonical.fileSize,
					durationMs: Date.now() - startedAt
				};
				this.uploadState.recordPromotion(pending.id, owner, (current) =>
					copyAttempt(current, attempt)
				);
			}

			if (staged.requiresNarInfoRefresh) {
				await this.uploadState.markPendingNarRefresh(pending.id);
			}

			const activation = await this.#context.criticalSection(async () => {
				if (!this.ownsActiveClaim(owner, pending, signal)) {
					return { result: 'ignored' as const, wasActivated: false };
				}

				const activation = await this.uploadState.commitStagingBlob(
					staged,
					() => this.ownsActiveClaim(owner, pending, signal)
				);

				if (activation === 'retired') {
					if (this.ownsActiveClaim(owner, pending, signal)) {
						await this.uploadState.clearDeliveredNarRefresh(pending.id);
					}
					return { result: 'ignored' as const, wasActivated: false };
				}

				return {
					result: this.ownsActiveClaim(owner, pending, signal)
						? ('ready' as const)
						: ('ignored' as const),
					wasActivated: true
				};
			});

			if (activation.wasActivated) {
				if (promotion.kind === 'written') {
					this.uploadState.recordPromotion(pending.id, owner, (current) =>
						withoutReservation(current, promotion.incarnation)
					);
				}

				await this.uploadState.clearCanonicalNarMissing(metadata.narHash);

				if (this.uploadState.hasPendingNarRefresh(pending.id)) {
					await this.#context.env.MAINTENANCE_QUEUE.send({
						kind: 'narinfo-refresh',
						narHash: metadata.narHash
					});
					await this.#context.criticalSection(async () => {
						if (this.ownsActiveClaim(owner, pending, signal)) {
							await this.uploadState.clearDeliveredNarRefresh(pending.id);
						}
					});
				}
			}

			return activation.result;
		}

		return 'ready';
	}

	// A failed batch prefetch must fall back to per-path probes. One transient D1
	// fault must not abort the verification pass.
	private async prefetchedFactsFor(
		logger: Logger,
		ready: readonly PreparedSettle[],
		signal?: AbortSignal
	): Promise<
		Map<NixSha256HashString, PrefetchedMaterialisationFacts> | undefined
	> {
		try {
			signal?.throwIfAborted();
			return await raceVerificationOperation(
				this.commitPipeline.prefetchMaterialisationFacts(
					ready.map((item) => item.metadata.narHash)
				),
				signal
			);
		} catch {
			signal?.throwIfAborted();
			logger.warn(
				'prefetch materialisation facts failed; falling back to per-path probes',
				{
					kind: 'materialisation',
					count: ready.length,
					reason: 'prefetch-failed'
				}
			);
			return undefined;
		}
	}

	private async materialiseVerified(
		logger: Logger,
		pending: typeof schema.pendingUploads.$inferSelect,
		metadata: UploadPathNegotiation,
		generation: NarInfoGeneration,
		replacement: NarInfoReplacement | undefined,
		prefetched: PrefetchedMaterialisationFacts | undefined,
		owner: string,
		signal?: AbortSignal
	): Promise<MaterialiseVerifiedResult> {
		signal?.throwIfAborted();
		// Promotion creates the object and `blob_state` row, so probe afterwards.
		const probe = await this.commitPipeline.probeMaterialisation(
			metadata,
			prefetched
		);
		signal?.throwIfAborted();

		if (!this.ownsActiveClaim(owner, pending, signal)) {
			return 'ignored';
		}
		const graceDecision = parseStoredGraceDecision(pending.graceDecisionJson);

		let outcome = await this.commitPipeline.materialiseBatched(logger, {
			uploadId: pending.id,
			cache: this.cache(pending.cacheId),
			metadata,
			generation,
			probe,
			graceDecision,
			attachRootName: pending.attachRootName ?? undefined,
			// Verification has already established the bytes, either through a fresh
			// decode or through reuse while the presence edge existed. Do not require
			// tenant ownership here: a tenant does not yet own a hash on its first
			// commit.
			mustOwnBlob: false,
			// Check the claim again inside the charge gate. A competing pass might have
			// removed the row or recorded a terminal verdict during the earlier awaits.
			isStillSettleable: () => this.ownsActiveClaim(owner, pending, signal),
			replacement
		});

		if (outcome.kind === 'deferred') {
			return 'deferred';
		}

		if (outcome.kind === 'gone') {
			return 'ignored';
		}

		// Over quota on the canonical size: if the probe came from a prefetch batch,
		// its `isOwned` flag may be stale (a sibling settled first and charged the
		// blob, so the tenant already owns it). Re-probe once with a fresh read and
		// retry; only a second over-quota result is terminal. The reserve and charge
		// guards are idempotent, so one retry is safe.
		if (prefetched !== undefined && outcome.kind === 'over-quota') {
			const freshProbe =
				await this.commitPipeline.probeMaterialisation(metadata);
			signal?.throwIfAborted();

			if (!this.ownsActiveClaim(owner, pending, signal)) {
				return 'ignored';
			}

			const retried = await this.commitPipeline.materialiseBatched(logger, {
				uploadId: pending.id,
				cache: this.cache(pending.cacheId),
				metadata,
				generation,
				probe: freshProbe,
				mustOwnBlob: false,
				graceDecision,
				attachRootName: pending.attachRootName ?? undefined,
				isStillSettleable: () => this.ownsActiveClaim(owner, pending, signal),
				replacement
			});

			if (retried.kind === 'deferred') {
				return 'deferred';
			}

			if (retried.kind === 'gone') {
				return 'ignored';
			}

			outcome = retried;
		}

		if (outcome.kind === 'over-quota') {
			// Reclaim the reserved narinfo row so reconciliation cannot restore a path
			// without a reference or a corresponding tenant charge.
			const isSettled = await this.failReservedUpload(
				logger,
				pending,
				metadata,
				generation,
				'over-quota',
				owner,
				signal
			);

			return isSettled ? 'applied' : 'ignored';
		}

		// Reclaim the reservation after publication stops before the charge fence.
		// This prevents a later scan from restoring a path without a reference or a
		// corresponding tenant charge.
		if (outcome.kind === 'tenant-inactive') {
			// The grace confirmation runs inside the same gated callback as the
			// identity proof: the input gate reopens the moment that callback
			// completes, so a confirmation outside it could race a delete or
			// recommit queued behind the gate.
			const read = await this.commitPipeline.readReservation(
				this.cache(pending.cacheId),
				metadata,
				generation
			);
			const { reclaim, served } = await this.watchingDemotion(
				pending,
				metadata,
				async (isDemoted) => {
					const charged = read.isCharged
						? await this.chargedGeneration(pending, metadata, generation)
						: unservedGeneration;
					return this.#context.criticalSection(async () => {
						if (!this.ownsActiveClaim(owner, pending, signal)) {
							return {
								reclaim: 'superseded' as const,
								served: unservedGeneration
							};
						}

						const result = await this.commitPipeline.releaseReservation({
							uploadId: pending.id,
							cache: this.cache(pending.cacheId),
							path: metadata,
							generation: generation,
							reason: 'failed-upload',
							read,
							isStillSettleable: () =>
								this.ownsActiveClaim(owner, pending, signal)
						});

						if (!this.ownsActiveClaim(owner, pending, signal)) {
							return {
								reclaim: 'superseded' as const,
								served: unservedGeneration
							};
						}
						if (result !== 'committed-current') {
							return { reclaim: result, served: unservedGeneration };
						}
						// Nix cannot fetch the charged path. The upload gives up its share
						// of the reservation, and its retention decisions do not apply.
						if (!charged.isServed || isDemoted()) {
							this.uploadState.releaseStartedCommit(pending.id);
							return { reclaim: result, served: unservedGeneration };
						}

						// The winning generation must receive this upload's retention
						// decision and run-root attachment before the waiter is notified.
						this.commitPipeline.attachRootTarget(
							this.cache(pending.cacheId),
							pending.attachRootName,
							metadata.storePathHash,
							metadata.storePath,
							pending.retentionEpoch
						);
						confirmGrace(
							this.#context,
							this.#retention,
							this.cache(pending.cacheId),
							metadata.storePathHash,
							generation,
							metadata.narHash,
							graceDecision
						);

						return { reclaim: result, served: charged };
					});
				}
			);

			// A later pass decides with a new read.
			if (reclaim === 'stale-read') {
				return 'ignored';
			}

			if (reclaim === 'committed-current') {
				signal?.throwIfAborted();
				if (served.isServed) {
					await this.inheritAfterCommit(pending, metadata, generation);
				}
				if (!this.ownsActiveClaim(owner, pending, signal)) {
					return 'ignored';
				}
				const cleared = await this.uploadState.clearPendingUpload(
					pending.id,
					{ logger, outcome: served.verdict },
					owner
				);

				if (cleared === undefined) {
					return 'ignored';
				}

				this.notifyWaiters(cleared, served.verdict);

				return 'applied';
			}

			signal?.throwIfAborted();
			if (!this.ownsActiveClaim(owner, pending, signal)) {
				return 'ignored';
			}
			const cleared = await this.uploadState.clearPendingUploadAndStaging(
				pending.id,
				pending.r2Key,
				metadata.narHash,
				{ logger, outcome: 'absent' },
				owner
			);

			if (cleared === undefined) {
				return 'ignored';
			}

			this.notifyWaiters(cleared, 'absent');

			return 'applied';
		}

		if (outcome.kind === 'materialised') {
			// Keep the upload row until the narinfo object is published. An interruption
			// before publication can then re-drive the commit.
			const wasPublished = await this.narInfoObjects.publishNarInfoObjectWhile(
				this.cache(pending.cacheId),
				metadata.storePathHash,
				generation,
				metadata.narHash,
				outcome.narInfo,
				() => this.ownsActiveClaim(owner, pending, signal)
			);

			if (!wasPublished) {
				return 'ignored';
			}

			signal?.throwIfAborted();
			await this.inheritAfterCommit(pending, metadata, generation);
			// Once the narinfo is durable, notify waiters and remove the upload row and
			// private staging bytes.
			const verdict = await this.publicationVerdict(
				pending,
				metadata,
				generation
			);
			if (!this.ownsActiveClaim(owner, pending, signal)) {
				return 'ignored';
			}
			return this.whileDeletingStaging(pending, async () => {
				const cleared = await this.uploadState.clearPendingUpload(
					pending.id,
					{ logger, outcome: verdict },
					owner
				);

				if (cleared === undefined) {
					return 'ignored';
				}

				this.notifyWaiters(cleared, verdict);
				await this.deleteStagingObjectBestEffort(pending, signal);

				return 'applied';
			});
		}

		// A concurrent commit took the path or the blob disappeared. Remove this
		// upload row; the reaper collects any unreferenced object it promoted.
		signal?.throwIfAborted();
		return this.whileDeletingStaging(pending, async () => {
			if (!this.ownsActiveClaim(owner, pending, signal)) {
				return 'ignored';
			}
			const cleared = await this.uploadState.clearPendingUpload(
				pending.id,
				{ logger, outcome: 'absent' },
				owner
			);
			if (cleared === undefined) {
				return 'ignored';
			}

			this.notifyWaiters(cleared, 'absent');
			await this.deleteStagingObject(pending);

			return 'applied';
		});
	}

	// Keeps a publication's staged key in `stagingDeletes` while `run` clears the
	// pending row and deletes the object, so admission does not track the key
	// again before the delete finishes.
	private whileDeletingStaging<T>(
		pending: typeof schema.pendingUploads.$inferSelect,
		run: () => Promise<T>
	): Promise<T> {
		return pending.r2Key === narObjectKey(pending.narHash)
			? run()
			: this.#context.stagingDeletes.around(pending.r2Key, run);
	}

	// Never delete a reuse row's shared canonical object. Other paths can refer to
	// it, and the blob reaper owns its lifetime.
	//
	// For a publication upload, call this only after the transaction that clears
	// the pending row has recorded the operation's outcome. Admission reads the
	// operation after it finds the staged object missing and, when a live
	// operation's object is missing, asks the client to upload the bytes again.
	private async deleteStagingObject(
		pending: typeof schema.pendingUploads.$inferSelect
	): Promise<void> {
		if (pending.r2Key === narObjectKey(pending.narHash)) {
			return;
		}

		await this.#context.stagingDeletes.delete(
			this.#context.env.BLOBS,
			pending.r2Key
		);
	}

	// Do not replace a terminal verdict with a staging-cleanup failure. The orphan
	// collector will retry deletion after the upload grace period.
	private async deleteStagingObjectBestEffort(
		pending: typeof schema.pendingUploads.$inferSelect,
		signal?: AbortSignal
	): Promise<void> {
		try {
			signal?.throwIfAborted();
			await this.deleteStagingObject(pending);
		} catch {
			signal?.throwIfAborted();
			rootLogger().warn(
				'upload completed but its staging object was not deleted',
				{ kind: 'fresh', reason: 'staging-delete-failed' }
			);
		}
	}

	// Reclaim the reserved narinfo row before recording a mismatch or over-quota
	// result. If another pass committed the generation first, that pass retains
	// ownership of the upload row, root and waiter. This prevents a late failure
	// from retiring a servable path.
	private async failReservedUpload(
		logger: Logger,
		pending: typeof schema.pendingUploads.$inferSelect,
		metadata: UploadPathNegotiation,
		generation: NarInfoGeneration,
		verdict: 'mismatch' | 'over-quota' = 'mismatch',
		owner: string,
		signal?: AbortSignal
	): Promise<boolean> {
		signal?.throwIfAborted();
		const read = await this.commitPipeline.readReservation(
			this.cache(pending.cacheId),
			metadata,
			generation
		);
		const reclaim = await this.#context.criticalSection(async () => {
			if (!this.ownsActiveClaim(owner, pending, signal)) {
				return 'superseded' as const;
			}

			const result = await this.commitPipeline.releaseReservation({
				uploadId: pending.id,
				cache: this.cache(pending.cacheId),
				path: metadata,
				generation: generation,
				reason: 'failed-upload',
				read,
				isStillSettleable: () => this.ownsActiveClaim(owner, pending, signal)
			});

			if (!this.ownsActiveClaim(owner, pending, signal)) {
				return 'superseded' as const;
			}
			return result;
		});

		// After `stale-read`, a later pass decides with a new read.
		if (
			reclaim === 'committed-current' ||
			reclaim === 'stale-read' ||
			!this.ownsActiveClaim(owner, pending, signal)
		) {
			return false;
		}

		signal?.throwIfAborted();
		const isSettled = await this.uploadState.markUploadTerminal(
			pending.id,
			verdict,
			logger,
			owner
		);

		if (!isSettled) {
			return false;
		}

		this.notifyWaiters(pending, verdict);
		await this.deleteStagingObjectBestEffort(pending, signal);

		return true;
	}

	// Re-check the NAR under the caller's critical section before restoring the
	// narinfo object. A delete can otherwise remove the NAR after the probe and
	// leave the restored narinfo pointing at a missing NAR.
	private async restoreNarInfoObject(
		row: typeof schema.narInfos.$inferSelect
	): Promise<number> {
		const isNarPresent = await this.isCurrentNarPresent(row.narHash);

		if (!isNarPresent) {
			return 0;
		}

		const narInfo = await this.narInfoObjects.narInfoFromRow(row);

		if (narInfo === undefined) {
			return 0;
		}

		await this.narInfoObjects.putNarInfoObject(
			this.cache(row.cacheId),
			row.storePathHash,
			{
				generation: row.generation,
				narHash: row.narHash,
				narUrl: narInfo.url,
				signatureGeneration:
					row.pendingSignatureGeneration ?? row.signatureGeneration
			},
			narInfo
		);

		return 1;
	}

	private warnSkippedRow(logger: Logger): void {
		logger.warn('narinfo row not reconciled', {
			kind: 'narinfo',
			reason: 'reconcile-failed'
		});
	}

	private reconcileTarget(row: NarInfoRow): ReconcileTarget {
		return {
			cacheId: this.cache(row.cacheId).id,
			storePathHash: row.storePathHash
		};
	}

	private narInfoRow(
		cacheId: CacheId,
		storePathHash: StorePathHash
	): NarInfoRow | undefined {
		const cache = this.cache(cacheId);
		if (this.#context.cacheRepository.isRemoved(cache.id)) {
			return undefined;
		}

		return this.#context.db
			.select()
			.from(schema.narInfos)
			.where(
				and(
					eq(schema.narInfos.cacheId, cache.id),
					eq(schema.narInfos.storePathHash, storePathHash)
				)
			)
			.get();
	}

	// A run in which an operation failed stores the last operation that it
	// examined. The next run starts after that operation and wraps to the start
	// for the rest of its page, so persistent failures do not prevent later
	// operations from expiring.
	private duePublications(
		now: string,
		stored:
			{ readonly recoveryDeadline: string; readonly id: string } | undefined
	) {
		const due = (after?: SQL, limit = maxExpiredPublicationsPerRun) =>
			this.#context.db
				.select()
				.from(schema.publicationOperations)
				.where(
					and(
						eq(schema.publicationOperations.state, 'accepted'),
						lte(schema.publicationOperations.recoveryDeadline, now),
						after
					)
				)
				.orderBy(
					asc(schema.publicationOperations.recoveryDeadline),
					asc(schema.publicationOperations.id)
				)
				.limit(limit)
				.all();
		if (stored === undefined) {
			return due();
		}
		const position = sql`(${schema.publicationOperations.recoveryDeadline}, ${schema.publicationOperations.id})`;
		const cursor = sql`(${stored.recoveryDeadline}, ${stored.id})`;
		const later = due(sql`${position} > ${cursor}`);
		if (later.length === maxExpiredPublicationsPerRun) {
			return later;
		}
		return [
			...later,
			...due(
				sql`${position} <= ${cursor}`,
				maxExpiredPublicationsPerRun - later.length
			)
		];
	}

	// The local state that expiry reads before its remote reads and again
	// inside its gate.
	private expiryState(id: UploadId): ExpiryState {
		const operation = new PublicationStore(this.#context).get(id);
		const pending = this.#context.db
			.select()
			.from(schema.pendingUploads)
			.where(eq(schema.pendingUploads.id, id))
			.get();
		if (pending === undefined) {
			return { operation };
		}
		const metadata = parseStoredUploadPathMetadata(
			pending.id,
			pending.metadataJson
		);
		// After a removal, the scope can resolve to a cache registered again under
		// the same name, which is a different cache.
		const live = this.#context.cacheRepository.resolve(
			this.#context.cacheRepository.scopeForId(pending.cacheId)
		);
		const cache = live?.id === pending.cacheId ? live : undefined;
		return {
			operation,
			pending,
			metadata,
			cache,
			row:
				cache === undefined
					? undefined
					: this.narInfoRow(cache.id, metadata.storePathHash)
		};
	}

	// The commit reads, the narinfo object's publication and the staged object's
	// delete run outside the input gate. When the local state that the reads
	// saw changes before the gate, expiry reads it again.
	private async expirePublication(
		logger: Logger,
		store: PublicationStore,
		operation: typeof schema.publicationOperations.$inferSelect
	): Promise<void> {
		for (let read = 0; read < maxExpiryReads; read += 1) {
			const observed = this.expiryState(operation.id);
			if (observed.operation?.state !== 'accepted') {
				return;
			}
			const outcome = await this.watchingExpiry(observed, async (isDemoted) => {
				const commit = await this.expiryCommit(observed);
				const expire = async () => {
					const expired = await this.#context.criticalSection(() =>
						this.expireObserved(logger, store, observed, commit, isDemoted)
					);
					if (expired.kind !== 'cleared') {
						return expired;
					}
					// The gate recorded the outcome, so the session receives its
					// verdict, and the operation counts as expired, even when the
					// cleanup after the gate fails. Orphan staging collection deletes a
					// staged object that the cleanup leaves.
					this.notifyWaiters(expired.cleared, expired.verdict);
					try {
						await this.uploadState.concludeClearedUpload(expired.cleared, {
							logger,
							outcome: expired.verdict
						});
						if (expired.verdict === 'absent') {
							await this.uploadState.clearDeliveredNarRefresh(
								expired.cleared.id
							);
							await this.deleteStagingObject(expired.cleared);
						}
					} catch (error) {
						logger.warn('publication expiry cleanup failed', {
							operationId: expired.cleared.id,
							error
						});
					}
					return expired;
				};
				const { pending } = observed;
				return pending === undefined ||
					pending.r2Key === narObjectKey(pending.narHash)
					? expire()
					: this.#context.stagingDeletes.around(pending.r2Key, expire);
			});
			if (outcome.kind === 'changed') {
				continue;
			}
			return;
		}
		throw new PublicationStateChangedError();
	}

	// Demotion deletes a narinfo object without changing the path's row, so the
	// state key that the gate compares cannot detect it. Watch the path from the
	// commit read until the gate decides the outcome.
	private async watchingExpiry<T>(
		observed: ExpiryState,
		run: (isDemoted: () => boolean) => Promise<T>
	): Promise<T> {
		const { cache, metadata } = observed;
		if (cache === undefined || metadata === undefined) {
			return run(() => false);
		}

		return this.#context.narInfoDemotions.watching(
			cache.id,
			[metadata.storePathHash],
			(demotions) => run(() => demotions.wasDemoted(metadata.storePathHash))
		);
	}

	// A verification charges the commit in D1 before it publishes the narinfo
	// object, so a charged generation can lack its object. Publish the object
	// here, before the gate completes the operation and its session receives
	// `servable`. A failed publish throws, and the operation stays accepted for
	// the next expiry run.
	private async expiryCommit(observed: ExpiryState): Promise<ExpiryCommit> {
		const { metadata, cache, row } = observed;
		if (
			metadata === undefined ||
			cache === undefined ||
			row?.narHash !== metadata.narHash
		) {
			return { kind: 'uncharged' };
		}
		const read = await this.commitPipeline.readReservation(
			cache,
			metadata,
			row.generation
		);
		if (!read.isCharged) {
			return { kind: 'uncharged', read };
		}
		if (
			await this.commitPipeline.servesGeneration(cache, row, row.generation)
		) {
			return { kind: 'servable' };
		}
		// The charged path may have lost its NAR. The operation expires as
		// `absent` and keeps the path's row, so a later upload of the path
		// restores the NAR or replaces the row.
		return { kind: 'unservable' };
	}

	// Call inside the input gate. `expirePublication` read `observed` and
	// `commit` before the gate. A charged generation stays charged while the
	// path's row keeps it, so `commit` still applies when the state is
	// unchanged.
	private async expireObserved(
		logger: Logger,
		store: PublicationStore,
		observed: ExpiryState,
		commit: ExpiryCommit,
		isDemoted: () => boolean
	): Promise<ExpiryOutcome> {
		const id = observed.operation?.id;
		if (id === undefined) {
			return { kind: 'done' };
		}
		const current = this.expiryState(id);
		if (current.operation?.state !== 'accepted') {
			return { kind: 'done' };
		}
		if (expiryStateKey(current) !== expiryStateKey(observed)) {
			return { kind: 'changed' };
		}
		const { pending, metadata, cache, row } = current;
		if (pending === undefined || metadata === undefined) {
			store.finish(id, 'expired');
			logger.debug('publication recovery expired', {
				operationId: id,
				recoveryDeadline: current.operation.recoveryDeadline
			});
			return { kind: 'done' };
		}
		if (
			cache !== undefined &&
			row !== undefined &&
			commit.kind === 'servable' &&
			!isDemoted()
		) {
			return this.completeExpiring(logger, pending, metadata, cache, row);
		}
		// Only a started commit reserves a narinfo row.
		if (
			cache !== undefined &&
			pending.verdict !== null &&
			commit.kind === 'uncharged' &&
			commit.read !== undefined
		) {
			const result = await this.commitPipeline.releaseReservation({
				uploadId: pending.id,
				cache,
				path: metadata,
				generation: commit.read.generation,
				reason: 'failed-upload',
				read: commit.read
			});
			if (result === 'committed-current' || result === 'stale-read') {
				// A commit was charged after the read before the gate. Read again,
				// so that expiry publishes the narinfo object before it completes
				// the operation.
				return { kind: 'changed' };
			}
		}
		const cleared = this.clearExpiredUpload(pending.id, logger, 'absent');
		store.finish(id, 'expired');
		logger.debug('publication recovery expired', {
			operationId: id,
			recoveryDeadline: current.operation.recoveryDeadline
		});
		return cleared === undefined
			? { kind: 'done' }
			: { kind: 'cleared', cleared, verdict: 'absent' };
	}

	// Completes an expiring operation whose generation is committed, inside the
	// gate that proved it.
	private async completeExpiring(
		logger: Logger,
		pending: PendingUploadRow,
		metadata: UploadPathNegotiation,
		cache: ResolvedCache,
		row: NarInfoRow
	): Promise<ExpiryOutcome> {
		confirmGrace(
			this.#context,
			this.#retention,
			cache,
			metadata.storePathHash,
			row.generation,
			metadata.narHash,
			parseStoredGraceDecision(pending.graceDecisionJson)
		);
		this.commitPipeline.attachRootTarget(
			cache,
			pending.attachRootName,
			metadata.storePathHash,
			metadata.storePath,
			pending.retentionEpoch
		);
		await this.inheritAfterCommit(pending, metadata, row.generation);
		const cleared = this.clearExpiredUpload(pending.id, logger, 'servable');
		return cleared === undefined
			? { kind: 'done' }
			: { kind: 'cleared', cleared, verdict: 'servable' };
	}

	private clearExpiredUpload(
		uploadId: UploadId,
		logger: Logger,
		outcome: 'servable' | 'absent'
	): PendingUploadRow | undefined {
		this.#context.db
			.update(schema.pendingUploads)
			.set({ claimOwner: sql`null` })
			.where(eq(schema.pendingUploads.id, uploadId))
			.run();
		return this.uploadState.clearPendingUploadRow(uploadId, {
			logger,
			outcome
		});
	}

	private async runPublicationExpiry(
		logger: Logger,
		signal?: AbortSignal
	): Promise<void> {
		const store = new PublicationStore(this.#context);
		const { storage } = this.#context.ctx;
		const retryAt = await storage.get(publicationExpiryRetryKey);
		if (typeof retryAt === 'number' && Date.now() < retryAt) {
			// An earlier alarm can run this pass and clear the stored alarm, so arm
			// the retry again.
			await store.armRecoveryAlarm(retryAt);
			return;
		}
		const now = new Date().toISOString();
		let completed = 0;
		let failures = 0;
		try {
			const storedCursor = publicationExpiryCursorSchema.safeParse(
				await storage.get(publicationExpiryCursorKey)
			).data;
			const due = this.duePublications(now, storedCursor);
			for (const operation of due) {
				signal?.throwIfAborted();
				// The teardown drain concludes the operation's pending upload.
				if (store.failIfCacheRemoved(operation)) {
					completed += 1;
					continue;
				}
				try {
					await this.expirePublication(logger, store, operation);
					completed += 1;
				} catch (error) {
					if (signal?.aborted === true) {
						throw error;
					}
					failures += 1;
					logger.error('publication expiry failed', {
						operationId: operation.id,
						error
					});
				}
			}
			store.prune(now);
			const last = due.at(-1);
			if (last !== undefined && failures > 0) {
				await storage.put(publicationExpiryCursorKey, {
					recoveryDeadline: last.recoveryDeadline,
					id: last.id
				});
			} else if (storedCursor !== undefined) {
				await storage.delete(publicationExpiryCursorKey);
			}
		} catch (error) {
			if (signal?.aborted === true) {
				throw error;
			}
			failures += 1;
			logger.error('publication expiry failed', { error });
		}
		// A failed operation stays due. When this run completed nothing and expiry
		// or pruning failed, wait before the next run: the alarm waits, and claiming
		// passes skip expiry until then, so a D1 overload does not make every pass
		// retry the same operations.
		const isStalled = completed === 0 && failures > 0;
		const retryAfter = Date.now() + publicationExpiryRetryMs;
		if (isStalled) {
			await storage.put(publicationExpiryRetryKey, retryAfter);
		} else if (retryAt !== undefined) {
			await storage.delete(publicationExpiryRetryKey);
		}
		// Arm from the run's start time, not the current time. Records that became
		// prunable during the run then wait for their window. With the current time,
		// a dense burst would make more records due during every run, and each run
		// would arm the next one immediately.
		await store.armRecoveryAlarm(isStalled ? retryAfter : Date.parse(now));
	}

	private async probeRow(
		logger: Logger,
		row: NarInfoRow,
		narInfoObject: (row: NarInfoRow) => Promise<R2Object | undefined>
	): Promise<RowObservation | undefined> {
		try {
			const narKey = await this.currentNarKey(row.narHash);

			if (narKey === undefined) {
				return { row, isNarPresent: false, narInfoObject: 'missing' };
			}

			return {
				row,
				isNarPresent: true,
				narInfoObject: narInfoObjectState(await narInfoObject(row), narKey)
			};
		} catch {
			this.warnSkippedRow(logger);

			return undefined;
		}
	}

	private async isCurrentNarPresent(
		narHash: NixSha256HashString
	): Promise<boolean> {
		return (await this.currentNarKey(narHash)) !== undefined;
	}

	// The key of the NAR's current incarnation, when that object is present.
	private async currentNarKey(
		narHash: NixSha256HashString
	): Promise<R2ObjectKey | undefined> {
		const state = await this.#context.d1
			.select({ incarnation: d1Schema.blobState.incarnation })
			.from(d1Schema.blobState)
			.where(
				and(
					eq(d1Schema.blobState.narHash, narHash),
					registryAllowsIncarnation(
						this.#context.d1,
						'nar',
						d1Schema.blobState.narHash,
						d1Schema.blobState.incarnation
					)
				)
			)
			.get();

		if (state === undefined) {
			return undefined;
		}

		const key = narObjectKey(narHash, state.incarnation);

		return (await this.#context.env.BLOBS.head(key)) === null ? undefined : key;
	}

	// A targeted reconciliation checks a small set of unrelated paths, so probe
	// each narinfo object directly instead of listing a prefix.
	private async headNarInfoObject(
		row: NarInfoRow
	): Promise<R2Object | undefined> {
		const key = this.narInfoKey(
			this.#context.requireTenant(),
			this.cache(row.cacheId),
			row.storePathHash
		);

		return (await this.#context.env.BLOBS.head(key)) ?? undefined;
	}

	// The cache's generation is part of the key, so the objects of a deleted
	// cache are not at the keys the cache of the same name reads today.
	private narInfoKey(
		tenant: TenantId,
		cache: ResolvedCache,
		storePathHash: StorePathHash
	): R2ObjectKey {
		return narInfoObjectKey(
			tenant,
			storePathHash,
			cache.scope,
			cache.generation
		);
	}

	// Bound the R2 listing by the batch's last key, not by its row count. An orphan
	// object can outlive its row; counting it against the limit could omit a live
	// row's object and trigger a redundant restore. Within one cache, the
	// `(cache, storePathHash)` scan covers a contiguous R2 key range.
	private async presentNarInfoObjects(
		logger: Logger,
		rows: readonly NarInfoRow[],
		candidateStartAfter: string | undefined
	): Promise<ReadonlyMap<string, R2Object> | undefined> {
		if (rows.length === 0) {
			return new Map();
		}

		const tenant = this.#context.requireTenant();
		const prefix = narInfoObjectPrefix(tenant);

		let minKey: string | undefined;
		let lastKey = '';
		for (const row of rows) {
			const key = this.narInfoKey(
				tenant,
				this.cache(row.cacheId),
				row.storePathHash
			);

			if (key > lastKey) {
				lastKey = key;
			}

			if (minKey === undefined || key < minKey) {
				minKey = key;
			}
		}

		// The scan cursor walks `(cache, storePathHash)`, which diverges from R2 key
		// order because a named cache nests its segment inside the shared narinfo
		// prefix. Resuming after the cursor is only safe when every batch key sorts
		// after it. When a batch key sorts at or before the cursor (a named cache the
		// cursor has already passed in scan order), resuming would skip it and listing
		// from the start could rescan the whole prefix, so fall back to a head per row
		// for this batch instead.
		if (
			candidateStartAfter !== undefined &&
			minKey !== undefined &&
			candidateStartAfter >= minKey
		) {
			return undefined;
		}

		const startAfter = candidateStartAfter;

		const present = new Map<string, R2Object>();
		let cursor: string | undefined;
		let isDone = false;
		let pages = 0;

		try {
			while (!isDone) {
				if (pages === maxOutgoingConnections) {
					logger.warn(
						'narinfo object listing reached its page limit; falling back to heads'
					);

					return undefined;
				}

				// Include the metadata so the scan can compare each recorded NAR URL
				// with the URL of the NAR's current incarnation.
				const listed = await this.#context.env.BLOBS.list({
					prefix,
					include: ['customMetadata'],
					...(cursor === undefined ? { startAfter } : { cursor })
				});
				pages += 1;
				const inRange = listed.objects.filter(
					(object) => object.key <= lastKey
				);

				for (const object of inRange) {
					present.set(object.key, object);
				}

				// An object beyond the batch's last key proves that the range is complete.
				isDone = inRange.length < listed.objects.length || !listed.truncated;
				cursor = listed.truncated ? listed.cursor : undefined;
			}
		} catch {
			// A transient list fault must not abort the whole reconcile; fall back to
			// a per-row head, which keeps each row's own fault isolation.
			logger.warn('narinfo object listing failed; falling back to heads', {
				kind: 'narinfo-list',
				reason: 'list-failed'
			});

			return undefined;
		}

		return present;
	}

	/**
	Reads the committed reference edges for `rows` and reports which store path
	hashes were included in the completed queries.

	A deferred commit reserves its narinfo row before creating a reference
	edge. Requiring the edge stops reconciliation serving a reserved,
	unverified row. The read runs outside the gate; if a commit creates the
	edge afterwards, this pass leaves the row for the next scan.

	The read stops before a query that would exceed the subrequest allowance. `covered`
	contains only the hashes from completed queries. Callers must defer every
	other row because its reference edge is unknown.
	*/
	private async committedEdgeKeys(
		rows: readonly NarInfoRow[]
	): Promise<CommittedEdges> {
		if (rows.length === 0) {
			return { keys: new Set(), covered: new Set() };
		}

		const tenant = this.#context.requireTenant();
		const hashes = [...new Set(rows.map((row) => row.storePathHash))];
		const keys = new Set<string>();
		const covered = new Set<StorePathHash>();

		for (const list of jsonValueLists(hashes)) {
			if (subrequestsAvailable() < 1) {
				break;
			}

			const edges = await this.#context.d1
				.select({
					cacheKind: d1Schema.blobReference.cacheKind,
					cacheName: d1Schema.blobReference.cacheName,
					storePathHash: d1Schema.blobReference.storePathHash,
					generation: d1Schema.blobReference.generation,
					narHash: d1Schema.blobReference.narHash
				})
				.from(d1Schema.blobReference)
				.where(
					and(
						eq(d1Schema.blobReference.tenant, tenant),
						inArray(d1Schema.blobReference.storePathHash, list)
					)
				);

			for (const edge of edges) {
				keys.add(
					edgeKey(
						cacheScopeFromRow({
							kind: edge.cacheKind,
							name: edge.cacheName
						}),
						edge.storePathHash,
						edge.generation,
						edge.narHash
					)
				);
			}

			for (const storePathHash of list.values) {
				covered.add(storePathHash);
			}
		}

		return { keys, covered };
	}

	// Re-check the generation under the caller's critical section because a commit
	// or delete can change the row while R2 is being probed. Require a committed
	// edge as well, so a reserved row cannot become servable before verification.
	//
	// Runs inside the caller's critical section; must not open its own.
	private async reconcileObservation(
		logger: Logger,
		observation: RowObservation,
		origin: RequestOrigin | undefined,
		committedEdges: ReadonlySet<string>
	): Promise<ReconcileOutcome> {
		const { row, isNarPresent, narInfoObject } = observation;
		const current = this.narInfoRow(row.cacheId, row.storePathHash);

		if (
			current?.generation !== row.generation ||
			!committedEdges.has(
				edgeKey(
					this.cache(current.cacheId).scope,
					current.storePathHash,
					current.generation,
					current.narHash
				)
			)
		) {
			return 'unchanged';
		}

		try {
			if (!isNarPresent) {
				await this.#deletionQueue.reconcileMissingNar(current, origin);

				return 'removed';
			}

			if (narInfoObject !== 'current') {
				if ((await this.restoreNarInfoObject(current)) === 0) {
					return 'unchanged';
				}

				// A public read can have cached an obsolete or unrecorded object.
				if (narInfoObject !== 'missing') {
					await this.narInfoObjects.purgeReplacedNarUrls(
						this.cache(current.cacheId),
						[current.storePathHash]
					);
				}

				return 'restored';
			}
		} catch {
			this.warnSkippedRow(logger);

			return 'failed';
		}

		return 'unchanged';
	}

	// Lease only the rows returned to this pass. A claim runs only Durable Object
	// storage operations between selecting its rows and leasing them. The input
	// gate delivers no other event while a storage operation runs, so another
	// pass cannot claim the same rows in between.
	//
	private leaseRows(
		uploadIds: readonly UploadId[],
		now: Date,
		owner: string
	): void {
		for (const ids of jsonValueLists(uploadIds)) {
			buildLeaseUpdate(this.#context.db, ids, isoTimestamp(now), owner).run();
		}
	}

	// The index does not contain the recovery deadline or the columns that a
	// page's filter tests. The claim therefore reads claimable rows from the index
	// in readiness order, at most `claimWindowMargin` more than it needs, and then
	// drops the expired rows and the rows that the filter rejects. The window's
	// `LIMIT` bounds the rows read. A full window reports its last row, so a
	// caller whose window yields fewer rows than it asked for can continue after
	// it.
	private claimableWindow(page: ClaimablePage): ClaimableWindow {
		const size = page.limit + (page.margin ?? claimWindowMargin);
		const window = claimableWindowRows(
			page.now,
			page.after,
			size,
			this.commitPipeline.runningUploads()
		);
		const matches =
			and(
				sql`(${schema.pendingUploads.recoveryDeadline} IS NULL OR ${schema.pendingUploads.recoveryDeadline} > ${isoTimestamp(page.now)})`,
				page.filter
			) ?? sql`1`;
		const rows = this.#context.db.all<{
			readonly id: string;
			readonly readyAt: string;
			readonly isMatch: number;
		}>(sql`SELECT claimable.id AS id, claimable.ready_at AS readyAt, (${matches}) AS isMatch
			FROM (${window}) AS claimable
			JOIN ${schema.pendingUploads} ON ${schema.pendingUploads.id} = claimable.id
			ORDER BY claimable.ready_at, claimable.id`);
		const last = rows.at(-1);
		return {
			ids: rows
				.filter((row) => row.isMatch === 1)
				.slice(0, page.limit)
				.map((row) => uploadIdSchema.parse(row.id)),
			...(rows.length === size &&
				last !== undefined && {
					scannedTo: readinessCursorSchema.parse({
						id: last.id,
						readyAt: last.readyAt
					})
				})
		};
	}

	// Selects a bounded batch of fresh rows for the queue consumer to fetch and
	// decode outside the Durable Object. The caller stores the claim's position
	// and then leases the rows.
	//
	// Every claim first reads as many rows as it needs from the start of the
	// readiness order, so the next claim takes a row that becomes ready there.
	// When those rows include expired rows or rows of another kind, the claim
	// reads a second window, with the usual margin, after the stored position,
	// or after the first window when no later position is stored, and stores
	// where it stopped. The rows beyond the first window are therefore read once
	// for all the claims that pass them.
	private claimForVerify(
		limit: number,
		maxNarBytes: number,
		after: ReadinessCursor | undefined,
		signal?: AbortSignal
	): VerifyClaim {
		signal?.throwIfAborted();
		const now = this.settleNow();
		const page = {
			now,
			limit: limit + 1,
			filter: ne(
				schema.pendingUploads.r2Key,
				sql`${narObjectKeyPrefix} || ${schema.pendingUploads.narHash} || ${narObjectKeySuffix}`
			)
		};
		const head = this.claimableWindow({ ...page, margin: 0 });
		const tail =
			head.ids.length < page.limit && head.scannedTo !== undefined
				? this.claimableTail(page, head.scannedTo, after)
				: undefined;
		const ids = [...head.ids, ...(tail?.window.ids ?? [])].slice(0, page.limit);
		const selected = this.#context.db
			.select({
				...getTableColumns(schema.pendingUploads),
				readyAt: claimableReadyAt()
			})
			.from(schema.pendingUploads)
			.where(inArray(schema.pendingUploads.id, jsonValueList(ids)))
			.orderBy(asc(claimableReadyAt()), asc(schema.pendingUploads.id))
			.all();
		const pendings = this.setAsideUnreadableRows(selected);
		const chunk = chunkClaims(pendings, limit, maxNarBytes);
		// A full window contains `limit + 1` rows. When the set-aside removes a row
		// from it, `chunkClaims` no longer sees that more rows remain.
		const batch = {
			...chunk,
			truncated: chunk.truncated || selected.length > limit
		};
		const owner = crypto.randomUUID();
		const continuation =
			tail === undefined ? undefined : tailContinuation(tail, batch, pendings);
		return {
			batch: { ...batch, owner },
			...(continuation !== undefined && { continuation }),
			isScanEnd: tail?.isScanEnd === true,
			now
		};
	}

	// `chunkClaims` throws on a row whose stored metadata does not parse, and it
	// would throw on every later claim that selects the row. Mark such a row
	// exhausted so that later claims skip it. `finishExhaustedUpload` then
	// deletes the row and records the upload as absent.
	private setAsideUnreadableRows<Row extends PendingUploadRow>(
		rows: readonly Row[]
	): Row[] {
		const readable: Row[] = [];

		for (const row of rows) {
			if (storedStorePathHash(row) !== undefined) {
				readable.push(row);
				continue;
			}

			this.#context.db
				.update(schema.pendingUploads)
				.set({
					settleExhaustion: 'attempt-limit',
					settleRetryAfter: isoTimestamp(this.settleNow()),
					lastSettleError: 'stored-metadata-invalid'
				})
				.where(
					and(
						eq(schema.pendingUploads.id, row.id),
						isNull(schema.pendingUploads.settleExhaustion)
					)
				)
				.run();
			rootLogger().warn('pending upload metadata cannot be read', {
				uploadId: row.id
			});
		}

		return readable;
	}

	// Reads the claim's second window, after the stored position when it is
	// later than the first window. A scan after the stored position that reaches
	// the last claimable row starts again after the first window.
	private claimableTail(
		page: ClaimablePage,
		headEnd: ReadinessCursor,
		after: ReadinessCursor | undefined
	): ClaimableTail {
		if (after === undefined || compareReadiness(after, headEnd) <= 0) {
			const window = this.claimableWindow({ ...page, after: headEnd });
			return {
				start: headEnd,
				window,
				isScanEnd: window.scannedTo === undefined
			};
		}
		const window = this.claimableWindow({ ...page, after });
		if (window.ids.length > 0 || window.scannedTo !== undefined) {
			return {
				start: after,
				window,
				isScanEnd: window.scannedTo === undefined
			};
		}
		return {
			start: headEnd,
			window: this.claimableWindow({ ...page, after: headEnd }),
			isScanEnd: true
		};
	}

	private decodeFreeCandidatePage(
		now: Date,
		kind: DecodeFreeCandidateKind,
		after: ReadinessCursor | undefined,
		limit: number
	): DecodeFreeCandidatePage {
		const pendingStorePathHash = sql<StorePathHash>`json_extract(${schema.pendingUploads.metadataJson}, '$.storePathHash')`;
		const matchingNarInfo = and(
			eq(schema.narInfos.cacheId, schema.pendingUploads.cacheId),
			eq(schema.narInfos.storePathHash, pendingStorePathHash)
		);
		const matchingNarInfoQuery = this.#context.db
			.select({ storePathHash: schema.narInfos.storePathHash })
			.from(schema.narInfos)
			.where(matchingNarInfo);
		const canonicalR2Key = sql`${narObjectKeyPrefix} || ${schema.pendingUploads.narHash} || ${narObjectKeySuffix}`;
		const reuseCandidate = eq(schema.pendingUploads.r2Key, canonicalR2Key);
		const recoveryCandidate = and(
			ne(schema.pendingUploads.r2Key, canonicalR2Key),
			exists(matchingNarInfoQuery)
		);
		const decodeFreeCandidate =
			kind === 'reuse' ? reuseCandidate : recoveryCandidate;
		const window = this.claimableWindow({
			now,
			filter: decodeFreeCandidate,
			after,
			limit
		});
		const rows = this.#context.db
			.select({
				...getTableColumns(schema.pendingUploads),
				readyAt: claimableReadyAt()
			})
			.from(schema.pendingUploads)
			.where(inArray(schema.pendingUploads.id, jsonValueList(window.ids)))
			.orderBy(asc(claimableReadyAt()), asc(schema.pendingUploads.id))
			.all();

		return {
			rows,
			...(window.scannedTo !== undefined && { scannedTo: window.scannedTo })
		};
	}

	// Wrap to the start only when the scan after the cursor reached the end of
	// the claimable rows.
	private decodeFreeCandidatePageFromCursor(
		now: Date,
		kind: DecodeFreeCandidateKind,
		cursor: ReadinessCursor | undefined,
		limit: number
	): DecodeFreeCandidatePage {
		const afterCursor = this.decodeFreeCandidatePage(now, kind, cursor, limit);

		if (
			cursor === undefined ||
			afterCursor.rows.length > 0 ||
			afterCursor.scannedTo !== undefined
		) {
			return afterCursor;
		}

		return this.decodeFreeCandidatePage(now, kind, undefined, limit);
	}

	private async persistDecodeFreeCursor(
		cursor: DecodeFreeCursorState
	): Promise<void> {
		await this.#context.ctx.storage.put(pendingDecodeFreeCursorKey, cursor);
	}

	// `cursor` is undefined when the claim leaves the stored state unchanged.
	private async commitDecodeFreeClaim(
		candidates: readonly PendingUploadRow[],
		now: Date,
		owner: string,
		cursor: DecodeFreeCursorState | undefined,
		signal?: AbortSignal
	): Promise<void> {
		signal?.throwIfAborted();
		if (cursor !== undefined) {
			await raceVerificationOperation(
				this.persistDecodeFreeCursor(cursor),
				signal
			);
		}
		signal?.throwIfAborted();
		this.leaseRows(
			candidates.map((pending) => pending.id),
			now,
			owner
		);
	}

	private async claimPendingWithoutDecode(
		limit: number,
		signal?: AbortSignal
	): Promise<{
		readonly owner: string;
		readonly reuse: readonly PendingUploadRow[];
		readonly recoveryCandidates: readonly PendingUploadRow[];
	}> {
		return this.#context.criticalSection(async () => {
			signal?.throwIfAborted();
			const now = this.settleNow();
			const owner = crypto.randomUUID();
			const storedCursor = await raceVerificationOperation(
				this.#context.ctx.storage.get(pendingDecodeFreeCursorKey),
				signal
			);
			signal?.throwIfAborted();
			const cursor = parseDecodeFreeCursorState(storedCursor);
			let kind = cursor.next;
			let page = this.decodeFreeCandidatePageFromCursor(
				now,
				kind,
				cursor[kind],
				limit
			);
			let next = withDecodeFreePosition(cursor, kind, page, limit);

			if (page.rows.length === 0) {
				kind = otherDecodeFreeCandidateKind(kind);
				page = this.decodeFreeCandidatePageFromCursor(
					now,
					kind,
					cursor[kind],
					limit
				);
				next = withDecodeFreePosition(next, kind, page, limit);
			}
			const candidates = page.rows;

			const reuse = candidates.filter(
				(pending) => pending.r2Key === narObjectKey(pending.narHash)
			);
			const recoveryCandidates = candidates.filter(
				(pending) => pending.r2Key !== narObjectKey(pending.narHash)
			);

			const state =
				candidates.length === 0
					? next
					: { ...next, next: otherDecodeFreeCandidateKind(kind) };
			await this.commitDecodeFreeClaim(
				candidates,
				now,
				owner,
				JSON.stringify(state) === JSON.stringify(cursor) ? undefined : state,
				signal
			);

			return { owner, reuse, recoveryCandidates };
		});
	}

	private async committedRecoveryCandidates(
		logger: Logger,
		owner: string,
		candidates: readonly PendingUploadRow[],
		clock: EligibleRetryClock,
		signal?: AbortSignal
	): Promise<PendingUploadRow[]> {
		const classified = await mapWithConcurrency(
			candidates,
			maxOutgoingConnections,
			async (pending): Promise<PendingUploadRow | undefined> => {
				try {
					signal?.throwIfAborted();
					const metadata = parseStoredUploadPathMetadata(
						pending.id,
						pending.metadataJson
					);
					const reserved = this.narInfoRow(
						pending.cacheId,
						metadata.storePathHash
					);

					if (reserved === undefined) {
						this.releaseLease(pending.id, owner, pending);
						return undefined;
					}

					const isCommitted = await raceVerificationOperation(
						this.commitPipeline.isGenerationCommitted(
							this.cache(pending.cacheId),
							metadata,
							reserved.generation
						),
						signal
					);

					if (!this.ownsActiveClaim(owner, pending, signal)) {
						return undefined;
					}

					if (!isCommitted) {
						this.releaseLease(pending.id, owner, pending);
						return undefined;
					}

					return pending;
				} catch (error) {
					signal?.throwIfAborted();
					this.recordFallbackFailure(
						logger,
						pending,
						owner,
						error,
						'commit-state-probe-failed',
						clock
					);
					return undefined;
				}
			}
		);

		return classified.filter(
			(candidate): candidate is PendingUploadRow => candidate !== undefined
		);
	}

	// Release a claim after a transient fault so the next pass need not wait for
	// the lease to expire. A crashed pass never reaches this method; its claims
	// become available when their leases expire.
	private releaseLease(
		uploadId: UploadId,
		owner: string,
		pending?: PendingUploadRow
	): void {
		const awaitingFilter = or(
			eq(schema.pendingUploads.verdict, 'pending'),
			eq(schema.pendingUploads.verdict, 'committing')
		);
		this.#context.db
			.update(schema.pendingUploads)
			.set({ claimedAt: sql`null`, claimOwner: sql`null` })
			.where(
				and(
					eq(schema.pendingUploads.id, uploadId),
					eq(schema.pendingUploads.claimOwner, owner),
					sql`(${schema.pendingUploads.recoveryDeadline} IS NULL OR ${schema.pendingUploads.recoveryDeadline} > ${new Date().toISOString()})`,
					pending === undefined
						? isNull(schema.pendingUploads.recordedVerdictJson)
						: this.recordedVerdictFilter(pending),
					awaitingFilter
				)
			)
			.run();
	}

	private recordFallbackFailure(
		logger: Logger,
		pending: PendingUploadRow,
		owner: string,
		error: unknown,
		reason: RetryFailureCategory,
		clock: EligibleRetryClock
	): void {
		const awaitingFilter = or(
			eq(schema.pendingUploads.verdict, 'pending'),
			eq(schema.pendingUploads.verdict, 'committing')
		);
		if (error instanceof ObjectIncarnationReservationContendedError) {
			const retryAt = isoTimestamp(
				new Date(
					this.#context.settleClock.now() + error.retryAfterSeconds * 1000
				)
			);
			const owned = and(
				eq(schema.pendingUploads.id, pending.id),
				eq(schema.pendingUploads.claimOwner, owner),
				sql`(${schema.pendingUploads.recoveryDeadline} IS NULL OR ${schema.pendingUploads.recoveryDeadline} > ${new Date().toISOString()})`,
				this.recordedVerdictFilter(pending),
				awaitingFilter
			);
			this.#context.db
				.update(schema.pendingUploads)
				.set({ settleRetryAfter: retryAt })
				.where(owned)
				.run();
			return;
		}

		if (
			error instanceof TenantWritesStoppedError ||
			error instanceof SubrequestSliceExceededError
		) {
			if (pending.recordedVerdictJson === null) {
				this.releaseLease(pending.id, owner, pending);
			}
			return;
		}

		const now = this.settleNow();
		const current = this.#context.db
			.select()
			.from(schema.pendingUploads)
			.where(
				and(
					eq(schema.pendingUploads.id, pending.id),
					eq(schema.pendingUploads.claimOwner, owner),
					sql`(${schema.pendingUploads.recoveryDeadline} IS NULL OR ${schema.pendingUploads.recoveryDeadline} > ${new Date().toISOString()})`,
					this.recordedVerdictFilter(pending),
					awaitingFilter
				)
			)
			.get();

		if (current === undefined) {
			return;
		}

		const startedAt =
			current.retryStartedActiveMs ?? clock.elapsedAt(now.getTime());
		const decision = this.retryPolicy.afterFailure({
			failures: current.settleFailures,
			eligibleAgeMs: clock.ageAt(startedAt, now.getTime())
		});
		const retryDate = new Date(
			now.getTime() + (decision.kind === 'retry' ? decision.delayMs : 0)
		);
		const ownedRow = and(
			eq(schema.pendingUploads.id, pending.id),
			eq(schema.pendingUploads.claimOwner, owner),
			sql`(${schema.pendingUploads.recoveryDeadline} IS NULL OR ${schema.pendingUploads.recoveryDeadline} > ${new Date().toISOString()})`,
			this.recordedVerdictFilter(pending),
			awaitingFilter
		);
		const [failure] = this.#context.db
			.update(schema.pendingUploads)
			.set({
				settleFailures: decision.failures,
				settleRetryAfter: isoTimestamp(retryDate),
				retryStartedActiveMs: startedAt,
				settleExhaustion:
					decision.kind === 'exhausted' ? decision.reason : sql`null`,
				recordedVerdictJson:
					decision.kind === 'exhausted'
						? sql`null`
						: pending.recordedVerdictJson,
				lastSettleError: reason,
				claimedAt:
					pending.recordedVerdictJson === null || decision.kind === 'exhausted'
						? sql`null`
						: pending.claimedAt,
				claimOwner:
					pending.recordedVerdictJson === null || decision.kind === 'exhausted'
						? sql`null`
						: owner
			})
			.where(ownedRow)
			.returning({
				failures: schema.pendingUploads.settleFailures
			})
			.all();

		if (failure === undefined) {
			return;
		}

		const storePathHash = storedStorePathHash(pending);
		const properties = {
			uploadId: pending.id,
			...(storePathHash !== undefined && { storePathHash }),
			kind:
				reason === 'verification-failed' || pending.recordedVerdictJson !== null
					? 'fresh'
					: pending.r2Key === narObjectKey(pending.narHash)
						? 'reuse'
						: 'committed-recovery',
			reason,
			failures: failure.failures,
			...errorFacts(error)
		};
		logger.warn('pending upload verification failed', properties);
	}

	private async renewClaimsWhile<T>(
		owner: string,
		uploadIds: readonly UploadId[],
		work: (signal: AbortSignal) => Promise<T>,
		outerSignal?: AbortSignal
	): Promise<T> {
		return withRenewedVerificationClaim(
			() => {
				if (!this.renewClaimLeases(owner, uploadIds)) {
					throw new Error(
						'The verification claim is no longer owned by this pass.'
					);
				}

				return Promise.resolve();
			},
			work,
			undefined,
			outerSignal
		);
	}

	private ownsClaim(owner: string, uploadId: UploadId): boolean {
		return this.ownsClaimFor(owner, uploadId);
	}

	private ownsActiveClaim(
		owner: string,
		pending: PendingUploadRow,
		signal?: AbortSignal
	): boolean {
		return (
			signal?.aborted !== true &&
			this.ownsClaimFor(owner, pending.id, this.recordedVerdictFilter(pending))
		);
	}

	private recordedVerdictFilter(pending: PendingUploadRow): SQL {
		return pending.recordedVerdictJson === null
			? isNull(schema.pendingUploads.recordedVerdictJson)
			: eq(
					schema.pendingUploads.recordedVerdictJson,
					pending.recordedVerdictJson
				);
	}

	private ownsClaimFor(
		owner: string,
		uploadId: UploadId,
		verdictFilter?: SQL
	): boolean {
		const awaitingFilter = or(
			eq(schema.pendingUploads.verdict, 'pending'),
			eq(schema.pendingUploads.verdict, 'committing')
		);
		return (
			this.#context.db
				.select({ id: schema.pendingUploads.id })
				.from(schema.pendingUploads)
				.where(
					and(
						eq(schema.pendingUploads.id, uploadId),
						eq(schema.pendingUploads.claimOwner, owner),
						sql`(${schema.pendingUploads.recoveryDeadline} IS NULL OR ${schema.pendingUploads.recoveryDeadline} > ${new Date().toISOString()})`,
						awaitingFilter,
						verdictFilter
					)
				)
				.get() !== undefined
		);
	}

	/**
	Stores each accepted verdict and captures abandoned rows before any await.
	The synchronous database writes preserve the batch's decoded results.
	*/
	private holdVerdicts(
		owner: string,
		results: readonly VerificationResult[]
	): HeldVerdicts {
		const abandoned: PendingUploadRow[] = [];
		const unownedWrites: UnpublishedWrite[] = [];
		for (const { uploadId, verdict } of results) {
			if (!this.ownsClaim(owner, uploadId)) {
				const write = this.unpublishedWrite(uploadId, verdict);

				if (write !== undefined) {
					unownedWrites.push(write);
				}
				continue;
			}

			const written = writtenAttempt(owner, verdict);

			if (written !== undefined) {
				this.uploadState.recordPromotion(uploadId, owner, () => written);
			}

			if (verdict.kind === 'abandoned') {
				const pending = this.#context.db
					.select()
					.from(schema.pendingUploads)
					.where(eq(schema.pendingUploads.id, uploadId))
					.get();

				if (pending?.recordedVerdictJson === null) {
					abandoned.push(pending);
				}
				continue;
			}

			this.#context.db
				.update(schema.pendingUploads)
				.set({
					recordedVerdictJson: JSON.stringify({
						owner,
						verdict
					} satisfies RecordedVerdict)
				})
				.where(
					and(
						eq(schema.pendingUploads.id, uploadId),
						eq(schema.pendingUploads.claimOwner, owner)
					)
				)
				.run();
		}

		return { abandoned, unownedWrites };
	}

	// A verdict for a written object whose upload this pass will not publish.
	private unpublishedWrite(
		uploadId: UploadId,
		verdict: VerificationVerdict
	): UnpublishedWrite | undefined {
		if (
			verdict.kind !== 'verified' ||
			!verdict.verification.ok ||
			verdict.canonicalWrite === undefined
		) {
			return undefined;
		}

		const row = this.#context.db
			.select({ narHash: schema.pendingUploads.narHash })
			.from(schema.pendingUploads)
			.where(eq(schema.pendingUploads.id, uploadId))
			.get();

		if (row === undefined) {
			return undefined;
		}

		return {
			narHash: row.narHash,
			incarnation: verdict.canonicalWrite.incarnation
		};
	}

	private async abandonWrites(
		owner: string,
		writes: readonly UnpublishedWrite[]
	): Promise<void> {
		for (const write of writes) {
			await this.uploadState.abandonWrittenBlob(
				write.narHash,
				write.incarnation,
				owner
			);
		}
	}

	private recordedVerdictKey(pending: PendingUploadRow): string {
		return JSON.stringify([
			pending.id,
			pending.claimOwner,
			pending.recordedVerdictJson
		]);
	}

	private claimRecordedVerdict(
		held: HeldVerdictRow
	): PendingUploadRow | undefined {
		const { pending, owner } = held;
		if (
			pending.recordedVerdictJson === null ||
			this.applyingRecordedVerdicts.has(this.recordedVerdictKey(pending))
		) {
			return;
		}

		const now = isoTimestamp(this.settleNow());
		const readyAt = sql`COALESCE(${schema.pendingUploads.settleRetryAfter}, '')`;
		const awaitingFilter = or(
			eq(schema.pendingUploads.verdict, 'pending'),
			eq(schema.pendingUploads.verdict, 'committing')
		);
		const filter = and(
			eq(schema.pendingUploads.id, pending.id),
			eq(schema.pendingUploads.claimOwner, owner),
			sql`(${schema.pendingUploads.recoveryDeadline} IS NULL OR ${schema.pendingUploads.recoveryDeadline} > ${new Date().toISOString()})`,
			eq(
				schema.pendingUploads.recordedVerdictJson,
				pending.recordedVerdictJson
			),
			isNull(schema.pendingUploads.settleExhaustion),
			lte(readyAt, now),
			awaitingFilter,
			notRunning(this.commitPipeline.runningUploads())
		);
		const current = this.#context.db
			.select()
			.from(schema.pendingUploads)
			.where(filter)
			.get();

		if (current === undefined) {
			return;
		}

		this.applyingRecordedVerdicts.set(
			this.recordedVerdictKey(current),
			current.id
		);
		return current;
	}

	private heldVerdictPage(
		after: ReadinessCursor | undefined,
		limit: number,
		through?: ReadinessCursor
	): ReadyPendingUploadRow[] {
		const now = isoTimestamp(this.settleNow());
		const readyAt = sql<string>`COALESCE(${schema.pendingUploads.settleRetryAfter}, '')`;
		const filter = and(
			isNotNull(schema.pendingUploads.recordedVerdictJson),
			isNull(schema.pendingUploads.settleExhaustion),
			lte(readyAt, now),
			notRunning(this.commitPipeline.runningUploads()),
			pendingUploadOfLiveCache(),
			after === undefined
				? undefined
				: sql`(${readyAt}, ${schema.pendingUploads.id}) > (${after.readyAt}, ${after.id})`,
			through === undefined
				? undefined
				: sql`(${readyAt}, ${schema.pendingUploads.id}) <= (${through.readyAt}, ${through.id})`
		);
		return this.#context.db
			.select({ ...getTableColumns(schema.pendingUploads), readyAt })
			.from(schema.pendingUploads)
			.where(filter)
			.orderBy(asc(readyAt), asc(schema.pendingUploads.id))
			.limit(limit)
			.all();
	}

	/**
	Reads the upload rows for the verdicts that this pass will apply. The page
	starts after the cursor saved by the previous pass. The page must include
	ready verdicts before the cursor when capacity remains. Otherwise those
	verdicts wait for another drain although they fit in this pass.

	A pass reads far fewer rows than a batch can contain. The rotating cursor
	prevents a repeatedly failing verdict from blocking every later verdict.

	The method clears a verdict if its owner no longer owns the row or if this
	build cannot parse it. Clearing either value makes the row available for a
	new claim. The caller applies the remaining verdicts.
	*/
	private heldVerdicts(
		after: ReadinessCursor | undefined,
		limit: number
	): HeldVerdictPage {
		const page = this.heldVerdictPage(after, limit);
		const rows =
			after === undefined || page.length === limit
				? page
				: [
						...page,
						...this.heldVerdictPage(undefined, limit - page.length, after)
					];
		const held: HeldVerdictRow[] = [];
		let discarded = 0;

		for (const pending of rows) {
			const parsed = parseRecordedVerdict(pending.recordedVerdictJson);

			if (parsed?.owner !== pending.claimOwner) {
				this.clearRecordedVerdict(pending);
				discarded += 1;
				continue;
			}

			held.push({ pending, ...parsed });
		}

		return { held, discarded };
	}

	/**
	Clears a recorded verdict only if the upload ID, claim owner and exact
	verdict text still match the values read at the start of the pass.

	Verdict application can await before it clears the value. During that time,
	a client re-drive can revoke the claim and another consumer can record a
	replacement. The comparison prevents this pass from deleting the
	replacement and leaving its row leased without a verdict. `heldVerdicts`
	uses the same comparison when it clears an unreadable or stale verdict.
	*/
	private clearRecordedVerdict(pending: PendingUploadRow): boolean {
		const { claimOwner, recordedVerdictJson } = pending;

		if (recordedVerdictJson === null) {
			return false;
		}

		const cleared = this.#context.db
			.update(schema.pendingUploads)
			.set({ recordedVerdictJson: sql`null` })
			.where(
				and(
					eq(schema.pendingUploads.id, pending.id),
					claimOwner === null
						? isNull(schema.pendingUploads.claimOwner)
						: eq(schema.pendingUploads.claimOwner, claimOwner),
					eq(schema.pendingUploads.recordedVerdictJson, recordedVerdictJson)
				)
			)
			.returning({ id: schema.pendingUploads.id })
			.all();

		return cleared.length > 0;
	}

	// While publication expiry waits for its retry time, the expired rows stay
	// claimable, and each pass that a trigger starts would scan through all of
	// them again. After one scan reaches the end during the wait, claims stop
	// requesting the next pass until the wait ends or the work sequence moves.
	// Every accepted upload and every started commit moves the sequence. The
	// backstop alarm and the other triggers still make one claim each.
	private async recordFinishedScan(signal?: AbortSignal): Promise<void> {
		const retryAt = await raceVerificationOperation(
			this.#context.ctx.storage.get(publicationExpiryRetryKey),
			signal
		);
		this.finishedScan =
			typeof retryAt === 'number' && Date.now() < retryAt
				? {
						until: retryAt,
						sequence: new WorkSequenceService(this.#context.db).current()
					}
				: undefined;
	}

	private isScanFinished(): boolean {
		const scan = this.finishedScan;
		if (
			scan === undefined ||
			Date.now() >= scan.until ||
			new WorkSequenceService(this.#context.db).current() !== scan.sequence
		) {
			this.finishedScan = undefined;
			return false;
		}
		return true;
	}

	/**
	Releases the specified leases only while `owner` still owns them.
	*/
	releaseClaimLeases(owner: string, uploadIds: readonly UploadId[]): void {
		const distinctIds = [...new Set(uploadIds)];

		for (const ids of jsonValueLists(distinctIds)) {
			this.#context.db
				.update(schema.pendingUploads)
				.set({ claimedAt: sql`null`, claimOwner: sql`null` })
				.where(
					and(
						inArray(schema.pendingUploads.id, ids),
						eq(schema.pendingUploads.claimOwner, owner)
					)
				)
				.run();
		}
	}

	/**
	Releases the specified leases while `owner` still owns them, except where
	a verdict is recorded. A recorded verdict keeps its lease, so the verdict
	drain applies it without decoding the NAR again.
	*/
	releaseUnrecordedClaimLeases(
		owner: string,
		uploadIds: readonly UploadId[]
	): void {
		const distinctIds = [...new Set(uploadIds)];

		for (const ids of jsonValueLists(distinctIds)) {
			this.#context.db
				.update(schema.pendingUploads)
				.set({ claimedAt: sql`null`, claimOwner: sql`null` })
				.where(
					and(
						inArray(schema.pendingUploads.id, ids),
						eq(schema.pendingUploads.claimOwner, owner),
						isNull(schema.pendingUploads.recordedVerdictJson)
					)
				)
				.run();
		}
	}

	/**
	The uploads in `uploadIds` that `owner` still claims without a stored
	verdict. A record call that reached its budget reports them, because
	`holdVerdicts` stores every other verdict before the call awaits anything,
	and the verdict drain applies the stored ones.
	*/
	unheldClaims(owner: string, uploadIds: readonly UploadId[]): UploadId[] {
		const unheld: UploadId[] = [];
		const distinctIds = [...new Set(uploadIds)];
		const awaitingVerdict = or(
			eq(schema.pendingUploads.verdict, 'pending'),
			eq(schema.pendingUploads.verdict, 'committing')
		);

		for (const ids of jsonValueLists(distinctIds)) {
			const rows = this.#context.db
				.select({ id: schema.pendingUploads.id })
				.from(schema.pendingUploads)
				.where(
					and(
						inArray(schema.pendingUploads.id, ids),
						eq(schema.pendingUploads.claimOwner, owner),
						isNull(schema.pendingUploads.recordedVerdictJson),
						awaitingVerdict
					)
				)
				.all();
			unheld.push(...rows.map((row) => row.id));
		}

		return unheld;
	}

	renewClaimLeases(owner: string, uploadIds: readonly UploadId[]): boolean {
		if (uploadIds.length === 0) {
			return true;
		}

		const distinctIds = [...new Set(uploadIds)];
		let renewed = 0;

		for (const ids of jsonValueLists(distinctIds)) {
			renewed += this.#context.db
				.update(schema.pendingUploads)
				.set({ claimedAt: isoTimestamp(this.settleNow()) })
				.where(
					and(
						inArray(schema.pendingUploads.id, ids),
						eq(schema.pendingUploads.claimOwner, owner)
					)
				)
				.returning({ id: schema.pendingUploads.id })
				.all().length;
		}

		return renewed === distinctIds.length;
	}

	/**
	Reconciles the committed paths from one push. {@link verifyBatch} performs
	the corresponding periodic scan. The probes run outside the gate, then one
	short critical section applies the generation-checked repairs.

	The Durable Object alarm calls this method after negotiating a closure.
	This keeps the R2 HEAD requests used for reconciliation out of the
	negotiation request. Reconciliation restores a missing narinfo object or
	removes a path after its NAR disappears.

	Returns every target that still needs reconciliation. This includes targets
	outside the current subrequest allowance and targets for which a probe or repair
	failed. The caller keeps them in the queue for the next pass.
	*/
	async reconcileTargets(
		logger: Logger,
		targets: readonly ReconcileTarget[],
		origin: RequestOrigin | undefined
	): Promise<readonly ReconcileTarget[]> {
		const rows = targets
			.map((target) => this.narInfoRow(target.cacheId, target.storePathHash))
			.filter((row): row is NarInfoRow => row !== undefined);

		if (rows.length === 0) {
			return [];
		}

		// Reserve enough subrequests for the edge query and one removal. The pass
		// can therefore repair at least one probed row when every row needs removal.
		const probeLimit = affordableSubrequestOperations(
			subrequestsPerReconcileProbe,
			subrequestsPerReconcileEdgeQuery + subrequestsPerReconcileRemoval
		);
		const probed = rows.slice(0, probeLimit);
		const deferred = rows
			.slice(probeLimit)
			.map((row) => this.reconcileTarget(row));

		const observations = await mapVerificationProbes(probed, (row) =>
			this.probeRow(logger, row, (target) => this.headNarInfoObject(target))
		);
		const committedEdges = await this.committedEdgeKeys(
			reconcileCandidates(observations)
		);

		await this.#context.criticalSection(async () => {
			for (const [index, row] of probed.entries()) {
				const observation = observations[index];

				// Keep the target queued when its probe throws. A later pass will probe
				// the row again.
				if (observation === undefined) {
					deferred.push(this.reconcileTarget(row));
					continue;
				}

				// Keep a row queued if its repair would exceed the remaining allowance
				// or if the edge query did not cover its store path hash.
				const repair = repairSubrequests(observation);

				if (
					repair > 0 &&
					(subrequestsAvailable() < repair ||
						!committedEdges.covered.has(row.storePathHash))
				) {
					deferred.push(this.reconcileTarget(row));
					continue;
				}

				const outcome = await this.reconcileObservation(
					logger,
					observation,
					origin,
					committedEdges.keys
				);

				if (outcome === 'failed') {
					deferred.push(this.reconcileTarget(row));
				}
			}
		});

		return deferred;
	}

	/**
	Scans one page of committed narinfos from the durable cursor, restoring a
	missing narinfo object and removing a path after its NAR disappears.

	The preceding settle pass and this scan share one subrequest slice.
	The available calls determine the page size. The scan advances its
	cursor through every row it examines, and the next pass starts at the first
	unexamined row. After a failed probe, the scan revisits the row when the
	cursor wraps.
	*/
	async verifyBatch(
		logger: Logger,
		origin: RequestOrigin | undefined,
		limit: number
	): Promise<VerifyReportInput> {
		// Snapshot the cursor and the batch synchronously. Synchronous SQLite on
		// the single-threaded DO cannot interleave with anything, so this is an
		// atomic read without a critical section.
		const cursor = this.#context.db
			.select()
			.from(schema.verificationCursor)
			.where(eq(schema.verificationCursor.id, 'active'))
			.get();
		const storedHash = storePathHashSchema.safeParse(cursor?.lastStorePathHash);
		const resumeCursor =
			cursor === undefined || !storedHash.success
				? undefined
				: {
						cache: this.cache(cursor.cacheId),
						storePathHash: storedHash.data
					};
		const resumeCache = resumeCursor?.cache;

		// Reserve one probe statement per row, plus the edge query and one removal.
		// This leaves enough statements to repair at least one row.
		const pageLimit = Math.min(
			limit,
			affordableSubrequestOperations(
				subrequestsPerReconcileProbe,
				subrequestsPerReconcileEdgeQuery + subrequestsPerReconcileRemoval
			)
		);

		// Leave the cursor unchanged when the settle pass used the whole allowance.
		// The next invocation will start the scan at the same row.
		if (pageLimit === 0) {
			return {
				scanned: 0,
				narInfoObjectsRestored: 0,
				danglingNarInfosRemoved: 0,
				...(resumeCursor !== undefined && {
					cursor: resumeCursor.storePathHash
				}),
				...(resumeCache !== undefined && {
					cursorCache: resumeCache.scope
				}),
				wrapped: false
			} satisfies VerifyReportInput;
		}

		// Verification spans every cache and resumes after the composite
		// `(cache, storePathHash)` cursor.
		const rows = liveNarInfoPage(
			this.#context,
			resumeCursor === undefined
				? undefined
				: {
						cacheId: resumeCursor.cache.id,
						storePathHash: resumeCursor.storePathHash
					},
			pageLimit
		);

		// Probe R2 for every row outside any critical section, so the batch's
		// round-trips never block a concurrent commit or delete. A transient R2
		// fault on one row drops it from this pass, letting the batch continue. The
		// narinfo objects come from one bounded list at the cursor, not a head per
		// row; a list fault falls back to per-row heads. The per-row NAR head stays,
		// since a `blob_state` proxy would hide the object-versus-fact drift this
		// reconcile exists to heal.
		const tenant = this.#context.requireTenant();
		const startAfter =
			resumeCursor === undefined
				? undefined
				: this.narInfoKey(
						tenant,
						resumeCursor.cache,
						resumeCursor.storePathHash
					);
		const presentObjects = await this.presentNarInfoObjects(
			logger,
			rows,
			startAfter
		);
		const resolveNarInfoObject =
			presentObjects === undefined
				? (target: NarInfoRow) => this.headNarInfoObject(target)
				: (target: NarInfoRow) => {
						const key = this.narInfoKey(
							tenant,
							this.cache(target.cacheId),
							target.storePathHash
						);

						return Promise.resolve(presentObjects.get(key));
					};
		const observations = await mapVerificationProbes(rows, (row) =>
			this.probeRow(logger, row, resolveNarInfoObject)
		);
		const committedEdges = await this.committedEdgeKeys(
			reconcileCandidates(observations)
		);

		// Apply the repairs and advance the cursor in one short critical section.
		// The section contains synchronous SQLite work and an occasional write for
		// an unhealthy row.
		return this.#context.criticalSection(async () => {
			let narInfoObjectsRestored = 0;
			let danglingNarInfosRemoved = 0;
			let reconciled = 0;

			for (const [index, row] of rows.entries()) {
				const observation = observations[index];

				if (observation === undefined) {
					// A failed probe cannot determine the row's state. Advance the cursor
					// so this scan can continue; a later scan will reach the row after the
					// cursor wraps.
					reconciled = index + 1;
					continue;
				}

				// A healthy row requires no further D1 work. For an unhealthy row, stop
				// if the repair would exceed the remaining allowance or if the edge
				// query did not cover the row. Leave the cursor before that row so the
				// next scan examines it again.
				const repair = repairSubrequests(observation);

				if (
					repair > 0 &&
					(subrequestsAvailable() < repair ||
						!committedEdges.covered.has(row.storePathHash))
				) {
					break;
				}

				const outcome = await this.reconcileObservation(
					logger,
					observation,
					origin,
					committedEdges.keys
				);

				const counts = reconcileCounts(outcome);

				danglingNarInfosRemoved += counts.removed;
				narInfoObjectsRestored += counts.restored;

				reconciled = index + 1;
			}

			// A short batch reaches the end of the scan. `wrapped` reports that the
			// next pass will restart from the lowest hash in the first cache. A page
			// truncated by the allowance has not reached the end.
			const hasWrapped = reconciled === rows.length && rows.length < pageLimit;
			const last = reconciled === 0 ? undefined : rows[reconciled - 1];
			const nextCursor = hasWrapped
				? undefined
				: last === undefined
					? resumeCursor
					: {
							cache: this.cache(last.cacheId),
							storePathHash: last.storePathHash
						};
			const nextCache = nextCursor?.cache;
			const now = isoTimestamp(new Date());

			if (nextCursor === undefined || nextCache === undefined) {
				this.#context.db
					.delete(schema.verificationCursor)
					.where(eq(schema.verificationCursor.id, 'active'))
					.run();
			} else {
				// The cursor's cache is a position in the scan order rather than a
				// reference to a cache.
				const cursor = {
					cacheId: nextCursor.cache.id,
					lastStorePathHash: nextCursor.storePathHash,
					updatedAt: now
				};

				this.#context.db
					.insert(schema.verificationCursor)
					.values({ id: 'active', ...cursor })
					.onConflictDoUpdate({
						target: schema.verificationCursor.id,
						set: cursor
					})
					.run();
			}

			return {
				scanned: reconciled,
				narInfoObjectsRestored,
				danglingNarInfosRemoved,
				...(nextCursor !== undefined && {
					cursor: nextCursor.storePathHash
				}),
				...(nextCache !== undefined && { cursorCache: nextCache.scope }),
				wrapped: hasWrapped
			} satisfies VerifyReportInput;
		});
	}

	// The alarm and the verification passes run unrelated work after this call,
	// so a failure is logged and not thrown.
	async expirePublications(
		logger: Logger,
		signal?: AbortSignal
	): Promise<void> {
		try {
			await this.runPublicationExpiry(logger, signal);
		} catch (error) {
			if (signal?.aborted === true) {
				throw error;
			}
			logger.error('publication expiry failed', { error });
		}
	}

	/**
	Runs publication expiry for one accepted operation whose recovery deadline
	has passed, as the expiry pass would. The expiry pass's retry wait stops
	every claiming pass from retrying the same operations during an overload.
	A replay calls this for one client entry, so the cost is bounded, and this
	method runs even during that wait.
	*/
	async expireOperation(logger: Logger, id: UploadId): Promise<void> {
		const store = new PublicationStore(this.#context);
		const operation = store.get(id);
		if (
			operation?.state !== 'accepted' ||
			Date.parse(operation.recoveryDeadline) > Date.now()
		) {
			return;
		}
		// A failure before the gate leaves the operation accepted, and the next
		// expiry run can still confirm it. The caller refuses the entry with a
		// retryable error, and the client sends the entry again.
		try {
			await this.expirePublication(logger, store, operation);
		} catch (error) {
			logger.error('publication expiry failed', { operationId: id, error });
			throw new PublicationExpiryPendingError(error);
		}
	}

	// Starts the retry observation for each row that a claim leased. When the
	// retry clock is not active, it releases the leases and returns an empty
	// batch.
	async beginVerificationBatch(
		batch: PendingVerificationBatch,
		signal?: AbortSignal
	): Promise<PendingVerificationBatch> {
		if (batch.claims.length === 0) {
			return batch;
		}

		const clock = await raceVerificationOperation(
			new RetryClockService(this.#context).read(),
			signal
		);
		signal?.throwIfAborted();

		if (!clock?.isActive) {
			this.releaseClaimLeases(
				batch.owner,
				batch.claims.map((claim) => claim.uploadId)
			);
			return { ...batch, claims: [], truncated: false };
		}

		const ids = new Set<UploadId>();
		for (const claim of batch.claims) {
			const pending = this.#context.db
				.select()
				.from(schema.pendingUploads)
				.where(eq(schema.pendingUploads.id, claim.uploadId))
				.get();
			if (pending !== undefined) {
				for (const eligible of this.beginRetryRows(
					batch.owner,
					[pending],
					clock
				)) {
					ids.add(eligible.id);
				}
			}
		}

		return {
			...batch,
			claims: batch.claims.filter((claim) => ids.has(claim.uploadId))
		};
	}

	/**
	Claims a batch for the queue consumer, continuing after the position that
	the previous claim stored.
	*/
	async claimPendingForVerify(
		limit: number,
		maxNarBytes: number,
		signal?: AbortSignal
	): Promise<PendingVerificationBatch> {
		const { storage } = this.#context.ctx;
		const after = parseReadinessCursor(
			await raceVerificationOperation(
				storage.get(verificationClaimCursorKey),
				signal
			)
		);
		const claim = this.claimForVerify(limit, maxNarBytes, after, signal);
		// Store the position before leasing, so a deadline that ends the write
		// leaves no leased rows that the queue consumer never receives.
		if (claim.continuation !== undefined) {
			await raceVerificationOperation(
				storage.put(verificationClaimCursorKey, claim.continuation),
				signal
			);
		} else if (after !== undefined) {
			await raceVerificationOperation(
				storage.delete(verificationClaimCursorKey),
				signal
			);
		}
		if (claim.isScanEnd) {
			await this.recordFinishedScan(signal);
		}
		signal?.throwIfAborted();
		const leased = claim.batch.claims.map((pending) => pending.uploadId);
		this.leaseRows(leased, claim.now, claim.batch.owner);
		// The queue consumer requests another pass only after it applies a
		// verdict from a full batch. A claim that moved past a window without
		// filling its batch requests the next pass itself, so the scan reaches
		// the rows beyond without waiting for the backstop alarm. The caller does
		// not receive the batch when the request fails or the claim's deadline
		// ends, so the claim releases its leases.
		if (
			claim.continuation !== undefined &&
			claim.batch.claims.length < limit &&
			!this.isScanFinished()
		) {
			try {
				await raceVerificationOperation(
					this.commitPipeline.requestVerification(
						rootLogger(),
						this.#context.requireTenant()
					),
					signal
				);
			} catch (error) {
				this.releaseClaimLeases(claim.batch.owner, leased);
				throw error;
			}
		}
		return claim.batch;
	}

	// An expired row is work as well: the next claiming pass runs publication
	// expiry, which removes it unless expiry is waiting for its retry time or
	// keeps failing for that operation.
	hasPendingUploads(): boolean {
		const first = sql`(SELECT ${schema.pendingUploads.id} FROM ${schema.pendingUploads} INDEXED BY pending_upload_fresh_ready_idx
			WHERE ${claimableFilter(this.settleNow(), this.commitPipeline.runningUploads())} LIMIT 1)`;
		return (
			this.#context.db
				.select({ id: schema.pendingUploads.id })
				.from(schema.pendingUploads)
				.where(inArray(schema.pendingUploads.id, first))
				.get() !== undefined
		);
	}

	/**
	Resolves up to `limit` rows that need no NAR decode. A committed fresh row
	can finish crash recovery from its durable reference, and a reuse row can
	adopt its canonical object. Other fresh rows remain for the queue consumer.

	The remaining subrequest allowance determines the page size. Claiming removes a row
	from the pending set, so unclaimed rows remain available to a later pass.
	The durable claim cursor records where that pass should resume.
	*/
	async processPendingWithoutDecode(
		logger: Logger,
		limit: number,
		signal?: AbortSignal
	): Promise<number> {
		signal?.throwIfAborted();
		const affordable = Math.min(
			limit,
			affordableSubrequestOperations(
				subrequestsPerPendingSettleRow,
				pendingSettlePrefetchSubrequests + 1
			)
		);

		if (affordable === 0) {
			return 0;
		}

		const { owner, reuse, recoveryCandidates } =
			await this.claimPendingWithoutDecode(affordable, signal);
		if (reuse.length === 0 && recoveryCandidates.length === 0) {
			return 0;
		}

		const clock = await raceVerificationOperation(
			new RetryClockService(this.#context).read(),
			signal
		);
		signal?.throwIfAborted();
		if (!clock?.isActive) {
			for (const pending of [...reuse, ...recoveryCandidates]) {
				this.releaseLease(pending.id, owner, pending);
			}
			return 0;
		}

		const eligibleIds = new Set(
			this.beginRetryRows(owner, [...reuse, ...recoveryCandidates], clock).map(
				(row) => row.id
			)
		);

		try {
			const committedRecovery = await this.committedRecoveryCandidates(
				logger,
				owner,
				recoveryCandidates.filter((row) => eligibleIds.has(row.id)),
				clock,
				signal
			);
			signal?.throwIfAborted();
			const pendings = [
				...reuse.filter((row) => eligibleIds.has(row.id)),
				...committedRecovery
			];

			let settled = 0;
			const ready: PreparedSettle[] = [];

			// Reserve each row and finish the cases that do not require a NAR decode.
			// Collect rows that need shared blob data so the service can read that data
			// in batches before materialisation.
			for (const [index, pending] of pendings.entries()) {
				try {
					signal?.throwIfAborted();
					const prepared = await this.renewClaimsWhile(
						owner,
						pendings.slice(index).map((row) => row.id),
						(claimSignal) =>
							this.prepareWithoutDecode(logger, pending, owner, claimSignal),
						signal
					);

					settled += this.collectPreparedWithoutDecode(
						prepared,
						pending,
						owner,
						ready
					);
				} catch (error) {
					signal?.throwIfAborted();
					if (error instanceof UploadedObjectNotFoundError) {
						// A missing canonical object is terminal for this reuse attempt.
						if (
							await this.recordMissingObject(logger, pending, owner, signal)
						) {
							settled += 1;
						}
						continue;
					}

					this.recordFallbackFailure(
						logger,
						pending,
						owner,
						error,
						'prepare-failed',
						clock
					);
				}
			}

			if (ready.length === 0) {
				return settled;
			}

			// Read the shared blob rows once, then materialise each upload from that
			// snapshot. The charge transaction remains authoritative, and an over-quota
			// result triggers a fresh probe.
			const prefetched = await this.prefetchedFactsFor(logger, ready, signal);

			for (const [index, item] of ready.entries()) {
				try {
					signal?.throwIfAborted();
					const result = await this.renewClaimsWhile(
						owner,
						ready.slice(index).map((row) => row.pending.id),
						(signal) =>
							this.materialiseVerified(
								logger,
								item.pending,
								item.metadata,
								item.generation,
								item.replacement,
								prefetched?.get(item.metadata.narHash),
								item.owner,
								signal
							),
						signal
					);

					if (result === 'applied') {
						settled += 1;
					}
				} catch (error) {
					signal?.throwIfAborted();
					this.recordFallbackFailure(
						logger,
						item.pending,
						item.owner,
						error,
						'materialisation-failed',
						clock
					);
				}
			}

			return settled;
		} finally {
			for (const pending of [...reuse, ...recoveryCandidates]) {
				this.releaseLease(pending.id, owner, pending);
			}
		}
	}

	/**
	Reserves the canonical incarnation that the queue consumer writes while it
	verifies a declared upload. The reservation belongs to the claim owner, so
	a pass that later takes over the claim reserves a newer incarnation.
	*/
	async reserveCanonicalWrite(
		owner: string,
		uploadId: UploadId
	): Promise<CanonicalWriteReservation> {
		const pending = this.#context.db
			.select()
			.from(schema.pendingUploads)
			.where(eq(schema.pendingUploads.id, uploadId))
			.get();

		if (pending === undefined || !this.ownsActiveClaim(owner, pending)) {
			return { kind: 'revoked' };
		}

		// Some failures occur only while writing, such as a stall that the copy
		// would tolerate or an R2 error on the canonical put. Retrying the write
		// could repeat the failure until the upload is exhausted.
		if (pending.settleFailures > 0) {
			return { kind: 'declined' };
		}

		const reservation = await this.uploadState.reserveCanonicalWrite(
			pending.narHash,
			owner
		);

		if (reservation.kind !== 'reserved') {
			return reservation;
		}

		// The upload row records the reservation, so the upload gives up the
		// incarnation if it leaves verification without activating it.
		const isRecorded = this.uploadState.recordPromotion(
			uploadId,
			owner,
			() => ({
				mode: 'fused',
				reservation: { incarnation: reservation.incarnation, owner }
			})
		);

		if (!isRecorded) {
			await this.uploadState.abandonWrittenBlob(
				pending.narHash,
				reservation.incarnation,
				owner
			);

			return { kind: 'revoked' };
		}

		return reservation;
	}

	/**
	Accepts one queue batch. It first stores every verdict in the Durable
	Object's SQLite database. The synchronous local writes preserve the
	consumer's decode results if the remaining subrequest allowance covers only part of
	the batch.

	A stored verdict prevents another consumer from claiming the row and
	decoding the same NAR again. A later pass applies the verdict.

	The method applies as many verdicts as the subrequest allowance permits and returns
	the number of settled rows. The consumer uses this count to decide whether
	to continue a truncated batch.
	*/
	async recordVerifications(
		logger: Logger,
		owner: string,
		results: readonly VerificationResult[],
		signal?: AbortSignal
	): Promise<number> {
		signal?.throwIfAborted();
		const { abandoned, unownedWrites } = this.holdVerdicts(owner, results);
		await this.abandonWrites(owner, unownedWrites);
		const clock = await raceVerificationOperation(
			new RetryClockService(this.#context).read(),
			signal
		);
		signal?.throwIfAborted();
		for (const pending of abandoned) {
			if (!clock?.isActive) {
				this.releaseLease(pending.id, owner, pending);
				continue;
			}

			this.recordFallbackFailure(
				logger,
				pending,
				owner,
				undefined,
				'verification-failed',
				clock
			);
		}
		if (!clock?.isActive) {
			return 0;
		}
		signal?.throwIfAborted();

		await this.processExhaustedUploads(logger, signal, clock);
		const page = await this.applyRecordedVerdicts(logger, signal, clock);

		return page.applied;
	}

	async processExhaustedUploads(
		logger: Logger,
		signal?: AbortSignal,
		clockSnapshot?: EligibleRetryClock
	): Promise<number> {
		const now = this.#context.settleClock.now();
		const awaitingFilter = or(
			eq(schema.pendingUploads.verdict, 'pending'),
			eq(schema.pendingUploads.verdict, 'committing')
		);
		const limit = Math.min(
			maxVerificationRpcRows,
			affordableSubrequestOperations(subrequestsPerRecordedVerdict, 1)
		);
		if (limit <= 0) {
			return 0;
		}
		const claimedAt = isoTimestamp(new Date(now));
		const exhausted = isNotNull(schema.pendingUploads.settleExhaustion);
		const readyAt = sql`MAX(COALESCE(${schema.pendingUploads.settleRetryAfter}, ''), COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', ${schema.pendingUploads.claimedAt}, '+360 seconds'), ''))`;
		// A commit can start while an earlier row's work awaits, so each claim
		// reads the running commits again.
		const eligible = () =>
			and(
				exhausted,
				lte(readyAt, claimedAt),
				notRunning(this.commitPipeline.runningUploads()),
				pendingUploadOfLiveCache()
			);
		const rows = this.#context.db
			.select()
			.from(schema.pendingUploads)
			.where(eligible())

			.orderBy(asc(readyAt), asc(schema.pendingUploads.id))
			.limit(limit)
			.all();
		if (rows.length === 0) {
			return 0;
		}
		const clock =
			clockSnapshot ?? (await new RetryClockService(this.#context).read());
		if (!clock?.isActive) {
			return 0;
		}
		const owner = crypto.randomUUID();
		let completed = 0;
		for (const row of rows) {
			signal?.throwIfAborted();
			const filter = and(eq(schema.pendingUploads.id, row.id), eligible());
			const pending = this.#context.db
				.update(schema.pendingUploads)
				.set({ claimOwner: owner, claimedAt, commitReleased: false })
				.where(filter)
				.returning()
				.all()
				.at(0);

			if (pending === undefined) {
				continue;
			}
			try {
				if (await this.finishExhaustedUpload(logger, pending, owner, signal)) {
					completed += 1;
				}
			} catch {
				signal?.throwIfAborted();
				const retryAfter = isoTimestamp(
					new Date(this.#context.settleClock.now() + 10 * 60_000)
				);
				this.#context.db
					.update(schema.pendingUploads)
					.set({
						settleRetryAfter: retryAfter,
						lastSettleError: 'cleanup-failed'
					})
					.where(
						and(
							eq(schema.pendingUploads.id, pending.id),
							eq(schema.pendingUploads.claimOwner, owner),
							sql`(${schema.pendingUploads.recoveryDeadline} IS NULL OR ${schema.pendingUploads.recoveryDeadline} > ${new Date().toISOString()})`,
							this.recordedVerdictFilter(pending),
							awaitingFilter
						)
					)
					.run();
				logger.warn('exhausted upload cleanup deferred', {
					uploadId: pending.id,
					reason: 'cleanup-failed'
				});
			} finally {
				this.releaseLease(pending.id, owner, pending);
			}
		}
		return completed;
	}

	/**
	Whether any upload row has a recorded verdict awaiting application.

	The alarm calls this before running the verdict drain. The query uses the
	Durable Object's local SQLite database.
	*/
	hasRecordedVerdicts(): boolean {
		return (
			this.#context.db
				.select({ id: schema.pendingUploads.id })
				.from(schema.pendingUploads)
				.where(isNotNull(schema.pendingUploads.recordedVerdictJson))
				.limit(1)
				.get() !== undefined
		);
	}

	/**
	When the verdict drain is next due. It ignores every verdict that another
	pass in this object is applying, for as long as that pass runs.
	*/
	recordedVerdictDueAt(): number | undefined {
		return new UploadRetrySchedule(this.#context).recordedAt([
			...this.applyingRecordedVerdicts.values(),
			...this.commitPipeline.runningUploads()
		]);
	}

	/**
	Applies recorded verdicts within the invocation's subrequest slice. It prepares
	the verdicts concurrently and flushes their materialisations together.

	Keep a deferred verdict and its lease so a later page can apply it without
	another decode. Release an ignored upload's lease only after clearing the
	same recorded verdict; a concurrent replacement must remain untouched.
	An error also leaves the verdict in place for a later application attempt.
	*/
	async applyRecordedVerdicts(
		logger: Logger,
		signal?: AbortSignal,
		clockSnapshot?: EligibleRetryClock
	): Promise<RecordedVerdictPage> {
		signal?.throwIfAborted();
		const affordable = Math.min(
			maxVerificationRpcRows,
			affordableSubrequestOperations(
				subrequestsPerRecordedVerdict,
				pendingSettlePrefetchSubrequests + (clockSnapshot === undefined ? 1 : 0)
			)
		);

		if (affordable === 0) {
			return { applied: 0, resolved: 0, unresolved: 0, beingApplied: 0 };
		}

		const after = parseReadinessCursor(
			await this.#context.ctx.storage.get(recordedVerdictCursorKey)
		);
		const { held, discarded } = this.heldVerdicts(after, affordable);

		if (held.length === 0) {
			await this.#context.ctx.storage.delete(recordedVerdictCursorKey);

			return {
				applied: 0,
				resolved: discarded,
				unresolved: 0,
				beingApplied: 0
			};
		}

		const clock =
			clockSnapshot ??
			(await raceVerificationOperation(
				new RetryClockService(this.#context).read(),
				signal
			));
		signal?.throwIfAborted();
		if (!clock?.isActive) {
			return {
				applied: 0,
				resolved: discarded,
				unresolved: 0,
				beingApplied: 0
			};
		}

		const last = held.at(-1);

		if (last !== undefined) {
			await this.#context.ctx.storage.put(
				recordedVerdictCursorKey,
				readinessCursorSchema.parse({
					id: last.pending.id,
					readyAt: last.pending.readyAt
				})
			);
		}

		let applied = 0;
		// A verdict this page leaves in place is the only one it did not resolve.
		let unresolved = 0;
		let beingApplied = 0;
		const ready: ReadyRecordedVerdict[] = [];
		const claimedKeys: string[] = [];

		try {
			await mapWithConcurrency(held, maxOutgoingConnections, async (held) => {
				signal?.throwIfAborted();
				if (
					this.applyingRecordedVerdicts.has(
						this.recordedVerdictKey(held.pending)
					)
				) {
					beingApplied += 1;
					return;
				}
				const current = this.claimRecordedVerdict(held);
				if (current === undefined) {
					unresolved += 1;
					return;
				}
				claimedKeys.push(this.recordedVerdictKey(current));
				const { owner, verdict } = held;
				const [pending] = this.beginRetryRows(owner, [current], clock);
				if (pending === undefined) {
					return;
				}
				try {
					signal?.throwIfAborted();

					if (verdict.kind === 'missing') {
						const didApply = await this.recordMissingObject(
							logger,
							pending,
							owner,
							signal
						);
						if (didApply) {
							applied += 1;
						}
						const isCleared = this.clearRecordedVerdict(pending);
						if (!didApply && !isCleared) {
							unresolved += 1;
						}
						return;
					}

					const verification: DeclaredNarVerification =
						verdict.kind === 'promoted' ? { ok: true } : verdict.verification;
					const promotion = promotionOf(verdict);
					const prepared = await this.prepareRecordedVerdict(
						logger,
						pending,
						verification,
						promotion,
						owner,
						signal
					);

					if (prepared.kind === 'applied') {
						applied += 1;
						this.clearRecordedVerdict(pending);
						return;
					}

					// Rescheduling a contended verdict is progress, so the drain does
					// not count it as unresolved.
					if (prepared.kind === 'contended') {
						this.deferContended(pending, owner);
						return;
					}

					if (prepared.kind === 'ignored') {
						if (promotion.kind === 'written' && verification.ok) {
							await this.uploadState.abandonWrittenBlob(
								pending.narHash,
								promotion.incarnation,
								owner
							);
						}
						if (!this.clearRecordedVerdict(pending)) {
							unresolved += 1;
							return;
						}

						// An ignored result can leave a pending upload with no recorded
						// verdict but an active claim. Other passes cannot claim it until
						// the lease expires.
						this.releaseLease(pending.id, owner);
						return;
					}

					ready.push({ held: pending, settle: prepared.settle });
				} catch (error) {
					signal?.throwIfAborted();
					if (error instanceof UploadedObjectNotFoundError) {
						const didApply = await this.recordMissingObject(
							logger,
							pending,
							owner,
							signal
						);
						if (didApply) {
							applied += 1;
						}
						const isCleared = this.clearRecordedVerdict(pending);
						if (!didApply && !isCleared) {
							unresolved += 1;
						}
						return;
					}

					unresolved += 1;
					this.recordFallbackFailure(
						logger,
						pending,
						owner,
						error,
						'prepare-failed',
						clock
					);
				}
			});
			signal?.throwIfAborted();

			if (ready.length === 0) {
				return {
					applied,
					resolved: discarded + held.length - unresolved - beingApplied,
					unresolved,
					beingApplied
				};
			}

			// Read the shared blob rows once, then materialise each surviving upload
			// from that snapshot.
			const prefetched = await this.prefetchedFactsFor(
				logger,
				ready.map((entry) => entry.settle),
				signal
			);

			await mapWithConcurrency(ready, maxOutgoingConnections, async (entry) => {
				const item = entry.settle;
				try {
					signal?.throwIfAborted();
					const result = await this.materialiseVerified(
						logger,
						item.pending,
						item.metadata,
						item.generation,
						item.replacement,
						prefetched?.get(item.metadata.narHash),
						item.owner,
						signal
					);

					if (result === 'applied') {
						applied += 1;
						this.clearRecordedVerdict(entry.held);
						return;
					}

					if (result === 'deferred') {
						unresolved += 1;
						return;
					}

					if (!this.clearRecordedVerdict(entry.held)) {
						unresolved += 1;
						return;
					}

					this.releaseLease(entry.held.id, item.owner);
				} catch (error) {
					signal?.throwIfAborted();
					unresolved += 1;
					this.recordFallbackFailure(
						logger,
						entry.held,
						item.owner,
						error,
						'materialisation-failed',
						clock
					);
				}
			});
			signal?.throwIfAborted();

			return {
				applied,
				resolved: discarded + held.length - unresolved - beingApplied,
				unresolved,
				beingApplied
			};
		} finally {
			for (const key of claimedKeys) {
				this.applyingRecordedVerdicts.delete(key);
			}
		}
	}

	// A missing private staging object is a terminal mismatch because those bytes
	// cannot reappear. A missing shared object does not invalidate the client's NAR,
	// so remove the reuse row and report `absent` to trigger a new upload.
	async recordMissingObject(
		logger: Logger,
		pending: PendingUploadRow,
		owner: string,
		signal?: AbortSignal
	): Promise<boolean> {
		signal?.throwIfAborted();
		if (!this.ownsActiveClaim(owner, pending, signal)) {
			return false;
		}

		const metadata = parseStoredUploadPathMetadata(
			pending.id,
			pending.metadataJson
		);

		// A commit that crashed after reserving its narinfo row leaves that row
		// behind, and a root may already reference the path. Release the
		// reservation before dropping the marker.
		const reserved = this.narInfoRow(pending.cacheId, metadata.storePathHash);

		if (reserved?.narHash === metadata.narHash) {
			const read = await this.commitPipeline.readReservation(
				this.cache(pending.cacheId),
				metadata,
				reserved.generation
			);
			// The grace confirmation runs inside the same gated callback as
			// the identity proof: the input gate reopens the moment that
			// callback completes, so a confirmation outside it could race a
			// delete or recommit queued behind the gate.
			const { reclaim, served } = await this.watchingDemotion(
				pending,
				metadata,
				async (isDemoted) => {
					const charged = read.isCharged
						? await this.chargedGeneration(
								pending,
								metadata,
								reserved.generation
							)
						: unservedGeneration;
					return this.#context.criticalSection(async () => {
						if (!this.ownsActiveClaim(owner, pending, signal)) {
							return {
								reclaim: 'superseded' as const,
								served: unservedGeneration
							};
						}

						const result = await this.commitPipeline.releaseReservation({
							uploadId: pending.id,
							cache: this.cache(pending.cacheId),
							path: metadata,
							generation: reserved.generation,
							reason: 'failed-upload',
							read,
							isStillSettleable: () =>
								this.ownsActiveClaim(owner, pending, signal)
						});

						if (!this.ownsActiveClaim(owner, pending, signal)) {
							return {
								reclaim: 'superseded' as const,
								served: unservedGeneration
							};
						}
						if (result !== 'committed-current') {
							return { reclaim: result, served: unservedGeneration };
						}
						// Nix cannot fetch the charged path. The upload gives up its share
						// of the reservation, and its retention decisions do not apply.
						if (!charged.isServed || isDemoted()) {
							this.uploadState.releaseStartedCommit(pending.id);
							return { reclaim: result, served: unservedGeneration };
						}

						// This upload lost the race, so its own captured decision
						// never ran; apply it against the winning generation before
						// notifying, or a positive policy would grant nothing. The
						// push's run root retains the path for the same reason,
						// under the same proof.
						this.commitPipeline.attachRootTarget(
							this.cache(pending.cacheId),
							pending.attachRootName,
							metadata.storePathHash,
							metadata.storePath,
							pending.retentionEpoch
						);
						confirmGrace(
							this.#context,
							this.#retention,
							this.cache(pending.cacheId),
							metadata.storePathHash,
							reserved.generation,
							metadata.narHash,
							parseStoredGraceDecision(pending.graceDecisionJson)
						);

						return { reclaim: result, served: charged };
					});
				}
			);

			// After `stale-read`, a later pass decides with a new read.
			if (
				reclaim === 'stale-read' ||
				!this.ownsActiveClaim(owner, pending, signal)
			) {
				return false;
			}

			// A concurrent pass has already committed this generation, so this
			// missing verdict is stale. Clear the pending row without pruning the
			// path's root, and report whether this upload published the generation.
			if (reclaim === 'committed-current') {
				signal?.throwIfAborted();
				if (served.isServed) {
					await this.inheritAfterCommit(pending, metadata, reserved.generation);
				}
				if (!this.ownsActiveClaim(owner, pending, signal)) {
					return false;
				}
				const cleared = await this.uploadState.clearPendingUpload(
					pending.id,
					{ logger, outcome: served.verdict },
					owner
				);

				if (cleared === undefined) {
					return false;
				}

				this.notifyWaiters(cleared, served.verdict);

				return true;
			}
		}

		if (pending.r2Key === narObjectKey(metadata.narHash)) {
			signal?.throwIfAborted();
			const cleared = await this.uploadState.clearPendingUploadAndStaging(
				pending.id,
				pending.r2Key,
				metadata.narHash,
				{ logger, outcome: 'absent' },
				owner
			);

			if (cleared === undefined) {
				return false;
			}

			this.notifyWaiters(cleared, 'absent');

			return true;
		}

		signal?.throwIfAborted();
		const isSettled = await this.uploadState.markUploadTerminal(
			pending.id,
			'mismatch',
			logger,
			owner
		);

		if (!isSettled) {
			return false;
		}
		this.notifyWaiters(pending, 'mismatch');
		await this.deleteStagingObjectBestEffort(pending, signal);

		return true;
	}
}
