import { storePathSchema } from '@cupboard/nix-store/scalars';
import { cacheAvailabilityMaxRequestBytes } from '@cupboard/protocol/cache-availability';
import { readContract } from '@cupboard/protocol/contract';
import { createORPCClient, ORPCError } from '@orpc/client';
import { type ContractRouterClient } from '@orpc/contract';
import { ResponseValidationPlugin } from '@orpc/contract/plugins';
import type { JsonifiedClient } from '@orpc/openapi-client';
import { OpenAPILink } from '@orpc/openapi-client/fetch';
import { StatusCodes } from 'http-status-codes';
import { beforeEach, describe, expect, it } from 'vitest';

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

import { fixtureTenant } from './tenant-routing.test-support.ts';

type ReadClient = JsonifiedClient<ContractRouterClient<typeof readContract>>;

// A client derived from the read contract whose requests go through the
// control Worker to the default cache of the fixture tenant.
function readClient(): ReadClient {
	return createORPCClient(
		new OpenAPILink(readContract, {
			url: `${currentOrigin()}/t/${fixtureTenant}`,
			fetch: async (request) =>
				readFetch(new URL(request.url).pathname.replace(/^\/t\/[^/]+/u, ''), {
					init: {
						method: request.method,
						headers: request.headers,
						body: await request.text()
					}
				}),
			plugins: [new ResponseValidationPlugin(readContract)]
		})
	);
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
