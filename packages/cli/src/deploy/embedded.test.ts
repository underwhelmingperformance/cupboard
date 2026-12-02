import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { payloadToArtifact } from './artifact.ts';
import { EmbeddedArtifactError, parseEmbeddedPayload } from './embedded.ts';

function thrownBy(run: () => unknown): unknown {
	let thrown: unknown;

	try {
		run();
	} catch (error) {
		thrown = error;
	}

	return thrown;
}

const controlSource = `{
	"name": "cupboard",
	"compatibility_date": "2026-05-15",
	"compatibility_flags": ["nodejs_compat"],
	"r2_buckets": [{ "binding": "BLOBS", "bucket_name": "cupboard-blobs" }],
	"d1_databases": [{ "binding": "CUPBOARD_DB", "database_name": "cupboard" }],
	"observability": { "enabled": true }
}`;

const tenantSource = `{
	"name": "cupboard-tenant",
	"compatibility_date": "2026-05-15",
	"compatibility_flags": ["nodejs_compat"],
	"exports": {
		"CupboardServer": { "type": "durable-object", "storage": "sqlite" }
	}
}`;

const payloadJson = JSON.stringify({
	controlSource,
	tenantSource,
	controlBundle: { mainModule: 'worker.js', code: 'control-bytes' },
	tenantBundle: { mainModule: 'tenant-worker.js', code: 'tenant-bytes' },
	d1Migrations: [
		{
			name: '0000_a.sql',
			sha256:
				'7f07f8d020fed7a8f79462634bc21708339f44069448533d8d9a9973f4386065',
			statements: ['CREATE TABLE a (id);']
		}
	],
	buildVersion: 'abc123def456'
});

describe('parseEmbeddedPayload', () => {
	it('rebuilds the artifact, parsing the embedded wrangler sources', () => {
		const artifact = payloadToArtifact(parseEmbeddedPayload(payloadJson));

		expect(artifact).toStrictEqual({
			config: {
				control: {
					name: 'cupboard',
					mainModule: 'worker.js',
					compatibilityDate: '2026-05-15',
					compatibilityFlags: ['nodejs_compat'],
					cpuMs: undefined,
					observability: true,
					invocationLogs: true,
					logSamplingRate: 1,
					tracing: false,
					traceSamplingRate: 1,
					vars: {},
					durableObjects: [],
					r2Buckets: [{ binding: 'BLOBS', bucketName: 'cupboard-blobs' }],
					kvNamespaces: [],
					d1Databases: [{ binding: 'CUPBOARD_DB', databaseName: 'cupboard' }],
					rateLimits: [],
					queueProducers: [],
					queueConsumers: [],
					services: [],
					cacheEnabled: false,
					workersDev: true,
					previewUrls: true,
					crons: [],
					exports: {}
				},
				tenant: {
					name: 'cupboard-tenant',
					mainModule: 'tenant-worker.js',
					compatibilityDate: '2026-05-15',
					compatibilityFlags: ['nodejs_compat'],
					cpuMs: undefined,
					observability: false,
					invocationLogs: true,
					logSamplingRate: 1,
					tracing: false,
					traceSamplingRate: 1,
					vars: {},
					durableObjects: [],
					r2Buckets: [],
					kvNamespaces: [],
					d1Databases: [],
					rateLimits: [],
					queueProducers: [],
					queueConsumers: [],
					services: [],
					cacheEnabled: false,
					workersDev: true,
					previewUrls: true,
					crons: [],
					exports: {
						CupboardServer: { type: 'durable-object', storage: 'sqlite' }
					}
				}
			},
			controlBundle: { mainModule: 'worker.js', code: 'control-bytes' },
			tenantBundle: { mainModule: 'tenant-worker.js', code: 'tenant-bytes' },
			d1Migrations: [
				{
					name: '0000_a.sql',
					sha256:
						'7f07f8d020fed7a8f79462634bc21708339f44069448533d8d9a9973f4386065',
					statements: ['CREATE TABLE a (id);']
				}
			],
			buildVersion: 'abc123def456'
		});
	});

	it('rejects a payload of the wrong shape', () => {
		const error = z
			.instanceof(EmbeddedArtifactError)
			.parse(thrownBy(() => parseEmbeddedPayload('{"controlSource":"x"}')));

		expect({
			name: error.name,
			hasDetail: error.detail.length > 0
		}).toStrictEqual({
			name: 'EmbeddedArtifactError',
			hasDetail: true
		});
	});
});

it('preserves migration sets keyed by database binding', () => {
	const legacy = parseEmbeddedPayload(payloadJson);
	const d1MigrationSets = { CONTROL_DB: legacy.d1Migrations };
	const payload = { ...legacy, d1MigrationSets };

	expect(parseEmbeddedPayload(JSON.stringify(payload))).toStrictEqual(payload);
	expect(payloadToArtifact(payload)).toStrictEqual({
		...payloadToArtifact(legacy),
		d1MigrationSets
	});
});
