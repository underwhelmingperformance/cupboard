import { type Logger } from '@cupboard/logger';
import {
	buildInputsCapabilityRequiredErrorCode,
	uploadRequestLimitErrorCode,
	uploadRequestMaxPathsHeader,
	uploadRequestTooLargeErrorCode
} from '@cupboard/protocol/upload';
import { ORPCError } from '@orpc/server';
import type { Context, ErrorHandler } from 'hono';
import { StatusCodes } from 'http-status-codes';

import { isControlDatabaseMigrationPending } from '../db/transient.ts';
import {
	BuildInputsCapabilityRequiredError,
	ControlDatabaseMigrationPendingError,
	InsufficientScopeError,
	InvalidAccessTokenError,
	OAuthError,
	type ServerHttpError,
	TenantDispatchInterruptedError,
	TenantMigrationPendingError,
	UnauthenticatedError,
	uploadPageSplitHeader,
	UploadPageSplitRequiredError,
	UploadRequestLimitExceededError,
	UploadRequestTooLargeError
} from '../errors.ts';
import { isRuntimeRetryable } from '../runtime-fault.ts';
import { serverRefusal } from '../server-refusal.ts';

import { loggerFor, recordFaultOutcome } from './fault-response.ts';
import { oauthJsonResponse } from './oauth-response.ts';

// A response that the error handler built, with the error that it renders.
interface RenderedError {
	readonly response: Response;
	readonly rendered: ServerHttpError;
}

// Maps a thrown error to an HTTP response: an OAuth error to its RFC 6749 JSON
// body, and any other refusal that `serverRefusal` returns to its status and
// message. `serverRefusal` also maps a D1 overload, which it logs, and a
// transient R2 failure. Any other error is not ours to map and returns
// undefined. The result has the error that the response renders. That error
// differs from `error` when `error` is a raw error that reports a migration in
// progress, a Drizzle query error around a typed error, a D1 overload or a
// transient R2 failure.
function errorResponse(
	error: unknown,
	logger: Logger
): RenderedError | undefined {
	if (isControlDatabaseMigrationPending(error)) {
		const rendered = new ControlDatabaseMigrationPendingError();

		return { response: serverHttpErrorResponse(rendered), rendered };
	}

	const known = serverRefusal(logger, error);

	if (known instanceof OAuthError) {
		const response = oauthJsonResponse(
			{
				error: known.error,
				error_description: known.message,
				...(known.problem !== undefined && { problem: known.problem }),
				...(known.detail !== undefined && { detail: known.detail })
			},
			{ status: known.status }
		);

		if (known.retryAfterSeconds !== undefined) {
			response.headers.set('retry-after', String(known.retryAfterSeconds));
		}

		return { response, rendered: known };
	}

	if (known !== undefined) {
		return { response: serverHttpErrorResponse(known), rendered: known };
	}

	// RPC preserves an error's name but does not preserve its custom prototype.
	if (
		error instanceof Error &&
		(error.name === 'LocalSchemaMigrationPendingError' ||
			error.name === 'CacheCatalogueMigrationPendingError')
	) {
		const rendered = new TenantMigrationPendingError();

		return { response: serverHttpErrorResponse(rendered), rendered };
	}

	return undefined;
}

export function serverHttpErrorResponse(error: ServerHttpError): Response {
	// A retryable refusal must never be cached, on any route: a reader that
	// stored this response would keep retrying against a cache instead of the
	// origin, well past whatever made it transient.
	const headers = serverHttpErrorHeaders(error);
	if (error instanceof UploadRequestLimitExceededError) {
		headers.set('cache-control', 'no-store');
		return Response.json(
			new ORPCError(uploadRequestLimitErrorCode, {
				status: error.status,
				message: error.message,
				data: { maxPaths: error.maxPaths },
				defined: true
			}).toJSON(),
			{ status: error.status, headers }
		);
	}
	if (error instanceof BuildInputsCapabilityRequiredError) {
		headers.set('cache-control', 'no-store');
		return Response.json(
			new ORPCError(buildInputsCapabilityRequiredErrorCode, {
				status: error.status,
				message: error.message,
				defined: true
			}).toJSON(),
			{ status: error.status, headers }
		);
	}
	if (error instanceof UploadRequestTooLargeError) {
		headers.set('cache-control', 'no-store');
		return Response.json(
			new ORPCError(uploadRequestTooLargeErrorCode, {
				status: error.status,
				message: error.message,
				data: { maxBytes: error.maxBytes },
				defined: true
			}).toJSON(),
			{ status: error.status, headers }
		);
	}
	return new Response(`${error.message}\n`, {
		status: error.status,
		headers
	});
}

/**
HTTP metadata shared by ordinary and oRPC error renderers.
*/
export function serverHttpErrorHeaders(error: ServerHttpError): Headers {
	const headers = new Headers();

	if (error instanceof UploadRequestLimitExceededError) {
		headers.set(uploadRequestMaxPathsHeader, String(error.maxPaths));
	}

	if (error instanceof UploadPageSplitRequiredError) {
		headers.set(uploadPageSplitHeader, '1');
	}

	if (error.retryAfterSeconds !== undefined) {
		headers.set('retry-after', String(error.retryAfterSeconds));
		headers.set('cache-control', 'no-store');
	}

	if (
		error instanceof UnauthenticatedError ||
		error instanceof InsufficientScopeError
	) {
		headers.set('cache-control', 'no-store');
	}

	if (error instanceof InvalidAccessTokenError) {
		headers.set(
			'www-authenticate',
			'Bearer realm="cupboard", error="invalid_token"'
		);
		return headers;
	}

	if (error instanceof UnauthenticatedError) {
		headers.set('www-authenticate', 'Bearer realm="cupboard"');
		return headers;
	}

	if (error instanceof InsufficientScopeError) {
		headers.set(
			'www-authenticate',
			'Bearer realm="cupboard", error="insufficient_scope"'
		);
	}

	return headers;
}

// The Hono error handler applies the same mapping. A D1 overload, a transient R2
// failure or a fault that the runtime marks as retryable is a transient
// refusal; anything else we do not model uses {@link unmappedErrorResponse}.
// The handler records the error that it renders, and {@link faultResponses}
// logs it.
export const serverErrorHandler: ErrorHandler = (error, context) => {
	const mapped = errorResponse(error, loggerFor(context));

	if (mapped !== undefined) {
		recordFaultOutcome(context, { kind: 'rendered', error: mapped.rendered });

		return mapped.response;
	}

	if (isRuntimeRetryable(error)) {
		const refusal = new TenantDispatchInterruptedError(error);
		loggerFor(context).warn('retryable dispatch fault', { error });
		recordFaultOutcome(context, { kind: 'rendered', error: refusal });

		return serverHttpErrorResponse(refusal);
	}

	return unmappedErrorResponse(error, context);
};

// Log the full error, but return only the request ray. The ray lets an operator
// find the corresponding Workers log without exposing the error to the client.
function unmappedErrorResponse(error: unknown, context: Context): Response {
	const ray = context.req.raw.headers.get('cf-ray') ?? undefined;

	loggerFor(context).error('unhandled server error', { error });
	recordFaultOutcome(context, { kind: 'reported' });

	return Response.json(
		{ error: 'internal_error', ...(ray !== undefined && { ray }) },
		{
			status: StatusCodes.INTERNAL_SERVER_ERROR,
			headers: { 'cache-control': 'no-store' }
		}
	);
}
