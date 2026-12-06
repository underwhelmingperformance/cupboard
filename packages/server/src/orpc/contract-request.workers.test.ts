import { readTokenPasswordPrefix } from '@cupboard/protocol/read-access';
import { StatusCodes } from 'http-status-codes';
import { beforeEach, describe, expect, it } from 'vitest';

import {
	CrossSiteRequestError,
	RequestBodyTooLargeError,
	UnauthenticatedError,
	UnsupportedRequestMediaTypeError
} from '../errors.ts';
import { directUploadPageSize } from '../routing/chunked-uploads.ts';
import { fixtureTenant } from '../routing/tenant-routing.test-support.ts';
import {
	adminGrants,
	controlWorkerFetch,
	currentOrigin,
	currentServer,
	handlerFetch,
	initialiseViaWorker,
	issueControlAdminToken,
	issueServerSignedToken,
	resetTestServer,
	testPushId,
	uploadMetadata,
	uploadPathNegotiation
} from '../test-support.ts';

import {
	admitContractRequest,
	ContractRequest,
	contractRequestMaxBytes
} from './contract-request.ts';

const encoder = new TextEncoder();

interface Surface {
	readonly name: string;
	readonly send: (init: RequestInit) => Promise<Response>;
	readonly token: () => Promise<string>;
}

const surfaces: readonly Surface[] = [
	{
		name: 'a tenant procedure',
		send: (init) =>
			currentServer().fetch(new Request(`${currentOrigin()}/oidc-trust`, init)),
		token: () => issueServerSignedToken(adminGrants())
	},
	{
		name: 'a control procedure',
		send: (init) =>
			controlWorkerFetch(
				new Request(`${currentOrigin()}/control/oidc-trust`, init)
			),
		token: () => issueControlAdminToken()
	}
];

const oversizeText = '{}'.padEnd(contractRequestMaxBytes + 1, ' ');

function streamOf(text: string): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(encoder.encode(text));
			controller.close();
		}
	});
}

interface RecordedBody {
	readonly stream: ReadableStream<Uint8Array>;
	readonly pulls: () => number;
	readonly isCancelled: () => boolean;
}

// A body of `chunks` chunks of `chunkBytes` spaces. It records how often its
// reader pulled and whether the reader cancelled it. A high-water mark of 0
// stops the stream pulling before anything reads it.
function recordedBody(chunkBytes: number, chunks: number): RecordedBody {
	let pulls = 0;
	let isCancelled = false;

	return {
		pulls: () => pulls,
		isCancelled: () => isCancelled,
		stream: new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					controller.enqueue(encoder.encode(' '.repeat(chunkBytes)));
					pulls += 1;

					if (pulls === chunks) {
						controller.close();
					}
				},
				cancel() {
					isCancelled = true;
				}
			},
			{ highWaterMark: 0 }
		)
	};
}

function postRequest(
	body: ReadableStream<Uint8Array> | string,
	headers: Readonly<Record<string, string>> = {}
): Request {
	return new Request('https://cupboard.test/oidc-trust', {
		method: 'POST',
		headers: { 'content-type': 'application/json', ...headers },
		body
	});
}

const limit = 1024;
const authenticated = (): Promise<unknown> => Promise.resolve({});
const unauthenticated = (): Promise<unknown> =>
	Promise.reject(new UnauthenticatedError());

function refusalOf(contract: ContractRequest): unknown {
	try {
		contract.refuseOversizeBody();
	} catch (error) {
		return error;
	}

	return undefined;
}

