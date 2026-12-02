import { Writable } from 'node:stream';

import {
	capturingReporter as reporter,
	fakeCliUi
} from '@cupboard/cli-ui/testing';
import {
	type CacheName,
	cacheNameSchema,
	cachePrioritySchema,
	graceSecondsSchema,
	idleCloseSecondsSchema,
	rootNameSchema,
	ttlSecondsSchema
} from '@cupboard/nix-store/scalars';
import {
	cacheRemoveResponseSchema,
	type CacheSummaryInput,
	cacheSummarySchema
} from '@cupboard/protocol/caches';
import { createGithubReporter, type ResultRow } from '@cupboard/reporter';
import { ORPCError } from '@orpc/client';
import { describe, expect, it } from 'vitest';

import {
	InvalidCachePriorityError,
	InvalidCacheRetirementChoiceError
} from '../errors.ts';

const cacheName = (value: string): CacheName => cacheNameSchema.parse(value);

import {
	type CacheClient,
	isRetirementEnabled,
	parsePriority,
	runCacheClearGrace,
	runCacheClearIdleClose,
	runCacheClearRootTtl,
	runCacheCreate,
	runCacheInspect,
	runCacheLifecycle,
	runCacheList,
	runCacheRemove,
	runCacheSetAccess,
	runCacheSetGrace,
	runCacheSetIdleClose,
	runCacheSetPriority,
	runCacheSetRetirement,
	runCacheSetRootTtl
} from './cache.ts';

function cacheSummary(
	value: Omit<
		CacheSummaryInput,
		'defaultRootRetention' | 'grace' | 'rootRetentionOverrides'
	> &
		Partial<
			Pick<
				CacheSummaryInput,
				'defaultRootRetention' | 'grace' | 'rootRetentionOverrides'
			>
		>
) {
	return cacheSummarySchema.parse({
		defaultRootRetention: { kind: 'permanent' },
		grace: { kind: 'none' },
		rootRetentionOverrides: [],
		...value
	});
}

function cacheClient(overrides: Partial<CacheClient>): CacheClient {
	return {
		list: () => Promise.resolve({ caches: [] }),
		get: {
			inDefaultCache: () =>
				Promise.reject(new ORPCError('NOT_FOUND', { status: 404 })),
			inNamedCache: () =>
				Promise.reject(new ORPCError('NOT_FOUND', { status: 404 }))
		},
		put: {
			inDefaultCache: ({ access, priority }) =>
				Promise.resolve(
					cacheSummary({
						scope: { kind: 'default' },
						access,
						priority,
						storePaths: 0
					})
				),
			inNamedCache: ({ cacheName, access, priority }) =>
				Promise.resolve(
					cacheSummary({
						scope: { kind: 'named', name: cacheName },
						access,
						priority,
						storePaths: 0
					})
				)
		},
		update: {
			inDefaultCache: (input) =>
				Promise.resolve(
					cacheSummary({
						scope: { kind: 'default' },
						access: input.kind === 'access' ? input.access : 'public',
						priority: input.kind === 'priority' ? input.priority : 40,
						storePaths: 0
					})
				),
			inNamedCache: (input) =>
				Promise.resolve(
					cacheSummary({
						scope: { kind: 'named', name: input.cacheName },
						access: input.kind === 'access' ? input.access : 'public',
						priority: input.kind === 'priority' ? input.priority : 40,
						storePaths: 0
					})
				)
		},
		close: ({ cacheName }) =>
			Promise.resolve({
				scope: { kind: 'named', name: cacheName },
				closed: true
			}),
		reopen: ({ cacheName }) =>
			Promise.resolve(
				cacheSummary({
					scope: { kind: 'named', name: cacheName },
					access: 'public',
					priority: 40,
					storePaths: 0
				})
			),
		retirement: ({ cacheName, retireWhenEmpty }) =>
			Promise.resolve(
				cacheSummary({
					scope: { kind: 'named', name: cacheName },
					access: 'public',
					priority: 40,
					storePaths: 0,
					retireWhenEmpty
				})
			),
		remove: ({ params }) =>
			Promise.resolve(
				cacheRemoveResponseSchema.parse({
					scope: { kind: 'named', name: params.cacheName },
					removed: false,
					storePathsRemoved: 0
				})
			),
		...overrides
	};
}

