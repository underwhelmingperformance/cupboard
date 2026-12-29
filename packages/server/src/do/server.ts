import { type Logger, withContext } from '@cupboard/logger';
import {
	cacheNameSchema,
	type CacheScope,
	cacheScopeSchema,
	isSameCacheScope,
	type NixSha256HashString,
	type StorePathHash,
	type TenantId
} from '@cupboard/nix-store/scalars';
import { zstdDecompressionStream } from '@cupboard/nix-store/zstd';
import { accessKeyIdSchema } from '@cupboard/protocol/access-keys';
import { buildInputsCapability } from '@cupboard/protocol/build-inputs';
import {
	cacheAvailabilityMaxRequestBytes,
	cacheAvailabilityRequestSchema,
	type CacheAvailabilityResponse,
	reuseViewAvailabilityMaxRequestBytes
} from '@cupboard/protocol/cache-availability';
import { cacheMetadataMaxRequestBytes } from '@cupboard/protocol/cache-metadata';
import {
	type AuthzMeta,
	reuseViewReadContract,
	tenantContract,
	viewContentReadAuthority
} from '@cupboard/protocol/contract';
import { dependencyStatusMaxRequestBytes } from '@cupboard/protocol/dependency-status';
import { type LocalStep } from '@cupboard/protocol/deployment';
import {
	type AuthorizationDetails,
	isCoveredByToken,
	type ResourceRequest
} from '@cupboard/protocol/grants';
import { publicationIdentity } from '@cupboard/protocol/publication';
import type {
	R2CredentialCheck,
	VerifyReportInput
} from '@cupboard/protocol/reports';
import {
	type ReuseViewName,
	reuseViewNameSchema
} from '@cupboard/protocol/reuse-views';
import { isoTimestamp } from '@cupboard/protocol/scalars';
import {
	cacheRemovedVerdictCapability,
	type CommitBatchEntry,
	type CommitBlobDeclaration,
	commitCapabilitiesHeader,
	commitCapabilitiesValue,
	commitCapabilitiesValueWithCredit,
	commitCreditCapability,
	type CommitSessionFrameInput,
	type CommitSessionRequest,
	commitSessionRequestSchema,
	concededVerdictCapability,
	confirmPresentCapability,
	publicationCapability,
	type PublicationEntry,
	publicationMaxFrameBytes,
	publicationRefusalReasonsCapability,
	publicationResultSchema,
	type PushId,
	pushRootWritesCapability,
	refusalRetryAfterCapability,
	type SessionId,
	sessionIdSchema,
	uploadCapabilitiesHeader,
	uploadCapabilitiesValue,
	uploadConfirmMaxPathsFor,
	uploadConfirmPresentMaxPathsFor,
	uploadGraceFactsCapability,
	type UploadId,
	uploadIdSchema,
	uploadPlanMaxPaths,
	uploadRequestMaxBodyBytes,
	uploadRequestMaxPathsHeader
} from '@cupboard/protocol/upload';
import {
	CountingSemaphore,
	mapWithConcurrency
} from '@cupboard/shared/concurrency';
import { SpanStatusCode } from '@opentelemetry/api';
import { DurableObject } from 'cloudflare:workers';
import { and, asc, eq, sql } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { defineMiddleware } from 'hono/handler';
import { StatusCodes } from 'http-status-codes';
import { z } from 'zod';

import migrations from '../../drizzle/migrations.js';
import { type AccessClaims, type AccessTokenClaims } from '../auth/auth.ts';
import { presentedCredential } from '../auth/credential.ts';
import {
	type AuthenticatedPrincipal,
	principalAuthorityHorizon,
	principalGrants,
	requireAuthenticated
} from '../auth/principal.ts';
import { type NarVerification } from '../blob/nar-verify.ts';
import { pushIdSigningKey } from '../blob/push-credential.ts';
import { pushIdExpiresAtSeconds } from '../blob/push-id.ts';
import { sha256Hex } from '../crypto/crypto.ts';
import { type CacheId, type ResolvedCache } from '../db/cache.ts';
import { summariseLocalStepError } from '../db/local-step-attempts.ts';
import * as schema from '../db/schema.ts';
import {
	CacheCatalogueMigrationPendingError,
	CacheNotFoundError,
	CacheRemovedDuringPushError,
	CommitEntrySubrequestsExhaustedError,
	CommitSessionGrantsUnavailableError,
	CommitSessionLimitError,
	CommitUpgradeRequiredError,
	InsufficientScopeError,
	InvalidAccessTokenError,
	knownServerError,
	LocalSchemaMigrationPendingError,
	PublicationConflictError,
	PublicationExpiryPendingError,
	PublicationPathChangedError,
	PublicationPushExpiredError,
	PublicationRecoveryExpiredError,
	PublicationResendRequiredError,
	PublicationStateChangedError,
	R2PresignConfigurationMissingError,
	ServerHttpError,
	SubrequestTimeoutError,
	TenantNotConfiguredError,
	UploadNotFoundError,
	UploadRequestTooLargeError,
	ZstdUnavailableError
} from '../errors.ts';
import { type GithubWebhookMessage } from '../github/webhook-messages.ts';
import { forbidStoring } from '../http/bounded-body.ts';
import { hasAcceptedCapability } from '../http/capabilities.ts';
import {
	serverErrorHandler,
	serverHttpErrorResponse
} from '../http/error-response.ts';
import { faultResponses, recordFaultOutcome } from '../http/fault-response.ts';
import {
	attestationListObjectPrefix,
	maxVerificationRpcRows,
	narInfoObjectPrefix,
	parseNarInfoName,
	parseNarName,
	type R2ObjectKey,
	type RequestOrigin,
	textResponse,
	verificationBatchSize
} from '../http/http.ts';
import { parseRequestBody, parseRequestValue } from '../http/parse.ts';
import { readDeadline } from '../http/read-deadline.ts';
import {
	isCacheCatalogueComplete,
	isLocalCacheCatalogueComplete,
	markCacheCatalogueComplete,
	reconcileCacheCatalogue as reconcileStoredCacheCatalogue
} from '../migration/cache-access.ts';
import { requestCorrelation } from '../observability/correlation.ts';
import {
	loggerMiddleware,
	recordMethodCost,
	requestCostMiddleware,
	requestLogger,
	rootLogger
} from '../observability/logging.ts';
import {
	warnOfRefusal,
	warnOfServerFault
} from '../observability/refusal-log.ts';
import { withInternalRequest } from '../observability/request-context.ts';
import {
	annotateActiveSpan,
	recordHandledError,
	withSpan
} from '../observability/span.ts';
import { authoriseCredential, authoriseRequest } from '../orpc/authorise.ts';
import { type TenantRpcServices } from '../orpc/context.ts';
import {
	admitContractRequest,
	authenticateOnce,
	buildInputsRequestMaxBytes,
	ContractRequest,
	contractRequestMaxBytes,
	refuseCrossSiteRequest,
	refusePublicBody,
	uploadRequestMaxBytes
} from '../orpc/contract-request.ts';
import { readRequestTooLargeResponse } from '../orpc/error-bridge.ts';
import {
	reuseViewReadOrpcHandler,
	tenantOrpcHandler
} from '../orpc/handler.ts';
import { type ReuseViewReadAuthorisation } from '../orpc/reuse-view-read-router.ts';
import { commitEntryCreditBudget } from '../policy/commit-credit.ts';
import {
	commitSocketCeiling,
	maxUncreditedCommitSessions
} from '../policy/commit-sockets.ts';
import { directUploadPageSize } from '../policy/upload-pages.ts';
import { type ReadableAccessKey } from '../read/access-key-read-cache.ts';
import {
	publicReadGrants,
	publicViewGrants
} from '../read/cache-read-grants.ts';
import {
	guardRead,
	missingStorePathHashes,
	narAuthorityForView,
	serveNar
} from '../read/read.ts';
import { serverRefusal } from '../server-refusal.ts';

import {
	armAlarmForEarliest,
	armAlarmNoLaterThan,
	type MaintenanceProgress,
	MaintenanceRetrySchedule,
	noProgressRetryMs
} from './alarm.ts';
import {
	AttestationCasService,
	type AttestationReference,
	type AttestationReferenceOutcome,
	type MeasuredAttestationBundle
} from './attestation-cas-service.ts';
import { AttestationsService } from './attestations-service.ts';
import { AuthKeysService } from './auth-keys-service.ts';
import {
	type CasReferenceDemotion,
	type NarInfoDemotion
} from './blob-reaper-service.ts';
import { localMigrationBudget } from './bounded-migration.ts';
import { BuildInputsService } from './build-inputs-service.ts';
import { maxOutgoingConnections } from './bulk.ts';
import {
	CacheAdminService,
	managedRetirementEntryPrefix
} from './cache-admin-service.ts';
import { CacheListingProjection } from './cache-listing-projection.ts';
import { CachePurgeQueueService } from './cache-purge-queue-service.ts';
import { CachePurgeRetryPolicy } from './cache-purge-retry.ts';
import { CacheRegistrationService } from './cache-registration-service.ts';
import {
	CommitCreditService,
	type CommitSessionAttachment,
	commitSocketIdleMs,
	hasPacedSession,
	isSessionClosing,
	readCommitSessionAttachment,
	unpacedSessions
} from './commit-credit-service.ts';
import {
	CommitPipelineService,
	type PrefetchedCommitFacts,
	type PrefetchedMaterialisationFacts,
	type TenantAccount,
	verifyBackstopDelayMs,
	verifyBackstopKey
} from './commit-pipeline-service.ts';
import { CommitReuseGrantsService } from './commit-reuse-grants-service.ts';
import { sendCommitSessionFrame } from './commit-socket.ts';
import { ConfirmationService } from './confirmation-service.ts';
import {
	type GarbageCollectionOutcome,
	type GarbageCollectionTarget,
	type RuntimeEnv,
	ServerContext
} from './context.ts';
import { currentDeadlineSignal, withDeadlineBudget } from './deadline.ts';
import { DeletionQueueService } from './deletion-queue-service.ts';
import { DependencyStatusService } from './dependency-status-service.ts';
import { GarbageCollectionService } from './garbage-collection-service.ts';
import {
	type GithubWebhookDeliveryResult,
	GithubWebhookService
} from './github-webhook-service.ts';
import {
	capturedGraceFact,
	parseStoredGraceDecision,
	storedGraceFact
} from './grace-decision.ts';
import type { TenantHonoEnv } from './hono-env.ts';
import { IntegrityCheckService } from './integrity-check-service.ts';
import { LegacyRetentionService } from './legacy-retention-service.ts';
import {
	existingRootIncarnationKey,
	liveRootTargets
} from './live-root-targets.ts';
import { LocalSchemaRun } from './local-schema-run.ts';
import {
	type LocalStepOutcome,
	readRecordedLocalStep,
	recordLocalStep
} from './local-step.ts';
import { type LocalStepContinuation, LocalStepRun } from './local-step-run.ts';
import {
	MaintenanceEligibilityService,
	maintenancePassSubrequests,
	type PassTrigger,
	type WakeChange,
	withMaintenanceEligibility
} from './maintenance-eligibility-service.ts';
import { applyMigrations } from './migrate.ts';
import { NarInfoObjectsService } from './narinfo-objects-service.ts';
import {
	type NegotiateHints,
	negotiateHintsHeader,
	negotiateHintsSchema,
	type NegotiateHintsToken
} from './negotiate-hints.ts';
import { type ObjectFamily } from './object-move.ts';
import { OffboardingService } from './offboarding-service.ts';
import { OidcTrustService } from './oidc-trust-service.ts';
import {
	enterOperationCostOnDispatch,
	withOperationCost
} from './operation-cost.ts';
import { PathReadAuthorityService } from './path-read-authority-service.ts';
import { PrincipalAuthenticator } from './principal-authenticator.ts';
import { publicationFailure, PublicationStore } from './publication-store.ts';
import { ReconcileQueueService } from './reconcile-queue-service.ts';
import { RefreshSessionsService } from './refresh-sessions-service.ts';
import { refusalRetryAfter } from './refusal-retry-after.ts';
import { RetentionService } from './retention-service.ts';
import { RetryClockService } from './retry-clock-service.ts';
import {
	type ReusableReference,
	type ReuseAuthority
} from './reuse-authority.ts';
import {
	type ResolvedReuseView,
	ReuseViewAdminService
} from './reuse-view-admin-service.ts';
import { ReuseViewLookupService } from './reuse-view-lookup-service.ts';
import { RootReleaseService } from './root-releases.ts';
import { RootTargetCountBackfill } from './root-target-count-backfill.ts';
import { RootsService } from './roots-service.ts';
import { enterRowBudgetOnDispatch } from './row-budget.ts';
import { SigningKeysService } from './signing-keys-service.ts';
import { StatsService } from './stats-service.ts';
import {
	enterSubrequestSliceOnDispatch,
	hasRefusedSubrequests,
	isSubrequestSliceRefusal,
	recordRefusedUnit,
	refusedUnits,
	subrequestSliceBudget
} from './subrequest-slice.ts';
import {
	type TenantIdentity,
	TenantIdentityService
} from './tenant-identity-service.ts';
import { TokenExchangeService } from './token-exchange-service.ts';
import { parseStoredUploadPathMetadata } from './upload-metadata.ts';
import { UploadRetrySchedule } from './upload-retry-schedule.ts';
import {
	isAwaitingVerdict,
	UploadStateService
} from './upload-state-service.ts';
import {
	cacheRemovedVerdictFrame,
	hasAcceptedCacheRemovedVerdict,
	unservableVerdictFrame,
	uploadVerdictFrame
} from './upload-verdict.ts';
import { UploadsService, uploadStatusOf } from './uploads-service.ts';
import {
	type CanonicalWriteReservation,
	pendingSettlePrefetchSubrequests,
	type PendingVerification,
	type PendingVerificationBatch,
	subrequestsPerPendingSettleRow,
	type VerificationResult,
	VerificationService
} from './verification-service.ts';
import { WebhookKeyStates } from './webhook-key-state.ts';

const serverErrorStatus: number = StatusCodes.INTERNAL_SERVER_ERROR;
const forbiddenStatus: number = StatusCodes.FORBIDDEN;
const notFoundStatus: number = StatusCodes.NOT_FOUND;

const verificationClaimBoundSchema = z
	.number()
	.int()
	.positive()
	.max(maxVerificationRpcRows);

const verificationByteBoundSchema = z
	.number()
	.int()
	.positive()
	.max(Number.MAX_SAFE_INTEGER);

const verificationBudgetSchema = z
	.number()
	.int()
	.positive()
	.max(Number.MAX_SAFE_INTEGER);

const verificationRpcControlMarginMs = 10;

/**
The internal result of a budgeted verification claim RPC.
*/
export type VerificationClaimRpcResult =
	| {
			readonly kind: 'claimed';
			readonly batch: PendingVerificationBatch;
	  }
	| { readonly kind: 'timed-out' };

/**
The internal result of a budgeted verification record RPC.
*/
// A timed-out call lists `unheld`: the uploads that the claim owner still
// claims without a stored verdict. An object of an earlier version omits it.
export type VerificationRecordRpcResult =
	| { readonly kind: 'recorded'; readonly applied: number }
	| { readonly kind: 'timed-out'; readonly unheld?: readonly UploadId[] };

// The negotiate and preview routes on both paths: the bare default-cache path
// and the named-cache path. A response to one of these advertises the
// grace-facts capability when the client accepted it.
const uploadGracePathPattern =
	/^(?:\/cache\/[^/]+)?\/uploads(?:\/(?:preview|plan))?$/u;
const buildInputsRecordPathPattern = /^(?:\/cache\/[^/]+)?\/build-inputs$/u;

const dependencyStatusPathPattern =
	/^(?:\/cache\/[^/]+)?\/uploads\/dependency-status$/u;

// The largest body that the contract handler reads for a request.
function contractBodyLimit(
	isUploadGraceEndpoint: boolean,
	isBuildInputsUpload: boolean,
	method: string,
	pathname: string
): number {
	// A client that accepts build inputs sends `uploads.plan` requests here
	// unpaged, and a plan request with build inputs can be as large as a whole
	// client request, so its limit is the protocol's request limit, not the
	// Worker's page size. Other clients keep the earlier limit.
	if (isBuildInputsUpload) {
		return uploadRequestMaxBodyBytes;
	}

	if (isUploadGraceEndpoint) {
		return uploadRequestMaxBytes;
	}

	if (method === 'POST' && dependencyStatusPathPattern.test(pathname)) {
		return dependencyStatusMaxRequestBytes;
	}

	if (method === 'POST' && buildInputsRecordPathPattern.test(pathname)) {
		return buildInputsRequestMaxBytes;
	}

	return contractRequestMaxBytes;
}

// Reuse misses must be `no-store`. A view update or commit can make the same
// lookup succeed, and no purge key covers the cached 404.
function reuseNotFound(): Response {
	return new Response('Not found\n', {
		status: StatusCodes.NOT_FOUND,
		headers: {
			'content-type': 'text/plain; charset=utf-8',
			'cache-control': 'no-store'
		}
	});
}

// Persist incomplete garbage collection so alarms can drain a large backlog
// across bounded passes without holding the input gate continuously.
export const gcContinuationKey = 'maintenance:gc-pending';

// The maintenance pass run by the previous alarm. The next alarm resumes after
// it, which prevents a permanent backlog from starving other passes. The key
// sits outside every queue prefix.
export const maintenancePassCursorKey = 'maintenance:alarm-pass';

type MaintenancePassKey =
	| 'read-authority-demotion'
	| 'attestation-inheritance'
	| 'cache-listing-projection'
	| 'garbage-collection'
	| 'github-webhook-delivery-retention'
	| 'idle-close'
	| 'local-step'
	| 'managed-retirement'
	| 'reconcile'
	| 'root-release'
	| 'root-target-count-backfill'
	| 'signing-key-backfill'
	| 'teardown'
	| 'verdict-drain'
	| 'verify-backstop';

/**
One bounded background task an alarm can run.

`workAt` reads durable storage or local SQLite. The alarm therefore leaves
the complete subrequest allowance for the selected pass. `workAt` returns the
time from which the pass has work: now or earlier for work that is ready, a later
time for scheduled work, or `undefined` for none. A pass is due once that
time and its retry deadline have passed.

The result from `run` determines the next retry deadline.
*/
interface MaintenancePass {
	readonly key: MaintenancePassKey;
	readonly workAt: (now: number) => Promise<number | undefined>;
	readonly run: () => Promise<MaintenanceProgress>;
}

// Resume after the pass that the previous alarm ran. An unrecognised or absent
// cursor starts at the first pass.
function maintenancePassStart(
	passes: readonly MaintenancePass[],
	previous: string | undefined
): number {
	const index = passes.findIndex((pass) => pass.key === previous);

	return index === -1 ? 0 : (index + 1) % passes.length;
}

// Adapts a pass whose work is either ready now or absent.
function readyWhen(
	hasWork: () => Promise<boolean>
): (now: number) => Promise<number | undefined> {
	return async (now) => ((await hasWork()) ? now : undefined);
}

const garbageCollectionContinuationSchema = z.discriminatedUnion('scope', [
	z.object({ scope: z.literal('tenant') }),
	z.object({ scope: z.literal('cache'), cache: cacheScopeSchema })
]);
const garbageCollectionContinuationsSchema = z
	.array(garbageCollectionContinuationSchema)
	.min(1);

type GarbageCollectionContinuation = z.infer<
	typeof garbageCollectionContinuationSchema
>;
type GarbageCollectionScope =
	| { readonly scope: 'tenant' }
	| { readonly scope: 'cache'; readonly cache: CacheScope };
const tenantGarbageCollectionScope: GarbageCollectionScope = {
	scope: 'tenant'
};

// Discard an unreadable continuation. The next collection pass will rediscover
// its backlog.
function parseGarbageCollectionContinuations(
	value: unknown
): GarbageCollectionContinuation[] {
	const parsed = garbageCollectionContinuationsSchema.safeParse(value);

	if (parsed.success) {
		return parsed.data;
	}

	const single = garbageCollectionContinuationSchema.safeParse(value);

	return single.success ? [single.data] : [];
}

function garbageCollectionContinuation(
	target: GarbageCollectionTarget
): GarbageCollectionContinuation {
	if (target.scope === 'tenant') {
		return { scope: 'tenant' };
	}

	return { scope: 'cache', cache: target.cache.scope };
}

function mergeGarbageCollectionContinuation(
	pending: readonly GarbageCollectionContinuation[],
	continuation: GarbageCollectionContinuation
): GarbageCollectionContinuation[] {
	// One entry per cache is enough: repeated runs resume the same backlog. A
	// tenant-wide entry covers every cache and collapses the list to one.
	if (continuation.scope === 'tenant') {
		return [continuation];
	}

	const tenantWide = pending.find((candidate) => candidate.scope === 'tenant');

	if (tenantWide !== undefined) {
		return [tenantWide];
	}

	return [
		...pending.filter(
			(candidate) =>
				candidate.scope !== 'cache' ||
				!isSameCacheScope(candidate.cache, continuation.cache)
		),
		continuation
	];
}

/**
How many deferred rows one backstop pass reads.

The page reserves the same maximum cost for every row after subtracting the
page prefetch from the invocation's subrequest allowance. This value is a page
limit; the bounded bindings enforce the allowance during settlement. Unprocessed rows
remain pending, and the pass requests another verification run.
*/
export function verifyBackstopReuseSettleLimit(
	subrequestAllowance: number
): number {
	return Math.floor(
		(maintenancePassSubrequests(subrequestAllowance, 'continuation') -
			pendingSettlePrefetchSubrequests) /
			subrequestsPerPendingSettleRow
	);
}

type MaintenanceKind = 'gc' | 'verify' | 'local-step';

