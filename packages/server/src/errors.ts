import {
	type AuthKeyId,
	type CacheScope,
	type NixSha256HashString,
	type RootName,
	type Sha256HexDigest,
	type SigningKeyId,
	type StoreDirectory,
	type StorePathHash,
	type StorePathString,
	type TenantId
} from '@cupboard/nix-store/scalars';
import {
	type AccessKeyLimit,
	type AccessKeyRefusalProblem
} from '@cupboard/protocol/access-keys';
import {
	attestationListInvalidErrorCode,
	attestationListTooLargeErrorCode,
	candidateBudgetExceededErrorCode,
	narInfoInvalidErrorCode,
	narInfoTooLargeErrorCode,
	readScopeChangedErrorCode
} from '@cupboard/protocol/contract';
import { type AuthorizationDetail } from '@cupboard/protocol/grants';
import {
	type BackfillEntryDefect,
	backfillEntryDefectText
} from '@cupboard/protocol/keys';
import {
	type OidcIssuer,
	type SubjectTokenProblem,
	subjectTokenProblems,
	tokenRateLimit
} from '@cupboard/protocol/oidc';
import { type ClaimMismatch } from '@cupboard/protocol/oidc-trust-match';
import { invalidPlanArchiveTicketProblem } from '@cupboard/protocol/plan-archive';
import { refreshTokenReplayedProblem } from '@cupboard/protocol/sessions';
import { subjectBindingProblems } from '@cupboard/protocol/subject-binding';
import { type TenantStatus } from '@cupboard/protocol/tenants';
import {
	commitEntryResendStatus,
	type UploadId
} from '@cupboard/protocol/upload';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { StatusCodes } from 'http-status-codes';
import { z } from 'zod';

import { type LocalMigrationPending } from './do/bounded-migration.ts';
import { type R2ObjectKey } from './http/http.ts';

export abstract class ServerHttpError extends Error {
	abstract readonly status: number;

	// The Hono error renderer sends this value as Retry-After and marks the
	// response no-store.
	readonly retryAfterSeconds?: number;
}

/**
A refusal that results from the tenant's own state or from normal protocol
timing, even though its status can be 500 or above. It does not report a
failure of the server, so the server does not log a warning for it. Whether the
client can recover without help depends on the error. Examples are a resend
request after a reconnect, an expired push lease, a race between publications
and a full storage quota.
*/
export abstract class ExpectedRefusalError extends ServerHttpError {}

export abstract class InvalidRequestBodyError extends ServerHttpError {
	readonly status = StatusCodes.BAD_REQUEST;
}

export class PublicationConflictError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;
	public readonly reason:
		| 'generation-conflict'
		| 'declaration-changed'
		| 'parameters-changed'
		| 'invalid-publication';
	constructor(
		message: string,
		reason:
			| 'generation-conflict'
			| 'declaration-changed'
			| 'parameters-changed'
			| 'invalid-publication' = 'invalid-publication'
	) {
		super(message);
		this.reason = reason;
		this.name = 'PublicationConflictError';
	}
}

export class CommitSessionGrantsUnavailableError extends ServerHttpError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	public readonly cause: unknown;
	constructor(cause: unknown) {
		super('The commit session could not read its grants. Retry the entry.');
		this.cause = cause;
		this.name = 'CommitSessionGrantsUnavailableError';
	}
}

export class PublicationPushExpiredError extends ExpectedRefusalError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	constructor() {
		super('The push lease expired. Start a fresh push.');
		this.name = 'PublicationPushExpiredError';
	}
}

export class PublicationRecoveryExpiredError extends ExpectedRefusalError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	constructor() {
		super('The upload recovery deadline expired. Start a fresh push.');
		this.name = 'PublicationRecoveryExpiredError';
	}
}

export class PublicationExpiryPendingError extends ServerHttpError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	public readonly cause?: unknown;
	constructor(cause?: unknown) {
		super(
			"The server could not finish this publication's expiry yet. Retry the entry."
		);
		this.cause = cause;
		this.name = 'PublicationExpiryPendingError';
	}
}

export class PublicationStagingDeletePendingError extends ExpectedRefusalError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	constructor() {
		super(
			'The server is still deleting staged bytes for this publication. Retry the entry.'
		);
		this.name = 'PublicationStagingDeletePendingError';
	}
}

export class PublicationStateChangedError extends ExpectedRefusalError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	constructor() {
		super(
			'The publication changed state while the server answered it. Retry the entry.'
		);
		this.name = 'PublicationStateChangedError';
	}
}

export class PublicationPathChangedError extends ExpectedRefusalError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	constructor() {
		super(
			'Another publication changed this path while the server admitted the entry. Retry the entry.'
		);
		this.name = 'PublicationPathChangedError';
	}
}

export class PublicationResendRequiredError extends ExpectedRefusalError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	constructor() {
		super(
			'The server needs this publication in a `publish-batch` message to continue it.'
		);
		this.name = 'PublicationResendRequiredError';
	}
}

type AttestationInfoErrorCode =
	| typeof readScopeChangedErrorCode
	| typeof attestationListTooLargeErrorCode
	| typeof attestationListInvalidErrorCode;

export class AttestationInfoHttpError extends ServerHttpError {
	readonly status: number;
	public readonly code: AttestationInfoErrorCode;
	public readonly storePathHash?: StorePathHash;
	public readonly cause?: unknown;
	constructor(
		code: AttestationInfoErrorCode,
		message: string,
		storePathHash?: StorePathHash,
		cause?: unknown
	) {
		super(message);
		this.code = code;
		this.storePathHash = storePathHash;
		this.cause = cause;
		this.name = 'AttestationInfoHttpError';
		this.status =
			code === readScopeChangedErrorCode
				? StatusCodes.CONFLICT
				: code === attestationListInvalidErrorCode
					? StatusCodes.BAD_GATEWAY
					: StatusCodes.REQUEST_TOO_LONG;
	}
}

/**
A refusal that a read probe received from the tenant object or the tenant
Worker and passes on to its client, with the same status and `Retry-After`.
The refusal's body is the message.
*/
export class RelayedReadRefusal extends ServerHttpError {
	public readonly status: number;
	public readonly retryAfterSeconds?: number;
	constructor(status: number, message: string, retryAfterSeconds?: number) {
		super(message);
		this.status = status;
		this.retryAfterSeconds = retryAfterSeconds;
		this.name = 'RelayedReadRefusal';
	}
}

export abstract class MetadataHttpError extends ServerHttpError {
	abstract readonly code:
		| typeof narInfoTooLargeErrorCode
		| typeof narInfoInvalidErrorCode
		| typeof candidateBudgetExceededErrorCode
		| typeof readScopeChangedErrorCode;
	readonly storePath?: StorePathString;
}

export class MetadataNarInfoTooLargeError extends MetadataHttpError {
	readonly code = narInfoTooLargeErrorCode;
	readonly status = StatusCodes.REQUEST_TOO_LONG;
	public readonly storePath: StorePathString;
	constructor(storePath: StorePathString, maximumBytes: number) {
		super(
			`The metadata for ${storePath} exceeds ${String(maximumBytes)} bytes and cannot fit in one metadata page.`
		);
		this.storePath = storePath;
		this.name = 'MetadataNarInfoTooLargeError';
	}
}

export class MetadataNarInfoInvalidError extends MetadataHttpError {
	readonly code = narInfoInvalidErrorCode;
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly storePath: StorePathString | undefined;
	public readonly cause: unknown;
	constructor(storePath: StorePathString | undefined, cause: unknown) {
		super(
			storePath === undefined
				? 'The cache returned invalid narinfo metadata.'
				: `The cache returned invalid narinfo metadata for ${storePath}.`
		);
		this.storePath = storePath;
		this.cause = cause;
		this.name = 'MetadataNarInfoInvalidError';
	}
}

export class MetadataCandidateBudgetExceededError extends MetadataHttpError {
	readonly code = candidateBudgetExceededErrorCode;
	readonly status = StatusCodes.REQUEST_TOO_LONG;
	constructor(candidates: number, bytes: number) {
		super(
			`The metadata page has ${String(candidates)} cache candidates and ${String(bytes)} bytes of candidate metadata and exceeds its metadata or object-read budget. Split the page before retrying; a single path that exceeds the budget requires a narrower reuse view.`
		);
		this.name = 'MetadataCandidateBudgetExceededError';
	}
}

export class MetadataScopeChangedError extends MetadataHttpError {
	readonly code = readScopeChangedErrorCode;
	readonly status = StatusCodes.CONFLICT;
	constructor() {
		super(
			'The cache or reuse view changed during closure discovery. Refresh the closure metadata before publishing.'
		);
		this.name = 'MetadataScopeChangedError';
	}
}

export const uploadPageSplitHeader = 'x-cupboard-upload-page-split';

export class UploadPageSplitRequiredError extends ServerHttpError {
	readonly status = StatusCodes.REQUEST_TOO_LONG;

	constructor() {
		super(
			'The upload page needs to be split before its missing NARs can be repaired'
		);
		this.name = 'UploadPageSplitRequiredError';
	}
}

export class UploadRequestLimitExceededError extends ServerHttpError {
	readonly status = StatusCodes.REQUEST_TOO_LONG;
	public readonly maxPaths: number;

	constructor(
		maxPaths: number,
		message = `The upload request exceeds this invocation's subrequest budget. Send at most ${String(maxPaths)} paths per request.`
	) {
		super(message);
		this.maxPaths = maxPaths;
		this.name = 'UploadRequestLimitExceededError';
	}
}

export class UploadRequestTooLargeError extends ServerHttpError {
	readonly status = StatusCodes.REQUEST_TOO_LONG;
	public readonly maxBytes: number;

	constructor(maxBytes: number) {
		super(
			`The upload request body is larger than ${String(maxBytes)} bytes. Send fewer paths per request.`
		);
		this.maxBytes = maxBytes;
		this.name = 'UploadRequestTooLargeError';
	}
}

export class BuildInputsCapabilityRequiredError extends ServerHttpError {
	readonly status = StatusCodes.BAD_REQUEST;

	constructor() {
		super(
			'The request contains build inputs but does not accept build-inputs-v1. Accept the capability in x-cupboard-accept-capabilities.'
		);
		this.name = 'BuildInputsCapabilityRequiredError';
	}
}