describe('ContractRequest', () => {
	it('reads the body after authentication succeeds', async () => {
		const contract = new ContractRequest(
			postRequest('{"name":"a"}'),
			authenticated,
			limit
		);

		expect({
			body: await contract.request.text(),
			refusal: refusalOf(contract)
		}).toStrictEqual({ body: '{"name":"a"}', refusal: undefined });
	});

	it('leaves the original body unread when authentication fails', async () => {
		const body = recordedBody(8, 1);
		const original = postRequest(body.stream);
		const contract = new ContractRequest(original, unauthenticated, limit);
		const copied = await contract.request.text();

		expect({
			copied,
			pulls: body.pulls(),
			isOriginalBodyUsed: original.bodyUsed
		}).toStrictEqual({ copied: '', pulls: 0, isOriginalBodyUsed: false });
	});

	it('leaves the original body unread until the copy is read', async () => {
		let authentications = 0;
		const original = postRequest('{"name":"a"}');
		new ContractRequest(
			original,
			() => {
				authentications += 1;
				return Promise.resolve({});
			},
			limit
		);

		expect({
			body: await original.text(),
			authentications
		}).toStrictEqual({ body: '{"name":"a"}', authentications: 0 });
	});

	it.each<{
		readonly name: string;
		readonly headers: Readonly<Record<string, string>>;
		readonly chunkBytes: number;
		readonly chunks: number;
		readonly pulls: number;
	}>([
		{
			name: 'Content-Length',
			headers: { 'content-length': String(limit + 1) },
			chunkBytes: 1,
			chunks: 1,
			pulls: 0
		},
		{
			name: 'the streamed body',
			headers: {},
			chunkBytes: limit / 2,
			chunks: 4,
			pulls: 3
		}
	])(
		'refuses the body when $name exceeds the limit',
		async ({ headers, chunkBytes, chunks, pulls }) => {
			const body = recordedBody(chunkBytes, chunks);
			const contract = new ContractRequest(
				postRequest(body.stream, headers),
				authenticated,
				limit
			);
			await expect(contract.request.text()).rejects.toThrow();

			expect({
				refusal: refusalOf(contract),
				pulls: body.pulls(),
				isCancelled: body.isCancelled()
			}).toStrictEqual({
				refusal: new RequestBodyTooLargeError(limit),
				pulls,
				isCancelled: true
			});
		}
	);
});

describe('admitContractRequest', () => {
	const url = 'https://cupboard.example.workers.dev/t/acme/oidc-trust';

	it.each<{
		readonly name: string;
		readonly init: RequestInit;
		readonly expected: string;
	}>([
		{
			name: 'a request without browser headers',
			init: {},
			expected: 'admitted'
		},
		{
			name: 'a same-origin request',
			init: { headers: { 'sec-fetch-site': 'same-origin' } },
			expected: 'admitted'
		},
		{
			name: 'a request that the user started',
			init: { headers: { 'sec-fetch-site': 'none' } },
			expected: 'admitted'
		},
		{
			name: 'a same-site request',
			init: { headers: { 'sec-fetch-site': 'same-site' } },
			expected: 'CrossSiteRequestError'
		},
		{
			name: 'a cross-site request',
			init: { headers: { 'sec-fetch-site': 'cross-site' } },
			expected: 'CrossSiteRequestError'
		},
		{
			name: 'a request from the same origin without Sec-Fetch-Site',
			init: { headers: { origin: 'https://cupboard.example.workers.dev' } },
			expected: 'admitted'
		},
		{
			name: 'a request from another origin without Sec-Fetch-Site',
			init: { headers: { origin: 'https://attacker.example' } },
			expected: 'CrossSiteRequestError'
		},
		{
			name: 'a request from an opaque origin',
			init: { headers: { origin: 'null' } },
			expected: 'CrossSiteRequestError'
		},
		{
			name: 'a POST without a body',
			init: { method: 'POST' },
			expected: 'admitted'
		},
		// Node's fetch sends a POST without a body this way, so the CLI calls
		// every procedure without body input like this.
		{
			name: 'a POST with an empty body and a zero length',
			init: { method: 'POST', headers: { 'content-length': '0' }, body: '' },
			expected: 'admitted'
		},
		{
			name: 'a JSON body',
			init: {
				method: 'POST',
				headers: { 'content-type': 'application/json; charset=utf-8' },
				body: '{}'
			},
			expected: 'admitted'
		},
		{
			name: 'a body without a content type',
			init: { method: 'POST', body: new Blob(['{}']) },
			expected: 'UnsupportedRequestMediaTypeError'
		},
		{
			name: 'a form body',
			init: {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body: 'a=b'
			},
			expected: 'UnsupportedRequestMediaTypeError'
		},
		{
			name: 'a plain-text body',
			init: {
				method: 'POST',
				headers: { 'content-type': 'text/plain' },
				body: '{}'
			},
			expected: 'UnsupportedRequestMediaTypeError'
		}
	])('decides $name', ({ init, expected }) => {
		let outcome = 'admitted';

		try {
			admitContractRequest(new Request(url, init));
		} catch (error) {
			if (error instanceof CrossSiteRequestError) {
				outcome = 'CrossSiteRequestError';
			} else if (error instanceof UnsupportedRequestMediaTypeError) {
				outcome = 'UnsupportedRequestMediaTypeError';
			} else {
				throw error;
			}
		}

		expect(outcome).toBe(expected);
	});
});

