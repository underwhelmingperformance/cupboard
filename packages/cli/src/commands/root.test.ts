import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
	capturingReporter as reporter,
	fakeCliUi
} from '@cupboard/cli-ui/testing';
import {
	cacheNameSchema,
	type CacheScope,
	rootNameSchema,
	storePathSchema,
	ttlSecondsSchema
} from '@cupboard/nix-store/scalars';
import { StorePath } from '@cupboard/nix-store/store-path';
import {
	type RootBatchBody,
	rootBatchResponseSchema,
	rootEnsureResponseSchema,
	rootListEntrySchema,
	type RootListResponse,
	rootListResponseSchema,
	type RootRemoveResponse,
	rootRemoveResponseSchema,
	rootSetMaxTargets,
	type RootSummaryInput,
	rootSummarySchema,
	type RootTargetsPage,
	rootTargetsPageSchema
} from '@cupboard/protocol/retention';
import type { ResultPayload, ResultRow } from '@cupboard/reporter';
import { probeDeadlineMs } from '@cupboard/shared/timeout';
import { ORPCError } from '@orpc/client';
import { Command } from 'commander';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';

import { stalledResponse } from '../../../../tests/support/stalled-request.ts';
import { cliExitCode } from '../cli.ts';
import {
	type RecordedCall,
	recordingCacheScopedClient
} from '../client/cache-scoped.test-support.ts';
import { type CallOptions } from '../client/orpc.ts';
import { separateRootRequestConcurrency } from '../client/root-batches.ts';
import { destinationAccessKey } from '../test-support.ts';

import {
	describeExpiry,
	registerRootCommands,
	type RootClient,
	rootListingAuthorizationDetails,
	runRootEnsure,
	runRootEnsurePlan,
	runRootList,
	runRootRemove,
	runRootSet,
	runRootTargets,
	runRootTargetsPlan
} from './root.ts';

const rootName = (value: string) => rootNameSchema.parse(value);
const namedCache = (value: string): CacheScope => ({
	kind: 'named',
	name: cacheNameSchema.parse(value)
});
const defaultCache: CacheScope = { kind: 'default' };

interface RootBody {
	name: string;
	targets: string[];
	retention:
		{ kind: 'inherit' | 'permanent' } | { kind: 'duration'; seconds: number };
}
interface ListPage {
	cursor?: string;
	limit?: number;
}

const target = '/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app';

class RootClientRefusal extends Error {
	public readonly target: string;
	constructor(target: string) {
		super('root target refused');
		this.target = target;
	}
}

function expectRootClientRefusal(
	error: unknown
): asserts error is RootClientRefusal {
	expect(error).toBeInstanceOf(RootClientRefusal);
}

describe('root update argument limits', () => {
	it.each(['set', 'ensure'])(
		'rejects oversized %s updates before authentication',
		async (command) => {
			const program = new Command().exitOverride();
			registerRootCommands(program);
			const targets = Array.from(
				{ length: rootSetMaxTargets + 1 },
				() => target
			);
			let failure: unknown;
			try {
				await program.parseAsync(
					[
						'root',
						command,
						'http://127.0.0.1:1/t/acme',
						'main',
						...targets,
						...(command === 'ensure' ? ['--github-oidc'] : [])
					],
					{ from: 'user' }
				);
			} catch (error) {
				failure = error;
			}
			expect({
				name: failure instanceof Error ? failure.name : undefined,
				status: cliExitCode(failure, 130)
			}).toStrictEqual({ name: 'RootTargetLimitError', status: 2 });
		}
	);
});

describe('describeExpiry', () => {
	it.each([
		{ root: summary({ expired: false }), expected: 'permanent' },
		{
			root: summary({ expiresAt: '2026-01-08T00:00:00.000Z', expired: false }),
			expected: 'expires 2026-01-08 00:00 UTC'
		},
		{
			root: summary({ expiresAt: '2026-01-01T00:00:00.000Z', expired: true }),
			expected: 'expired (2026-01-01 00:00 UTC)'
		}
	])('describes "$expected"', ({ root, expected }) => {
		expect(describeExpiry(root)).toBe(expected);
	});
});

