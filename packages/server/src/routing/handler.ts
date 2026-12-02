import {
	cacheNameSchema,
	type CacheScope,
	type TenantId,
	tenantIdSchema
} from '@cupboard/nix-store/scalars';
import { attestationInfoCapability } from '@cupboard/protocol/attestations';
import {
	reuseViewAvailabilityMaxRequestBytes,
	type ReuseViewAvailabilityRequest,
	reuseViewAvailabilityRequestSchema
} from '@cupboard/protocol/cache-availability';
import {
	cacheMetadataCapability,
	cacheMetadataCapabilityHeader
} from '@cupboard/protocol/cache-metadata';
import { dependencySourcesCapability } from '@cupboard/protocol/dependency-status';
import { type TenantStatus } from '@cupboard/protocol/tenants';
import { uploadRequestMaxPathsHeader } from '@cupboard/protocol/upload';
import { discardResponseBody } from '@cupboard/shared/cleanup';
import {
	readResponseBytes,
	RemoteBodyTooLargeError
} from '@cupboard/shared/response-body';
import { eq } from 'drizzle-orm';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { type Context, Hono } from 'hono';
import { createMiddleware } from 'hono/factory';

import { NarReadBufferPool } from '../blob/nar-read-buffers.ts';
import { buildVersion } from '../build-info.generated.ts';
import { controlApp } from '../control/control-app.ts';
import * as d1Schema from '../db/d1-schema.ts';
import { readWithOneRetry } from '../db/transient.ts';
import { boundedWorkerEnv } from '../do/bounded-io.ts';
import {
	type DeadlineClock,
	SharedDeadline,
	systemClock,
	withinReadDeadline,
	withoutForwardDeadline
} from '../do/deadline.ts';
import {
	type NegotiateHints,
	negotiateHintsHeader
} from '../do/negotiate-hints.ts';
import { withOperationCost } from '../do/operation-cost.ts';
import {
	subrequestsAvailable,
	withSubrequestSlice
} from '../do/subrequest-slice.ts';
import {
	CrossSiteRequestError,
	InsecureTransportError,
	MetadataScopeChangedError,
	TenantWritesStoppedError,
	UnsupportedRequestMediaTypeError
} from '../errors.ts';
import { serverErrorHandler } from '../http/error-response.ts';
import { faultResponses, forwardedResponse } from '../http/fault-response.ts';
import {
	notFoundResponse,
	TextBody,
	textResponse,
	uncachedNotFoundResponse
} from '../http/http.ts';
import {
	loggerMiddleware,
	recordMethodCost,
	requestCostMiddleware,
	rootLogger
} from '../observability/logging.ts';
import { withPublicRequest } from '../observability/request-context.ts';
import { canUseLoopbackHttp } from '../oidc/issuer-policy.ts';
import { admitContractRequest } from '../orpc/contract-request.ts';
import { readProbeErrorResponse } from '../orpc/error-bridge.ts';
import { readRequestBudgetMs } from '../policy/streaming.ts';
import { subrequestsPerInvocation } from '../policy/subrequests.ts';
import { uploadRequestSubrequestsFor } from '../policy/upload-pages.ts';

import { admitTenant, type TenantEntry, tenantRefusal } from './admission.ts';
import {
	answerAvailabilityInChunks,
	forwardedHeaders,
	reuseViewAvailabilityChunkSizeFor
} from './chunked-availability.ts';
import {
	answerUploadsInChunks,
	isBuildInputsRequest,
	uploadRequestMaxPathsFor
} from './chunked-uploads.ts';
import { tenantServer } from './durable-object.ts';
import { type WorkerHonoEnv } from './hono-env.ts';
import { computeNegotiateHints } from './negotiate-hints.ts';
import { readApp, routeReadDeadlines } from './read-app.ts';
import { forwardRead } from './read-forward.ts';
import { enqueueMaintenanceJobs, handleMaintenanceQueue } from './scheduled.ts';
import { sizeBoundTenantRoutes } from './size-bound-routes.ts';
import {
	innerRequest,
	innerUploadRequest,
	tenantUncachedRead,
	withoutStoring
} from './tenant-forward.ts';
import {
	isLiteralNamespacePath,
	parseNamedCachePath,
	parseTenantPath
} from './tenant-routing.ts';
import { limitTokenRequests } from './token-rate-limit.ts';

