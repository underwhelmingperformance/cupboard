import { controlContract, tenantContract } from '@cupboard/protocol/contract';
import { type AuthzMeta } from '@cupboard/protocol/contract';
import { type RandomSource } from '@cupboard/shared/backoff';
import { bestEffort, discardResponseBody } from '@cupboard/shared/cleanup';
import { keepAliveFetch } from '@cupboard/shared/keep-alive-fetch';
import { type DeadlineOptions } from '@cupboard/shared/paging';
import {
	BoundedBodyCollector,
	observeResponseBody,
	RemoteBodyTooLargeError,
	responseWithBufferedBoundedBody
} from '@cupboard/shared/response-body';
import { type ReplaySafety, retryingFetcher } from '@cupboard/shared/retry';
import {
	createORPCClient,
	createORPCErrorFromJson,
	isORPCErrorJson
} from '@orpc/client';
import {
	type AnyContractRouter,
	type ContractRouterClient,
	isContractProcedure
} from '@orpc/contract';
import { ResponseValidationPlugin } from '@orpc/contract/plugins';
import type { JsonifiedClient } from '@orpc/openapi-client';
import { OpenAPILink } from '@orpc/openapi-client/fetch';
import { StatusCodes } from 'http-status-codes';

import { throwIfAborted } from '../abort.ts';
import { CupboardHttpError, QuotaExceededError } from '../errors.ts';

import {
	type AccessCredential,
	type BearerAttempt,
	bearerAttempt
} from './credentials.ts';
import { reachableFetcher } from './transport.ts';

export type TenantRpc = JsonifiedClient<
	ContractRouterClient<typeof tenantContract>
>;

export interface TenantRpcOptions {
	readonly credential?: AccessCredential;
	readonly signal?: AbortSignal;
	readonly fetcher?: typeof fetch;
	/**
	The random source for the backoff between transport retries. The default
	is `Math.random`.
	*/
	readonly random?: RandomSource;
}

const unauthorizedStatusCode: number = StatusCodes.UNAUTHORIZED;
const maximumErrorBodyBytes = 64 * 1024;
const errorBodyPreviewBytes = 4 * 1024;

const rpcObservationKey = Symbol('cupboard.rpc.response');

class RpcObservation {
	response: Response | undefined;
}

interface RpcContext {
	readonly [rpcObservationKey]?: RpcObservation;
}

export type ControlRpc = JsonifiedClient<
	ContractRouterClient<typeof controlContract>
>;

/**
Creates a tenant admin client from the protocol contract and validates each
successful response against the procedure's output schema. The client
preserves a tenant path prefix in the base URL. After a 401, it refreshes a
provider-backed credential once and retries the request. Either the client's
signal or the signal passed to one call aborts that call.
*/
export function tenantRpc(
	baseUrl: URL,
	options: TenantRpcOptions = {}
): TenantRpc {
	return derivedClient(tenantContract, new URL(baseUrl), options);
}

/**
Creates a control-plane client from the protocol contract and validates each
successful response against the procedure's output schema. The client appends
`/control` to the deployment's bare URL.
*/
export function controlRpc(
	baseUrl: URL,
	options: TenantRpcOptions = {}
): ControlRpc {
	const url = new URL(baseUrl);
	url.pathname = `${url.pathname.replace(/\/$/, '')}/control`;

	return derivedClient(controlContract, url, options);
}

function derivedClient<C extends AnyContractRouter>(
	contract: C,
	url: URL,
	options: TenantRpcOptions
): JsonifiedClient<ContractRouterClient<C>> {
	const { credential, signal, fetcher = keepAliveFetch, random } = options;
	const link = new OpenAPILink<RpcContext>(contract, {
		url,
		interceptors: [
			async (call) => {
				const observation = new RpcObservation();

				try {
					return await call.next({
						...call,
						context: { ...call.context, [rpcObservationKey]: observation }
					});
				} catch (error) {
					if (observation.response === undefined) {
						throw error;
					}

					return observeResponseBody(observation.response, () => {
						throw error;
					});
				}
			}
		],
		headers: () => {
			// The credential fetch is the first thing every admin command does;
			// honour an abort here so Ctrl-C is prompt.
			throwIfAborted(signal);

			return {};
		},
		fetch: async (request, init, callOptions, path) => {
			const callSignal = combinedSignal(signal, callOptions.signal);
			const requestHeaders = Object.fromEntries(request.headers.entries());
			let attempt = await bearerAttempt(credential, requestHeaders);
			let canRefresh = typeof credential === 'object';
			let current = new Request(request, { headers: attempt.headers });
			const replaySafety = replaySafetyFor(contract, path);
			const transport = reachableFetcher(
				retryingFetcher(fetcher, replaySafety, {
					operation: path.join('.'),
					trustedOrigin: url.origin,
					random
				})
			);

			for (;;) {
				throwIfAborted(callSignal);
				const response = await transport(current.clone(), {
					...init,
					redirect: 'manual',
					signal: callSignal
				});

				if (
					canRefresh &&
					replaySafety === 'replay-safe' &&
					response.status === unauthorizedStatusCode
				) {
					canRefresh = false;
					await discardResponseBody(response);
					const refreshed: BearerAttempt | undefined =
						await attempt.refreshAfterAuthenticationFailure();

					if (refreshed !== undefined) {
						attempt = refreshed;
						current = new Request(current, { headers: attempt.headers });
						continue;
					}
				}

				const checked = await checkResponse(current, response);
				const observation = callOptions.context[rpcObservationKey];

				if (observation !== undefined && response.ok) {
					observation.response = response;
				}

				return checked;
			}
		},
		plugins: [new ResponseValidationPlugin(contract)]
	});

	return createORPCClient(link);
}