describe('parsePriority', () => {
	it('accepts a decimal integer', () => {
		expect(parsePriority('50')).toBe(50);
	});

	it.each([[''], ['1e2'], ['0x10'], ['-1'], ['1.5'], ['soon'], ['010']])(
		"rejects '%s'",
		(value) => {
			expect(() => parsePriority(value)).toThrow(InvalidCachePriorityError);
		}
	);
});

describe('isRetirementEnabled', () => {
	it.each([
		['true', true],
		['false', false]
	])('parses %s', (value, expected) => {
		expect(isRetirementEnabled(value)).toBe(expected);
	});

	it.each(['', 'yes', 'TRUE', '0'])('rejects %s', (value) => {
		expect(() => isRetirementEnabled(value)).toThrow(
			InvalidCacheRetirementChoiceError
		);
	});
});

describe('runCacheList', () => {
	it('keeps compact cache entries focused on contents and read settings', async () => {
		const results: ResultRow[][] = [];
		const { rootRetentionOverrides: _overrides, ...compact } = cacheSummary({
			scope: { kind: 'named', name: 'builds' },
			access: 'public',
			priority: 30,
			storePaths: 0
		});

		await runCacheList(reporter(results), {
			list: () => Promise.resolve({ caches: [compact] })
		});

		expect(results).toStrictEqual([
			[
				{
					label: 'builds',
					value: 'public; 0 store paths; Nix priority 30'
				}
			]
		]);
	});

	it('reads every page before reporting caches', async () => {
		const calls: unknown[] = [];
		const results: ResultRow[][] = [];
		const first = cacheSummary({
			scope: { kind: 'named', name: 'first' },
			access: 'public',
			priority: 40,
			storePaths: 0,
			graceManaged: false
		});
		const second = cacheSummary({
			scope: { kind: 'named', name: 'second' },
			access: 'public',
			priority: 40,
			storePaths: 0,
			graceManaged: false
		});

		await runCacheList(reporter(results), {
			list: (options) => {
				calls.push({
					...(options?.namePrefix !== undefined && {
						namePrefix: options.namePrefix
					}),
					...(options?.cursor !== undefined && { cursor: options.cursor })
				});
				return Promise.resolve(
					options?.cursor === undefined
						? { caches: [first], cursor: '1' }
						: { caches: [second] }
				);
			}
		});

		expect({
			calls,
			labels: results[0]?.map((row) => row.label)
		}).toStrictEqual({
			calls: [{}, { cursor: '1' }],
			labels: ['first', 'second']
		});
	});

	it('reports a row per cache, labelling the default and its grace state', async () => {
		const results: ResultRow[][] = [];
		const response = {
			caches: [
				cacheSummary({
					scope: { kind: 'default' },
					access: 'private',
					priority: 40,
					storePaths: 0,
					graceManaged: false
				}),
				cacheSummary({
					scope: { kind: 'named', name: 'builds' },
					access: 'public',
					priority: 30,
					storePaths: 5,
					defaultRootRetention: { kind: 'duration', seconds: 1_209_600 },
					grace: { kind: 'duration', graceSeconds: 86_400 },
					rootRetentionOverrides: [
						{
							rootPrefix: 'github:acme/',
							retention: { kind: 'duration', seconds: 604_800 }
						}
					],
					graceManaged: true,
					retireWhenEmpty: true,
					retirementEligibleAfter: '2026-03-02T00:00:00.000Z',
					earliestGraceDeadline: '2026-03-01T00:00:00.000Z'
				}),
				cacheSummary({
					scope: { kind: 'named', name: 'drained' },
					access: 'private',
					priority: 45,
					storePaths: 0,
					graceManaged: true
				})
			]
		};

		await runCacheList(reporter(results), {
			list: () => Promise.resolve(response)
		});

		expect(results).toStrictEqual([
			[
				{
					label: '(default)',
					value:
						'private; 0 store paths; Nix priority 40; Cleanup can delete paths outside the retained closure. It keeps all paths when the retained closure is empty, unless a root expired during this cleanup.'
				},
				{
					label: 'builds',
					value:
						'public; 5 store paths; Nix priority 30; remove when empty; Eligible for deletion after their grace periods expire.'
				},
				{
					label: 'drained',
					value:
						'private; 0 store paths; Nix priority 45; Eligible for deletion at the next cleanup.'
				}
			]
		]);
	});

	it('lists access independently from the cache name', async () => {
		const results: ResultRow[][] = [];
		const response = {
			caches: [
				cacheSummary({
					scope: { kind: 'named', name: 'release' },
					access: 'private',
					priority: 30,
					storePaths: 5
				}),
				cacheSummary({
					scope: { kind: 'named', name: 'builds' },
					access: 'public',
					priority: 40,
					storePaths: 1
				})
			]
		};

		await runCacheList(reporter(results), {
			list: () => Promise.resolve(response)
		});

		expect(results).toStrictEqual([
			[
				{
					label: 'release',
					value: 'private; 5 store paths; Nix priority 30'
				},
				{
					label: 'builds',
					value: 'public; 1 store path; Nix priority 40'
				}
			]
		]);
	});

	it('reports nothing when there are no caches', async () => {
		const results: ResultRow[][] = [];
		const infos: string[] = [];

		await runCacheList(
			reporter(results, infos),
			cacheClient({ list: () => Promise.resolve({ caches: [] }) })
		);

		expect({ results, infos }).toStrictEqual({
			results: [[]],
			infos: ['No caches.']
		});
	});
});

