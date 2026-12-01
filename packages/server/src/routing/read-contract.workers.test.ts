import { storePathSchema } from '@cupboard/nix-store/scalars';
import {
	cacheAvailabilityMaxRequestBytes,
	reuseViewAvailabilityMaxRequestBytes
} from '@cupboard/protocol/cache-availability';
import {
	readContract,
	reuseViewReadContract
} from '@cupboard/protocol/contract';
import { reuseViewNameSchema } from '@cupboard/protocol/reuse-views';
import { createORPCClient, ORPCError } from '@orpc/client';
import {
	type AnyContractRouter,
	type ContractRouterClient
} from '@orpc/contract';
import { ResponseValidationPlugin } from '@orpc/contract/plugins';
import type { JsonifiedClient } from '@orpc/openapi-client';
import { OpenAPILink } from '@orpc/openapi-client/fetch';
import { env } from 'cloudflare:workers';
import { StatusCodes } from 'http-status-codes';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ReuseViewAdminService } from '../do/reuse-view-admin-service.ts';
import { ReuseViewLookupService } from '../do/reuse-view-lookup-service.ts';
import { setView } from '../do/reuse-view-read.test-support.ts';
import { subrequestsPerInvocation } from '../policy/subrequests.ts';
import {
	currentOrigin,
	defaultCache,
	initialiseViaWorker,
	issueWorkerSignedToken,
	namedCache,
	provisionFixtureReader,
	provisionFixtureTenant,
	putWorkerTestCache,
	readFetch,
	recordTransition,
	resetTestServer
} from '../test-support.ts';

import { reuseViewAvailabilityChunkSizeFor } from './chunked-availability.ts';
import { fixtureTenant } from './tenant-routing.test-support.ts';

type Client<Contract extends AnyContractRouter> = JsonifiedClient<
	ContractRouterClient<Contract>
>;

// A client derived from `contract` whose requests go through the control
// Worker to the fixture tenant's URL with the suffix `path`.
function contractClient<Contract extends AnyContractRouter>(
	contract: Contract,
	path = ''
): Client<Contract> {
	return createORPCClient(
		new OpenAPILink(contract, {
			url: `${currentOrigin()}/t/${fixtureTenant}${path}`,
			fetch: async (request) =>
				readFetch(new URL(request.url).pathname.replace(/^\/t\/[^/]+/u, ''), {
					init: {
						method: request.method,
						headers: request.headers,
						body: await request.text()
					}
				}),
			plugins: [new ResponseValidationPlugin(contract)]
		})
	);
}

// A client for the default cache of the fixture tenant.
function readClient(): Client<typeof readContract> {
	return contractClient(readContract);
}

// Returns the code, status and data of the error that `call` throws.
async function refusalOf(call: Promise<unknown>): Promise<unknown> {
	try {
		await call;
	} catch (error) {
		if (error instanceof ORPCError) {
			const code: unknown = error.code;
			const data: unknown = error.data;

			return { code, status: error.status, data };
		}

		throw error;
	}

	throw new Error('Expected the call to be refused');
}

const absent = '0'.repeat(32);
const anyMessage: unknown = expect.any(String);

// Requests that a probe refuses before it reads the body. A credentialed
// request presents a token whose only grant covers another cache or view.
const refusals = [
	{
		name: 'from a credential without the grant',
		access: 'private',
		headers: {},
		isCredentialed: true,
		status: StatusCodes.FORBIDDEN,
		code: 'FORBIDDEN',
		isDefined: true
	},
	{
		name: 'with a text/plain body',
		access: 'public',
		headers: { 'content-type': 'text/plain' },
		isCredentialed: false,
		status: StatusCodes.UNSUPPORTED_MEDIA_TYPE,
		code: 'UNSUPPORTED_MEDIA_TYPE',
		isDefined: false
	},
	{
		name: 'from another site',
		access: 'public',
		headers: { 'sec-fetch-site': 'cross-site' },
		isCredentialed: false,
		status: StatusCodes.FORBIDDEN,
		code: 'FORBIDDEN',
		isDefined: true
	}
] as const;

// The response to a refused probe request.
async function refusalResponse(response: Response): Promise<unknown> {
	return { status: response.status, body: await response.json() };
}

// The expected response to a request that `refusal` describes.
function expectedRefusal(
	refusal: Pick<(typeof refusals)[number], 'status' | 'code' | 'isDefined'>
): unknown {
	return {
		status: refusal.status,
		body: {
			defined: refusal.isDefined,
			code: refusal.code,
			status: refusal.status,
			message: anyMessage
		}
	};
}