// The migration whose assertions require every cache to record its access.
const cacheAccessContractMigration = '0051_cache_identity_contract_assertions';

export class CupboardServer extends DurableObject<RuntimeEnv> {
	// Put the Durable Object row budget, the subrequest slice and a cost scope on
	// every method that the runtime can dispatch to: a request, an alarm, an RPC,
	// and any method added later. No dispatched method can run without them, and
	// none has to remember to open them itself.
	static {
		enterRowBudgetOnDispatch(this.prototype);
		enterSubrequestSliceOnDispatch(
			this.prototype,
			(server) => server.context.subrequestsPerInvocation
		);
		// Each dispatched method is its own invocation, so its cost goes on the
		// invocation's root span.
		enterOperationCostOnDispatch(this.prototype, (method, cost) => {
			recordMethodCost(rootLogger().with({ method }), cost);
		});
	}

	private readonly app = new Hono<TenantHonoEnv>();

	private readonly maintenanceChains = new Map<
		MaintenanceKind,
		Promise<undefined>
	>();

	private readonly cronMaintenanceQueued = new Set<MaintenanceKind>();
	private migrationPromise: Promise<void> | undefined;

	private isReconcileDue = false;
	private reconcileDrain: Promise<void> | undefined;

	// Apply one concurrency bound across messages and entries within a batch.
	// Otherwise several simultaneous batches can exceed the intended tenant cap.
	private readonly commitEntrySemaphore = new CountingSemaphore(
		maxOutgoingConnections
	);

	// Credit limits parsed but unfinished entries. The semaphore separately
	// limits entries that are executing.
	private readonly commitCredit: CommitCreditService;

	private readonly authKeys: AuthKeysService;
	private readonly attestationCas: AttestationCasService;
	private readonly attestations: AttestationsService;
	private readonly narInfoObjects: NarInfoObjectsService;
	private readonly uploadState: UploadStateService;
	private readonly deletionQueue: DeletionQueueService;
	private readonly reconcileQueue: ReconcileQueueService;
	private readonly signingKeys: SigningKeysService;
	private readonly cachePurgeRetry = new CachePurgeRetryPolicy();
	private readonly stats: StatsService;
	private readonly buildInputs: BuildInputsService;
	private readonly tenantIdentity: TenantIdentityService;
	private readonly oidcTrust: OidcTrustService;
	private readonly authenticator: PrincipalAuthenticator;
	private readonly retention: RetentionService;
	private readonly legacyRetention: LegacyRetentionService;
	private readonly reuseViews: ReuseViewAdminService;
	private readonly reuseLookup: ReuseViewLookupService;
	private readonly integrityCheck: IntegrityCheckService;
	private readonly cacheAdmin: CacheAdminService;
	private readonly cacheListingProjection: CacheListingProjection;
	private readonly rootTargetCountBackfill: RootTargetCountBackfill;
	private readonly cacheRegistration: CacheRegistrationService;
	private readonly garbageCollection: GarbageCollectionService;
	private readonly rootReleases: RootReleaseService;
	private readonly tokenExchange: TokenExchangeService;
	private readonly refreshSessions: RefreshSessionsService;
	private readonly uploads: UploadsService;
	private readonly confirmation: ConfirmationService;
	private readonly dependencyStatus: DependencyStatusService;
	private readonly commitPipeline: CommitPipelineService;
	private readonly verification: VerificationService;
	private readonly roots: RootsService;
	private readonly offboarding: OffboardingService;
	private readonly maintenanceEligibility: MaintenanceEligibilityService;
	private readonly maintenanceRetry: MaintenanceRetrySchedule;
	private readonly commitReuseGrants: CommitReuseGrantsService;
	private readonly localStepRun: LocalStepRun;
	private readonly localSchemaRun: LocalSchemaRun;
	readonly context: ServerContext;
	readonly githubWebhooks: GithubWebhookService;

	// Called once the `webSocketClose` handler has finished. A test sets it to
	// observe that the Durable Object has handled a client's close.
	afterCommitSocketClose: (() => void) | undefined;

	constructor(ctx: DurableObjectState, env: RuntimeEnv) {
		super(ctx, env);
		this.context = new ServerContext(ctx, env);
		this.maintenanceRetry = new MaintenanceRetrySchedule(ctx.storage);
		this.commitReuseGrants = new CommitReuseGrantsService(ctx.storage);
		this.localStepRun = new LocalStepRun(this.context);
		this.localSchemaRun = new LocalSchemaRun(this.context);
		this.cacheListingProjection = new CacheListingProjection(this.context);
		this.rootTargetCountBackfill = new RootTargetCountBackfill(this.context);

		this.tenantIdentity = new TenantIdentityService(this.context);
		this.authKeys = new AuthKeysService(this.context, this.tenantIdentity);
		this.attestationCas = new AttestationCasService(this.context);
		this.narInfoObjects = new NarInfoObjectsService(this.context);
		this.cacheRegistration = new CacheRegistrationService(this.context);
		this.attestations = new AttestationsService(
			this.context,
			this.cacheRegistration,
			this.attestationCas,
			this.narInfoObjects
		);
		this.uploadState = new UploadStateService(this.context);
		this.deletionQueue = new DeletionQueueService(
			this.context,
			this.attestationCas,
			this.attestations,
			this.narInfoObjects
		);
		this.reconcileQueue = new ReconcileQueueService(this.context);
		this.signingKeys = new SigningKeysService(
			this.context,
			this.narInfoObjects,
			this.cachePurgeRetry
		);
		this.stats = new StatsService(this.context);
		this.buildInputs = new BuildInputsService(this.context);
		this.oidcTrust = new OidcTrustService(this.context, this.tenantIdentity);
		this.authenticator = new PrincipalAuthenticator(
			this.authKeys,
			this.context.accessKeys,
			this.oidcTrust
		);
		this.retention = new RetentionService(this.context);
		this.legacyRetention = new LegacyRetentionService(this.context);
		this.reuseViews = new ReuseViewAdminService(this.context);
		this.reuseLookup = new ReuseViewLookupService(this.context);
		this.integrityCheck = new IntegrityCheckService(this.context);
		this.cacheAdmin = new CacheAdminService(
			this.context,
			this.cacheRegistration,
			this.deletionQueue,
			this.reconcileQueue
		);
		this.garbageCollection = new GarbageCollectionService(
			this.context,
			this.deletionQueue,
			this.retention,
			this.cacheAdmin
		);
		this.githubWebhooks = new GithubWebhookService(
			this.context,
			this.cacheAdmin,
			this.oidcTrust
		);
		this.rootReleases = new RootReleaseService(this.context, this.retention);
		this.tokenExchange = new TokenExchangeService(
			this.context,
			this.authKeys,
			this.oidcTrust,
			() => this.reconcileMaintenanceEligibility()
		);
		this.refreshSessions = new RefreshSessionsService(this.context);
		this.roots = new RootsService(
			this.context,
			this.cacheRegistration,
			this.retention,
			this.narInfoObjects
		);
		this.commitPipeline = new CommitPipelineService(
			this.context,
			this.signingKeys,
			this.uploadState,
			this.narInfoObjects,
			this.retention,
			this.attestations
		);
		this.uploads = new UploadsService(
			this.context,
			this.cacheRegistration,
			this.uploadState,
			this.narInfoObjects,
			this.deletionQueue,
			this.reconcileQueue,
			this.retention,
			this.roots
		);
		this.confirmation = new ConfirmationService(
			this.context,
			this.narInfoObjects,
			this.retention,
			this.roots
		);
		this.dependencyStatus = new DependencyStatusService(this.context);
		this.verification = new VerificationService(
			this.context,
			this.commitPipeline,
			this.deletionQueue,
			this.narInfoObjects,
			this.uploadState,
			this.retention,
			this.attestations
		);
		this.offboarding = new OffboardingService(this.context);
		this.maintenanceEligibility = new MaintenanceEligibilityService(
			this.context
		);
		this.commitCredit = new CommitCreditService(this.context);

		// Parked commit sockets answer keepalive pings without waking the
		// hibernated object.
		ctx.setWebSocketAutoResponse(
			new WebSocketRequestResponsePair('ping', 'pong')
		);

		this.routes();
	}

	private routes(): void {
		this.app.onError(serverErrorHandler);
		this.app.use(faultResponses);
		this.app.use(requestCostMiddleware);

		// Create the request logger before any guard runs so early failures retain
		// the request fields.
		this.app.use(loggerMiddleware);

		// Refuse HTTP access until the Durable Object has a tenant identity. The
		// control plane assigns that identity through RPC, which bypasses this guard.
		this.app.use(async (_context, next) => {
			if (this.tenantIdentity.current() === undefined) {
				throw new TenantNotConfiguredError();
			}

			await next();
		});

		// Resolve the cache from the path before any handler uses it. A bare path
		// addresses the default cache.
		this.app.use(async (context, next) => {
			context.set('cache', { kind: 'default' });
			await next();
		});
		this.app.use('/cache/:cacheName/*', async (context, next) => {
			context.set('cache', {
				kind: 'named',
				name: parseRequestValue(cacheNameSchema, context.req.param('cacheName'))
			});
			await next();
		});

		// The attestation write procedures share these prefixes and must not run
		// under a read's deadline. Hono also routes HEAD to a GET registration.
		for (const path of [
			'/attestations/*',
			'/cache/:cacheName/attestations/*',
			'/attestation-bundles/*',
			'/cache/:cacheName/attestation-bundles/*'
		]) {
			this.app.get(path, readDeadline);
		}

		// Contract routes must run before the routes that handle raw
		// Request/Response, because the oRPC handler signals an unmatched request
		// by falling through. The cache middleware above must run before this
		// handler, because a contract procedure reads the cache its path
		// selected.
		this.app.use(async (context, next) => {
			const pathname = new URL(context.req.url).pathname;
			const isUploadGraceEndpoint =
				context.req.method === 'POST' && uploadGracePathPattern.test(pathname);
			const isBuildInputsUpload =
				isUploadGraceEndpoint &&
				hasAcceptedCapability(context.req.raw, buildInputsCapability);
			const authenticate = authenticateOnce(async () => {
				admitContractRequest(context.req.raw);

				return refusePublicBody(
					context.req.raw,
					await this.authenticator.resolve(
						context.get('logger'),
						context.req.raw
					)
				);
			});
			const contract = new ContractRequest(
				context.req.raw,
				authenticate,
				contractBodyLimit(
					isUploadGraceEndpoint,
					isBuildInputsUpload,
					context.req.method,
					pathname
				)
			);
			const { matched: isMatched, response } = await tenantOrpcHandler.handle(
				contract.request,
				{
					context: {
						request: context.req.raw,
						authenticate,
						services: this.rpcServices(),
						cache: context.get('cache'),
						logger: context.get('logger'),
						onFaultOutcome: (outcome) => {
							recordFaultOutcome(context, outcome);
						}
					}
				}
			);

			if (isMatched) {
				if (isBuildInputsUpload && contract.isOversize) {
					throw new UploadRequestTooLargeError(uploadRequestMaxBodyBytes);
				}
				contract.refuseOversizeBody();

				if (isUploadGraceEndpoint && !pathname.endsWith('/confirm')) {
					response.headers.set(
						uploadRequestMaxPathsHeader,
						String(
							pathname.endsWith('/uploads/plan')
								? uploadPlanMaxPaths
								: directUploadPageSize
						)
					);
				}

				if (
					isUploadGraceEndpoint &&
					hasAcceptedCapability(context.req.raw, uploadGraceFactsCapability)
				) {
					const headers = new Headers(response.headers);
					headers.set(uploadCapabilitiesHeader, uploadCapabilitiesValue);

					return new Response(response.body, {
						status: response.status,
						statusText: response.statusText,
						headers
					});
				}

				if (pathname.endsWith('/uploads/confirm-present')) {
					const maxPaths = uploadConfirmPresentMaxPathsFor(
						subrequestSliceBudget()
					);
					response.headers.set(uploadRequestMaxPathsHeader, String(maxPaths));
				}

				if (pathname.endsWith('/uploads/confirm')) {
					const maxPaths = uploadConfirmMaxPathsFor(subrequestSliceBudget());
					response.headers.set(uploadRequestMaxPathsHeader, String(maxPaths));
				}

				if (pathname.endsWith('/uploads/credential')) {
					const echoed = [
						publicationCapability,
						confirmPresentCapability,
						pushRootWritesCapability,
						buildInputsCapability
					]
						.filter((capability) =>
							hasAcceptedCapability(context.req.raw, capability)
						)
						.join(',');
					if (echoed !== '') {
						response.headers.set(uploadCapabilitiesHeader, echoed);
					}
				}
				return response;
			}

			await next();
		});

		this.app.get('/pubkey', async (context) =>
			// Served uncached so a rotation is visible across colos at once; the
			// strong ETag still lets Nix revalidate conditionally.
			textResponse(
				context.req.raw,
				await this.signingKeys.publishedKeysBody(),
				{
					'content-type': 'text/plain; charset=utf-8',
					'cache-control': 'no-cache'
				}
			)
		);

		this.app.on(
			'GET',
			['/nix-cache-info', '/cache/:cacheName/nix-cache-info'],
			(context) =>
				textResponse(
					context.req.raw,
					this.cacheAdmin.cacheInfoBody(context.get('cache')),
					{
						'content-type': 'text/x-nix-cache-info; charset=utf-8'
					}
				)
		);

		// One chunk of a cache availability page. The Worker has authenticated
		// the reader and refused a deleted or absent cache before sending it, so
		// the chunk is answered from the shared facts without a lookup here.
		this.app.on(
			'POST',
			['/api/v1/missing-paths', '/cache/:cacheName/api/v1/missing-paths'],
			async (context) => {
				const request = await parseRequestBody(
					cacheAvailabilityRequestSchema,
					context.req.raw,
					cacheAvailabilityMaxRequestBytes
				);
				const response: CacheAvailabilityResponse = {
					missingStorePathHashes: await missingStorePathHashes(
						this.context.env.BLOBS,
						this.context.d1,
						this.context.requireTenant(),
						context.get('cache'),
						request.storePathHashes
					)
				};

				return context.json(response, StatusCodes.OK, {
					'cache-control': 'no-store'
				});
			}
		);

		// Apply `no-store` to thrown reuse errors as well as ordinary responses.
		// A shared cache must not retain a failure after its stored data is repaired.
		const renderError: (
			error: Error,
			context: Context<TenantHonoEnv>
		) => Response | Promise<Response> = serverErrorHandler;

		const uncachedReuseErrors = defineMiddleware<TenantHonoEnv>(
			async (context, next) => {
				try {
					await next();
				} catch (error) {
					context.res = await renderError(
						error instanceof Error ? error : new Error(String(error)),
						context
					);
				}

				forbidStoring(context.res.headers);
			}
		);

		this.app.use('/reuse/*', uncachedReuseErrors);
		this.registerReuseViewRoutes();

		// `/token` and `/revoke` use the presented token as their credential. The
		// Worker proxies the JWKS route to this Durable Object.
		this.app.post('/token', (context) =>
			this.tokenExchange.handleToken(context.get('logger'), context.req.raw)
		);
		this.app.post('/revoke', (context) =>
			this.tokenExchange.handleRevoke(context.get('logger'), context.req.raw)
		);
		// Both key documents are served uncached so a rotation is visible across
		// colos at once.
		this.app.get('/.well-known/jwks.json', async (context) =>
			context.json(
				{ keys: await this.authKeys.authPublicJwks() },
				StatusCodes.OK,
				{
					'cache-control': 'no-cache'
				}
			)
		);
		this.app.get('/.well-known/oauth-authorization-server', (context) => {
			return context.json(
				this.authKeys.authorizationServerMetadata(),
				StatusCodes.OK,
				{
					'cache-control': 'public, max-age=3600'
				}
			);
		});

		// The upgrade authenticates a commit session. Its frames can request credit,
		// commit individual entries or batches, and subscribe to deferred verdicts.
		this.app.on(
			'GET',
			['/commit', '/cache/:cacheName/commit'],
			this.commitSessionGuard(),
			(context) =>
				this.commitSession(
					context.req.raw,
					context.get('cache'),
					context.get('principal')
				)
		);
		this.app.on(
			'GET',
			['/attestations/:hash', '/cache/:cacheName/attestations/:hash'],
			(context) =>
				this.attestations.handleServeList(
					context.req.raw,
					context.get('cache'),
					context.req.param('hash')
				)
		);
		this.app.on(
			'GET',
			[
				'/attestation-bundles/:digest',
				'/cache/:cacheName/attestation-bundles/:digest'
			],
			(context) =>
				this.attestations.handleServeBundle(
					context.req.raw,
					context.get('cache'),
					context.req.param('digest')
				)
		);
	}

	// Every response is `no-store`: a view update, a source commit, or collection
	// can change both a hit and a miss, and no purge key covers those changes.
	private registerReuseViewRoutes(): void {
		const requestedView = (context: Context<TenantHonoEnv>) => {
			const name = reuseViewNameSchema.safeParse(context.req.param('view'));

			return name.success ? this.reuseViews.resolve(name.data) : undefined;
		};

		this.app.get('/reuse/:view/nix-cache-info', async (context) => {
			const view = requestedView(context);

			if (view === undefined) {
				return reuseNotFound();
			}

			const denied = await this.guardReuseViewRead(context.req.raw, view);

			if (denied !== undefined) {
				return denied;
			}

			return textResponse(
				context.req.raw,
				this.reuseViews.cacheInfoBody(view),
				{
					'content-type': 'text/x-nix-cache-info; charset=utf-8',
					'cache-control': 'no-store'
				}
			);
		});

		this.app.get(
			String.raw`/reuse/:view/:name{[0-9a-z]+\.narinfo}`,
			async (context) => {
				const view = requestedView(context);
				const storePathHash = parseNarInfoName(context.req.param('name') ?? '');

				if (view === undefined || storePathHash === undefined) {
					return reuseNotFound();
				}

				const denied = await this.guardReuseViewRead(context.req.raw, view);

				if (denied !== undefined) {
					return denied;
				}

				const narInfo = await this.reuseLookup.lookup(
					context.get('logger'),
					view.name,
					view.access,
					storePathHash
				);

				if (narInfo === undefined) {
					return reuseNotFound();
				}

				return textResponse(context.req.raw, narInfo.render(), {
					'content-type': 'text/x-nix-narinfo; charset=utf-8',
					'cache-control': 'no-store'
				});
			}
		);

		this.app.get('/reuse/:view/nar/:name', async (context) => {
			const view = requestedView(context);
			const nar = parseNarName(context.req.param('name'));

			if (view === undefined || nar === undefined) {
				return reuseNotFound();
			}

			const denied = await this.guardReuseViewRead(context.req.raw, view);

			if (denied !== undefined) {
				return denied;
			}

			const response = await serveNar(
				context.req.raw,
				context.env,
				this.context.requireTenant(),
				nar,
				narAuthorityForView(view.access, view.selectors),
				true
			);
			const current = requestedView(context);

			if (
				current?.revision !== view.revision ||
				current.access !== view.access
			) {
				return reuseNotFound();
			}

			return response;
		});

		this.app.post(
			'/reuse/:view/api/v1/missing-paths',
			this.serveReuseViewProbe(
				reuseViewReadContract.missingPaths['~orpc'].meta,
				reuseViewAvailabilityMaxRequestBytes
			)
		);
		this.app.post(
			'/reuse/:view/api/v1/path-info',
			this.serveReuseViewProbe(
				reuseViewReadContract.pathInfo['~orpc'].meta,
				cacheMetadataMaxRequestBytes
			)
		);
	}

	// Serves a read probe of a reuse view through the view's read contract. The
	// request is admitted and authorised against `authority`, the probe's
	// authority in the contract, before the handler reads a body of at most
	// `maximumBytes`.
	private serveReuseViewProbe(authority: AuthzMeta, maximumBytes: number) {
		return async (context: Context<TenantHonoEnv>): Promise<Response> => {
			const view = reuseViewNameSchema.safeParse(context.req.param('view'));

			if (!view.success) {
				return reuseNotFound();
			}

			const request = context.req.raw;
			const authorise = authenticateOnce(async () => {
				admitContractRequest(request);

				return this.authoriseReuseViewRead(request, view.data, authority);
			});
			const contract = new ContractRequest(request, authorise, maximumBytes);
			const { matched: isMatched, response } =
				await reuseViewReadOrpcHandler.handle(contract.request, {
					prefix: `/reuse/${view.data}`,
					context: {
						view: view.data,
						authorise,
						reauthorise: () =>
							this.authoriseReuseViewRead(request, view.data, authority),
						reuseViews: this.reuseViews,
						lookup: this.reuseLookup,
						logger: context.get('logger'),
						onFaultOutcome: (outcome) => {
							recordFaultOutcome(context, outcome);
						}
					}
				});

			if (!isMatched) {
				return reuseNotFound();
			}

			return contract.isOversize
				? readRequestTooLargeResponse(maximumBytes)
				: response;
		};
	}

	// An unknown view has no public grants, so only a credential that covers
	// the view's name can read it. The handlers answer from the returned view,
	// so they use the access that the request was authorised against.
	private async authoriseReuseViewRead(
		request: Request,
		name: ReuseViewName,
		authority: AuthzMeta
	): Promise<ReuseViewReadAuthorisation> {
		const view = this.reuseViews.resolve(name);
		const principal = await authoriseCredential(
			() => presentedCredential(request),
			(credential) =>
				this.authenticator.authenticateCredential(rootLogger(), credential),
			authority,
			{},
			{
				pathView: name,
				publicGrants: () =>
					view === undefined ? [] : publicViewGrants(name, view.access)
			}
		);

		return { principal, view };
	}

