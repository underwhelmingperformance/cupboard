import { attestationInfoMaxRequestBytes } from '@cupboard/protocol/attestations';
import { cacheAvailabilityMaxRequestBytes } from '@cupboard/protocol/cache-availability';
import { cacheMetadataMaxRequestBytes } from '@cupboard/protocol/cache-metadata';
import {
	type AuthzMeta,
	readContract,
	readRequestTooLargeErrorCode
} from '@cupboard/protocol/contract';
import { ORPCError } from '@orpc/server';
import { type Context, Hono } from 'hono';
import { StatusCodes } from 'http-status-codes';

import { presentedCredential } from '../auth/credential.ts';
import { keepAliveIn } from '../http/bounded-body.ts';
import { ByteRangeRequest } from '../http/byte-range.ts';
import {
	notFoundResponse,
	parseAttestationDigestName,
	parseNarInfoName,
	parseNarName,
	uncachedNotFoundResponse
} from '../http/http.ts';
import { readDeadline } from '../http/read-deadline.ts';
import { withSpan } from '../observability/span.ts';
import { upstreamTraceAttributes } from '../observability/trace-context.ts';
import { authoriseCredential } from '../orpc/authorise.ts';
import {
	admitContractRequest,
	authenticateOnce,
	ContractRequest
} from '../orpc/contract-request.ts';
import { readOrpcHandler } from '../orpc/handler.ts';
import { publicReadGrants } from '../read/cache-read-grants.ts';
import { narAuthorityForScope, serveNar, serveNarInfo } from '../read/read.ts';

import { tenantServer } from './durable-object.ts';
import { type WorkerHonoEnv } from './hono-env.ts';
import { forwardRead } from './read-forward.ts';
import {
	guardCacheRead,
	readCredentialVerifier,
	type ReadPrincipal
} from './read-verifier.ts';
import {
	cachedTenantRead,
	tenantUncachedRead,
	withoutStoring
} from './tenant-forward.ts';

const minimumErrorStatus: number = StatusCodes.BAD_REQUEST;
const okStatus: number = StatusCodes.OK;

const narInfoRoute = String.raw`/:name{[0-9a-z]+\.narinfo}`;
const attestationInfoRoute = '/api/v1/attestation-info';
const cacheMetadataRoute = '/api/v1/path-info';

/**
The Nix binary-cache routes relative to a selected cache. The worker mounts
this sub-app at each cache prefix, and mount middleware sets the read scope.

Hono answers HEAD by re-dispatching the request to the GET handler with the
body stripped, so a separate HEAD registration would never match.
*/
export const readApp = buildReadApp();

/**
Starts the read deadline on `app` for the narinfo, `attestation-info` and
`path-info` routes of {@link readApp} mounted at `mount`. Register it before
admission so that admission's waits share the deadline; a deadline on the
route inside `readApp` would start only after admission.
*/
export function routeReadDeadlines(
	app: Hono<WorkerHonoEnv>,
	mount: string
): void {
	app.on('GET', `${mount}${narInfoRoute}`, readDeadline);
	app.on(
		'POST',
		[`${mount}${attestationInfoRoute}`, `${mount}${cacheMetadataRoute}`],
		readDeadline
	);
}