// Every pairing of a probe with a refusal.
function refusedProbes<Probe extends object>(
	probes: readonly Probe[]
): (Probe & (typeof refusals)[number])[] {
	return probes.flatMap((probe) =>
		refusals.map((refusal) => ({ ...probe, ...refusal }))
	);
}

// A probe request with a JSON body, the headers of `refusal`, and a Bearer
// token from `token` when the refusal is credentialed.
async function refusedProbeInit(
	body: unknown,
	refusal: Pick<(typeof refusals)[number], 'headers' | 'isCredentialed'>,
	token: () => Promise<string>
): Promise<RequestInit> {
	const headers = new Headers({
		'content-type': 'application/json',
		...refusal.headers
	});

	if (refusal.isCredentialed) {
		headers.set('authorization', `Bearer ${await token()}`);
	}

	return {
		method: 'POST',
		headers,
		body: JSON.stringify(body)
	};
}

describe('the read contract', () => {
	beforeEach(async () => {
		await resetTestServer();
		await recordTransition('cache-identity', 'complete');
	});

	it('answers an anonymous availability page for a public cache', async () => {
		await initialiseViaWorker();

		const answer = await readClient().missingPaths({
			storePathHashes: [absent]
		});

		expect(answer).toStrictEqual({ missingStorePathHashes: [absent] });
	});

	it('refuses an anonymous probe of a private cache with a Bearer challenge', async () => {
		const token = await initialiseViaWorker();
		await provisionFixtureTenant();
		await provisionFixtureReader();
		await putWorkerTestCache(token, defaultCache(), 'private');

		const response = await readFetch('/api/v1/missing-paths', {
			init: {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ storePathHashes: [absent] })
			}
		});
		await response.body?.cancel();

		expect({
			status: response.status,
			challenge: response.headers.get('www-authenticate'),
			cacheControl: response.headers.get('cache-control')
		}).toStrictEqual({
			status: StatusCodes.UNAUTHORIZED,
			challenge: 'Bearer realm="cupboard"',
			cacheControl: 'no-store'
		});
	});

	it('reports a changed scope as a typed error', async () => {
		await initialiseViaWorker();

		const refusal = await refusalOf(
			readClient().pathInfo({
				storePaths: [storePathSchema.parse(`/nix/store/${absent}-absent`)],
				expectedScopeVersion: 'stale'
			})
		);

		expect(refusal).toStrictEqual({
			code: 'READ_SCOPE_CHANGED',
			status: StatusCodes.CONFLICT,
			data: undefined
		});
	});

	it('reports a request body over the limit as a typed error', async () => {
		await initialiseViaWorker();

		const response = await readFetch('/api/v1/missing-paths', {
			init: {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: '{}'.padEnd(cacheAvailabilityMaxRequestBytes + 1, ' ')
			}
		});

		expect({
			status: response.status,
			body: await response.json()
		}).toStrictEqual({
			status: StatusCodes.REQUEST_TOO_LONG,
			body: {
				defined: true,
				code: 'READ_REQUEST_TOO_LARGE',
				status: StatusCodes.REQUEST_TOO_LONG,
				message: anyMessage,
				data: { maxBytes: cacheAvailabilityMaxRequestBytes }
			}
		});
	});

	it.each(
		refusedProbes([
			{ probe: 'missing-paths', body: { storePathHashes: [absent] } },
			{
				probe: 'path-info',
				body: { storePaths: [`/nix/store/${absent}-absent`] }
			},
			{ probe: 'attestation-info', body: { storePathHashes: [absent] } }
		])
	)(
		'refuses a $probe request $name with $status',
		async ({ probe, body, ...refusal }) => {
			const token = await initialiseViaWorker();

			if (refusal.access === 'private') {
				await putWorkerTestCache(token, defaultCache(), 'private');
			}

			const response = await readFetch(`/api/v1/${probe}`, {
				init: await refusedProbeInit(body, refusal, () =>
					issueWorkerSignedToken([
						{
							type: 'cupboard_cache',
							actions: ['cache:content-read'],
							cache: namedCache('other')
						}
					])
				)
			});

			expect(await refusalResponse(response)).toStrictEqual(
				expectedRefusal(refusal)
			);
		}
	);
});