export class DependencySourcesRequiredError extends ServerHttpError {
	readonly status = StatusCodes.BAD_REQUEST;

	constructor() {
		super(
			'This server suggests copies of dependency outputs only from the sources that a request declares. Update the cupboard CLI, or the pin of the flake publish workflow, to v0.0.56 or later.'
		);
		this.name = 'DependencySourcesRequiredError';
	}
}

export class RootBatchLimitExceededError extends ServerHttpError {
	readonly status = StatusCodes.REQUEST_TOO_LONG;
	public readonly capacity: number;

	constructor(capacity: number) {
		super(
			`The batch exceeds the capacity of one request. Each entry uses one unit per target, or one unit without targets. Send at most ${String(capacity)} units per batch.`
		);
		this.capacity = capacity;
		this.name = 'RootBatchLimitExceededError';
	}
}

export class BuildInputsPageLimitExceededError extends ServerHttpError {
	readonly status = StatusCodes.REQUEST_TOO_LONG;
	public readonly maxEntries: number;
	public readonly maxBuildInputs: number;

	constructor(maxEntries: number, maxBuildInputs: number) {
		super(
			`The request exceeds the limits of one page. Send at most ${String(maxEntries)} entries and ${String(maxBuildInputs)} build inputs per request.`
		);
		this.maxEntries = maxEntries;
		this.maxBuildInputs = maxBuildInputs;
		this.name = 'BuildInputsPageLimitExceededError';
	}
}

/**
The invocation spent so many subrequests before a confirmation started that
the remaining calls cannot evaluate even one path. A later request runs in a
fresh invocation, so clients retry the 503.
*/
export class UploadConfirmSubrequestsExhaustedError extends ServerHttpError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	override readonly retryAfterSeconds = 1;
	public readonly available: number;

	constructor(available: number) {
		super(
			`Only ${String(available)} subrequests remain, which is too few to confirm a path. Retry the request.`
		);
		this.available = available;
		this.name = 'UploadConfirmSubrequestsExhaustedError';
	}
}

/**
A commit-socket message used up its invocation's subrequests before this
entry finished. Each message runs in its own invocation, so the client sends
the entry again in a later message.
*/
export class CommitEntrySubrequestsExhaustedError extends ServerHttpError {
	readonly status = commitEntryResendStatus;

	constructor() {
		super(
			'The message used all of its subrequests before this entry finished. Send the entry again in a later message.'
		);
		this.name = 'CommitEntrySubrequestsExhaustedError';
	}
}

export class ObjectIncarnationReservationContendedError extends ExpectedRefusalError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	override readonly retryAfterSeconds = 1;

	constructor() {
		super(
			'The object incarnation changed during reservation. Retry the publication.'
		);
		this.name = 'ObjectIncarnationReservationContendedError';
	}
}

export class MalformedRequestBodyError extends InvalidRequestBodyError {
	public readonly cause: SyntaxError;
	constructor(cause: SyntaxError) {
		super('Malformed JSON request body');
		this.cause = cause;
		this.name = 'MalformedRequestBodyError';
	}
}

export class RequestBodySchemaMismatchError extends InvalidRequestBodyError {
	public readonly cause: z.ZodError;
	constructor(cause: z.ZodError) {
		super(z.prettifyError(cause));
		this.cause = cause;
		this.name = 'RequestBodySchemaMismatchError';
	}
}

export class RequestBodyTooLargeError extends ServerHttpError {
	readonly status = StatusCodes.REQUEST_TOO_LONG;
	public readonly maximumBytes: number;

	constructor(maximumBytes: number) {
		super(
			`Request body exceeds the ${String(maximumBytes)}-byte limit, or Content-Length declares a larger size`
		);
		this.maximumBytes = maximumBytes;
		this.name = 'RequestBodyTooLargeError';
	}
}

export type CacheCatalogueMigrationProblem =
	'tenant-missing' | 'lifecycle-incomplete' | 'lifecycle-invalid';

export class CacheCatalogueMigrationPendingError extends ServerHttpError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	override readonly retryAfterSeconds = 1;

	constructor() {
		super('The cache catalogue migration is still in progress; retry shortly');
		this.name = 'CacheCatalogueMigrationPendingError';
	}
}

export class TenantMigrationPendingError extends ServerHttpError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	override readonly retryAfterSeconds = 1;

	constructor() {
		super('Tenant migration is still in progress; retry shortly');
		this.name = 'TenantMigrationPendingError';
	}
}

export class LocalSchemaMigrationPendingError extends ServerHttpError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	override readonly retryAfterSeconds = 1;
	readonly migration: string;
	readonly stage: string;
	public readonly pending: LocalMigrationPending;

	/**
	@param pending The migration that stopped, and whether the initialisation
	committed any migration work before it stopped.
	*/
	constructor(pending: LocalMigrationPending) {
		super(
			`Durable Object migration ${pending.migration} is still running stage ${pending.stage}; retry shortly`
		);
		this.pending = pending;
		this.name = 'LocalSchemaMigrationPendingError';
		this.migration = pending.migration;
		this.stage = pending.stage;
	}
}

export class CacheListingProjectionPendingError extends ServerHttpError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	override readonly retryAfterSeconds = 1;

	constructor() {
		super('Cache listing is still being indexed; retry shortly');
		this.name = 'CacheListingProjectionPendingError';
	}
}

export class CacheAccessMigrationPendingError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;
	constructor() {
		super(
			'Cache access cannot change before deployment contraction. Complete cupboard deploy, then retry this change.'
		);
		this.name = 'CacheAccessMigrationPendingError';
	}
}

export class PathReadAuthorityMigrationPendingError extends ServerHttpError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	override readonly retryAfterSeconds = 1;
	public readonly cause?: unknown;

	constructor(cause?: unknown) {
		super(
			'Reference changes are unavailable until both Workers use path read revocation. Complete cupboard deploy, then retry the request.'
		);
		this.cause = cause;
		this.name = 'PathReadAuthorityMigrationPendingError';
	}
}

export class CacheCatalogueMigrationError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly tenant: TenantId;
	public readonly problem: CacheCatalogueMigrationProblem;
	public readonly cause?: Error;

	constructor(
		tenant: TenantId,
		problem: CacheCatalogueMigrationProblem,
		cause?: Error
	) {
		super(
			problem === 'tenant-missing'
				? 'The tenant registry row is missing during cache catalogue migration'
				: problem === 'lifecycle-incomplete'
					? 'A cache lifecycle is incomplete during cache catalogue migration'
					: 'A cache lifecycle is invalid during cache catalogue migration'
		);
		this.tenant = tenant;
		this.problem = problem;
		this.cause = cause;
		this.name = 'CacheCatalogueMigrationError';
	}
}

export class CommitCreditBudgetInvalidError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly value: string;

	constructor(value: string) {
		super('CUPBOARD_COMMIT_ENTRY_CREDIT_BUDGET is not a valid credit budget');
		this.value = value;
		this.name = 'CommitCreditBudgetInvalidError';
	}
}

export class MinScanIntervalInvalidError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly value: string;

	constructor(value: string) {
		super(
			'CUPBOARD_GC_MIN_SCAN_INTERVAL_SECONDS is not a valid number of seconds'
		);
		this.value = value;
		this.name = 'MinScanIntervalInvalidError';
	}
}

export class CommitSocketCeilingInvalidError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly value: string;

	constructor(value: string) {
		super('CUPBOARD_COMMIT_SOCKET_CEILING is not a valid socket ceiling');
		this.value = value;
		this.name = 'CommitSocketCeilingInvalidError';
	}
}

export class OwnerConfigurationInvalidError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly issuer: OidcIssuer;

	constructor(issuer: OidcIssuer) {
		super('The configured owner issuer is not a valid HTTPS issuer URL');
		this.issuer = issuer;
		this.name = 'OwnerConfigurationInvalidError';
	}
}

export class OidcIssuerTransportRequiredError extends ServerHttpError {
	readonly status = StatusCodes.BAD_REQUEST;
	public readonly issuer: OidcIssuer;

	constructor(issuer: OidcIssuer) {
		super('OIDC issuers must use HTTPS');
		this.issuer = issuer;
		this.name = 'OidcIssuerTransportRequiredError';
	}
}

/**
A GitHub Actions trust rule that requires neither an exact `repository_id`
nor an exact `repository_owner_id`. Every repository on GitHub can obtain a
token with the rule's issuer and audience, so the rule would accept the tokens
of any repository that satisfy its other claims.
*/
export class OidcTrustRepositoryPinRequiredError extends ServerHttpError {
	readonly status = StatusCodes.BAD_REQUEST;

	constructor() {
		super(
			'A GitHub Actions trust rule must require an exact repository_id or repository_owner_id claim'
		);
		this.name = 'OidcTrustRepositoryPinRequiredError';
	}
}

/**
A tenant whose owner would be a GitHub Actions identity. The owner rule can
require only the `sub` claim, which contains at most the repository's name, and
the rule can be neither removed nor changed.
*/
export class TenantOwnerIssuerUnsupportedError extends ServerHttpError {
	readonly status = StatusCodes.BAD_REQUEST;
	public readonly issuer: OidcIssuer;

	constructor(issuer: OidcIssuer) {
		super(
			"A tenant's owner must be a person who signs in with the CLI, not a GitHub Actions workflow"
		);
		this.issuer = issuer;
		this.name = 'TenantOwnerIssuerUnsupportedError';
	}
}

export class CommitUpgradeRequiredError extends ServerHttpError {
	readonly status = StatusCodes.UPGRADE_REQUIRED;

	constructor() {
		super('The commit endpoint requires a WebSocket upgrade');
		this.name = 'CommitUpgradeRequiredError';
	}
}

// An upgrade is refused when the tenant reaches either commit-session limit.
// Neither limit expresses publication capacity because entry credit paces the
// work admitted by a legitimate session.
//
// Every session counts towards the high anti-abuse limit. Sessions that did not
// negotiate credit also count towards a smaller limit because the server cannot
// pace their work.
//
// The client can poll upload status while it waits and retry after another
// session closes.
export class CommitSessionLimitError extends ServerHttpError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	override readonly retryAfterSeconds = 5;
	public readonly limit: number;

	constructor(limit: number) {
		super('Too many concurrent commit sessions');
		this.limit = limit;
		this.name = 'CommitSessionLimitError';
	}
}