const healthBody = new TextBody('ok\n');
const versionBody = new TextBody(`${buildVersion}\n`);
const uploadPreviewPathPattern = /^(?:\/cache\/[^/]+)?\/uploads\/preview$/u;
const cacheAvailabilityPathPattern =
	/^(?:(?:\/cache\/[^/]+)|(?:\/reuse\/[^/]+))?\/api\/v1\/missing-paths$/u;
const attestationInfoPathPattern =
	/^(?:\/cache\/[^/]+)?\/api\/v1\/attestation-info$/u;
const cacheMetadataPathPattern =
	/^(?:(?:\/cache\/[^/]+)|(?:\/reuse\/[^/]+))?\/api\/v1\/path-info$/u;

const strictTransportSecurity = 'max-age=31536000';

const readAppMounts = ['/t/:tenant', '/t/:tenant/cache/:cacheName'] as const;

const httpsOnly = createMiddleware<WorkerHonoEnv>(async (context, next) => {
	if (new URL(context.req.url).protocol !== 'https:') {
		if (!canUseLoopbackHttp(context.env)) {
			throw new InsecureTransportError();
		}

		await next();
		return;
	}

	await next();

	// Do not rebuild a WebSocket upgrade response: that detaches its socket.
	if (context.res.webSocket !== null) {
		return;
	}

	const headers = new Headers(context.res.headers);
	headers.set('strict-transport-security', strictTransportSecurity);
	context.res = new Response(context.res.body, {
		status: context.res.status,
		statusText: context.res.statusText,
		headers
	});
});