/**
Options for one call of an admin procedure.
*/
export interface CallOptions {
	readonly signal?: AbortSignal | undefined;
}

/**
Returns the deadline options for page requests that call `procedure`. `name`
identifies the procedure in debug logs and in a deadline expiry. The
contract's replay safety for the procedure decides whether a request is
sent again after it misses its deadline or its response body fails.
*/
export function procedureDeadline(
	name: string,
	procedure: { readonly '~orpc': { readonly meta: AuthzMeta } },
	options: Pick<DeadlineOptions, 'signal' | 'deadlineMs' | 'random'> = {}
): DeadlineOptions {
	return {
		target: { procedure: name },
		replaySafety: procedure['~orpc'].meta.replaySafety ?? 'replay-unsafe',
		...options
	};
}

function combinedSignal(
	clientSignal: AbortSignal | undefined,
	callSignal: AbortSignal | undefined
): AbortSignal | undefined {
	if (clientSignal === undefined || callSignal === undefined) {
		return clientSignal ?? callSignal;
	}

	return AbortSignal.any([clientSignal, callSignal]);
}

function replaySafetyFor(
	contract: AnyContractRouter,
	path: readonly string[]
): ReplaySafety {
	let procedure: unknown = contract;

	for (const segment of path) {
		if (typeof procedure !== 'object' || procedure === null) {
			return 'replay-unsafe';
		}

		procedure = (procedure as Readonly<Record<string, unknown>>)[segment];
	}

	if (!isContractProcedure(procedure)) {
		return 'replay-unsafe';
	}

	const metadata = procedure['~orpc'].meta as AuthzMeta;

	return metadata.replaySafety ?? 'replay-unsafe';
}

const firstErrorStatus: number = StatusCodes.BAD_REQUEST;
const serverErrorThreshold: number = StatusCodes.INTERNAL_SERVER_ERROR;
const insufficientStorageStatus: number = StatusCodes.INSUFFICIENT_STORAGE;

// Leave a 503, or a 507 with an oRPC error envelope, for oRPC to decode, so
// callers can inspect its oRPC code and data.
const typedServerErrorStatuses = new Set<number>([
	StatusCodes.SERVICE_UNAVAILABLE,
	StatusCodes.INSUFFICIENT_STORAGE
]);

/**
Checks an error response before oRPC decodes it, so that the error keeps the
response's HTTP status. The client treats every response that is not a 2xx
as an error. {@link statusError} turns a 507 into a
{@link QuotaExceededError}.
*/
async function checkResponse(
	request: Request,
	response: Response
): Promise<Response> {
	if (response.ok) {
		return response;
	}

	const buffered = await bufferedErrorResponse(request, response);

	// oRPC decodes a response below 400 as a result, so a redirect would
	// otherwise fail as a response that does not match the contract.
	if (buffered.status < firstErrorStatus) {
		throw statusError(request, buffered, textPreview(await buffered.text()));
	}

	if (
		buffered.status < serverErrorThreshold ||
		typedServerErrorStatuses.has(buffered.status)
	) {
		return await checkErrorBody(request, buffered);
	}

	throw statusError(request, buffered, await serverErrorDetail(buffered));
}