function buildReadApp(): Hono<WorkerHonoEnv> {
	const app = new Hono<WorkerHonoEnv>();

	app.get('/nix-cache-info', async (context) => {
		const denied = await guardContentRead(context);

		if (denied !== undefined) {
			return denied;
		}

		return tenantUncachedRead(context, 'admission-budget', true);
	});

	app.get(narInfoRoute, async (context) => {
		const storePathHash = parseNarInfoName(context.req.param('name') ?? '');

		if (storePathHash === undefined) {
			return notFoundResponse();
		}

		return withSpan(
			'narinfo-read',
			{
				...upstreamTraceAttributes(context.req.raw.headers),
				'cupboard.probe.requested_paths': 1
			},
			async (span) => {
				try {
					const denied = await guardContentRead(context);
					const response: Response =
						denied ??
						(isCacheableRead(context)
							? await cachedTenantRead(context, 'narinfo')
							: await serveNarInfo(
									context.req.raw,
									context.env,
									context.get('tenant'),
									context.get('readScope'),
									storePathHash,
									true,
									keepAliveIn(context.executionCtx)
								));
					span.setAttribute('http.response.status_code', response.status);
					span.setAttribute(
						'cupboard.probe.outcome',
						response.status === 404
							? 'missing'
							: response.ok
								? 'found'
								: 'refused'
					);
					return response;
				} catch (error) {
					span.setAttribute('cupboard.probe.outcome', 'error');
					throw error;
				}
			}
		);
	});

	app.get('/nar/:name', async (context) => {
		const nar = parseNarName(context.req.param('name'));

		if (nar === undefined) {
			return notFoundResponse();
		}

		const denied = await guardContentRead(context);

		if (denied !== undefined) {
			return denied;
		}

		const isPublic = isCacheableRead(context);
		const authority = narAuthorityForScope(context.get('readScope'));

		// A Workers Cache hit can answer a ranged request with the whole stored
		// 200. Nix resumes a download with a range after byte 0, and libcurl fails
		// the resume on a whole 200 unless its length equals the resume offset.
		// Serve such a range from R2 here. A range from byte 0 keeps the cached
		// path, where each possible answer is correct.
		if (
			isPublic &&
			ByteRangeRequest.of(context.req.raw)?.startsAfterFirstByte() === true
		) {
			const response = await serveNar(
				context.req.raw,
				context.env,
				context.get('tenant'),
				nar,
				authority,
				false
			);

			return withoutStoringErrors(response);
		}

		if (isPublic) {
			return acceptingRanges(await cachedTenantRead(context, 'nar'));
		}

		return serveNar(
			context.req.raw,
			context.env,
			context.get('tenant'),
			nar,
			authority,
			true
		);
	});

	// Serve signing keys uncached so rotation is visible immediately. One key set
	// signs everything the tenant publishes, so every cache prefix returns it.
	// Signing keys are tenant-wide public metadata.
	app.get('/pubkey', async (context) => {
		const pubkeyUrl = new URL(context.req.url);
		pubkeyUrl.pathname = '/pubkey';

		return forwardRead(context, 'admission-budget', () =>
			tenantServer(context.env, context.get('tenant')).fetch(
				new Request(pubkeyUrl, context.req.raw)
			)
		);
	});

	// Path and cache deletion can change attestation lists and bundle references,
	// so neither response is cached. Malformed names fall through to the tenant
	// Durable Object's normal routing.
	app.get('/attestations/:hash', async (context, next) => {
		if (
			parseNarInfoName(`${context.req.param('hash')}.narinfo`) === undefined
		) {
			return next();
		}

		const denied = await guardContentRead(context);

		return denied ?? tenantUncachedRead(context, 'admission-budget');
	});

	app.get('/attestation-bundles/:digest', async (context, next) => {
		if (parseAttestationDigestName(context.req.param('digest')) === undefined) {
			return next();
		}

		const denied = await guardContentRead(context);

		if (denied !== undefined) {
			return denied;
		}

		return tenantUncachedRead(context, 'admission-budget', true);
	});

	app.post(
		attestationInfoRoute,
		serveReadProbe(
			readContract.attestationInfo['~orpc'].meta,
			attestationInfoMaxRequestBytes
		)
	);
	app.post(
		'/api/v1/missing-paths',
		serveReadProbe(
			readContract.missingPaths['~orpc'].meta,
			cacheAvailabilityMaxRequestBytes
		)
	);
	app.post(
		cacheMetadataRoute,
		serveReadProbe(
			readContract.pathInfo['~orpc'].meta,
			cacheMetadataMaxRequestBytes
		)
	);

	return app;
}

