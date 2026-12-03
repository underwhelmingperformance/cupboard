import {
	accessKeyLimitErrorCode,
	accessKeyLimitErrorDataSchema,
	accessKeyRefusedErrorCode,
	accessKeyRefusedErrorDataSchema
} from '@cupboard/protocol/access-keys';
import { retryAfterErrorDataSchema } from '@cupboard/protocol/contract';
import { dependencySourcesRequiredErrorCode } from '@cupboard/protocol/dependency-status';
import {
	tenantMembershipUnpublishedErrorDataSchema,
	tenantOffboardingErrorDataSchema,
	tenantQuotaBelowUsageErrorDataSchema
} from '@cupboard/protocol/tenants';
import {
	cacheRemovedErrorCode,
	cacheRemovedErrorDataSchema,
	uploadRequestLimitErrorCode,
	uploadRequestLimitErrorDataSchema
} from '@cupboard/protocol/upload';
import { ORPCError } from '@orpc/client';
import { StatusCodes } from 'http-status-codes';

import {
	AccessKeyLimitExceededError,
	AccessKeyRefusedError,
	AdminApiTransientError,
	type AdminApiTransientStatus,
	CacheRemovedError,
	CupboardHttpError,
	QuotaBelowUsageError,
	QuotaExceededError,
	ScopeForbiddenError,
	SessionRejectedError,
	TenantMembershipUnpublishedError,
	TenantOffboardingError,
	UploadRequestLimitExceededError
} from '../errors.ts';

import { cacheLabel } from './client.ts';

const notFoundStatus: number = StatusCodes.NOT_FOUND;
const insufficientStorageStatus: number = StatusCodes.INSUFFICIENT_STORAGE;

// oRPC takes an error's status from the error envelope, and the server's
// envelopes use the response's HTTP status. The admin client throws a
// CupboardHttpError for every 5xx response other than 503 and 507, so an
// ORPCError with another 5xx status comes only from an envelope that the
// server did not write, and it passes through unchanged.
const transientRpcStatuses: readonly AdminApiTransientStatus[] = [
	StatusCodes.REQUEST_TIMEOUT,
	StatusCodes.TOO_MANY_REQUESTS,
	StatusCodes.SERVICE_UNAVAILABLE
];

/**
Whether an oRPC procedure reports that its route or requested resource is
absent.
*/
export function isRpcNotFoundError(
	error: unknown
): error is ORPCError<'NOT_FOUND', unknown> {
	return (
		error instanceof ORPCError &&
		error.code === 'NOT_FOUND' &&
		error.status === notFoundStatus
	);
}

/**
Whether a procedure call failed because the server does not have the
procedure. A server from before the procedure answers its route with a plain
404, and oRPC then keeps the raw response in the error's data. The server
reports an absent resource, such as a missing cache, with an oRPC error body
instead, which oRPC turns into an error without the raw response.
*/
export function isRpcProcedureMissingError(error: unknown): boolean {
	if (
		!(error instanceof ORPCError) ||
		error.status !== notFoundStatus ||
		error.defined
	) {
		return false;
	}

	const data: unknown = error.data;

	return (
		typeof data === 'object' &&
		data !== null &&
		Object.hasOwn(data, 'body') &&
		Object.hasOwn(data, 'headers')
	);
}

/**
Whether the server refused a procedure because the caller's grants do not
cover it.
*/
export function isRpcForbiddenError(error: unknown): boolean {
	return error instanceof ORPCError && error.code === 'FORBIDDEN';
}

export function isRpcCacheAlreadyExistsError(error: unknown): boolean {
	return error instanceof ORPCError && error.code === 'CACHE_ALREADY_EXISTS';
}

/**
Whether the server refused a cache update because the cache is closed.
*/
export function isRpcCacheClosedError(error: unknown): boolean {
	return error instanceof ORPCError && error.code === 'CACHE_CLOSED';
}

/**
Whether a dependency-status request was refused because it did not declare
its sources.
*/
export function isDependencySourcesRequiredError(error: unknown): boolean {
	return (
		error instanceof ORPCError &&
		error.code === dependencySourcesRequiredErrorCode
	);
}

/**
Whether a prepare or commit failed because what it negotiated is no longer
there, so the server returns `NOT_FOUND`: the pending row expired and was
reaped, the staged bytes vanished before the commit ran, or the shared blob
a reuse commit was negotiated against was collected. The caller
re-negotiates the path, since every one of those recovers by planning afresh
(a lost reuse re-plans as an upload).
Prepare speaks oRPC and commit speaks the WebSocket, so the same condition
arrives as either an `ORPCError` or a {@link CupboardHttpError}.
*/
export function isStaleUploadError(error: unknown): boolean {
	if (error instanceof ORPCError) {
		return isRpcNotFoundError(error);
	}

	return error instanceof CupboardHttpError && error.status === notFoundStatus;
}