async function bufferedErrorResponse(
	request: Request,
	response: Response
): Promise<Response> {
	// A clone shares its source stream with the original. Cancelling one of
	// the two bodies finishes only when the other body is also cancelled or
	// the source closes. When the body is over the limit, the bounded read
	// cancels the original and waits for that cancellation to finish. Read
	// and cancel the clone before the bounded read starts.
	const preview = await bodyPreview(response.clone());

	try {
		return await responseWithBufferedBoundedBody(response, {
			description: 'Cupboard error response',
			maximumBytes: maximumErrorBodyBytes,
			signal: request.signal
		});
	} catch (error) {
		if (!(error instanceof RemoteBodyTooLargeError)) {
			throw error;
		}

		const detail = response.status === insufficientStorageStatus ? '' : preview;

		throw statusError(request, response, detail, { cause: error });
	}
}

async function bodyPreview(response: Response): Promise<string> {
	if (response.body === null) {
		return '';
	}

	const reader = response.body.getReader();
	const collector = new BoundedBodyCollector(errorBodyPreviewBytes, 'truncate');

	try {
		for (;;) {
			const chunk = await reader.read();

			if (chunk.done || !collector.append(chunk.value)) {
				return previewText(collector);
			}
		}
	} catch {
		// The clone fails with the same error as the original, and the bounded
		// read of the original reports it.
		return '';
	} finally {
		// The cancellation finishes only after the bounded read has read or
		// cancelled the original, which happens after this function returns.
		void bestEffort(() => reader.cancel());
	}
}

function textPreview(text: string): string {
	const collector = new BoundedBodyCollector(errorBodyPreviewBytes, 'truncate');

	collector.append(new TextEncoder().encode(text));

	return previewText(collector);
}

// Decode with `stream: true` so that a multi-byte character cut by the byte
// limit is left out instead of becoming U+FFFD.
function previewText(collector: BoundedBodyCollector): string {
	const text = new TextDecoder().decode(collector.bytes(), { stream: true });

	return (
		collector.truncated ? `${text}\n[response body truncated]` : text
	).trim();
}

// When JSON decoding fails, the error that oRPC throws does not include the
// HTTP status, so check an error body before passing it to oRPC. The checks
// below match the JSON branch of `toStandardBody` in
// `@orpc/standard-server-fetch` and `parseEmptyableJSON` in `@orpc/shared`:
// oRPC reads a body with a `content-disposition` header as a file, parses a
// body with a missing, empty or application/json content type, and treats only
// an empty string as no body. When upgrading oRPC, check that these functions
// still behave this way.
//
// For a 507 that is not an oRPC error envelope, oRPC would keep the body only
// in the error's data. Such a 507 becomes a `QuotaExceededError` here, so that
// the server's text is the error's detail.
async function checkErrorBody(
	request: Request,
	response: Response
): Promise<Response> {
	const contentType = response.headers.get('content-type');

	const body = await response.clone().text();

	if (
		response.headers.has('content-disposition') ||
		(contentType !== null &&
			contentType !== '' &&
			!contentType.startsWith('application/json'))
	) {
		if (response.status === insufficientStorageStatus) {
			throw statusError(request, response, textPreview(body));
		}

		return response;
	}

	if (body === '') {
		return response;
	}

	let json: unknown;

	try {
		json = JSON.parse(body);
	} catch {
		// Report the HTTP status, which oRPC's error would not include.
		throw statusError(request, response, textPreview(body));
	}

	if (response.status === insufficientStorageStatus && !isORPCErrorJson(json)) {
		throw statusError(
			request,
			response,
			textPreview(jsonErrorMessage(json) ?? body)
		);
	}

	return response;
}

function jsonErrorMessage(json: unknown): string | undefined {
	if (typeof json !== 'object' || json === null) {
		return undefined;
	}

	for (const field of ['message', 'error']) {
		const value: unknown = Reflect.get(json, field);

		if (typeof value === 'string') {
			return value;
		}
	}

	return undefined;
}

function statusError(
	request: Request,
	response: Response,
	detail: string,
	options?: ErrorOptions
): QuotaExceededError | CupboardHttpError {
	if (response.status === insufficientStorageStatus) {
		return new QuotaExceededError(detail, options);
	}

	return new CupboardHttpError(
		request.method,
		new URL(request.url).pathname,
		response.status,
		detail,
		{ ray: response.headers.get('cf-ray') ?? undefined, ...options }
	);
}

// Use the start of the decoded message when the body is an oRPC error
// envelope. Otherwise use the start of the response text without attributing
// its source.
async function serverErrorDetail(response: Response): Promise<string> {
	const body = await response.text();

	try {
		const json: unknown = JSON.parse(body);

		if (isORPCErrorJson(json)) {
			return textPreview(createORPCErrorFromJson(json).message);
		}
	} catch {
		// Preserve non-JSON response text below.
	}

	return textPreview(body);
}