export class CacheNotEmptyError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;
	public readonly cache: CacheScope;

	constructor(cache: CacheScope) {
		super('The cache contains store paths. Set force to true to delete it.');
		this.cache = cache;
		this.name = 'CacheNotEmptyError';
	}
}

export class CacheRetirementTtlRequiredError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;

	constructor() {
		super(
			'Managed cache retirement requires a finite default root TTL. Set the cache default root TTL, then enable retirement.'
		);
		this.name = 'CacheRetirementTtlRequiredError';
	}
}

export class GithubWebhookKeyNotFoundError extends ServerHttpError {
	readonly status = StatusCodes.NOT_FOUND;

	constructor() {
		super('No webhook key has this id.');
		this.name = 'GithubWebhookKeyNotFoundError';
	}
}

// The maintenance queue refused a verified GitHub webhook delivery. GitHub
// does not retry a failed delivery, so a person redelivers it from the hook's
// delivery log, and the response has no `Retry-After`.
export class GithubWebhookQueueUnavailableError extends ServerHttpError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	public readonly cause: unknown;

	constructor(cause: unknown) {
		super('The delivery could not be queued. Redeliver it later.');
		this.cause = cause;
		this.name = 'GithubWebhookQueueUnavailableError';
	}
}

export class GithubWebhookSecretUnavailableError extends ServerHttpError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;

	constructor() {
		super(
			'The deployment has no GitHub webhook key in its current slot. Ask the operator to run `cupboard deploy`.'
		);
		this.name = 'GithubWebhookSecretUnavailableError';
	}
}

export class CacheIdleCloseNamedOnlyError extends ServerHttpError {
	readonly status = StatusCodes.BAD_REQUEST;

	constructor() {
		super(
			'Only a named cache can have an idle lifetime, because only a named cache can be closed.'
		);
		this.name = 'CacheIdleCloseNamedOnlyError';
	}
}

export class CacheRetentionRuleLimitExceededError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;
	public readonly limit: number;

	constructor(limit: number) {
		super(
			`A cache supports at most ${String(limit)} root retention overrides. Remove an override before adding another.`
		);
		this.limit = limit;
		this.name = 'CacheRetentionRuleLimitExceededError';
	}
}

export class CacheAlreadyExistsError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;
	public readonly cache: CacheScope;

	constructor(cache: CacheScope) {
		super('The requested cache already exists');
		this.cache = cache;
		this.name = 'CacheAlreadyExistsError';
	}
}

export class CacheNotFoundError extends ServerHttpError {
	readonly status = StatusCodes.NOT_FOUND;
	public readonly cache: CacheScope;

	constructor(cache: CacheScope) {
		super('The requested cache does not exist');
		this.cache = cache;
		this.name = 'CacheNotFoundError';
	}
}

/**
A push request for a cache name whose cache was removed after the push
started. Creating the cache again would publish the push into a new cache that the
tenant did not ask for.
*/
export class CacheRemovedDuringPushError extends ServerHttpError {
	readonly status = StatusCodes.GONE;
	public readonly cache: CacheScope;

	constructor(cache: CacheScope) {
		super(
			'The cache was removed after this push started. Start a new push to create the cache again.'
		);
		this.cache = cache;
		this.name = 'CacheRemovedDuringPushError';
	}
}

export class CacheIdentityMissingError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly identity: CacheScope | { readonly id?: number };

	constructor(
		// A row whose `cache_id` is still unset refers to no cache at all, so it
		// reports a missing identity with no id.
		identity: CacheScope | { readonly id?: number }
	) {
		super('The cache identity is missing from the cache registry');
		this.identity = identity;
		this.name = 'CacheIdentityMissingError';
	}
}

/**
An object move found a stored key that does not name a cache and a store
path.

Only this server writes those keys, so a key it cannot read back is a defect
in this build rather than an object left by something else. The move refuses
the key instead of treating it as an object no cache claims, because that
branch deletes.
*/
export class StoredObjectKeyInvalidError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly key: string;

	constructor(key: string) {
		super('A stored object key does not name a cache and a store path');
		this.key = key;
		this.name = 'StoredObjectKeyInvalidError';
	}
}

export class CacheRetentionMigrationPendingError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;

	constructor() {
		super(
			"The cache's retention is still being migrated; retry after the tenant has completed its local step"
		);
		this.name = 'CacheRetentionMigrationPendingError';
	}
}

export class StoredRetentionPolicyInvalidError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly id: string;

	constructor(id: string) {
		super('The stored retention policy has no valid selector');
		this.id = id;
		this.name = 'StoredRetentionPolicyInvalidError';
	}
}

export class LastSigningKeyError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;
	public readonly id: SigningKeyId;

	constructor(id: SigningKeyId) {
		super('Cannot retire the last signing key');
		this.id = id;
		this.name = 'LastSigningKeyError';
	}
}

export class SigningKeyRotationInProgressError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;
	public readonly id: SigningKeyId;

	constructor(id: SigningKeyId) {
		super('A signing key backfill is already in progress');
		this.id = id;
		this.name = 'SigningKeyRotationInProgressError';
	}
}

export class SigningKeyBackfillIncompleteError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;
	public readonly id: SigningKeyId;

	constructor(id: SigningKeyId) {
		super('The signing key cannot be retired until backfill is complete');
		this.id = id;
		this.name = 'SigningKeyBackfillIncompleteError';
	}
}

export class SigningKeySequenceMissingError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;

	constructor() {
		super('Stored signing key sequence is missing');
		this.name = 'SigningKeySequenceMissingError';
	}
}

export class SigningKeyInstanceMissingError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;

	constructor() {
		super('Stored instance identity is missing');
		this.name = 'SigningKeyInstanceMissingError';
	}
}

export class SigningKeyVanishedError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly id: SigningKeyId;

	constructor(id: SigningKeyId) {
		super('The signing key vanished immediately after it was stored');
		this.id = id;
		this.name = 'SigningKeyVanishedError';
	}
}

export class SigningKeyRotationAbortNotAllowedError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;
	public readonly id: SigningKeyId;

	constructor(id: SigningKeyId) {
		super('Only an incomplete incoming signing key can be aborted');
		this.id = id;
		this.name = 'SigningKeyRotationAbortNotAllowedError';
	}
}

export class WorkersCacheUnavailableError extends Error {
	constructor() {
		super('Workers Cache is not available to the tenant Worker');
		this.name = 'WorkersCacheUnavailableError';
	}
}

/**
A purge that the Cache API refused. The tenant object constructs it from the
result that `CachedTenantReads.purgeTags` returns, so `codes` remains
available after the RPC call.
*/
export class WorkersCachePurgeError extends Error {
	readonly codes: readonly number[];

	constructor(errors: readonly CachePurgeError[]) {
		super(
			`Workers Cache purge failed: ${errors
				.map((error) => `${String(error.code)}: ${error.message}`)
				.join('; ')}`
		);
		this.name = 'WorkersCachePurgeError';
		this.codes = errors.map((error) => error.code);
	}
}

/**
The signing-key backfill cannot publish the narinfo of `storePathHash` with
the new signature, because of `defect` in its stored row. The message is built
from these two fields only, so the backfill can record it as the failure that
`cupboard key status --debug` shows.
*/
export class BackfillEntryInvalidError extends Error {
	public readonly storePathHash: StorePathHash;
	public readonly defect: BackfillEntryDefect;
	constructor(storePathHash: StorePathHash, defect: BackfillEntryDefect) {
		super(
			`The narinfo of ${storePathHash} cannot be published: ${backfillEntryDefectText[defect]}`
		);
		this.storePathHash = storePathHash;
		this.defect = defect;
		this.name = 'BackfillEntryInvalidError';
	}
}

export class StoredControlTrustInvalidError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly id: string;
	public readonly cause: Error;

	constructor(id: string, cause: Error) {
		super('Stored control trust rule is invalid');
		this.id = id;
		this.cause = cause;
		this.name = 'StoredControlTrustInvalidError';
	}
}

export class ControlTrustSubjectRequiredError extends ServerHttpError {
	readonly status = StatusCodes.BAD_REQUEST;

	constructor() {
		super('A control trust rule must pin a subject claim');
		this.name = 'ControlTrustSubjectRequiredError';
	}
}

// A missing deployment configuration requires operator action. Retrying the
// request cannot fix it, so the server returns 500 rather than a retryable 503.
export class ControlNotConfiguredError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;

	constructor() {
		super('The control plane is not configured');
		this.name = 'ControlNotConfiguredError';
	}
}

export class LastControlKeyError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;
	public readonly kid: AuthKeyId;

	constructor(kid: AuthKeyId) {
		super('Cannot retire the last control signing key');
		this.kid = kid;
		this.name = 'LastControlKeyError';
	}
}

export class SignupForbiddenError extends ServerHttpError {
	readonly status = StatusCodes.FORBIDDEN;

	constructor() {
		super(
			'The signup claim was refused. Check that CUPBOARD_SIGNUP_SECRET is set on the control Worker and that claim_secret contains the same value.'
		);
		this.name = 'SignupForbiddenError';
	}
}

export class GlobalAdminAlreadyClaimedError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;

	constructor() {
		super(
			'The deployment has already assigned the global administrator role to another principal.'
		);
		this.name = 'GlobalAdminAlreadyClaimedError';
	}
}

export class InstanceAlreadyInitialisedError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;

	constructor() {
		super('The instance name has already been initialised');
		this.name = 'InstanceAlreadyInitialisedError';
	}
}

export class TenantAlreadyExistsError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;
	public readonly id: string;

	constructor(id: string) {
		super('A tenant with this id already exists');
		this.id = id;
		this.name = 'TenantAlreadyExistsError';
	}
}

export class TenantNotFoundError extends ServerHttpError {
	readonly status = StatusCodes.NOT_FOUND;
	public readonly id: string;

	constructor(id: string) {
		super('The requested tenant does not exist.');
		this.id = id;
		this.name = 'TenantNotFoundError';
	}
}

// Provisioning configures the Durable Object before admitting the tenant slug.
// If an admitted tenant is not configured, the provisioning sequence did not
// finish. The failing tenant request cannot repair this state; an operator must
// rerun the idempotent creation request.
export class TenantNotConfiguredError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;

	constructor() {
		super('Tenant is not configured');
		this.name = 'TenantNotConfiguredError';
	}
}

