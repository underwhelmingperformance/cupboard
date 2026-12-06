import { parsePublishedNixPublicKeys } from '@cupboard/nix-store/public-key';
import {
	type CacheName,
	cacheNameSchema,
	type CacheScope,
	type NixSha256HashString,
	type StorePathHash
} from '@cupboard/nix-store/scalars';
import { withoutTrailingSlashes } from '@cupboard/nix-store/url';
import { type AuthorizationDetails } from '@cupboard/protocol/grants';
import {
	issuedAccessTokenType,
	refreshTokenGrantType,
	subjectTokenTypeIdToken,
	tokenExchangeGrantType,
	type TokenResponse,
	tokenResponseSchema
} from '@cupboard/protocol/oidc';
import {
	readAccessGrantType,
	type ReadAccessResponse,
	readAccessResponseSchema,
	type ReadResource,
	readResourcesSchema
} from '@cupboard/protocol/read-access';
import {
	type SignupRequest,
	type SignupResponse,
	signupResponseSchema
} from '@cupboard/protocol/signup';
import {
	cacheRemovedVerdictCapability,
	commitAcceptCapabilitiesHeader,
	commitBatchCapability,
	type CommitBlobDeclaration,
	commitCreditCapability,
	concededVerdictCapability,
	publicationCapability,
	type PublicationEntry,
	publicationRefusalReasonsCapability,
	type PushId,
	refusalRetryAfterCapability,
	type UploadId
} from '@cupboard/protocol/upload';
import { type RandomSource } from '@cupboard/shared/backoff';
import { keepAliveFetch } from '@cupboard/shared/keep-alive-fetch';
import {
	readResponseJson,
	readResponseText
} from '@cupboard/shared/response-body';
import {
	isConnectionSetupFailure,
	isTransientResponse,
	type ReplaySafety,
	responseBodyFailureCode,
	retryingFetcher
} from '@cupboard/shared/retry';
import { StatusCodes } from 'http-status-codes';
import { WebSocket } from 'ws';
import { z } from 'zod';

import { throwIfAborted } from '../abort.ts';
import {
	bindingFormFields,
	type SubjectTokenBinding
} from '../auth/bound-sign-in.ts';
import {
	CupboardHttpError,
	CupboardResponseError,
	InvalidCacheNameError,
	MalformedResponseError,
	ResponseSchemaMismatchError,
	UnreachableHostError
} from '../errors.ts';

import {
	type CommitOutcome,
	type CommitSession,
	type CommitSocketConnect,
	type CommitSocketCredentials,
	runCommitSession
} from './commit-socket.ts';
import { type AccessCredential, bearerAttempt } from './credentials.ts';
import {
	type RefreshAttemptOutcome,
	type RefreshRetryTiming,
	type RefreshWindow,
	retryRefresh,
	systemRefreshRetryTiming
} from './refresh-retry.ts';
import {
	reachableFetcher,
	resilientFetcher,
	tokenEndpointFetcher
} from './transport.ts';

export { type AccessCredential, type TokenProvider } from './credentials.ts';

const maximumErrorResponseBytes = 64 * 1024;
const maximumClientResponseBytes = 16 * 1024 * 1024;
const rateLimitStatus: number = StatusCodes.TOO_MANY_REQUESTS;
const badRequestStatus: number = StatusCodes.BAD_REQUEST;

export class CupboardClient {
	static fromUrl(value: URL, options: CupboardClientOptions): CupboardClient {
		return new CupboardClient(new URL(value), options);
	}

	private readonly replaySafeFetcher: typeof fetch;

	private readonly replaySafeTokenFetcher: typeof fetch;

	private readonly replayUnsafeFetcher: typeof fetch;

	private readonly singleAttemptFetcher: typeof fetch;
	readonly #connectSocket: CommitSocketConnect;
	readonly #random?: RandomSource;
	readonly #refreshTiming: RefreshRetryTiming;
	public readonly baseUrl: URL;
	public readonly fetcher: typeof fetch;
	public readonly cache: CacheScope;
	public readonly signal?: AbortSignal;

