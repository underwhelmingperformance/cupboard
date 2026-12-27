import { readFile } from 'node:fs/promises';

import { tokenRateLimit } from '@cupboard/protocol/oidc';
import { describe, expect, it } from 'vitest';

import {
	D1BindingConflictError,
	mergeD1Bindings,
	parseDeploymentConfig,
	WranglerConfigError
} from './config.ts';

function readServerConfig(file: string): Promise<string> {
	return readFile(new URL(`../../../server/${file}`, import.meta.url), 'utf8');
}

const controlSource = `{
	// the control-plane Worker
	"name": "cupboard",
	"main": "src/worker.ts",
	"compatibility_date": "2026-05-15",
	"compatibility_flags": ["nodejs_compat"],
	"durable_objects": {
		"bindings": [
			{ "name": "CUPBOARD_DO", "class_name": "CupboardServer", "script_name": "cupboard-tenant" }
		]
	},
	"services": [{ "binding": "CUPBOARD_TENANT", "service": "cupboard-tenant", "entrypoint": "CachedTenantReads" }],
	"r2_buckets": [{ "binding": "BLOBS", "bucket_name": "cupboard-blobs" }],
	"kv_namespaces": [{ "binding": "TENANT_CACHE", "id": "0000" }],
	"d1_databases": [{ "binding": "CUPBOARD_DB", "database_name": "cupboard" }],
	"ratelimits": [
		{ "name": "TOKEN_RATE_LIMITER", "namespace_id": "1001", "simple": { "limit": 100, "period": 10 } }
	],
	"queues": {
		"producers": [{ "binding": "MAINTENANCE_QUEUE", "queue": "cupboard-maintenance" }],
		"consumers": [
			{ "queue": "cupboard-maintenance", "max_batch_size": 1, "dead_letter_queue": "cupboard-maintenance-dlq" }
		]
	},
	"vars": { "CUPBOARD_AUTH_ISSUER": "cupboard" },
	"limits": { "cpu_ms": 300000 },
	"observability": { "enabled": true, "logs": { "head_sampling_rate": 1 }, "traces": { "enabled": true, "head_sampling_rate": 0.05 } },
	"triggers": { "crons": ["0 * * * *"] }
}`;

const tenantSource = `{
	"name": "cupboard-tenant",
	"workers_dev": false,
	"preview_urls": false,
	"compatibility_date": "2026-05-15",
	"compatibility_flags": ["nodejs_compat"],
	"cache": { "enabled": true },
	"durable_objects": { "bindings": [{ "name": "CUPBOARD_DO", "class_name": "CupboardServer" }] },
	"r2_buckets": [{ "binding": "BLOBS", "bucket_name": "cupboard-blobs" }],
	"d1_databases": [{ "binding": "CUPBOARD_DB", "database_name": "cupboard" }],
	"vars": {},
	"observability": { "enabled": true },
	"exports": {
		"CupboardServer": { "type": "durable-object", "storage": "sqlite" },
		"VersionedR2ObjectRollbackGuard": { "type": "durable-object", "storage": "sqlite" }
	}
}`;