/**
The `TenantMembershipUnpublishedError` for a tenant create that the server
refused with `TENANT_MEMBERSHIP_UNPUBLISHED`, after it had created the tenant.
Undefined for any other error.
*/
export function tenantMembershipUnpublishedErrorOf(
	error: unknown
): TenantMembershipUnpublishedError | undefined {
	if (
		!(error instanceof ORPCError) ||
		error.code !== 'TENANT_MEMBERSHIP_UNPUBLISHED'
	) {
		return undefined;
	}

	const data = tenantMembershipUnpublishedErrorDataSchema.safeParse(error.data);

	return data.success
		? new TenantMembershipUnpublishedError(
				data.data.id,
				data.data.retryAfterSeconds,
				{ cause: error }
			)
		: undefined;
}

/**
The `CacheRemovedError` for a push request that the server refused with
`CACHE_REMOVED` because the push's cache was removed while the push ran.
Undefined for any other error.
*/
export function cacheRemovedErrorOf(
	error: unknown
): CacheRemovedError | undefined {
	if (!(error instanceof ORPCError) || error.code !== cacheRemovedErrorCode) {
		return undefined;
	}

	const data = cacheRemovedErrorDataSchema.safeParse(error.data);

	return data.success
		? new CacheRemovedError(cacheLabel(data.data.cache))
		: undefined;
}

export interface TranslateRpcErrorOptions {
	/**
	Whether a session or scope error keeps the oRPC error as its cause. The
	error report prints the cause chain, so a caller that reports the
	converted error as a cause sets this to include the server's message. The
	top-level report leaves it unset because the messages of these two errors
	already say what to do. The other conversions need no option: a
	transient error and a quota error without an envelope always keep the
	oRPC error as their cause, and a quota error from `INSUFFICIENT_STORAGE`
	includes the server's message.
	*/
	readonly keepAuthCause?: boolean;
}

/**
Converts authentication and scope failures, `ACCESS_KEY_LIMIT`,
`ACCESS_KEY_REFUSED`, `CACHE_REMOVED`,
`TENANT_OFFBOARDING`, `TENANT_MEMBERSHIP_UNPUBLISHED`,
`TENANT_QUOTA_BELOW_USAGE`, `UPLOAD_REQUEST_LIMIT_EXCEEDED`, and any oRPC
error with status 408, 429, 503 or 507, into CLI errors. Every other oRPC
error and every non-oRPC error passes through unchanged. A caller that
needs the oRPC code or data of a 408, 429, 503 or 507 must inspect the error
before calling this function.
*/
export function translateRpcError(
	error: unknown,
	options: TranslateRpcErrorOptions = {}
): unknown {
	if (!(error instanceof ORPCError)) {
		return error;
	}

	const causeOptions = options.keepAuthCause === true ? { cause: error } : {};

	switch (error.code) {
		case cacheRemovedErrorCode: {
			return cacheRemovedErrorOf(error) ?? error;
		}

		case accessKeyLimitErrorCode: {
			const data = accessKeyLimitErrorDataSchema.safeParse(error.data);

			return data.success
				? new AccessKeyLimitExceededError(data.data.limit, data.data.maximum, {
						cause: error
					})
				: error;
		}

		case accessKeyRefusedErrorCode: {
			const data = accessKeyRefusedErrorDataSchema.safeParse(error.data);

			return data.success
				? new AccessKeyRefusedError(data.data.problem, { cause: error })
				: error;
		}

		case uploadRequestLimitErrorCode: {
			const data = uploadRequestLimitErrorDataSchema.safeParse(error.data);
			return data.success
				? new UploadRequestLimitExceededError(data.data.maxPaths, {
						cause: error
					})
				: error;
		}

		case 'UNAUTHORIZED': {
			return new SessionRejectedError(causeOptions);
		}

		case 'FORBIDDEN': {
			return new ScopeForbiddenError(causeOptions);
		}

		case 'INSUFFICIENT_STORAGE': {
			return new QuotaExceededError(error.message);
		}

		case 'TENANT_QUOTA_BELOW_USAGE': {
			const data = tenantQuotaBelowUsageErrorDataSchema.safeParse(error.data);

			return data.success
				? new QuotaBelowUsageError(data.data.id, data.data.usedBytes)
				: error;
		}

		case 'TENANT_OFFBOARDING': {
			const data = tenantOffboardingErrorDataSchema.safeParse(error.data);

			return data.success ? new TenantOffboardingError(data.data.id) : error;
		}

		case 'TENANT_MEMBERSHIP_UNPUBLISHED': {
			return tenantMembershipUnpublishedErrorOf(error) ?? error;
		}

		default: {
			// For a 507 whose body is not an oRPC error envelope, oRPC uses the code
			// `MALFORMED_ORPC_ERROR_RESPONSE`.
			if (error.status === insufficientStorageStatus) {
				return new QuotaExceededError('', { cause: error });
			}

			const transientStatus = transientRpcStatuses.find(
				(status) => status === error.status
			);

			if (transientStatus === undefined) {
				return error;
			}

			const retry = retryAfterErrorDataSchema.safeParse(error.data);

			return new AdminApiTransientError(transientStatus, String(error.code), {
				cause: error,
				...(retry.success && {
					retryAfterSeconds: retry.data.retryAfterSeconds
				})
			});
		}
	}
}
