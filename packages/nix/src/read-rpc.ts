import {
	readContract,
	reuseViewReadContract
} from '@cupboard/protocol/contract';
import {
	readResponseBytes,
	RemoteBodyTooLargeError
} from '@cupboard/shared/response-body';
import { createORPCClient, ORPCError } from '@orpc/client';
import {
	type AnyContractRouter,
	type ContractRouterClient,
	ValidationError
} from '@orpc/contract';
import { ResponseValidationPlugin } from '@orpc/contract/plugins';
import type { JsonifiedClient } from '@orpc/openapi-client';
import { OpenAPILink } from '@orpc/openapi-client/fetch';

/**
A client for the read probes of a cache, derived from `readContract`.
*/
export type ReadRpc = JsonifiedClient<
	ContractRouterClient<typeof readContract>
>;

/**
A client for the read probes of a reuse view, derived from
`reuseViewReadContract`.
*/
export type ReuseViewReadRpc = JsonifiedClient<
	ContractRouterClient<typeof reuseViewReadContract>
>;

export interface ReadRpcOptions {
	/**
	Sends each request, with the request's URL and an init that includes the
	method, headers, signal and body as a string. The caller supplies its
	transport, retries and authentication here.
	*/
	readonly fetcher: typeof fetch;
	/**
	Headers to send with every request, such as a credential.
	*/
	readonly headers?: Readonly<Record<string, string>>;
	/**
	The largest successful response body that the client reads. A larger body
	fails with {@link ReadResponseInvalidError}.
	*/
	readonly maximumResponseBytes: number;
	/**
	Describes a response body in the errors of a bounded read.
	*/
	readonly description: string;
}

/**
Why a response body is unusable: `malformed` when it exceeds the limit or
is not valid UTF-8 or JSON, and `schema` when a successful result does not
match the contract.
*/
export type ReadResponseInvalidReason = 'malformed' | 'schema';

/**
Thrown when a response body is unusable. `status` is the response's status,
and `ray` is its Cloudflare ray, which identifies the server's log entry.
*/
export class ReadResponseInvalidError extends Error {
	readonly status: number;
	readonly reason: ReadResponseInvalidReason;
	readonly ray: string | undefined;

	constructor(details: {
		readonly description: string;
		readonly status: number;
		readonly reason: ReadResponseInvalidReason;
		readonly ray: string | undefined;
		readonly cause: unknown;
	}) {
		super(
			`The ${details.description} with HTTP ${String(details.status)} is ${details.reason === 'schema' ? 'not the expected result' : 'malformed'}`,
			{ cause: details.cause }
		);
		this.name = 'ReadResponseInvalidError';
		this.status = details.status;
		this.reason = details.reason;
		this.ray = details.ray;
	}
}

/**
Thrown when the server refuses a read probe. It keeps the code, status,
`defined` flag and data of the oRPC error, as the contract declares them,
and the Cloudflare ray of the response, which identifies the server's log
entry.
*/
export class ReadRefusalError extends Error {
	readonly code: unknown;
	readonly status: number;
	readonly defined: boolean;
	readonly data: unknown;
	readonly ray: string | undefined;

	constructor(
		refusal: {
			readonly code: unknown;
			readonly status: number;
			readonly defined: boolean;
			readonly data: unknown;
			readonly message: string;
		},
		ray: string | undefined
	) {
		super(refusal.message, { cause: refusal });
		this.name = 'ReadRefusalError';
		this.code = refusal.code;
		this.status = refusal.status;
		this.defined = refusal.defined;
		this.data = refusal.data;
		this.ray = ray;
	}
}

// An error body is a short oRPC error. Anything larger is refused.
const maximumErrorBodyBytes = 64 * 1024;

const observationKey = Symbol('cupboard.read-rpc.response');

// The status and Cloudflare ray of a response, set once the client has read
// the whole body.
class ResponseObservation {
	status: number | undefined;
	ray: string | undefined;
}

function rayOf(response: Response): string | undefined {
	return response.headers.get('cf-ray') ?? undefined;
}