/**
Serves a read probe through the read contract's handler. The handler's
routes are relative to the cache URL, so the request's cache prefix is the
handler's prefix. The request is admitted and authorised against
`authority`, the probe's authority in the contract, before the handler
reads a body of at most `maximumBytes`.
*/
function serveReadProbe(authority: AuthzMeta, maximumBytes: number) {
	return async (context: Context<WorkerHonoEnv>): Promise<Response> => {
		const authorise = authenticateOnce(() =>
			authoriseReadProbe(context, authority)
		);
		const contract = new ContractRequest(
			context.req.raw,
			authorise,
			maximumBytes
		);
		const scope = context.get('readScope').scope;
		const { matched: isMatched, response } = await readOrpcHandler.handle(
			contract.request,
			{
				prefix: `/t/${context.get('tenant')}${scope.kind === 'named' ? `/cache/${scope.name}` : ''}`,
				context: { hono: context, authorise, logger: context.get('logger') }
			}
		);

		if (!isMatched) {
			return notFoundResponse();
		}

		return contract.isOversize ? readRequestTooLarge(maximumBytes) : response;
	};
}

// Authentication runs within what admission left of its budget, so admission
// and the check of a read token together end before the client's attempt does.
async function authoriseReadProbe(
	context: Context<WorkerHonoEnv>,
	authority: AuthzMeta
): Promise<ReadPrincipal> {
	admitContractRequest(context.req.raw);
	const scope = context.get('readScope');
	const principal = await context.get('admissionDeadline').run(
		() =>
			authoriseCredential(
				() => presentedCredential(context.req.raw),
				readCredentialVerifier(context.env, context.get('tenant')),
				authority,
				{},
				{
					pathCache: {
						scope: scope.scope,
						isAbsent: context.get('isCacheDeleted')
					},
					publicGrants: () => publicReadGrants(scope)
				}
			),
		'read.authentication'
	);
	context.set('readPrincipal', principal);

	return principal;
}

// The contract handler answers a body over the limit with a parse error, so
// the probe replaces that response with the contract's typed refusal.
function readRequestTooLarge(maximumBytes: number): Response {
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

// Authentication runs within what admission left of its budget, so admission
// and the check of a read token together end before the client's attempt does.
async function guardRead(
	context: Context<WorkerHonoEnv>
): Promise<Response | undefined> {
	const decision = await context
		.get('admissionDeadline')
		.run(
			() =>
				guardCacheRead(
					context.env,
					context.get('tenant'),
					context.req.raw,
					context.get('readScope'),
					context.get('isCacheDeleted')
				),
			'read.authentication'
		);

	if (decision.kind === 'refused') {
		return decision.response;
	}

	context.set('readPrincipal', decision.principal);

	return undefined;
}

/**
Deletion retains credentials and removes content asynchronously.
Authentication can therefore succeed while objects remain. Return 404
before object-serving code can expose those residual objects.
*/
async function guardContentRead(
	context: Context<WorkerHonoEnv>
): Promise<Response | undefined> {
	const denied = await guardRead(context);

	if (denied !== undefined) {
		return denied;
	}

	return context.get('isCacheDeleted') ? uncachedNotFoundResponse() : undefined;
}

// Only unauthenticated public reads may enter Workers Cache. The cache-owning
// tenant Worker handles those reads, except a NAR request for a range after
// byte 0, which the control Worker serves from R2. The control Worker serves
// all other reads with `no-store`.
function isCacheableRead(context: Context<WorkerHonoEnv>): boolean {
	return context.get('readScope').access === 'public';
}

/**
Applies the tenant Worker's error policy to a public NAR read that the
control Worker serves itself: no error response may enter a cache.
*/
function withoutStoringErrors(response: Response): Response {
	return response.status >= minimumErrorStatus
		? withoutStoring(response)
		: response;
}

/**
Adds `Accept-Ranges: bytes` to a full NAR response from Workers Cache.

Workers Cache can return a response that an earlier release stored without
the header, and it stays fresh for a year. Nix resumes a download only when
the interrupted response had the header.
*/
function acceptingRanges(response: Response): Response {
	if (response.status !== okStatus || response.headers.has('accept-ranges')) {
		return response;
	}

	const headers = new Headers(response.headers);
	headers.set('accept-ranges', 'bytes');

	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers
	});
}