	private async guardReuseViewRead(
		request: Request,
		view: ResolvedReuseView
	): Promise<Response | undefined> {
		const decision = await guardRead(
			request,
			(credential) =>
				this.authenticator.authenticateCredential(rootLogger(), credential),
			viewContentReadAuthority,
			{
				pathView: view.name,
				publicGrants: () => publicViewGrants(view.name, view.access)
			}
		);

		return decision.kind === 'refused' ? decision.response : undefined;
	}

	// Authenticate the HTTP upgrade before creating a socket. Store the session
	// ID and cache on the accepted socket so verdict routing and cache scope
	// survive hibernation.
	private async commitSession(
		request: Request,
		cache: CacheScope,
		principal: AuthenticatedPrincipal
	): Promise<Response> {
		if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
			throw new CommitUpgradeRequiredError();
		}

		// Enforce credit only when the client negotiated it. Older clients pace
		// themselves with a fixed message window and would otherwise be closed for
		// exceeding a grant they do not understand.
		//
		// Remove this compatibility branch once every deployed client advertises
		// `commit-credit`.
		const hasNegotiatedCredit = hasAcceptedCapability(
			request,
			commitCreditCapability
		);
		this.refuseCommitSessionPastBound(hasNegotiatedCredit);

		if (hasNegotiatedCredit) {
			// Validate the credit budget before accepting the socket. A failed
			// upgrade after acceptance would leave the socket counted against the
			// tenant's connection limit.
			commitEntryCreditBudget(this.context.env);
		}

		const hasPublication = hasAcceptedCapability(
			request,
			publicationCapability
		);
		const hasRefusalReasons =
			hasPublication &&
			hasAcceptedCapability(request, publicationRefusalReasonsCapability);
		const hasCacheRemovedVerdicts = hasAcceptedCapability(
			request,
			cacheRemovedVerdictCapability
		);
		const hasConcededVerdicts = hasAcceptedCapability(
			request,
			concededVerdictCapability
		);
		const hasRefusalRetryAfter = hasAcceptedCapability(
			request,
			refusalRetryAfterCapability
		);
		if (!hasPublication) {
			this.context.cacheRepository.require(cache);
		}

		const pair = new WebSocketPair();
		const client = pair[0];
		const server = pair[1];
		const sessionId = sessionIdSchema.parse(crypto.randomUUID());

		const authenticatedUntil = principalAuthorityHorizon(
			principal,
			new Date()
		).getTime();

		await this.commitReuseGrants.save(
			sessionId,
			authenticatedUntil,
			principalGrants(principal),
			hasPublication
		);
		this.ctx.acceptWebSocket(server, [sessionId]);
		const openingGrant = this.commitCredit.openSession(
			server,
			{
				cache,
				sessionId,
				authenticatedUntil,
				correlation: requestCorrelation(request),
				reuseGrantsStored: true,
				...(hasPublication && { publication: true as const }),
				...(hasRefusalReasons && { publicationRefusalReasons: true as const }),
				...(hasCacheRemovedVerdicts && { cacheRemovedVerdicts: true }),
				...(hasConcededVerdicts && { concededVerdicts: true }),
				...(hasRefusalRetryAfter && { refusalRetryAfter: true })
			},
			hasNegotiatedCredit,
			Date.now()
		);
		await armAlarmForEarliest(this.ctx.storage, [this.nextCommitSocketClose()]);

