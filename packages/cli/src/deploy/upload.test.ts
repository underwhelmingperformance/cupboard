import { describe, expect, it } from 'vitest';

import { parseDeploymentConfig, type WorkerConfig } from './config.ts';
import {
	databaseIdSchema,
	kvNamespaceIdSchema,
	rateLimitNamespaceIdSchema,
	scriptNameSchema
} from './identifiers.ts';
import {
	buildScriptMetadata,
	MissingResourceError,
	type ResolvedResources
} from './upload.ts';

function thrownBy(run: () => unknown): unknown {
	let thrown: unknown;

	try {
		run();
	} catch (error) {
		thrown = error;
	}

	return thrown;
}

const controlConfig: WorkerConfig = {
	name: scriptNameSchema.parse('cupboard'),
	mainModule: 'worker.js',
	compatibilityDate: '2026-05-15',
	compatibilityFlags: ['nodejs_compat'],
	cpuMs: 300_000,
	observability: true,
	invocationLogs: true,
	logSamplingRate: 1,
	tracing: true,
	traceSamplingRate: 0.05,
	vars: { CUPBOARD_AUTH_ISSUER: 'cupboard', CUPBOARD_LOCAL_DEV: '' },
	durableObjects: [
		{
			binding: 'CUPBOARD_DO',
			className: 'CupboardServer',
			scriptName: scriptNameSchema.parse('cupboard-tenant')
		}
	],
	r2Buckets: [{ binding: 'BLOBS', bucketName: 'cupboard-blobs' }],
	kvNamespaces: [{ binding: 'TENANT_CACHE', title: 'cupboard-tenant-cache' }],
	d1Databases: [{ binding: 'CUPBOARD_DB', databaseName: 'cupboard' }],
	rateLimits: [
		{
			binding: 'TOKEN_RATE_LIMITER',
			namespaceId: rateLimitNamespaceIdSchema.parse('1001'),
			limit: 120,
			period: 60
		}
	],
	queueProducers: [
		{ binding: 'MAINTENANCE_QUEUE', queue: 'cupboard-maintenance' }
	],
	queueConsumers: [],
	services: [
		{
			binding: 'CUPBOARD_TENANT',
			service: scriptNameSchema.parse('cupboard-tenant'),
			entrypoint: 'CachedTenantReads'
		}
	],
	cacheEnabled: true,
	workersDev: true,
	previewUrls: true,
	crons: ['0 * * * *'],
	exports: {}
};

const resources: ResolvedResources = {
	d1: new Map([['cupboard', databaseIdSchema.parse('db-id-1')]]),
	kv: new Map([['cupboard-tenant-cache', kvNamespaceIdSchema.parse('kv-id-1')]])
};

const tracedWranglerSource = (name: string) => `{
		"name": "${name}",
		"compatibility_date": "2026-05-15",
		"observability": { "enabled": true, "traces": { "enabled": true } }
	}`;

