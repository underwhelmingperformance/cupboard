import {
	storePathBasenameMaxLength,
	storePathMaxLength
} from '@cupboard/nix-store/scalars';
import { attestationNegotiateMaxBundles } from '@cupboard/protocol/attestations';
import {
	buildInputsRecordMaxBuildInputs,
	buildInputsRecordMaxEntries
} from '@cupboard/protocol/build-inputs';
import {
	readResponseBytes,
	RemoteBodyTooLargeError
} from '@cupboard/shared/response-body';

import {
	type AnyPrincipal,
	publicPrincipalRefusal
} from '../auth/principal.ts';
import {
	CrossSiteRequestError,
	RequestBodyTooLargeError,
	UnsupportedRequestMediaTypeError
} from '../errors.ts';
import { uploadPageSize } from '../policy/upload-pages.ts';

// Apart from upload negotiation and preview, the largest admin input with a
// fixed maximum size is a full attestation negotiation page. In compact JSON it
// is the 26-byte `{"pushId":"","bundles":[]}`, a push ID of at most 128
// characters, 128 bytes for each bundle, and a comma between bundles. The
// limit is twice that, so a client may also send whitespace.
export const contractRequestMaxBytes =
	2 * (26 + 128 + 129 * attestationNegotiateMaxBundles - 1);

// The Worker sends upload negotiation and preview to the tenant object in
// pages of at most `uploadPageSize` paths. A path's entry can list up to 10,000
// references, so the schema allows pages larger than any request that
// Cloudflare accepts. The limit allows 40 KiB for each path's entry.
export const uploadRequestMaxBytes = uploadPageSize * 40 * 1024;

// A full `build-inputs` page lists `buildInputsRecordMaxBuildInputs` build
// inputs, each a quoted basename and a comma, and `buildInputsRecordMaxEntries`
// entries, each with a quoted store path and up to 128 bytes for its keys,
// version and punctuation. The limit is twice that, so a client may also send
// whitespace.
export const buildInputsRequestMaxBytes =
	2 *
	(buildInputsRecordMaxBuildInputs * (storePathBasenameMaxLength + 3) +
		buildInputsRecordMaxEntries * (storePathMaxLength + 128));

/**
Returns a function that calls `authenticate` once and returns the same
promise on every call, so the body guard and the procedure middleware of
one request share one verification.
*/
export function authenticateOnce<Authenticated>(
	authenticate: () => Promise<Authenticated>
): () => Promise<Authenticated> {
	let authenticated: Promise<Authenticated> | undefined;

	return () => (authenticated ??= authenticate());
}

const sameSiteFetches: ReadonlySet<string> = new Set(['same-origin', 'none']);

/**
Refuses a request that a browser sent from another site. A browser sends
`Sec-Fetch-Site`, and accepts only `same-origin` and `none`, which a user
starts by typing the URL. Without that header, a browser's `Origin` must be
the request's own origin. A client that is not a browser, such as the CLI,
sends neither header.
*/
export function refuseCrossSiteRequest(request: Request): void {
	const site = request.headers.get('sec-fetch-site');

	if (site !== null) {
		if (!sameSiteFetches.has(site)) {
			throw new CrossSiteRequestError();
		}

		return;
	}

	const origin = request.headers.get('origin');

	if (origin !== null && origin !== new URL(request.url).origin) {
		throw new CrossSiteRequestError();
	}
}

/**
Admits an admin API request before the contract handler reads its body or
authenticates it. The request must not come from another site, and a body
must be JSON. The oRPC handler would otherwise parse a form body, which a
cross-site HTML form can send without a CORS preflight.

A request that declares a length of zero has no body to parse. Node's fetch
sends a POST without a body with `content-length: 0`, so the CLI calls a
procedure without body input this way, and the Worker sees an empty body.
*/
export function admitContractRequest(request: Request): void {
	refuseCrossSiteRequest(request);

	if (request.body === null || request.headers.get('content-length') === '0') {
		return;
	}

	const mediaType = request.headers
		.get('content-type')
		?.split(';', 1)[0]
		?.trim()
		.toLowerCase();

	if (mediaType !== 'application/json') {
		throw new UnsupportedRequestMediaTypeError();
	}
}

/**
Returns `principal`, or refuses a public principal whose request has a body.
Public grants authorise only procedures that take no request body:
`authority.test.ts` in `@cupboard/protocol` checks that every tenant or
control procedure whose operation a public grant can include is a GET. A
public principal that sends a body therefore cannot be authorised, and the
handler refuses it before it reads the body.
*/
export function refusePublicBody<Resolved extends AnyPrincipal>(
	request: Request,
	principal: Resolved
): Resolved {
	if (principal.kind === 'public' && request.body !== null) {
		throw publicPrincipalRefusal(principal);
	}

	return principal;
}

/**
A copy of an admin API request for a contract handler. When the handler
reads the copy's body, the copy authenticates the request first, and then
reads the original body up to `maximumBytes`. If authentication fails, the
copy's body is empty, and the procedure middleware refuses the request
without its body being read. A request that the handler does not match
leaves the original body unread, so a later route can read it.
*/
export class ContractRequest {
	#isTooLarge = false;
	readonly request: Request;
	public readonly maximumBytes: number;

	constructor(
		original: Request,
		authenticate: () => Promise<unknown>,
		maximumBytes: number
	) {
		this.maximumBytes = maximumBytes;
		this.request =
			original.body === null
				? original
				: new Request(original.url, {
						method: original.method,
						headers: original.headers,
						signal: original.signal,
						body: this.#guardedBody(original, authenticate)
					});
	}

	#guardedBody(
		original: Request,
		authenticate: () => Promise<unknown>
	): ReadableStream<Uint8Array> {
		return new ReadableStream<Uint8Array>(
			{
				pull: async (controller) => {
					try {
						await authenticate();
					} catch {
						// The procedure middleware awaits the same authentication and
						// refuses the request with its error.
						controller.close();
						return;
					}

					try {
						controller.enqueue(
							await readResponseBytes(original, {
								description: 'admin API request body',
								maximumBytes: this.maximumBytes
							})
						);
						controller.close();
					} catch (error) {
						this.#isTooLarge = error instanceof RemoteBodyTooLargeError;
						controller.error(error);
					}
				}
			},
			// With the default high-water mark of 1, the stream pulls as soon as it
			// is created, which would authenticate and read every request, including
			// those for the routes after the contract handler.
			{ highWaterMark: 0 }
		);
	}

	// Whether the handler's read of the body crossed the limit.
	get isOversize(): boolean {
		return this.#isTooLarge;
	}

	/**
	Throws {@link RequestBodyTooLargeError} if the handler's read of the body
	crossed the limit. The handler turns a failed read into its own 400
	response, so call this after the handler returns.
	*/
	refuseOversizeBody(): void {
		if (this.#isTooLarge) {
			throw new RequestBodyTooLargeError(this.maximumBytes);
		}
	}
}
