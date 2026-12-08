import { type Logger } from '@cupboard/logger';
import {
	accessKeyLimitErrorCode,
	accessKeyRefusedErrorCode
} from '@cupboard/protocol/access-keys';
import { buildInputsPageLimitErrorCode } from '@cupboard/protocol/build-inputs';
import {
	candidateBudgetExceededErrorCode,
	narInfoInvalidErrorCode,
	narInfoTooLargeErrorCode,
	readRequestTooLargeErrorCode,
	readScopeChangedErrorCode
} from '@cupboard/protocol/contract';
import { dependencySourcesRequiredErrorCode } from '@cupboard/protocol/dependency-status';
import { SelectorTemplateUnrepresentableError } from '@cupboard/protocol/grants';
import { rootBatchLimitErrorCode } from '@cupboard/protocol/retention';
import {
	buildInputsCapabilityRequiredErrorCode,
	cacheRemovedErrorCode,
	uploadRequestLimitErrorCode
} from '@cupboard/protocol/upload';
import { ORPCError, ValidationError } from '@orpc/server';
import { StatusCodes } from 'http-status-codes';

import { isControlDatabaseMigrationPending } from '../db/transient.ts';
import {
	AccessKeyLimitError,
	AccessKeyRefusedError,
	AttestationInfoHttpError,
	BuildInputsCapabilityRequiredError,
	BuildInputsPageLimitExceededError,
	CacheAccessMigrationPendingError,
	CacheAlreadyExistsError,
	CacheClosedError,
	CacheIdleCloseNamedOnlyError,
	CacheListingProjectionPendingError,
	CacheNotEmptyError,
	CacheRemovedDuringPushError,
	CacheRetentionMigrationPendingError,
	CacheRetentionRuleLimitExceededError,
	CacheRetirementTtlRequiredError,
	ControlDatabaseMigrationPendingError,
	DependencySourcesRequiredError,
	GithubWebhookKeyNotFoundError,
	GithubWebhookSecretUnavailableError,
	MetadataCandidateBudgetExceededError,
	MetadataNarInfoInvalidError,
	MetadataNarInfoTooLargeError,
	MetadataScopeChangedError,
	OidcTrustRepositoryPinRequiredError,
	OidcTrustRuleChangedError,
	RelayedReadRefusal,
	RootBatchLimitExceededError,
	ServerHttpError,
	SigningKeyBackfillIncompleteError,
	SigningKeyRotationAbortNotAllowedError,
	SigningKeyRotationInProgressError,
	TenantMembershipUnpublishedError,
	TenantOffboardingError,
	TenantOwnerIssuerUnsupportedError,
	TenantQuotaBelowUsageError,
	UploadRequestLimitExceededError
} from '../errors.ts';
import { serverHttpErrorHeaders } from '../http/error-response.ts';
import { type FaultOutcome } from '../http/fault-response.ts';
import { serverRefusal } from '../server-refusal.ts';

const codeByStatus: Record<number, string> = {
	[StatusCodes.BAD_REQUEST]: 'BAD_REQUEST',
	[StatusCodes.UNAUTHORIZED]: 'UNAUTHORIZED',
	[StatusCodes.FORBIDDEN]: 'FORBIDDEN',
	[StatusCodes.NOT_FOUND]: 'NOT_FOUND',
	[StatusCodes.CONFLICT]: 'CONFLICT',
	[StatusCodes.GONE]: 'GONE',
	[StatusCodes.REQUEST_TOO_LONG]: 'PAYLOAD_TOO_LARGE',
	[StatusCodes.UNSUPPORTED_MEDIA_TYPE]: 'UNSUPPORTED_MEDIA_TYPE',
	[StatusCodes.UNPROCESSABLE_ENTITY]: 'UNPROCESSABLE_CONTENT',
	[StatusCodes.INSUFFICIENT_STORAGE]: 'INSUFFICIENT_STORAGE',
	[StatusCodes.SERVICE_UNAVAILABLE]: 'SERVICE_UNAVAILABLE'
};