describe('rootListingAuthorizationDetails', () => {
	it('requests a cache-wide root:list grant when no root is named', () => {
		expect(rootListingAuthorizationDetails(namedCache('pr-1'))).toStrictEqual([
			{
				type: 'cupboard_cache',
				actions: ['root:list'],
				cache: { kind: 'named', name: 'pr-1' }
			}
		]);
	});

	it('narrows the grant to the named root for a single root listing', () => {
		expect(
			rootListingAuthorizationDetails(
				namedCache('pr-1'),
				rootName('github:owner/repo/main')
			)
		).toStrictEqual([
			{
				type: 'cupboard_cache',
				actions: ['root:list'],
				cache: { kind: 'named', name: 'pr-1' },
				root: rootName('github:owner/repo/main')
			}
		]);
	});
});

describe('runRootSet', () => {
	it('sends an explicit permanent retention choice', async () => {
		const set = recordingCacheScopedClient((_input: RootBody) =>
			Promise.resolve(summary({}))
		);
		await runRootSet(
			defaultCache,
			rootName('main'),
			[target],
			{ kind: 'permanent' },
			reporter([]),
			{ set }
		);
		expect(set.calls).toStrictEqual([
			{
				cache: defaultCache,
				input: {
					name: 'main',
					targets: [target],
					retention: { kind: 'permanent' }
				}
			}
		]);
	});

	it('addresses the cache, sends the fields, and reports', async () => {
		const results: ResultRow[][] = [];
		const response = summary({
			name: 'github:owner/repo/main',
			expiresAt: '2026-01-08T00:00:00.000Z',
			targets: [
				{
					storePathHash: '0123456789abcdfghijklmnpqrsvwxyz',
					storePath: target,
					present: true
				}
			]
		});

		const set = recordingCacheScopedClient((_input: RootBody) =>
			Promise.resolve(response)
		);

		await runRootSet(
			defaultCache,
			rootName('github:owner/repo/main'),
			[target],
			{ kind: 'duration', seconds: ttlSecondsSchema.parse(604_800) },
			reporter(results),
			{ set }
		);

		expect(set.calls).toStrictEqual([
			{
				cache: defaultCache,
				input: {
					name: 'github:owner/repo/main',
					targets: [target],
					retention: { kind: 'duration', seconds: 604_800 }
				}
			}
		]);
		expect(results).toStrictEqual([
			[
				{ label: 'Root', value: 'github:owner/repo/main' },
				{ label: 'Store paths', value: '1' },
				{ label: 'Expiry', value: 'expires 2026-01-08 00:00 UTC' }
			]
		]);
	});

	it('rejects a target the client refuses', async () => {
		const rejection = new RootClientRefusal('/tmp/nope');
		const set = recordingCacheScopedClient((_input: RootBody) =>
			Promise.reject(rejection)
		);

		let error: unknown;
		try {
			await runRootSet(
				defaultCache,
				rootName('main'),
				['/tmp/nope'],
				{ kind: 'inherit' },
				reporter([]),
				{ set }
			);
		} catch (error_: unknown) {
			error = error_;
		}

		expectRootClientRefusal(error);
		expect({ error: { target: error.target }, calls: set.calls }).toStrictEqual(
			{
				error: { target: '/tmp/nope' },
				calls: [
					{
						cache: defaultCache,
						input: {
							name: 'main',
							targets: ['/tmp/nope'],
							retention: { kind: 'inherit' }
						}
					}
				]
			}
		);
	});
});

