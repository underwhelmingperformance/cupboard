import { describe, expect, it } from 'vitest';

import {
	cacheListResponseSchema,
	cachePutBodySchema,
	cacheRemoveResponseSchema,
	cacheRetirementBodySchema,
	cacheSummarySchema,
	cacheUpdateBodySchema
} from './caches.ts';

describe('cache schemas', () => {
	const summary = {
		scope: { kind: 'named', name: 'builds' },
		access: 'public',
		priority: 30,
		storePaths: 5,
		defaultRootRetention: { kind: 'permanent' },
		grace: { kind: 'none' },
		rootRetentionOverrides: []
	};

	it.each([
		{
			name: 'a named cache summary',
			value: summary,
			expected: summary
		},
		{
			name: 'the default cache summary',
			value: {
				scope: { kind: 'default' },
				access: 'private',
				priority: 40,
				storePaths: 0,
				defaultRootRetention: { kind: 'duration', seconds: 86_400 },
				grace: { kind: 'duration', graceSeconds: 3600 },
				rootRetentionOverrides: [
					{
						rootPrefix: 'release-',
						retention: { kind: 'duration', seconds: 604_800 }
					}
				]
			},
			expected: {
				scope: { kind: 'default' },
				access: 'private',
				priority: 40,
				storePaths: 0,
				defaultRootRetention: { kind: 'duration', seconds: 86_400 },
				grace: { kind: 'duration', graceSeconds: 3600 },
				rootRetentionOverrides: [
					{
						rootPrefix: 'release-',
						retention: { kind: 'duration', seconds: 604_800 }
					}
				]
			}
		},
		{
			name: 'a grace-managed summary with an earliest deadline',
			value: {
				...summary,
				graceManaged: true,
				earliestGraceDeadline: '2026-06-01T00:00:00.000Z'
			},
			expected: {
				...summary,
				graceManaged: true,
				earliestGraceDeadline: '2026-06-01T00:00:00.000Z'
			}
		},
		{
			name: 'a summary for a cache without grace management',
			value: { ...summary, graceManaged: false },
			expected: { ...summary, graceManaged: false }
		},
		{
			name: 'an open cache with an idle lifetime',
			value: {
				...summary,
				idleClose: { seconds: 1_209_600, dueAt: '2026-06-15T00:00:00.000Z' }
			},
			expected: {
				...summary,
				idleClose: { seconds: 1_209_600, dueAt: '2026-06-15T00:00:00.000Z' }
			}
		},
		{
			name: 'a closed cache with an idle lifetime',
			value: { ...summary, idleClose: { seconds: 1_209_600 } },
			expected: { ...summary, idleClose: { seconds: 1_209_600 } }
		}
	])('accepts $name', ({ value, expected }) => {
		expect(cacheSummarySchema.parse(value)).toStrictEqual(expected);
	});

	it.each([
		{
			name: 'a negative priority',
			value: { ...summary, priority: -1 }
		},
		{
			name: 'a negative store path count',
			value: { ...summary, storePaths: -1 }
		},
		{
			name: 'an unknown key',
			value: { ...summary, surprise: true }
		},
		{
			name: 'a non-boolean grace-managed flag',
			value: { ...summary, graceManaged: 'yes' }
		},
		{
			name: 'a non-string earliest grace deadline',
			value: { ...summary, graceManaged: true, earliestGraceDeadline: 7 }
		},
		{
			name: 'an idle lifetime of zero',
			value: { ...summary, idleClose: { seconds: 0 } }
		}
	])('rejects $name', ({ value }) => {
		expect(cacheSummarySchema.safeParse(value).success).toBe(false);
	});

	it('accepts the list, put body, every update and remove response', () => {
		const remove = {
			scope: { kind: 'named', name: 'builds' },
			removed: true,
			storePathsRemoved: 5
		};

		const updates = [
			{ kind: 'access', access: 'private' },
			{ kind: 'priority', priority: 40 },
			{
				kind: 'set-default-root-ttl',
				retention: { kind: 'duration', seconds: 86_400 }
			},
			{ kind: 'set-default-root-ttl', retention: { kind: 'permanent' } },
			{
				kind: 'set-root-ttl-override',
				rootPrefix: 'release-',
				retention: { kind: 'duration', seconds: 604_800 }
			},
			{ kind: 'clear-root-ttl-override', rootPrefix: 'release-' },
			{ kind: 'set-grace', graceSeconds: 3600 },
			{ kind: 'clear-grace' },
			{ kind: 'set-idle-close', seconds: 1_209_600 },
			{ kind: 'clear-idle-close' }
		];

		expect({
			list: cacheListResponseSchema.parse({ caches: [summary] }),
			put: cachePutBodySchema.parse({
				access: 'public',
				priority: 30,
				idleClose: { seconds: 1_209_600 }
			}),
			updates: updates.map((update) => cacheUpdateBodySchema.parse(update)),
			remove: cacheRemoveResponseSchema.parse(remove)
		}).toStrictEqual({
			list: { caches: [summary] },
			put: {
				access: 'public',
				priority: 30,
				defaultRootRetention: { kind: 'permanent' },
				idleClose: { seconds: 1_209_600 }
			},
			updates,
			remove
		});
	});

	it('accepts compact list entries and legacy entries with retention overrides', () => {
		const { rootRetentionOverrides: _overrides, ...compact } = summary;

		expect(
			cacheListResponseSchema.parse({ caches: [compact, summary] })
		).toStrictEqual({ caches: [compact, summary] });
	});

	it('rejects a put body without a priority', () => {
		expect(cachePutBodySchema.safeParse({}).success).toBe(false);
	});

	it('accepts explicit empty-cache retirement management', () => {
		expect(
			cacheRetirementBodySchema.parse({ retireWhenEmpty: true })
		).toStrictEqual({
			retireWhenEmpty: true
		});
	});

	it('rejects updates that mix access and priority fields', () => {
		expect(
			cacheUpdateBodySchema.safeParse({
				kind: 'access',
				access: 'private',
				priority: 40
			}).success
		).toBe(false);
	});
});