	constructor(baseUrl: URL, options: CupboardClientOptions) {
		const {
			fetcher = keepAliveFetch,
			cache,
			signal,
			connectSocket = connectCommitSocket,
			random,
			refreshTiming = systemRefreshRetryTiming
		} = options;
		this.baseUrl = baseUrl;
		this.fetcher = fetcher;
		this.cache = cache;
		this.signal = signal;
		this.#connectSocket = connectSocket;
		this.#random = random;
		this.#refreshTiming = refreshTiming;
		this.replaySafeFetcher = resilientFetcher(
			'replay-safe',
			fetcher,
			baseUrl.origin,
			random
		);
		this.replaySafeTokenFetcher = tokenEndpointFetcher(
			fetcher,
			baseUrl.origin,
			random
		);
		this.replayUnsafeFetcher = resilientFetcher(
			'replay-unsafe',
			fetcher,
			baseUrl.origin,
			random
		);
		// The claim in `cupboard init` retries `/signup` 30 times. Retrying each of
		// those calls again here would multiply the time to report an unreachable
		// deployment. `tokenRefresh` times every refresh attempt against the
		// server's grace period, so a refresh must not be repeated here either.
		this.singleAttemptFetcher = reachableFetcher(
			retryingFetcher(fetcher, 'replay-unsafe', {
				trustedOrigin: baseUrl.origin,
				retriesConnectionFailures: false,
				random
			})
		);
	}

	private async fetchText(path: string): Promise<string> {
		throwIfAborted(this.signal);

		const response = await this.replaySafeFetcher(this.resolve(path), {
			signal: this.signal
		});

		if (!response.ok) {
			throw new CupboardHttpError(
				'GET',
				path,
				response.status,
				await readResponseText(response, {
					description: `Cupboard ${path} error response`,
					maximumBytes: maximumErrorResponseBytes,
					signal: this.signal
				}),
				{ ray: rayOf(response) }
			);
		}

		const body = await readResponseText(response, {
			description: `Cupboard ${path} response`,
			maximumBytes: maximumClientResponseBytes,
			signal: this.signal
		});

		return body.trimEnd();
	}

	private selectorScoped(path: string): string {
		if (this.cache.kind === 'default') {
			return path;
		}

		return `/cache/${this.cache.name}${path}`;
	}

	// Append routes to the complete base path. `new URL('/path', base)` would
	// replace a tenant prefix such as `/t/<tenant>`.
	private resolve(path: string): URL {
		const url = new URL(this.baseUrl);
		url.pathname = `${withoutTrailingSlashes(url.pathname)}${path}`;

		return url;
	}

	private socketUrl(path: string): URL {
		const url = this.resolve(path);
		url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';

		return url;
	}

	private connectCommitSession(
		credentials: CommitSocketCredentials,
		options: CommitOptions
	): CommitSession {
		const path = this.selectorScoped('/commit');

		return runCommitSession(
			this.#connectSocket,
			this.socketUrl(path),
			credentials,
			{
				path,
				cacheName: cacheLabel(this.cache),
				timeoutSeconds: options.timeoutSeconds ?? defaultCommitWaitSeconds,
				signal: this.signal,
				onFailure: options.onFailure,
				onWaiting: options.onWaiting,
				pushId: options.pushId
			}
		);
	}

	private async commitSocketCredentials(
		credential: AccessCredential
	): Promise<CommitSocketCredentials> {
		// Declare credit pacing on every upgrade. The server enforces the request
		// declaration even if an intermediary strips the response capability. An
		// `unsupported` frame is the only signal that permits the local window.
		const headers = {
			[commitAcceptCapabilitiesHeader]: `${commitBatchCapability},${commitCreditCapability},${publicationCapability},${publicationRefusalReasonsCapability},${cacheRemovedVerdictCapability},${refusalRetryAfterCapability},${concededVerdictCapability}`
		};
		const authorise = () => bearerAttempt(credential, headers);

		return { initial: await authorise(), authorise };
	}

	// Each caller states whether repeating the request changes what the server
	// has stored, such as a consumed nonce or a refresh family. Only a request
	// whose repeat leaves the server state as a single request would is
	// `replay-safe`.
	private async postTokenForm(
		form: Readonly<Record<string, string>>,
		replaySafety: ReplaySafety
	): Promise<Response> {
		throwIfAborted(this.signal);

		const url = this.resolve('/token');
		const body = new URLSearchParams(form).toString();
		const fetcher =
			replaySafety === 'replay-safe'
				? this.replaySafeTokenFetcher
				: this.replayUnsafeFetcher;
		const response = await fetcher(url, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body,
			redirect: 'manual',
			signal: this.signal
		});

		if (!response.ok) {
			throw await this.tokenError(response, this.signal);
		}