describe('runRootEnsure', () => {
	const retainedRoot = summary({ name: 'main', targets: [presentTarget()] });

	it.each([
		{
			name: 'a retained root',
			response: rootEnsureResponseSchema.parse({
				status: 'retained',
				root: retainedRoot
			}),
			expectedRows: [
				{ label: 'Root', value: 'main' },
				{ label: 'Status', value: 'retained' },
				{ label: 'Expiry', value: 'permanent' }
			]
		},
		{
			name: 'a build requirement',
			response: rootEnsureResponseSchema.parse({
				status: 'build-required',
				unavailable: [target]
			}),
			expectedRows: [
				{ label: 'Root', value: 'main' },
				{ label: 'Status', value: 'build required' },
				{ label: 'Unavailable', value: target }
			]
		}
	])('reports $name', async ({ response, expectedRows }) => {
		const results: ResultRow[][] = [];
		const ensure = recordingCacheScopedClient((_input: RootBody) =>
			Promise.resolve(response)
		);

		await runRootEnsure(
			defaultCache,
			rootName('main'),
			[target],
			{ kind: 'duration', seconds: ttlSecondsSchema.parse(604_800) },
			reporter(results),
			{ ensure }
		);

		expect({ calls: ensure.calls, results }).toStrictEqual({
			calls: [
				{
					cache: defaultCache,
					input: {
						name: 'main',
						targets: [target],
						retention: { kind: 'duration', seconds: 604_800 }
					}
				}
			],
			results: [expectedRows]
		});
	});
});

describe('runRootEnsurePlan', () => {
	const missing = '/nix/store/11111111111111111111111111111111-missing';

	it('ensures every plan root in one batch and reports each result', async () => {
		const results: ResultRow[][] = [];
		const batch = recordingCacheScopedClient((input: RootBatchBody) =>
			Promise.resolve(
				rootBatchResponseSchema.parse({
					roots: input.roots.map((entry) =>
						entry.targets.includes(storePathSchema.parse(missing))
							? {
									name: entry.name,
									status: 'build-required',
									unavailable: [missing]
								}
							: {
									name: entry.name,
									status: 'retained',
									root: summary({
										name: entry.name,
										targets: [presentTarget()]
									})
								}
					)
				})
			)
		);

		await runRootEnsurePlan(
			namedCache('nightly'),
			[
				{
					name: rootName('github:acme/app/main/app'),
					targets: [storePathSchema.parse(target)]
				},
				{
					name: rootName('github:acme/app/main/tool'),
					targets: [storePathSchema.parse(missing)]
				}
			],
			{ kind: 'permanent' },
			reporter(results),
			{ batch, ensure: unexpectedEnsure }
		);

		expect({ calls: batch.calls, results }).toStrictEqual({
			calls: [
				{
					cache: namedCache('nightly'),
					input: {
						cacheName: 'nightly',
						roots: [
							{
								action: 'ensure',
								name: 'github:acme/app/main/app',
								targets: [target],
								retention: { kind: 'permanent' }
							},
							{
								action: 'ensure',
								name: 'github:acme/app/main/tool',
								targets: [missing],
								retention: { kind: 'permanent' }
							}
						]
					}
				}
			],
			results: [
				[
					{ label: 'github:acme/app/main/app', value: 'retained, permanent' },
					{
						label: 'github:acme/app/main/tool',
						value: 'build required, 1 unavailable'
					},
					{ label: 'Unavailable', value: missing }
				]
			]
		});
	});

	it('ensures each root separately when the server has no batched root update', async () => {
		const results: ResultRow[][] = [];
		const batch = recordingCacheScopedClient((_input: RootBatchBody) =>
			Promise.reject(
				new ORPCError('NOT_FOUND', {
					status: 404,
					data: { status: 404, headers: {}, body: 'Not found\n' }
				})
			)
		);
		const ensure = recordingCacheScopedClient((input: RootBody) => {
			const response = input.targets.includes(missing)
				? { status: 'build-required', unavailable: [missing] }
				: {
						status: 'retained',
						root: summary({ name: input.name, targets: [presentTarget()] })
					};

			return Promise.resolve(rootEnsureResponseSchema.parse(response));
		});

		await runRootEnsurePlan(
			defaultCache,
			[
				{
					name: rootName('github:acme/app/main/app'),
					targets: [storePathSchema.parse(target)]
				},
				{
					name: rootName('github:acme/app/main/tool'),
					targets: [storePathSchema.parse(missing)]
				}
			],
			{ kind: 'permanent' },
			reporter(results),
			{ batch, ensure }
		);

		expect({ ensures: ensure.calls, results }).toStrictEqual({
			ensures: [
				{
					cache: defaultCache,
					input: {
						name: 'github:acme/app/main/app',
						targets: [target],
						retention: { kind: 'permanent' }
					}
				},
				{
					cache: defaultCache,
					input: {
						name: 'github:acme/app/main/tool',
						targets: [missing],
						retention: { kind: 'permanent' }
					}
				}
			],
			results: [
				[
					{ label: 'github:acme/app/main/app', value: 'retained, permanent' },
					{
						label: 'github:acme/app/main/tool',
						value: 'build required, 1 unavailable'
					},
					{ label: 'Unavailable', value: missing }
				]
			]
		});
	});

	it('sends no request for a plan without retained targets', async () => {
		const results: ResultRow[][] = [];
		const batch = recordingCacheScopedClient((_input: RootBatchBody) =>
			Promise.resolve({ roots: [] })
		);

		await runRootEnsurePlan(
			defaultCache,
			[],
			{ kind: 'inherit' },
			reporter(results),
			{ batch, ensure: unexpectedEnsure }
		);

		expect({ calls: batch.calls, results }).toStrictEqual({
			calls: [],
			results: [[]]
		});
	});
});