		// Advertise optional operations on the upgrade response. The credit token
		// includes the opening grant so a negotiated client can commit immediately.
		return new Response(undefined, {
			status: StatusCodes.SWITCHING_PROTOCOLS,
			webSocket: client,
			headers: {
				[commitCapabilitiesHeader]: hasNegotiatedCredit
					? commitCapabilitiesValueWithCredit(openingGrant)
					: commitCapabilitiesValue
			}
		});
	}

	// Check the connection limit before accepting the socket so refusal remains
	// a retryable HTTP response. Hibernating sockets count until their close event.
	private refuseCommitSessionPastBound(hasNegotiatedCredit: boolean): void {
		const sockets = this.ctx.getWebSockets();
		const ceiling = commitSocketCeiling(this.context.env);

		if (sockets.length >= ceiling) {
			throw new CommitSessionLimitError(ceiling);
		}

		if (hasNegotiatedCredit) {
			return;
		}

		if (unpacedSessions(sockets) >= maxUncreditedCommitSessions) {
			throw new CommitSessionLimitError(maxUncreditedCommitSessions);
		}
	}

	// The earliest access-token or idle deadline of the open commit sessions.
	// Every authenticated session has a token deadline. A paced session also has
	// an idle deadline so the alarm can reclaim its unused credit.
	private nextCommitSocketClose(): number | undefined {
		const sockets = this.ctx.getWebSockets();
		const authenticationExpiry = this.commitCredit.nextAuthenticationExpiry();
		const idleExpiry = hasPacedSession(sockets)
			? Date.now() + commitSocketIdleMs
			: undefined;

		if (authenticationExpiry === undefined || idleExpiry === undefined) {
			return authenticationExpiry ?? idleExpiry;
		}

		return Math.min(authenticationExpiry, idleExpiry);
	}

	private async sessionReuseAuthority(
		cache: ResolvedCache,
		attachment: CommitSessionAttachment
	): Promise<ReuseAuthority> {
		const grants = await this.commitReuseGrants.read(attachment, Date.now());

		return this.reuseLookup.reuseAuthority(cache.scope, grants);
	}

	private async clearClosedSessionReuseGrants(): Promise<void> {
		const store = this.commitReuseGrants;

		for (const socket of this.ctx.getWebSockets()) {
			const attachment = readCommitSessionAttachment(socket);

			if (attachment !== undefined && isSessionClosing(attachment)) {
				await store.clear(attachment);
			}
		}
	}

	private async chargeCommitMessage(
		socket: WebSocket,
		attachment: CommitSessionAttachment,
		entries: number
	): Promise<'accounted' | 'unaccounted' | undefined> {
		const { sessionId } = attachment;
		const decision = this.commitCredit.admitMessage(
			socket,
			attachment,
			entries,
			Date.now()
		);

		// Reclaim before initiating either close. The socket remains listed until
		// the peer acknowledges it, and another grant could otherwise reach a
		// closing session.
		if (decision === 'overdrawn') {
			// A negotiated client knows its exact grant. Exceeding it is a terminal
			// protocol error, so close with 1002.
			this.commitCredit.closeSession(sessionId, Date.now());
			socket.close(1002, 'commit credit exceeded');
			await this.commitReuseGrants.clear(attachment);
			return;
		}

		if (decision === 'refused') {
			// The tenant has no capacity for another unpaced session. Use retryable
			// close code 1013 so the client reconnects and negotiates again.
			this.commitCredit.closeSession(sessionId, Date.now());
			socket.close(1013, 'too many unpaced commit sessions');
			await this.commitReuseGrants.clear(attachment);
			return;
		}

		return decision;
	}

	// The client counts every commit message against its credit, including one
	// for a cache that does not exist. Charge the message and return the credit
	// after each entry has its answer, so the server's count stays equal to the
	// client's.
	private async refuseCommitsWithoutCache(
		socket: WebSocket,
		attachment: CommitSessionAttachment,
		request: Extract<CommitSessionRequest, { op: 'commit' | 'commit-batch' }>,
		error: CacheNotFoundError
	): Promise<void> {
		const decision = await this.chargeCommitMessage(
			socket,
			attachment,
			commitEntryCount(request)
		);
		if (decision === undefined) {
			return;
		}
		const uploadIds =
			request.op === 'commit'
				? [request.uploadId]
				: request.commits.map((entry) => entry.uploadId);
		const isRemoved =
			hasAcceptedCacheRemovedVerdict(socket) &&
			this.context.cacheRepository.lastDeleted(attachment.cache) !== undefined;
		try {
			for (const uploadId of uploadIds) {
				sendCommitSessionFrame(
					socket,
					isRemoved
						? cacheRemovedVerdictFrame(uploadId)
						: {
								ev: 'error',
								uploadId,
								status: error.status,
								message: error.message,
								...refusalRetryAfter(socket, error)
							}
				);
			}
		} finally {
			if (decision === 'accounted') {
				this.commitCredit.release(
					attachment.sessionId,
					Date.now(),
					uploadIds.length
				);
			}
		}
	}

	private async runPublicationMessage(
		socket: WebSocket,
		attachment: CommitSessionAttachment,
		request: Extract<
			CommitSessionRequest,
			{ op: 'publish-batch' | 'subscribe-publication' }
		>
	): Promise<void> {
		const { sessionId } = attachment;
		const operation = request.op === 'publish-batch' ? 'publish' : 'subscribe';
		const decision = await this.chargeCommitMessage(
			socket,
			attachment,
			commitEntryCount(request)
		);

		if (decision === undefined) {
			return;
		}

		const isAccounted = decision === 'accounted';
		const releaseAll = () => {
			if (isAccounted && request.op === 'publish-batch') {
				this.commitCredit.release(
					sessionId,
					Date.now(),
					request.entries.length
				);
			}
		};

		if (attachment.publication !== true) {
			releaseAll();
			sendCommitSessionFrame(socket, { ev: 'unsupported', op: request.op });
			return;
		}
		let grants: AccessClaims['grants'];
		try {
			grants = await this.commitReuseGrants.read(attachment, Date.now());
		} catch (error) {
			const unavailable = new CommitSessionGrantsUnavailableError(error);
			rootLogger().error('commit session grants could not be read', {
				sessionId,
				op: request.op,
				error: unavailable
			});
			for (const entry of request.entries) {
				refusePublication(socket, attachment, entry, operation, unavailable);
			}
			releaseAll();
			return;
		}
		if (request.op === 'subscribe-publication') {
			// Subscriptions spend no credit, so the tenant-wide semaphore is the only
			// bound on the D1 and R2 reads that replay makes.
			const answers = await Promise.all(
				request.entries.map(async (entry) => {
					await this.commitEntrySemaphore.acquire();
					try {
						if (hasRefusedSubrequests()) {
							refusePublication(
								socket,
								attachment,
								entry,
								'subscribe',
								new CommitEntrySubrequestsExhaustedError()
							);
							return;
						}
						const command = {
							socket,
							attachment,
							pushId: request.pushId,
							entry,
							grants
						};
						const next = await this.replayPublication({
							...command,
							operationKind: 'subscribe'
						});
						if (next === 'admit') {
							await this.runSubscribedPublication(command);
						}
						return next;
					} finally {
						this.commitEntrySemaphore.release();
					}
				})
			);
			if (answers.includes('deferred')) {
				await this.requestReplayedVerification();
			}
			return;
		}
		await Promise.all(
			request.entries.map(async (entry) => {
				await this.commitEntrySemaphore.acquire();
				try {
					if (hasRefusedSubrequests()) {
						refusePublication(
							socket,
							attachment,
							entry,
							'publish',
							new CommitEntrySubrequestsExhaustedError()
						);
						return;
					}
					await this.runPublication({
						socket,
						attachment,
						pushId: request.pushId,
						entry,
						grants
					});
				} finally {
					this.commitEntrySemaphore.release();
					if (isAccounted) {
						this.commitCredit.release(sessionId, Date.now());
					}
				}
			})
		);
	}

	// Admits a subscription entry from a client without
	// `publication-refusal-reasons`. That client does not count the entry against
	// its grant, so the entry counts against the tenant's credit. A refusal
	// would use one of the entry's error retries, so the entry runs even when
	// the tenant has no unallocated credit. The caller has acquired the commit
	// entry semaphore, which bounds how far such entries exceed the tenant's
	// budget.
	private async runSubscribedPublication(
		command: PublicationCommand
	): Promise<void> {
		const { attachment } = command;
		const decision = this.commitCredit.admitSubscribedEntry(attachment);
		try {
			await this.runPublication(command);
		} finally {
			if (decision === 'accounted') {
				this.commitCredit.release(attachment.sessionId, Date.now());
			}
		}
	}

	// A message can carry several entries, which run concurrently, so each one
	// records its admission on its own span.
	private runPublication(command: PublicationCommand): Promise<void> {
		return withSpan(
			'publication',
			{ 'cupboard.publication.operation_id': command.entry.operationId },
			() => this.runPublicationEntry(command)
		);
	}

	private async runPublicationEntry(
		command: PublicationCommand
	): Promise<void> {
		const { socket, attachment, pushId, entry, grants } = command;
		try {
			const scope = attachment.cache;
			requirePublicationScope(grants, scope, entry);
			if (
				this.answersFromState(entry.operationId, pushId) &&
				(await this.replayPublication({
					...command,
					operationKind: 'publish'
				})) !== 'admit'
			) {
				return;
			}
			const admission = await this.admitPublicationEntry(command);
			if (admission.kind === 'concluded') {
				await this.replayAfterAdmission(command);
				return;
			}
			sendCommitSessionFrame(socket, {
				ev: 'publication-accepted',
				uploadId: entry.operationId
			});
			if (admission.kind === 'needs-upload') {
				sendCommitSessionFrame(socket, {
					ev: 'upload-required',
					uploadId: entry.operationId
				});
				return;
			}
			await this.runSessionCommit({
				logger: rootLogger(),
				socket,
				cache: admission.cache,
				sessionId: attachment.sessionId,
				uploadId: entry.operationId,
				authority: this.reuseLookup.reuseAuthority(scope, grants),
				identity: {
					storePathHash: entry.metadata.storePathHash,
					narHash: entry.metadata.narHash,
					retention: true
				},
				...(entry.blob !== undefined && { blob: entry.blob }),
				answerFromState: () => this.replayAfterAdmission(command),
				refuseExhausted: () => {
					refusePublication(
						socket,
						attachment,
						entry,
						'publish',
						new CommitEntrySubrequestsExhaustedError()
					);
				}
			});
		} catch (error) {
			if (error instanceof CacheRemovedDuringPushError) {
				this.refuseEntryOfRemovedCache(socket, attachment, entry);
				return;
			}
			// The operation can fail or pass its deadline, and the push can expire,
			// while admission runs.
			if (!this.answersFromState(entry.operationId, pushId)) {
				refusePublication(socket, attachment, entry, 'publish', error);
				return;
			}
			await this.replayAfterAdmission(command);
		}
	}

	// A session without `cache-removed-verdict` is refused with
	// `generation-conflict`, which every client that publishes treats as a final
	// failure of the entry.
	private refuseEntryOfRemovedCache(
		socket: WebSocket,
		attachment: CommitSessionAttachment,
		entry: PublicationEntry
	): void {
		if (hasAcceptedCacheRemovedVerdict(socket)) {
			sendCommitSessionFrame(
				socket,
				cacheRemovedVerdictFrame(entry.operationId)
			);
			return;
		}
		refusePublication(
			socket,
			attachment,
			entry,
			'publish',
			new PublicationConflictError(
				'The cache generation changed. Start a fresh push.',
				'generation-conflict'
			)
		);
	}

	// Another operation can commit, delete or verify the entry's path while
	// admission runs. Admission then refuses the entry, and running it again
	// reads the path again, so the server retries before the client sees the
	// refusal.
	private async admitPublicationEntry(command: PublicationCommand) {
		const { attachment, pushId, entry, grants } = command;
		const scope = attachment.cache;
		for (let attempt = 1; ; attempt += 1) {
			try {
				return await this.afterHotMutation(scope, () =>
					this.uploads.admitPublication(scope, pushId, entry, grants)
				);
			} catch (error) {
				// A removal during admission's awaits also changes the generation.
				if (
					error instanceof PublicationConflictError &&
					error.reason === 'generation-conflict'
				) {
					this.cacheRegistration.refusePushOfRemovedCache(scope, pushId);
				}
				if (
					!(error instanceof PublicationPathChangedError) ||
					attempt >= maxPublicationAdmissions
				) {
					throw error;
				}
			}
		}
	}

	// Answers an entry whose operation concluded after admission started.
	// Running admission again could repeat without bound, so an operation that
	// needs work again is refused as a retryable temporary failure.
	private async replayAfterAdmission(
		command: PublicationCommand
	): Promise<void> {
		const { socket, attachment, entry } = command;
		const next = await this.replayPublication({
			...command,
			operationKind: 'publish'
		});
		if (next === 'admit') {
			refusePublication(
				socket,
				attachment,
				entry,
				'publish',
				new PublicationStateChangedError()
			);
		}
	}

	// A concluded operation, and an entry with no record whose push has expired,
	// get the answer that a subscription gives.
	private answersFromState(id: UploadId, pushId: PushId): boolean {
		return (
			this.isConcludedPublication(id) ||
			(new PublicationStore(this.context).get(id) === undefined &&
				isExpiredPushId(pushId))
		);
	}

	private isConcludedPublication(id: UploadId): boolean {
		const operation = new PublicationStore(this.context).get(id);
		return (
			operation?.state === 'failed' ||
			operation?.state === 'expired' ||
			(operation?.state === 'accepted' &&
				Date.parse(operation.recoveryDeadline) <= Date.now())
		);
	}

	// Send the verdict that a live session received when the operation failed.
	// The pending row keeps a failed verification's verdict until garbage
	// collection removes the row. The operation record also keeps the verdict, so
	// a subscription can send it after the row is removed.
	private replayFailedPublication(
		socket: WebSocket,
		attachment: CommitSessionAttachment,
		operation: typeof schema.publicationOperations.$inferSelect
	): void {
		const cache = this.context.cacheRepository.resolve(attachment.cache);
		const row = this.context.db
			.select()
			.from(schema.pendingUploads)
			.where(eq(schema.pendingUploads.id, operation.id))
			.get();
		if (
			cache !== undefined &&
			row?.cacheId === cache.id &&
			(row.verdict === 'mismatch' || row.verdict === 'over-quota')
		) {
			this.replaySubscribedRow(
				socket,
				cache,
				attachment.sessionId,
				operation.id,
				row
			);
			return;
		}
		// Every reader sees an accepted operation of a removed cache as failed
		// with `absent`, so a commit refused by the removal, a subscription and a
		// resent entry of the operation all reach this replay.
		sendCommitSessionFrame(
			socket,
			this.context.cacheRepository.isRemoved(operation.cacheId) &&
				hasAcceptedCacheRemovedVerdict(socket)
				? cacheRemovedVerdictFrame(operation.id, operation.graceDecisionJson)
				: unservableVerdictFrame(
						operation.id,
						operation.graceDecisionJson,
						publicationFailure(operation.resultJson)
					)
		);
	}

	// Answers a subscription, and a `publish-batch` entry for a concluded
	// operation, from the operation's current state. Commit credit paces admission
	// and commits, and the client sends a subscription without spending credit, so
	// a subscription from a client that accepts `publication-refusal-reasons`
	// never admits or commits work. When the operation needs that work, because
	// its commit has not started or its completed path is no longer served, such a
	// subscription is refused with `resend` and the client sends the entry again
	// in a charged `publish-batch` message. For a `publish-batch` entry, and for a
	// subscription from a client without that capability, the caller runs
	// admission instead.
	//
	// Every answer uses the operation record, the pending row, the cache and the
	// path's local narinfo row as they are after the last await that the answer
	// depends on. When any of them changes during those awaits, or the path is
	// recommitted between the replay's reads of it, the replay reads them again.
	// For an accepted operation past its recovery deadline, the replay runs the
	// expiry pass for that operation first, so the answer uses the grace that the
	// expiry pass confirms and the run root that it attaches.
	private async replayPublication(
		command: PublicationReplay
	): Promise<'admit' | 'deferred' | undefined> {
		const { socket, attachment, pushId, entry, grants, operationKind } =
			command;
		try {
			const scope = attachment.cache;
			requirePublicationScope(grants, scope, entry);
			const identity = await publicationIdentity({
				tenant: this.context.requireTenant(),
				cache: scope,
				cacheGeneration: entry.cacheGeneration,
				pushId,
				metadata: entry.metadata,
				attachRoot: entry.attachRoot
			});
			if (identity.id !== entry.operationId) {
				throw new PublicationConflictError(
					'The publication parameters changed.',
					'parameters-changed'
				);
			}
			for (let read = 0; read < maxPublicationReplayReads; read += 1) {
				const before = this.publicationReplayState(scope, entry);
				const facts = await this.publicationReplayFacts(
					scope,
					pushId,
					entry,
					before
				);
				const after = this.publicationReplayState(scope, entry);
				if (
					facts.kind !== 'changed' &&
					replayStateKey(before) === replayStateKey(after)
				) {
					return this.answerPublication({
						socket,
						attachment,
						pushId,
						entry,
						canonical: identity.canonical,
						state: after,
						facts,
						operationKind
					});
				}
			}
			throw new PublicationStateChangedError();
		} catch (error) {
			refusePublication(socket, attachment, entry, operationKind, error);
			return undefined;
		}
	}

	private publicationReplayState(
		scope: CacheScope,
		entry: PublicationEntry
	): PublicationReplayState {
		const id = entry.operationId;
		const operation = new PublicationStore(this.context).get(id);
		const pending = this.context.db
			.select()
			.from(schema.pendingUploads)
			.where(eq(schema.pendingUploads.id, id))
			.get();
		const cache = this.context.cacheRepository.resolve(scope);
		const narInfo =
			cache === undefined
				? undefined
				: this.context.db
						.select({
							generation: schema.narInfos.generation,
							narHash: schema.narInfos.narHash
						})
						.from(schema.narInfos)
						.where(
							and(
								eq(schema.narInfos.cacheId, cache.id),
								eq(schema.narInfos.storePathHash, entry.metadata.storePathHash)
							)
						)
						.get();
		return {
			...(operation !== undefined && { operation }),
			...(pending !== undefined && { pending }),
			...(cache !== undefined && {
				cache: { id: cache.id, generation: cache.generation }
			}),
			...(narInfo !== undefined && { narInfo }),
			isPastDeadline:
				operation !== undefined &&
				Date.parse(operation.recoveryDeadline) <= Date.now()
		};
	}

	// Reads the D1 and R2 facts that the answer for this state needs, including
	// the frame for a served path. For an accepted operation past its deadline,
	// this runs the expiry pass, which changes the state, so the replay reads the
	// state again.
	private async publicationReplayFacts(
		scope: CacheScope,
		pushId: PushId,
		entry: PublicationEntry,
		state: PublicationReplayState
	): Promise<PublicationReplayFacts> {
		const { operation } = state;
		const { storePathHash } = entry.metadata;
		if (operation === undefined) {
			if (!isExpiredPushId(pushId)) {
				return { kind: 'none' };
			}
			const isIssued = await this.context
				.pushCredentials()
				.isIssuedToTenant(pushId);
			const cache = this.context.cacheRepository.resolve(scope);
			const isCurrentGeneration = cache?.generation === entry.cacheGeneration;
			if (!isIssued || cache === undefined || !isCurrentGeneration) {
				return { kind: 'pruned', isIssued, isCurrentGeneration };
			}
			const path = await this.servedPath(cache, entry.operationId, {
				storePathHash,
				narHash: entry.metadata.narHash,
				retention: true
			});
			if (path.kind === 'changed') {
				return path;
			}
			return {
				kind: 'pruned',
				isIssued,
				isCurrentGeneration,
				...(path.kind === 'served' && { frame: path.frame })
			};
		}
		if (operation.state === 'servable') {
			const cache = this.context.cacheRepository.resolve(scope);
			if (cache?.id !== operation.cacheId) {
				return { kind: 'none' };
			}
			const result =
				operation.resultJson === null
					? undefined
					: publicationResultSchema.parse(JSON.parse(operation.resultJson));
			const path = await this.servedPath(cache, entry.operationId, {
				storePathHash,
				narHash: result?.narHash ?? entry.metadata.narHash,
				retention: true
			});
			switch (path.kind) {
				case 'changed': {
					return path;
				}
				case 'missing': {
					return { kind: 'served' };
				}
				case 'replaced': {
					return {
						kind: 'served',
						frame: {
							ev: 'verdict',
							uploadId: entry.operationId,
							status: 'absent'
						}
					};
				}
				case 'served': {
					return { kind: 'served', frame: path.frame };
				}
			}
		}
		if (operation.state === 'accepted' && state.isPastDeadline) {
			await this.verification.expireOperation(rootLogger(), operation.id);
		}
		return { kind: 'none' };
	}

	// Whether the entry's run root includes its path. An entry without a run root
	// needs none, and a root that no longer exists includes no path.
	private isRootTarget(scope: CacheScope, entry: PublicationEntry): boolean {
		if (entry.attachRoot === undefined) {
			return true;
		}
		const cache = this.context.cacheRepository.resolve(scope);
		if (cache === undefined) {
			return false;
		}
		const root = existingRootIncarnationKey(
			this.context.db,
			cache.id,
			entry.attachRoot.name
		);
		if (root === undefined) {
			return false;
		}
		const target = this.context.db
			.select({ rootName: schema.retentionRootTargets.rootName })
			.from(schema.retentionRootTargets)
			.where(
				and(
					liveRootTargets(root),
					eq(schema.retentionRootTargets.cacheId, cache.id),
					eq(schema.retentionRootTargets.rootName, entry.attachRoot.name),
					eq(
						schema.retentionRootTargets.storePathHash,
						entry.metadata.storePathHash
					)
				)
			)
			.get();
		return target !== undefined;
	}

	// Decides the answer from the state as it is after the last await. An entry
	// whose path is served receives the frame that `publicationReplayFacts` read.
	private answerPublication(answer: {
		readonly socket: WebSocket;
		readonly attachment: CommitSessionAttachment;
		readonly pushId: PushId;
		readonly entry: PublicationEntry;
		readonly canonical: string;
		readonly state: PublicationReplayState;
		readonly facts: PublicationReplayFacts;
		readonly operationKind: 'publish' | 'subscribe';
	}): 'admit' | 'deferred' | undefined {
		const { socket, attachment, entry, state, facts } = answer;
		const { operation } = state;
		const id = entry.operationId;
		if (operation === undefined) {
			// Pruning removes an operation record only after its push has expired.
			// For an authentic expired push ID, report the committed path when it is
			// served with the entry's NAR, as `subscribe-identity` does for a missing
			// row, and report the expired push otherwise. When the operation was
			// never recorded, the entry never attached the path to its run root, so
			// the path counts as the entry's result only when that root includes it.
			if (
				!isExpiredPushId(answer.pushId) ||
				facts.kind !== 'pruned' ||
				!facts.isIssued
			) {
				throw new UploadNotFoundError(id);
			}
			if (!facts.isCurrentGeneration) {
				throw new PublicationConflictError(
					'The cache generation changed. Start a fresh push.',
					'generation-conflict'
				);
			}
			if (
				facts.frame === undefined ||
				!this.isRootTarget(attachment.cache, entry)
			) {
				throw new PublicationPushExpiredError();
			}
			sendCommitSessionFrame(socket, facts.frame);
			return undefined;
		}
		if (answer.canonical !== operation.canonicalJson) {
			throw new PublicationConflictError(
				'The publication parameters changed.',
				'parameters-changed'
			);
		}
		if (
			entry.blob !== undefined &&
			operation.blobJson !== null &&
			operation.blobJson !== JSON.stringify(entry.blob)
		) {
			throw new PublicationConflictError(
				'The compressed declaration changed.',
				'declaration-changed'
			);
		}
		if (operation.state === 'failed') {
			this.replayFailedPublication(socket, attachment, operation);
			return undefined;
		}
		if (operation.state === 'expired') {
			throw new PublicationRecoveryExpiredError();
		}
		const cache = this.context.cacheRepository.resolve(attachment.cache);
		if (cache?.id !== operation.cacheId) {
			throw new PublicationConflictError(
				'The cache generation changed. Start a fresh push.',
				'generation-conflict'
			);
		}
		if (operation.state === 'servable') {
			if (facts.kind !== 'served') {
				throw new PublicationStateChangedError();
			}
			if (facts.frame === undefined) {
				return needsWork(answer);
			}
			sendCommitSessionFrame(socket, facts.frame);
			return undefined;
		}
		// The expiry pass left the operation accepted past its deadline, so the
		// replay refuses it as retryable.
		if (state.isPastDeadline) {
			throw new PublicationStateChangedError();
		}
		const { pending } = state;
		if (pending?.verdict === undefined || pending.verdict === null) {
			return needsWork(answer);
		}
		return this.replaySubscribedRow(
			socket,
			cache,
			attachment.sessionId,
			id,
			pending
		);
	}

	// Fail only the affected upload and keep the session open for other entries.
	// An identity-bearing retry can resolve a missing pending row against the
	// current committed narinfo generation.
	private async runSessionCommit(command: SessionCommit): Promise<void> {
		const {
			logger: sessionLogger,
			socket,
			cache,
			sessionId,
			uploadId,
			authority,
			identity,
			advisory,
			blob,
			answerFromState,
			refuseExhausted
		} = command;
		let storePathHash = identity?.storePathHash;

		try {
			// Record the session before the commit can defer, so a verdict reached
			// before this returns still routes here.
			this.uploadState.attachSession(cache, uploadId, sessionId);

			const outcome = await this.metered('commit', (logger) =>
				this.afterHotMutation(cache.scope, () =>
					this.commitPipeline.commit(
						logger,
						cache,
						uploadId,
						authority,
						advisory,
						blob,
						sessionId,
						(hash) => {
							storePathHash = hash;
						}
					)
				)
			);

			if (outcome.kind === 'settled') {
				sendCommitSessionFrame(socket, {
					ev: 'settled',
					uploadId,
					response: outcome.response,
					...(outcome.grace !== undefined && { grace: outcome.grace })
				});

				return;
			}

			sendCommitSessionFrame(socket, {
				ev: 'deferred',
				uploadId,
				storePathHash: outcome.storePathHash,
				narHash: outcome.narHash,
				...(outcome.grace !== undefined && { grace: outcome.grace })
			});
		} catch (error) {
			if (isSubrequestSliceRefusal(error)) {
				if (refuseExhausted === undefined) {
					answerExhaustedEntry(socket, uploadId);
				} else {
					refuseExhausted();
				}
				return;
			}
			// The commit can find that the operation failed, expired or passed its
			// recovery deadline after admission accepted it. It can also find the
			// pending row gone, because verification completed the operation or a
			// pass cleared the row. The replay reads the record again and answers
			// from it.
			if (
				answerFromState !== undefined &&
				(this.isConcludedPublication(uploadId) ||
					error instanceof UploadNotFoundError)
			) {
				await answerFromState();
				return;
			}
			if (error instanceof PublicationRecoveryExpiredError) {
				sendCommitSessionFrame(socket, {
					ev: 'publication-refused',
					uploadId,
					reason: 'recovery-expired',
					status: error.status,
					message: error.message
				});
				return;
			}
			// The commit resolved the cache before the cache was removed.
			if (
				error instanceof CacheNotFoundError &&
				hasAcceptedCacheRemovedVerdict(socket)
			) {
				sendCommitSessionFrame(socket, cacheRemovedVerdictFrame(uploadId));
				return;
			}
			if (identity !== undefined && error instanceof UploadNotFoundError) {
				await this.resolveGoneCommitWithinSlice(
					socket,
					cache,
					uploadId,
					identity
				);
				return;
			}

			const known = serverRefusal(sessionLogger.with({ uploadId }), error);

			// Preserve client-facing errors, but never expose an internal exception
			// over the socket.
			if (known === undefined) {
				sessionLogger
					.with({ uploadId })
					.error('commit failed with an internal error', { error });
				sendCommitSessionFrame(socket, {
					ev: 'error',
					uploadId,
					status: StatusCodes.INTERNAL_SERVER_ERROR,
					message: 'internal error'
				});
				return;
			}

			warnOfRefusal(sessionLogger, 'commit refused', known, {
				uploadId,
				...(storePathHash !== undefined && { storePathHash })
			});
			sendCommitSessionFrame(socket, {
				ev: 'error',
				uploadId,
				status: known.status,
				message: known.message,
				...refusalRetryAfter(socket, known)
			});
		}
	}

	// A missing pending row can mean that verification published the upload or
	// that expiry removed it before the client received a reply. Report
	// `already-present` only when the supplied path and hash match the current
	// servable generation; otherwise report `absent`.
	//
	// The pending row also held the negotiated grace decision. If the entry uses
	// the retention-capable frame, report the path's stored grace without
	// extending it. Extending an arbitrary path needs `upload:confirm`, or
	// `upload:negotiate` beside `upload:commit` as `uploads.confirmPresent`
	// requires, and a legacy commit entry needs only `upload:commit`. Keep the
	// legacy frame shape for an entry without the retention marker.
	private async resolveGoneCommit(
		socket: WebSocket,
		cache: ResolvedCache,
		uploadId: UploadId,
		identity: Pick<CommitBatchEntry, 'storePathHash' | 'narHash' | 'retention'>
	): Promise<void> {
		sendCommitSessionFrame(
			socket,
			await this.goneCommitFrame(cache, uploadId, identity)
		);
	}

	private async resolveGoneCommitWithinSlice(
		socket: WebSocket,
		cache: ResolvedCache,
		uploadId: UploadId,
		identity: Pick<CommitBatchEntry, 'storePathHash' | 'narHash' | 'retention'>
	): Promise<void> {
		try {
			await this.resolveGoneCommit(socket, cache, uploadId, identity);
		} catch (error) {
			if (!isSubrequestSliceRefusal(error)) {
				throw error;
			}
			answerExhaustedEntry(socket, uploadId);
		}
	}

	private async goneCommitFrame(
		cache: ResolvedCache,
		uploadId: UploadId,
		identity: Pick<CommitBatchEntry, 'storePathHash' | 'narHash' | 'retention'>
	): Promise<CommitSessionFrameInput> {
		const path = await this.servedPath(cache, uploadId, identity);
		return path.kind === 'served'
			? path.frame
			: { ev: 'verdict', uploadId, status: 'absent' };
	}

	// Reads whether the cache serves the path with the identity's NAR. The path
	// is `replaced` when it is served or committed with another NAR, and
	// `changed` when it was recommitted between the two reads.
	private async servedPath(
		cache: ResolvedCache,
		uploadId: UploadId,
		identity: Pick<CommitBatchEntry, 'storePathHash' | 'narHash' | 'retention'>
	): Promise<ServedPath> {
		const servable = await this.narInfoObjects.servableNarInfoVersions(cache, [
			identity.storePathHash
		]);
		const proven = servable.get(identity.storePathHash);

		if (proven === undefined) {
			// A committed row with another NAR replaces the path even when that NAR
			// is not served.
			const committed = await this.narInfoObjects.committedNarInfoRow(
				cache,
				identity.storePathHash
			);
			return {
				kind:
					committed === undefined || committed.narHash === identity.narHash
						? 'missing'
						: 'replaced'
			};
		}

		if (proven.narHash !== identity.narHash) {
			return { kind: 'replaced' };
		}

		const committed = await this.narInfoObjects.committedNarInfoRow(
			cache,
			identity.storePathHash
		);

		if (committed === undefined) {
			return { kind: 'missing' };
		}

		if (committed.narHash !== identity.narHash) {
			return { kind: 'replaced' };
		}

		if (committed.generation !== proven.generation) {
			return { kind: 'changed' };
		}

		return {
			kind: 'served',
			frame: {
				ev: 'settled',
				uploadId,
				response: {
					storePathHash: identity.storePathHash,
					narHash: identity.narHash,
					status: 'already-present'
				},
				...(identity.retention === true && {
					grace: storedGraceFact(
						this.context.db,
						cache,
						committed.storePathHash
					)
				})
			}
		};
	}

	// Enforce cache isolation and attach the current session before replaying the
	// row's durable state. Both subscription forms use this path while the row
	// still exists. Returns `deferred` when it sent that frame for an upload
	// that waits for a verdict; the caller must then call
	// `requestReplayedVerification`.
	private replaySubscribedRow(
		socket: WebSocket,
		cache: ResolvedCache,
		sessionId: SessionId,
		uploadId: UploadId,
		row: typeof schema.pendingUploads.$inferSelect
	): 'deferred' | undefined {
		// The teardown drain deletes a removed cache's uploads later, and by then
		// the cache's name can belong to a new cache. A session of that new cache
		// receives `absent` for the upload. A session of any other cache receives
		// the same refusal as for a live upload of another cache.
		if (this.context.cacheRepository.wasReplacedBy(row.cacheId, cache)) {
			sendCommitSessionFrame(
				socket,
				uploadVerdictFrame(this.context, row, 'absent')
			);
			return undefined;
		}

		if (row.cacheId !== cache.id) {
			sendCommitSessionFrame(socket, {
				ev: 'error',
				uploadId,
				status: StatusCodes.NOT_FOUND,
				message: 'unknown upload'
			});
			return undefined;
		}

		this.uploadState.attachSession(cache, uploadId, sessionId);
		const status = uploadStatusOf(row);
		// Include grace only when this upload negotiated grace reporting. Legacy
		// clients cannot parse the extended frame.
		const graceDecision = parseStoredGraceDecision(row.graceDecisionJson);

		if (status === 'pending') {
			const metadata = parseStoredUploadPathMetadata(
				uploadId,
				row.metadataJson
			);
			sendCommitSessionFrame(socket, {
				ev: 'deferred',
				uploadId,
				storePathHash: metadata.storePathHash,
				narHash: metadata.narHash,
				...(graceDecision?.reportsGrace === true && {
					grace: capturedGraceFact(graceDecision)
				})
			});
			return isAwaitingVerdict(row) ? 'deferred' : undefined;
		}

		sendCommitSessionFrame(
			socket,
			uploadVerdictFrame(this.context, row, status, cache)
		);
		return undefined;
	}

	// A pending row can belong to a commit that stopped before it requested
	// verification, for example because the runtime reset the object. A message
	// whose replay sent `deferred` requests verification once, after every frame
	// of the message, so the client that waits for a verdict receives one.
	private async requestReplayedVerification(): Promise<void> {
		await this.commitPipeline.requestVerification(
			rootLogger(),
			this.context.requireTenant()
		);
	}

	// A missing row maps to `servable` for the legacy ID-only subscription because
	// no path identity remains to distinguish a committed upload from a reaped
	// one. Identity-aware clients use `subscribe-identity`.
	private async replaySubscribe(
		socket: WebSocket,
		cache: ResolvedCache,
		sessionId: SessionId,
		uploadIds: readonly UploadId[]
	): Promise<void> {
		let hasDeferred = false;
		for (const uploadId of uploadIds) {
			const row = this.context.db
				.select()
				.from(schema.pendingUploads)
				.where(eq(schema.pendingUploads.id, uploadId))
				.get();

			if (row === undefined) {
				sendCommitSessionFrame(socket, {
					ev: 'verdict',
					uploadId,
					status: 'servable'
				});
				continue;
			}

			if (
				this.replaySubscribedRow(socket, cache, sessionId, uploadId, row) ===
				'deferred'
			) {
				hasDeferred = true;
			}
		}

		if (hasDeferred) {
			await this.requestReplayedVerification();
		}
	}

	// For a missing row, require the supplied identity to match the current
	// committed generation. This distinguishes a completed upload from expiry or
	// a later version of the same path.
	private async replaySubscribeIdentity(
		socket: WebSocket,
		cache: ResolvedCache,
		sessionId: SessionId,
		entries: readonly CommitBatchEntry[]
	): Promise<void> {
		let hasDeferred = false;
		for (const entry of entries) {
			const { uploadId } = entry;
			if (hasRefusedSubrequests()) {
				answerExhaustedEntry(socket, uploadId);
				continue;
			}
			const row = this.context.db
				.select()
				.from(schema.pendingUploads)
				.where(eq(schema.pendingUploads.id, uploadId))
				.get();

			if (row === undefined) {
				await this.resolveGoneCommitWithinSlice(socket, cache, uploadId, entry);
				continue;
			}

			if (
				this.replaySubscribedRow(socket, cache, sessionId, uploadId, row) ===
				'deferred'
			) {
				hasDeferred = true;
			}
		}

		if (hasDeferred) {
			await this.requestReplayedVerification();
		}
	}

	private publicGrants(resource: ResourceRequest): AuthorizationDetails {
		if (resource.cache !== undefined) {
			const cache = this.context.cacheRepository.resolve(resource.cache);

			return cache === undefined
				? []
				: publicReadGrants({ scope: resource.cache, access: cache.access });
		}

		if (resource.view !== undefined) {
			const view = this.reuseViews.resolve(resource.view);

			return view === undefined ? [] : publicViewGrants(view.name, view.access);
		}

		return [];
	}

	private rpcServices(): TenantRpcServices {
		return {
			pendingCache: (id) => this.pendingCache(id),
			publicGrants: (resource) => this.publicGrants(resource),
			afterMutation: (scope, body, hasChanged) =>
				this.afterMutation(scope, body, hasChanged),
			takeNegotiateHints: (request) => {
				const token = request.headers.get(negotiateHintsHeader);

				return token === null
					? undefined
					: this.context.negotiateHints.take(token, Date.now());
			},
			cacheAdmin: this.cacheAdmin,
			signingKeys: this.signingKeys,
			authKeys: this.authKeys,
			refreshSessions: this.refreshSessions,
			webhookKeyStates: (logger) => {
				const states = new WebhookKeyStates(
					this.context,
					this.oidcTrust,
					logger
				);

				return (key) => states.describe(key);
			},
			accessKeys: this.context.accessKeys,
			githubWebhooks: this.githubWebhooks,
			accessKeyAuthority: (id) => {
				const parsed = accessKeyIdSchema.safeParse(id);

				return Promise.resolve(
					parsed.success
						? this.context.accessKeys.authorityOf(parsed.data)
						: undefined
				);
			},
			accessIdentityKeys: () => ({
				signingKey: pushIdSigningKey(this.context.env),
				tenant: this.context.requireTenant()
			}),
			retention: this.retention,
			legacyRetention: this.legacyRetention,
			reuseViews: this.reuseViews,
			oidcTrust: this.oidcTrust,
			stats: this.stats,
			integrityCheck: this.integrityCheck,
			roots: this.roots,
			deletionQueue: this.deletionQueue,
			buildInputs: this.buildInputs,
			runGarbageCollection: (logger, cache, purgeOrigin) =>
				this.collectGarbageInteractive(logger, cache, purgeOrigin),
			uploads: this.uploads,
			confirmation: this.confirmation,
			dependencyStatus: this.dependencyStatus,
			attestations: this.attestations,
			runVerification: (logger, purgeOrigin, limit) =>
				this.verifyInteractive(logger, purgeOrigin, limit)
		};
	}

	// Authorise the session for `upload:commit` in its selected cache. Each upload
	// row is checked against the same cache before it can commit.
	private commitSessionGuard() {
		return defineMiddleware<TenantHonoEnv>(async (context, next) => {
			refuseCrossSiteRequest(context.req.raw);
			const principal = await this.authenticator.resolve(
				context.get('logger'),
				context.req.raw
			);
			const cache = context.get('cache');

			await authoriseRequest(
				principal,
				{ requires: 'upload:commit', resource: { cache: { fromPath: true } } },
				{},
				{
					pathCache: { scope: cache, isAbsent: false },
					publicGrants: (resource) => this.publicGrants(resource)
				}
			);
			context.set('principal', requireAuthenticated(principal));

			await next();
		});
	}

	private pendingCache(id: string): Promise<CacheScope | undefined> {
		const uploadId = uploadIdSchema.parse(id);
		const upload = this.context.db
			.select({ cacheId: schema.pendingUploads.cacheId })
			.from(schema.pendingUploads)
			.where(eq(schema.pendingUploads.id, uploadId))
			.get();

		if (upload !== undefined) {
			return Promise.resolve(
				this.context.cacheRepository.scopeForId(upload.cacheId)
			);
		}

		const attestation = this.context.db
			.select({ cacheId: schema.pendingAttestations.cacheId })
			.from(schema.pendingAttestations)
			.where(eq(schema.pendingAttestations.id, uploadId))
			.get();

		return Promise.resolve(
			attestation === undefined
				? undefined
				: this.context.cacheRepository.scopeForId(attestation.cacheId)
		);
	}

	private async withMaintenanceEligibility<T>(
		trigger: PassTrigger,
		body: () => Promise<T>
	): Promise<T> {
		return withMaintenanceEligibility(
			this.maintenanceEligibility,
			(change) => this.reconcileMaintenanceEligibility(change),
			trigger,
			body
		);
	}

	// Reconcile in `finally` so a partial mutation cannot leave the old wake time
	// published. A hard isolate eviction can still interrupt this window. Deferred
	// verification has its queue request; deletion and time-based maintenance rely
	// on the projection's staleness backstop until the next scheduler tick.
	private async afterMutation<T>(
		scope: CacheScope | undefined,
		body: () => Promise<T>,
		hasChanged: () => boolean = () => true
	): Promise<T> {
		try {
			return await body();
		} finally {
			if (hasChanged()) {
				this.maintenanceEligibility.invalidateRetirementRecheck(scope);
				await this.reconcileMaintenanceEligibility();
			}
		}
	}

	// Do not delay a commit reply for eligibility publication. Concurrent hot-path
	// mutations share the same scheduled publication.
	private async afterHotMutation<T>(
		scope: CacheScope,
		body: () => Promise<T>
	): Promise<T> {
		try {
			return await body();
		} finally {
			this.maintenanceEligibility.invalidateRetirementRecheck(scope);
			this.scheduleMaintenanceReconcile();
		}
	}

	// While a publication is in flight, collapse new requests onto one follow-up
	// that reads the final state of the burst. Instance eviction can drop this
	// work, so the scheduler's staleness limit remains the recovery path.
	private scheduleMaintenanceReconcile(): void {
		this.isReconcileDue = true;

		if (this.reconcileDrain !== undefined) {
			return;
		}

		const drain = async (): Promise<void> => {
			try {
				while (this.isReconcileDue) {
					this.isReconcileDue = false;
					await this.reconcileMaintenanceEligibility('sooner');
				}
			} finally {
				this.reconcileDrain = undefined;
			}
		};

		// The drain outlives the request that starts it, so it has its own span
		// and cost scope.
		this.reconcileDrain = withSpan(
			'maintenance-eligibility-reconcile',
			{},
			() =>
				withOperationCost(
					'maintenance-eligibility-reconcile',
					drain,
					(cost) => {
						recordMethodCost(
							rootLogger().with({
								method: 'maintenance-eligibility-reconcile'
							}),
							cost
						);
					}
				)
		);
	}

	private async reconcileMaintenanceEligibility(
		change: WakeChange = 'any'
	): Promise<void> {
		// The conditional upsert prevents an older concurrent result from replacing
		// a newer wake time. On failure, delete the projection so maintenance remains
		// due.
		try {
			await this.maintenanceEligibility.reconcile(new Date(), change);
		} catch (error) {
			recordHandledError(error);
			rootLogger().error('maintenance eligibility reconciliation failed', {
				error
			});
			await this.invalidateMaintenanceEligibility();
		}
	}

	// Delete the projection to make the tenant due on the next scheduler tick. If
	// deletion also fails, the scheduler's staleness limit still bounds the delay.
	private async invalidateMaintenanceEligibility(): Promise<void> {
		try {
			await this.maintenanceEligibility.invalidate();
		} catch {
			// The scheduler's staleness limit bounds the delay if invalidation fails.
		}
	}

	private metered<T>(
		method: MeteredMethod,
		body: (logger: Logger) => Promise<T>
	): Promise<T> {
		const logger = rootLogger().with({ method });

		return withSpan('tenant-rpc', { method }, () =>
			withOperationCost(
				method,
				() => body(logger),
				(cost) => {
					recordMethodCost(logger, cost);
				}
			)
		);
	}

	private initialise(tenant?: TenantId): Promise<void> {
		this.migrationPromise ??= this.runInitialisation(tenant);

		return this.migrationPromise;
	}

	private async runInitialisation(tenant?: TenantId): Promise<void> {
		try {
			// Initialisation runs inside a dispatched method, which records its own
			// cost on the invocation's root span.
			await withSpan('initialise', {}, () =>
				withOperationCost(
					'initialise',
					() => this.migrateAndSeed(tenant),
					(cost) => {
						recordMethodCost(rootLogger().with({ method: 'initialise' }), cost);
					}
				)
			);
		} catch (error: unknown) {
			this.migrationPromise = undefined;

			if (
				error instanceof LocalSchemaMigrationPendingError ||
				error instanceof CacheCatalogueMigrationPendingError
			) {
				await armAlarmNoLaterThan(
					this.ctx.storage,
					Date.now() + error.retryAfterSeconds * 1000
				);
			}

			try {
				await this.localSchemaRun.reportError(
					error,
					tenant ?? this.tenantIdentity.current()?.tenant
				);
			} catch (reportError) {
				rootLogger().warn('tenant schema progress was not recorded', {
					error: reportError
				});
			}

			throw error;
		}
	}

	// Fail loudly at initialisation if the runtime lacks native zstd, before
	// an opaque per-request stream error surfaces at the first verified commit.
	private async assertZstdAvailable(): Promise<void> {
		const frame = new Uint8Array([
			40, 181, 47, 253, 32, 8, 65, 0, 0, 42, 7, 42, 7, 42, 7, 42, 7
		]);
		const expected = new Uint8Array([42, 7, 42, 7, 42, 7, 42, 7]);

		let restored: Uint8Array;

		try {
			const frameResponse = new Response(frame);
			const decompressed = frameResponse.body?.pipeThrough(
				zstdDecompressionStream()
			);
			const decompressedResponse = new Response(decompressed);
			restored = new Uint8Array(await decompressedResponse.arrayBuffer());
		} catch (error) {
			throw new ZstdUnavailableError({ cause: error });
		}

		const isMatch =
			restored.length === expected.length &&
			expected.every((byte, index) => restored[index] === byte);

		if (!isMatch) {
			throw new ZstdUnavailableError();
		}
	}

	private async migrateAndSeed(explicitTenant?: TenantId): Promise<void> {
		const migrationBudget = localMigrationBudget();

		// Cache access comes from this tenant's D1 catalogue, which a SQLite
		// migration cannot read. Reconcile it before the contraction assertions.
		// Both calls need the whole bundle so admission can verify an object
		// that already applied migrations beyond the stopping point.
		const expansion = await applyMigrations(this.context.db, migrations, {
			stopBefore: cacheAccessContractMigration,
			budget: migrationBudget
		});

		if (expansion.kind === 'pending') {
			throw new LocalSchemaMigrationPendingError(expansion);
		}
		await this.assertZstdAvailable();

		const tenant = explicitTenant ?? this.tenantIdentity.current()?.tenant;

		if (tenant === undefined) {
			throw new TenantNotConfiguredError();
		}

		const isCatalogueComplete = await isCacheCatalogueComplete(
			this.context,
			tenant
		);

		const isReconciling =
			!isCatalogueComplete || !isLocalCacheCatalogueComplete(this.context);

		if (isReconciling) {
			const outcome = await reconcileStoredCacheCatalogue(this.context, tenant);

			if (outcome.status === 'pending') {
				throw new CacheCatalogueMigrationPendingError();
			}

			if (!isCatalogueComplete) {
				await markCacheCatalogueComplete(this.context, tenant);
			}
		}

		const contraction = await applyMigrations(this.context.db, migrations, {
			budget: migrationBudget
		});

		if (contraction.kind === 'pending') {
			throw new LocalSchemaMigrationPendingError({
				...contraction,
				hasCommitted:
					expansion.hasCommitted || isReconciling || contraction.hasCommitted
			});
		}

		if (
			this.cacheListingProjection.hasPending() ||
			this.rootTargetCountBackfill.hasPending()
		) {
			await this.ctx.storage.setAlarm(Date.now());
		}

		this.context.grantsContracted =
			this.context.db
				.select({ complete: schema.grantContraction.complete })
				.from(schema.grantContraction)
				.get()?.complete ?? false;

		this.oidcTrust.seedOwnerRule();
		await this.uploadState.migratePendingNarRefreshMarkers();
		await this.localSchemaRun.complete(tenant);
		await this.commitPipeline.armRecoveryBackstop();
	}

	// Resolve the chain marker even when a pass fails. The failure reaches its own
	// caller without preventing the next pass of the same kind from running.
	private async runExclusiveMaintenance<T>(
		kind: MaintenanceKind,
		body: () => Promise<T>
	): Promise<T> {
		const previous = this.maintenanceChains.get(kind);
		const { promise, resolve } = Promise.withResolvers<undefined>();
		this.maintenanceChains.set(kind, promise);

		if (previous !== undefined) {
			await previous;
		}

		try {
			return await body();
		} finally {
			resolve(undefined);

			if (this.maintenanceChains.get(kind) === promise) {
				this.maintenanceChains.delete(kind);
			}
		}
	}

	// Coalesce cron ticks while a pass of the same kind is queued or running. The
	// active pass republishes any remaining maintenance as due, and a later
	// scheduler tick returns. Garbage collection also persists its own continuation.
	private async runCoalescedCronMaintenance(
		kind: MaintenanceKind,
		body: () => Promise<void>
	): Promise<void> {
		if (this.cronMaintenanceQueued.has(kind)) {
			return;
		}

		this.cronMaintenanceQueued.add(kind);

		try {
			await this.runExclusiveMaintenance(kind, body);
		} finally {
			this.cronMaintenanceQueued.delete(kind);
		}
	}

	// Persist the scope while collection or narinfo deletion has more work. The
	// alarm resumes that scope under its own row budget, leaving the input gate
	// free for requests between passes.
	private async collectGarbageOnce(
		trigger: PassTrigger,
		scope: GarbageCollectionScope = tenantGarbageCollectionScope
	): Promise<void> {
		const target: GarbageCollectionTarget =
			scope.scope === 'tenant'
				? { scope: 'tenant' }
				: {
						scope: 'cache',
						cache: this.context.cacheRepository.require(scope.cache)
					};
		const continuation = garbageCollectionContinuation(target);

		await this.runGarbagePass(
			() =>
				this.metered('garbage-collection', (logger) =>
					this.withMaintenanceEligibility(trigger, async () => {
						const outcome = await this.garbageCollection.collectGarbage(
							logger,
							target
						);

						for (const recheck of outcome.retirementRechecks) {
							if (
								target.scope !== 'tenant' ||
								recheck.pendingExpiryBacklog ||
								this.deletionQueue.hasQueuedNarInfoDeletions()
							) {
								continue;
							}

							if (recheck.cacheGraphComplete) {
								this.maintenanceEligibility.completeRetirementRecheck(
									recheck.cacheId,
									recheck
								);
								continue;
							}

							// The next scan of the cache is the only progress for its
							// recheck, so check again when the interval allows it.
							if (recheck.scanAllowedAt !== undefined) {
								this.maintenanceEligibility.completeRetirementRecheck(
									recheck.cacheId,
									recheck,
									new Date(),
									new Date(recheck.scanAllowedAt)
								);
							}
						}

						return outcome;
					})
				),
			continuation
		);
	}

	// Collection can commit a bounded expiry batch before later R2 or deletion
	// work fails. Every driver therefore re-arms the continuation on failure; a
	// successful pass updates or clears it from the returned backlog state.
	private async runGarbagePass(
		collect: () => Promise<GarbageCollectionOutcome>,
		continuation: GarbageCollectionContinuation,
		isScanning = true
	): Promise<GarbageCollectionOutcome> {
		try {
			const outcome = await collect();
			await this.settleGarbageContinuation(outcome, continuation, isScanning);

			return outcome;
		} catch (error) {
			await this.armGarbageContinuation(continuation);

			throw error;
		}
	}

	private async settleGarbageContinuation(
		outcome: GarbageCollectionOutcome,
		continuation: GarbageCollectionContinuation,
		isScanning: boolean
	): Promise<void> {
		// A withdrawn deferred deletion is not work until its deferral ends. When a
		// pending upload defers it, collection runs again when that upload expires.
		// The inheritance drain resumes collection when it releases a deletion.
		if (outcome.hasMoreWork) {
			await this.armGarbageContinuation(continuation);

			return;
		}

		// Clearing the tenant-wide continuation deletes every pending
		// continuation, including a cache-scoped one that another pass armed. A
		// pass without a scan advances no cache, so it leaves them in place.
		if (isScanning) {
			await this.clearGarbageContinuation(continuation);
		}

		await this.deletionQueue.clearDeferralWake();

		// Decide from one instant after both markers are cleared. An upload can
		// expire while they are cleared. Its deletion is then work at that
		// instant, and every later expiry sets the wake.
		const now = new Date();

		if (this.deletionQueue.hasNarInfoDeletionWork(now)) {
			await this.armGarbageContinuation(continuation);

			return;
		}

		await this.deletionQueue.armDeferralWake(now);
	}

	// A deferral wake has only expiry work, so it runs the bounded deletes
	// without a reachability scan. If the deletes leave a backlog, a tenant-wide
	// collection resumes it.
	private async collectWithoutScanOnce(): Promise<void> {
		await this.runExclusiveMaintenance('gc', () =>
			this.runGarbagePass(
				() =>
					this.metered('garbage-collection', (logger) =>
						this.withMaintenanceEligibility('continuation', () =>
							this.garbageCollection.collectExpiredRowsWithoutScan(logger)
						)
					),
				garbageCollectionContinuation({ scope: 'tenant' }),
				false
			)
		);
	}

	// Use the same serial chain and durable continuation as cron and alarm-driven
	// collection. A bounded interactive pass must also resume through alarms.
	private collectGarbageInteractive(
		logger: Logger,
		target: GarbageCollectionTarget,
		purgeOrigin: RequestOrigin | undefined
	): Promise<GarbageCollectionOutcome> {
		return this.runExclusiveMaintenance('gc', () =>
			this.runGarbagePass(() => {
				this.garbageCollection.requestScan(target);

				return this.garbageCollection.collectGarbage(
					logger,
					target,
					purgeOrigin
				);
			}, garbageCollectionContinuation(target))
		);
	}

	// Share the cron verification chain and reset the queue-request guard before
	// this pass claims rows. A later deferral then requests another pass.
	//
	// Settlement and scanning share the invocation's subrequest allowance. The requested
	// limit caps the page, and the remaining allowance determines the work
	// completed by this invocation.
	private verifyInteractive(
		logger: Logger,
		purgeOrigin: RequestOrigin | undefined,
		limit: number
	): Promise<VerifyReportInput> {
		return this.runExclusiveMaintenance('verify', () =>
			(async () => {
				this.commitPipeline.onVerificationPassStarted();
				const retryClock = new RetryClockService(this.context);
				if (retryClock.isBlocked()) {
					await retryClock.read();
				}
				await this.withMaintenanceEligibility('fresh', () =>
					this.verification.expirePublications(logger)
				);
				await this.verification.processPendingWithoutDecode(logger, limit);

				if (this.verification.hasPendingUploads()) {
					await this.commitPipeline.requestVerification(
						logger,
						this.context.requireTenant()
					);
				}

				return this.verification.verifyBatch(logger, purgeOrigin, limit);
			})()
		);
	}

	private async armGarbageContinuation(
		continuation: GarbageCollectionContinuation
	): Promise<void> {
		const pending = parseGarbageCollectionContinuations(
			await this.ctx.storage.get(gcContinuationKey)
		);
		await this.ctx.storage.put(
			gcContinuationKey,
			mergeGarbageCollectionContinuation(pending, continuation)
		);
		await this.ctx.storage.setAlarm(Date.now());
	}

	private async clearGarbageContinuation(
		continuation: GarbageCollectionContinuation
	): Promise<void> {
		const stored = await this.ctx.storage.get(gcContinuationKey);

		if (stored === undefined) {
			return;
		}

		const pending = parseGarbageCollectionContinuations(stored);
		const remaining =
			continuation.scope === 'tenant'
				? []
				: pending.filter(
						(candidate) =>
							candidate.scope !== 'cache' ||
							!isSameCacheScope(candidate.cache, continuation.cache)
					);

		if (remaining.length === 0) {
			await this.ctx.storage.delete(gcContinuationKey);
			return;
		}

		await this.ctx.storage.put(gcContinuationKey, remaining);
		await this.ctx.storage.setAlarm(Date.now());
	}

	private async resumeGarbageCollection(): Promise<void> {
		const stored = await this.ctx.storage.get(gcContinuationKey);
		const pending = parseGarbageCollectionContinuations(stored);

		// Do not enter the serial chain without a continuation. Delete a malformed
		// marker; the next collection pass will rediscover its backlog.
		if (pending.length === 0) {
			if (stored !== undefined) {
				await this.ctx.storage.delete(gcContinuationKey);
			}

			return;
		}

		await this.runExclusiveMaintenance('gc', async () => {
			// Re-read under the chain: a collection that ran while this pass waited
			// may have drained the marker, in which case there is nothing left to
			// resume.
			const continuation = parseGarbageCollectionContinuations(
				await this.ctx.storage.get(gcContinuationKey)
			)[0];

			if (continuation === undefined) {
				return;
			}

			await this.collectGarbageOnce(
				'continuation',
				continuation.scope === 'cache'
					? { scope: 'cache', cache: continuation.cache }
					: { scope: 'tenant' }
			);
		});
	}

	// The alarm drains negotiated paths in bounded passes. That keeps the R2
	// probes off the push path and releases the input gate between passes. Clear
	// the keys for reconciled targets, leave the deferred targets
	// queued, and clear the origin only after the queue drains.
	//
	// Report a stall when every attempted target remains queued. The retry delay
	// then prevents a persistent probe or repair fault from running alarms back to
	// back.
	private async reconcileNegotiatedOnce(): Promise<MaintenanceProgress> {
		const queued = await this.reconcileQueue.claimChunk();

		if (queued.size === 0) {
			await this.reconcileQueue.clearOrigin();

			return 'progressed';
		}

		const origin = await this.reconcileQueue.origin();

		const clearedCount = await this.metered('reconcile', (logger) =>
			this.withMaintenanceEligibility('continuation', async () => {
				const deferred = await this.verification.reconcileTargets(
					logger,
					queued.values().toArray(),
					origin
				);
				const deferredKeys = new Set(
					deferred.map((target) => this.reconcileQueue.entryKey(target))
				);
				const clearedTargets = queued
					.entries()
					.filter(([key]) => !deferredKeys.has(key))
					.toArray();

				try {
					await this.reconcileQueue.clearKeys(
						clearedTargets.map(([key]) => key)
					);
				} finally {
					const clearedCacheIds = new Set(
						clearedTargets.map(([, target]) => target.cacheId)
					);
					for (const cacheId of clearedCacheIds) {
						this.maintenanceEligibility.invalidateRetirementRecheck(cacheId);
					}
				}

				return clearedTargets.length;
			})
		);

		if (!(await this.reconcileQueue.hasPending())) {
			await this.reconcileQueue.clearOrigin();

			return 'progressed';
		}

		if (clearedCount === 0) {
			return 'stalled';
		}

		await armAlarmNoLaterThan(this.ctx.storage, Date.now());

		return 'progressed';
	}

	// A deletion that the inheritance queue deferred becomes work when the drain
	// removes the queued path. Resume collection for it then.
	private async drainAttestationInheritance(): Promise<MaintenanceProgress> {
		const outcome = await this.metered('attestation-inheritance', (logger) =>
			this.attestations.drainInheritanceQueue(logger)
		);
		const hasReleasedDeletion = outcome.dequeued.some((path) =>
			this.deletionQueue.hasDeletionReleasedByInheritance(
				path.cacheId,
				path.storePathHash,
				path.generation,
				path.narHash
			)
		);

		if (hasReleasedDeletion) {
			await this.armGarbageContinuation({ scope: 'tenant' });
		}

		return outcome.progress;
	}

	// Use this alarm when a verification queue request is lost. At the deadline,
	// resolve a bounded set of reuse rows that need no decoding, then request the
	// queue again. Fresh NAR decoding must stay off the Durable Object.
	// {@link renewOwnedDeadlines} handles a deadline that has not arrived.
	private async resumeVerifyBackstop(backstopLogger: Logger): Promise<void> {
		const dueAt = new UploadRetrySchedule(this.context).freshAt(
			this.commitPipeline.runningUploads()
		);
		if (dueAt === undefined) {
			await this.ctx.storage.delete(verifyBackstopKey);
			return;
		}
		if (dueAt > Date.now()) {
			await this.ctx.storage.put(verifyBackstopKey, dueAt);
			await armAlarmNoLaterThan(this.ctx.storage, dueAt);
			return;
		}

		await this.metered('verify-backstop', (logger) =>
			this.withMaintenanceEligibility('continuation', () =>
				this.verification.processPendingWithoutDecode(
					logger,
					verifyBackstopReuseSettleLimit(this.context.subrequestsPerInvocation)
				)
			)
		);
		await this.commitPipeline.requestVerification(
			backstopLogger,
			this.context.requireTenant()
		);
	}

	// Settle decode-free rows within the invocation's subrequest allowance, then build the
	// claim snapshot from the Durable Object's local SQLite database.
	//
	// Request another queue pass after settlement makes progress and claimable
	// rows remain. This continues decode-free reuse rows that were outside the
	// current allowance. The request also arms the backstop in case the queue
	// message is lost.
	private async claimVerificationBatchOperation(
		limit: number,
		maxNarBytes: number,
		onClaimed?: (batch: PendingVerificationBatch) => void
	): Promise<PendingVerificationBatch> {
		await this.initialise();
		// Claiming is the start of a pass: re-arm the prompt-verify guard before
		// taking the snapshot so a deferral after it triggers a fresh request.
		this.commitPipeline.onVerificationPassStarted();

		return this.metered('claim-verifications', (logger) =>
			(async () => {
				const signal = currentDeadlineSignal();
				signal?.throwIfAborted();
				const settled = await this.withMaintenanceEligibility(
					'continuation',
					async () => {
						await this.verification.expirePublications(logger, signal);
						signal?.throwIfAborted();
						return this.verification.processPendingWithoutDecode(
							logger,
							limit,
							signal
						);
					}
				);
				signal?.throwIfAborted();

				const batch = await this.verification.beginVerificationBatch(
					await this.verification.claimPendingForVerify(
						limit,
						maxNarBytes,
						signal
					),
					signal
				);
				await this.withMaintenanceEligibility('continuation', () =>
					this.verification.processExhaustedUploads(logger, signal)
				);
				await this.armUploadRetries();

				onClaimed?.(batch);

				if (settled > 0 && this.verification.hasPendingUploads()) {
					await this.commitPipeline.requestVerification(
						logger,
						this.context.requireTenant()
					);
				}

				return batch;
			})()
		);
	}

	private validateVerificationResults(
		results: readonly VerificationResult[]
	): void {
		if (results.length > maxVerificationRpcRows) {
			throw new RangeError(
				`A verification result batch may contain at most ${String(maxVerificationRpcRows)} entries.`
			);
		}
	}

	private async armUploadRetries(): Promise<void> {
		const schedule = new UploadRetrySchedule(this.context);
		// Read the marker before the schedule. A read between the schedule and
		// the delete would let another request store a deadline that this call
		// then deletes.
		const stored = await this.ctx.storage.get(verifyBackstopKey);
		const freshAt = schedule.freshAt(this.commitPipeline.runningUploads());
		if (freshAt === undefined && stored !== undefined) {
			await this.ctx.storage.delete(verifyBackstopKey);
		}
		if (freshAt !== undefined) {
			const now = Date.now();
			const dueAt = freshAt <= now ? now + verifyBackstopDelayMs : freshAt;
			await this.ctx.storage.put(verifyBackstopKey, dueAt);
			await armAlarmNoLaterThan(this.ctx.storage, dueAt);
		}
		const recordedAt = schedule.recordedAt(
			this.commitPipeline.runningUploads()
		);
		if (recordedAt !== undefined) {
			await armAlarmNoLaterThan(this.ctx.storage, recordedAt);
		}
	}

	// The RPC stores every non-abandoned verdict on its upload row; an abandoned
	// verdict releases the lease locally. It then applies as many stored verdicts
	// as the allowance covers and arms the alarm when recorded verdicts remain.
	private recordVerificationsOperation(
		owner: string,
		results: readonly VerificationResult[]
	): Promise<number> {
		return this.metered('record-verifications', (logger) =>
			(async () => {
				const signal = currentDeadlineSignal();
				signal?.throwIfAborted();
				let applied: number;

				try {
					applied = await this.withMaintenanceEligibility('continuation', () =>
						this.verification.recordVerifications(
							logger,
							owner,
							results,
							signal
						)
					);
				} finally {
					// The drain is not due for a verdict while this pass applies it, so
					// arm the alarm for the verdicts that this pass leaves recorded,
					// including after an error.
					await this.armUploadRetries();
				}
				signal?.throwIfAborted();

				return applied;
			})()
		);
	}

	// A pass that resolved none of its page failed on every verdict it tried,
	// so it reports a stall and waits. Do not judge this by the number of held
	// verdicts: a commit can record a new one while the pass runs.
	private async drainRecordedVerdicts(): Promise<MaintenanceProgress> {
		const page = await this.metered('verdict-drain', (logger) =>
			this.withMaintenanceEligibility('continuation', () =>
				(async () => {
					await this.verification.processExhaustedUploads(logger);
					return this.verification.applyRecordedVerdicts(logger);
				})()
			)
		);

		const now = Date.now();
		const dueAt = this.verification.recordedVerdictDueAt();
		if (dueAt === undefined || dueAt > now) {
			return 'progressed';
		}

		// The drain stalls when the page resolved nothing, unless another pass was
		// applying every verdict that the page read. Those verdicts do not make
		// the drain due, so a due verdict is outside the page and the next alarm
		// reads it.
		if (
			page.resolved === 0 &&
			(page.unresolved > 0 || page.beingApplied === 0)
		) {
			return 'stalled';
		}

		await armAlarmNoLaterThan(this.ctx.storage, Date.now());

		return 'progressed';
	}

	/**
	The object families a move relocates, each with the service that owns the
	objects it holds. A family builds its own keys and answers what its own
	objects record about the commit that produced them, so a move never reads
	either layout itself.
	*/
	private objectFamilies(): readonly ObjectFamily[] {
		return [
			{
				prefix: narInfoObjectPrefix,
				key: (cache, storePathHash) =>
					this.narInfoObjects.objectKey(cache, storePathHash),
				currentObjects: (cache, objects) =>
					this.narInfoObjects.currentObjects(cache, objects)
			},
			{
				prefix: attestationListObjectPrefix,
				key: (cache, storePathHash) =>
					this.attestations.listKey(cache, storePathHash),
				currentObjects: (cache, objects) =>
					this.attestations.currentListObjects(cache, objects)
			}
		];
	}

	/**
	The maintenance passes an alarm chooses between, in the order they take
	turns.

	Every `workAt` callback reads durable storage or the local SQLite database.
	The selected pass receives the complete subrequest allowance.
	*/
	private maintenancePasses(logger: Logger): readonly MaintenancePass[] {
		return [
			{
				key: 'cache-listing-projection',
				workAt: readyWhen(() =>
					Promise.resolve(this.cacheListingProjection.hasPending())
				),
				run: () => {
					this.cacheListingProjection.advance();
					return Promise.resolve('progressed');
				}
			},
			{
				key: 'reconcile',
				workAt: readyWhen(() => this.reconcileQueue.hasPending()),
				run: () => this.reconcileNegotiatedOnce()
			},
			{
				key: 'teardown',
				workAt: readyWhen(() => this.cacheAdmin.hasPendingTeardown()),
				run: async () => {
					await this.resumeCacheTeardown();

					return 'progressed';
				}
			},
			{
				key: 'managed-retirement',
				workAt: readyWhen(() => this.hasManagedRetirementEntry()),
				run: async () => {
					await this.cacheAdmin.resumeManagedRetirement();
					// Deletes the retirement cursor when no entry is left.
					await this.cacheAdmin.hasPendingManagedRetirement();
					return 'progressed';
				}
			},
			{
				key: 'idle-close',
				workAt: () => Promise.resolve(this.cacheAdmin.idleClose.nextDueAt()),
				run: () =>
					this.afterMutation(undefined, () =>
						this.context.criticalSection((): Promise<MaintenanceProgress> => {
							this.cacheAdmin.closeIdleCaches(new Date());

							return Promise.resolve('progressed');
						})
					)
			},
			{
				key: 'github-webhook-delivery-retention',
				workAt: () => Promise.resolve(this.githubWebhooks.retentionDueAt()),
				run: () => {
					this.githubWebhooks.deleteExpiredDeliveries(new Date());

					return Promise.resolve('progressed');
				}
			},
			{
				key: 'verdict-drain',
				workAt: () => Promise.resolve(this.verification.recordedVerdictDueAt()),
				run: () => this.drainRecordedVerdicts()
			},
			{
				key: 'verify-backstop',
				workAt: readyWhen(() => this.isVerifyBackstopDue()),
				run: async () => {
					await this.resumeVerifyBackstop(logger);

					return 'progressed';
				}
			},
			{
				key: 'signing-key-backfill',
				workAt: (now) => this.signingKeys.backfillWorkAt(now),
				run: () => this.signingKeys.runBackfillOnce()
			},
			{
				key: 'root-release',
				workAt: readyWhen(() =>
					Promise.resolve(this.rootReleases.hasPending())
				),
				run: async () => {
					await this.resumeRootReleases();

					return 'progressed';
				}
			},
			{
				key: 'root-target-count-backfill',
				workAt: readyWhen(() =>
					Promise.resolve(this.rootTargetCountBackfill.hasPending())
				),
				run: () => {
					this.rootTargetCountBackfill.advance();
					return Promise.resolve('progressed');
				}
			},
			{
				key: 'garbage-collection',
				// A deletion deferred for inheritance becomes work again when the
				// pending upload that defers it expires. A replacement cleanup
				// becomes work when it is due.
				workAt: async (now) => {
					if (await this.hasGarbageCollectionContinuation()) {
						return now;
					}
					const times = [
						await this.deletionQueue.deferralWakeAt(),
						this.deletionQueue.replacementCleanupDueAt()
					].filter((time) => time !== undefined);
					return times.length === 0 ? undefined : Math.min(...times);
				},
				run: async () => {
					if (await this.hasGarbageCollectionContinuation()) {
						await this.resumeGarbageCollection();

						return 'progressed';
					}

					await this.deletionQueue.clearDeferralWake();
					await this.collectWithoutScanOnce();

					return 'progressed';
				}
			},
			{
				key: 'read-authority-demotion',
				workAt: readyWhen(() =>
					new PathReadAuthorityService(this.context).hasPending()
				),
				run: () =>
					this.metered('read-authority-demotion', () =>
						this.withMaintenanceEligibility('continuation', () =>
							this.context.criticalSection(() =>
								new PathReadAuthorityService(this.context).drain()
							)
						)
					)
			},
			{
				key: 'attestation-inheritance',
				workAt: () => Promise.resolve(this.attestations.nextInheritanceAt()),
				run: () => this.drainAttestationInheritance()
			},
			{
				key: 'local-step',
				workAt: readyWhen(() => this.localStepRun.isPending()),
				run: () => this.continueLocalStep(logger)
			}
		];
	}

	/**
	Runs the first due pass, starting after the pass in the alarm cursor,
	then arms the alarm for the next pass that will be due.

	Record the turn before running the pass. If the pass throws, the next alarm
	continues with another pass instead of leaving the cursor on the failure.
	Cloudflare retries a failed alarm handler.
	*/
	private async runOneMaintenancePass(logger: Logger): Promise<void> {
		const passes = this.maintenancePasses(logger);
		const previous = await this.ctx.storage.get<string>(
			maintenancePassCursorKey
		);
		const start = maintenancePassStart(passes, previous);
		let earliestKnown: number | undefined;
		const noteKnownDeadline = (deadline: number | undefined): void => {
			if (deadline === undefined) {
				return;
			}
			earliestKnown =
				earliestKnown === undefined
					? deadline
					: Math.min(earliestKnown, deadline);
		};

		for (const pass of [...passes.slice(start), ...passes.slice(0, start)]) {
			const now = Date.now();
			const dueAt = await this.maintenancePassDueAt(pass, now);

			if (dueAt === undefined || dueAt > now) {
				noteKnownDeadline(dueAt);
				continue;
			}

			if (pass.key !== previous) {
				await this.ctx.storage.put(maintenancePassCursorKey, pass.key);
			}

			// Deployed Workers advance `Date.now()` only at I/O, so `durationMs`
			// measures the time across the pass's I/O waits and excludes
			// synchronous execution. A pass without I/O reports 0.
			const startedAt = Date.now();
			const progress = await withSpan(
				'maintenance-pass',
				{ 'cupboard.maintenance.pass': pass.key },
				() =>
					withOperationCost(pass.key, pass.run, (cost) => {
						recordMethodCost(
							rootLogger().with({
								method: pass.key,
								durationMs: Date.now() - startedAt
							}),
							cost
						);
					})
			);
			noteKnownDeadline(
				await this.maintenanceRetry.record(pass.key, progress, Date.now())
			);
			break;
		}

		let nextAt: number | undefined;
		try {
			nextAt = await this.nextMaintenancePassAt(passes);
		} catch (error) {
			await armAlarmForEarliest(this.ctx.storage, [earliestKnown]);
			throw error;
		}

		await armAlarmForEarliest(this.ctx.storage, [earliestKnown, nextAt]);
	}

	// A pass that stalled waits out its retry deadline and arms the alarm for it,
	// so the work it left behind is not stranded. A pass that progressed clears
	// its deadline and is due again at once.
	private async recordMaintenanceProgress(
		key: MaintenancePassKey,
		progress: MaintenanceProgress
	): Promise<void> {
		const retryAt = await this.maintenanceRetry.record(
			key,
			progress,
			Date.now()
		);
		await armAlarmForEarliest(this.ctx.storage, [retryAt]);
	}

	// Returns when a pass with work may run. A pass without a retry deadline may
	// run now, while a stalled pass retains its recorded deadline.
	private async maintenancePassDueAt(
		pass: MaintenancePass,
		now: number
	): Promise<number | undefined> {
		const workAt = await pass.workAt(now);

		if (workAt === undefined) {
			return undefined;
		}

		const notBefore = await this.maintenanceRetry.notBefore(pass.key);
		const dueAt = Math.max(workAt, notBefore ?? workAt);

		return Math.max(dueAt, now);
	}

	/**
	When the earliest maintenance pass that has work is due.

	Durable Object storage holds one alarm. Delivery clears that deadline, so
	a later deadline is not retained when an earlier alarm fires. Recompute the
	next wake from the durable retry records after every handler. A pass that
	is ready now takes precedence over every future deadline.
	*/
	private async nextMaintenancePassAt(
		passes: readonly MaintenancePass[]
	): Promise<number | undefined> {
		const now = Date.now();
		let earliest: number | undefined;

		for (const pass of passes) {
			const dueAt = await this.maintenancePassDueAt(pass, now);

			if (dueAt === undefined) {
				continue;
			}

			earliest = earliest === undefined ? dueAt : Math.min(earliest, dueAt);

			if (earliest === now) {
				break;
			}
		}

		return earliest;
	}

	// The future backstop deadline. A deadline that has passed is work for the
	// `verify-backstop` pass.
	private async nextVerifyBackstopAt(): Promise<number | undefined> {
		const dueAt = await this.ctx.storage.get<number>(verifyBackstopKey);

		return dueAt === undefined || Date.now() >= dueAt ? undefined : dueAt;
	}

	// Runs the work that every alarm does before its maintenance pass, then arms
	// the alarm for the deadlines that no maintenance pass reports as work.
	private async renewOwnedDeadlines(): Promise<void> {
		await this.uploadState.migratePendingNarRefreshMarkers();
		const now = Date.now();
		this.commitCredit.closeExpiredSessions(now);
		this.commitCredit.closeIdleSessions(now, () =>
			this.uploadState.sessionsAwaitingVerdict()
		);
		await this.verification.expirePublications(rootLogger());
		await this.clearClosedSessionReuseGrants();
		const grantCleanupAt = await this.commitReuseGrants.cleanupExpired(now);
		const socketCloseAt = this.nextCommitSocketClose();
		let backstopAt: number | undefined;
		try {
			backstopAt = await this.nextVerifyBackstopAt();
		} catch (error) {
			await armAlarmForEarliest(this.ctx.storage, [
				grantCleanupAt,
				socketCloseAt
			]);
			throw error;
		}

		await armAlarmForEarliest(this.ctx.storage, [
			grantCleanupAt,
			socketCloseAt,
			backstopAt
		]);
	}

	private async isVerifyBackstopDue(): Promise<boolean> {
		const dueAt = await this.ctx.storage.get<number>(verifyBackstopKey);

		return dueAt !== undefined && Date.now() >= dueAt;
	}

	// Every alarm checks every pass for work, so this check must not write.
	// `hasPendingManagedRetirement` deletes the retirement cursor when it finds
	// no entry.
	private async hasManagedRetirementEntry(): Promise<boolean> {
		const entries = await this.ctx.storage.list({
			prefix: managedRetirementEntryPrefix,
			limit: 1
		});

		return entries.size > 0;
	}

	private async hasGarbageCollectionContinuation(): Promise<boolean> {
		return (await this.ctx.storage.get(gcContinuationKey)) !== undefined;
	}

	/**
	Runs the next page of local-step work from the alarm, in the same
	exclusive section as a wake. The pass reports a stall for a page that made
	no progress or failed, so the next page waits for the retry delay. An
	error thrown by the page becomes a failed page and never leaves the pass.
	Once the object has recorded the step or given up, the pass has no work,
	and it reports progress so that it leaves no retry deadline behind, even
	when the attempt cannot be written.
	*/
	private continueLocalStep(logger: Logger): Promise<MaintenanceProgress> {
		return this.runExclusiveMaintenance('local-step', async () => {
			// A wake that finished the work while this pass waited for the section
			// removed the request.
			if (!(await this.localStepRun.isPending())) {
				return 'progressed';
			}

			const now = Date.now();
			let outcome: LocalStepOutcome;

			try {
				outcome = await this.runLocalStepPage(now);
			} catch (error) {
				logger.warn('local step page failed', { error });
				outcome = { kind: 'failed', error: summariseLocalStepError(error) };
			}

			const continuation = await this.localStepRun.settle(outcome, now);
			const progress: MaintenanceProgress =
				continuation === 'stalled' ? 'stalled' : 'progressed';

			try {
				await this.localStepRun.recordAttempt(outcome, now, continuation);
			} catch (error) {
				logger.warn('local step attempt was not recorded', { error });

				return continuation === 'progressed' ? 'stalled' : progress;
			}

			return progress;
		});
	}

	// A page is one bounded interval of the local schema migrations, or one call
	// of `recordLocalStep` once they are complete. The caller holds the
	// `local-step` exclusive section.
	//
	// A wake passes the step that it asks for as `requested`. When the tenant
	// row already records that step, the wake runs no page, stores no request
	// and writes no attempt, so an idle object does not read as working.
	// Otherwise the wake stores the request once the migrations have started:
	// admission refuses a store whose migration journal is empty while any
	// table exists, and the first storage key creates a table.
	private async runLocalStepPage(
		now: number,
		requested?: LocalStep
	): Promise<LocalStepOutcome> {
		const logger = rootLogger().with({ method: 'local-step' });
		const request = async (): Promise<void> => {
			if (requested === undefined) {
				return;
			}

			await this.localStepRun.request(requested);
			// A reset during the page ends the call before it arms the alarm for the
			// next page. Arm the retry now, so the alarm continues the work.
			await armAlarmNoLaterThan(this.ctx.storage, now + noProgressRetryMs);
		};

		try {
			await this.initialise();
		} catch (error) {
			if (error instanceof LocalSchemaMigrationPendingError) {
				await request();

				return {
					kind: 'incomplete',
					projected: 0,
					progressed: error.pending.hasCommitted
				};
			}

			// The reconciliation reports more to do only after it has reconciled a
			// page and saved its cursor.
			if (error instanceof CacheCatalogueMigrationPendingError) {
				await request();

				return { kind: 'incomplete', projected: 0, progressed: true };
			}

			if (error instanceof TenantNotConfiguredError) {
				return { kind: 'unconfigured' };
			}

			throw error;
		}

		try {
			if (requested !== undefined) {
				const recorded = await readRecordedLocalStep(this.context);

				if (recorded !== undefined && recorded >= requested) {
					return { kind: 'recorded', step: recorded, progressed: false };
				}
			}

			await request();
			const wanted = requested ?? (await this.localStepRun.requested());

			return await this.metered('local-step', () =>
				recordLocalStep(
					this.context,
					this.objectFamilies(),
					isoTimestamp(new Date(now)),
					wanted
				)
			);
		} catch (error) {
			logger.warn('local step page failed', { error });

			return { kind: 'failed', error: summariseLocalStepError(error) };
		}
	}

	// A wake runs its page outside the alarm, so it arms the alarm for the page
	// that follows.
	private async scheduleLocalStep(
		continuation: LocalStepContinuation
	): Promise<void> {
		if (continuation === 'stalled') {
			await this.recordMaintenanceProgress('local-step', 'stalled');

			return;
		}

		await this.recordMaintenanceProgress('local-step', 'progressed');

		if (continuation === 'progressed') {
			await this.ctx.storage.setAlarm(Date.now());
		}
	}

	// The alarm continues pending schema migrations before any maintenance pass
	// runs. An interval that committed migration work is progress for a pending
	// wake, so it is written to the tenant row like a page.
	private async recordLocalStepMigration(
		error:
			LocalSchemaMigrationPendingError | CacheCatalogueMigrationPendingError
	): Promise<void> {
		const hasCommitted =
			error instanceof CacheCatalogueMigrationPendingError ||
			error.pending.hasCommitted;

		if (!hasCommitted) {
			return;
		}

		try {
			await this.runExclusiveMaintenance('local-step', async () => {
				if (!(await this.localStepRun.isPending())) {
					return;
				}

				const now = Date.now();
				const outcome: LocalStepOutcome = {
					kind: 'incomplete',
					projected: 0,
					progressed: true
				};

				const continuation = await this.localStepRun.settle(outcome, now);
				await this.localStepRun.recordAttempt(outcome, now, continuation);
			});
		} catch (error_) {
			rootLogger()
				.with({ trigger: 'alarm' })
				.warn('local step migration progress was not recorded', {
					error: error_
				});
		}
	}

	private async fetchInitialised(request: Request): Promise<Response> {
		try {
			await this.initialise();
		} catch (error) {
			if (
				error instanceof CacheCatalogueMigrationPendingError ||
				error instanceof LocalSchemaMigrationPendingError
			) {
				// The request ends here, before the app and its fault middleware run.
				warnOfServerFault(requestLogger(request), error);

				return serverHttpErrorResponse(error);
			}

			throw error;
		}

		const { pathname } = new URL(request.url);

		return withSpan(
			'tenant-request',
			{ 'http.request.method': request.method, 'url.path': pathname },
			// Route handlers receive only bounded storage bindings, so a new handler
			// cannot accidentally bypass the input-gate deadline.
			async () => this.app.fetch(request, this.context.env)
		);
	}

	private async handleCommitSocketMessage(
		socket: WebSocket,
		message: string | ArrayBuffer
	): Promise<void> {
		const attachment = readCommitSessionAttachment(socket);

		if (attachment === undefined) {
			socket.close(1011, 'missing session');
			return;
		}

		if (
			this.commitCredit.closeIfAuthenticationExpired(
				socket,
				attachment,
				Date.now()
			)
		) {
			await this.commitReuseGrants.clear(attachment);
			return;
		}

		if (isSessionClosing(attachment)) {
			// A peer can send a late frame before acknowledging the server's close.
			// Do not run it or grant credit again: this session has already returned
			// its credit and may never produce another close event. Use 1001 so the
			// client can reconnect.
			socket.close(1001, 'commit session closed');
			return;
		}

		const text =
			typeof message === 'string' ? message : new TextDecoder().decode(message);
		if (
			attachment.publication === true &&
			new TextEncoder().encode(text).byteLength > publicationMaxFrameBytes
		) {
			socket.close(1009, 'commit message too large');
			return;
		}
		const parsed = commitSessionRequestSchema.safeParse(safeJsonParse(text));

		if (!parsed.success) {
			// Reply `unsupported` for a well-formed future operation. Malformed JSON
			// or an invalid shape for a known operation closes the socket.
			const unknown = unknownSessionOp(text);

			if (unknown !== undefined) {
				sendCommitSessionFrame(socket, { ev: 'unsupported', op: unknown });
				return;
			}

			socket.close(1002, 'invalid commit request');
			return;
		}

		const request = parsed.data;
		rootLogger().trace('commit message decoded', {
			operation: request.op,
			messageBytes: new TextEncoder().encode(text).byteLength
		});
		try {
			await this.runCommitSocketRequest(socket, attachment, request);
		} finally {
			const refused = refusedUnits();
			if (refused > 0) {
				rootLogger().warn('commit message ran out of subrequests', {
					operation: request.op,
					refusedEntries: refused
				});
			}
		}
	}

	private async runCommitSocketRequest(
		socket: WebSocket,
		attachment: CommitSessionAttachment,
		request: CommitSessionRequest
	): Promise<void> {
		const { cache: cacheScope, sessionId } = attachment;

		if (request.op === 'request-credit') {
			const hasNegotiated = this.commitCredit.declareDemand(
				socket,
				attachment,
				request.entries,
				Date.now()
			);

			if (!hasNegotiated) {
				// This session did not negotiate credit. Reply `unsupported` so the
				// client falls back to the fixed window used by legacy sessions.
				sendCommitSessionFrame(socket, {
					ev: 'unsupported',
					op: request.op
				});
			}

			return;
		}

		if (
			request.op === 'publish-batch' ||
			request.op === 'subscribe-publication'
		) {
			await this.runPublicationMessage(socket, attachment, request);
			return;
		}

		const cache = this.context.cacheRepository.resolve(cacheScope);
		if (
			cache === undefined &&
			(request.op === 'commit' || request.op === 'commit-batch')
		) {
			await this.refuseCommitsWithoutCache(
				socket,
				attachment,
				request,
				new CacheNotFoundError(cacheScope)
			);
			return;
		}
		if (
			cache === undefined &&
			(request.op === 'subscribe' || request.op === 'subscribe-identity') &&
			hasAcceptedCacheRemovedVerdict(socket) &&
			this.context.cacheRepository.lastDeleted(cacheScope) !== undefined
		) {
			const uploadIds =
				request.op === 'subscribe'
					? request.uploadIds
					: request.entries.map((entry) => entry.uploadId);
			for (const uploadId of uploadIds) {
				sendCommitSessionFrame(socket, cacheRemovedVerdictFrame(uploadId));
			}
			return;
		}
		if (cache === undefined) {
			throw new CacheNotFoundError(cacheScope);
		}
		const decision = await this.chargeCommitMessage(
			socket,
			attachment,
			commitEntryCount(request)
		);

		if (decision === undefined) {
			return;
		}

		// Release an accounted entry after its processing and result-send attempt
		// finish. The `finally` also returns credit when sending the frame fails.
		const isAccounted = decision === 'accounted';

		if (request.op === 'commit') {
			// Apply the same tenant-wide semaphore to individual commit messages and
			// batch entries so neither form can bypass the concurrency limit.
			const logger = rootLogger().with({ sessionId, cache, op: request.op });
			await this.commitEntrySemaphore.acquire();

			try {
				let authority: ReuseAuthority;
				try {
					authority = await this.sessionReuseAuthority(cache, attachment);
				} catch (error) {
					const unavailable = new CommitSessionGrantsUnavailableError(error);
					logger.error('commit session grants could not be read', {
						uploadId: request.uploadId,
						error
					});
					sendCommitSessionFrame(socket, {
						ev: 'error',
						uploadId: request.uploadId,
						status: unavailable.status,
						message: unavailable.message,
						...refusalRetryAfter(socket, unavailable)
					});
					return;
				}
				await this.runSessionCommit({
					logger,
					socket,
					cache,
					sessionId,
					uploadId: request.uploadId,
					authority
				});
			} finally {
				this.commitEntrySemaphore.release();

				if (isAccounted) {
					this.commitCredit.release(sessionId, Date.now());
				}
			}

			return;
		}

		if (request.op === 'commit-batch') {
			// Each entry reports its own result, so one failure does not stop its
			// batch peers. Bounded concurrency also prevents one materialisation wait
			// from blocking the rest of the batch.
			const logger = rootLogger().with({ sessionId, cache, op: request.op });

			// Prefetch D1 facts once for the batch. They remain advisory; the charge
			// batch decides status and quota. On failure, each entry reads fresh facts.
			const narHashes = request.commits.map((entry) => entry.narHash);
			let batchPrefetched: Map<string, PrefetchedCommitFacts> | undefined;
			let batchAccount: TenantAccount | undefined;

			try {
				const [prefetched, account] = await Promise.all([
					this.commitPipeline.prefetchCommitFacts(narHashes),
					this.commitPipeline.readTenantAccount()
				]);
				batchPrefetched = prefetched;
				batchAccount = account;
			} catch {
				// Each entry falls back to fresh reads.
			}

			// `mapWithConcurrency` may leave later entries unstarted after a rejection.
			// Return their reserved credit here; entries that ran return their own.
			let released = 0;
			const answered = new Set<UploadId>();

			try {
				let authority: ReuseAuthority;
				try {
					authority = await this.sessionReuseAuthority(cache, attachment);
				} catch (error) {
					throw new CommitSessionGrantsUnavailableError(error);
				}
				await mapWithConcurrency(
					request.commits,
					maxOutgoingConnections,
					async (entry) => {
						await this.commitEntrySemaphore.acquire();

						try {
							if (hasRefusedSubrequests()) {
								answerExhaustedEntry(socket, entry.uploadId);
								answered.add(entry.uploadId);
								return;
							}
							await this.runSessionCommit({
								logger,
								socket,
								cache,
								sessionId,
								uploadId: entry.uploadId,
								authority,
								identity: {
									storePathHash: entry.storePathHash,
									narHash: entry.narHash,
									retention: entry.retention
								},
								advisory: {
									prefetched: batchPrefetched?.get(entry.narHash)
										?.materialisation,
									account: batchAccount,
									reuseReferences: batchPrefetched?.get(entry.narHash)
										?.reuseReferences
								},
								...(entry.blob !== undefined && { blob: entry.blob })
							});
							answered.add(entry.uploadId);
						} finally {
							this.commitEntrySemaphore.release();

							if (isAccounted) {
								released += 1;
								this.commitCredit.release(sessionId, Date.now());
							}
						}
					}
				);
			} catch (error) {
				// An escaped entry failure can prevent later entries from starting.
				// Answer every entry without a frame and keep the internal exception in
				// server logs. A refusal that the server models keeps its status and
				// retry delay. The server cannot tell whether a retry would clear any
				// other error, so it answers 500, which the client does not retry.
				logger.error(
					'commit batch stopped after an error escaped per-entry handling',
					{ error }
				);
				const known = serverRefusal(logger, error);

				for (const entry of request.commits) {
					if (answered.has(entry.uploadId)) {
						continue;
					}

					sendCommitSessionFrame(
						socket,
						known === undefined
							? {
									ev: 'error',
									uploadId: entry.uploadId,
									status: StatusCodes.INTERNAL_SERVER_ERROR,
									message: 'internal error'
								}
							: {
									ev: 'error',
									uploadId: entry.uploadId,
									status: known.status,
									message: known.message,
									...refusalRetryAfter(socket, known)
								}
					);
				}
			} finally {
				const abandoned = request.commits.length - released;

				if (isAccounted && abandoned > 0) {
					this.commitCredit.release(sessionId, Date.now(), abandoned);
				}
			}

			return;
		}

		if (request.op === 'renew-uploads') {
			const renewal = await this.uploads.renewUploads(
				cache,
				request.pushId,
				request.uploadIds,
				new Date()
			);

			sendCommitSessionFrame(socket, { ev: 'renewed', ...renewal });
			return;
		}

		if (request.op === 'subscribe-identity') {
			await this.replaySubscribeIdentity(
				socket,
				cache,
				sessionId,
				request.entries
			);
			return;
		}

		await this.replaySubscribe(socket, cache, sessionId, request.uploadIds);
	}

	private async closeCommitSocket(socket: WebSocket): Promise<void> {
		const attachment = readCommitSessionAttachment(socket);
		reclaimCommitCredit(this.commitCredit, socket);
		socket.close();

		if (attachment !== undefined) {
			await this.commitReuseGrants.clear(attachment);
		}
	}

	private async failCommitSocket(socket: WebSocket): Promise<void> {
		const attachment = readCommitSessionAttachment(socket);
		reclaimCommitCredit(this.commitCredit, socket);
		socket.close(1011, 'socket error');

		if (attachment !== undefined) {
			await this.commitReuseGrants.clear(attachment);
		}
	}

	async fetch(request: Request): Promise<Response> {
		return withInternalRequest(request, () => this.fetchInitialised(request));
	}

	// Cron invokes these Durable Object RPC methods directly. The `/gc` and
	// `/verify` routes run the same passes for manual use. RPC passes cover every
	// cache and leave stale edge-cache entries to expire under the narinfo TTL and
	// orphan-blob grace window.
	async runGarbageCollection(): Promise<void> {
		await this.initialise();
		await this.runCoalescedCronMaintenance('gc', () =>
			this.collectGarbageOnce('fresh')
		);
	}

	/**
	One alarm drives every bounded background task.

	Close commit sessions first so their credit is returned, then arm owned
	deadlines and run queued cache purges. These operations use local or
	durable storage.

	Maintenance passes issue D1 and R2 calls under one Free-plan subrequest
	slice. The alarm runs one pass and arms another alarm for whichever pass
	is due next.
	*/
	override async alarm(): Promise<void> {
		try {
			await this.initialise();
		} catch (error) {
			if (
				!(error instanceof LocalSchemaMigrationPendingError) &&
				!(error instanceof CacheCatalogueMigrationPendingError)
			) {
				throw error;
			}

			await this.recordLocalStepMigration(error);
			return;
		}
		const logger = rootLogger().with({ trigger: 'alarm' });

		// Delivery cleared the stored deadline. Arm the owned deadlines before the
		// purge and the pass call other services, so that they stay stored if
		// every retry of this handler fails during those calls.
		await this.renewOwnedDeadlines();
		await new CachePurgeQueueService(
			this.context,
			this.cachePurgeRetry
		).runOnce();
		await this.runOneMaintenancePass(logger);
	}

	async runCacheTeardown(
		cache: CacheScope,
		origin: RequestOrigin
	): Promise<void> {
		await this.initialise();
		const resolved = this.context.cacheRepository.require(cache);
		await this.metered('cache-teardown', () =>
			this.withMaintenanceEligibility('fresh', () =>
				this.cacheAdmin.tearDownCache(resolved, origin)
			)
		);
	}

	// Drain one cache teardown marker per bounded pass. Rearm the alarm while any
	// marker remains so queued teardowns release the input gate between chunks.
	async resumeCacheTeardown(limit?: number): Promise<void> {
		const claimed = await this.cacheAdmin.claimTeardown();

		if (claimed === undefined) {
			return;
		}

		// This label must equal the key of the maintenance pass. The work then
		// joins the cost scope of the pass and is reported on the pass's span.
		await this.metered('teardown', () =>
			this.withMaintenanceEligibility('continuation', () =>
				this.cacheAdmin.resumeTeardownPass(claimed.cache, claimed.origin, limit)
			)
		);

		if (await this.cacheAdmin.hasPendingTeardown()) {
			await armAlarmNoLaterThan(this.ctx.storage, Date.now());
		}
	}

	/**
	Drains the target rows of released root incarnations until none is left
	or the invocation's row budget is spent. A collection scan also drains
	the releases of the cache that it scans, but a release changes no
	collection input, so no scan would start for it.
	*/
	async resumeRootReleases(): Promise<void> {
		await this.metered('root-release', () =>
			this.withMaintenanceEligibility('continuation', () =>
				this.context.criticalSection(() =>
					Promise.resolve(this.rootReleases.drain())
				)
			)
		);
	}

	// One cron invocation settles pending rows and scans a page of committed
	// narinfos under the same subrequest allowance. The claim and scan cursors preserve
	// unfinished work for the next cron run.
	async runVerification(): Promise<void> {
		await this.initialise();
		await this.runCoalescedCronMaintenance('verify', async () => {
			// This pass will claim the pending rows, so re-arm the prompt-verify
			// single-flight guard: a deferral after this point asks for its own pass.
			this.commitPipeline.onVerificationPassStarted();
			await this.metered('verification', (logger) =>
				this.withMaintenanceEligibility('fresh', async () => {
					const retryClock = new RetryClockService(this.context);
					if (retryClock.isBlocked()) {
						await retryClock.read();
					}
					await this.verification.expirePublications(logger);
					await this.verification.processPendingWithoutDecode(
						logger,
						verificationBatchSize
					);

					if (this.verification.hasPendingUploads()) {
						await this.commitPipeline.requestVerification(
							logger,
							this.context.requireTenant()
						);
					}
					await this.verification.verifyBatch(
						logger,
						undefined,
						verificationBatchSize
					);
				})
			);
		});
	}

	// Keep CPU-bound NAR decoding in the queue consumer, off the Durable Object
	// thread. This RPC returns a bounded snapshot. The consumer promotes staging
	// objects and reports verdicts, leaving only state transitions to the single
	// writer. A truncated result tells the consumer that more rows remain.
	async claimVerificationBatch(
		limit: number,
		maxNarBytes: number,
		budgetMs?: number
	): Promise<PendingVerificationBatch> {
		if (budgetMs !== undefined) {
			const result = await this.claimVerificationBatchWithinBudget(
				limit,
				maxNarBytes,
				budgetMs
			);

			if (result.kind === 'timed-out') {
				throw new SubrequestTimeoutError('verification.claim');
			}

			return result.batch;
		}

		const parsedLimit = verificationClaimBoundSchema.parse(limit);
		const parsedMaxNarBytes = verificationByteBoundSchema.parse(maxNarBytes);

		return this.claimVerificationBatchOperation(parsedLimit, parsedMaxNarBytes);
	}

	/**
	Claims a verification batch within the supplied consumer budget.
	*/
	async claimVerificationBatchWithinBudget(
		limit: number,
		maxNarBytes: number,
		budgetMs: number
	): Promise<VerificationClaimRpcResult> {
		const parsedLimit = verificationClaimBoundSchema.parse(limit);
		const parsedMaxNarBytes = verificationByteBoundSchema.parse(maxNarBytes);
		const parsedBudget = verificationBudgetSchema.parse(budgetMs);
		let claimed: PendingVerificationBatch | undefined;

		try {
			const batch = await withDeadlineBudget(
				Math.max(0, parsedBudget - verificationRpcControlMarginMs),
				() =>
					this.claimVerificationBatchOperation(
						parsedLimit,
						parsedMaxNarBytes,
						(batch) => {
							claimed = batch;
						}
					),
				{ subrequest: 'verification.claim' }
			);

			return { kind: 'claimed', batch };
		} catch (error) {
			if (!(knownServerError(error) instanceof SubrequestTimeoutError)) {
				throw error;
			}

			if (claimed !== undefined) {
				this.verification.releaseClaimLeases(
					claimed.owner,
					claimed.claims.map((claim) => claim.uploadId)
				);
			}

			return { kind: 'timed-out' };
		}
	}

	// A legacy consumer cannot send a claim owner. This compatibility method
	// schedules a current pass and returns an empty claim set.
	async claimPendingVerifications(
		limit: number
	): Promise<PendingVerification[]> {
		verificationClaimBoundSchema.parse(limit);
		await this.requestVerificationPass();

		return [];
	}

	async renewVerificationClaims(
		owner: string,
		uploadIds: readonly UploadId[]
	): Promise<boolean> {
		if (uploadIds.length > maxVerificationRpcRows) {
			throw new RangeError(
				`A verification renewal may contain at most ${String(maxVerificationRpcRows)} upload IDs.`
			);
		}

		await this.initialise();
		return this.verification.renewClaimLeases(owner, uploadIds);
	}

	/**
	Releases the claims on uploads whose verdicts a queue consumer could not
	record, so the next pass can claim them without waiting for their leases
	to expire. See {@link VerificationService.releaseUnrecordedClaimLeases}.
	*/
	async releaseVerificationClaims(
		owner: string,
		uploadIds: readonly UploadId[]
	): Promise<void> {
		if (uploadIds.length > maxVerificationRpcRows) {
			throw new RangeError(
				`A verification release may contain at most ${String(maxVerificationRpcRows)} upload IDs.`
			);
		}

		await this.initialise();
		this.verification.releaseUnrecordedClaimLeases(owner, uploadIds);
	}

	/**
	Checks the token and cache grant before the Worker reads shared hints.
	*/
	async authoriseNegotiateHints(
		authorization: string,
		cache: CacheScope
	): Promise<boolean> {
		await this.initialise();
		const request = new Request('https://cupboard.invalid/uploads', {
			headers: { authorization }
		});

		try {
			const principal = await this.authenticator.resolve(rootLogger(), request);

			await authoriseRequest(
				principal,
				tenantContract.uploads.negotiate.inDefaultCache['~orpc'].meta,
				{},
				{
					pathCache: { scope: cache, isAbsent: false },
					publicGrants: (resource) => this.publicGrants(resource)
				}
			);

			return true;
		} catch {
			return false;
		}
	}

	/**
	Verifies an access token for the Worker's read routes and returns its
	claims, or undefined when the token is not valid. The Worker authorises
	the read with them.
	*/
	async verifyAccessToken(
		token: string
	): Promise<AccessTokenClaims | undefined> {
		await this.initialise();

		try {
			const { subject, grants, expiresAt } =
				await this.authKeys.authenticateToken(token);

			return { subject, grants, expiresAt };
		} catch (error) {
			if (error instanceof InvalidAccessTokenError) {
				return undefined;
			}

			throw error;
		}
	}

	/**
	Verifies an access key for the Worker's read routes and returns what the
	Worker needs to decide reads with it, or undefined when the key is not
	valid. The Worker caches the result.
	*/
	async verifyAccessKey(
		secret: string
	): Promise<ReadableAccessKey | undefined> {
		await this.initialise();

		try {
			const key = await this.authenticator.verifyKey(rootLogger(), secret);

			return {
				secretHash: await sha256Hex(secret),
				grants: key.grants,
				...(key.expiresAt !== undefined && {
					expiresAtMs: key.expiresAt.getTime()
				})
			};
		} catch (error) {
			if (error instanceof InvalidAccessTokenError) {
				return undefined;
			}

			throw error;
		}
	}

	// Only RPC callers can stage negotiate hints. The Worker puts the returned
	// single-use token on the forwarded request. During deploy skew, invalid hint
	// data is rejected and the Worker forwards the request without hints.
	async stageNegotiateHints(
		hints: NegotiateHints
	): Promise<NegotiateHintsToken> {
		await this.initialise();

		return this.context.negotiateHints.stage(
			negotiateHintsSchema.parse(hints),
			Date.now()
		);
	}

	// Queue continuations and new commit deferrals share one single-flight request,
	// so a row is claimed only once per pass.
	async requestVerificationPass(): Promise<void> {
		await this.initialise();
		const logger = rootLogger().with({ rpc: 'request-verification-pass' });
		await this.commitPipeline.requestVerification(
			logger,
			this.context.requireTenant()
		);
	}

	// Return the number of results that changed a row. The queue consumer requests
	// another pass only when at least one result was applied.
	async recordVerifications(
		ownerOrResults: string | readonly VerificationResult[],
		results?: readonly VerificationResult[],
		budgetMs?: number
	): Promise<number> {
		if (typeof ownerOrResults !== 'string') {
			this.validateVerificationResults(ownerOrResults);
			await this.requestVerificationPass();

			return 0;
		}

		if (results === undefined) {
			throw new TypeError('Verification results are required.');
		}

		if (budgetMs !== undefined) {
			const result = await this.recordVerificationsWithinBudget(
				ownerOrResults,
				results,
				budgetMs
			);

			if (result.kind === 'timed-out') {
				throw new SubrequestTimeoutError('verification.record');
			}

			return result.applied;
		}

		this.validateVerificationResults(results);
		await this.initialise();

		return this.recordVerificationsOperation(ownerOrResults, results);
	}

	/**
	Records verification results within the supplied consumer budget.
	*/
	async recordVerificationsWithinBudget(
		owner: string,
		results: readonly VerificationResult[],
		budgetMs: number
	): Promise<VerificationRecordRpcResult> {
		this.validateVerificationResults(results);
		const parsedBudget = verificationBudgetSchema.parse(budgetMs);

		try {
			const applied = await withDeadlineBudget(
				Math.max(0, parsedBudget - verificationRpcControlMarginMs),
				async () => {
					await this.initialise();

					return this.recordVerificationsOperation(owner, results);
				},
				{ subrequest: 'verification.record' }
			);

			return { kind: 'recorded', applied };
		} catch (error) {
			if (knownServerError(error) instanceof SubrequestTimeoutError) {
				return {
					kind: 'timed-out',
					unheld: this.verification.unheldClaims(
						owner,
						results.map((result) => result.uploadId)
					)
				};
			}

			throw error;
		}
	}

	/**
	Reserves the canonical object incarnation that the queue consumer writes
	while it verifies a declared upload. See
	{@link VerificationService.reserveCanonicalWrite}.
	*/
	async reserveCanonicalWrite(
		owner: string,
		uploadId: UploadId
	): Promise<CanonicalWriteReservation> {
		const parsedUploadId = uploadIdSchema.parse(uploadId);
		await this.initialise();

		return this.metered('reserve-canonical-write', () =>
			this.verification.reserveCanonicalWrite(owner, parsedUploadId)
		);
	}

	async recordVerification(
		_uploadId: UploadId,
		_verification: NarVerification
	): Promise<void> {
		await this.requestVerificationPass();
	}

	async recordMissingObject(_uploadId: UploadId): Promise<void> {
		await this.requestVerificationPass();
	}

	/**
	Starts this object's local-step work towards `required` and runs its
	first page. Applies any pending migrations first. This is the only path
	that starts the work; serving traffic does not. The whole call runs in
	the `local-step` exclusive section, so it cannot interleave with a page
	that the alarm runs or with another wake. When the tenant row already
	records `required`, the call reports `recorded` without running a page.

	While pages make progress, the `local-step` maintenance pass runs the
	next page on the alarm at once. After a page without progress it retries
	after the maintenance retry delay, and it stops once no page has made
	progress for `localStepStallWindowMs` or once the object has recorded
	`required`. A failed page, a page without progress and a page that
	records a step each write an attempt to the tenant row; the write of a
	page that made progress can be skipped by the progress-write throttle.

	Reports `unconfigured` when the control plane has not configured this
	object, which then has no tenant row to update, `incomplete` when the
	page left work to do, and `failed` with a summary of the error when the
	page threw. The call rejects when initialisation throws anything other
	than a pending migration or an unconfigured tenant, and when the attempt
	cannot be written.
	*/
	async reportLocalStep(required: LocalStep): Promise<LocalStepOutcome> {
		return this.runExclusiveMaintenance('local-step', async () => {
			const now = Date.now();
			const outcome = await this.runLocalStepPage(now, required);
			const continuation = await this.localStepRun.settle(outcome, now);

			await this.scheduleLocalStep(continuation);
			await this.localStepRun.recordAttempt(outcome, now, continuation);

			return outcome;
		});
	}

	async runAuthKeyRetirement(): Promise<void> {
		await this.initialise();
		await this.metered('auth-key-retirement', () =>
			this.withMaintenanceEligibility('fresh', () =>
				this.authKeys.retireScheduledAuthKeys()
			)
		);
	}

	// Route demotions through the tenant's single writer. A target can be
	// dematerialised only while its live row still references the missing object;
	// checking both facts makes reaper retries safe.
	async demoteNarInfoObjects(
		demotions: readonly NarInfoDemotion[]
	): Promise<void> {
		await this.initialise();

		await this.metered('demote-narinfo-objects', async () => {
			for (const { narHash, targets } of demotions) {
				for (const target of targets) {
					await this.narInfoObjects.demoteUnbacked(
						this.context.cacheRepository.require(target.cache),
						target.storePathHash,
						narHash
					);
				}
			}
		});
	}

	/**
	Processes one verified GitHub webhook delivery from the maintenance
	queue. `attempts` counts this attempt, so a failure on the queue's last
	attempt is recorded in the delivery log before it is rethrown.
	*/
	async processGithubWebhookDelivery(
		message: GithubWebhookMessage,
		attempts: number
	): Promise<GithubWebhookDeliveryResult> {
		await this.initialise();

		return this.metered('github-webhook-delivery', () =>
			this.afterMutation(
				undefined,
				() => this.githubWebhooks.process(rootLogger(), message, attempts),
				() => true
			)
		);
	}

	async enqueueNarInfoReconciliation(
		narHash: NixSha256HashString,
		after?: { readonly cacheId: CacheId; readonly storePathHash: StorePathHash }
	): Promise<
		| { readonly cacheId: CacheId; readonly storePathHash: StorePathHash }
		| undefined
	> {
		await this.initialise();

		return this.metered('enqueue-narinfo-reconciliation', async () => {
			const afterCursor =
				after === undefined
					? undefined
					: sql`(${schema.narInfos.cacheId}, ${schema.narInfos.storePathHash}) > (${after.cacheId}, ${after.storePathHash})`;
			const page = this.context.db
				.select({
					cacheId: schema.narInfos.cacheId,
					storePathHash: schema.narInfos.storePathHash
				})
				.from(schema.narInfos)
				.where(and(eq(schema.narInfos.narHash, narHash), afterCursor))
				.orderBy(
					asc(schema.narInfos.cacheId),
					asc(schema.narInfos.storePathHash)
				)
				.limit(101)
				.all();
			const targets = page.slice(0, 100);

			await this.reconcileQueue.enqueue(undefined, targets);

			return page.length > 100 ? targets.at(-1) : undefined;
		});
	}

	async measureAttestationBundle(
		stagingKey: R2ObjectKey
	): Promise<MeasuredAttestationBundle> {
		await this.initialise();
		return this.attestationCas.measureStagedBundle(stagingKey);
	}

	async promoteAttestationBundle(
		stagingKey: R2ObjectKey,
		bundle: MeasuredAttestationBundle
	): Promise<number> {
		await this.initialise();
		return this.attestationCas.promoteMeasuredBundle(stagingKey, bundle);
	}

	async reserveAttestationReference(
		reference: AttestationReference,
		size: number,
		incarnation: number
	): Promise<AttestationReferenceOutcome> {
		await this.initialise();
		return this.attestationCas.reserveReferenceAndCharge(
			reference,
			size,
			incarnation
		);
	}

	async removeAttestationReference(
		reference: AttestationReference
	): Promise<void> {
		await this.initialise();
		await this.attestationCas.removeCapturedReference(reference);
	}

	async demoteAttestationReferences(
		demotions: readonly CasReferenceDemotion[]
	): Promise<void> {
		await this.initialise();
		await this.metered('demote-attestation-references', async () => {
			for (const { digest, fenceIncarnation } of demotions) {
				await this.attestations.removeReferencesForDigest(
					digest,
					fenceIncarnation
				);
			}
		});
	}

	// Set the warm-instance fence before the drain starts so an in-flight commit
	// cannot restore a narinfo object behind the drain.
	async beginOffboard(): Promise<void> {
		await this.initialise();
		this.offboarding.begin();
	}

	// Drain only the reference and ownership rows assigned to this tenant writer.
	// The Worker repeats bounded passes; the global reaper collects shared blobs.
	async runOffboard(limit: number): Promise<{ drained: boolean }> {
		await this.initialise();

		return this.metered('offboard', () =>
			this.context.criticalSection(() => this.offboarding.drain(limit))
		);
	}

	// Call only after the tenant's external references have drained. This removes
	// all tenant-local data and returns the Durable Object to its unconfigured state.
	purgeStorage(): Promise<void> {
		return this.ctx.blockConcurrencyWhile(async () => {
			await this.ctx.storage.deleteAll();
			this.migrationPromise = undefined;
			this.authKeys.resetAuthKeyCache();
			this.signingKeys.resetKeyCaches();
		});
	}

	// Derive a temporary upload credential from the stored R2 credentials and
	// probe R2 with it. This verifies the credential form used by uploads without
	// exposing the stored credentials or accessing tenant state.
	async checkR2(): Promise<R2CredentialCheck> {
		let response: Response;

		try {
			response = await this.context
				.r2Presigner()
				.probeTemporaryCredential(new Date());
		} catch (error) {
			if (error instanceof R2PresignConfigurationMissingError) {
				return { result: 'unconfigured' };
			}

			throw error;
		}

		// A 2xx response, 403, or 404 proves that R2 accepted the derived
		// credential far enough to evaluate the probe. Other statuses reject it;
		// 400 is R2's `InvalidArgument` response for an invalid credential.
		if (
			response.ok ||
			response.status === forbiddenStatus ||
			response.status === notFoundStatus
		) {
			return { result: 'ok' };
		}

		return { result: 'rejected', status: response.status };
	}

	// Ignore a stale or replayed configuration version. The synchronous SQLite
	// read and write cannot interleave. An accepted identity revokes sessions for
	// the previous owner and reseeds the owner rule.
	async configure(identity: TenantIdentity): Promise<void> {
		await this.initialise(identity.tenant);

		await this.metered('configure', async () => {
			this.context.db.transaction((transaction) => {
				if (!this.tenantIdentity.configure(identity, transaction)) {
					return;
				}

				this.oidcTrust.seedOwnerRule(transaction);
			});

			await this.reconcileMaintenanceEligibility();
		});
	}

	async migrateCacheCatalogue(tenant: TenantId): Promise<void> {
		await this.initialise(tenant);
	}

	// The socket attachment preserves cache and session identity across
	// hibernation. Keepalive pings use the automatic response and never wake the
	// Durable Object.
	async webSocketMessage(
		socket: WebSocket,
		message: string | ArrayBuffer
	): Promise<void> {
		return withCommitSocketEvent(socket, 'message', () =>
			this.handleCommitSocketMessage(socket, message)
		);
	}

	// Return the session's remaining credit when the peer closes the socket.
	async webSocketClose(
		socket: WebSocket,
		code?: number,
		_reason?: string,
		wasClean?: boolean
	): Promise<void> {
		try {
			await withCommitSocketEvent(socket, 'close', async () => {
				annotateActiveSpan({
					'cupboard.socket.close_code': code,
					'cupboard.socket.was_clean': wasClean
				});
				await this.closeCommitSocket(socket);
			});
		} finally {
			this.afterCommitSocketClose?.();
		}
	}

	async webSocketError(socket: WebSocket, error?: unknown): Promise<void> {
		return withCommitSocketEvent(socket, 'error', async () => {
			rootLogger().debug('commit socket failed', { error });
			await this.failCommitSocket(socket);
		});
	}
}