/**
Converts cache, signing-key, tenant-removal and tenant-quota conflicts, and an
unpublished membership after a tenant create, to the contract's typed errors.
Other `ServerHttpError` statuses in `codeByStatus` use the corresponding
generic oRPC code. An unlisted status uses `INTERNAL_SERVER_ERROR`, while the
original HTTP status and message remain unchanged.

Any other error is classified by `serverRefusal`: a typed error inside a
Drizzle query error maps as if it had been thrown on its own, a D1 overload
that is not inside a typed error becomes a `DatabaseOverloadedError` and is
logged at `warn`, and a transient R2 failure becomes an `R2UnavailableError`.
An `ORPCError` that is not an input validation failure passes through.
Unexpected errors are logged with the request logger and returned unchanged so
oRPC can mask them with its own 500 response.

`options.onOutcome` receives the {@link FaultOutcome} of the failure. The
router's `onFaultOutcome` passes it to the Hono context, where `faultResponses`
reads it. A `ServerHttpError` is `rendered`. A
`RelayedReadRefusal` is `forwarded`, because the component that produced the
refusal logs its own 5xx responses. An unexpected error is `reported`, because
this function logs it at error level. An `ORPCError` that passes through has no
outcome.
*/
export function bridgedError(
	logger: Logger,
	caught: unknown,
	options: {
		readonly responseHeaders?: Headers;
		readonly onOutcome?: (outcome: FaultOutcome) => void;
	} = {}
): unknown {
	const { responseHeaders, onOutcome } = options;
	const error = isControlDatabaseMigrationPending(caught)
		? new ControlDatabaseMigrationPendingError()
		: caught instanceof ORPCError
			? caught
			: (serverRefusal(logger, caught) ?? caught);

	if (error instanceof RelayedReadRefusal) {
		onOutcome?.({ kind: 'forwarded' });
	} else if (error instanceof ServerHttpError) {
		onOutcome?.({ kind: 'rendered', error });
	}

	if (responseHeaders !== undefined && error instanceof ServerHttpError) {
		for (const [name, value] of serverHttpErrorHeaders(error)) {
			responseHeaders.set(name, value);
		}
	}

	if (error instanceof AccessKeyLimitError) {
		return new ORPCError(accessKeyLimitErrorCode, {
			defined: true,
			status: error.status,
			message: error.message,
			data: { limit: error.limit, maximum: error.maximum }
		});
	}

	if (error instanceof AccessKeyRefusedError) {
		return new ORPCError(accessKeyRefusedErrorCode, {
			defined: true,
			status: error.status,
			message: error.message,
			data: { problem: error.problem }
		});
	}

	if (error instanceof OidcTrustRuleChangedError) {
		return new ORPCError('OIDC_TRUST_RULE_CHANGED', {
			status: error.status,
			message: error.message
		});
	}

	if (error instanceof OidcTrustRepositoryPinRequiredError) {
		return new ORPCError('OIDC_TRUST_REPOSITORY_PIN_REQUIRED', {
			status: error.status,
			message: error.message
		});
	}

	if (error instanceof TenantOwnerIssuerUnsupportedError) {
		return new ORPCError('TENANT_OWNER_ISSUER_UNSUPPORTED', {
			status: error.status,
			message: error.message
		});
	}

	if (error instanceof SelectorTemplateUnrepresentableError) {
		return new ORPCError('CACHE_GRANT_MIGRATION_PENDING', {
			status: 409,
			message: error.message
		});
	}

	if (error instanceof CacheRetentionMigrationPendingError) {
		return new ORPCError('CACHE_RETENTION_MIGRATION_PENDING', {
			status: error.status,
			message: error.message
		});
	}

	if (error instanceof CacheRetentionRuleLimitExceededError) {
		return new ORPCError('CACHE_RETENTION_RULE_LIMIT_EXCEEDED', {
			status: error.status,
			message: error.message
		});
	}

	if (error instanceof GithubWebhookKeyNotFoundError) {
		return new ORPCError('GITHUB_WEBHOOK_KEY_NOT_FOUND', {
			defined: true,
			status: error.status,
			message: error.message
		});
	}

	if (error instanceof GithubWebhookSecretUnavailableError) {
		return new ORPCError('GITHUB_WEBHOOK_SECRET_UNAVAILABLE', {
			defined: true,
			status: error.status,
			message: error.message
		});
	}

	if (error instanceof CacheIdleCloseNamedOnlyError) {
		return new ORPCError('CACHE_IDLE_CLOSE_NAMED_ONLY', {
			status: error.status,
			message: error.message
		});
	}

	if (error instanceof CacheRetirementTtlRequiredError) {
		return new ORPCError('CACHE_RETIREMENT_TTL_REQUIRED', {
			status: error.status,
			message: error.message
		});
	}

	if (error instanceof CacheListingProjectionPendingError) {
		return new ORPCError('CACHE_LISTING_PROJECTION_PENDING', {
			status: error.status,
			message: error.message,
			...retryAfterData(error)
		});
	}

	if (error instanceof CacheClosedError) {
		return new ORPCError('CACHE_CLOSED', {
			defined: true,
			status: error.status,
			message: error.message,
			data: { cache: error.cache }
		});
	}

	if (error instanceof CacheNotEmptyError) {
		return new ORPCError('CACHE_NOT_EMPTY', {
			status: error.status,
			message: error.message,
			data: { cache: error.cache }
		});
	}

	if (error instanceof CacheAccessMigrationPendingError) {
		return new ORPCError('CACHE_ACCESS_MIGRATION_PENDING', {
			status: error.status,
			message: error.message
		});
	}

	if (error instanceof CacheAlreadyExistsError) {
		return new ORPCError('CACHE_ALREADY_EXISTS', {
			status: error.status,
			message: error.message,
			data: { cache: error.cache }
		});
	}

	if (error instanceof SigningKeyRotationInProgressError) {
		return new ORPCError('SIGNING_KEY_ROTATION_IN_PROGRESS', {
			status: error.status,
			message: error.message,
			data: { id: error.id }
		});
	}

	if (error instanceof SigningKeyBackfillIncompleteError) {
		return new ORPCError('SIGNING_KEY_BACKFILL_INCOMPLETE', {
			status: error.status,
			message: error.message,
			data: { id: error.id }
		});
	}

	if (error instanceof SigningKeyRotationAbortNotAllowedError) {
		return new ORPCError('SIGNING_KEY_ROTATION_ABORT_NOT_ALLOWED', {
			status: error.status,
			message: error.message,
			data: { id: error.id }
		});
	}

	if (error instanceof TenantOffboardingError) {
		return new ORPCError('TENANT_OFFBOARDING', {
			status: error.status,
			message: error.message,
			data: { id: error.tenant }
		});
	}

	if (error instanceof TenantMembershipUnpublishedError) {
		return new ORPCError('TENANT_MEMBERSHIP_UNPUBLISHED', {
			status: error.status,
			message: error.message,
			data: { id: error.tenant, retryAfterSeconds: error.retryAfterSeconds }
		});
	}

	if (error instanceof TenantQuotaBelowUsageError) {
		return new ORPCError('TENANT_QUOTA_BELOW_USAGE', {
			status: error.status,
			message: error.message,
			data: { id: error.id, usedBytes: error.usedBytes }
		});
	}

	if (error instanceof RootBatchLimitExceededError) {
		return new ORPCError(rootBatchLimitErrorCode, {
			status: error.status,
			message: error.message,
			data: { capacity: error.capacity },
			defined: true
		});
	}

	if (error instanceof BuildInputsPageLimitExceededError) {
		return new ORPCError(buildInputsPageLimitErrorCode, {
			status: error.status,
			message: error.message,
			data: {
				maxEntries: error.maxEntries,
				maxBuildInputs: error.maxBuildInputs
			},
			defined: true
		});
	}

	if (error instanceof CacheRemovedDuringPushError) {
		return new ORPCError(cacheRemovedErrorCode, {
			status: error.status,
			message: error.message,
			data: { cache: error.cache },
			defined: true
		});
	}

	if (error instanceof BuildInputsCapabilityRequiredError) {
		return new ORPCError(buildInputsCapabilityRequiredErrorCode, {
			status: error.status,
			message: error.message,
			defined: true
		});
	}

	if (error instanceof DependencySourcesRequiredError) {
		return new ORPCError(dependencySourcesRequiredErrorCode, {
			status: error.status,
			message: error.message,
			defined: true
		});
	}

	if (error instanceof UploadRequestLimitExceededError) {
		return new ORPCError(uploadRequestLimitErrorCode, {
			status: error.status,
			message: error.message,
			data: { maxPaths: error.maxPaths },
			defined: true
		});
	}

	const readProbeError = readProbeOrpcError(error);

	if (readProbeError !== undefined) {
		return readProbeError;
	}

	if (error instanceof ServerHttpError) {
		return new ORPCError(
			codeByStatus[error.status] ?? 'INTERNAL_SERVER_ERROR',
			{ status: error.status, message: error.message, ...retryAfterData(error) }
		);
	}

	// oRPC 1.17 narrows an input validation failure's `data.issues` to the
	// Standard Schema public shape, which keeps only `message` and `path`.
	// The contract's clients distinguish failures by the issue code (and, for
	// a limit, its maximum), so restore the full issues that the validation
	// error carries as its cause. Any other oRPC error passes through
	// unchanged.
	if (
		error instanceof ORPCError &&
		error.code === 'BAD_REQUEST' &&
		error.cause instanceof ValidationError &&
		Array.isArray(error.cause.issues)
	) {
		return new ORPCError(error.code, {
			defined: error.defined,
			status: error.status,
			message: error.message,
			data: { issues: error.cause.issues },
			cause: error.cause
		});
	}

	if (error instanceof ORPCError) {
		return error;
	}

	logger.error('unhandled server error', { error });
	onOutcome?.({ kind: 'reported' });

	return error;
}