describe('runCacheCreate', () => {
	it('creates the cache and reports the summary', async () => {
		const calls: unknown[] = [];
		const results: ResultRow[][] = [];
		const summary = cacheSummary({
			scope: { kind: 'named', name: 'builds' },
			access: 'private',
			priority: 30,
			storePaths: 0
		});

		await runCacheCreate(
			{
				cache: { kind: 'named', name: cacheName('builds') },
				access: 'private',
				priority: cachePrioritySchema.parse(30),
				rootTtl: ttlSecondsSchema.parse(1_209_600),
				grace: graceSecondsSchema.parse(86_400)
			},
			reporter(results),
			cacheClient({
				put: {
					inDefaultCache: () => Promise.resolve(summary),
					inNamedCache(input) {
						calls.push(input);
						return Promise.resolve(summary);
					}
				}
			})
		);

		expect({ calls, results }).toStrictEqual({
			calls: [
				{
					cacheName: 'builds',
					access: 'private',
					priority: 30,
					defaultRootRetention: { kind: 'duration', seconds: 1_209_600 },
					grace: { kind: 'duration', graceSeconds: 86_400 }
				}
			],
			results: [
				[
					{ label: 'Cache', value: 'builds' },
					{ label: 'Status', value: 'Created' },
					{ label: 'Access', value: 'private' },
					{ label: 'Priority', value: '30' },
					{ label: 'Store paths', value: '0' },
					{ label: 'Default root retention', value: 'permanent' },
					{ label: 'Grace', value: 'none' },
					{ label: 'Retention by root prefix', value: 'none' }
				]
			]
		});
	});

	it('creates the cache with an idle lifetime and reports when it closes', async () => {
		const calls: unknown[] = [];
		const results: ResultRow[][] = [];
		const summary = cacheSummary({
			scope: { kind: 'named', name: 'gh-1234-pr-7' },
			access: 'public',
			priority: 30,
			storePaths: 0,
			idleClose: { seconds: 1_209_600, dueAt: '2026-03-15T00:00:00.000Z' }
		});

		await runCacheCreate(
			{
				cache: { kind: 'named', name: cacheName('gh-1234-pr-7') },
				access: 'public',
				priority: cachePrioritySchema.parse(30),
				idleClose: idleCloseSecondsSchema.parse(1_209_600)
			},
			reporter(results),
			cacheClient({
				put: {
					inDefaultCache: () => Promise.reject(new Error('unused')),
					inNamedCache(input) {
						calls.push(input);
						return Promise.resolve(summary);
					}
				}
			})
		);

		expect({ calls, results }).toStrictEqual({
			calls: [
				{
					cacheName: 'gh-1234-pr-7',
					access: 'public',
					priority: 30,
					defaultRootRetention: { kind: 'permanent' },
					idleClose: { seconds: 1_209_600 }
				}
			],
			results: [
				[
					{ label: 'Cache', value: 'gh-1234-pr-7' },
					{ label: 'Status', value: 'Created' },
					{ label: 'Access', value: 'public' },
					{ label: 'Priority', value: '30' },
					{ label: 'Store paths', value: '0' },
					{ label: 'Default root retention', value: 'permanent' },
					{ label: 'Grace', value: 'none' },
					{ label: 'Retention by root prefix', value: 'none' },
					{
						label: 'Idle close',
						value:
							'After 14 days without a root write; next at 2026-03-15 00:00 UTC'
					}
				]
			]
		});
	});

	it('reports the existing cache when --if-absent finds one already there', async () => {
		const results: ResultRow[][] = [];
		const existing = cacheSummary({
			scope: { kind: 'named', name: 'pr-1' },
			access: 'public',
			priority: 30,
			storePaths: 4
		});
		let creations = 0;

		await runCacheCreate(
			{
				cache: { kind: 'named', name: cacheName('pr-1') },
				access: 'private',
				priority: cachePrioritySchema.parse(30),
				rootTtl: ttlSecondsSchema.parse(1_209_600),
				ifAbsent: true
			},
			reporter(results),
			cacheClient({
				put: {
					inDefaultCache: () => Promise.reject(new Error('unused')),
					inNamedCache: () => {
						creations += 1;

						return Promise.reject(
							new ORPCError('CACHE_ALREADY_EXISTS', { status: 409 })
						);
					}
				},
				get: {
					inDefaultCache: () => Promise.reject(new Error('unused')),
					inNamedCache: () => Promise.resolve(existing)
				}
			})
		);

		expect({ creations, results }).toStrictEqual({
			creations: 1,
			results: [
				[
					{ label: 'Cache', value: 'pr-1' },
					{ label: 'Status', value: 'Already existed' },
					{ label: 'Access', value: 'public' },
					{ label: 'Priority', value: '30' },
					{ label: 'Store paths', value: '4' },
					{ label: 'Default root retention', value: 'permanent' },
					{ label: 'Grace', value: 'none' },
					{ label: 'Retention by root prefix', value: 'none' }
				]
			]
		});
	});

	it('writes the cache inside the creation group in GitHub mode', async () => {
		const written: string[] = [];

		await runCacheCreate(
			{
				cache: { kind: 'named', name: cacheName('pr-454') },
				access: 'private',
				priority: cachePrioritySchema.parse(30)
			},
			createGithubReporter({
				stream: new Writable({
					write(chunk: Buffer | string, _encoding, callback) {
						written.push(String(chunk));
						callback();
					}
				})
			}),
			cacheClient({})
		);

		expect(written).toStrictEqual([
			'::group::Creating cache\n',
			'Cache: pr-454\n',
			'Status: Created\n',
			'Access: private\n',
			'Priority: 30\n',
			'Store paths: 0\n',
			'Default root retention: permanent\n',
			'Grace: none\n',
			'Retention by root prefix: none\n',
			'::endgroup::\n'
		]);
	});

	it('refuses an existing cache without --if-absent', async () => {
		await expect(
			runCacheCreate(
				{
					cache: { kind: 'named', name: cacheName('pr-1') },
					access: 'public',
					priority: cachePrioritySchema.parse(30)
				},
				reporter([]),
				cacheClient({
					put: {
						inDefaultCache: () => Promise.reject(new Error('unused')),
						inNamedCache: () =>
							Promise.reject(
								new ORPCError('CACHE_ALREADY_EXISTS', { status: 409 })
							)
					}
				})
			)
		).rejects.toBeInstanceOf(ORPCError);
	});

	it('inherits creation grace and keeps roots permanent when retention options are omitted', async () => {
		const calls: unknown[] = [];
		const summary = cacheSummary({
			scope: { kind: 'named', name: 'builds' },
			access: 'public',
			priority: 40,
			storePaths: 0,
			grace: { kind: 'duration', graceSeconds: 3600 }
		});

		await runCacheCreate(
			{
				cache: { kind: 'named', name: cacheName('builds') },
				access: 'public',
				priority: cachePrioritySchema.parse(40)
			},
			reporter([]),
			cacheClient({
				put: {
					inDefaultCache: () => Promise.resolve(summary),
					inNamedCache(input) {
						calls.push(input);
						return Promise.resolve(summary);
					}
				}
			})
		);

		expect(calls).toStrictEqual([
			{
				cacheName: 'builds',
				access: 'public',
				priority: 40,
				defaultRootRetention: { kind: 'permanent' }
			}
		]);
	});
});