/**
Builds the control Worker's app. `control` is the app for the bare-host control
surface, which this app mounts after its own routes. A test passes a control app
with an extra route.
*/
export function buildApp(
	clock: DeadlineClock,
	control: typeof controlApp = controlApp
): Hono<WorkerHonoEnv> {
	const app = new Hono<WorkerHonoEnv>();

	app.onError(serverErrorHandler);
	app.notFound(() => notFoundResponse());
	app.use(faultResponses);
	app.use(requestCostMiddleware);

	// Initialise logging before admission so early refusals include request fields.
	// Add the tenant field only after the slug is admitted.
	app.use(loggerMiddleware);
	app.use(httpsOnly);
	app.on('POST', ['/token', '/signup', '/revoke'], (context, next) =>
		limitTokenRequests(context, { kind: 'control' }, next)
	);
	app.on('POST', ['/t/:tenant/token', '/t/:tenant/revoke'], (context, next) =>
		limitTokenRequests(
			context,
			{ kind: 'tenant', tenant: context.req.param('tenant') },
			next
		)
	);
	app.use('/t/:tenant/*', async (context, next) => {
		await next();
		if (
			!/\/(?:[^/]+\.narinfo|nix-cache-info|api\/v1\/(?:missing-paths|attestation-info|path-info))$/u.test(
				new URL(context.req.url).pathname
			)
		) {
			return;
		}
		const headers = new Headers(context.res.headers);
		headers.set(
			cacheMetadataCapabilityHeader,
			`${cacheMetadataCapability} ${attestationInfoCapability} ${dependencySourcesCapability}`
		);
		context.res = new Response(context.res.body, {
			status: context.res.status,
			statusText: context.res.statusText,
			headers
		});
	});

	// Keep `/_health` as an alias for the conventional `/healthz` endpoint.
	// Liveness is public and performs no dependency checks; the authenticated
	// control check reports database readiness.
	app.on('GET', ['/_health', '/healthz'], (context) =>
		textResponse(context.req.raw, healthBody, {
			'content-type': 'text/plain; charset=utf-8',
			'cache-control': 'no-store'
		})
	);
	app.get('/_version', (context) =>
		textResponse(context.req.raw, versionBody, {
			'content-type': 'text/plain; charset=utf-8',
			'cache-control': 'no-store'
		})
	);

	// RFC 8414 inserts the well-known component before a path-based issuer.
	// Keep the older appended spelling below for existing clients, but publish
	// and serve the standard tenant metadata URL here.
	app.get(
		'/.well-known/oauth-authorization-server/t/:tenant',
		async (context) => {
			const slug = context.req.param('tenant');
			const tenant = tenantIdSchema.safeParse(slug);
			// This document publishes the tenant issuer as a string. Serve it only
			// when the raw path segment is the canonical spelling of the slug.
			const rawSlug = new URL(context.req.url).pathname.split('/').at(-1);

			if (rawSlug !== slug || !tenant.success) {
				return notFoundResponse();
			}

			const deadline = new SharedDeadline(readRequestBudgetMs, clock.now);
			const admission = await admitTenant(
				context.env,
				context.executionCtx,
				tenant.data,
				{ kind: 'default' },
				deadline
			);

			if (admission?.entry.status !== 'active') {
				return uncachedNotFoundResponse();
			}

			const inner = new URL(context.req.url);
			inner.pathname = '/.well-known/oauth-authorization-server';
			const response = await withinReadDeadline(deadline, () =>
				forwardedResponse(
					context,
					tenantServer(context.env, tenant.data).fetch(
						new Request(inner, context.req.raw)
					)
				)
			);
			const headers = new Headers(response.headers);
			headers.set('cache-control', 'no-store');

			return new Response(response.body, {
				status: response.status,
				statusText: response.statusText,
				headers
			});
		}
	);

	for (const mount of readAppMounts) {
		routeReadDeadlines(app, mount);
	}

	// The membership filter and KV marker reject unknown tenant slugs before a
	// request can create a Durable Object. Every remaining request reads the
	// authoritative D1 row, so a status change applies to reads and writes without
	// waiting for the negative caches to refresh. `parseTenantPath` reads the raw
	// pathname and rejects an encoded slug.
	app.use('/t/:tenant/*', async (context, next) => {
		const requestUrl = new URL(context.req.url);
		const route = parseTenantPath(requestUrl.pathname);

		if (route === undefined) {
			return notFoundResponse();
		}

		// Every read needs the addressed cache's access, lifecycle version and, for
		// a private cache, its read verifier. Pass the cache parsed from the raw
		// path so admission reads its rows alongside the tenant row, in one D1
		// batch, before any route runs.
		const namedCache = parseNamedCachePath(route.rest);
		const cacheScope: CacheScope = namedCache?.scope ?? { kind: 'default' };
		const admissionDeadline = new SharedDeadline(
			readRequestBudgetMs,
			clock.now
		);
		const admission = await admitTenant(
			context.env,
			context.executionCtx,
			route.tenant,
			cacheScope,
			admissionDeadline
		);

		if (admission === undefined) {
			return uncachedNotFoundResponse();
		}

		const { entry, fresh, cache, cacheVersion } = admission;

		if (
			isTenantRead(context.req.method, route.rest) &&
			entry.status !== 'active'
		) {
			return uncachedNotFoundResponse();
		}

		context.set('tenant', route.tenant);
		context.set('admissionDeadline', admissionDeadline);
		context.set('clock', clock);
		context.set('tenantEntry', entry);
		context.set('tenantEntryFresh', fresh);
		context.set('tenantRest', route.rest);
		context.set('readScope', {
			scope: cacheScope,
			access: cache?.access ?? 'private',
			generation: cacheVersion.generation
		});
		context.set('isCacheDeleted', cache?.isDeleted ?? true);
		context.set('cacheVersion', cacheVersion);
		context.set('logger', context.get('logger').with({ tenant: route.tenant }));

		await next();
	});

	// Require the literal spelling for every method because admission parses the
	// raw path while Hono uses decoded segments.
	const requireLiteralCachePath = createMiddleware<WorkerHonoEnv>(
		async (context, next) => {
			const name = cacheNameSchema.safeParse(context.req.param('cacheName'));

			if (
				!name.success ||
				!isLiteralNamespacePath(context.get('tenantRest'), 'cache', name.data)
			) {
				return notFoundResponse();
			}

			return next();
		}
	);

	app.use('/t/:tenant/cache/:cacheName/*', requireLiteralCachePath);

	for (const { method, path } of sizeBoundTenantRoutes()) {
		app.on(method, path, (_context, next) => withoutForwardDeadline(next));
	}

	// Fetch discovery and signing keys from the tenant Durable Object without
	// caching them. Discovery uses the stored issuer, so an alias cannot advertise
	// another identity.
	app.get('/t/:tenant/.well-known/oauth-authorization-server', (context) =>
		tenantUncachedRead(context, 'admission-budget', true)
	);
	app.get('/t/:tenant/.well-known/jwks.json', (context) =>
		tenantUncachedRead(context, 'admission-budget')
	);

	for (const mount of readAppMounts) {
		app.route(mount, readApp);
	}

	// Require the literal spelling of the namespace and view name, as for cache
	// routes.
	app.use('/t/:tenant/reuse/:view/*', async (context, next) => {
		if (
			!isLiteralNamespacePath(
				context.get('tenantRest'),
				'reuse',
				context.req.param('view')
			)
		) {
			return withoutStoring(notFoundResponse());
		}

		await next();
	});

	// The Durable Object resolves the view's access and authenticates private
	// views. Reuse-view responses are never cached because a view or a selected
	// cache can change without a purge key for this URL. A private view's guard
	// reads D1 with one retry, up to 30 seconds, which exceeds the read budget.
	const serveReuse = (context: Context<WorkerHonoEnv>): Promise<Response> =>
		tenantUncachedRead(context, 'none', true);

	app.get('/t/:tenant/reuse/:view/nix-cache-info', serveReuse);
	app.get(
		String.raw`/t/:tenant/reuse/:view/:name{[0-9a-z]+\.narinfo}`,
		serveReuse
	);
	app.get('/t/:tenant/reuse/:view/nar/:name', serveReuse);
	// The object authenticates each chunk of a private view's page as it
	// authenticates every other read of the view.
	app.post('/t/:tenant/reuse/:view/api/v1/missing-paths', async (context) =>
		withoutStoring(await answerReuseViewAvailability(context))
	);
	app.post('/t/:tenant/reuse/:view/api/v1/path-info', async (context) => {
		const target = new URL(context.req.url);
		target.pathname = context.get('tenantRest');
		// The object reads every candidate of every requested path.
		const response = await forwardRead(context, 'none', () =>
			tenantServer(context.env, context.get('tenant')).fetch(
				new Request(target, context.req.raw)
			)
		);
		try {
			if (
				response.ok &&
				(await tenantStatus(context.env, context.get('tenant'))) !== 'active'
			) {
				throw new MetadataScopeChangedError();
			}
		} catch (error) {
			await discardResponseBody(response);

			if (error instanceof MetadataScopeChangedError) {
				return readProbeErrorResponse(error);
			}

			throw error;
		}
		return withoutStoring(response);
	});
	app.all('/t/:tenant/reuse/*', () => uncachedNotFoundResponse());

	// Compute shared D1 hints on the Worker before entering the tenant Durable
	// Object. If hint preparation or the deployment-skew RPC fails, dispatch
	// without them and let the Durable Object read authoritative facts.
	app.on(
		'POST',
		['/t/:tenant/uploads', '/t/:tenant/cache/:cacheName/uploads'],
		async (context) => {
			const tenant = context.get('tenant');
			const writeStatus = admittedWriteStatus(context);

			// Skip advisory hint reads when fresh admission already found an inactive
			// tenant. The write gate still produces the authoritative refusal.
			if (writeStatus !== undefined && writeStatus !== 'active') {
				return dispatchTenant(context, innerRequest(context), writeStatus);
			}
			const confirmedStatus =
				writeStatus ?? (await tenantStatus(context.env, tenant));

			if (confirmedStatus !== 'active') {
				throw new TenantWritesStoppedError(tenant, confirmedStatus);
			}

			const availableSubrequests = uploadRequestSubrequestsFor(
				subrequestsPerInvocation(context.env),
				subrequestsAvailable()
			);
			const maxPaths = uploadRequestMaxPathsFor(
				availableSubrequests,
				isBuildInputsRequest(context.req.raw)
			);
			let pageTemplate: Request | undefined;
			// Each page goes to the object as JSON, so the object cannot check
			// the original's media type.
			admitContractRequest(context.req.raw);
			const chunked = await answerUploadsInChunks(
				context.req.raw,
				'negotiate',
				(body) => {
					pageTemplate ??= innerUploadRequest(context);

					return dispatchTenant(
						context,
						uploadPageRequest(pageTemplate, body),
						confirmedStatus
					);
				},
				availableSubrequests
			);

			if (chunked.kind === 'answered') {
				return withUploadRequestLimit(chunked.response, maxPaths);
			}

			// A client without build inputs is answered as before: the hints read a
			// copy of its original body before the request is forwarded. For any
			// other client the Worker has read the body, and the hints use the
			// request that it validated.
			const { body } = chunked;
			let hints: NegotiateHints | undefined;

			if (body === undefined || body.input !== undefined) {
				hints = await computeNegotiateHints(
					context.req.raw,
					context.env,
					tenant,
					context.get('readScope').scope,
					body?.input
				);
			}

			const inner =
				body === undefined
					? innerRequest(context)
					: innerUploadRequest(context, body.bytes);

			if (hints !== undefined) {
				try {
					const token = await tenantServer(
						context.env,
						tenant
					).stageNegotiateHints(hints);
					inner.headers.set(negotiateHintsHeader, token);
				} catch {
					// Hints are advisory; fall back to authoritative reads in the tenant.
				}
			}

			return withUploadRequestLimit(
				await dispatchTenant(context, inner, confirmedStatus),
				maxPaths
			);
		}
	);

	app.on(
		'POST',
		[
			'/t/:tenant/uploads/preview',
			'/t/:tenant/cache/:cacheName/uploads/preview'
		],
		async (context) => {
			const availableSubrequests = uploadRequestSubrequestsFor(
				subrequestsPerInvocation(context.env),
				subrequestsAvailable()
			);
			const maxPaths = uploadRequestMaxPathsFor(
				availableSubrequests,
				isBuildInputsRequest(context.req.raw)
			);
			let pageTemplate: Request | undefined;
			// Each page goes to the object as JSON, so the object cannot check
			// the original's media type.
			admitContractRequest(context.req.raw);
			const chunked = await answerUploadsInChunks(
				context.req.raw,
				'preview',
				(body) => {
					pageTemplate ??= innerUploadRequest(context);

					return forwardToTenant(
						context,
						uploadPageRequest(pageTemplate, body)
					);
				},
				availableSubrequests
			);

			return withUploadRequestLimit(
				chunked.kind === 'answered'
					? chunked.response
					: await forwardToTenant(
							context,
							chunked.body === undefined
								? innerRequest(context)
								: innerUploadRequest(context, chunked.body.bytes)
						),
				maxPaths
			);
		}
	);

	// Keep the fallback last so specialised read routes can apply their cache
	// policy before Durable Object dispatch.
	app.all('/t/:tenant/*', (context) =>
		dispatchTenant(context, innerRequest(context), admittedWriteStatus(context))
	);

	app.route('/', control);

	return app;
}