		return response;
	}

	private async tokenError(
		response: Response,
		signal: AbortSignal | undefined
	): Promise<CupboardHttpError> {
		return new CupboardHttpError(
			'POST',
			'/token',
			response.status,
			await readResponseText(response, {
				description: 'Cupboard token error response',
				maximumBytes: maximumErrorResponseBytes,
				signal
			}),
			{ ray: rayOf(response) }
		);
	}

	private async refreshAttempt(
		body: string,
		signal: AbortSignal
	): Promise<RefreshAttemptOutcome<TokenResponse>> {
		try {
			const response = await this.singleAttemptFetcher(this.resolve('/token'), {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body,
				redirect: 'manual',
				signal
			});

			if (
				isTransientResponse(response) &&
				response.status !== rateLimitStatus
			) {
				return {
					kind: 'failed',
					failure: await this.tokenError(response, signal),
					mayHaveBeenProcessed: true,
					response
				};
			}

			if (!response.ok) {
				const failure = await this.tokenError(response, signal);

				if (isRefreshTokenRefusal(failure)) {
					throw failure;
				}

				// The token endpoint's rate limiter answers 429 before it reads the
				// request, so the token handler never received it.
				return {
					kind: 'refused',
					failure,
					mayHaveBeenProcessed: response.status !== rateLimitStatus
				};
			}

			return {
				kind: 'succeeded',
				value: await this.parseJson(
					'/token',
					tokenResponseSchema,
					response,
					signal
				)
			};
		} catch (error) {
			if (error instanceof UnreachableHostError) {
				return {
					kind: 'failed',
					failure: error,
					mayHaveBeenProcessed: !isConnectionSetupFailure(error.cause)
				};
			}

			if (
				error instanceof Error &&
				responseBodyFailureCode(error) !== undefined
			) {
				return { kind: 'failed', failure: error, mayHaveBeenProcessed: true };
			}

			if (error instanceof CupboardResponseError) {
				return { kind: 'refused', failure: error, mayHaveBeenProcessed: true };
			}

			throw error;
		}
	}

	private async parseJson<S extends z.ZodType>(
		path: string,
		schema: S,
		response: Response,
		signal: AbortSignal | undefined = this.signal
	): Promise<z.output<S>> {
		let payload: unknown;

		try {
			payload = await readResponseJson(response, {
				description: `Cupboard ${path} response`,
				maximumBytes: maximumClientResponseBytes,
				signal
			});
		} catch (error) {
			if (error instanceof SyntaxError) {
				throw new MalformedResponseError(path, error);
			}

			throw error;
		}

		const result = schema.safeParse(payload);

		if (!result.success) {
			throw new ResponseSchemaMismatchError(path, result.error);
		}

		return result.data;
	}

	// The route renders the key set with a trailing newline. Individual keys do
	// not contain newlines, so trim it before returning the key set.
	async publicKey(): Promise<string> {
		const source = await this.fetchText('/pubkey');

		return parsePublishedNixPublicKeys(source)
			.map((key) => key.value)
			.join('\n');
	}

	version(): Promise<string> {
		return this.fetchText('/_version');
	}

	/**
	Opens one authenticated WebSocket for path commits and their deferred
	verification results. Each commit resolves after durable acknowledgement;
	its `settled` promise reports final availability.
	*/
	async openCommitSession(
		token: AccessCredential,
		options: CommitOptions = {}
	): Promise<CommitSession> {
		throwIfAborted(this.signal);

		return this.connectCommitSession(
			await this.commitSocketCredentials(token),
			options
		);
	}

	/**
	Commits a single upload over its own session. Used to re-drive one path that
	a push had to renegotiate; the bulk push commits over a shared session.
	*/
	async commit(
		token: AccessCredential,
		target: CommitTarget,
		options: CommitOptions = {}
	): Promise<CommitOutcome> {
		throwIfAborted(this.signal);

		const settle = async (): Promise<CommitOutcome> => {
			const session = this.connectCommitSession(
				await this.commitSocketCredentials(token),
				options
			);

			let outcome: CommitOutcome;
			try {
				outcome = await session.commit(target);
			} catch (error) {
				// An acknowledgement failure leaves no verdict to wait for. Close the
				// one-shot session here; teardown may already have closed the socket.
				session.close();
				throw error;
			}

			// A deferred outcome still needs this socket for its verdict. Close only
			// after `settled`, while leaving that promise's result to the caller.
			const closeOnceSettled = async (): Promise<void> => {
				try {
					await outcome.settled;
				} catch {
					// The caller observes this rejection through `outcome.settled`.
				} finally {
					session.close();
				}
			};

			void closeOnceSettled();

			return outcome;
		};

		return settle();
	}

	/**
	Claims (or idempotently re-claims) global admin of the deployment at the
	bootstrap `POST /signup` endpoint. The endpoint takes no bearer token: it
	requires the claim secret, and the external OIDC subject token identifies
	the principal that claims the deployment. It takes a urlencoded body,
	with the binding of a nonce-bound subject token. The response includes a
	control session for the principal.
	*/
	async signup(
		request: Pick<SignupRequest, 'subject_token' | 'claim_secret'>,
		binding?: SubjectTokenBinding
	): Promise<SignupResponse> {
		throwIfAborted(this.signal);

		const url = this.resolve('/signup');
		const body = new URLSearchParams({
			subject_token: request.subject_token,
			...(request.claim_secret !== undefined && {
				claim_secret: request.claim_secret
			}),
			...bindingFormFields(binding)
		});
		const response = await this.singleAttemptFetcher(url, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: body.toString(),
			redirect: 'manual',
			signal: this.signal
		});

		if (!response.ok) {
			throw new CupboardHttpError(
				'POST',
				'/signup',
				response.status,
				await readResponseText(response, {
					description: 'Cupboard signup error response',
					maximumBytes: maximumErrorResponseBytes,
					signal: this.signal
				}),
				{ ray: rayOf(response) }
			);
		}

		return this.parseJson('/signup', signupResponseSchema, response);
	}

	/**
	Acquires short-lived read authority and configuration facts for exact resources.
	*/
	async acquireReadAccess(
		subjectToken: string,
		resources: readonly ReadResource[]
	): Promise<ReadAccessResponse> {
		const intent = readResourcesSchema.parse(resources);

		const response = await this.postTokenForm(
			{
				grant_type: readAccessGrantType,
				subject_token: subjectToken,
				subject_token_type: subjectTokenTypeIdToken,
				read_resources: JSON.stringify(intent)
			},
			'replay-safe'
		);

		return this.parseJson(
			'/token',
			readAccessResponseSchema.refine(
				(result) =>
					JSON.stringify(
						result.read_resources.map(
							({ state: _state, ...resource }) => resource
						)
					) === JSON.stringify(intent),
				'The read acquisition response must describe exactly the requested resources'
			),
			response
		);
	}

	/**
	Exchanges an external identity for the requested authority at the OAuth
	endpoint. `binding` is the seed and targets of a nonce-bound ID token.
	The server records the nonce of a bound token and refuses a second use of
	it, so a bound exchange is sent once. An exchange without `binding` is
	repeated after a network failure or a transient status other than 429.
	*/
	async tokenExchange(
		subjectToken: string,
		subjectTokenType: string,
		options: {
			readonly authorizationDetails?: AuthorizationDetails;
			readonly binding?: SubjectTokenBinding;
		} = {}
	): Promise<TokenResponse> {
		const { authorizationDetails, binding } = options;
		const response = await this.postTokenForm(
			{
				grant_type: tokenExchangeGrantType,
				subject_token: subjectToken,
				subject_token_type: subjectTokenType,
				...(authorizationDetails !== undefined && {
					authorization_details: JSON.stringify(authorizationDetails)
				}),
				...bindingFormFields(binding)
			},
			binding === undefined ? 'replay-safe' : 'replay-unsafe'
		);

		return this.parseJson('/token', tokenResponseSchema, response);
	}

	/**
	Narrows a token this deployment issued to a subset of its grants. The
	presented token is the subject; the server recognises it by signature and
	confines the new token to `authorizationDetails`, refusing anything the
	presenter could not already do.
	*/
	async tokenExchangeAttenuate(
		currentToken: string,
		authorizationDetails: AuthorizationDetails
	): Promise<TokenResponse> {
		return this.tokenExchange(currentToken, issuedAccessTokenType, {
			authorizationDetails
		});
	}

	/**
	Renews a session at the OAuth `POST /token` endpoint with the RFC 6749
	refresh_token grant. The server rotates the credential on first use. For
	one minute, a retry of the consumed token can return the same successor.
	Callers must persist each successful response.

	`window` says whether an earlier renewal has sent this refresh token, and
	if so, how long ago. The method sends the token only within half of the
	server's grace period after the first attempt. It repeats the request
	after a network failure, a 502, 503 or 504, a response body that fails
	after the headers, or an attempt that takes longer than 10 seconds, with
	at most four repeats.

	In a new window, when the token handler cannot have received any attempt,
	the method calls `window.onNotProcessed` and throws the last failure, or
	the abort reason when the client's signal aborts. That happens when each
	connection, including its TLS handshake, failed or was abandoned before
	the request was written, or when the rate limiter answered 429.

	A 400 `invalid_grant` is thrown as a `CupboardHttpError`. The first
	attempt of a new window also throws any other error response as a
	`CupboardHttpError`, and a body that is not a token response as a
	`MalformedResponseError` or `ResponseSchemaMismatchError`. When the
	renewal stops without a token response in any other case, the method
	throws `SessionRenewalUnconfirmedError` while time is left in the window,
	and `SessionRenewalExpiredError` after it.
	*/
	async tokenRefresh(
		refreshToken: string,
		window: RefreshWindow
	): Promise<TokenResponse> {
		const body = new URLSearchParams({
			grant_type: refreshTokenGrantType,
			refresh_token: refreshToken
		}).toString();

		return retryRefresh((signal) => this.refreshAttempt(body, signal), {
			window,
			timing: this.#refreshTiming,
			host: this.baseUrl.host,
			target: this.resolve('/token').href,
			random: this.#random,
			signal: this.signal
		});
	}
}

