import { describe, expect, it } from 'vitest';

import {
	ReadRefusalError,
	ReadResponseInvalidError,
	readRpc
} from './read-rpc.ts';

const cacheUrl = new URL('https://cupboard.example.workers.dev/t/acme');
const absent = '0'.repeat(32);

function client(response: () => Response) {
	return readRpc(cacheUrl, {
		fetcher: () => Promise.resolve(response()),
		maximumResponseBytes: 1024,
		description: 'availability response'
	});
}

// The parts of a failed call that a caller decides on.
async function outcomeOf(call: Promise<unknown>): Promise<unknown> {
	try {
		await call;
	} catch (error) {
		if (error instanceof ReadRefusalError) {
			return {
				kind: 'refusal',
				code: error.code,
				status: error.status,
				defined: error.defined,
				ray: error.ray
			};
		}

		if (error instanceof ReadResponseInvalidError) {
			return {
				kind: 'invalid',
				status: error.status,
				reason: error.reason,
				ray: error.ray
			};
		}

		throw error;
	}

	return { kind: 'answered' };
}

describe('readRpc', () => {
	it.each([
		{
			name: 'a typed refusal',
			response: () =>
				Response.json(
					{
						defined: true,
						code: 'READ_REQUEST_TOO_LARGE',
						status: 413,
						message: 'too large',
						data: { maxBytes: 64 }
					},
					{ status: 413, headers: { 'cf-ray': '8f3a2b1c4d5e6f70-LHR' } }
				),
			expected: {
				kind: 'refusal',
				code: 'READ_REQUEST_TOO_LARGE',
				status: 413,
				defined: true,
				ray: '8f3a2b1c4d5e6f70-LHR'
			}
		},
		{
			name: 'a plain-text refusal',
			response: () => new Response('unavailable', { status: 503 }),
			expected: {
				kind: 'refusal',
				code: 'SERVICE_UNAVAILABLE',
				status: 503,
				defined: false,
				ray: undefined
			}
		},
		{
			name: 'a result that is not JSON',
			response: () =>
				new Response('{', {
					headers: { 'cf-ray': '8f3a2b1c4d5e6f70-LHR' }
				}),
			expected: {
				kind: 'invalid',
				status: 200,
				reason: 'malformed',
				ray: '8f3a2b1c4d5e6f70-LHR'
			}
		},
		{
			name: 'a result that is not valid UTF-8',
			response: () => new Response(new Uint8Array([0x7b, 0xff, 0x7d])),
			expected: {
				kind: 'invalid',
				status: 200,
				reason: 'malformed',
				ray: undefined
			}
		},
		{
			name: 'a result over the limit',
			response: () =>
				new Response(' '.repeat(1025), {
					headers: { 'cf-ray': '8f3a2b1c4d5e6f70-LHR' }
				}),
			expected: {
				kind: 'invalid',
				status: 200,
				reason: 'malformed',
				ray: '8f3a2b1c4d5e6f70-LHR'
			}
		},
		{
			name: 'a result that does not match the contract',
			response: () => new Response('{"missingStorePathHashes":["bad"]}'),
			expected: {
				kind: 'invalid',
				status: 200,
				reason: 'schema',
				ray: undefined
			}
		}
	])('reports $name', async ({ response, expected }) => {
		const outcome = await outcomeOf(
			client(response).missingPaths({ storePathHashes: [absent] })
		);

		expect(outcome).toStrictEqual(expected);
	});

	// A retrying fetcher resends the body, and the caller's deadline watches the
	// signal of the call.
	it('sends the body as a string with the signal of the call', async () => {
		const signal = new AbortController().signal;
		const sent: unknown[] = [];
		const rpc = readRpc(cacheUrl, {
			fetcher: (input, init) => {
				sent.push({
					url: input instanceof Request ? input.url : input.toString(),
					method: init?.method,
					body: init?.body,
					isCallSignal: init?.signal === signal
				});

				return Promise.resolve(Response.json({ missingStorePathHashes: [] }));
			},
			maximumResponseBytes: 1024,
			description: 'availability response'
		});

		await rpc.missingPaths({ storePathHashes: [absent] }, { signal });

		expect(sent).toStrictEqual([
			{
				url: `${cacheUrl.href}/api/v1/missing-paths`,
				method: 'POST',
				body: JSON.stringify({ storePathHashes: [absent] }),
				isCallSignal: true
			}
		]);
	});
});