describe('parseDeploymentConfig', () => {
	it('leaves the production collection interval to the operator', async () => {
		const config = parseDeploymentConfig(
			await readServerConfig('wrangler.jsonc'),
			await readServerConfig('wrangler.tenant.jsonc')
		);

		expect(config.tenant.vars).not.toHaveProperty(
			'CUPBOARD_GC_MIN_SCAN_INTERVAL_SECONDS'
		);
	});

	it('limits production maintenance batches to one subrequest-budgeted operation', async () => {
		const productionControlSource = await readFile(
			new URL('../../../server/wrangler.jsonc', import.meta.url),
			'utf8'
		);
		const config = parseDeploymentConfig(productionControlSource, tenantSource);

		expect(config.control.queueConsumers).toStrictEqual([
			{
				queue: 'cupboard-maintenance',
				maxBatchSize: 1,
				maxBatchTimeout: 5,
				maxRetries: 3,
				maxConcurrency: 4,
				deadLetterQueue: 'cupboard-maintenance-dlq'
			}
		]);
	});

	it('turns off invocation logs in both production Workers', async () => {
		const config = parseDeploymentConfig(
			await readServerConfig('wrangler.jsonc'),
			await readServerConfig('wrangler.tenant.jsonc')
		);

		expect({
			control: config.control.invocationLogs,
			tenant: config.tenant.invocationLogs
		}).toStrictEqual({ control: false, tenant: false });
	});

	it('samples 5% of traces and keeps every log in both production Workers', async () => {
		const config = parseDeploymentConfig(
			await readServerConfig('wrangler.jsonc'),
			await readServerConfig('wrangler.tenant.jsonc')
		);
		const rates = { traceSamplingRate: 0.05, logSamplingRate: 1 };

		expect({
			control: {
				traceSamplingRate: config.control.traceSamplingRate,
				logSamplingRate: config.control.logSamplingRate
			},
			tenant: {
				traceSamplingRate: config.tenant.traceSamplingRate,
				logSamplingRate: config.tenant.logSamplingRate
			}
		}).toStrictEqual({ control: rates, tenant: rates });
	});

	it('matches the production rate-limit binding to the protocol limit', async () => {
		const productionControlSource = await readFile(
			new URL('../../../server/wrangler.jsonc', import.meta.url),
			'utf8'
		);
		const config = parseDeploymentConfig(productionControlSource, tenantSource);

		expect(config.control.rateLimits).toStrictEqual([
			{
				binding: 'TOKEN_RATE_LIMITER',
				namespaceId: '28726273',
				limit: tokenRateLimit.limit,
				period: tokenRateLimit.periodSeconds
			}
		]);
	});

	it('parses both workers, deriving KV titles and normalising bindings', () => {
		expect(parseDeploymentConfig(controlSource, tenantSource)).toStrictEqual({
			control: {
				name: 'cupboard',
				mainModule: 'worker.js',
				compatibilityDate: '2026-05-15',
				compatibilityFlags: ['nodejs_compat'],
				cpuMs: 300_000,
				observability: true,
				invocationLogs: true,
				logSamplingRate: 1,
				tracing: true,
				traceSamplingRate: 0.05,
				vars: { CUPBOARD_AUTH_ISSUER: 'cupboard' },
				durableObjects: [
					{
						binding: 'CUPBOARD_DO',
						className: 'CupboardServer',
						scriptName: 'cupboard-tenant'
					}
				],
				r2Buckets: [{ binding: 'BLOBS', bucketName: 'cupboard-blobs' }],
				kvNamespaces: [
					{ binding: 'TENANT_CACHE', title: 'cupboard-tenant-cache' }
				],
				d1Databases: [{ binding: 'CUPBOARD_DB', databaseName: 'cupboard' }],
				rateLimits: [
					{
						binding: 'TOKEN_RATE_LIMITER',
						namespaceId: '1001',
						limit: 100,
						period: 10
					}
				],
				queueProducers: [
					{ binding: 'MAINTENANCE_QUEUE', queue: 'cupboard-maintenance' }
				],
				queueConsumers: [
					{
						queue: 'cupboard-maintenance',
						maxBatchSize: 1,
						maxBatchTimeout: undefined,
						maxRetries: undefined,
						maxConcurrency: undefined,
						deadLetterQueue: 'cupboard-maintenance-dlq'
					}
				],
				services: [
					{
						binding: 'CUPBOARD_TENANT',
						service: 'cupboard-tenant',
						entrypoint: 'CachedTenantReads'
					}
				],
				cacheEnabled: false,
				workersDev: true,
				previewUrls: true,
				crons: ['0 * * * *'],
				exports: {}
			},
			tenant: {
				name: 'cupboard-tenant',
				mainModule: 'tenant-worker.js',
				compatibilityDate: '2026-05-15',
				compatibilityFlags: ['nodejs_compat'],
				cpuMs: undefined,
				observability: true,
				invocationLogs: true,
				logSamplingRate: 1,
				tracing: false,
				traceSamplingRate: 1,
				vars: {},
				durableObjects: [
					{
						binding: 'CUPBOARD_DO',
						className: 'CupboardServer',
						scriptName: undefined
					}
				],
				r2Buckets: [{ binding: 'BLOBS', bucketName: 'cupboard-blobs' }],
				kvNamespaces: [],
				d1Databases: [{ binding: 'CUPBOARD_DB', databaseName: 'cupboard' }],
				rateLimits: [],
				queueProducers: [],
				queueConsumers: [],
				services: [],
				cacheEnabled: true,
				workersDev: false,
				previewUrls: false,
				crons: [],
				exports: {
					CupboardServer: { type: 'durable-object', storage: 'sqlite' },
					VersionedR2ObjectRollbackGuard: {
						type: 'durable-object',
						storage: 'sqlite'
					}
				}
			}
		});
	});
});

function withControl(patch: (config: string) => string): () => void {
	return () => parseDeploymentConfig(patch(controlSource), tenantSource);
}

function thrownBy(function_: () => void): unknown {
	let thrown: unknown;

	try {
		function_();
	} catch (error) {
		thrown = error;
	}

	return thrown;
}

function issuesWithoutMessages(error: unknown) {
	return error instanceof WranglerConfigError
		? error.issues.map((issue) => ({ ...issue, message: '' }))
		: [];
}