// A suspended or offboarding tenant stops accepting writes at once: the Worker
// reads the authoritative status from D1 before dispatching a write, so the
// stop takes effect without waiting for the read-path manifest entry to expire.
export class TenantWritesStoppedError extends ServerHttpError {
	readonly status = StatusCodes.FORBIDDEN;
	public readonly tenant: TenantId;
	public readonly tenantStatus: TenantStatus | undefined;

	constructor(
		tenant: TenantId,
		// The status the write was gated on. Undefined when the registry row is
		// gone, which the gate treats as not active and refuses just the same.
		tenantStatus: TenantStatus | undefined
	) {
		super(
			`Writes for this tenant are stopped (${tenantStatus ?? 'unregistered'})`
		);
		this.tenant = tenant;
		this.tenantStatus = tenantStatus;
		this.name = 'TenantWritesStoppedError';
	}
}

// An offboarded tenant has a terminal tombstone. Its slug cannot be provisioned
// again or restored to another status. A status change for this tenant returns
// 410 Gone.
export class TenantRetiredError extends ServerHttpError {
	readonly status = StatusCodes.GONE;
	public readonly tenant: TenantId;

	constructor(tenant: TenantId) {
		super(`Tenant '${tenant}' is offboarded and its slug is retired`);
		this.tenant = tenant;
		this.name = 'TenantRetiredError';
	}
}

// The tenant is `offboarding`, so its status and quota cannot be changed.
export class TenantOffboardingError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;
	public readonly tenant: TenantId;

	constructor(tenant: TenantId) {
		super(
			`Tenant '${tenant}' is being removed; its status and quota can no longer be changed`
		);
		this.tenant = tenant;
		this.name = 'TenantOffboardingError';
	}
}

// Resume changes only a suspended tenant to active. Resume throws this error for
// an active tenant, `TenantOffboardingError` for an `offboarding` tenant and
// `TenantRetiredError` for an `offboarded` one.
export class TenantNotSuspendedError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;
	public readonly tenant: TenantId;

	constructor(tenant: TenantId) {
		super(`Tenant '${tenant}' is not suspended`);
		this.tenant = tenant;
		this.name = 'TenantNotSuspendedError';
	}
}

// Committing this blob would take the tenant past its storage quota. The charge
// is gated on the tenant's 0-to-1 blob transition, so this is raised only when
// the tenant does not already hold the hash and the new bytes would exceed the
// limit.
export class QuotaExceededError extends ExpectedRefusalError {
	readonly status = StatusCodes.INSUFFICIENT_STORAGE;
	public readonly tenant: TenantId;

	constructor(tenant: TenantId) {
		super("This upload would exceed the tenant's storage quota");
		this.tenant = tenant;
		this.name = 'QuotaExceededError';
	}
}

// An operator asked for a quota below what the tenant already stores. The usage
// row's CHECK constraint forbids charged bytes above the quota. The fields match
// the contract error's data.
export class TenantQuotaBelowUsageError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;
	public readonly id: TenantId;
	public readonly usedBytes: number;

	constructor(id: TenantId, usedBytes: number) {
		super(
			`Tenant '${id}' already stores ${String(usedBytes)} bytes, which is more than the requested quota`
		);
		this.id = id;
		this.usedBytes = usedBytes;
		this.name = 'TenantQuotaBelowUsageError';
	}
}

// The tenant has a `tenant` row but no `tenant_usage` row. The counters and
// the quota live in that row, so nothing can charge the tenant.
export class TenantUsageMissingError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly tenant: TenantId;

	constructor(tenant: TenantId) {
		super(`Tenant '${tenant}' has no usage row and cannot be charged`);
		this.tenant = tenant;
		this.name = 'TenantUsageMissingError';
	}
}

export class TenantUsageRepairRequiredError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly tenant: TenantId;

	constructor(tenant: TenantId) {
		super(
			`Tenant '${tenant}' has no usage row and cannot be initialised safely. Reconcile its accounting before retrying creation.`
		);
		this.tenant = tenant;
		this.name = 'TenantUsageRepairRequiredError';
	}
}

export class ControlKeyMissingError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;

	constructor() {
		super('No control signing key is available');
		this.name = 'ControlKeyMissingError';
	}
}

export class ControlDatabaseMigrationPendingError extends ServerHttpError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	override readonly retryAfterSeconds = 5;

	constructor() {
		super(
			'The control database is being migrated. Retry after the deployment completes.'
		);
		this.name = 'ControlDatabaseMigrationPendingError';
	}
}

export class ControlDatabaseInvalidError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;

	constructor(message: string, options?: ErrorOptions) {
		super(
			`The control database cannot be activated: ${message}. Repair the copied control state before retrying deployment.`,
			options
		);
		this.name = 'ControlDatabaseInvalidError';
	}
}

export class ControlWrappingKeyInvalidError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly byteLength: number;

	constructor(byteLength: number) {
		super('Control key-wrapping secret is not a 32-byte base64 key');
		this.byteLength = byteLength;
		this.name = 'ControlWrappingKeyInvalidError';
	}
}

export class ControlWrappedKeyMalformedError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;

	constructor() {
		super('The server cannot unwrap the stored control signing key.');
		this.name = 'ControlWrappedKeyMalformedError';
	}
}

export class LastAuthKeyError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;
	public readonly kid: AuthKeyId;

	constructor(kid: AuthKeyId) {
		super('Cannot retire the last auth key');
		this.kid = kid;
		this.name = 'LastAuthKeyError';
	}
}

export class OwnerRuleImmutableError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;
	public readonly id: string;

	constructor(id: string) {
		super(
			'The owner rule is configured at deployment. Update the deployment configuration to change it.'
		);
		this.id = id;
		this.name = 'OwnerRuleImmutableError';
	}
}

export class OidcTrustRuleChangedError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;
	public readonly id: string;

	constructor(id: string) {
		super(
			'The OIDC trust rule changed. Read the current rule before retrying.'
		);
		this.id = id;
		this.name = 'OidcTrustRuleChangedError';
	}
}

export class OidcTrustRuleNotFoundError extends ServerHttpError {
	readonly status = StatusCodes.NOT_FOUND;
	public readonly id: string;

	constructor(id: string) {
		super('No such OIDC trust rule');
		this.id = id;
		this.name = 'OidcTrustRuleNotFoundError';
	}
}

export class AccessKeyRefusedError extends ServerHttpError {
	readonly status = StatusCodes.FORBIDDEN;
	public readonly problem: AccessKeyRefusalProblem;

	constructor(problem: AccessKeyRefusalProblem) {
		super(`The caller may not create this access key: ${problem}`);
		this.problem = problem;
		this.name = 'AccessKeyRefusedError';
	}
}

function accessKeyLimitMessage(limit: AccessKeyLimit, maximum: number): string {
	switch (limit) {
		case 'depth': {
			return `A chain of access keys can be at most ${String(maximum)} keys long. Create the key from a key higher in the chain or from a sign-in session.`;
		}
		case 'origin': {
			return `This sign-in session, or this subject's keys without a session, already has ${String(maximum)} unexpired access keys. Delete keys that are no longer needed, or sign in again to start a new session.`;
		}
		case 'tenant': {
			return `The tenant already has ${String(maximum)} access keys. Delete keys that are no longer needed. Expired keys count until collection deletes them.`;
		}
	}
}

export class AccessKeyLimitError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;
	public readonly limit: AccessKeyLimit;
	public readonly maximum: number;

	constructor(limit: AccessKeyLimit, maximum: number) {
		super(accessKeyLimitMessage(limit, maximum));
		this.limit = limit;
		this.maximum = maximum;
		this.name = 'AccessKeyLimitError';
	}
}

export class AccessKeyExpiryPastError extends ServerHttpError {
	readonly status = StatusCodes.BAD_REQUEST;

	constructor() {
		super('The requested expiry of the access key is not in the future');
		this.name = 'AccessKeyExpiryPastError';
	}
}

export class UnauthenticatedError extends ServerHttpError {
	readonly status = StatusCodes.UNAUTHORIZED;

	constructor() {
		super('Unauthorised');
		this.name = 'UnauthenticatedError';
	}
}

export class InvalidAccessTokenError extends UnauthenticatedError {
	constructor() {
		super();
		this.name = 'InvalidAccessTokenError';
	}
}

export class InsufficientScopeError extends ServerHttpError {
	readonly status = StatusCodes.FORBIDDEN;

	constructor() {
		super('Forbidden');
		this.name = 'InsufficientScopeError';
	}
}

/**
A browser sent an admin API request or a commit upgrade from another site.
A browser can add credentials that it has cached for the deployment to such
a request, so the server refuses it.
*/
export class CrossSiteRequestError extends ServerHttpError {
	readonly status = StatusCodes.FORBIDDEN;

	constructor() {
		super('cupboard refuses admin API requests from another site.');
		this.name = 'CrossSiteRequestError';
	}
}

/**
The body of an admin API request has a media type other than
`application/json`.
*/
export class UnsupportedRequestMediaTypeError extends ServerHttpError {
	readonly status = StatusCodes.UNSUPPORTED_MEDIA_TYPE;

	constructor() {
		super('Send the request body as application/json.');
		this.name = 'UnsupportedRequestMediaTypeError';
	}
}

/**
The request has more than one `Authorization` header. The Fetch API joins
them with a comma, which neither a Bearer nor a Basic credential contains.
*/
export class AmbiguousAuthorizationError extends ServerHttpError {
	readonly status = StatusCodes.BAD_REQUEST;

	constructor() {
		super('Send one Authorization header.');
		this.name = 'AmbiguousAuthorizationError';
	}
}

export class RootNotPermittedError extends ServerHttpError {
	readonly status = StatusCodes.FORBIDDEN;
	public readonly rootName: RootName;

	constructor(rootName: RootName) {
		super('Token is not permitted to set this root');
		this.rootName = rootName;
		this.name = 'RootNotPermittedError';
	}
}

export class RootTargetsUnavailableError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;
	public readonly rootName: RootName;
	public readonly targets: readonly StorePathString[];

	constructor(rootName: RootName, targets: readonly StorePathString[]) {
		super(
			`The cache does not serve ${String(targets.length)} ${targets.length === 1 ? 'target' : 'targets'}, so the root cannot be set.`
		);
		this.rootName = rootName;
		this.targets = targets;
		this.name = 'RootTargetsUnavailableError';
	}
}