describe('cache property updates', () => {
	it.each([true, false])(
		'sets retirement for a named cache to %s',
		async (retireWhenEmpty) => {
			const calls: unknown[] = [];
			const data: unknown[] = [];
			const results: ResultRow[][] = [];
			const capture = reporter(results);
			const summary = cacheSummary({
				scope: { kind: 'named', name: 'pr-42' },
				access: 'public',
				priority: 40,
				storePaths: 0,
				...(retireWhenEmpty && { retireWhenEmpty })
			});

			await runCacheSetRetirement(
				cacheName('pr-42'),
				retireWhenEmpty,
				{
					...capture,
					result(payload) {
						data.push(payload.data);
						capture.result(payload);
					}
				},
				{
					retirement: (input) => {
						calls.push(input);
						return Promise.resolve(summary);
					}
				}
			);

			expect({ calls, data, results }).toStrictEqual({
				calls: [{ cacheName: 'pr-42', retireWhenEmpty }],
				data: [{ ...summary, retireWhenEmpty }],
				results: [
					[
						{ label: 'Cache', value: 'pr-42' },
						{ label: 'Access', value: 'public' },
						{ label: 'Priority', value: '40' },
						{ label: 'Store paths', value: '0' },
						{ label: 'Default root retention', value: 'permanent' },
						{ label: 'Grace', value: 'none' },
						{ label: 'Retention by root prefix', value: 'none' },
						{
							label: 'Remove when empty',
							value: retireWhenEmpty ? 'yes' : 'no'
						}
					]
				]
			});
		}
	);

	it('sets only the selected cache access property', async () => {
		const calls: unknown[] = [];
		const summary = cacheSummary({
			scope: { kind: 'named', name: 'builds' },
			access: 'private',
			priority: 40,
			storePaths: 0
		});

		await runCacheSetAccess(
			{ kind: 'named', name: cacheName('builds') },
			'private',
			reporter([]),
			cacheClient({
				update: {
					inDefaultCache: () => Promise.resolve(summary),
					inNamedCache(input) {
						calls.push(input);
						return Promise.resolve(summary);
					}
				}
			})
		);

		expect(calls).toStrictEqual([
			{ cacheName: 'builds', kind: 'access', access: 'private' }
		]);
	});

	it('sets only the selected cache priority property', async () => {
		const calls: unknown[] = [];
		const summary = cacheSummary({
			scope: { kind: 'default' },
			access: 'public',
			priority: 30,
			storePaths: 0
		});

		await runCacheSetPriority(
			{ kind: 'default' },
			cachePrioritySchema.parse(30),
			reporter([]),
			cacheClient({
				update: {
					inDefaultCache(input) {
						calls.push(input);
						return Promise.resolve(summary);
					},
					inNamedCache: () => Promise.resolve(summary)
				}
			})
		);

		expect(calls).toStrictEqual([{ kind: 'priority', priority: 30 }]);
	});

	it.each([
		{
			name: 'the cache default',
			rootPrefix: undefined,
			expected: {
				kind: 'set-default-root-ttl',
				retention: { kind: 'duration', seconds: 86_400 }
			}
		},
		{
			name: 'a root-prefix override',
			rootPrefix: rootNameSchema.parse('github:acme/'),
			expected: {
				kind: 'set-root-ttl-override',
				rootPrefix: 'github:acme/',
				retention: { kind: 'duration', seconds: 86_400 }
			}
		}
	])('sets the root TTL for $name', async ({ rootPrefix, expected }) => {
		const calls: unknown[] = [];
		const summary = cacheSummary({
			scope: { kind: 'default' },
			access: 'public',
			priority: 40,
			storePaths: 0
		});

		await runCacheSetRootTtl(
			{ kind: 'default' },
			rootPrefix,
			{ kind: 'duration', seconds: ttlSecondsSchema.parse(86_400) },
			reporter([]),
			cacheClient({
				update: {
					inDefaultCache(input) {
						calls.push(input);
						return Promise.resolve(summary);
					},
					inNamedCache: () => Promise.resolve(summary)
				}
			})
		);

		expect(calls).toStrictEqual([expected]);
	});

	it.each([
		{
			name: 'the cache default',
			rootPrefix: undefined,
			expected: {
				kind: 'set-default-root-ttl',
				retention: { kind: 'permanent' }
			}
		},
		{
			name: 'a root-prefix override',
			rootPrefix: rootNameSchema.parse('github:acme/'),
			expected: {
				kind: 'clear-root-ttl-override',
				rootPrefix: 'github:acme/'
			}
		}
	])('clears the root TTL for $name', async ({ rootPrefix, expected }) => {
		const calls: unknown[] = [];
		const summary = cacheSummary({
			scope: { kind: 'named', name: 'builds' },
			access: 'public',
			priority: 40,
			storePaths: 0
		});

		await runCacheClearRootTtl(
			{ kind: 'named', name: cacheName('builds') },
			rootPrefix,
			reporter([]),
			cacheClient({
				update: {
					inDefaultCache: () => Promise.resolve(summary),
					inNamedCache(input) {
						calls.push(input);
						return Promise.resolve(summary);
					}
				}
			})
		);

		expect(calls).toStrictEqual([{ cacheName: 'builds', ...expected }]);
	});

	it('sets the cache grace period', async () => {
		const calls: unknown[] = [];
		const summary = cacheSummary({
			scope: { kind: 'default' },
			access: 'public',
			priority: 40,
			storePaths: 0
		});

		await runCacheSetGrace(
			{ kind: 'default' },
			graceSecondsSchema.parse(0),
			reporter([]),
			cacheClient({
				update: {
					inDefaultCache(input) {
						calls.push(input);
						return Promise.resolve(summary);
					},
					inNamedCache: () => Promise.resolve(summary)
				}
			})
		);

		expect(calls).toStrictEqual([{ kind: 'set-grace', graceSeconds: 0 }]);
	});

	it.each([
		{
			name: 'sets',
			run: (client: CacheClient, results: ResultRow[][]) =>
				runCacheSetIdleClose(
					{ kind: 'named', name: cacheName('gh-1234-pr-7') },
					idleCloseSecondsSchema.parse(1_209_600),
					reporter(results),
					client
				),
			call: { kind: 'set-idle-close', seconds: 1_209_600 },
			idleClose: { seconds: 1_209_600 },
			rows: [
				{ label: 'Idle close', value: 'After 14 days without a root write' }
			]
		},
		{
			name: 'clears',
			run: (client: CacheClient, results: ResultRow[][]) =>
				runCacheClearIdleClose(
					{ kind: 'named', name: cacheName('gh-1234-pr-7') },
					reporter(results),
					client
				),
			call: { kind: 'clear-idle-close' },
			idleClose: undefined,
			rows: []
		}
	])(
		'$name the idle lifetime of a named cache',
		async ({ run, call, idleClose, rows }) => {
			const calls: unknown[] = [];
			const results: ResultRow[][] = [];
			const summary = cacheSummary({
				scope: { kind: 'named', name: 'gh-1234-pr-7' },
				access: 'public',
				priority: 40,
				storePaths: 0,
				retirementStartedAt: '2026-03-01T00:00:00.000Z',
				...(idleClose !== undefined && { idleClose })
			});

			await run(
				cacheClient({
					update: {
						inDefaultCache: () => Promise.reject(new Error('unused')),
						inNamedCache(input) {
							calls.push(input);
							return Promise.resolve(summary);
						}
					}
				}),
				results
			);

			expect({ calls, results }).toStrictEqual({
				calls: [{ cacheName: 'gh-1234-pr-7', ...call }],
				results: [
					[
						{ label: 'Cache', value: 'gh-1234-pr-7' },
						{ label: 'Access', value: 'public' },
						{ label: 'Priority', value: '40' },
						{ label: 'Store paths', value: '0' },
						{ label: 'Default root retention', value: 'permanent' },
						{ label: 'Grace', value: 'none' },
						{ label: 'Retention by root prefix', value: 'none' },
						...rows,
						{ label: 'Publication', value: 'Closed since 2026-03-01 00:00 UTC' }
					]
				]
			});
		}
	);

	it('clears the cache grace period', async () => {
		const calls: unknown[] = [];
		const summary = cacheSummary({
			scope: { kind: 'named', name: 'builds' },
			access: 'public',
			priority: 40,
			storePaths: 0
		});

		await runCacheClearGrace(
			{ kind: 'named', name: cacheName('builds') },
			reporter([]),
			cacheClient({
				update: {
					inDefaultCache: () => Promise.resolve(summary),
					inNamedCache(input) {
						calls.push(input);
						return Promise.resolve(summary);
					}
				}
			})
		);

		expect(calls).toStrictEqual([{ cacheName: 'builds', kind: 'clear-grace' }]);
	});
});