async function planFile(version: number): Promise<string> {
	const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-root-plan-'));
	const file = path.join(directory, 'plan.json');

	await writeFile(
		file,
		JSON.stringify({
			version,
			rootPrefix: 'github:acme/app/main',
			retained: [],
			targets: [],
			cohorts: [],
			cohortPreFilter: []
		})
	);

	return file;
}

describe('root ensure arguments', () => {
	it.each([
		{
			name: 'a plan with a root name',
			arguments_: async () => ['main', '--plan', await planFile(2)],
			expected: 'RootEnsureArgumentsError'
		},
		{
			name: 'neither a plan nor a root',
			arguments_: () => Promise.resolve([]),
			expected: 'RootEnsureArgumentsError'
		},
		{
			name: 'a plan of another version',
			arguments_: async () => ['--plan', await planFile(1)],
			expected: 'PublishPlanVersionError'
		}
	])(
		'refuses $name before authentication',
		async ({ arguments_, expected }) => {
			const program = new Command().exitOverride();
			registerRootCommands(program);
			let failure: unknown;

			try {
				await program.parseAsync(
					[
						'root',
						'ensure',
						'http://127.0.0.1:1/t/acme',
						...(await arguments_()),
						'--github-oidc'
					],
					{ from: 'user' }
				);
			} catch (error) {
				failure = error;
			}

			expect({
				name: failure instanceof Error ? failure.name : undefined,
				status: cliExitCode(failure, 130)
			}).toStrictEqual({ name: expected, status: 2 });
		}
	);

	it('reports a plan without retained targets without exchanging a token', async () => {
		const program = new Command().exitOverride();
		registerRootCommands(program);

		await expect(
			program.parseAsync(
				[
					'root',
					'ensure',
					'http://127.0.0.1:1/t/acme',
					'--plan',
					await planFile(2),
					'--github-oidc'
				],
				{ from: 'user' }
			)
		).resolves.toBe(program);
	});
});

describe('runRootList', () => {
	it('follows the cursor to exhaustion and reports a row per root', async () => {
		const results: ResultRow[][] = [];
		const pages = [
			rootListResponseSchema.parse({
				roots: [entry({ name: 'main', targetCount: 1 })],
				cursor: 'main'
			}),
			rootListResponseSchema.parse({
				roots: [
					entry({
						name: 'pr-123',
						expiresAt: '2026-01-08T00:00:00.000Z',
						targetCount: 3
					})
				]
			})
		];

		const list = recordingCacheScopedClient((_input: ListPage) => {
			const page = pages.shift();

			if (page === undefined) {
				throw new Error('listed past the final page');
			}

			return Promise.resolve(page);
		});

		await runRootList(defaultCache, reporter(results), { list });

		expect({ calls: list.calls, results }).toStrictEqual({
			calls: [
				{ cache: defaultCache, input: {} },
				{ cache: defaultCache, input: { cursor: 'main' } }
			],
			results: [
				[
					{ label: 'main', value: '1 store path; permanent' },
					{
						label: 'pr-123',
						value: '3 store paths; expires 2026-01-08 00:00 UTC'
					}
				]
			]
		});
	});

	it('reports nothing but an info line when there are no roots', async () => {
		const results: ResultRow[][] = [];
		const infos: string[] = [];

		await runRootList(
			defaultCache,
			reporter(results, infos),
			listClient({ roots: [] })
		);

		expect({ results, infos }).toStrictEqual({
			results: [[]],
			infos: ['No retention roots.']
		});
	});
});