// A binary cache serves the store directory advertised by `nix-cache-info`. The
// directory contributes to the store-path hash, so a path from another store has
// a different identity and cannot be substituted from this cache. Upload and
// root routes reject such paths before processing them.
export class StorePathNotServedError extends ServerHttpError {
	readonly status = StatusCodes.BAD_REQUEST;
	public readonly storePath: StorePathString;
	public readonly storeDirectory: string;
	public readonly servedStoreDirectory: StoreDirectory;

	constructor(
		storePath: StorePathString,
		storeDirectory: string,
		servedStoreDirectory: StoreDirectory
	) {
		super(
			`Store path is in '${storeDirectory}', but this cache serves '${servedStoreDirectory}'`
		);
		this.storePath = storePath;
		this.storeDirectory = storeDirectory;
		this.servedStoreDirectory = servedStoreDirectory;
		this.name = 'StorePathNotServedError';
	}
}

export type OAuthErrorCode =
	| 'invalid_request'
	| 'invalid_grant'
	| 'invalid_authorization_details'
	| 'unsupported_grant_type'
	| 'unsupported_token_type'
	| 'temporarily_unavailable';

/**
An OAuth 2.0 error (RFC 6749 §5.2). The JSON response uses the error code and
message as `error` and `error_description`, and is sent with `no-store`. A
concrete error can also include `problem`, which refines the RFC code, and a
structured `detail` describing that problem.
*/
export abstract class OAuthError extends ServerHttpError {
	abstract readonly error: OAuthErrorCode;
	readonly problem?: string;
	readonly detail?: Readonly<Record<string, string>>;
}

export class InsecureTransportError extends OAuthError {
	readonly status = StatusCodes.FORBIDDEN;
	readonly error = 'invalid_request';
	readonly problem = 'insecure-transport';

	constructor() {
		super('cupboard accepts only HTTPS requests. Use an https:// URL.');
		this.name = 'InsecureTransportError';
	}
}

export abstract class InvalidRequestError extends OAuthError {
	readonly status = StatusCodes.BAD_REQUEST;
	readonly error = 'invalid_request';
}

/**
A deployment claim with a GitHub Actions ID token. The claim would store a
control trust rule that has the wildcard grant and requires only the `sub`
claim, which contains at most the repository's name.
*/
export class SignupIssuerUnsupportedError extends InvalidRequestError {
	readonly problem = 'signup-issuer-unsupported';

	constructor() {
		super(
			"The deployment's administrator must be a person who signs in with the CLI, not a GitHub Actions workflow"
		);
		this.name = 'SignupIssuerUnsupportedError';
	}
}

export class SubjectTokenRequiredError extends InvalidRequestError {
	readonly problem = 'subject-token-required';

	constructor() {
		super('subject_token is required');
		this.name = 'SubjectTokenRequiredError';
	}
}

export class UnsupportedSubjectTokenTypeError extends InvalidRequestError {
	readonly problem = 'unsupported-subject-token-type';
	public readonly subjectTokenType: string;

	constructor(subjectTokenType: string) {
		super(`Unsupported subject_token_type: ${subjectTokenType}`);
		this.subjectTokenType = subjectTokenType;
		this.name = 'UnsupportedSubjectTokenTypeError';
	}
}

export class RefreshCredentialSizeLimitError extends InvalidRequestError {
	readonly problem = 'refresh-credential-size-limit';

	constructor() {
		super('Refresh credential exceeds the 65536-byte limit');
		this.name = 'RefreshCredentialSizeLimitError';
	}
}

export class RefreshTokenRequiredError extends InvalidRequestError {
	readonly problem = 'refresh-token-required';

	constructor() {
		super('refresh_token is required');
		this.name = 'RefreshTokenRequiredError';
	}
}

export class TokenRequestBodyInvalidError extends InvalidRequestError {
	readonly problem = 'schema-mismatch';
	public readonly cause: z.ZodError;

	constructor(cause: z.ZodError) {
		super(z.prettifyError(cause));
		this.cause = cause;
		this.name = 'TokenRequestBodyInvalidError';
	}
}

export class TokenRequestBodyTooLargeError extends OAuthError {
	readonly status = StatusCodes.REQUEST_TOO_LONG;
	readonly error = 'invalid_request';
	readonly problem = 'request-body-too-large';

	constructor() {
		super(
			'Form body exceeds 131072 bytes, or Content-Length declares more than 131072 bytes'
		);
		this.name = 'TokenRequestBodyTooLargeError';
	}
}

/**
RFC 6749 defines `temporarily_unavailable` for an overloaded authorization
endpoint. Here it reports a temporary rate-limit refusal at the token, signup
and revocation endpoints. RFC 8628 restricts `slow_down` to device-flow
polling; a client that receives it adds five seconds to its polling interval.
*/
export class TokenRateLimitedError extends OAuthError {
	readonly status = StatusCodes.TOO_MANY_REQUESTS;
	readonly error = 'temporarily_unavailable';
	readonly problem = 'rate-limited';
	override readonly retryAfterSeconds = tokenRateLimit.periodSeconds;

	constructor() {
		super(
			`Too many requests from this address. Retry after ${String(tokenRateLimit.periodSeconds)} seconds.`
		);
		this.name = 'TokenRateLimitedError';
	}
}

/**
A rule without wildcard authority must receive explicit
`authorization_details`. Wildcard-permitting interactive rules may omit the
field and receive their full permitted authority.
*/
export class AuthorizationDetailsRequiredError extends InvalidRequestError {
	readonly problem = 'authorization-details-required';

	constructor() {
		super('authorization_details is required for this trust rule');
		this.name = 'AuthorizationDetailsRequiredError';
	}
}

/**
`invalid_authorization_details` (RFC 9396 §5): a requested grant was empty,
malformed, or not permitted by the matching trust rule. The request is refused
in full, so a client never silently receives less than it asked for.
*/
export class InvalidAuthorizationDetailsError extends OAuthError {
	readonly status = StatusCodes.BAD_REQUEST;
	readonly error = 'invalid_authorization_details';
	readonly problem: string;

	constructor(problem: string) {
		super('The requested authorization_details are not permitted');
		this.problem = problem;
		this.name = 'InvalidAuthorizationDetailsError';
	}
}

export class InvalidReadResourcesError extends InvalidRequestError {
	readonly problem = 'invalid-read-resources';

	constructor() {
		super(
			'read_resources must contain one to sixteen distinct cache or view resources, including at most one reuse view.'
		);
		this.name = 'InvalidReadResourcesError';
	}
}

export class ReadResourcesNotPermittedError extends OAuthError {
	readonly status = StatusCodes.BAD_REQUEST;
	readonly error = 'invalid_authorization_details';
	readonly problem = 'read-resources-not-permitted';
	override readonly detail: Readonly<Record<string, string>>;

	constructor(uncovered: readonly AuthorizationDetail[]) {
		const advice = uncovered.flatMap((resource) => {
			if (resource.type === 'cupboard_cache') {
				const cache =
					resource.cache.kind === 'default'
						? 'the default cache'
						: `cache '${resource.cache.name}'`;
				return `Add ${resource.actions.join(', ')} for ${cache}.`;
			}
			if (resource.type === 'cupboard_view') {
				return `Add ${resource.actions.join(', ')} for reuse view '${resource.view}'.`;
			}
			return [];
		});
		super(
			[
				'The matching trust rules do not permit the requested read_resources.',
				...advice
			].join(' ')
		);
		this.name = 'ReadResourcesNotPermittedError';
		this.detail = { read_resources: JSON.stringify(uncovered) };
	}
}

export abstract class InvalidGrantError extends OAuthError {
	readonly status = StatusCodes.BAD_REQUEST;
	readonly error = 'invalid_grant';
}

export class PlanArchiveIssuerUnsupportedError extends InvalidGrantError {
	readonly problem = 'plan-archive-issuer-unsupported';
	constructor() {
		super(
			'Plan archives require a GitHub Actions OIDC issuer on githubusercontent.com or GHE.com'
		);
		this.name = 'PlanArchiveIssuerUnsupportedError';
	}
}

export class InvalidPlanArchiveTicketError extends InvalidGrantError {
	readonly problem = invalidPlanArchiveTicketProblem;

	constructor() {
		super('Plan archive ticket is invalid or expired for this workflow run');
		this.name = 'InvalidPlanArchiveTicketError';
	}
}

/**
A presented refresh token was unknown, mismatched, expired, or tied to a
retired rule. Every refresh failure raises this single error with one
message, so a probe cannot tell which part was wrong.
*/
export class StaleRefreshTokenError extends InvalidGrantError {
	readonly problem = 'stale-refresh-token';

	constructor() {
		super('Refresh token is invalid or expired');
		this.name = 'StaleRefreshTokenError';
	}
}

/**
A presented refresh token authenticated, but another request had already used
it after the retry grace. The server has ended the session. The presenter
already has a token of the family, so the distinct problem reveals nothing
about other sessions.
*/
export class RefreshTokenReplayedError extends InvalidGrantError {
	readonly problem = refreshTokenReplayedProblem;

	constructor() {
		super('Refresh token was already used; the session has ended');
		this.name = 'RefreshTokenReplayedError';
	}
}

/**
The token request includes binding parameters, but they do not bind the
subject token to this server.
*/
export class SubjectTokenUnboundError extends InvalidGrantError {
	readonly problem = subjectBindingProblems.unbound;

	constructor() {
		super('Subject token is not bound to this server');
		this.name = 'SubjectTokenUnboundError';
	}
}

/**
The server has already accepted this nonce-bound subject token.
*/
export class SubjectTokenReplayedError extends InvalidGrantError {
	readonly problem = subjectBindingProblems.replayed;

	constructor() {
		super('Subject token has already been used');
		this.name = 'SubjectTokenReplayedError';
	}
}

/**
The token request includes binding parameters, and the subject token was
issued longer ago than a nonce-bound token may be.
*/
export class SubjectTokenTooOldError extends InvalidGrantError {
	readonly problem = subjectBindingProblems.tooOld;

