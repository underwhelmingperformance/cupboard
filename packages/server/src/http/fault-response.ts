import { type Logger, rootLogger } from '@cupboard/logger';
import { type Context } from 'hono';
import { defineMiddleware } from 'hono/handler';
import { StatusCodes } from 'http-status-codes';

import { type ServerHttpError } from '../errors.ts';
import {
	warnOfServerFault,
	warnOfServerFaultStatus
} from '../observability/refusal-log.ts';

const serverErrorStatus: number = StatusCodes.INTERNAL_SERVER_ERROR;

/**
Why a request has, or does not need, a failure record from
{@link faultResponses}:

- `rendered`: the error handler or the oRPC error bridge rendered `error` as the
  response. The middleware logs it unless it is an expected refusal.
- `reported`: a record at error level already covers the failure.
- `forwarded`: the response comes from another app or object, which logs its
  own 5xx responses.
*/
export type FaultOutcome =
	| { readonly kind: 'rendered'; readonly error: ServerHttpError }
	| { readonly kind: 'reported' }
	| { readonly kind: 'forwarded' };

/**
The Hono variable that contains the {@link FaultOutcome} of a request.
*/
export interface FaultHonoEnv {
	Variables: { faultOutcome: FaultOutcome | undefined };
}

/**
The part of a Hono context that records the {@link FaultOutcome} of a request.
*/
export interface FaultOutcomeStore {
	readonly get: (key: 'faultOutcome') => FaultOutcome | undefined;
	readonly set: (key: 'faultOutcome', value: FaultOutcome) => void;
}

/**
Sets the {@link FaultOutcome} of the request on `context`, for
{@link faultResponses} to read after the other handlers have run.
*/
export function recordFaultOutcome(
	context: FaultOutcomeStore,
	outcome: FaultOutcome
): void {
	context.set('faultOutcome', outcome);
}

/**
Marks the response of `context` as one that another app or object produced.
Call it where a route returns a `Response` that it received from a subrequest,
such as a fetch to the tenant Durable Object or to the tenant Worker. That app or
object logs its own 5xx response, so {@link faultResponses} does not log it
again. A mark does not replace an outcome that the error handler has already
recorded: a sibling subrequest can settle after the route has failed.
*/
export function recordForwarded(context: FaultOutcomeStore): void {
	if (context.get('faultOutcome') === undefined) {
		recordFaultOutcome(context, { kind: 'forwarded' });
	}
}

/**
Awaits `response`, which a subrequest to another app or object produces, and
marks the response of `context` as forwarded with {@link recordForwarded}. The
mark is set only when the subrequest returns a response. When it rejects, the
error handler records the outcome.
*/
export async function forwardedResponse(
	context: FaultOutcomeStore,
	response: Promise<Response>
): Promise<Response> {
	const forwarded = await response;
	recordForwarded(context);

	return forwarded;
}

// An error can reach the error handler before the first middleware creates the
// request logger. In that case, create a logger with the ray so Workers
// observability still associates the error with the request.
export function loggerFor(context: Context): Logger {
	const seeded = (context.var as { logger?: Logger }).logger;

	if (seeded !== undefined) {
		return seeded;
	}

	const ray = context.req.raw.headers.get('cf-ray') ?? undefined;

	return ray === undefined ? rootLogger() : rootLogger().with({ ray });
}

/**
Middleware that logs the failure record of every 5xx response of an app. Register
it before every other middleware, so that it runs around all of them and sees the
final response and the {@link FaultOutcome} that the error handler records.

It logs `server fault response` with the error's name and status for a rendered
error that is not an expected refusal. For a 5xx response that has no recorded
outcome, a route returned the response without an error, and the record has only
the status. A response with another outcome is not logged again.

An app that another app mounts, such as the control app, does not register it
again, because the mounting app's middleware already runs around the routes.
*/
export const faultResponses = defineMiddleware<FaultHonoEnv>(
	async (context, next) => {
		await next();

		const outcome = context.get('faultOutcome');

		if (outcome?.kind === 'rendered') {
			warnOfServerFault(loggerFor(context), outcome.error);

			return;
		}

		if (outcome === undefined && context.res.status >= serverErrorStatus) {
			warnOfServerFaultStatus(loggerFor(context), context.res.status);
		}
	}
);