// Workers apply the memory limit per isolate, and concurrent queue invocations
// can run in the same isolate. Every verification in the isolate must
// therefore use this pool, which code below the entrypoint receives as an
// argument. Module state is per isolate, so each isolate gets its own pool.
const narReadBuffers = new NarReadBufferPool();

function withUploadRequestLimit(
	response: Response,
	maxPaths: number
): Response {
	const headers = new Headers(response.headers);
	headers.set(uploadRequestMaxPathsHeader, String(maxPaths));
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers
	});
}

function uploadPageRequest(inner: Request, body: unknown): Request {
	const headers = new Headers(inner.headers);
	headers.delete('content-length');
	headers.set('content-type', 'application/json');

	return new Request(inner.url, {
		method: 'POST',
		headers,
		body: JSON.stringify(body)
	});
}

/**
Removes `Last-Modified` from a response before it reaches the client.

Earlier versions of the tenant Worker and its Durable Object set
`Last-Modified` to the R2 upload time of objects that tenants share. During a
deployment the control Worker can relay a response from an earlier version, and
Workers Cache can return a response that an earlier version stored under a
current key. Removing the header here covers every relayed response, whichever
version produced it.
*/
function withoutLastModified(response: Response): Response {
	// Do not rebuild a WebSocket upgrade response: that detaches its socket.
	if (response.webSocket !== null || !response.headers.has('last-modified')) {
		return response;
	}

	const headers = new Headers(response.headers);
	headers.delete('last-modified');

	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers
	});
}