	constructor() {
		super('Subject token is too old for a nonce-bound exchange');
		this.name = 'SubjectTokenTooOldError';
	}
}

export abstract class SubjectTokenInvalidError extends InvalidRequestError {
	readonly problem = subjectTokenProblems.invalid;
}

export class SubjectTokenNotJwtError extends SubjectTokenInvalidError {
	constructor() {
		super('Subject token is not a JWT');
		this.name = 'SubjectTokenNotJwtError';
	}
}

export class SubjectTokenVerificationFailedError extends SubjectTokenInvalidError {
	constructor() {
		super('Subject token failed verification');
		this.name = 'SubjectTokenVerificationFailedError';
	}
}

export class SubjectTokenSubjectMissingError extends SubjectTokenInvalidError {
	constructor() {
		super('Subject token has no subject');
		this.name = 'SubjectTokenSubjectMissingError';
	}
}

export class SubjectTokenIssuerInvalidError extends SubjectTokenInvalidError {
	constructor() {
		super(
			'Subject token issuer must be an HTTPS URL, or loopback HTTP in local development, without a query or fragment'
		);
		this.name = 'SubjectTokenIssuerInvalidError';
	}
}

export class SubjectTokenAudienceInvalidError extends SubjectTokenInvalidError {
	constructor() {
		super('Subject token must contain exactly one audience');
		this.name = 'SubjectTokenAudienceInvalidError';
	}
}

export abstract class SubjectTokenUntrustedError extends InvalidRequestError {
	override readonly problem: SubjectTokenProblem =
		subjectTokenProblems.untrusted;
}

export class TenantSubjectTokenUntrustedError extends SubjectTokenUntrustedError {
	constructor() {
		super('No trust rule matches the subject token');
		this.name = 'TenantSubjectTokenUntrustedError';
	}
}

/**
The token matched a rule's repository pins but failed another configured
claim. This error is used only after the token's signature has been verified
against that rule's issuer. The detailed diagnostic is therefore disclosed
only to a repository that the rule already pins; every other caller receives
{@link TenantSubjectTokenUntrustedError}.
*/
export class TenantSubjectTokenClaimMismatchError extends SubjectTokenUntrustedError {
	override readonly problem = subjectTokenProblems.claimMismatch;
	override readonly detail: Readonly<Record<string, string>>;

	constructor(ruleId: string, mismatch: ClaimMismatch) {
		super(
			`Trust rule ${ruleId} does not match the subject token's ${mismatch.claim} claim`
		);
		this.name = 'TenantSubjectTokenClaimMismatchError';
		this.detail = {
			rule: ruleId,
			claim: mismatch.claim,
			expected: mismatch.expected,
			...(mismatch.presented !== undefined && { presented: mismatch.presented })
		};
	}
}

export class ControlSubjectTokenUntrustedError extends SubjectTokenUntrustedError {
	constructor() {
		super('No control trust rule matches the subject token');
		this.name = 'ControlSubjectTokenUntrustedError';
	}
}

export class UnsupportedGrantTypeError extends OAuthError {
	readonly status = StatusCodes.BAD_REQUEST;
	readonly error = 'unsupported_grant_type';
	public readonly grantType: string;

	constructor(grantType: string) {
		super(`Unsupported grant type: ${grantType}`);
		this.grantType = grantType;
		this.name = 'UnsupportedGrantTypeError';
	}
}

export class UnsupportedTokenTypeError extends OAuthError {
	readonly status = StatusCodes.BAD_REQUEST;
	readonly error = 'unsupported_token_type';

	constructor() {
		super('Only refresh tokens can be revoked');
		this.name = 'UnsupportedTokenTypeError';
	}
}

// Failure to retrieve the issuer metadata or signing keys is transient. Return
// a retryable 503 rather than the permanent `invalid_grant` used for a bad
// token.
export class IssuerUnavailableError extends ServerHttpError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	override readonly retryAfterSeconds = 5;
	public readonly issuer: OidcIssuer;

	constructor(issuer: OidcIssuer, options: { readonly cause: unknown }) {
		super(
			`Could not retrieve metadata or signing keys for issuer ${issuer}`,
			options
		);
		this.issuer = issuer;
		this.name = 'IssuerUnavailableError';
	}
}

export class StoredUploadMetadataInvalidError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly uploadId: UploadId;
	public readonly cause: Error;

	constructor(uploadId: UploadId, cause: Error) {
		super('Stored upload metadata is invalid');
		this.uploadId = uploadId;
		this.cause = cause;
		this.name = 'StoredUploadMetadataInvalidError';
	}
}

export class StoredOidcTrustInvalidError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly id: string;
	public readonly cause: Error;

	constructor(id: string, cause: Error) {
		super('Stored OIDC trust rule is invalid');
		this.id = id;
		this.cause = cause;
		this.name = 'StoredOidcTrustInvalidError';
	}
}

export class StoredReuseViewSelectorInvalidError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly view: string;

	constructor(view: string) {
		super('Stored reuse-view selector is invalid');
		this.view = view;
		this.name = 'StoredReuseViewSelectorInvalidError';
	}
}

/**
A collection scan cannot run because a write-barrier trigger is missing.
*/
export class GarbageCollectionBarrierMissingError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly missingTriggers: readonly string[];

	constructor(missingTriggers: readonly string[]) {
		super('The garbage-collection write barrier is incomplete');
		this.missingTriggers = missingTriggers;
		this.name = 'GarbageCollectionBarrierMissingError';
	}
}

export class MarkEdgesIncompleteError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly storePathHash: StorePathHash;
	public readonly expected: number;
	public readonly read: number;

	constructor(storePathHash: StorePathHash, expected: number, read: number) {
		super(
			'Garbage collection read a different number of narinfo edges than it requested'
		);
		this.storePathHash = storePathHash;
		this.expected = expected;
		this.read = read;
		this.name = 'MarkEdgesIncompleteError';
	}
}

export class StoredReferencesInvalidError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly storePathHash: StorePathHash;
	public readonly cause: Error;

	constructor(storePathHash: StorePathHash, cause: Error) {
		super('Stored narinfo references are invalid');
		this.storePathHash = storePathHash;
		this.cause = cause;
		this.name = 'StoredReferencesInvalidError';
	}
}

export class StoredNarInfoRowInvalidError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly cause: Error;

	constructor(cause: Error) {
		super('A stored narinfo row is invalid');
		this.cause = cause;
		this.name = 'StoredNarInfoRowInvalidError';
	}
}

export class StoredReferencesJsonMalformedError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly storePathHash: StorePathHash;

	constructor(storePathHash: StorePathHash) {
		super('Stored narinfo references are malformed JSON');
		this.storePathHash = storePathHash;
		this.name = 'StoredReferencesJsonMalformedError';
	}
}

export class StoredReferencesNotArrayError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly storePathHash: StorePathHash;

	constructor(storePathHash: StorePathHash) {
		super('Stored narinfo references are not an array');
		this.storePathHash = storePathHash;
		this.name = 'StoredReferencesNotArrayError';
	}
}

export class StoredBuildInputsInvalidError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly storePathHash: StorePathHash;
	public readonly cause: Error;

	constructor(storePathHash: StorePathHash, cause: Error) {
		super('Stored narinfo build inputs are invalid');
		this.storePathHash = storePathHash;
		this.cause = cause;
		this.name = 'StoredBuildInputsInvalidError';
	}
}

export class StoredBuildInputsJsonMalformedError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly storePathHash: StorePathHash;

	constructor(storePathHash: StorePathHash) {
		super('Stored narinfo build inputs are malformed JSON');
		this.storePathHash = storePathHash;
		this.name = 'StoredBuildInputsJsonMalformedError';
	}
}

export class StoredBuildInputsNotArrayError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly storePathHash: StorePathHash;

	constructor(storePathHash: StorePathHash) {
		super('Stored narinfo build inputs are not an array');
		this.storePathHash = storePathHash;
		this.name = 'StoredBuildInputsNotArrayError';
	}
}

export class StoredSignaturesInvalidError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly storePathHash: StorePathHash;
	public readonly cause: Error;

	constructor(storePathHash: StorePathHash, cause: Error) {
		super('Stored narinfo signatures are invalid');
		this.storePathHash = storePathHash;
		this.cause = cause;
		this.name = 'StoredSignaturesInvalidError';
	}
}

export class BinaryFuseFilterInvalidError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;

	constructor() {
		super('Binary fuse filter is invalid');
		this.name = 'BinaryFuseFilterInvalidError';
	}
}

export class BinaryFuseConstructionFailedError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;

	constructor() {
		super('Binary fuse construction failed for every seed');
		this.name = 'BinaryFuseConstructionFailedError';
	}
}

export class BinaryFuseConstructionIndexOutOfBoundsError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;

	constructor() {
		super('Binary fuse construction index is out of bounds');
		this.name = 'BinaryFuseConstructionIndexOutOfBoundsError';
	}
}

export type R2PresignBindingName =
	| 'R2_ACCOUNT_ID'
	| 'R2_ACCESS_KEY_ID'
	| 'R2_BUCKET_NAME'
	| 'R2_SECRET_ACCESS_KEY';

export class R2PresignConfigurationMissingError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;
	public readonly missingBindings: readonly R2PresignBindingName[];

	constructor(missingBindings: readonly R2PresignBindingName[]) {
		super('R2 presign configuration is incomplete');
		this.missingBindings = missingBindings;
		this.name = 'R2PresignConfigurationMissingError';
	}
}

export class PushIdSigningKeyMissingError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;

	constructor() {
		super('PUSH_ID_SIGNING_KEY is not configured');
		this.name = 'PushIdSigningKeyMissingError';
	}
}

export class InvalidPushIdError extends ServerHttpError {
	readonly status = StatusCodes.FORBIDDEN;

	constructor() {
		super('Push ID is not recognised');
		this.name = 'InvalidPushIdError';
	}
}

export class UploadNotFoundError extends ServerHttpError {
	readonly status = StatusCodes.NOT_FOUND;
	public readonly uploadId: UploadId;

	constructor(uploadId: UploadId) {
		super('Upload not found');
		this.uploadId = uploadId;
		this.name = 'UploadNotFoundError';
	}
}

export class UploadExpiredError extends ServerHttpError {
	readonly status = StatusCodes.NOT_FOUND;
	public readonly uploadId: UploadId;