describe('runCacheRemove', () => {
	it('removes the cache with the force flag once confirmed', async () => {
		const calls: Parameters<CacheClient['remove']>[0][] = [];
		const { ui, captured } = fakeCliUi({ confirm: 'yes' });
		const response = cacheRemoveResponseSchema.parse({
			scope: { kind: 'named', name: 'builds' },
			removed: true,
			storePathsRemoved: 5
		});

		await runCacheRemove(
			cacheName('builds'),
			true,
			ui,
			cacheClient({
				remove(input) {
					calls.push(input);
					return Promise.resolve(response);
				}
			})
		);

		expect({ calls, results: captured.results }).toStrictEqual({
			calls: [{ params: { cacheName: 'builds' }, query: { force: true } }],
			results: [
				{
					kind: 'cache',
					title: 'Cache',
					data: response,
					rows: [
						{ label: 'Cache', value: 'builds' },
						{ label: 'Removed', value: 'yes' },
						{ label: 'Store paths removed', value: '5' }
					]
				}
			]
		});
	});

	it('leaves the cache in place when the confirmation is declined', async () => {
		const { ui, captured } = fakeCliUi({ confirm: 'no' });

		await runCacheRemove(cacheName('builds'), false, ui, cacheClient({}));

		expect({
			results: captured.results,
			cancellations: captured.cancellations
		}).toStrictEqual({
			results: [],
			cancellations: ['The cache was left in place.']
		});
	});
});