// An `If-Range` value is an entity tag when it starts with a quote, optionally
// after the weak prefix, and an HTTP date otherwise (RFC 9110, section 13.1.5).
const entityTagPattern = /^(?:W\/)?"/u;

// The members of an `If-None-Match` list: entity tags and the `*` wildcard.
const entityTagListPattern = /(?:W\/)?"[^"]*"|\*/gu;

// The bare R2 ETag that earlier versions sent: the MD5 of a single put, or the
// part digest and part count of a multipart upload. Current responses prefix
// the MD5 with `md5:`, and other responses use `sha256:`.
const legacyEtagPattern = /^(?:W\/)?"[0-9a-f]{32}(?:-\d+)?"$/u;

function isLegacyRangeCondition(ifRange: string): boolean {
	return !entityTagPattern.test(ifRange) || legacyEtagPattern.test(ifRange);
}

function currentEntityTags(ifNoneMatch: string): string | undefined {
	const tags = (ifNoneMatch.match(entityTagListPattern) ?? []).filter(
		(tag) => !legacyEtagPattern.test(tag)
	);

	return tags.length === 0 ? undefined : tags.join(', ');
}

/**
Removes conditions that an earlier release answered from facts about a shared
object, before any route sees the request.

During a deployment the control Worker can forward a request to an earlier
version of the tenant Worker or its Durable Object. That version compared
`If-Modified-Since` with the R2 upload time of objects that tenants share, so
its choice between 200 and 304 reveals that time. It also answered its bare R2
ETag with 304, so a downstream cache that revalidates a response stored before
this release keeps that response's `Last-Modified`.

Remove `If-Modified-Since` and `If-Unmodified-Since`, and remove the legacy
ETags from `If-None-Match`. Remove an `If-Range` that contains a date or a
legacy ETag together with its `Range`, so the response is the full
representation. Other entity tags depend only on the stored bytes and remain.
*/
function withoutLegacyConditions(request: Request): Request {
	const ifNoneMatch = request.headers.get('if-none-match');
	const ifRange = request.headers.get('if-range');
	const headers = new Headers(request.headers);
	headers.delete('if-modified-since');
	headers.delete('if-unmodified-since');
	headers.delete('if-none-match');

	const kept =
		ifNoneMatch === null ? undefined : currentEntityTags(ifNoneMatch);

	if (kept !== undefined) {
		headers.set('if-none-match', kept);
	}

	if (ifRange !== null && isLegacyRangeCondition(ifRange)) {
		headers.delete('if-range');
		headers.delete('range');
	}

	return new Request(request, { headers });
}