describe('runRootTargets', () => {
	it('follows the cursor to exhaustion and reports each target', async () => {
		const results: ResultRow[][] = [];
		const missingTarget = `/nix/store/${'b'.repeat(32)}-tool`;
		const pages = [
			rootTargetsPageSchema.parse({
				targets: [presentTarget()],
				cursor: presentTarget().storePathHash
			}),
			rootTargetsPageSchema.parse({
				targets: [
					{
						storePathHash: 'b'.repeat(32),
						storePath: missingTarget,
						present: false
					}
				]
			})
		];

		const targets = recordingCacheScopedClient(
			(_input: ListPage & { name: string }) => {
				const page = pages.shift();

				if (page === undefined) {
					throw new Error('listed past the final page');
				}

				return Promise.resolve(page);
			}
		);

		await runRootTargets(defaultCache, rootName('main'), reporter(results), {
			targets
		});

		expect({ calls: targets.calls, results }).toStrictEqual({
			calls: [
				{ cache: defaultCache, input: { name: 'main' } },
				{
					cache: defaultCache,
					input: { name: 'main', cursor: presentTarget().storePathHash }
				}
			],
			results: [
				[
					{ label: target, value: 'present' },
					{ label: missingTarget, value: 'missing' }
				]
			]
		});
	});
});

describe('runRootTargetsPlan', () => {
	const secondPath = `/nix/store/${'b'.repeat(32)}-tool`;
	const secondTarget = {
		storePathHash: 'b'.repeat(32),
		storePath: secondPath,
		present: false
	};

	it('reads the targets of every plan root and reports one listing per root', async () => {
		const payloads: ResultPayload[] = [];
		const pages = new Map([
			[
				'github:acme/app/main/app',
				[
					rootTargetsPageSchema.parse({
						targets: [presentTarget()],
						cursor: presentTarget().storePathHash
					}),
					rootTargetsPageSchema.parse({ targets: [secondTarget] })
				]
			],
			[
				'github:acme/app/main/tool',
				[rootTargetsPageSchema.parse({ targets: [] })]
			]
		]);
		const targets = recordingCacheScopedClient(
			(input: ListPage & { name: string }) => {
				const page = pages.get(input.name)?.shift();

				if (page === undefined) {
					throw new Error(`listed past the final page of ${input.name}`);
				}

				return Promise.resolve(page);
			}
		);

		await runRootTargetsPlan(
			defaultCache,
			[
				rootName('github:acme/app/main/app'),
				rootName('github:acme/app/main/tool')
			],
			{
				...reporter([]),
				result: (payload) => {
					payloads.push(payload);
				}
			},
			{ targets }
		);

		expect({ calls: targets.calls, payloads }).toStrictEqual({
			calls: [
				{ cache: defaultCache, input: { name: 'github:acme/app/main/app' } },
				{ cache: defaultCache, input: { name: 'github:acme/app/main/tool' } },
				{
					cache: defaultCache,
					input: {
						name: 'github:acme/app/main/app',
						cursor: presentTarget().storePathHash
					}
				}
			],
			payloads: [
				{
					kind: 'root-target-listings',
					title: 'Root targets',
					data: [
						{
							name: 'github:acme/app/main/app',
							targets: [presentTarget(), secondTarget]
						},
						{ name: 'github:acme/app/main/tool', targets: [] }
					],
					rows: [
						{ label: 'github:acme/app/main/app', value: '2 store paths' },
						{ label: 'github:acme/app/main/tool', value: '0 store paths' }
					],
					empty: 'The plan has no roots.'
				}
			]
		});
	});

	it('reads at most separateRootRequestConcurrency roots at a time', async () => {
		const names = Array.from(
			{ length: separateRootRequestConcurrency + 1 },
			(_, index) => rootName(`github:acme/app/main/target-${String(index)}`)
		);
		let active = 0;
		let peak = 0;
		const reachedLimit = Promise.withResolvers<true>();
		const gate = Promise.withResolvers<true>();
		// Every read waits at the gate. The gate opens once the reads in progress
		// reach the limit, so a read beyond the limit can only start after one of
		// them finishes.
		const targets = recordingCacheScopedClient(
			async (_input: { name: string }) => {
				active += 1;
				peak = Math.max(peak, active);

				if (active === separateRootRequestConcurrency) {
					reachedLimit.resolve(true);
				}

				await gate.promise;
				active -= 1;

				return rootTargetsPageSchema.parse({ targets: [] });
			}
		);

		const run = runRootTargetsPlan(defaultCache, names, reporter([]), {
			targets
		});
		await reachedLimit.promise;
		gate.resolve(true);
		await run;

		expect({ peak, calls: targets.calls.length }).toStrictEqual({
			peak: separateRootRequestConcurrency,
			calls: names.length
		});
	});

	it('sends one request per root for a plan of many roots', async () => {
		const names = Array.from({ length: 100 }, (_, index) =>
			rootName(`github:acme/app/main/target-${String(index)}`)
		);
		const targets = recordingCacheScopedClient((_input: { name: string }) =>
			Promise.resolve(rootTargetsPageSchema.parse({ targets: [] }))
		);

		await runRootTargetsPlan(defaultCache, names, reporter([]), { targets });

		expect(targets.calls.map((call) => call.input.name)).toStrictEqual(names);
	});
});