describe('admin API request bodies', () => {
	beforeEach(resetTestServer);

	it.each(
		surfaces.flatMap((surface) => [
			{
				...surface,
				request: 'a cross-site request',
				init: (token: string): RequestInit => ({
					headers: {
						authorization: `Bearer ${token}`,
						'sec-fetch-site': 'cross-site'
					}
				}),
				expected: StatusCodes.FORBIDDEN
			},
			{
				...surface,
				request: 'a form body',
				init: (token: string): RequestInit => ({
					method: 'POST',
					headers: {
						authorization: `Bearer ${token}`,
						'content-type': 'application/x-www-form-urlencoded'
					},
					body: 'issuer=https%3A%2F%2Fidp.test'
				}),
				expected: StatusCodes.UNSUPPORTED_MEDIA_TYPE
			}
		])
	)('refuses $request to $name', async ({ send, token, init, expected }) => {
		const response = await send(init(await token()));
		await response.body?.cancel();

		expect(response.status).toBe(expected);
	});

	it.each(
		surfaces.flatMap((surface) => [
			{ ...surface, delivery: 'declared', body: () => oversizeText },
			{ ...surface, delivery: 'streamed', body: () => streamOf(oversizeText) }
		])
	)(
		'refuses a $delivery body over the limit for $name',
		async ({ send, token, body }) => {
			const response = await send({
				method: 'POST',
				headers: {
					authorization: `Bearer ${await token()}`,
					'content-type': 'application/json'
				},
				body: body()
			});
			await response.body?.cancel();

			expect({
				status: response.status,
				contentType: response.headers.get('content-type')
			}).toStrictEqual({
				status: StatusCodes.REQUEST_TOO_LONG,
				contentType: 'text/plain;charset=UTF-8'
			});
		}
	);

	// The control Worker splits a page larger than one upload page and sends
	// each part as JSON, so the Worker checks the media type of the original.
	it('refuses a text/plain negotiate request larger than one upload page', async () => {
		const token = await initialiseViaWorker();
		const paths = Array.from({ length: directUploadPageSize + 1 }, (_, index) =>
			uploadPathNegotiation(
				uploadMetadata({
					storePathHash: String(index).padStart(32, '0'),
					fileSize: 10
				})
			)
		);

		const response = await handlerFetch(`/t/${fixtureTenant}/uploads`, {
			init: {
				method: 'POST',
				headers: {
					authorization: `Bearer ${token}`,
					'content-type': 'text/plain'
				},
				body: JSON.stringify({ pushId: testPushId, paths })
			}
		});
		await response.body?.cancel();

		expect(response.status).toBe(StatusCodes.UNSUPPORTED_MEDIA_TYPE);
	});

	it.each(['/uploads', '/uploads/preview'])(
		'reads a body over the default limit at %s',
		async (path) => {
			const token = await issueServerSignedToken(adminGrants());
			const response = await currentServer().fetch(
				new Request(`${currentOrigin()}${path}`, {
					method: 'POST',
					headers: {
						authorization: `Bearer ${token}`,
						'content-type': 'application/json'
					},
					body: oversizeText
				})
			);
			await response.body?.cancel();

			expect(response.status).toBe(StatusCodes.BAD_REQUEST);
		}
	);

	it.each(surfaces)(
		'refuses $name with two Authorization headers',
		async ({ send, token }) => {
			const headers = new Headers();
			headers.append('authorization', `Bearer ${await token()}`);
			headers.append('authorization', `Bearer ${await token()}`);

			const response = await send({ headers });
			await response.body?.cancel();

			expect(response.status).toBe(StatusCodes.BAD_REQUEST);
		}
	);

	it.each(surfaces)(
		'accepts a token in a Basic password with any username for $name',
		async ({ send, token }) => {
			const credential = `${readTokenPasswordPrefix}${await token()}`;
			const statuses: number[] = [];

			for (const user of ['cupboard', 'machine-7']) {
				const response = await send({
					headers: {
						authorization: `Basic ${encoder.encode(`${user}:${credential}`).toBase64()}`
					}
				});
				await response.body?.cancel();
				statuses.push(response.status);
			}

			expect(statuses).toStrictEqual([StatusCodes.OK, StatusCodes.OK]);
		}
	);

	it.each(
		surfaces.flatMap((surface) => [
			{ ...surface, credential: 'no credential', headers: {} },
			{
				...surface,
				credential: 'an invalid credential',
				headers: { authorization: 'Bearer not-a-token' }
			}
		])
	)(
		'refuses $name with $credential before parsing a malformed body',
		async ({ send, headers }) => {
			const response = await send({
				method: 'POST',
				headers: { 'content-type': 'application/json', ...headers },
				body: '{'.padEnd(contractRequestMaxBytes + 1, ' ')
			});
			await response.body?.cancel();

			expect(response.status).toBe(StatusCodes.UNAUTHORIZED);
		}
	);
});