function hasConditions(request: Request): boolean {
	return [
		'if-modified-since',
		'if-unmodified-since',
		'if-none-match',
		'if-range'
	].some((header) => request.headers.has(header));
}

function withoutRevealingConditions(request: Request): Request {
	return hasConditions(request) ? withoutLegacyConditions(request) : request;
}

/**
Returns the control Worker's handlers. `clock` starts and waits out the
deadlines of requests that the Worker forwards to the tenant object.
*/
export function controlWorker(clock: DeadlineClock = systemClock) {
	const app = buildApp(clock);

	return {
		fetch: async (request: Request, env: Env, ctx: ExecutionContext) =>
			withoutLastModified(
				await withPublicRequest(
					withoutRevealingConditions(request),
					(internal) =>
						withSubrequestSlice(
							() =>
								app.fetch(internal, boundedWorkerEnv(env, clock.delay), ctx),
							{
								subrequests: subrequestsPerInvocation(env)
							}
						)
				)
			),

		async scheduled(_controller, env) {
			// Enqueue bounded jobs so execution failures retry per message rather than
			// repeating the whole cron plan.
			await withSubrequestSlice(
				() =>
					withOperationCost(
						'cron-enqueue',
						() => enqueueMaintenanceJobs(boundedWorkerEnv(env)),
						(cost) => {
							recordMethodCost(
								rootLogger().with({ method: 'cron-enqueue' }),
								cost
							);
						}
					),
				{ subrequests: subrequestsPerInvocation(env) }
			);
		},

		async queue(batch, env) {
			await withSubrequestSlice(
				() =>
					handleMaintenanceQueue(batch, boundedWorkerEnv(env), narReadBuffers),
				{ subrequests: subrequestsPerInvocation(env) }
			);
		}
	} satisfies ExportedHandler<Env>;
}

