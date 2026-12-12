import { Miniflare, type WorkerOptions } from 'miniflare';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { z } from 'zod';

import { buildArtifactFromTree } from './artifact.ts';
import { createEsbuildBundler } from './bundle.ts';
import { type DurableObjectExport } from './config.ts';
import { databaseIdSchema, kvNamespaceIdSchema } from './identifiers.ts';
import { findCheckoutRoot } from './source.ts';
import { buildScriptMetadata, type ResolvedResources } from './upload.ts';

// Bundling both real Workers and booting them in workerd is the integration
// proof that the esbuild config produces deployable bytes: the heavy server
// dependencies (the AWS SDK under `nodejs_compat`, the Durable Object's inlined
// `.sql` migrations) must survive bundling and run.
const state: {
	miniflare?: Miniflare;
	tenantExports?: Readonly<Record<string, DurableObjectExport>>;
	controlExports?: Readonly<Record<string, DurableObjectExport>>;
	controlDatabaseGuards?: {
		readonly control: boolean;
		readonly tenant: boolean;
	};
	pathAuthorityGuards?: { readonly control: boolean; readonly tenant: boolean };
	hasVersionedR2ObjectRollbackGuardExport?: boolean;
} = {};

function activeMiniflare(): Miniflare {
	if (state.miniflare === undefined) {
		throw new Error('Miniflare was not started.');
	}

	return state.miniflare;
}

type WorkerEnv = NonNullable<WorkerOptions['config']['env']>;

// Plain string bindings as Miniflare 5 text `env` entries.
function textEnv(bindings: Readonly<Record<string, string>>): WorkerEnv {
	return Object.fromEntries(
		Object.entries(bindings).map(([name, value]) => [
			name,
			{ type: 'text', value }
		])
	);
}

beforeAll(async () => {
	const checkoutRoot = z.string().parse(findCheckoutRoot(process.cwd()));

	const artifact = await buildArtifactFromTree(
		checkoutRoot,
		createEsbuildBundler()
	);
	const resources: ResolvedResources = {
		d1: new Map(
			artifact.config.control.d1Databases.map(({ databaseName }) => [
				databaseName,
				databaseIdSchema.parse('fixture-database')
			])
		),
		kv: new Map(
			artifact.config.control.kvNamespaces.map(({ title }) => [
				title,
				kvNamespaceIdSchema.parse('fixture-namespace')
			])
		)
	};
	state.tenantExports = buildScriptMetadata(
		artifact.config.tenant,
		resources
	).exports;
	state.controlExports = buildScriptMetadata(
		artifact.config.control,
		resources
	).exports;
	state.controlDatabaseGuards = {
		control: /export \{[\s\S]*\bControlDatabaseRollbackGuard\b[\s\S]*\};/.test(
			artifact.controlBundle.code
		),
		tenant: /export \{[\s\S]*\bControlDatabaseRollbackGuard\b[\s\S]*\};/.test(
			artifact.tenantBundle.code
		)
	};
	state.pathAuthorityGuards = {
		control:
			/export \{[\s\S]*\bPathReadAuthorityRollbackGuard\b[\s\S]*\};/.test(
				artifact.controlBundle.code
			),
		tenant: /export \{[\s\S]*\bPathReadAuthorityRollbackGuard\b[\s\S]*\};/.test(
			artifact.tenantBundle.code
		)
	};
	state.hasVersionedR2ObjectRollbackGuardExport =
		/export \{[\s\S]*\bVersionedR2ObjectRollbackGuard\b[\s\S]*\};/.test(
			artifact.tenantBundle.code
		);

	state.miniflare = new Miniflare({
		// The harnesses are isolated instances; Miniflare 5 would otherwise
		// register their Workers for cross-process discovery.
		enableDevRegistry: false,
		workers: [
			{
				config: {
					name: 'cupboard',
					compatibilityDate: artifact.config.control.compatibilityDate,
					compatibilityFlags: [...artifact.config.control.compatibilityFlags],
					manifest: {
						mainModule: 'worker.mjs',
						modules: {
							'worker.mjs': {
								type: 'esm',
								contents: artifact.controlBundle.code
							}
						}
					},
					env: {
						...textEnv(artifact.config.control.vars),
						CUPBOARD_DO: {
							type: 'durable-object',
							worker: 'cupboard-tenant',
							exportName: 'CupboardServer'
						},
						BLOBS: { type: 'r2', name: 'BLOBS' },
						TENANT_CACHE: { type: 'kv', id: 'TENANT_CACHE' },
						CRON_STATE: { type: 'kv', id: 'CRON_STATE' },
						CUPBOARD_DB: { type: 'd1', id: 'CUPBOARD_DB' },
						CONTROL_DB: { type: 'd1', id: 'CONTROL_DB' },
						MAINTENANCE_QUEUE: {
							type: 'queue',
							name: 'cupboard-maintenance'
						}
					}
				}
			},
			{
				config: {
					name: 'cupboard-tenant',
					compatibilityDate: artifact.config.tenant.compatibilityDate,
					compatibilityFlags: [...artifact.config.tenant.compatibilityFlags],
					manifest: {
						mainModule: 'worker.mjs',
						modules: {
							'worker.mjs': {
								type: 'esm',
								contents: artifact.tenantBundle.code
							}
						}
					},
					env: {
						...textEnv(artifact.config.tenant.vars),
						CUPBOARD_DO: {
							type: 'durable-object',
							worker: 'cupboard-tenant',
							exportName: 'CupboardServer'
						},
						BLOBS: { type: 'r2', name: 'BLOBS' },
						CUPBOARD_DB: { type: 'd1', id: 'CUPBOARD_DB' }
					},
					exports: {
						CupboardServer: {
							type: 'durable-object',
							storage: 'sqlite'
						}
					}
				}
			}
		]
	});
});