describe('root targets arguments', () => {
	it.each([
		{
			name: 'a plan with a root name',
			arguments_: async () => ['main', '--plan', await planFile(2)],
			expected: 'RootTargetsArgumentsError'
		},
		{
			name: 'neither a plan nor a root',
			arguments_: () => Promise.resolve([]),
			expected: 'RootTargetsArgumentsError'
		},
		{
			name: 'a plan of another version',
			arguments_: async () => ['--plan', await planFile(1)],
			expected: 'PublishPlanVersionError'
		}
	])(
		'refuses $name before authentication',
		async ({ arguments_, expected }) => {
			const program = new Command().exitOverride();
			registerRootCommands(program);
			let failure: unknown;

			try {
				await program.parseAsync(
					[
						'root',
						'targets',
						'http://127.0.0.1:1/t/acme',
						...(await arguments_()),
						'--github-oidc'
					],
					{ from: 'user' }
				);
			} catch (error) {
				failure = error;
			}

			expect({
				name: failure instanceof Error ? failure.name : undefined,
				status: cliExitCode(failure, 130)
			}).toStrictEqual({ name: expected, status: 2 });
		}
	);

	it('reports an empty listing for a plan without retained targets and sends no request', async () => {
		const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-root-plan-'));
		const resultFile = path.join(directory, 'results.jsonl');
		const requests: string[] = [];
		const server = setupServer(
			http.all('*', ({ request }) => {
				requests.push(request.url);

				return HttpResponse.error();
			})
		);
		const program = new Command().exitOverride().option('--result-file <path>');
		registerRootCommands(program);
		server.listen({ onUnhandledFrame: 'error' });
		onTestFinished(() => {
			server.close();
		});

		await program.parseAsync(
			[
				'--result-file',
				resultFile,
				'root',
				'targets',
				'https://cupboard.example.workers.dev/t/acme',
				'--plan',
				await planFile(2),
				'--github-oidc'
			],
			{ from: 'user' }
		);

		expect({
			requests,
			results: await readFile(resultFile, 'utf8')
		}).toStrictEqual({
			requests: [],
			results: `${JSON.stringify({ kind: 'root-target-listings', data: [] })}\n`
		});
	});
});

// Answers every call with `page`, except that the first call does not answer,
// and rejects when its signal aborts, as on a stalled connection.
function stallingClient<Output>(page: Output) {
	let calls = 0;

	return recordingCacheScopedClient(
		async (_input: object, options?: CallOptions) => {
			calls += 1;
			if (calls === 1) {
				await stalledResponse(options?.signal);
			}

			return page;
		}
	);
}

const stalledRootList = (): RootListResponse =>
	rootListResponseSchema.parse({
		roots: [entry({ name: 'main', targetCount: 1 })]
	});