// The error data that tells a client how long to wait before it retries. The
// response also has the delay in `Retry-After`.
function retryAfterData(error: ServerHttpError): {
	readonly data?: { readonly retryAfterSeconds: number };
} {
	return error.retryAfterSeconds === undefined
		? {}
		: { data: { retryAfterSeconds: error.retryAfterSeconds } };
}

/**
Renders a read probe's refusal in the form that the read contracts' handlers
use. A route calls it for a refusal that it decides outside a handler.
*/
export function readProbeErrorResponse(error: ServerHttpError): Response {
	const orpcError =
		readProbeOrpcError(error) ??
		new ORPCError(codeByStatus[error.status] ?? 'INTERNAL_SERVER_ERROR', {
			status: error.status,
			message: error.message,
			...retryAfterData(error)
		});
	const headers = serverHttpErrorHeaders(error);
	headers.set('cache-control', 'no-store');

	return Response.json(orpcError.toJSON(), { status: error.status, headers });
}

/**
The read contracts' refusal of a request body over `maximumBytes`. A
contract handler reports a body that it could not read as a parse error, so
a probe that finds its body over the limit returns this response instead.
*/
export function readRequestTooLargeResponse(maximumBytes: number): Response {
	const error = new ORPCError(readRequestTooLargeErrorCode, {
		defined: true,
		status: StatusCodes.REQUEST_TOO_LONG,
		message: `The request body exceeds ${String(maximumBytes)} bytes.`,
		data: { maxBytes: maximumBytes }
	});

	return Response.json(error.toJSON(), {
		status: error.status,
		headers: { 'cache-control': 'no-store' }
	});
}