function withCommitSocketEvent(
	socket: WebSocket,
	event: string,
	run: () => Promise<void>
): Promise<void> {
	const attachment = readCommitSessionAttachment(socket);
	const fields = attachment?.correlation ?? {};

	return withContext({ ...fields, sessionId: attachment?.sessionId }, () =>
		withSpan(
			`commit.socket.${event}`,
			{
				'cupboard.request_id': fields.requestId,
				'cloudflare.ray_id': fields.cfRay,
				'cupboard.session_id': attachment?.sessionId,
				'cupboard.upstream.trace_id': fields.clientTraceId,
				'cupboard.upstream.span_id': fields.clientSpanId,
				'cupboard.upstream.untrusted':
					fields.clientTraceId !== undefined || undefined
			},
			async (span) => {
				const started = performance.now();

				if (event === 'error') {
					span.setAttribute('error.type', 'Error');
					span.setStatus({ code: SpanStatusCode.ERROR });
				}

				try {
					await run();
				} catch (error) {
					// `withSpan` records the error on the span.
					rootLogger().error('commit socket event failed', { event, error });
					throw error;
				} finally {
					rootLogger().trace('commit socket event completed', {
						event,
						elapsedMs: performance.now() - started
					});
				}
			}
		)
	);
}

function reclaimCommitCredit(
	credit: CommitCreditService,
	socket: WebSocket
): void {
	const attachment = readCommitSessionAttachment(socket);

	if (attachment === undefined) {
		return;
	}

	credit.closeSession(attachment.sessionId, Date.now());
}