const handlers = controlWorker();

export default handlers;

// The object resolves the view, authorises each chunk and answers it. The
// Worker sends a page that it cannot parse, or a page without hashes, to the
// object unchanged as one chunk. An empty page splits into no chunks, so the
// object would not see it, and the object must admit and authorise every
// page.
//
// The Worker forwards two kinds of request to the object unread. Only the
// object can authorise against the view, and it must do so before it refuses
// a body over the limit, so the Worker measures a clone of the body and
// forwards the original when it is too large. The Worker also forwards a
// request that admission refuses, so the object's contract handler reports the
// refusal in the same error form as the cache probes.
async function answerReuseViewAvailability(
	context: Context<WorkerHonoEnv>
): Promise<Response> {
	const original = context.req.raw;

	if (!isAdmittedContractRequest(original)) {
		return forwardReuseViewPage(context, original.body);
	}

	const body = await reuseViewAvailabilityBody(original.clone());

	if (body === undefined) {
		return forwardReuseViewPage(context, original.body);
	}

	await original.body?.cancel();
	const request = parsedReuseViewAvailabilityRequest(body);

	if (request === undefined || request.storePathHashes.length === 0) {
		return forwardReuseViewPage(context, body);
	}

	const result = await answerAvailabilityInChunks(
		context,
		request.storePathHashes,
		reuseViewAvailabilityChunkSizeFor(subrequestsPerInvocation(context.env))
	);

	if (result.kind === 'refused') {
		return result.response;
	}

	return Response.json(result.answer);
}

function isAdmittedContractRequest(request: Request): boolean {
	try {
		admitContractRequest(request);

		return true;
	} catch (error) {
		if (
			error instanceof CrossSiteRequestError ||
			error instanceof UnsupportedRequestMediaTypeError
		) {
			return false;
		}

		throw error;
	}
}

// Sends a reuse-view availability page to the object as one request with the
// original request's headers.
function forwardReuseViewPage(
	context: Context<WorkerHonoEnv>,
	body: BodyInit | null
): Promise<Response> {
	const target = new URL(context.req.url);
	target.pathname = context.get('tenantRest');

	return forwardRead(context, 'none', () =>
		tenantServer(context.env, context.get('tenant')).fetch(
			new Request(target, {
				method: 'POST',
				headers: forwardedHeaders(context.req.raw),
				body
			})
		)
	);
}

// Returns the body of a reuse-view availability request, or undefined when
// it exceeds the request limit.
async function reuseViewAvailabilityBody(
	request: Request
): Promise<Uint8Array | undefined> {
	try {
		return await readResponseBytes(request, {
			description: 'Reuse-view availability request',
			maximumBytes: reuseViewAvailabilityMaxRequestBytes
		});
	} catch (error) {
		if (error instanceof RemoteBodyTooLargeError) {
			return undefined;
		}

		throw error;
	}
}

function parsedReuseViewAvailabilityRequest(
	body: Uint8Array
): ReuseViewAvailabilityRequest | undefined {
	try {
		return reuseViewAvailabilityRequestSchema.safeParse(
			JSON.parse(
				new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(body)
			)
		).data;
	} catch (error) {
		if (error instanceof SyntaxError || error instanceof TypeError) {
			return undefined;
		}

		throw error;
	}
}