afterAll(async () => {
	await state.miniflare?.dispose();
});

it('bundles both Workers into bytes workerd can serve', async () => {
	const response = await activeMiniflare().dispatchFetch(
		'https://cupboard.store/_health'
	);

	expect({
		status: response.status,
		body: await response.text()
	}).toStrictEqual({
		status: 200,
		body: 'ok\n'
	});
});

it('couples versioned R2 object keys to declarative class lifecycle', () => {
	expect({
		exports: state.tenantExports,
		hasRollbackGuardExport: state.hasVersionedR2ObjectRollbackGuardExport
	}).toStrictEqual({
		exports: {
			ControlDatabaseRollbackGuard: {
				type: 'durable-object',
				storage: 'sqlite'
			},
			CupboardServer: { type: 'durable-object', storage: 'sqlite' },
			VersionedR2ObjectRollbackGuard: {
				type: 'durable-object',
				storage: 'sqlite'
			},
			PathReadAuthorityRollbackGuard: {
				type: 'durable-object',
				storage: 'sqlite'
			}
		},
		hasRollbackGuardExport: true
	});
});

it('protects path read authority with both Worker class lifecycles', () => {
	expect({
		control: state.controlExports,
		tenant: state.tenantExports,
		exported: state.pathAuthorityGuards
	}).toStrictEqual({
		control: {
			ControlDatabaseRollbackGuard: {
				type: 'durable-object',
				storage: 'sqlite'
			},
			PathReadAuthorityRollbackGuard: {
				type: 'durable-object',
				storage: 'sqlite'
			}
		},
		tenant: {
			ControlDatabaseRollbackGuard: {
				type: 'durable-object',
				storage: 'sqlite'
			},
			CupboardServer: { type: 'durable-object', storage: 'sqlite' },
			VersionedR2ObjectRollbackGuard: {
				type: 'durable-object',
				storage: 'sqlite'
			},
			PathReadAuthorityRollbackGuard: {
				type: 'durable-object',
				storage: 'sqlite'
			}
		},
		exported: { control: true, tenant: true }
	});
});

it('exports control database rollback guards from both Worker bundles', () => {
	expect(state.controlDatabaseGuards).toStrictEqual({
		control: true,
		tenant: true
	});
});