describe('buildScriptMetadata', () => {
	it('forwards a Durable Object tombstone without adding live-class fields', () => {
		const metadata = buildScriptMetadata(
			{
				...controlConfig,
				exports: {
					VersionedR2ObjectRollbackGuard: {
						type: 'durable-object',
						state: 'deleted'
					}
				}
			},
			resources
		);

		expect(metadata.exports).toStrictEqual({
			VersionedR2ObjectRollbackGuard: {
				type: 'durable-object',
				state: 'deleted'
			}
		});
	});

	it('maps config, resolved ids, and declarative exports into upload metadata', () => {
		const metadata = buildScriptMetadata(
			{
				...controlConfig,
				exports: {
					CupboardServer: { type: 'durable-object', storage: 'sqlite' },
					VersionedR2ObjectRollbackGuard: {
						type: 'durable-object',
						storage: 'sqlite'
					}
				}
			},
			resources
		);

		expect(metadata).toStrictEqual({
			main_module: 'worker.js',
			compatibility_date: '2026-05-15',
			compatibility_flags: ['nodejs_compat'],
			observability: {
				enabled: true,
				logs: { enabled: true, invocation_logs: true, head_sampling_rate: 1 },
				traces: { enabled: true, head_sampling_rate: 0.05 }
			},
			keep_bindings: ['secret_text', 'plain_text'],
			cache_options: { enabled: true, cross_version_cache: true },
			limits: { cpu_ms: 300_000 },
			exports: {
				CupboardServer: { type: 'durable-object', storage: 'sqlite' },
				VersionedR2ObjectRollbackGuard: {
					type: 'durable-object',
					storage: 'sqlite'
				}
			},
			bindings: [
				{
					type: 'durable_object_namespace',
					name: 'CUPBOARD_DO',
					class_name: 'CupboardServer',
					script_name: 'cupboard-tenant'
				},
				{ type: 'r2_bucket', name: 'BLOBS', bucket_name: 'cupboard-blobs' },
				{ type: 'kv_namespace', name: 'TENANT_CACHE', namespace_id: 'kv-id-1' },
				{ type: 'd1', name: 'CUPBOARD_DB', database_id: 'db-id-1' },
				{
					type: 'ratelimit',
					name: 'TOKEN_RATE_LIMITER',
					namespace_id: '1001',
					simple: { limit: 120, period: 60 }
				},
				{
					type: 'queue',
					name: 'MAINTENANCE_QUEUE',
					queue_name: 'cupboard-maintenance'
				},
				{
					type: 'service',
					name: 'CUPBOARD_TENANT',
					service: 'cupboard-tenant',
					entrypoint: 'CachedTenantReads'
				},
				{ type: 'plain_text', name: 'CUPBOARD_AUTH_ISSUER', text: 'cupboard' },
				{ type: 'plain_text', name: 'CUPBOARD_LOCAL_DEV', text: '' }
			]
		});
	});

	it('turns off invocation logs when the config does', () => {
		const metadata = buildScriptMetadata(
			{ ...controlConfig, invocationLogs: false },
			resources
		);

		expect(metadata.observability).toStrictEqual({
			enabled: true,
			logs: { enabled: true, invocation_logs: false, head_sampling_rate: 1 },
			traces: { enabled: true, head_sampling_rate: 0.05 }
		});
	});

	it.each([0, 0.25, 1])('sends a trace sampling rate of %s', (rate) => {
		const metadata = buildScriptMetadata(
			{ ...controlConfig, traceSamplingRate: rate },
			resources
		);

		expect(metadata.observability).toStrictEqual({
			enabled: true,
			logs: { enabled: true, invocation_logs: true, head_sampling_rate: 1 },
			traces: { enabled: true, head_sampling_rate: rate }
		});
	});

	it("sends Cloudflare's default rate for a Worker that enables traces without one", () => {
		const { control } = parseDeploymentConfig(
			tracedWranglerSource('cupboard'),
			tracedWranglerSource('cupboard-tenant')
		);

		expect(buildScriptMetadata(control, resources).observability).toStrictEqual(
			{
				enabled: true,
				logs: { enabled: true, invocation_logs: true, head_sampling_rate: 1 },
				traces: { enabled: true, head_sampling_rate: 1 }
			}
		);
	});

	it.each([0, 0.5, 1])('sends a log sampling rate of %s', (rate) => {
		const metadata = buildScriptMetadata(
			{ ...controlConfig, logSamplingRate: rate },
			resources
		);

		expect(metadata.observability).toStrictEqual({
			enabled: true,
			logs: { enabled: true, invocation_logs: true, head_sampling_rate: rate },
			traces: { enabled: true, head_sampling_rate: 0.05 }
		});
	});

	it('omits traces when tracing is disabled', () => {
		const metadata = buildScriptMetadata(
			{ ...controlConfig, tracing: false },
			resources
		);

		expect(metadata.observability).toStrictEqual({
			enabled: true,
			logs: { enabled: true, invocation_logs: true, head_sampling_rate: 1 }
		});
	});

	it('omits limits and exports when absent', () => {
		const metadata = buildScriptMetadata(
			{ ...controlConfig, cpuMs: undefined },
			resources
		);

		expect(metadata.limits).toBeUndefined();
		expect(metadata.exports).toBeUndefined();
	});

	it('throws when a resolved id is missing', () => {
		const thrown = thrownBy(() =>
			buildScriptMetadata(controlConfig, {
				d1: new Map(),
				kv: resources.kv
			})
		);

		expect(thrown).toBeInstanceOf(MissingResourceError);

		if (thrown instanceof MissingResourceError) {
			expect({
				name: thrown.name,
				kind: thrown.kind,
				resourceName: thrown.resourceName
			}).toStrictEqual({
				name: 'MissingResourceError',
				kind: 'D1 database',
				resourceName: 'cupboard'
			});
		}
	});
});
