import { NarInfo } from '@cupboard/nix-store/narinfo';
import {
	cacheNameSchema,
	type CacheScope,
	nixSha256HashSchema,
	type NixSha256HashString,
	tenantIdSchema
} from '@cupboard/nix-store/scalars';
import { cacheAvailabilityResponseSchema } from '@cupboard/protocol/cache-availability';
import { authorizationDetailsSchema } from '@cupboard/protocol/grants';
import {
	readTokenBasicUser,
	readTokenPasswordPrefix
} from '@cupboard/protocol/read-access';
import {
	reuseViewNameSchema,
	type ReuseViewSelectorInput
} from '@cupboard/protocol/reuse-views';
import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { eq } from 'drizzle-orm';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { StatusCodes } from 'http-status-codes';
import { beforeEach, describe, expect, it } from 'vitest';

import * as d1Schema from '../db/d1-schema.ts';
import * as schema from '../db/schema.ts';
import { narObjectKey } from '../http/http.ts';
import { fixtureTenant } from '../routing/tenant-routing.test-support.ts';
import {
	authorisedWorkerFetch,
	createTestAccessKey,
	fixtureReaderAuthorization,
	fixtureReaderSecret,
	fixtureWorkerServer,
	handlerFetch,
	initialiseViaWorker,
	issueWorkerSignedToken,
	namedCache,
	provisionFixtureReader,
	provisionFixtureTenant,
	readFetch,
	recordTransition,
	resetTestServer
} from '../test-support.ts';

import { committedPath, setView } from './reuse-view-read.test-support.ts';

const tenant = tenantIdSchema.parse(fixtureTenant);
const builds = cacheNameSchema.parse('builds');
const privateBuilds = namedCache(builds);
const publicBuilds = namedCache('public-builds');

// The fixture reader key, which can read every cache and reuse view.
const reader = { user: 'cupboard', password: fixtureReaderSecret };

const privateViewName = reuseViewNameSchema.parse('private');
const privateViewPath = `/reuse/${privateViewName}`;

// The fixture tenant's Durable Object keeps its narinfo rows across the tests in
// this file, so every commit needs a store-path hash of its own.
const pathCounter = { next: 1 };

function nextStorePathHash(): string {
	const storePathHash = String(pathCounter.next).padStart(32, '0');
	pathCounter.next += 1;

	return storePathHash;
}

function basic(credential: {
	readonly user: string;
	readonly password: string;
}): RequestInit {
	return {
		headers: {
			authorization: `Basic ${new TextEncoder().encode(`${credential.user}:${credential.password}`).toBase64()}`
		}
	};
}

function keyBasic(secret: string): RequestInit {
	return basic({ user: 'cupboard', password: secret });
}

function withCredential(init: RequestInit = {}): RequestInit {
	const headers = new Headers(init.headers);
	headers.set('authorization', fixtureReaderAuthorization);

	return { ...init, headers };
}

function database() {
	return drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
}

// NAR object keys include the incarnation suffix from the second version
// onwards, so read the fixture's current incarnation from D1.
async function blobIncarnation(narHash: NixSha256HashString): Promise<number> {
	const row = await database()
		.select({ incarnation: d1Schema.blobState.incarnation })
		.from(d1Schema.blobState)
		.where(eq(d1Schema.blobState.narHash, narHash))
		.get();

	return row?.incarnation ?? 1;
}

function availabilityPost(storePathHash: string): RequestInit {
	return {
		body: JSON.stringify({ storePathHashes: [storePathHash] }),
		headers: { 'content-type': 'application/json' },
		method: 'POST'
	};
}

// Commits one path with a distinct NAR after explicitly provisioning its cache.
async function commitTo(
	cache: CacheScope,
	access: 'public' | 'private'
): Promise<string> {
	const storePathHash = nextStorePathHash();
	await committedPath(`reuse-private-${storePathHash}`, cache, {
		storePathHash,
		access
	});

	return storePathHash;
}

// A view definition outlives the Worker the harness creates for each test, so
// remove the definitions a previous test left behind.
async function forgetViews(): Promise<void> {
	await runInDurableObject(fixtureWorkerServer(), (instance) => {
		instance.context.db.delete(schema.nativeReuseViewSelectors).run();
		instance.context.db.delete(schema.reuseViews).run();
	});
}