describe('the reuse-view read contract', () => {
	beforeEach(async () => {
		await resetTestServer();
		await recordTransition('cache-identity', 'complete');
	});

	const viewPath = '/reuse/reuse';

	it('answers an anonymous availability page for a public view', async () => {
		await setView([{ kind: 'all' }]);

		const answer = await contractClient(
			reuseViewReadContract,
			viewPath
		).missingPaths({ storePathHashes: [absent] });

		expect(answer).toStrictEqual({ missingStorePathHashes: [absent] });
	});

	// An empty availability page reaches the object too, so the object
	// authorises every page.
	it.each([
		{
			name: 'missing-paths',
			probe: 'missing-paths',
			body: { storePathHashes: [absent] }
		},
		{
			name: 'empty missing-paths',
			probe: 'missing-paths',
			body: { storePathHashes: [] }
		},
		{
			name: 'path-info',
			probe: 'path-info',
			body: { storePaths: [`/nix/store/${absent}-absent`] }
		}
	])(
		'refuses an anonymous $name request for a private view with a Bearer challenge',
		async ({ probe, body }) => {
			await setView([{ kind: 'all' }], 'reuse', 'private');

			const response = await readFetch(`${viewPath}/api/v1/${probe}`, {
				init: {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(body)
				}
			});

			expect({
				status: response.status,
				challenge: response.headers.get('www-authenticate'),
				cacheControl: response.headers.get('cache-control'),
				body: await response.json()
			}).toStrictEqual({
				status: StatusCodes.UNAUTHORIZED,
				challenge: 'Bearer realm="cupboard"',
				cacheControl: 'no-store',
				body: {
					defined: true,
					code: 'UNAUTHORIZED',
					status: StatusCodes.UNAUTHORIZED,
					message: anyMessage
				}
			});
		}
	);

	it.each(
		refusedProbes([
			{ probe: 'missing-paths', body: { storePathHashes: [absent] } },
			{
				probe: 'path-info',
				body: { storePaths: [`/nix/store/${absent}-absent`] }
			}
		])
	)(
		'refuses a $probe request $name with $status',
		async ({ probe, body, ...refusal }) => {
			await setView([{ kind: 'all' }], 'reuse', refusal.access);

			const response = await readFetch(`${viewPath}/api/v1/${probe}`, {
				init: await refusedProbeInit(body, refusal, () =>
					issueWorkerSignedToken([
						{
							type: 'cupboard_view',
							actions: ['view:content-read'],
							view: reuseViewNameSchema.parse('other')
						}
					])
				)
			});

			expect(await refusalResponse(response)).toStrictEqual(
				expectedRefusal(refusal)
			);
		}
	);

	// The control Worker splits a page larger than one chunk, and the object
	// authorises each chunk.
	it('answers a private availability page larger than one chunk', async () => {
		await setView([{ kind: 'all' }], 'reuse', 'private');
		const token = await issueWorkerSignedToken([
			{
				type: 'cupboard_view',
				actions: ['view:content-read'],
				view: reuseViewNameSchema.parse('reuse')
			}
		]);
		const hashes = Array.from(
			{
				length:
					reuseViewAvailabilityChunkSizeFor(subrequestsPerInvocation(env)) + 1
			},
			(_, index) => String(index).padStart(32, '0')
		);

		const response = await readFetch(`${viewPath}/api/v1/missing-paths`, {
			init: {
				method: 'POST',
				headers: {
					authorization: `Bearer ${token}`,
					'content-type': 'application/json'
				},
				body: JSON.stringify({ storePathHashes: hashes })
			}
		});

		expect({
			status: response.status,
			body: await response.json()
		}).toStrictEqual({
			status: StatusCodes.OK,
			body: { missingStorePathHashes: hashes }
		});
	});

	// The view's access can change while the object reads the body. The
	// handler answers from the view that the request was authorised against.
	it('answers an availability page from the view that it authorised', async () => {
		await setView([{ kind: 'all' }]);
		// The first resolution reads the view. Every later one sees it as
		// private.
		const resolve = vi
			.spyOn(ReuseViewAdminService.prototype, 'resolve')
			.mockImplementation(function (this: ReuseViewAdminService, name) {
				resolve.mockRestore();
				const view = this.resolve(name);
				vi.spyOn(ReuseViewAdminService.prototype, 'resolve').mockReturnValue(
					view === undefined ? view : { ...view, access: 'private' }
				);

				return view;
			});
		const lookup = vi.spyOn(
			ReuseViewLookupService.prototype,
			'missingStorePathHashes'
		);

		try {
			const answer = await contractClient(
				reuseViewReadContract,
				viewPath
			).missingPaths({ storePathHashes: [absent] });

			expect({
				answer,
				accesses: lookup.mock.calls.map((call) => call[2])
			}).toStrictEqual({
				answer: { missingStorePathHashes: [absent] },
				accesses: ['public']
			});
		} finally {
			vi.restoreAllMocks();
		}
	});

	// An unknown view has no public grants. A credential that covers every
	// view reads it as a view without paths.
	it('authorises an availability page for an unknown view', async () => {
		const token = await initialiseViaWorker();
		const request = (headers: Record<string, string>) =>
			readFetch('/reuse/unknown/api/v1/missing-paths', {
				init: {
					method: 'POST',
					headers: { 'content-type': 'application/json', ...headers },
					body: JSON.stringify({ storePathHashes: [absent] })
				}
			});

		const anonymous = await request({});
		const credentialed = await request({ authorization: `Bearer ${token}` });

		expect({
			anonymous: anonymous.status,
			credentialed: {
				status: credentialed.status,
				body: await credentialed.json()
			}
		}).toStrictEqual({
			anonymous: StatusCodes.UNAUTHORIZED,
			credentialed: {
				status: StatusCodes.OK,
				body: { missingStorePathHashes: [absent] }
			}
		});
	});

	it('reports a changed view as a typed error', async () => {
		await setView([{ kind: 'all' }]);

		const refusal = await refusalOf(
			contractClient(reuseViewReadContract, viewPath).pathInfo({
				storePaths: [storePathSchema.parse(`/nix/store/${absent}-absent`)],
				expectedScopeVersion: 'stale'
			})
		);

		expect(refusal).toStrictEqual({
			code: 'READ_SCOPE_CHANGED',
			status: StatusCodes.CONFLICT,
			data: undefined
		});
	});

	it.each([
		{
			name: 'a malformed body',
			body: '{',
			expected: {
				status: StatusCodes.BAD_REQUEST,
				body: {
					defined: false,
					code: 'BAD_REQUEST',
					status: StatusCodes.BAD_REQUEST,
					message: anyMessage
				}
			}
		},
		{
			name: 'a body over the limit',
			body: '{}'.padEnd(reuseViewAvailabilityMaxRequestBytes + 1, ' '),
			expected: {
				status: StatusCodes.REQUEST_TOO_LONG,
				body: {
					defined: true,
					code: 'READ_REQUEST_TOO_LARGE',
					status: StatusCodes.REQUEST_TOO_LONG,
					message: anyMessage,
					data: { maxBytes: reuseViewAvailabilityMaxRequestBytes }
				}
			}
		}
	])(
		'reports $name in an availability request as a contract error',
		async ({ body, expected }) => {
			await setView([{ kind: 'all' }]);

			const response = await readFetch(`${viewPath}/api/v1/missing-paths`, {
				init: {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body
				}
			});

			expect({
				status: response.status,
				body: await response.json()
			}).toStrictEqual(expected);
		}
	);

	// The object authorises a page before it refuses the page's size.
	it.each([
		{
			name: 'an anonymous request',
			contentType: 'application/json',
			expected: {
				status: StatusCodes.UNAUTHORIZED,
				challenge: 'Bearer realm="cupboard"',
				body: {
					defined: true,
					code: 'UNAUTHORIZED',
					status: StatusCodes.UNAUTHORIZED,
					message: anyMessage
				}
			}
		},
		{
			name: 'a text/plain request',
			contentType: 'text/plain',
			expected: {
				status: StatusCodes.UNSUPPORTED_MEDIA_TYPE,
				challenge: undefined,
				body: {
					defined: false,
					code: 'UNSUPPORTED_MEDIA_TYPE',
					status: StatusCodes.UNSUPPORTED_MEDIA_TYPE,
					message: anyMessage
				}
			}
		}
	])(
		'refuses $name for a private view before the size of its page',
		async ({ contentType, expected }) => {
			await setView([{ kind: 'all' }], 'reuse', 'private');

			const response = await readFetch(`${viewPath}/api/v1/missing-paths`, {
				init: {
					method: 'POST',
					headers: { 'content-type': contentType },
					body: '{}'.padEnd(reuseViewAvailabilityMaxRequestBytes + 1, ' ')
				}
			});

			expect({
				status: response.status,
				challenge: response.headers.get('www-authenticate') ?? undefined,
				body: await response.json()
			}).toStrictEqual(expected);
		}
	);
});