// A replay reads the state again when it changes during the replay's awaits.
// Each read after the first follows a change, such as the expiry that the
// replay runs itself.
const maxPublicationReplayReads = 3;

// The most times that admission runs for one entry when another operation
// keeps changing the entry's path.
const maxPublicationAdmissions = 3;

interface PublicationReplayState {
	readonly operation?: typeof schema.publicationOperations.$inferSelect;
	readonly pending?: typeof schema.pendingUploads.$inferSelect;
	readonly cache?: { readonly id: CacheId; readonly generation: number };
	readonly narInfo?: {
		readonly generation: number;
		readonly narHash: NixSha256HashString;
	};
	readonly isPastDeadline: boolean;
}

type ServedPath =
	| { readonly kind: 'served'; readonly frame: CommitSessionFrameInput }
	| { readonly kind: 'replaced' }
	| { readonly kind: 'missing' }
	| { readonly kind: 'changed' };

interface PublicationCommand {
	readonly socket: WebSocket;
	readonly attachment: CommitSessionAttachment;
	readonly pushId: PushId;
	readonly entry: PublicationEntry;
	readonly grants: AccessClaims['grants'];
}

interface PublicationReplay extends PublicationCommand {
	readonly operationKind: 'publish' | 'subscribe';
}

interface SessionCommit {
	readonly logger: Logger;
	readonly socket: WebSocket;
	readonly cache: ResolvedCache;
	readonly sessionId: SessionId;
	readonly uploadId: UploadId;
	readonly authority: ReuseAuthority;
	readonly identity?: Pick<
		CommitBatchEntry,
		'storePathHash' | 'narHash' | 'retention'
	>;
	readonly advisory?: {
		readonly prefetched?: PrefetchedMaterialisationFacts;
		readonly account?: TenantAccount;
		readonly reuseReferences?: readonly ReusableReference[];
	};
	readonly blob?: CommitBlobDeclaration;
	// For a publication entry: answers the entry from the operation's state when
	// the commit finds that the operation has changed.
	readonly answerFromState?: () => Promise<void>;
	// For a publication entry: answers the entry when the message's slice
	// refuses a call of the commit.
	readonly refuseExhausted?: () => void;
}