	constructor(uploadId: UploadId) {
		super('Upload expired');
		this.uploadId = uploadId;
		this.name = 'UploadExpiredError';
	}
}

export class BlobDeclarationConflictError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;
	public readonly uploadId: UploadId;

	constructor(uploadId: UploadId) {
		super(
			'The commit declared a different file hash or size from an earlier commit of the same upload.'
		);
		this.uploadId = uploadId;
		this.name = 'BlobDeclarationConflictError';
	}
}

export class UploadCacheMismatchError extends ServerHttpError {
	readonly status = StatusCodes.BAD_REQUEST;
	public readonly uploadId: UploadId;
	public readonly negotiatedCache: CacheScope;
	public readonly requestedCache: CacheScope;

	constructor(
		uploadId: UploadId,
		negotiatedCache: CacheScope,
		requestedCache: CacheScope
	) {
		super(
			'The request tried to commit the upload to a different cache from the one used during negotiation.'
		);
		this.uploadId = uploadId;
		this.negotiatedCache = negotiatedCache;
		this.requestedCache = requestedCache;
		this.name = 'UploadCacheMismatchError';
	}
}

export class UploadedObjectNotFoundError extends ServerHttpError {
	// Use 404 when staging bytes disappear before commit or a reusable blob
	// disappears after negotiation. The push client already renegotiates an
	// upload when commit returns this status.
	readonly status = StatusCodes.NOT_FOUND;
	public readonly r2Key: R2ObjectKey;

	constructor(r2Key: R2ObjectKey) {
		super('Uploaded object not found');
		this.r2Key = r2Key;
		this.name = 'UploadedObjectNotFoundError';
	}
}

/**
R2 refused to copy a staging object to its canonical key because the bytes
did not match the file hash that verification computed. The staging object
changed after verification read it, so the verified bytes no longer exist.
*/
export class StagedObjectDigestMismatchError extends Error {
	public readonly stagingKey: R2ObjectKey;
	constructor(
		stagingKey: R2ObjectKey,
		options: { readonly cause?: unknown } = {}
	) {
		super('Staged object does not match its verified file hash', options);
		this.stagingKey = stagingKey;
		this.name = 'StagedObjectDigestMismatchError';
	}
}

/**
Verification reads a stored object in several R2 gets, and a later read did
not match the first get. A later get found a different object under the key
(`etag-changed`) or no object (`deleted`), or a body ended before it reached
the object's size (`truncated`). The next verification pass reads the object
again.
*/
export class StoredObjectInconsistentError extends Error {
	public readonly r2Key: R2ObjectKey;
	public readonly offset: number;
	public readonly reason: 'etag-changed' | 'deleted' | 'truncated';
	constructor(
		r2Key: R2ObjectKey,
		offset: number,
		reason: 'etag-changed' | 'deleted' | 'truncated'
	) {
		super("A stored object's bytes did not match its first read");
		this.r2Key = r2Key;
		this.offset = offset;
		this.reason = reason;
		this.name = 'StoredObjectInconsistentError';
	}
}

export class TenantAdmissionUnavailableError extends ServerHttpError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	override readonly retryAfterSeconds = 5;
	public readonly cause: unknown;

	constructor(cause: unknown) {
		super('Tenant admission is temporarily unavailable');
		this.cause = cause;
		this.name = 'TenantAdmissionUnavailableError';
	}
}

/**
A tenant creation wrote the tenant's row, configured its object and wrote its
marker, but could not write the membership filter or delete it. The stored
filter can still exclude the tenant, and admission then refuses every request
to it. The create is idempotent for an identical request, so repeating that
request publishes the filter. A redeploy also publishes it, because the deploy
rebuilds the membership of every tenant.
*/
export class TenantMembershipUnpublishedError extends ServerHttpError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	override readonly retryAfterSeconds = 5;
	public readonly cause: unknown;
	public readonly tenant: TenantId;

	constructor(tenant: TenantId, cause: unknown) {
		super(
			`Tenant ${tenant} was created, but the membership filter could not be published. Repeat the identical create request, or run \`cupboard deploy\` again to publish it`
		);
		this.tenant = tenant;
		this.cause = cause;
		this.name = 'TenantMembershipUnpublishedError';
	}
}

export class DatabaseOverloadedError extends ServerHttpError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	override readonly retryAfterSeconds = 5;
	public readonly cause: unknown;

	constructor(cause: unknown) {
		super('Database is temporarily overloaded');
		this.cause = cause;
		this.name = 'DatabaseOverloadedError';
	}
}

// An authoritative shared-fact read behind a serve kept failing. Reporting the
// path as a miss would tell the client that the path does not exist and send it
// off to build the path locally, so the serve refuses retryably instead.
export class SharedFactsUnavailableError extends ServerHttpError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	override readonly retryAfterSeconds = 5;
	public readonly cause: unknown;

	constructor(cause: unknown) {
		super('Cache facts are temporarily unavailable');
		this.cause = cause;
		this.name = 'SharedFactsUnavailableError';
	}
}

// Cloudflare marks some runtime faults as retryable when an overload or Durable
// Object reset interrupts a request. The same classification can occur outside
// a tenant route, so the diagnostic refers to the service rather than a tenant.
export class TenantDispatchInterruptedError extends ServerHttpError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	override readonly retryAfterSeconds = 5;
	public readonly cause: unknown;

	constructor(cause: unknown) {
		super('The service was temporarily unavailable');
		this.cause = cause;
		this.name = 'TenantDispatchInterruptedError';
	}
}

// A storage subrequest to R2, D1, or the Cache API exceeded its deadline. The
// caller stops waiting and returns a retryable refusal. Without this deadline, a
// stalled call can keep the Durable Object's input gate until the runtime resets
// the object at the approximately 30-second `blockConcurrencyWhile` limit. That
// reset fails every concurrent request. The abandoned call is idempotent, so a
// client can retry safely. `subrequest` identifies the timed-out operation for
// observability. `abandoned` resolves when the call finishes and is absent when
// the call never started.
export class SubrequestTimeoutError extends ServerHttpError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	override readonly retryAfterSeconds = 5;
	public readonly subrequest: string;
	public readonly abandoned?: Promise<void>;

	constructor(subrequest: string, abandoned?: Promise<void>) {
		super('A storage subrequest timed out');
		this.subrequest = subrequest;
		this.abandoned = abandoned;
		this.name = 'SubrequestTimeoutError';
	}
}

// The error that ends a response body whose deadline passed. The stream that
// failed the body has logged `response body deadline passed` with the status,
// so `warnOfServerFault` logs nothing for this error or for an error that
// wraps it. It keeps the name and the status of {@link SubrequestTimeoutError}.
export class ResponseBodyDeadlineError extends SubrequestTimeoutError {
	constructor(timeout: SubrequestTimeoutError) {
		super(timeout.subrequest, timeout.abandoned);
	}
}

// A fetch on the tenant Worker's service binding ran outside a scope that
// specifies its read and deadline. The wrapper refuses it, so every read that
// reaches the tenant Worker has the deadline chosen by its route.
export class TenantWorkerReadUnspecifiedError extends Error {
	constructor() {
		super(
			'A fetch on the tenant Worker binding must run within withinTenantWorkerRead'
		);
		this.name = 'TenantWorkerReadUnspecifiedError';
	}
}

// A Worker forwarded a read to the tenant object or to the tenant Worker, and
// the response headers did not arrive within the read's deadline. The read is
// replay-safe, so the refusal is retryable like any timed-out read.
export class ForwardedReadTimeoutError extends SubrequestTimeoutError {
	constructor(subrequest: string) {
		super(subrequest);
		this.message = 'The tenant did not answer the read in time';
		this.name = 'ForwardedReadTimeoutError';
	}
}

// The tenant object did not return the response headers of a forwarded write
// or admin request within the deadline. The object can still complete the
// request, so the outcome is unknown and the response has no `Retry-After`.
// A client retries a 504 only for a procedure that is safe to replay.
export class TenantObjectTimeoutError extends ServerHttpError {
	readonly status = StatusCodes.GATEWAY_TIMEOUT;

	constructor() {
		super('The tenant did not respond in time');
		this.name = 'TenantObjectTimeoutError';
	}
}

export class R2ReadUnavailableError extends ServerHttpError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	override readonly retryAfterSeconds = 5;
	public readonly cause: unknown;

	constructor(cause: unknown) {
		super('R2 get was temporarily unavailable');
		this.cause = cause;
		this.name = 'R2ReadUnavailableError';
	}
}

export class R2UnavailableError extends ServerHttpError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	override readonly retryAfterSeconds = 5;
	public readonly cause: unknown;

	constructor(cause: unknown) {
		super('R2 was temporarily unavailable');
		this.cause = cause;
		this.name = 'R2UnavailableError';
	}
}

export class AttestationUploadNotFoundError extends ServerHttpError {
	readonly status = StatusCodes.NOT_FOUND;
	public readonly uploadId: UploadId;

	constructor(uploadId: UploadId) {
		super('Attestation upload not found');
		this.uploadId = uploadId;
		this.name = 'AttestationUploadNotFoundError';
	}
}

export class AttestationUploadExpiredError extends ServerHttpError {
	readonly status = StatusCodes.NOT_FOUND;
	public readonly uploadId: UploadId;

	constructor(uploadId: UploadId) {
		super('Attestation upload expired');
		this.uploadId = uploadId;
		this.name = 'AttestationUploadExpiredError';
	}
}

export class AttestationUploadCacheMismatchError extends ServerHttpError {
	readonly status = StatusCodes.BAD_REQUEST;
	public readonly uploadId: UploadId;
	public readonly negotiatedCache: CacheScope;
	public readonly requestedCache: CacheScope;

	constructor(
		uploadId: UploadId,
		negotiatedCache: CacheScope,
		requestedCache: CacheScope
	) {
		super(
			'The request tried to attach the attestation to a different cache from the one used during negotiation.'
		);
		this.uploadId = uploadId;
		this.negotiatedCache = negotiatedCache;
		this.requestedCache = requestedCache;
		this.name = 'AttestationUploadCacheMismatchError';
	}
}

export class AttestationPathNotFoundError extends ServerHttpError {
	readonly status = StatusCodes.NOT_FOUND;
	public readonly storePathHash: StorePathHash;