describe('runCacheInspect', () => {
	it.each(['summary', 'details', 'debug'] as const)(
		'explains cleanup after grace is cleared without promising a deletion time (%s)',
		async (presentation) => {
			const rows: ResultRow[][] = [];
			const response = cacheSummary({
				scope: { kind: 'named', name: 'builds' },
				access: 'public',
				priority: 30,
				storePaths: 5,
				graceManaged: true,
				retireWhenEmpty: true,
				retirementStartedAt: '2026-03-01T00:00:00.000Z',
				retirementEligibleAfter: '2026-03-01T00:00:00.000Z',
				earliestGraceDeadline: '2026-03-02T00:00:00.000Z'
			});

			await runCacheInspect(
				{ kind: 'named', name: cacheName('builds') },
				{ ...reporter(rows), presentation },
				{
					get: {
						inDefaultCache: () => Promise.resolve(response),
						inNamedCache: () => Promise.resolve(response)
					}
				}
			);

			expect(rows).toStrictEqual([
				[
					{ label: 'Cache', value: 'builds' },
					{ label: 'Access', value: 'public' },
					{ label: 'Priority', value: '30' },
					{ label: 'Store paths', value: '5' },
					{ label: 'Default root retention', value: 'permanent' },
					{ label: 'Grace', value: 'none' },
					{ label: 'Retention by root prefix', value: 'none' },
					{
						label: 'Unretained paths',
						value: 'Eligible for deletion at the next cleanup.'
					},
					{ label: 'Publication', value: 'Closed since 2026-03-01 00:00 UTC' },
					{ label: 'Remove when empty', value: 'yes' },
					{
						label: 'Automatic removal',
						value: 'May be removed after 2026-03-01 00:00 UTC, when empty'
					},
					...(presentation === 'summary'
						? []
						: [
								{
									label: 'Earliest grace expiry',
									value: '2026-03-02 00:00 UTC'
								}
							]),
					...(presentation === 'debug'
						? [{ label: 'Grace managed', value: 'yes' }]
						: [])
				]
			]);
		}
	);
	it('reports the summary of a named cache', async () => {
		const results: ResultRow[][] = [];
		const summary = cacheSummary({
			scope: { kind: 'named', name: 'builds' },
			access: 'public',
			priority: 30,
			storePaths: 5,
			defaultRootRetention: { kind: 'duration', seconds: 1_209_600 },
			grace: { kind: 'duration', graceSeconds: 86_400 },
			rootRetentionOverrides: [
				{
					rootPrefix: 'github:acme/',
					retention: { kind: 'duration', seconds: 604_800 }
				},
				{
					rootPrefix: 'release:',
					retention: { kind: 'permanent' }
				}
			]
		});

		await runCacheInspect(
			{ kind: 'named', name: cacheName('builds') },
			reporter(results),
			{
				get: {
					inDefaultCache: () => Promise.resolve(summary),
					inNamedCache: () => Promise.resolve(summary)
				}
			}
		);

		expect(results).toStrictEqual([
			[
				{ label: 'Cache', value: 'builds' },
				{ label: 'Access', value: 'public' },
				{ label: 'Priority', value: '30' },
				{ label: 'Store paths', value: '5' },
				{ label: 'Default root retention', value: '14 days' },
				{ label: 'Grace', value: '1 day' },
				{
					label: 'Retention by root prefix',
					value: 'github:acme/ = 7 days; release: = permanent'
				}
			]
		]);
	});

	it('reports the grace state when the server provides it', async () => {
		const results: ResultRow[][] = [];
		const summary = cacheSummary({
			scope: { kind: 'named', name: 'builds' },
			access: 'private',
			priority: 30,
			storePaths: 5,
			graceManaged: true,
			earliestGraceDeadline: '2026-03-01T00:00:00.000Z'
		});

		await runCacheInspect(
			{ kind: 'named', name: cacheName('builds') },
			reporter(results),
			{
				get: {
					inDefaultCache: () => Promise.resolve(summary),
					inNamedCache: () => Promise.resolve(summary)
				}
			}
		);

		expect(results).toStrictEqual([
			[
				{ label: 'Cache', value: 'builds' },
				{ label: 'Access', value: 'private' },
				{ label: 'Priority', value: '30' },
				{ label: 'Store paths', value: '5' },
				{ label: 'Default root retention', value: 'permanent' },
				{ label: 'Grace', value: 'none' },
				{ label: 'Retention by root prefix', value: 'none' },
				{
					label: 'Unretained paths',
					value: 'Eligible for deletion at the next cleanup.'
				}
			]
		]);
	});

	it('reports an info line when the cache does not exist', async () => {
		const results: ResultRow[][] = [];
		const infos: string[] = [];

		await runCacheInspect(
			{ kind: 'named', name: cacheName('missing') },
			reporter(results, infos),
			{
				get: {
					inDefaultCache: () =>
						Promise.reject(new ORPCError('NOT_FOUND', { status: 404 })),
					inNamedCache: () =>
						Promise.reject(new ORPCError('NOT_FOUND', { status: 404 }))
				}
			}
		);

		expect({ results, infos }).toStrictEqual({
			results: [],
			infos: ['No cache named missing.']
		});
	});
});

it.each([
	{ action: 'close', closed: true },
	{ action: 'close', closed: false },
	{ action: 'reopen', closed: false }
] as const)(
	'reports cache $action with closed:$closed',
	async ({ action, closed }) => {
		const results: ResultRow[][] = [];
		const data: unknown[] = [];
		const capture = reporter(results);
		const calls: unknown[] = [];
		const summary = cacheSummary({
			scope: { kind: 'named', name: cacheName('pr-42') },
			access: 'public',
			priority: 40,
			storePaths: 0
		});
		const operation = (input: { cacheName: CacheName }) => {
			calls.push(input);
			return Promise.resolve(summary);
		};
		await runCacheLifecycle(
			cacheName('pr-42'),
			action,
			{
				...capture,
				result(payload) {
					data.push(payload.data);
					capture.result(payload);
				}
			},
			{
				close: (input) => {
					calls.push(input);
					return Promise.resolve({ scope: summary.scope, closed });
				},
				reopen: operation
			}
		);
		expect({ calls, data }).toStrictEqual({
			calls: [{ cacheName: 'pr-42' }],
			data: [action === 'close' ? { scope: summary.scope, closed } : summary]
		});
	}
);