// For a pruned record, `frame` is the `settled` frame for a path served with the
// entry's NAR. For a completed operation, it is the `settled` frame or the
// `absent` verdict.
type PublicationReplayFacts =
	| { readonly kind: 'none' }
	| { readonly kind: 'changed' }
	| {
			readonly kind: 'pruned';
			readonly isIssued: boolean;
			readonly isCurrentGeneration: boolean;
			readonly frame?: CommitSessionFrameInput;
	  }
	| { readonly kind: 'served'; readonly frame?: CommitSessionFrameInput };

function replayStateKey(state: PublicationReplayState): string {
	const { operation, pending } = state;
	return JSON.stringify({
		operation:
			operation === undefined
				? undefined
				: {
						state: operation.state,
						resultJson: operation.resultJson,
						blobJson: operation.blobJson,
						canonicalJson: operation.canonicalJson,
						cacheId: operation.cacheId,
						recoveryDeadline: operation.recoveryDeadline
					},
		pending:
			pending === undefined
				? undefined
				: { verdict: pending.verdict, cacheId: pending.cacheId },
		cache: state.cache,
		narInfo: state.narInfo,
		isPastDeadline: state.isPastDeadline
	});
}

function isExpiredPushId(pushId: PushId): boolean {
	const expiry = pushIdExpiresAtSeconds(pushId);
	return expiry !== undefined && Date.now() >= expiry * 1000;
}