interface ReadRpcContext {
	readonly [observationKey]?: ResponseObservation;
}

/**
Creates a client for the read probes of the cache at `cacheUrl`. Requests go
to the probe paths below the cache URL. The client validates each result
against the contract. An error response rejects with
{@link ReadRefusalError}. A response body that the client cannot decode
rejects with {@link ReadResponseInvalidError}. A failure of the transport,
or of a body while it is read, rejects with the original error, so a
caller can retry it.
*/
export function readRpc(cacheUrl: URL, options: ReadRpcOptions): ReadRpc {
	return derivedReadClient(readContract, cacheUrl, options);
}

/**
Creates a client for the read probes of the reuse view at `viewUrl`, with
the behaviour of {@link readRpc}.
*/
export function reuseViewReadRpc(
	viewUrl: URL,
	options: ReadRpcOptions
): ReuseViewReadRpc {
	return derivedReadClient(reuseViewReadContract, viewUrl, options);
}

// Reads the body of `response` up to the limit for its status. A body over
// the limit is an invalid response; a body that fails while it is read keeps
// its error.
async function boundedBody(
	response: Response,
	options: ReadRpcOptions,
	signal: AbortSignal | undefined
): Promise<Uint8Array> {
	try {
		return await readResponseBytes(response, {
			description: options.description,
			maximumBytes: response.ok
				? options.maximumResponseBytes
				: maximumErrorBodyBytes,
			...(signal !== undefined && { signal })
		});
	} catch (error) {
		if (error instanceof RemoteBodyTooLargeError) {
			throw new ReadResponseInvalidError({
				description: options.description,
				status: response.status,
				reason: 'malformed',
				ray: rayOf(response),
				cause: error
			});
		}

		throw error;
	}
}

function derivedReadClient<C extends AnyContractRouter>(
	contract: C,
	url: URL,
	options: ReadRpcOptions
): JsonifiedClient<ContractRouterClient<C>> {
	const link = new OpenAPILink<ReadRpcContext>(contract, {
		url,
		headers: () => ({ accept: 'application/json', ...options.headers }),
		interceptors: [
			async (call) => {
				const observation = new ResponseObservation();

				try {
					return await call.next({
						...call,
						context: { ...call.context, [observationKey]: observation }
					});
				} catch (error) {
					if (observation.status === undefined) {
						throw error;
					}

					if (error instanceof ORPCError) {
						throw new ReadRefusalError(error, observation.ray);
					}

					throw new ReadResponseInvalidError({
						description: options.description,
						status: observation.status,
						reason: error instanceof ValidationError ? 'schema' : 'malformed',
						ray: observation.ray,
						cause: error
					});
				}
			}
		],
		// A retrying fetcher sends a request again, which needs a body that it
		// can read more than once.
		fetch: async (request, init, callOptions) => {
			const body = request.body === null ? undefined : await request.text();
			// The call's own signal, which the caller's deadline also watches.
			const { signal } = callOptions;
			const response = await options.fetcher(request.url, {
				...init,
				method: request.method,
				headers: Object.fromEntries(request.headers),
				...(signal !== undefined && { signal }),
				...(body !== undefined && { body })
			});
			const bytes = await boundedBody(response, options, signal);
			const observation = callOptions.context[observationKey];

			if (observation !== undefined) {
				observation.status = response.status;
				observation.ray = rayOf(response);
			}

			const text = new TextDecoder('utf-8', {
				fatal: true,
				ignoreBOM: false
			}).decode(bytes);

			// The client decodes a body as JSON only when its media type says so.
			// Every result of the contract is JSON whatever the server declares; an
			// error body is decoded as the server declares it.
			const headers = new Headers(response.headers);

			if (response.ok) {
				headers.set('content-type', 'application/json');
			}

			// A null-body status such as 304 cannot be constructed with a body.
			return new Response(text === '' ? undefined : text, {
				status: response.status,
				statusText: response.statusText,
				headers
			});
		},
		plugins: [new ResponseValidationPlugin(contract)]
	});

	return createORPCClient(link);
}
