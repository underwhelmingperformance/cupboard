import { type Logger } from '@cupboard/logger';
import { StatusCodes } from 'http-status-codes';

import {
	ExpectedRefusalError,
	ResponseBodyDeadlineError,
	type ServerHttpError
} from '../errors.ts';

/**
The properties of an error that are safe to log. Error messages and stacks can
contain provider text and URLs, so a record that uses these facts leaves them
out.
*/
export interface ErrorFacts {
	readonly errorName?: string;
	readonly errorCode?: string | number;
	readonly errorStatus?: number;
}

const serverErrorStatus: number = StatusCodes.INTERNAL_SERVER_ERROR;

/**
Returns the class name, code and status of `error`, for the properties that
exist. A value that is not an object has none of them.
*/
export function errorFacts(error: unknown): ErrorFacts {
	if (typeof error !== 'object' || error === null) {
		return {};
	}

	return {
		...(error instanceof Error && { errorName: error.name }),
		...('code' in error &&
			(typeof error.code === 'string' || typeof error.code === 'number') && {
				errorCode: error.code
			}),
		...('status' in error &&
			typeof error.status === 'number' && { errorStatus: error.status })
	};
}

/**
Whether a refusal that the server answers with `error` is a server fault that
an operator needs to see. That is an error with status 500 or above that is
not an `ExpectedRefusalError`. Every 4xx status is part of normal protocol
flow, and an expected refusal is normal at any status.
*/
export function isServerFault(error: ServerHttpError): boolean {
	return (
		error.status >= serverErrorStatus &&
		!(error instanceof ExpectedRefusalError)
	);
}

// Check at most five errors in a `cause` chain, so a cyclic chain cannot loop
// forever.
const maxCauseDepth = 5;

// An error that is, or wraps, a response body deadline error has the failure
// record that the stream logged when it failed the body.
function hasLoggedBodyFailure(error: unknown): boolean {
	let current = error;

	for (let depth = 0; depth < maxCauseDepth; depth += 1) {
		if (current instanceof ResponseBodyDeadlineError) {
			return true;
		}

		if (!(current instanceof Error)) {
			return false;
		}

		current = current.cause;
	}

	return false;
}

/**
Logs a warning for an error that ends a request or a response body in a 5xx
failure. The record has `context` and the error's HTTP status in the `status`
field. The push diagnostic counts a warning with a `status` of 500 or more as a
failure record. Use this where `faultResponses` cannot log the failure, because
no response follows the error or the error does not reach `faultResponses`. A
warning that a site logs for an error that `faultResponses` logs has no
`status`.
*/
export function warnOfFailure(
	logger: Logger,
	message: string,
	failure: ServerHttpError,
	context: Readonly<Record<string, unknown>> = {}
): void {
	logger.warn(message, { ...context, status: failure.status });
}

/**
Logs a warning for a refusal that is a server fault. The record has `context`,
the error's class name, code and status, and, through {@link warnOfFailure}, the
HTTP status in `status`. `errorStatus` has the same value, which keeps queries
on that field working. The record has neither the error's message nor its
stack. Logs nothing for any other refusal.
*/
export function warnOfRefusal(
	logger: Logger,
	message: string,
	error: ServerHttpError,
	context: Readonly<Record<string, unknown>>
): void {
	if (!isServerFault(error)) {
		return;
	}

	warnOfFailure(logger, message, error, { ...context, ...errorFacts(error) });
}

/**
Logs `server fault response`, with the error's HTTP status in `status`, for a
server fault that answers a request with a 5xx response. `faultResponses`
calls this for the error that the response renders, and the tenant Durable
Object calls it for the 503 that it returns while a migration is pending. It
logs nothing for an expected refusal, or for a response body deadline error or
an error that wraps one, because the stream that failed the body has logged it.
The warnings that sites log for the same error describe its cause and have no
`status`.
*/
export function warnOfServerFault(
	logger: Logger,
	error: ServerHttpError
): void {
	if (hasLoggedBodyFailure(error)) {
		return;
	}

	warnOfRefusal(logger, 'server fault response', error, {});
}

/**
Logs `server fault response` with `status` for a 5xx response that a route
returned without an error. There is no error to describe, so the record has only
the status.
*/
export function warnOfServerFaultStatus(logger: Logger, status: number): void {
	logger.warn('server fault response', { status });
}