describe('wrangler config validation', () => {
	it('rejects the legacy Durable Object migration flow', () => {
		const legacyTenant = tenantSource.replace(
			/"exports": \{[\s\S]*?\n\t\}/,
			'"migrations": [{ "tag": "v1", "new_sqlite_classes": ["CupboardServer"] }]'
		);
		const error = thrownBy(() =>
			parseDeploymentConfig(controlSource, legacyTenant)
		);

		expect(error).toBeInstanceOf(WranglerConfigError);

		if (error instanceof WranglerConfigError) {
			expect(error.issues).toStrictEqual([
				{
					code: 'custom',
					path: ['migrations'],
					message: 'use declarative exports for Durable Object class lifecycle'
				}
			]);
		}
	});

	it.each([
		[
			'created',
			'{ "type": "durable-object", "state": "created", "storage": "sqlite" }',
			{ type: 'durable-object', state: 'created', storage: 'sqlite' }
		],
		[
			'deleted',
			'{ "type": "durable-object", "state": "deleted" }',
			{ type: 'durable-object', state: 'deleted' }
		],
		[
			'renamed',
			'{ "type": "durable-object", "state": "renamed", "renamed_to": "Successor" }',
			{ type: 'durable-object', state: 'renamed', renamed_to: 'Successor' }
		],
		[
			'transferred',
			'{ "type": "durable-object", "state": "transferred", "transferred_to": "cupboard-successor" }',
			{
				type: 'durable-object',
				state: 'transferred',
				transferred_to: 'cupboard-successor'
			}
		],
		[
			'expecting-transfer',
			'{ "type": "durable-object", "state": "expecting-transfer", "storage": "sqlite", "transfer_from": "cupboard-predecessor" }',
			{
				type: 'durable-object',
				state: 'expecting-transfer',
				storage: 'sqlite',
				transfer_from: 'cupboard-predecessor'
			}
		]
	] as const)(
		'preserves a %s Durable Object lifecycle entry',
		(_state, entry, expected) => {
			const source = tenantSource.replace(
				'{ "type": "durable-object", "storage": "sqlite" }\n\t}',
				() => `${entry}\n\t}`
			);

			expect(
				parseDeploymentConfig(controlSource, source).tenant.exports
			).toStrictEqual({
				CupboardServer: { type: 'durable-object', storage: 'sqlite' },
				VersionedR2ObjectRollbackGuard: expected
			});
		}
	);

	it('rejects the legacy Durable Object migration flow', () => {
		const legacyTenant = tenantSource.replace(
			/"exports": \{[\s\S]*?\n\t\}/,
			'"migrations": [{ "tag": "v1", "new_sqlite_classes": ["CupboardServer"] }]'
		);
		const error = thrownBy(() =>
			parseDeploymentConfig(controlSource, legacyTenant)
		);

		expect(error).toBeInstanceOf(WranglerConfigError);

		if (error instanceof WranglerConfigError) {
			expect(error.issues).toStrictEqual([
				{
					code: 'custom',
					path: ['migrations'],
					message: 'use declarative exports for Durable Object class lifecycle'
				}
			]);
		}
	});

	it.each([
		['an uppercase worker name', '"name": "cupboard"', '"name": "Cupboard"'],
		[
			'a bucket name with a trailing hyphen',
			'"bucket_name": "cupboard-blobs"',
			'"bucket_name": "cupboard-blobs-"'
		],
		[
			'a queue name with invalid characters',
			'"queue": "cupboard-maintenance" }',
			'"queue": "cupboard_maintenance" }'
		],
		[
			'a four-field cron trigger',
			'"crons": ["0 * * * *"]',
			'"crons": ["0 * * *"]'
		],
		[
			'a cron trigger with stray characters',
			'"crons": ["0 * * * *"]',
			'"crons": ["0 * * * *; rm"]'
		],
		[
			'a rate-limit period other than 10 or 60 seconds',
			'"period": 10',
			'"period": 30'
		],
		[
			'a rate-limit namespace ID that is not a positive integer',
			'"namespace_id": "1001"',
			'"namespace_id": "tokens"'
		],
		[
			'a compatibility date that is not a date',
			'"compatibility_date": "2026-05-15"',
			'"compatibility_date": "next-tuesday"'
		]
	])('rejects %s', (_name, needle, replacement) => {
		const error = thrownBy(
			withControl((config) => config.replace(needle, () => replacement))
		);

		expect(error).toBeInstanceOf(WranglerConfigError);

		if (error instanceof WranglerConfigError) {
			expect(error.label).toBe('control');
		}
	});

	const samplingSettings = [
		{
			name: 'trace',
			field: 'traceSamplingRate',
			needle: '"head_sampling_rate": 0.05',
			source: (rate: number) => `"head_sampling_rate": ${String(rate)}`,
			path: ['observability', 'traces', 'head_sampling_rate']
		},
		{
			name: 'log',
			field: 'logSamplingRate',
			needle: '"logs": { "head_sampling_rate": 1 }',
			source: (rate: number) =>
				`"logs": { "head_sampling_rate": ${String(rate)} }`,
			path: ['observability', 'logs', 'head_sampling_rate']
		}
	] as const;

	it.each(
		samplingSettings.flatMap((setting) =>
			[0, 0.5, 1].map((rate) => ({ ...setting, rate }))
		)
	)(
		'accepts a $name sampling rate of $rate',
		({ field, needle, source, rate }) => {
			const config = controlSource.replace(needle, () => source(rate));

			expect(parseDeploymentConfig(config, tenantSource).control).toStrictEqual(
				{
					...parseDeploymentConfig(controlSource, tenantSource).control,
					[field]: rate
				}
			);
		}
	);

	it.each(
		samplingSettings.flatMap((setting) => [
			{
				...setting,
				rate: -0.1,
				issue: {
					origin: 'number',
					code: 'too_small',
					minimum: 0,
					inclusive: true
				}
			},
			{
				...setting,
				rate: 1.5,
				issue: {
					origin: 'number',
					code: 'too_big',
					maximum: 1,
					inclusive: true
				}
			}
		])
	)(
		'rejects a $name sampling rate of $rate',
		({ needle, source, rate, issue, path }) => {
			const error = thrownBy(
				withControl((config) => config.replace(needle, () => source(rate)))
			);

			expect(error).toBeInstanceOf(WranglerConfigError);
			expect(issuesWithoutMessages(error)).toStrictEqual([
				{ ...issue, path, message: '' }
			]);
		}
	);

	it.each([
		{
			name: 'a sampling rate beside the log and trace settings',
			needle: '"observability": { "enabled": true,',
			replacement:
				'"observability": { "enabled": true, "head_sampling_rate": 0.5,',
			key: 'head_sampling_rate',
			path: ['observability']
		},
		{
			name: 'a misspelt trace sampling rate',
			needle: '"head_sampling_rate": 0.05',
			replacement: '"head_sampling_rat": 0.05',
			key: 'head_sampling_rat',
			path: ['observability', 'traces']
		},
		{
			name: 'a misspelt log sampling rate',
			needle: '"logs": { "head_sampling_rate": 1 }',
			replacement: '"logs": { "head_samplng_rate": 1 }',
			key: 'head_samplng_rate',
			path: ['observability', 'logs']
		}
	])('rejects $name', ({ needle, replacement, key, path }) => {
		const error = thrownBy(
			withControl((config) => config.replace(needle, () => replacement))
		);

		expect(error).toBeInstanceOf(WranglerConfigError);
		expect(issuesWithoutMessages(error)).toStrictEqual([
			{ code: 'unrecognized_keys', keys: [key], path, message: '' }
		]);
	});

	it('accepts cron vocabulary like ranges, steps and day names', () => {
		const config = controlSource.replace(
			'"crons": ["0 * * * *"]',
			'"crons": ["*/15 0-6 1 JAN MON-FRI"]'
		);

		expect(
			parseDeploymentConfig(config, tenantSource).control.crons
		).toStrictEqual(['*/15 0-6 1 JAN MON-FRI']);
	});
});

it('preserves a database migration directory', () => {
	const source = controlSource.replace(
		'"database_name": "cupboard"',
		'"database_name": "cupboard", "migrations_dir": "drizzle-d1"'
	);
	expect(
		parseDeploymentConfig(source, tenantSource).control.d1Databases
	).toStrictEqual([
		{
			binding: 'CUPBOARD_DB',
			databaseName: 'cupboard',
			migrationsDirectory: 'drizzle-d1'
		}
	]);
});

it.each([
	[
		{ binding: 'CUPBOARD_DB', databaseName: 'shared' },
		{ binding: 'CUPBOARD_DB', databaseName: 'other' }
	],
	[
		{
			binding: 'CUPBOARD_DB',
			databaseName: 'shared',
			migrationsDirectory: 'first'
		},
		{
			binding: 'CUPBOARD_DB',
			databaseName: 'shared',
			migrationsDirectory: 'second'
		}
	],
	[
		{ binding: 'CUPBOARD_DB', databaseName: 'shared' },
		{ binding: 'CONTROL_DB', databaseName: 'shared' }
	]
])('refuses conflicting D1 bindings %j', (first, second) => {
	expect(() => mergeD1Bindings([first, second])).toThrow(
		D1BindingConflictError
	);
});