const stalledTargetsPage = (): RootTargetsPage =>
	rootTargetsPageSchema.parse({ targets: [presentTarget()] });

describe('root listings', () => {
	it.each([
		{
			listing: 'retention roots',
			run: async (results: ResultRow[][]): Promise<number> => {
				const list = stallingClient(stalledRootList());
				const pending = runRootList(defaultCache, reporter(results), { list });
				await vi.advanceTimersByTimeAsync(probeDeadlineMs + 5000);
				await pending;

				return list.calls.length;
			},
			rows: [{ label: 'main', value: '1 store path; permanent' }]
		},
		{
			listing: 'root targets',
			run: async (results: ResultRow[][]): Promise<number> => {
				const targets = stallingClient(stalledTargetsPage());
				const pending = runRootTargets(
					defaultCache,
					rootName('main'),
					reporter(results),
					{ targets }
				);
				await vi.advanceTimersByTimeAsync(probeDeadlineMs + 5000);
				await pending;

				return targets.calls.length;
			},
			rows: [{ label: target, value: 'present' }]
		}
	])(
		'sends a page of $listing again after it hangs past its deadline',
		async ({ run, rows }) => {
			const results: ResultRow[][] = [];

			vi.useFakeTimers();
			try {
				const calls = await run(results);

				expect({ calls, results }).toStrictEqual({ calls: 2, results: [rows] });
			} finally {
				vi.useRealTimers();
			}
		}
	);
});

describe('runRootRemove', () => {
	it.each([
		{ name: 'a removed root', response: { removed: true }, removed: 'yes' },
		{
			name: 'a missing root from an older server',
			response: { removed: false },
			removed: 'not present'
		},
		{
			name: 'a missing root without leftover store paths',
			response: { removed: false, releasedLeftoverTargets: false },
			removed: 'not present'
		},
		{
			name: 'a missing root whose leftover store paths were released',
			response: { removed: false, releasedLeftoverTargets: true },
			removed: 'not present; its leftover store paths are released'
		}
	])(
		'reports $name once the removal is confirmed',
		async ({ response: fields, removed }) => {
			const { ui, captured } = fakeCliUi({ confirm: 'yes' });
			const response = rootRemoveResponseSchema.parse({
				name: 'pr-123',
				...fields
			});
			const client = removeClient(response);

			await runRootRemove(namedCache('builds'), rootName('pr-123'), ui, client);

			expect({
				calls: client.remove.calls,
				results: captured.results
			}).toStrictEqual({
				calls: [
					{
						cache: namedCache('builds'),
						input: { cacheName: 'builds', name: 'pr-123' }
					}
				],
				results: [
					{
						kind: 'root',
						title: 'Retention root',
						data: response,
						rows: [
							{ label: 'Root', value: 'pr-123' },
							{ label: 'Removed', value: removed }
						]
					}
				]
			});
		}
	);

	it('leaves the root in place when the confirmation is declined', async () => {
		const { ui, captured } = fakeCliUi({ confirm: 'no' });

		await runRootRemove(
			namedCache('builds'),
			rootName('pr-123'),
			ui,
			removeClient(
				rootRemoveResponseSchema.parse({ name: 'pr-123', removed: true })
			)
		);

		expect({
			results: captured.results,
			cancellations: captured.cancellations
		}).toStrictEqual({
			results: [],
			cancellations: ['The retention root was left in place.']
		});
	});
});

function presentTarget(): RootSummaryInput['targets'][number] {
	return {
		storePathHash: '0123456789abcdfghijklmnpqrsvwxyz',
		storePath: target,
		present: true
	};
}

function summary(overrides: Partial<RootSummaryInput>) {
	return rootSummarySchema.parse({
		name: 'root',
		expired: false,
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z',
		targets: [],
		...overrides
	});
}

function entry(
	overrides: Partial<z.input<typeof rootListEntrySchema>>
): z.output<typeof rootListEntrySchema> {
	return rootListEntrySchema.parse({
		name: 'root',
		expired: false,
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z',
		targetCount: 0,
		...overrides
	});
}

function listClient(response: RootListResponse): Pick<RootClient, 'list'> {
	return {
		list: recordingCacheScopedClient(() => Promise.resolve(response))
	};
}