export interface CupboardClientOptions {
	readonly fetcher?: typeof fetch;
	// Keep the cache scope separate from `baseUrl`. Resolving an absolute
	// route can discard the base path, including a tenant prefix.
	readonly cache: CacheScope;
	readonly signal?: AbortSignal;
	readonly connectSocket?: CommitSocketConnect;
	readonly random?: RandomSource;
	readonly refreshTiming?: RefreshRetryTiming;
}

/**
The path identity lets a verdict settle the upload even if it arrives before
the acknowledgement.
`retention` is set when the original negotiation response acknowledged
`upload-grace-facts`. On an identity-based reconnect, it asks a capable server
to return the stored grace fact after the pending row has been cleared.
*/
export interface CommitTarget {
	readonly publication?: {
		readonly pushId: PushId;
		readonly entry: PublicationEntry;
	};
	readonly uploadId: UploadId;
	readonly storePathHash: StorePathHash;
	readonly narHash: NixSha256HashString;
	readonly retention?: boolean;
	readonly blob?: CommitBlobDeclaration;
}

export interface CommitOptions {
	/**
	Bounds how long a deferred upload waits for its verdict, and how long the
	session as a whole waits for the server to grant commit capacity.
	*/
	readonly timeoutSeconds?: number;
	/**
	Reports a terminal failure, including a refused handshake.
	*/
	readonly onFailure?: (error: Error) => void;
	/**
	Called when the session starts waiting for commit capacity, and again when
	it stops, so a progress display can report the fact.
	*/
	readonly onWaiting?: (isWaitingForCapacity: boolean) => void;
	/**
	Returns the push ID that the commit session sends with each `renew-uploads`
	request.
	*/
	readonly pushId?: () => Promise<PushId>;
}

const defaultCommitWaitSeconds = 600;

const connectCommitSocket: CommitSocketConnect = (url, headers) =>
	new WebSocket(url, { headers: { ...headers } });

// The server's answer to a refresh token that it does not accept. The caller
// asks the user to sign in again.
function isRefreshTokenRefusal(failure: CupboardHttpError): boolean {
	return (
		failure.status === badRequestStatus &&
		failure.oauthError?.error === 'invalid_grant'
	);
}

// Cloudflare stamps edge responses with `cf-ray`, which ties a server failure to
// its log entry. Local and non-Cloudflare responses can omit the header.
function rayOf(response: Response): string | undefined {
	return response.headers.get('cf-ray') ?? undefined;
}

/**
Parses a local cache name before the CLI constructs a request.
*/
export function cacheNameFor(name: string): CacheName {
	const parsed = cacheNameSchema.safeParse(name);

	if (!parsed.success) {
		throw new InvalidCacheNameError(name);
	}

	return parsed.data;
}

export function cacheLabel(cache: CacheScope): string {
	return cache.kind === 'default' ? '(default)' : cache.name;
}