	constructor(storePathHash: StorePathHash) {
		super('Committed store path not found');
		this.storePathHash = storePathHash;
		this.name = 'AttestationPathNotFoundError';
	}
}

export class AttestationInheritanceSourceChangedError extends ServerHttpError {
	readonly status = StatusCodes.SERVICE_UNAVAILABLE;
	override readonly retryAfterSeconds = 1;
	public readonly digest: Sha256HexDigest;

	constructor(digest: Sha256HexDigest) {
		super(
			'The attestation object changed during inheritance. Retry inheritance.'
		);
		this.digest = digest;
		this.name = 'AttestationInheritanceSourceChangedError';
	}
}

/**
`reserveReferenceAndCharge` received reservation reads that were made for a
different attestation reference.
*/
export class ReservationChecksMismatchError extends Error {
	constructor() {
		super(
			'The reservation reads were made for a different attestation reference'
		);
		this.name = 'ReservationChecksMismatchError';
	}
}

export class AttestationBundleInvalidError extends ServerHttpError {
	readonly status = StatusCodes.UNPROCESSABLE_ENTITY;

	constructor(message = 'Attestation bundle is not a supported DSSE bundle') {
		super(message);
		this.name = 'AttestationBundleInvalidError';
	}
}

export class AttestationBundleTooLargeError extends ServerHttpError {
	readonly status = StatusCodes.REQUEST_TOO_LONG;
	public readonly size: number;
	public readonly maxSize: number;

	constructor(size: number, maxSize: number) {
		super('Attestation bundle is too large');
		this.size = size;
		this.maxSize = maxSize;
		this.name = 'AttestationBundleTooLargeError';
	}
}

export class AttestationSubjectMismatchError extends ServerHttpError {
	readonly status = StatusCodes.UNPROCESSABLE_ENTITY;
	public readonly expectedNarHash: string;
	public readonly subjectDigest: string;
	public readonly expectedSubjectName?: string;

	constructor(
		expectedNarHash: string,
		subjectDigest: string,
		expectedSubjectName?: string
	) {
		super(
			expectedSubjectName === undefined
				? 'Attestation subject digest does not match the committed NAR'
				: `Attestation bundle has no subject for ${expectedSubjectName} with the committed NAR hash`
		);
		this.expectedNarHash = expectedNarHash;
		this.subjectDigest = subjectDigest;
		this.expectedSubjectName = expectedSubjectName;
		this.name = 'AttestationSubjectMismatchError';
	}
}

export class AttestationDigestMismatchError extends ServerHttpError {
	readonly status = StatusCodes.UNPROCESSABLE_ENTITY;
	public readonly expectedDigest: string;
	public readonly actualDigest: string;

	constructor(expectedDigest: string, actualDigest: string) {
		super('Attestation bundle digest does not match the negotiated digest');
		this.expectedDigest = expectedDigest;
		this.actualDigest = actualDigest;
		this.name = 'AttestationDigestMismatchError';
	}
}

export class UploadedObjectSizeMismatchError extends ServerHttpError {
	readonly status = StatusCodes.BAD_REQUEST;
	public readonly r2Key: R2ObjectKey;
	public readonly expectedSize: number;
	public readonly actualSize: number;

	constructor(r2Key: R2ObjectKey, expectedSize: number, actualSize: number) {
		super('Uploaded object size does not match metadata');
		this.r2Key = r2Key;
		this.expectedSize = expectedSize;
		this.actualSize = actualSize;
		this.name = 'UploadedObjectSizeMismatchError';
	}
}

export class UploadedObjectChecksumMissingError extends ServerHttpError {
	readonly status = StatusCodes.BAD_REQUEST;
	public readonly r2Key: R2ObjectKey;

	constructor(r2Key: R2ObjectKey) {
		super('Uploaded object SHA-256 checksum is missing');
		this.r2Key = r2Key;
		this.name = 'UploadedObjectChecksumMissingError';
	}
}

export class UploadedObjectChecksumMismatchError extends ServerHttpError {
	readonly status = StatusCodes.BAD_REQUEST;
	public readonly r2Key: R2ObjectKey;
	public readonly expectedFileHash: NixSha256HashString;
	public readonly actualFileHash: NixSha256HashString;

	constructor(
		r2Key: R2ObjectKey,
		expectedFileHash: NixSha256HashString,
		actualFileHash: NixSha256HashString
	) {
		super('Uploaded object SHA-256 checksum does not match metadata');
		this.r2Key = r2Key;
		this.expectedFileHash = expectedFileHash;
		this.actualFileHash = actualFileHash;
		this.name = 'UploadedObjectChecksumMismatchError';
	}
}

export class NarVerificationFailedError extends ServerHttpError {
	readonly status = StatusCodes.UNPROCESSABLE_ENTITY;
	public readonly r2Key: R2ObjectKey;
	public readonly reason:
		'nar-hash-mismatch' | 'nar-size-mismatch' | 'undecodable';

	constructor(
		r2Key: R2ObjectKey,
		reason: 'nar-hash-mismatch' | 'nar-size-mismatch' | 'undecodable'
	) {
		super('Uploaded NAR does not match its declared hash or size');
		this.r2Key = r2Key;
		this.reason = reason;
		this.name = 'NarVerificationFailedError';
	}
}

export class NarTooLargeError extends ServerHttpError {
	readonly status = StatusCodes.REQUEST_TOO_LONG;
	public readonly narSize: number;
	public readonly maxNarSize: number;

	constructor(narSize: number, maxNarSize: number) {
		super('The declared NAR size exceeds the verification limit');
		this.narSize = narSize;
		this.maxNarSize = maxNarSize;
		this.name = 'NarTooLargeError';
	}
}

export class ZstdUnavailableError extends ServerHttpError {
	readonly status = StatusCodes.INTERNAL_SERVER_ERROR;

	constructor(options: { readonly cause?: unknown } = {}) {
		super('Native zstd decompression is unavailable on this runtime', options);
		this.name = 'ZstdUnavailableError';
	}
}

export class UnboundableIoError extends Error {
	public readonly member: string;
	constructor(member: string) {
		super(
			`${member} cannot be bounded; use the raw binding outside a critical section`
		);
		this.member = member;
		this.name = 'UnboundableIoError';
	}
}

/**
Returns the first instance of `errorType` in `error` or its `cause` chain.

Drizzle wraps whatever its driver callback throws in an error of its own, so
a refusal from the D1 binding reaches the caller as the cause of a query
error rather than on its own.
*/
export function causedBy<T>(
	error: unknown,
	errorType: abstract new (...parameters: never[]) => T
): T | undefined {
	let current: unknown = error;

	while (current instanceof Error) {
		if (current instanceof errorType) {
			return current;
		}

		current = current.cause;
	}

	return undefined;
}

/**
Returns the typed error that the server renders for `error`: `error`
itself when it is a `ServerHttpError`, or the `ServerHttpError` inside a
Drizzle query error. Returns undefined for any other error.

Drizzle wraps whatever the D1 binding throws, so a refusal from the bounded
binding, such as {@link SubrequestTimeoutError}, reaches the caller as the
cause of a `DrizzleQueryError`. That wrapper adds only the SQL text. Other
wrappers can give their cause a different meaning, so the search does not
look inside them.
*/
export function knownServerError(error: unknown): ServerHttpError | undefined {
	if (error instanceof ServerHttpError) {
		return error;
	}

	if (
		error instanceof DrizzleQueryError &&
		error.cause instanceof ServerHttpError
	) {
		return error.cause;
	}

	return undefined;
}

/**
Work that asks how much of the invocation's Durable Object row budget is
left but runs outside a budget scope.

Every dispatched method opens a budget. This error exposes a pass that runs
outside one, where it would otherwise size itself against a budget nothing
is debiting.
*/
export class MissingRowBudgetError extends Error {
	constructor() {
		super('This work requires an invocation row budget and none is in force');
		this.name = 'MissingRowBudgetError';
	}
}

// A unit of work sized to fit one invocation's subrequest slice did not. The
// sender derives the size from the same limits the slice applies, so this is a
// defect in that derivation, not a condition a retry can clear.
export class SubrequestSliceExceededError extends Error {
	public readonly subject: string;
	public readonly subrequests: number;
	constructor(subject: string, subrequests: number) {
		super(
			`${subject} needs ${String(subrequests)} subrequests and this invocation's slice cannot afford them`
		);
		this.subject = subject;
		this.subrequests = subrequests;
		this.name = 'SubrequestSliceExceededError';
	}
}

/**
A statement with more bound parameters than Cloudflare's SQLite accepts.
Both the D1 binding and the Durable Object's storage binding refuse such a
statement before the runtime receives it.
*/
export class StatementParameterLimitError extends Error {
	public readonly parameters: number;
	public readonly limit: number;
	constructor(parameters: number, limit: number) {
		super(
			`A statement bound ${String(parameters)} parameters and the limit is ${String(limit)}`
		);
		this.parameters = parameters;
		this.limit = limit;
		this.name = 'StatementParameterLimitError';
	}
}

/**
A single value whose serialised form is longer than the string Cloudflare's
SQLite accepts as a bound parameter. A list is split until each part fits;
one value that does not fit cannot be split any further.
*/
export class BoundValueLengthError extends Error {
	public readonly bytes: number;
	public readonly limit: number;
	constructor(bytes: number, limit: number) {
		super(
			`A bound value of ${String(bytes)} bytes exceeds the limit of ${String(limit)}`
		);
		this.bytes = bytes;
		this.limit = limit;
		this.name = 'BoundValueLengthError';
	}
}

/**
A batch builder that produced an empty batch for a non-empty chunk. Reporting
the chunk as processed would acknowledge work that was not executed.
*/
export class EmptyStatementBatchError extends Error {
	public readonly items: number;
	constructor(items: number) {
		super(
			`A D1 batch builder produced no statements for a chunk of ${String(items)} items`
		);
		this.items = items;
		this.name = 'EmptyStatementBatchError';
	}
}

export class CacheClosedError extends ServerHttpError {
	readonly status = StatusCodes.CONFLICT;
	public readonly cache: CacheScope;
	constructor(cache: CacheScope) {
		super(
			'This cache is closed. Reopen the cache before publishing or extending retention.'
		);
		this.cache = cache;
		this.name = 'CacheClosedError';
	}
}