// Sends `request` to the tenant's Durable Object. The object logs its own 5xx
// responses, so the response is marked as forwarded.
function forwardToTenant(
	context: Context<WorkerHonoEnv>,
	request: Request
): Promise<Response> {
	return forwardedResponse(
		context,
		tenantServer(context.env, context.get('tenant')).fetch(request)
	);
}

// Confirm mutable requests against authoritative D1 status before Durable
// Object dispatch. The tenant Durable Object then applies its own authorisation.
async function dispatchTenant(
	context: Context<WorkerHonoEnv>,
	inner: Request,
	// Current admission supplies status from this request's D1 read. If an
	// admission source cannot prove its status is authoritative, dispatch reads D1
	// before a write.
	admittedStatus?: TenantEntry['status']
): Promise<Response> {
	const { env } = context;
	const tenant = context.get('tenant');

	if (isTenantWrite(inner)) {
		const status = admittedStatus ?? (await tenantStatus(env, tenant));

		if (status !== 'active' && !isRevocationWhileSuspended(inner, status)) {
			throw new TenantWritesStoppedError(tenant, status);
		}
	}

	return forwardToTenant(context, inner);
}

// A suspended tenant can resume, so a refresh token revoked during the
// suspension must not work again afterwards. Suspension changes only the D1
// status, and the tenant object can still revoke the family.
function isRevocationWhileSuspended(
	inner: Request,
	status: TenantStatus | undefined
): boolean {
	return (
		status === 'suspended' &&
		inner.method === 'POST' &&
		new URL(inner.url).pathname === '/revoke'
	);
}

// Returns the admitted status only when it came from this request's D1 read.
// An unproven status therefore cannot bypass the authoritative write check.
function admittedWriteStatus(
	context: Context<WorkerHonoEnv>
): TenantEntry['status'] | undefined {
	return context.get('tenantEntryFresh')
		? context.get('tenantEntry').status
		: undefined;
}

// Read-only POST probes bypass the write gate. A WebSocket upgrade
// is sent as a GET request, but the only socket route commits uploads and must
// be gated as a write.
function isTenantWrite(inner: Request): boolean {
	if (inner.headers.get('upgrade')?.toLowerCase() === 'websocket') {
		return true;
	}

	if (inner.method === 'GET' || inner.method === 'HEAD') {
		return false;
	}

	const innerUrl = new URL(inner.url);

	return !(
		isUploadPreviewRequest(inner.method, innerUrl.pathname) ||
		isReadProbeRequest(inner.method, innerUrl.pathname)
	);
}

// A read addresses cache content: the binary-cache protocol plus three
// read-only POST endpoints. Admission requires an active tenant for these.
function isTenantRead(method: string, pathname: string): boolean {
	return (
		method === 'GET' ||
		method === 'HEAD' ||
		isUploadPreviewRequest(method, pathname) ||
		isReadProbeRequest(method, pathname)
	);
}

function isUploadPreviewRequest(method: string, pathname: string): boolean {
	return method === 'POST' && uploadPreviewPathPattern.test(pathname);
}

function isReadProbeRequest(method: string, pathname: string): boolean {
	return (
		method === 'POST' &&
		(cacheAvailabilityPathPattern.test(pathname) ||
			attestationInfoPathPattern.test(pathname) ||
			cacheMetadataPathPattern.test(pathname))
	);
}

// Read D1 so write suspension does not wait for KV expiry. A missing row is
// inactive, and a persistent D1 failure remains retryable.
async function tenantStatus(
	env: Env,
	tenant: TenantId
): Promise<TenantStatus | undefined> {
	const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });

	try {
		const row = await readWithOneRetry(() =>
			database
				.select({ status: d1Schema.tenant.status })
				.from(d1Schema.tenant)
				.where(eq(d1Schema.tenant.id, tenant))
				.get()
		);

		return row?.status;
	} catch (error) {
		throw tenantRefusal('recheck', tenant, 'tenant-status', error);
	}
}