// A client without `publication-refusal-reasons` fails its session on
// `resend`, so the server admits that client's subscription entry itself.
function needsWork(answer: {
	readonly attachment: CommitSessionAttachment;
	readonly operationKind: 'publish' | 'subscribe';
}): 'admit' {
	if (
		answer.operationKind === 'subscribe' &&
		answer.attachment.publicationRefusalReasons === true
	) {
		throw new PublicationResendRequiredError();
	}
	return 'admit';
}

function requirePublicationScope(
	grants: AccessClaims['grants'],
	scope: CacheScope,
	entry: PublicationEntry
): void {
	if (
		!isCoveredByToken(grants, 'upload:commit', { cache: scope }) ||
		!isCoveredByToken(grants, 'upload:negotiate', { cache: scope }) ||
		(entry.attachRoot !== undefined &&
			!isCoveredByToken(grants, 'root:attach', {
				cache: scope,
				root: entry.attachRoot.name
			}))
	) {
		throw new InsufficientScopeError();
	}
}

type PublicationRefusalReason = Extract<
	CommitSessionFrameInput,
	{ ev: 'publication-refused' }
>['reason'];

// Clients without `publication-refusal-reasons` parse only the six reasons that
// the first releases with `publication-v1` know.
function releasedRefusalReason(
	reason: PublicationRefusalReason
): PublicationRefusalReason {
	switch (reason) {
		case 'resend': {
			return 'temporary-failure';
		}
		case 'declaration-changed':
		case 'parameters-changed': {
			return 'invalid-publication';
		}
		default: {
			return reason;
		}
	}
}

function refusePublication(
	socket: WebSocket,
	attachment: CommitSessionAttachment,
	entry: Pick<PublicationEntry, 'operationId' | 'metadata'>,
	operation: 'publish' | 'subscribe',
	failure: unknown
): void {
	const uploadId = entry.operationId;
	const error = isSubrequestSliceRefusal(failure)
		? new CommitEntrySubrequestsExhaustedError()
		: (serverRefusal(
				rootLogger().with({ operationId: uploadId, operation }),
				failure
			) ?? failure);
	if (error instanceof CommitEntrySubrequestsExhaustedError) {
		recordRefusedUnit();
	}
	const isKnown = error instanceof ServerHttpError;
	if (!isKnown) {
		rootLogger().error('publication failed', {
			operationId: uploadId,
			operation,
			error
		});
	} else if (!(
		error instanceof CommitSessionGrantsUnavailableError ||
		error instanceof PublicationExpiryPendingError
	)) {
		// The caller logs a grants failure once for the whole message, and
		// `expireOperation` logs a failed expiry at error level before it throws.
		warnOfRefusal(rootLogger(), 'publication refused', error, {
			operationId: uploadId,
			operation,
			storePathHash: entry.metadata.storePathHash
		});
	}
	const reason: PublicationRefusalReason =
		error instanceof PublicationResendRequiredError
			? 'resend'
			: error instanceof PublicationRecoveryExpiredError
				? 'recovery-expired'
				: error instanceof PublicationPushExpiredError
					? 'push-expired'
					: error instanceof PublicationConflictError
						? error.reason
						: error instanceof InsufficientScopeError
							? 'forbidden'
							: isKnown &&
								  !(error instanceof CommitEntrySubrequestsExhaustedError) &&
								  error.status < serverErrorStatus
								? 'invalid-publication'
								: 'temporary-failure';
	sendCommitSessionFrame(socket, {
		ev: 'publication-refused',
		uploadId,
		reason:
			attachment.publicationRefusalReasons === true
				? reason
				: releasedRefusalReason(reason),
		status: isKnown ? error.status : StatusCodes.INTERNAL_SERVER_ERROR,
		message: isKnown ? error.message : 'internal error',
		...(isKnown && refusalRetryAfter(socket, error))
	});
}

// Answers an entry with a retryable error after the message's subrequest slice
// refused work. The status is `commitEntryResendStatus`: current clients send
// the entry again first in their next message, and released clients retry it
// like any other 429.
function answerExhaustedEntry(socket: WebSocket, uploadId: UploadId): void {
	recordRefusedUnit();
	const exhausted = new CommitEntrySubrequestsExhaustedError();
	sendCommitSessionFrame(socket, {
		ev: 'error',
		uploadId,
		status: exhausted.status,
		message: exhausted.message,
		...refusalRetryAfter(socket, exhausted)
	});
}

// Debit credit only for entries that start commits. Subscription operations
// retain their separate request-size bounds and are not charged to the
// session's balance. A subscription entry that runs admission counts as one
// in-flight entry of the tenant instead, even when the tenant has no
// unallocated credit.
function commitEntryCount(request: CommitSessionRequest): number {
	if (request.op === 'commit') {
		return 1;
	}

	if (request.op === 'publish-batch') {
		return request.entries.length;
	}
	if (request.op === 'commit-batch') {
		return request.commits.length;
	}

	return 0;
}

function safeJsonParse(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

const knownSessionOps = new Set<string>(
	commitSessionRequestSchema.options.map((option) => option.shape.op.value)
);

// Only a well-formed operation from a later protocol version receives an
// `unsupported` reply. Invalid JSON and malformed known operations remain
// protocol errors.
function unknownSessionOp(text: string): string | undefined {
	const body = safeJsonParse(text);

	if (typeof body !== 'object' || body === null || !('op' in body)) {
		return undefined;
	}

	const op = body.op;

	if (typeof op !== 'string' || knownSessionOps.has(op)) {
		return undefined;
	}

	return op;
}

type MeteredMethod =
	| 'read-authority-demotion'
	| 'attestation-inheritance'
	| 'auth-key-retirement'
	| 'cache-teardown'
	| 'claim-verifications'
	| 'commit'
	| 'github-webhook-delivery'
	| 'configure'
	| 'demote-attestation-references'
	| 'demote-narinfo-objects'
	| 'enqueue-narinfo-reconciliation'
	| 'garbage-collection'
	| 'initialise'
	| 'local-step'
	| 'offboard'
	| 'reconcile'
	| 'record-missing-object'
	| 'record-verification'
	| 'record-verifications'
	| 'reserve-canonical-write'
	| 'root-release'
	| 'teardown'
	| 'verdict-drain'
	| 'verification'
	| 'verify-backstop';
