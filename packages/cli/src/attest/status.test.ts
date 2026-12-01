import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
	nixSha256HashSchema,
	storePathHashSchema
} from '@cupboard/nix-store/scalars';
import { attestationInfoCapability } from '@cupboard/protocol/attestations';
import { cacheMetadataCapabilityHeader } from '@cupboard/protocol/cache-metadata';
import {
	attestationListInvalidErrorCode,
	attestationListTooLargeErrorCode,
	readRequestTooLargeErrorCode
} from '@cupboard/protocol/contract';
import { probeDeadlineMs } from '@cupboard/shared/timeout';
import { getResponse, http, type HttpHandler, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';

import {
	destroyAfterHeaders,
	loopbackServer
} from '../../../../tests/support/loopback-server.ts';
import { ManualDeadlineTimer } from '../../../../tests/support/manual-deadline-timer.ts';
import { cliExitCode } from '../cli.ts';
import { CupboardHttpError } from '../errors.ts';

import {
	InvalidAttestationDiscoveryError,
	readAttestationInfo
} from './status.ts';

const url = new URL('https://cache.example.test/t/acme');
const hash = storePathHashSchema.parse('0123456789abcdfghijklmnpqrsvwxyz');
const narHash = nixSha256HashSchema.parse(
	'sha256:1qjpr1bqmj286dkawd7rrzplp9g0zdp50syslw15kg13pf2ra347'
);
const descriptor = {
	digest: 'a'.repeat(64),
	predicateType: 'https://slsa.dev/provenance/v1',
	size: 100
};
const options = {
	url,
	cache: { kind: 'default' as const },
	storePathHashes: [hash]
};
const narinfo = `StorePath: /nix/store/${hash}-app\nURL: nar/app.nar\nCompression: zstd\nFileHash: ${narHash}\nFileSize: 1\nNarHash: ${narHash}\nNarSize: 1\nReferences: \n`;

// The client reads through a fetcher that answers from these handlers in
// process, without opening a socket. MSW 3 intercepts Node's fetch at the
// socket level, where Undici opens an idle connection after the client cancels
// a body it has not finished receiving, and MSW passes that connection through
// to the real host.
const handlers: HttpHandler[] = [];

function use(...next: HttpHandler[]): void {
	handlers.unshift(...next);
}

const mockedFetch: typeof fetch = async (input, init) => {
	const request = new Request(input, init);
	const response = await getResponse(handlers, request);
	if (response === undefined) {
		throw new Error(`No handler matches ${request.method} ${request.url}.`);
	}
	return response;
};

afterEach(() => {
	handlers.length = 0;
});

function capability(value?: string): void {
	use(
		http.get(
			`${url.href}/nix-cache-info`,
			() =>
				new HttpResponse('StoreDir: /nix/store\n', {
					headers:
						value === undefined
							? {}
							: { [cacheMetadataCapabilityHeader]: value }
				})
		)
	);
}

describe('attestation discovery client', () => {
	it.each([undefined, attestationInfoCapability])(
		'reports completed paths for capability %s',
		async (advertised) => {
			capability(advertised);
			const progress: number[] = [];
			use(
				http.get(
					`${url.href}/${hash}.narinfo`,
					() => new HttpResponse(narinfo)
				),
				http.get(`${url.href}/attestations/${hash}`, () =>
					HttpResponse.json({ attestations: [] })
				),
				http.post(`${url.href}/api/v1/attestation-info`, () =>
					HttpResponse.json({
						scopeVersion: '1',
						entries: [
							{
								storePathHash: hash,
								status: 'found',
								narHash,
								attestations: []
							}
						]
					})
				)
			);
			const entries = await readAttestationInfo(
				{
					...options,
					onProgress: (completed) => {
						progress.push(completed);
					}
				},
				mockedFetch
			);
			expect({ entries, progress }).toStrictEqual({
				entries: [
					{ storePathHash: hash, status: 'found', narHash, attestations: [] }
				],
				progress: [1]
			});
		}
	);

	it('reads the current credential from an explicitly selected renewable netrc', async () => {
		const directory = await mkdtemp(
			path.join(tmpdir(), 'cupboard-status-netrc-')
		);
		const netrcFile = path.join(directory, 'netrc');
		try {
			await writeFile(
				netrcFile,
				'machine cache.example.test login cupboard-oidc password current-token\n',
				{ mode: 0o600 }
			);
			const authorizations: (string | null)[] = [];
			use(
				http.get(`${url.href}/nix-cache-info`, ({ request }) => {
					authorizations.push(request.headers.get('authorization'));
					return new HttpResponse('', {
						headers: {
							[cacheMetadataCapabilityHeader]: attestationInfoCapability
						}
					});
				}),
				http.post(`${url.href}/api/v1/attestation-info`, ({ request }) => {
					authorizations.push(request.headers.get('authorization'));
					return HttpResponse.json({
						scopeVersion: 'cache:1:1:private:false',
						entries: [{ storePathHash: hash, status: 'missing' }]
					});
				})
			);
			const input = { ...options, netrcFile };
			const entries = await readAttestationInfo(input, mockedFetch);
			expect({ entries, authorizations }).toStrictEqual({
				entries: [{ storePathHash: hash, status: 'missing' }],
				authorizations: Array.from(
					{ length: 2 },
					() =>
						`Basic ${Buffer.from('cupboard-oidc:current-token').toString('base64')}`
				)
			});
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it('uses the advertised batch capability and preserves its ordered results', async () => {
		capability(`path-info-v1 ${attestationInfoCapability}`);
		const requests: unknown[] = [];
		use(
			http.post(`${url.href}/api/v1/attestation-info`, async ({ request }) => {
				requests.push(await request.json());
				return HttpResponse.json({
					scopeVersion: 'cache:1:1:public:false',
					entries: [
						{
							storePathHash: hash,
							status: 'found',
							narHash,
							attestations: [descriptor]
						}
					]
				});
			})
		);
		const entries = await readAttestationInfo(options, mockedFetch);
		expect({ requests, entries }).toStrictEqual({
			requests: [{ storePathHashes: [hash] }],
			entries: [
				{
					storePathHash: hash,
					status: 'found',
					narHash,
					attestations: [descriptor]
				}
			]
		});
	});

	it('falls back to bounded individual lists only when the capability is absent', async () => {
		capability('path-info-v1');
		use(
			http.get(`${url.href}/${hash}.narinfo`, () => new HttpResponse(narinfo)),
			http.get(`${url.href}/attestations/${hash}`, () =>
				HttpResponse.json({ attestations: [descriptor] })
			)
		);
		expect(await readAttestationInfo(options, mockedFetch)).toStrictEqual([
			{
				storePathHash: hash,
				status: 'found',
				narHash,
				attestations: [descriptor]
			}
		]);
	});

	it.each([401, 403, 503])(
		'does not fall back after HTTP %s from discovery',
		async (status) => {
			capability(attestationInfoCapability);
			use(
				http.post(
					`${url.href}/api/v1/attestation-info`,
					() => new HttpResponse('refused', { status })
				)
			);
			await expect(
				readAttestationInfo(options, mockedFetch)
			).rejects.toBeInstanceOf(CupboardHttpError);
		}
	);

	// The ray identifies the server's log entry for the refused page.
	it('reports the Cloudflare ray of a refused discovery page', async () => {
		capability(attestationInfoCapability);
		use(
			http.post(`${url.href}/api/v1/attestation-info`, () =>
				HttpResponse.json(
					{
						defined: true,
						code: 'FORBIDDEN',
						status: 403,
						message: 'The credential does not grant this read.'
					},
					{ status: 403, headers: { 'cf-ray': '8f3a2b1c4d5e6f70-LHR' } }
				)
			)
		);
		let failure: unknown;
		try {
			await readAttestationInfo(options, mockedFetch);
		} catch (error) {
			failure = error;
		}
		expect(
			failure instanceof CupboardHttpError
				? {
						method: failure.method,
						path: failure.path,
						status: failure.status,
						body: failure.body,
						ray: failure.ray
					}
				: failure
		).toStrictEqual({
			method: 'POST',
			path: 'api/v1/attestation-info',
			status: 403,
			body: 'The credential does not grant this read.',
			ray: '8f3a2b1c4d5e6f70-LHR'
		});
	});

	it.each([
		{ status: 401, expected: 77 },
		{ status: 403, expected: 77 },
		{ status: 503, expected: 75 },
		{ status: 409, expected: 69 }
	])(
		'preserves HTTP $status classification when the error body is oversized',
		async ({ status, expected }) => {
			capability(attestationInfoCapability);
			use(
				http.post(
					`${url.href}/api/v1/attestation-info`,
					() => new HttpResponse('x'.repeat(8193), { status })
				)
			);
			let failure: unknown;
			try {
				await readAttestationInfo(options, mockedFetch);
			} catch (error) {
				failure = error;
			}
			expect(cliExitCode(failure, 130)).toBe(expected);
		}
	);

	it.each([
		{
			status: 413,
			code: attestationListTooLargeErrorCode,
			data: { storePathHash: hash },
			expected: 75
		},
		{
			status: 502,
			code: attestationListInvalidErrorCode,
			data: { storePathHash: hash },
			expected: 75
		},
		{
			status: 413,
			code: readRequestTooLargeErrorCode,
			data: { maxBytes: 65_536 },
			expected: 2
		}
	])(
		'classifies discovery $code as exit $expected',
		async ({ status, code, data, expected }) => {
			capability(attestationInfoCapability);
			use(
				http.post(`${url.href}/api/v1/attestation-info`, () =>
					HttpResponse.json(
						{
							defined: true,
							code,
							status,
							message: 'Discovery limit exceeded.',
							data
						},
						{ status }
					)
				)
			);
			let failure: unknown;
			try {
				await readAttestationInfo(options, mockedFetch);
			} catch (error) {
				failure = error;
			}
			expect(cliExitCode(failure, 130)).toBe(expected);
		}
	);

	it('sends a discovery page again after the body of its error response fails partway', async () => {
		const server = await loopbackServer((request, response) => {
			if (request.method === 'GET') {
				response.writeHead(200, {
					[cacheMetadataCapabilityHeader]: attestationInfoCapability
				});
				response.end('StoreDir: /nix/store\n');
				return;
			}
			if (server.requests.length === 2) {
				destroyAfterHeaders(413)(response);
				return;
			}
			response.setHeader('content-type', 'application/json');
			response.end(
				JSON.stringify({
					scopeVersion: 'current',
					entries: [{ storePathHash: hash, status: 'missing' }]
				})
			);
		});
		try {
			const entries = await readAttestationInfo(
				{
					...options,
					url: new URL(`${server.origin}/t/acme`),
					random: () => 0
				},
				fetch
			);
			const page = {
				method: 'POST',
				url: '/t/acme/api/v1/attestation-info',
				body: JSON.stringify({ storePathHashes: [hash] })
			};

			expect({
				entries,
				requests: server.requests.map((request) => ({
					method: request.method,
					url: request.url,
					body: request.body
				}))
			}).toStrictEqual({
				entries: [{ storePathHash: hash, status: 'missing' }],
				requests: [
					{ method: 'GET', url: '/t/acme/nix-cache-info', body: '' },
					page,
					page
				]
			});
		} finally {
			await server.close();
		}
	});

	it('classifies a fallback narinfo after a byte order mark as invalid service metadata', async () => {
		capability('path-info-v1');
		use(
			http.get(
				`${url.href}/${hash}.narinfo`,
				() => new HttpResponse(`\u{FEFF}${narinfo}`)
			)
		);
		let failure: unknown;
		try {
			await readAttestationInfo(options, mockedFetch);
		} catch (error) {
			failure = error;
		}
		expect({
			name: failure instanceof Error ? failure.name : undefined,
			status: cliExitCode(failure, 130)
		}).toStrictEqual({ name: 'InvalidAttestationDiscoveryError', status: 75 });
	});

	it('classifies an oversized fallback narinfo as invalid service metadata', async () => {
		capability('path-info-v1');
		use(
			http.get(
				`${url.href}/${hash}.narinfo`,
				() => new HttpResponse('x'.repeat(1024 * 1024 + 1))
			)
		);
		let failure: unknown;
		try {
			await readAttestationInfo(options, mockedFetch);
		} catch (error) {
			failure = error;
		}
		expect({
			name: failure instanceof Error ? failure.name : undefined,
			status: cliExitCode(failure, 130)
		}).toStrictEqual({ name: 'InvalidAttestationDiscoveryError', status: 75 });
	});

	it('pages at the advertised limit and reuses the scope version', async () => {
		capability(attestationInfoCapability);
		const hashes = Array.from({ length: 33 }, (_, index) =>
			storePathHashSchema.parse(index.toString(2).padStart(32, '0'))
		);
		const requests: unknown[] = [];
		use(
			http.post(`${url.href}/api/v1/attestation-info`, async ({ request }) => {
				const body: unknown = await request.json();
				requests.push(body);
				const group =
					requests.length === 1 ? hashes.slice(0, 32) : hashes.slice(32);
				return HttpResponse.json({
					scopeVersion: 'current',
					entries: group.map((storePathHash) => ({
						storePathHash,
						status: 'missing'
					}))
				});
			})
		);
		const entries = await readAttestationInfo(
			{ ...options, storePathHashes: hashes },
			mockedFetch
		);
		expect({ requests, entries }).toStrictEqual({
			requests: [
				{ storePathHashes: hashes.slice(0, 32) },
				{ storePathHashes: hashes.slice(32), expectedScopeVersion: 'current' }
			],
			entries: hashes.map((storePathHash) => ({
				storePathHash,
				status: 'missing'
			}))
		});
	});

	it('sends a page again after it hangs past the deadline and keeps the input order', async () => {
		capability(attestationInfoCapability);
		const hashes = Array.from({ length: 33 }, (_, index) =>
			storePathHashSchema.parse(index.toString(2).padStart(32, '0'))
		);
		const requests: unknown[] = [];
		const deadlines = new ManualDeadlineTimer(probeDeadlineMs);
		const stalled = Promise.withResolvers<undefined>();
		use(
			http.post(`${url.href}/api/v1/attestation-info`, async ({ request }) => {
				requests.push(await request.json());
				if (requests.length === 2) {
					stalled.resolve(undefined);

					return Promise.withResolvers<Response>().promise;
				}
				const group =
					requests.length === 1 ? hashes.slice(0, 32) : hashes.slice(32);
				return HttpResponse.json({
					scopeVersion: 'current',
					entries: group.map((storePathHash) => ({
						storePathHash,
						status: 'missing'
					}))
				});
			})
		);

		const pending = readAttestationInfo(
			{
				...options,
				storePathHashes: hashes,
				random: () => 0,
				deadlineTimer: deadlines.arm
			},
			mockedFetch
		);
		await Promise.race([stalled.promise, pending]);
		deadlines.expireOnly();

		expect(await pending).toStrictEqual(
			hashes.map((storePathHash) => ({ storePathHash, status: 'missing' }))
		);

		const second = {
			storePathHashes: hashes.slice(32),
			expectedScopeVersion: 'current'
		};
		expect(requests).toStrictEqual([
			{ storePathHashes: hashes.slice(0, 32) },
			second,
			second
		]);
	});

	it('continues after the processed prefix instead of skipping the rest of a page', async () => {
		capability(attestationInfoCapability);
		const second = storePathHashSchema.parse('0'.repeat(32));
		const requests: unknown[] = [];
		use(
			http.post(`${url.href}/api/v1/attestation-info`, async ({ request }) => {
				requests.push(await request.json());
				const isFirst = requests.length === 1;
				return HttpResponse.json({
					scopeVersion: 'current',
					entries: [
						{ storePathHash: isFirst ? hash : second, status: 'missing' }
					],
					...(isFirst && { nextIndex: 1 })
				});
			})
		);
		const entries = await readAttestationInfo(
			{ ...options, storePathHashes: [hash, second] },
			mockedFetch
		);
		expect({ requests, entries }).toStrictEqual({
			requests: [
				{ storePathHashes: [hash, second] },
				{ storePathHashes: [second], expectedScopeVersion: 'current' }
			],
			entries: [
				{ storePathHash: hash, status: 'missing' },
				{ storePathHash: second, status: 'missing' }
			]
		});
	});

	it.each([
		{ entries: [], nextIndex: 0 },
		{ entries: [{ storePathHash: '0'.repeat(32), status: 'missing' }] },
		{ entries: [], nextIndex: undefined }
	])('rejects malformed discovery pages %j', async (page) => {
		capability(attestationInfoCapability);
		use(
			http.post(`${url.href}/api/v1/attestation-info`, () =>
				HttpResponse.json({ scopeVersion: 'current', ...page })
			)
		);
		await expect(
			readAttestationInfo(options, mockedFetch)
		).rejects.toBeInstanceOf(InvalidAttestationDiscoveryError);
	});

	it('does not silently repair malformed UTF-8 in an old-server list', async () => {
		capability();
		const encoder = new TextEncoder();
		const prefix = encoder.encode(
			`{"attestations":[{"digest":"${descriptor.digest}","predicateType":"https://example.org/`
		);
		const suffix = encoder.encode('","size":1}]}');
		const body = new Uint8Array([...prefix, 255, ...suffix]);
		use(
			http.get(`${url.href}/${hash}.narinfo`, () => new HttpResponse(narinfo)),
			http.get(`${url.href}/attestations/${hash}`, () => new HttpResponse(body))
		);
		await expect(
			readAttestationInfo(options, mockedFetch)
		).rejects.toBeInstanceOf(InvalidAttestationDiscoveryError);
	});
});