function removeClient(response: RootRemoveResponse): RootClient & {
	readonly remove: {
		readonly calls: readonly RecordedCall<{ name: string }>[];
	};
} {
	return {
		ensure: recordingCacheScopedClient((input: RootBody) => {
			const response = rootEnsureResponseSchema.parse({
				status: 'retained',
				root: summary({
					name: input.name,
					targets: input.targets.map((storePath) => ({
						storePathHash: StorePath.hash(storePath),
						present: true,
						storePath
					}))
				})
			});

			return Promise.resolve(response);
		}),
		set: recordingCacheScopedClient((input: RootBody) =>
			Promise.resolve(
				summary({
					name: input.name,
					targets: input.targets.map((storePath) => ({
						storePathHash: StorePath.hash(storePath),
						present: true,
						storePath
					}))
				})
			)
		),
		batch: recordingCacheScopedClient(() => Promise.resolve({ roots: [] })),
		list: recordingCacheScopedClient(() => Promise.resolve({ roots: [] })),
		targets: recordingCacheScopedClient(() => Promise.resolve({ targets: [] })),
		remove: recordingCacheScopedClient((_input: { name: string }) =>
			Promise.resolve(response)
		)
	};
}

const unexpectedEnsure = recordingCacheScopedClient((_input: RootBody) =>
	Promise.reject(new Error('the batched request covers every root'))
);

// Runs a root command against a server that records the Authorization header
// of each request and refuses it.
async function runRootCommand(
	arguments_: readonly string[],
	environment: Readonly<Record<string, string | undefined>>
): Promise<{
	readonly failure: string | undefined;
	readonly authorizations: readonly (string | null)[];
}> {
	const authorizations: (string | null)[] = [];
	const server = setupServer(
		http.all('*', ({ request }) => {
			authorizations.push(request.headers.get('authorization'));

			return HttpResponse.json({}, { status: 403 });
		})
	);
	const program = new Command().exitOverride();
	registerRootCommands(program);
	server.listen({ onUnhandledFrame: 'error' });
	onTestFinished(() => {
		server.close();
		vi.unstubAllEnvs();
	});

	for (const [name, value] of Object.entries(environment)) {
		vi.stubEnv(name, value);
	}

	let failure: unknown;

	try {
		await program.parseAsync(['root', ...arguments_], { from: 'user' });
	} catch (error) {
		failure = error;
	}

	return {
		failure: failure instanceof Error ? failure.name : undefined,
		authorizations
	};
}

describe('root commands with an access key', () => {
	const tenantUrl = 'https://cupboard.example.workers.dev/t/acme';
	const storePath = '/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app';

	it.each([
		{
			name: 'root ensure with --access-key',
			arguments_: [
				'ensure',
				tenantUrl,
				'main',
				storePath,
				'--access-key',
				destinationAccessKey
			],
			environment: {}
		},
		{
			name: 'root targets with CUPBOARD_ACCESS_KEY',
			arguments_: ['targets', tenantUrl, 'main'],
			environment: { CUPBOARD_ACCESS_KEY: destinationAccessKey }
		},
		{
			name: 'root list with --access-key',
			arguments_: ['list', tenantUrl, '--access-key', destinationAccessKey],
			environment: {}
		}
	])(
		'sends the key as the Bearer credential for $name',
		async ({ arguments_, environment }) => {
			const outcome = await runRootCommand(arguments_, environment);

			expect(outcome.authorizations).toStrictEqual([
				`Bearer ${destinationAccessKey}`
			]);
		}
	);

	it.each([
		{ command: 'ensure', arguments_: [tenantUrl, 'main', storePath] },
		{ command: 'targets', arguments_: [tenantUrl, 'main'] }
	])(
		'refuses a key from CUPBOARD_ACCESS_KEY together with --github-oidc for root $command',
		async ({ command, arguments_ }) => {
			expect(
				await runRootCommand([command, ...arguments_, '--github-oidc'], {
					CUPBOARD_ACCESS_KEY: destinationAccessKey
				})
			).toStrictEqual({
				failure: 'AccessKeyWithGithubOidcError',
				authorizations: []
			});
		}
	);
});