// Converts the refusals of the read probes to the read contract's typed
// errors, or returns undefined for any other error.
function readProbeOrpcError(
	error: unknown
): ORPCError<string, unknown> | undefined {
	if (!(error instanceof ServerHttpError)) {
		return undefined;
	}

	const typed = readProbeErrorOf(error);

	return typed === undefined
		? undefined
		: new ORPCError(typed.code, {
				defined: true,
				status: error.status,
				message: error.message,
				...(typed.data !== undefined && { data: typed.data })
			});
}

function readProbeErrorOf(
	error: ServerHttpError
): { readonly code: string; readonly data?: object } | undefined {
	if (error instanceof MetadataScopeChangedError) {
		return { code: readScopeChangedErrorCode };
	}

	if (error instanceof MetadataNarInfoTooLargeError) {
		return {
			code: narInfoTooLargeErrorCode,
			data: { storePath: error.storePath }
		};
	}

	if (error instanceof MetadataNarInfoInvalidError) {
		return {
			code: narInfoInvalidErrorCode,
			data: error.storePath === undefined ? {} : { storePath: error.storePath }
		};
	}

	if (error instanceof MetadataCandidateBudgetExceededError) {
		return { code: candidateBudgetExceededErrorCode };
	}

	if (!(error instanceof AttestationInfoHttpError)) {
		return undefined;
	}

	return error.storePathHash === undefined
		? { code: error.code }
		: { code: error.code, data: { storePathHash: error.storePathHash } };
}