/**
Commits one store path to a private cache, defines a private view over every
private cache, and stores the fixture reader key. The push authenticates with
its bearer token, so it runs before the key exists.
*/
async function publishThroughPrivateView(): Promise<string> {
	const storePathHash = await commitTo(privateBuilds, 'private');
	await setView([{ kind: 'all' }], privateViewName, 'private');
	await provisionFixtureTenant();
	await provisionFixtureReader();

	return storePathHash;
}

describe('private reuse-view access', () => {
	beforeEach(async () => {
		await resetTestServer();
		await forgetViews();
	});

	it('reads an exact private view with a read token', async () => {
		const storePathHash = await commitTo(privateBuilds, 'private');
		await setView([{ kind: 'all' }], privateViewName, 'private');
		await setView([{ kind: 'all' }], 'other', 'private');
		const token = await issueWorkerSignedToken([
			{
				type: 'cupboard_view',
				actions: ['view:content-read'],
				view: privateViewName
			}
		]);
		const credential = {
			user: readTokenBasicUser,
			password: `${readTokenPasswordPrefix}${token}`
		};
		const narinfo = await readFetch(
			`${privateViewPath}/${storePathHash}.narinfo`,
			{ init: basic(credential) }
		);
		const narUrl = NarInfo.parse(await narinfo.text()).url;
		const nar = await readFetch(`${privateViewPath}/${narUrl}`, {
			init: basic(credential)
		});
		const cacheInfo = await readFetch(`${privateViewPath}/nix-cache-info`, {
			init: basic(credential)
		});
		const otherView = await readFetch('/reuse/other/nix-cache-info', {
			init: basic(credential)
		});
		const sourceCache = await readFetch(
			`/cache/builds/${storePathHash}.narinfo`,
			{ init: basic(credential) }
		);

		expect({
			narinfo: narinfo.status,
			narinfoControl: narinfo.headers.get('cache-control'),
			nar: nar.status,
			narControl: nar.headers.get('cache-control'),
			cacheInfo: cacheInfo.status,
			otherView: otherView.status,
			sourceCache: sourceCache.status
		}).toStrictEqual({
			narinfo: StatusCodes.OK,
			narinfoControl: 'no-store',
			nar: StatusCodes.OK,
			narControl: 'no-store',
			cacheInfo: StatusCodes.OK,
			otherView: StatusCodes.UNAUTHORIZED,
			sourceCache: StatusCodes.UNAUTHORIZED
		});
	});

	it('accepts a tenant-wide key on every content route and marks every response no-store', async () => {
		const storePathHash = await publishThroughPrivateView();
		const narInfoResponse = await readFetch(
			`${privateViewPath}/${storePathHash}.narinfo`,
			{ init: basic(reader) }
		);
		const narUrl = NarInfo.parse(await narInfoResponse.text()).url;
		// Nix reads the Basic challenge; the read probes are contract procedures
		// and challenge for a Bearer token.
		const routes: readonly {
			name: string;
			path: string;
			init?: RequestInit;
			served: number;
			challenge?: string;
		}[] = [
			{
				name: 'nix-cache-info',
				path: `${privateViewPath}/nix-cache-info`,
				served: StatusCodes.OK
			},
			{
				name: 'a narinfo',
				path: `${privateViewPath}/${storePathHash}.narinfo`,
				served: StatusCodes.OK
			},
			{
				name: 'a cache-availability report',
				path: `${privateViewPath}/api/v1/missing-paths`,
				init: availabilityPost(storePathHash),
				served: StatusCodes.OK,
				challenge: 'Bearer realm="cupboard"'
			},
			{
				name: 'the view NAR route',
				path: `${privateViewPath}/${narUrl}`,
				served: StatusCodes.OK
			}
		];

		const observed = await Promise.all(
			routes.map(async (route) => {
				const refused = await readFetch(route.path, { init: route.init ?? {} });
				const served = await readFetch(route.path, {
					init: withCredential(route.init)
				});

				return {
					name: route.name,
					refusedStatus: refused.status,
					challenge: refused.headers.get('www-authenticate'),
					refusedControl: refused.headers.get('cache-control'),
					status: served.status,
					control: served.headers.get('cache-control')
				};
			})
		);

		expect(observed).toStrictEqual(
			routes.map((route) => ({
				name: route.name,
				refusedStatus: StatusCodes.UNAUTHORIZED,
				challenge: route.challenge ?? 'Basic realm="cupboard"',
				refusedControl: 'no-store',
				status: route.served,
				control: 'no-store'
			}))
		);
	});

	it.each(['/reuse', '/reuse/nonexistent/nix-cache-info'])(
		'returns 404 for an unresolved path at %s without using credentials',
		async (path) => {
			await publishThroughPrivateView();

			const anonymous = await readFetch(path, { init: {} });
			const authenticated = await readFetch(path, { init: basic(reader) });

			expect({
				anonymous: anonymous.status,
				authenticated: authenticated.status,
				control: anonymous.headers.get('cache-control')
			}).toStrictEqual({
				anonymous: StatusCodes.NOT_FOUND,
				authenticated: StatusCodes.NOT_FOUND,
				control: 'no-store'
			});
		}
	);

	it('answers HEAD with the headers of the GET it re-dispatches', async () => {
		const storePathHash = await publishThroughPrivateView();
		const path = `${privateViewPath}/${storePathHash}.narinfo`;

		const refused = await readFetch(path, { init: { method: 'HEAD' } });
		const served = await readFetch(path, {
			init: withCredential({ method: 'HEAD' })
		});
		const full = await readFetch(path, { init: basic(reader) });
		const fullBody = await full.text();

		expect({
			refused: refused.status,
			status: served.status,
			control: served.headers.get('cache-control'),
			contentType: served.headers.get('content-type'),
			contentLength: served.headers.get('content-length'),
			body: await served.text()
		}).toStrictEqual({
			refused: StatusCodes.UNAUTHORIZED,
			status: StatusCodes.OK,
			control: 'no-store',
			contentType: 'text/x-nix-narinfo; charset=utf-8',
			contentLength: String(fullBody.length),
			body: ''
		});
	});

	it('opens a view to a key for the view and a source cache to a key for the cache', async () => {
		const storePathHash = await publishThroughPrivateView();
		const viewKey = await createTestAccessKey(
			fixtureWorkerServer(),
			authorizationDetailsSchema.parse([
				{
					type: 'cupboard_view',
					view: privateViewName,
					actions: ['view:content-read']
				}
			])
		);
		const cacheKey = await createTestAccessKey(
			fixtureWorkerServer(),
			authorizationDetailsSchema.parse([
				{
					type: 'cupboard_cache',
					cache: namedCache(builds),
					actions: ['cache:content-read']
				}
			])
		);
		const viewPath = `${privateViewPath}/${storePathHash}.narinfo`;
		const cachePath = `/cache/${builds}/${storePathHash}.narinfo`;

		const viewWithViewKey = await readFetch(viewPath, {
			init: keyBasic(viewKey.secret)
		});
		const viewWithCacheKey = await readFetch(viewPath, {
			init: keyBasic(cacheKey.secret)
		});
		const cacheWithViewKey = await readFetch(cachePath, {
			init: keyBasic(viewKey.secret)
		});
		const cacheWithCacheKey = await readFetch(cachePath, {
			init: keyBasic(cacheKey.secret)
		});

		expect({
			viewWithViewKey: viewWithViewKey.status,
			viewWithCacheKey: viewWithCacheKey.status,
			cacheWithViewKey: cacheWithViewKey.status,
			cacheWithCacheKey: cacheWithCacheKey.status
		}).toStrictEqual({
			viewWithViewKey: StatusCodes.OK,
			viewWithCacheKey: StatusCodes.UNAUTHORIZED,
			cacheWithViewKey: StatusCodes.UNAUTHORIZED,
			cacheWithCacheKey: StatusCodes.OK
		});
	});

	it('refuses a private view to a key that the tenant does not have', async () => {
		const storePathHash = await commitTo(privateBuilds, 'private');
		await setView([{ kind: 'all' }], privateViewName, 'private');

		const response = await readFetch(
			`${privateViewPath}/${storePathHash}.narinfo`,
			{
				init: basic({
					user: 'cupboard',
					password: `cupboard_ak_00000000-0000-4000-8000-0000000000ee_${'e'.repeat(64)}`
				})
			}
		);

		expect(response.status).toBe(StatusCodes.UNAUTHORIZED);
	});

	const selectorCases: {
		readonly name: string;
		readonly selectors: ReuseViewSelectorInput[];
		readonly isPrivateServed: boolean;
	}[] = [
		{
			name: 'the all selector selects every private cache',
			selectors: [{ kind: 'all' }],
			isPrivateServed: true
		},
		{
			name: 'a named selector names a private cache',
			selectors: [{ kind: 'named', name: 'builds' }],
			isPrivateServed: true
		},
		{
			name: 'a prefix selector matches private local names',
			selectors: [{ kind: 'prefix', prefix: 'bu' }],
			isPrivateServed: true
		},
		{
			name: 'a named selector for another cache returns a miss',
			selectors: [{ kind: 'named', name: 'guides' }],
			isPrivateServed: false
		},
		{
			name: 'an unmatched private prefix returns a miss',
			selectors: [{ kind: 'prefix', prefix: 'gu' }],
			isPrivateServed: false
		}
	];

	it.each(selectorCases)(
		'resolves a private view at its stable URL: $name',
		async ({ selectors, isPrivateServed }) => {
			const privateHash = await commitTo(privateBuilds, 'private');
			const publicHash = await commitTo(publicBuilds, 'public');
			await setView(selectors, privateViewName, 'private');
			await provisionFixtureTenant();
			await provisionFixtureReader();

			const privateRead = await readFetch(
				`${privateViewPath}/${privateHash}.narinfo`,
				{ init: basic(reader) }
			);
			const publicRead = await readFetch(
				`${privateViewPath}/${publicHash}.narinfo`,
				{ init: basic(reader) }
			);

			expect({
				privateRead: privateRead.status,
				publicRead: publicRead.status
			}).toStrictEqual({
				privateRead: isPrivateServed ? StatusCodes.OK : StatusCodes.NOT_FOUND,
				publicRead: StatusCodes.NOT_FOUND
			});
		}
	);

	it('creates a private cache outside a public all-named view', async () => {
		await setView([{ kind: 'all-named' }]);
		const token = await initialiseViaWorker();
		const privateCache = namedCache('private-after-view');
		const created = await authorisedWorkerFetch(
			'/caches/private-after-view',
			token,
			{
				body: JSON.stringify({ access: 'private', priority: 30 }),
				headers: { 'content-type': 'application/json' },
				method: 'PUT'
			}
		);
		expect(created.status).toBe(StatusCodes.OK);

		const privateHash = await commitTo(privateCache, 'private');
		const publicHash = await commitTo(publicBuilds, 'public');

		const privateRead = await readFetch(`/reuse/reuse/${privateHash}.narinfo`);
		const publicRead = await readFetch(`/reuse/reuse/${publicHash}.narinfo`);
		const availability = await readFetch('/reuse/reuse/api/v1/missing-paths', {
			init: availabilityPost(privateHash)
		});
		const body = cacheAvailabilityResponseSchema.parse(
			await availability.json()
		);

		expect({
			privateRead: privateRead.status,
			publicRead: publicRead.status,
			body
		}).toStrictEqual({
			privateRead: StatusCodes.NOT_FOUND,
			publicRead: StatusCodes.OK,
			body: { missingStorePathHashes: [privateHash] }
		});
	});

	it('does not authorise a view NAR through an unselected public cache', async () => {
		const excluded = await committedPath(
			'reuse-unselected-public',
			publicBuilds,
			{
				storePathHash: nextStorePathHash(),
				access: 'public'
			}
		);
		await committedPath('reuse-selected-public', namedCache('selected'), {
			storePathHash: nextStorePathHash(),
			access: 'public'
		});
		await setView([{ kind: 'named', name: cacheNameSchema.parse('selected') }]);
		const incarnation = await blobIncarnation(
			nixSha256HashSchema.parse(excluded.narHash)
		);
		const narPath = narObjectKey(
			nixSha256HashSchema.parse(excluded.narHash),
			incarnation
		);

		const response = await readFetch(`/reuse/reuse/${narPath}`);

		expect(response.status).toBe(StatusCodes.NOT_FOUND);
	});

	it('resolves each view by its name and stored access', async () => {
		await publishThroughPrivateView();
		await setView([{ kind: 'all' }], 'public');

		const privateView = await readFetch('/reuse/private/nix-cache-info');
		const privateAuthenticated = await readFetch(
			'/reuse/private/nix-cache-info',
			{ init: basic(reader) }
		);
		const publicView = await readFetch('/reuse/public/nix-cache-info');
		expect({
			private: privateView.status,
			privateAuthenticated: privateAuthenticated.status,
			public: publicView.status
		}).toStrictEqual({
			private: StatusCodes.UNAUTHORIZED,
			privateAuthenticated: StatusCodes.OK,
			public: StatusCodes.OK
		});
	});

	it('substitutes through a private view under the stable view route', async () => {
		const storePathHash = nextStorePathHash();
		const committed = await committedPath(
			`reuse-private-${storePathHash}`,
			privateBuilds,
			{ storePathHash, access: 'private' }
		);
		await setView([{ kind: 'all' }], privateViewName, 'private');
		await provisionFixtureTenant();
		await provisionFixtureReader();
		const narInfoPath = `/t/${tenant}${privateViewPath}/${storePathHash}.narinfo`;
		const narHash = nixSha256HashSchema.parse(committed.narHash);
		const narUrl = narObjectKey(narHash, await blobIncarnation(narHash));

		const narInfoResponse = await handlerFetch(narInfoPath, {
			init: basic(reader)
		});
		const narInfo = NarInfo.parse(await narInfoResponse.text());
		const narPath = new URL(narInfo.url, `https://cupboard.test${narInfoPath}`)
			.pathname;
		const served = await handlerFetch(narPath, { init: basic(reader) });
		const narBytes = await served.arrayBuffer();
		const refused = await handlerFetch(narPath);
		const publicRoute = await handlerFetch(`/t/${tenant}/${narUrl}`);

		expect({
			narInfoStatus: narInfoResponse.status,
			url: narInfo.url,
			narPath,
			servedStatus: served.status,
			hasBytes: narBytes.byteLength > 0,
			refusedStatus: refused.status,
			publicRouteStatus: publicRoute.status
		}).toStrictEqual({
			narInfoStatus: StatusCodes.OK,
			url: narUrl,
			narPath: `/t/${tenant}${privateViewPath}/${narUrl}`,
			servedStatus: StatusCodes.OK,
			hasBytes: true,
			refusedStatus: StatusCodes.UNAUTHORIZED,
			publicRouteStatus: StatusCodes.NOT_FOUND
		});
	});

	it('selects a private default cache through the same scope model', async () => {
		await recordTransition('cache-identity', 'complete');
		const defaultCache: CacheScope = { kind: 'default' };
		const storePathHash = await commitTo(defaultCache, 'private');
		await setView([{ kind: 'default' }], privateViewName, 'private');
		await provisionFixtureTenant({ defaultCacheAccess: 'private' });
		await provisionFixtureReader();

		const anonymous = await readFetch(
			`${privateViewPath}/${storePathHash}.narinfo`
		);
		const authenticated = await readFetch(
			`${privateViewPath}/${storePathHash}.narinfo`,
			{ init: basic(reader) }
		);

		expect({
			anonymous: anonymous.status,
			authenticated: authenticated.status
		}).toStrictEqual({
			anonymous: StatusCodes.UNAUTHORIZED,
			authenticated: StatusCodes.OK
		});
	});

	it('stores a private view under its local name', async () => {
		const storePathHash = await publishThroughPrivateView();
		const stored = await runInDurableObject(
			fixtureWorkerServer(),
			(instance) => ({
				views: instance.context.db
					.select({ name: schema.reuseViews.name })
					.from(schema.reuseViews)
					.all()
					.map((row) => row.name),
				selectors: instance.context.db
					.select({ view: schema.nativeReuseViewSelectors.view })
					.from(schema.nativeReuseViewSelectors)
					.all()
					.map((row) => row.view)
			})
		);
		const served = await readFetch(
			`${privateViewPath}/${storePathHash}.narinfo`,
			{ init: basic(reader) }
		);

		expect({ ...stored, served: served.status }).toStrictEqual({
			views: [privateViewName],
			selectors: [privateViewName],
			served: StatusCodes.OK
		});
	});

	it('applies each view access independently of the default cache', async () => {
		const privateHash = await publishThroughPrivateView();
		const publicHash = await commitTo(publicBuilds, 'public');
		await setView([{ kind: 'all' }]);

		const publicServed = await readFetch(`/reuse/reuse/${publicHash}.narinfo`);
		const privateRefused = await readFetch(
			`${privateViewPath}/${privateHash}.narinfo`,
			{ init: {} }
		);
		const privateServed = await readFetch(
			`${privateViewPath}/${privateHash}.narinfo`,
			{ init: basic(reader) }
		);

		expect({
			publicServed: publicServed.status,
			privateRefused: privateRefused.status,
			privateServed: privateServed.status,
			privateControl: privateServed.headers.get('cache-control')
		}).toStrictEqual({
			publicServed: StatusCodes.OK,
			privateRefused: StatusCodes.UNAUTHORIZED,
			privateServed: StatusCodes.OK,
			privateControl: 'no-store'
		});
	});
});
