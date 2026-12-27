import { DatabaseSync } from 'node:sqlite';

import {
	currentLocalStep,
	expansionLocalStep,
	type SchemaTransition,
	schemaTransitions
} from '@cupboard/protocol/deployment';
import type { Reporter, ResultRow } from '@cupboard/reporter';
import { APIError, NotFoundError } from 'cloudflare';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
	LocalStepUnreachedError,
	MisclassifiedD1MigrationsError,
	TransitionIncompleteError,
	WorkersNotServingBuildError
} from '../errors.ts';

import type { DeploymentArtifact } from './artifact.ts';
import type {
	CloudflareApi,
	CustomDomain,
	CustomDomainOutcome,
	ScriptConfiguration
} from './cloudflare-api.ts';
import type { WorkerConfig } from './config.ts';
import type { DeployDependencies } from './deploy-run.ts';
import {
	collectResources,
	deploymentReviewRows,
	derivedPlanRows,
	hasMatchingBindings,
	runDeploy as runPlannedDeploy
} from './deploy-run.ts';
import {
	UnknownDeploymentTransitionError,
	UnrecognisedTransitionContractedError
} from './deployment-state.ts';
import type { DeploymentTarget } from './existing-deployment.ts';
import type { GithubWebhookKeyPlan } from './github-webhook-key.ts';
import {
	cloudflareAccountIdSchema,
	databaseIdSchema,
	kvNamespaceIdSchema,
	queueIdSchema,
	scriptNameSchema,
	zoneIdSchema
} from './identifiers.ts';
import { applyD1Migrations, type D1Migration } from './migrations.ts';
import {
	observeDeployment,
	planBlockedError,
	planDeployment,
	planOfflineDeployment,
	transitionPlanRows
} from './transition.ts';
import { planTransitions } from './transitions.ts';
import { buildScriptMetadata, type ScriptMetadata } from './upload.ts';

const scriptName = (value: string) => scriptNameSchema.parse(value);
const databaseId = (value: string) => databaseIdSchema.parse(value);
const queueId = (value: string) => queueIdSchema.parse(value);
const kvNamespaceId = (value: string) => kvNamespaceIdSchema.parse(value);

function worker(overrides: Partial<WorkerConfig>): WorkerConfig {
	return {
		name: scriptName('cupboard'),
		mainModule: 'worker.js',
		compatibilityDate: '2026-05-15',
		compatibilityFlags: ['nodejs_compat'],
		cpuMs: 300_000,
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
		exports: {},
		...overrides
	};
}

// The schema transitions that the deploy tests apply: one with contract
// migrations, which run only after every active or suspended tenant has
// recorded local step 4, and an independent one with none.
const testTransitions: readonly SchemaTransition[] = [
	{
		id: 'cache-identity',
		expand: ['0000_a.sql'],
		contract: ['0001_contract.sql'],
		contractStep: expansionLocalStep,
		reportableStepOnComplete: currentLocalStep,
		compatibilityPhase: true,
		completedBy: 'v0.0.34'
	},
	{
		id: 'deployment-transitions',
		expand: ['0002_independent.sql'],
		contract: [],
		independent: true
	}
];

const expandMigration: D1Migration = {
	name: '0000_a.sql',
	sha256: '7f07f8d020fed7a8f79462634bc21708339f44069448533d8d9a9973f4386065',
	statements: [
		'CREATE TABLE tenant (id TEXT PRIMARY KEY, status TEXT NOT NULL, local_step INTEGER, legacy TEXT);',
		'CREATE TABLE deployment_phase (id TEXT PRIMARY KEY, phase TEXT NOT NULL, required_local_step INTEGER NOT NULL, updated_at TEXT NOT NULL);'
	]
};
const contractMigration: D1Migration = {
	name: '0001_contract.sql',
	sha256: 'a'.repeat(64),
	statements: ['ALTER TABLE tenant DROP COLUMN legacy;']
};
const independentMigration: D1Migration = {
	name: '0002_independent.sql',
	sha256: 'b'.repeat(64),
	statements: ['CREATE TABLE later (id INTEGER PRIMARY KEY);']
};

const artifact: DeploymentArtifact = {
	config: {
		control: worker({
			name: scriptName('cupboard'),
			services: [
				{
					binding: 'CUPBOARD_TENANT',
					service: scriptName('cupboard-tenant'),
					entrypoint: 'CachedTenantReads'
				}
			],
			kvNamespaces: [
				{ binding: 'TENANT_CACHE', title: 'cupboard-tenant-cache' }
			],
			queueProducers: [
				{ binding: 'MAINTENANCE_QUEUE', queue: 'cupboard-maintenance' }
			],
			queueConsumers: [
				{
					queue: 'cupboard-maintenance',
					maxBatchSize: 1,
					maxBatchTimeout: 5,
					maxRetries: 3,
					maxConcurrency: 4,
					deadLetterQueue: 'cupboard-maintenance-dlq'
				}
			],
			crons: ['0 * * * *']
		}),
		tenant: worker({
			name: scriptName('cupboard-tenant'),
			cacheEnabled: true,
			workersDev: false,
			previewUrls: false,
			exports: {
				CupboardServer: { type: 'durable-object', storage: 'sqlite' },
				VersionedR2ObjectRollbackGuard: {
					type: 'durable-object',
					storage: 'sqlite'
				}
			}
		})
	},
	controlBundle: { mainModule: 'worker.js', code: 'control' },
	tenantBundle: { mainModule: 'tenant-worker.js', code: 'tenant' },
	d1Migrations: [expandMigration, contractMigration, independentMigration],
	buildVersion: 'abc123def456'
};

async function runDeploy(
	dependencies: Omit<DeployDependencies, 'plan'> & {
		readonly artifact: DeploymentArtifact;
	}
): Promise<ResultRow[]> {
	const { artifact: source, ...rest } = dependencies;
	return runPlannedDeploy({
		...rest,
		plan: {
			artifact: source,
			allowanceSource: { kind: 'offline' },
			observation: { kind: 'offline' },
			transitions: planTransitions(source.d1Migrations, testTransitions)
		}
	});
}

const silentReporter: Reporter = {
	phase: (_label, body) =>
		Promise.resolve(body({ fact: vi.fn(), warn: vi.fn(), result: vi.fn() })),
	progress: (_label, _options, body) =>
		Promise.resolve(body({ advance: vi.fn(), fact: vi.fn(), warn: vi.fn() })),
	steps: (_label, body) =>
		Promise.resolve(
			body({
				message: vi.fn(),
				group: () => ({ message: vi.fn(), success: vi.fn(), error: vi.fn() }),
				warn: vi.fn()
			})
		),
	result: vi.fn(),
	data: vi.fn(),
	warn: vi.fn(),
	info: vi.fn(),
	success: vi.fn(),
	step: vi.fn(),
	error: vi.fn()
};

// A reporter that collects the facts from each `reporter.phase` call, in order.
function factReporter(facts: [string, unknown][]): Reporter {
	return {
		...silentReporter,
		phase: (_label, body) =>
			Promise.resolve(
				body({
					fact: (label, value) => {
						facts.push([label, value]);
					},
					warn: vi.fn(),
					result: vi.fn()
				})
			)
	};
}

function recordFallbackApiCall(calls: string[], member: string): void {
	const call = `unexpected:${member}`;
	calls.push(call);
}

function absentString(): string | undefined {
	return undefined;
}

interface RecordingApiOptions {
	readonly alreadyDeployed?: Readonly<Record<string, DeployedBuild>>;
	// Whether `findD1Database` finds the D1 database. Only the plan's
	// observation calls it.
	readonly existing?: boolean;
}

/**
A Cloudflare API that records every call and tracks each script's deployed
build. A script has no configuration until it is uploaded, and afterwards
reports the build of that upload. `alreadyDeployed` sets the build each script
is running when the deploy starts.

The deploy checks the deployed build twice: before the uploads, to decide
which scripts to upload, and after them, to confirm the new build is serving.
Tracking the state lets both checks see what they would see in production.

D1 is an in-memory SQLite database, so the walk reads back the rows that its
own writes and migrations produced. It starts empty; a test seeds it
through `database` for a deployment in an earlier state.
*/
function recordingApi(options: RecordingApiOptions = {}): {
	api: CloudflareApi;
	calls: string[];
	database: DatabaseSync;
	secretBindings: Map<string, Set<string>>;
} {
	const calls: string[] = [];
	const database = new DatabaseSync(':memory:');
	const deployedBuilds = new Map<string, DeployedBuild>(
		Object.entries(options.alreadyDeployed ?? {})
	);
	const secretBindings = new Map<string, Set<string>>();

	return {
		calls,
		database,
		secretBindings,
		api: {
			listAccounts: () =>
				Promise.resolve([
					{ id: cloudflareAccountIdSchema.parse('acc'), name: 'Acme' }
				]),
			listAccountSubscriptions: () =>
				Promise.resolve({ kind: 'listed' as const, subscriptions: [] }),
			r2BucketExists: () => {
				recordFallbackApiCall(calls, 'r2BucketExists');
				return Promise.resolve(false);
			},
			findR2Bucket: () => {
				recordFallbackApiCall(calls, 'findR2Bucket');
				return Promise.resolve(undefined);
			},
			findKvNamespace: () => {
				recordFallbackApiCall(calls, 'findKvNamespace');
				return Promise.resolve(undefined);
			},
			findQueue: () => {
				recordFallbackApiCall(calls, 'findQueue');
				return Promise.resolve(undefined);
			},
			listScriptNames: () => {
				recordFallbackApiCall(calls, 'listScriptNames');
				return Promise.resolve([]);
			},
			listTokenPermissionGroups: () => {
				recordFallbackApiCall(calls, 'listTokenPermissionGroups');
				return Promise.resolve([]);
			},
			findApiTokenId: () => {
				recordFallbackApiCall(calls, 'findApiTokenId');
				return Promise.resolve(absentString());
			},
			createApiToken: () => {
				recordFallbackApiCall(calls, 'createApiToken');
				return Promise.resolve({ id: '', value: '' });
			},
			rollApiTokenSecret: () => {
				recordFallbackApiCall(calls, 'rollApiTokenSecret');
				return Promise.resolve('');
			},
			getWorkersDevSubdomain: () => {
				recordFallbackApiCall(calls, 'getWorkersDevSubdomain');
				return Promise.resolve(absentString());
			},
			setWorkersDevRoutes(scriptName, routes) {
				calls.push(
					`workers-dev:${scriptName}:${String(routes.workersDev)}:${String(routes.previewUrls)}`
				);
				return Promise.resolve();
			},
			queryWorkerLogs: () => Promise.resolve([]),
			ensureR2Bucket(name) {
				calls.push(`r2:${name}`);
				return Promise.resolve();
			},
			ensureStagingLifecycleRule(name) {
				calls.push(`lifecycle:${name}`);
				return Promise.resolve();
			},
			findD1Database: () =>
				Promise.resolve(
					options.existing === true ? databaseId('db-id') : undefined
				),
			findD1DatabaseName: () => Promise.resolve(undefined),
			listSchedules: () => Promise.resolve([]),
			findConsumerDeadLetterQueue: () => Promise.resolve(undefined),
			ensureD1Database(name) {
				calls.push(`d1:${name}`);
				return Promise.resolve(databaseId('db-id'));
			},
			ensureKvNamespace(title) {
				calls.push(`kv:${title}`);
				return Promise.resolve(kvNamespaceId(`kv-${title}`));
			},
			ensureQueue(name) {
				calls.push(`queue:${name}`);
				return Promise.resolve(queueId(`qid-${name}`));
			},
			d1QueryBatch(_databaseId, statements) {
				const first = statements[0];
				calls.push(
					`d1q:${(typeof first === 'string' ? first : first?.sql)?.slice(0, 12) ?? ''}`
				);
				for (const statement of statements) {
					if (typeof statement === 'string') {
						database.exec(statement);
						continue;
					}
					database.prepare(statement.sql).run(...statement.params);
				}
				return Promise.resolve();
			},
			d1QueryRows(_databaseId, sql) {
				calls.push(`d1qr:${sql.slice(0, 12)}`);
				const rows = database.prepare(sql).all();

				return Promise.resolve(
					rows.flatMap((row) => {
						const [value] = Object.values(row);

						return typeof value === 'string' ? value : [];
					})
				);
			},
			getScriptConfiguration(scriptName) {
				calls.push(`config:${scriptName}`);

				const build = deployedBuilds.get(scriptName);

				return Promise.resolve(
					build === undefined
						? undefined
						: deployedConfiguration(scriptName, build)
				);
			},
			uploadScript(scriptName, metadata) {
				calls.push(`upload:${scriptName}`);
				if (!metadata.keep_bindings?.includes('secret_text')) {
					secretBindings.delete(scriptName);
				}
				deployedBuilds.set(
					scriptName,
					metadata.annotations?.['workers/tag'] ?? ''
				);
				return Promise.resolve();
			},
			listDeployedVersions(scriptName) {
				calls.push(`versions:${scriptName}`);
				return Promise.resolve([{ versionId: 'v1', percentage: 100 }]);
			},
			ensureQueueConsumer(queueId, scriptName) {
				calls.push(`consumer:${queueId}->${scriptName}`);
				return Promise.resolve();
			},
			ensureSchedules(scriptName, crons) {
				calls.push(`cron:${scriptName}:${crons.join(',')}`);
				return Promise.resolve();
			},
			putSecret(scriptName, secret) {
				calls.push(`secret:${scriptName}:${secret.name}`);
				const bindings = secretBindings.get(scriptName) ?? new Set<string>();
				bindings.add(secret.name);
				secretBindings.set(scriptName, bindings);
				deployedBuilds.set(scriptName, noBuildVersion);
				return Promise.resolve();
			},
			deleteSecret(scriptName, name) {
				calls.push(`delete-secret:${scriptName}:${name}`);
				return Promise.resolve();
			},
			listScriptSecrets(scriptName) {
				calls.push(`secrets:${scriptName}`);
				return Promise.resolve([]);
			},
			findZoneId(name) {
				calls.push(`zone:${name}`);
				return Promise.resolve(zoneIdSchema.parse('zone-1'));
			},
			findCustomDomain: () => {
				recordFallbackApiCall(calls, 'findCustomDomain');
				return Promise.resolve(absentString());
			},
			listCustomDomains: () => {
				recordFallbackApiCall(calls, 'listCustomDomains');
				return Promise.resolve([]);
			},
			findHostnameWorkers: () => {
				recordFallbackApiCall(calls, 'findHostnameWorkers');
				return Promise.resolve({ customDomain: undefined, routes: [] });
			},
			setCustomDomain(scriptName, domain) {
				calls.push(`domain:${domain?.hostname ?? '(none)'}->${scriptName}`);
				return Promise.resolve('set');
			}
		}
	};
}

/**
Applies `migrations` as an earlier release's deploy did, then clears the
recorded calls, so a test starts from that deployment's state.
*/
async function seedApplied(
	recording: ReturnType<typeof recordingApi>,
	migrations: readonly D1Migration[]
): Promise<void> {
	await applyD1Migrations(
		{
			queryBatch: (id, statements) =>
				recording.api.d1QueryBatch(id, statements),
			queryRows: (id, sql) => recording.api.d1QueryRows(id, sql)
		},
		databaseId('db-id'),
		migrations
	);
	recording.calls.length = 0;
}

function insertTenants(
	database: DatabaseSync,
	tenants: readonly { id: string; localStep: number | undefined }[]
): void {
	const insertStepped = database.prepare(
		'INSERT INTO tenant (id, status, local_step) VALUES (?, ?, ?)'
	);
	const insertUnstepped = database.prepare(
		'INSERT INTO tenant (id, status) VALUES (?, ?)'
	);

	for (const tenant of tenants) {
		if (tenant.localStep === undefined) {
			insertUnstepped.run(tenant.id, 'active');
			continue;
		}

		insertStepped.run(tenant.id, 'active', tenant.localStep);
	}
}

function appliedMigrations(database: DatabaseSync): string[] {
	return database
		.prepare('SELECT name FROM d1_migrations ORDER BY name')
		.all()
		.flatMap((row) => (typeof row.name === 'string' ? row.name : []));
}

function recordedTransitions(database: DatabaseSync): Record<string, string> {
	const rows = database
		.prepare('SELECT id, state, updated_at FROM deployment_transition')
		.all();

	return Object.fromEntries(
		rows.map((row) => [
			String(row.id),
			`${String(row.state)}@${String(row.updated_at)}`
		])
	);
}

function recordedPhase(database: DatabaseSync): string | undefined {
	const row = database
		.prepare("SELECT phase FROM deployment_phase WHERE id = 'current'")
		.get();

	return typeof row?.phase === 'string' ? row.phase : undefined;
}

// The D1 calls before the upload on a fresh database. The deploy finds no
// tenant table, and the walk finds no d1_migrations, deployment_transition or
// deployment_phase table, creates deployment_transition, and then applies and
// records every transition, contract migrations included. Before the contract
// migrations it records that they have started.
const preparedFreshDatabase = [
	'd1qr:SELECT name ',
	'd1qr:SELECT tbl_n',
	'd1qr:SELECT tbl_n',
	'd1qr:SELECT tbl_n',
	'd1q:CREATE TABLE',
	'd1q:CREATE TABLE',
	'd1qr:SELECT name ',
	'd1q:ALTER TABLE ',
	'd1qr:SELECT name ',
	'd1q:CREATE TABLE',
	'd1q:INSERT INTO ',
	'd1q:INSERT INTO ',
	'd1q:CREATE TABLE',
	'd1qr:SELECT name ',
	'd1qr:SELECT name ',
	'd1q:ALTER TABLE ',
	'd1q:INSERT INTO ',
	'd1q:CREATE TABLE',
	'd1q:CREATE TABLE',
	'd1qr:SELECT name ',
	'd1qr:SELECT name ',
	'd1q:CREATE TABLE',
	'd1q:INSERT INTO ',
	'd1q:INSERT INTO '
];

// The D1 and API calls after the upload when every transition is already
// complete: the walk reads the recorded states and the applied migrations,
// checks that both Workers serve the build, and only then creates the
// transition table if it is missing.
const completedTransitions = [
	'd1qr:SELECT tbl_n',
	'd1qr:SELECT COALE',
	'd1qr:SELECT tbl_n',
	'd1qr:SELECT phase',
	'd1qr:SELECT tbl_n',
	'd1qr:SELECT name ',
	'd1qr:SELECT name ',
	'versions:cupboard',
	'config:cupboard',
	'versions:cupboard-tenant',
	'config:cupboard-tenant',
	'd1q:CREATE TABLE'
];

const fixedNow = (): Date => new Date('2026-01-01T00:00:00.000Z');

const noBuildVersion = Symbol('no-build-version');

// What a deployed script reports as its build. A settings update can drop the
// build tag altogether, and `noBuildVersion` stands for that.
type DeployedBuild = string | typeof noBuildVersion;

function deployedConfiguration(
	script: string,
	buildVersion: DeployedBuild = artifact.buildVersion
): ScriptConfiguration {
	const resources = {
		d1: new Map([['cupboard', databaseId('db-id')]]),
		kv: new Map([
			['cupboard-tenant-cache', kvNamespaceId('kv-cupboard-tenant-cache')]
		])
	};
	const config =
		script === 'cupboard-tenant'
			? artifact.config.tenant
			: artifact.config.control;
	const { bindings } = buildScriptMetadata(
		{
			...config,
			vars: { ...config.vars, GITHUB_WEBHOOK_KEY_CURRENT: 'A' }
		},
		resources
	);

	return {
		...(buildVersion !== noBuildVersion && { buildVersion }),
		bindings: [
			// Keep this secret binding. Without it nothing checks that
			// hasMatchingBindings ignores secrets.
			{ type: 'secret_text', name: 'R2_SECRET_ACCESS_KEY' },
			...(bindings ?? [])
		],
		cacheEnabled: config.cacheEnabled,
		crossVersionCache: config.cacheEnabled,
		logSamplingRate: config.logSamplingRate,
		traceSamplingRate: config.traceSamplingRate,
		tracesEnabled: config.tracing,
		observabilityEnabled: config.observability,
		logsEnabled: config.observability,
		invocationLogs: config.invocationLogs
	};
}

describe('collectResources', () => {
	it('dedupes resources across both workers, including the dead-letter queue', () => {
		expect(collectResources(artifact.config)).toStrictEqual({
			r2Buckets: ['cupboard-blobs'],
			d1Databases: ['cupboard'],
			kvTitles: ['cupboard-tenant-cache'],
			queues: ['cupboard-maintenance', 'cupboard-maintenance-dlq']
		});
	});
});

describe('hasMatchingBindings', () => {
	const database = { type: 'd1', name: 'DB', database_id: 'db-id' } as const;
	const variable = (text: string) =>
		({ type: 'plain_text', name: 'EXAMPLE', text }) as const;

	it.each([
		{ configured: undefined, live: 'custom', matches: true },
		{ configured: '', live: 'custom', matches: false },
		{ configured: '0', live: 'custom', matches: false },
		{ configured: 'custom', live: 'custom', matches: true },
		{ configured: 'custom', live: undefined, matches: false }
	])(
		'compares a variable configured as $configured with live value $live',
		({ configured, live, matches }) => {
			const planned = configured === undefined ? [] : [variable(configured)];
			const deployed = live === undefined ? [] : [variable(live)];

			expect(
				hasMatchingBindings([database, ...planned], [database, ...deployed])
			).toBe(matches);
		}
	);

	it('still detects an extra resource alongside an unmanaged variable', () => {
		const live = [
			database,
			variable('custom'),
			{ type: 'kv_namespace', name: 'EXTRA', namespace_id: 'kv-id' }
		];

		expect(hasMatchingBindings([database], live)).toBe(false);
	});

	it.each<[string, unknown, boolean]>([
		[
			'matches a live D1 binding that has only `id`',
			{ type: 'd1', name: 'DB', id: 'db-id' },
			true
		],
		[
			'matches a live D1 binding that has both fields',
			{ type: 'd1', name: 'DB', database_id: 'db-id', id: 'db-id' },
			true
		],
		[
			'does not match a live D1 binding with another database id',
			{ type: 'd1', name: 'DB', id: 'other-id' },
			false
		]
	])('%s', (_name, live, expected) => {
		expect(hasMatchingBindings([database], [live])).toBe(expected);
	});
});

describe('runDeploy', () => {
	it('does not start a deploy after cancellation', async () => {
		const controller = new AbortController();
		const reason = new Error('stop the deploy');
		const { api, calls } = recordingApi();
		controller.abort(reason);

		await expect(
			runDeploy({
				artifact,
				api,
				reporter: silentReporter,
				options: {
					domain: undefined,
					githubWebhookKey: { during: 'A', after: 'A' },
					secrets: { control: [], tenant: [] }
				},
				signal: controller.signal
			})
		).rejects.toBe(reason);
		expect(calls).toStrictEqual([]);
	});

	it('reports cancellation that occurs during the final Cloudflare operation', async () => {
		const controller = new AbortController();
		const reason = new Error('stop the deploy');
		const { api } = recordingApi();
		const cancellingApi: CloudflareApi = {
			...api,
			setCustomDomain: () => {
				controller.abort(reason);

				return Promise.resolve('set');
			}
		};

		await expect(
			runDeploy({
				artifact,
				api: cancellingApi,
				reporter: silentReporter,
				options: {
					domain: 'cupboard.store',
					githubWebhookKey: { during: 'A', after: 'A' },
					secrets: { control: [], tenant: [] }
				},
				signal: controller.signal
			})
		).rejects.toBe(reason);
	});

	it('provisions, migrates, uploads tenant before control, sets secrets and triggers', async () => {
		const { api, calls } = recordingApi();

		await runDeploy({
			artifact,
			api,
			reporter: silentReporter,
			options: {
				domain: 'cupboard.store',
				githubWebhookKey: { during: 'A', after: 'A' },
				secrets: {
					control: [{ name: 'CONTROL_KEY_WRAP_SECRET', text: 'k' }],
					tenant: [{ name: 'PUSH_ID_SIGNING_KEY', text: 'tenant-key' }]
				}
			}
		});

		expect(calls).toStrictEqual([
			'r2:cupboard-blobs',
			'lifecycle:cupboard-blobs',
			'queue:cupboard-maintenance',
			'queue:cupboard-maintenance-dlq',
			'd1:cupboard',
			'kv:cupboard-tenant-cache',
			...preparedFreshDatabase,
			'config:cupboard-tenant',
			'config:cupboard',
			'workers-dev:cupboard-tenant:false:false',
			'upload:cupboard-tenant',
			'upload:cupboard',
			'workers-dev:cupboard-tenant:false:false',
			'secret:cupboard:CONTROL_KEY_WRAP_SECRET',
			'secret:cupboard-tenant:PUSH_ID_SIGNING_KEY',
			'upload:cupboard-tenant',
			'upload:cupboard',
			'queue:cupboard-maintenance',
			'consumer:qid-cupboard-maintenance->cupboard',
			'cron:cupboard:0 * * * *',
			'zone:cupboard.store',
			'domain:cupboard.store->cupboard',
			...completedTransitions
		]);
	});

	it.each([
		{
			script: 'cupboard',
			secret: { name: 'CONTROL_KEY_WRAP_SECRET', text: 'control-key' },
			secrets: {
				control: [{ name: 'CONTROL_KEY_WRAP_SECRET', text: 'control-key' }],
				tenant: []
			}
		},
		{
			script: 'cupboard-tenant',
			secret: { name: 'PUSH_ID_SIGNING_KEY', text: 'tenant-key' },
			secrets: {
				control: [],
				tenant: [{ name: 'PUSH_ID_SIGNING_KEY', text: 'tenant-key' }]
			}
		}
	])(
		'restores $script build metadata after setting its secret',
		async ({ script, secret, secrets }) => {
			const { api, calls, secretBindings } = recordingApi({
				alreadyDeployed: {
					cupboard: artifact.buildVersion,
					'cupboard-tenant': artifact.buildVersion
				}
			});

			await runDeploy({
				artifact,
				api,
				reporter: silentReporter,
				options: {
					domain: undefined,
					secrets,
					githubWebhookKey: { during: 'A', after: 'A' }
				}
			});

			expect({
				changes: calls.filter(
					(call) => call.startsWith('secret:') || call.startsWith('upload:')
				),
				secretBindings: [...secretBindings].map(([name, bindings]) => ({
					name,
					bindings: [...bindings]
				}))
			}).toStrictEqual({
				changes: [`secret:${script}:${secret.name}`, `upload:${script}`],
				secretBindings: [{ name: script, bindings: [secret.name] }]
			});
		}
	);

	it('retries a build restoration upload that failed after a secret update', async () => {
		const { api, calls, secretBindings } = recordingApi({
			alreadyDeployed: {
				cupboard: artifact.buildVersion,
				'cupboard-tenant': artifact.buildVersion
			}
		});
		const secret = { name: 'CONTROL_KEY_WRAP_SECRET', text: 'control-key' };
		const secrets = { control: [secret], tenant: [] };
		const failedUpload = new Error('Worker upload failed');
		let shouldFail = true;
		const failingApi: CloudflareApi = {
			...api,
			uploadScript: (scriptName, metadata, bundle) => {
				if (shouldFail) {
					shouldFail = false;
					calls.push(`upload-failed:${scriptName}`);
					return Promise.reject(failedUpload);
				}

				return api.uploadScript(scriptName, metadata, bundle);
			}
		};

		await expect(
			runDeploy({
				artifact,
				api: failingApi,
				reporter: silentReporter,
				options: {
					domain: undefined,
					secrets,
					githubWebhookKey: { during: 'A', after: 'A' }
				}
			})
		).rejects.toBe(failedUpload);

		const retryFrom = calls.length;

		await runDeploy({
			artifact,
			api: failingApi,
			reporter: silentReporter,
			options: {
				domain: undefined,
				secrets,
				githubWebhookKey: { during: 'A', after: 'A' }
			}
		});

		expect({
			firstAttempt: calls
				.slice(0, retryFrom)
				.filter(
					(call) => call.startsWith('secret:') || call.startsWith('upload-')
				),
			retry: calls
				.slice(retryFrom)
				.filter(
					(call) => call.startsWith('secret:') || call.startsWith('upload:')
				),
			secretBindings: [...secretBindings].map(([name, bindings]) => ({
				name,
				bindings: [...bindings]
			}))
		}).toStrictEqual({
			firstAttempt: [
				'secret:cupboard:CONTROL_KEY_WRAP_SECRET',
				'upload-failed:cupboard'
			],
			retry: [
				'upload:cupboard',
				'secret:cupboard:CONTROL_KEY_WRAP_SECRET',
				'upload:cupboard'
			],
			secretBindings: [
				{ name: 'cupboard', bindings: ['CONTROL_KEY_WRAP_SECRET'] }
			]
		});
	});

	it('removes schedules and custom domains that are no longer configured', async () => {
		const { api, calls } = recordingApi();
		const withoutCrons: DeploymentArtifact = {
			...artifact,
			config: {
				...artifact.config,
				control: { ...artifact.config.control, crons: [] }
			}
		};

		await runDeploy({
			artifact: withoutCrons,
			api,
			reporter: silentReporter,
			options: {
				domain: undefined,
				githubWebhookKey: { during: 'A', after: 'A' },
				secrets: { control: [], tenant: [] }
			}
		});

		expect(
			calls.filter(
				(call) => call.startsWith('cron:') || call.startsWith('domain:')
			)
		).toStrictEqual(['cron:cupboard:', 'domain:(none)->cupboard']);
	});

	it('uploads control first when the target removes the named entrypoint', async () => {
		const { api, calls } = recordingApi();
		const withoutNamedEntrypoint: DeploymentArtifact = {
			...artifact,
			config: {
				...artifact.config,
				control: {
					...artifact.config.control,
					services: [
						...artifact.config.control.services.map((service) => ({
							...service,
							entrypoint: undefined
						})),
						{
							binding: 'OTHER_SERVICE',
							service: scriptName('cupboard-tenant'),
							entrypoint: 'OtherEntrypoint'
						}
					]
				}
			}
		};

		await runDeploy({
			artifact: withoutNamedEntrypoint,
			api,
			reporter: silentReporter,
			options: {
				domain: undefined,
				githubWebhookKey: { during: 'A', after: 'A' },
				secrets: {
					control: [{ name: 'CONTROL_KEY_WRAP_SECRET', text: 'control-key' }],
					tenant: [{ name: 'PUSH_ID_SIGNING_KEY', text: 'tenant-key' }]
				}
			}
		});

		expect(
			calls.filter(
				(call) => call.startsWith('upload:') || call.startsWith('secret:')
			)
		).toStrictEqual([
			'upload:cupboard',
			'upload:cupboard-tenant',
			'secret:cupboard:CONTROL_KEY_WRAP_SECRET',
			'secret:cupboard-tenant:PUSH_ID_SIGNING_KEY',
			'upload:cupboard',
			'upload:cupboard-tenant'
		]);
	});

	it.each([
		{ workersDev: true, previewUrls: true, calls: 1 },
		{ workersDev: true, previewUrls: false, calls: 2 },
		{ workersDev: false, previewUrls: true, calls: 2 },
		{ workersDev: false, previewUrls: false, calls: 2 }
	])(
		'reconciles workers.dev=$workersDev and preview URLs=$previewUrls',
		async ({ workersDev, previewUrls, calls: expectedCalls }) => {
			const { api, calls } = recordingApi();
			const configuredArtifact: DeploymentArtifact = {
				...artifact,
				config: {
					...artifact.config,
					tenant: {
						...artifact.config.tenant,
						workersDev,
						previewUrls
					}
				}
			};

			await runDeploy({
				artifact: configuredArtifact,
				api,
				reporter: silentReporter,
				options: {
					domain: undefined,
					githubWebhookKey: { during: 'A', after: 'A' },
					secrets: { control: [], tenant: [] }
				}
			});

			expect(
				calls.filter((call) => call.startsWith('workers-dev:'))
			).toStrictEqual(
				Array.from(
					{ length: expectedCalls },
					() =>
						`workers-dev:cupboard-tenant:${String(workersDev)}:${String(previewUrls)}`
				)
			);
		}
	);

	it('tolerates a missing script only while restricting routes before upload', async () => {
		const { api, calls } = recordingApi();
		const missing = APIError.generate(
			404,
			{ errors: [{ code: 10_007, message: 'script not found' }] },
			'not found',
			new Headers()
		);
		expect(missing).toBeInstanceOf(NotFoundError);
		let routeAttempts = 0;
		const missingBeforeUpload: CloudflareApi = {
			...api,
			setWorkersDevRoutes: (scriptName, routes) => {
				routeAttempts += 1;
				calls.push(
					`workers-dev:${scriptName}:${String(routes.workersDev)}:${String(routes.previewUrls)}`
				);

				return routeAttempts === 1
					? Promise.reject(missing)
					: Promise.resolve();
			}
		};

		await runDeploy({
			artifact,
			api: missingBeforeUpload,
			reporter: silentReporter,
			options: {
				domain: undefined,
				githubWebhookKey: { during: 'A', after: 'A' },
				secrets: { control: [], tenant: [] }
			}
		});

		expect(routeAttempts).toBe(2);
	});

	it('surfaces other Cloudflare not-found failures before upload', async () => {
		const { api } = recordingApi();
		const missing = APIError.generate(
			404,
			{ errors: [{ code: 1000, message: 'unrelated resource not found' }] },
			'not found',
			new Headers()
		);
		let routeAttempts = 0;
		const failingApi: CloudflareApi = {
			...api,
			setWorkersDevRoutes: () => {
				routeAttempts += 1;

				return routeAttempts === 1
					? Promise.reject(missing)
					: Promise.resolve();
			}
		};

		await expect(
			runDeploy({
				artifact,
				api: failingApi,
				reporter: silentReporter,
				options: {
					domain: undefined,
					githubWebhookKey: { during: 'A', after: 'A' },
					secrets: { control: [], tenant: [] }
				}
			})
		).rejects.toBe(missing);
		expect(routeAttempts).toBe(1);
	});

	it('fails when route restriction cannot be confirmed after upload', async () => {
		const { api } = recordingApi();
		const missing = APIError.generate(
			404,
			{ errors: [{ code: 0, message: 'missing' }] },
			'not found',
			new Headers()
		);
		let routeAttempts = 0;
		const missingAfterUpload: CloudflareApi = {
			...api,
			setWorkersDevRoutes: () => {
				routeAttempts += 1;

				return routeAttempts === 2
					? Promise.reject(missing)
					: Promise.resolve();
			}
		};

		await expect(
			runDeploy({
				artifact,
				api: missingAfterUpload,
				reporter: silentReporter,
				options: {
					domain: undefined,
					githubWebhookKey: { during: 'A', after: 'A' },
					secrets: { control: [], tenant: [] }
				}
			})
		).rejects.toBe(missing);
	});

	it('finds a delegated zone without querying the public suffix', async () => {
		const { api, calls } = recordingApi();
		const delegatedApi: CloudflareApi = {
			...api,
			findZoneId: (name) => {
				calls.push(`zone:${name}`);

				return Promise.resolve(
					name === 'cache.example.co.uk'
						? zoneIdSchema.parse('delegated-zone')
						: undefined
				);
			}
		};

		await runDeploy({
			artifact,
			api: delegatedApi,
			reporter: silentReporter,
			options: {
				domain: 'api.cache.example.co.uk',
				githubWebhookKey: { during: 'A', after: 'A' },
				secrets: { control: [], tenant: [] }
			}
		});

		expect(
			calls.filter(
				(call) => call.startsWith('zone:') || call.startsWith('domain:')
			)
		).toStrictEqual([
			'zone:api.cache.example.co.uk',
			'zone:cache.example.co.uk',
			'domain:api.cache.example.co.uk->cupboard'
		]);
	});

	it.each<{
		readonly name: string;
		readonly outcome: CustomDomainOutcome;
		readonly warnings: readonly string[];
	}>([
		{
			name: 'passes no zone for a domain whose zone the token cannot see',
			outcome: 'set',
			warnings: []
		},
		{
			name: 'warns when the Worker does not have a domain whose zone the token cannot see',
			outcome: 'zone-missing',
			warnings: [
				'No Cloudflare zone for: a.example.com; add the domain to this account, then re-run.'
			]
		}
	])('$name', async ({ outcome, warnings: expectedWarnings }) => {
		const { api } = recordingApi();
		const domains: (CustomDomain | undefined)[] = [];
		const warnings: string[] = [];
		const invisibleZoneApi: CloudflareApi = {
			...api,
			findZoneId: () => Promise.resolve(undefined),
			setCustomDomain: (_scriptName, domain) => {
				domains.push(domain);

				return Promise.resolve(outcome);
			}
		};

		await runDeploy({
			artifact,
			api: invisibleZoneApi,
			reporter: {
				...silentReporter,
				phase: (_label, body) =>
					Promise.resolve(
						body({
							fact: vi.fn(),
							warn: (label, options) => {
								warnings.push(`${label}: ${options?.value ?? ''}`);
							},
							result: vi.fn()
						})
					)
			},
			options: {
				domain: 'a.example.com',
				githubWebhookKey: { during: 'A', after: 'A' },
				secrets: { control: [], tenant: [] }
			}
		});

		expect({ domains, warnings }).toStrictEqual({
			domains: [{ hostname: 'a.example.com', zoneId: undefined }],
			warnings: expectedWarnings
		});
	});

	it('reconciles cache settings when the live build and bindings match', async () => {
		const { api, calls } = recordingApi({
			alreadyDeployed: {
				cupboard: artifact.buildVersion,
				'cupboard-tenant': artifact.buildVersion
			}
		});
		const skipped: string[] = [];
		const succeeded: string[] = [];

		await runDeploy({
			artifact,
			api,
			reporter: {
				...silentReporter,
				success: (message) => {
					succeeded.push(message);
				},
				step: (message) => {
					skipped.push(message);
				}
			},
			options: {
				domain: undefined,
				githubWebhookKey: { during: 'A', after: 'A' },
				secrets: { control: [], tenant: [] }
			}
		});

		expect({ calls, succeeded, skipped }).toStrictEqual({
			calls: [
				'r2:cupboard-blobs',
				'lifecycle:cupboard-blobs',
				'queue:cupboard-maintenance',
				'queue:cupboard-maintenance-dlq',
				'd1:cupboard',
				'kv:cupboard-tenant-cache',
				...preparedFreshDatabase,
				'config:cupboard-tenant',
				'config:cupboard',
				'workers-dev:cupboard-tenant:false:false',
				'workers-dev:cupboard-tenant:false:false',
				'queue:cupboard-maintenance',
				'consumer:qid-cupboard-maintenance->cupboard',
				'cron:cupboard:0 * * * *',
				'domain:(none)->cupboard',
				...completedTransitions
			],
			succeeded: [],
			skipped: [
				'cupboard-tenant already runs this build and configuration; upload skipped.',
				'cupboard already runs this build and configuration; upload skipped.',
				'Setting secrets · no secrets to set'
			]
		});
	});

	it.each([
		{
			name: 'trace sampling rate',
			configured: { tracing: true, traceSamplingRate: 0.05 },
			live: { tracesEnabled: true, traceSamplingRate: 1 }
		},
		{
			name: 'log sampling rate',
			configured: { logSamplingRate: 0.25 },
			live: {}
		},
		{
			name: 'traces setting',
			configured: { tracing: true },
			live: { tracesEnabled: false }
		},
		{
			name: 'logs setting',
			configured: {},
			live: { logsEnabled: false }
		},
		{
			name: 'observability setting',
			configured: {},
			live: { observabilityEnabled: false }
		},
		{
			name: 'invocation logs setting',
			configured: {},
			live: { invocationLogs: !artifact.config.tenant.invocationLogs }
		}
	])(
		'uploads a Worker whose live $name differs from the config',
		async ({ configured, live }) => {
			const { api, calls } = recordingApi({
				alreadyDeployed: {
					cupboard: artifact.buildVersion,
					'cupboard-tenant': artifact.buildVersion
				}
			});
			const liveApi: CloudflareApi = {
				...api,
				getScriptConfiguration: async (scriptName) => {
					const configuration = await api.getScriptConfiguration(scriptName);

					return scriptName === 'cupboard-tenant' && configuration !== undefined
						? { ...configuration, ...live }
						: configuration;
				}
			};

			await runDeploy({
				artifact: {
					...artifact,
					config: {
						...artifact.config,
						tenant: { ...artifact.config.tenant, ...configured }
					}
				},
				api: liveApi,
				reporter: silentReporter,
				options: {
					domain: undefined,
					githubWebhookKey: { during: 'A', after: 'A' },
					secrets: { control: [], tenant: [] }
				}
			});

			expect(calls.filter((call) => call.startsWith('upload:'))).toStrictEqual([
				'upload:cupboard-tenant'
			]);
		}
	);

	it('skips a Worker whose config disables traces even when the live trace sampling rate differs', async () => {
		const { api, calls } = recordingApi({
			alreadyDeployed: {
				cupboard: artifact.buildVersion,
				'cupboard-tenant': artifact.buildVersion
			}
		});

		await runDeploy({
			artifact: {
				...artifact,
				config: {
					...artifact.config,
					tenant: {
						...artifact.config.tenant,
						tracing: false,
						traceSamplingRate: 0.05
					}
				}
			},
			api,
			reporter: silentReporter,
			options: {
				domain: undefined,
				githubWebhookKey: { during: 'A', after: 'A' },
				secrets: { control: [], tenant: [] }
			}
		});

		expect(calls.filter((call) => call.startsWith('upload:'))).toStrictEqual(
			[]
		);
	});

	it('uploads only the Worker whose deployed build does not match', async () => {
		const { api, calls } = recordingApi({
			alreadyDeployed: {
				cupboard: artifact.buildVersion,
				'cupboard-tenant': 'previous-build'
			}
		});

		await runDeploy({
			artifact,
			api,
			reporter: silentReporter,
			options: {
				domain: undefined,
				secrets: { control: [], tenant: [] },
				githubWebhookKey: { during: 'A', after: 'A' }
			}
		});

		expect(calls.filter((call) => call.startsWith('upload:'))).toStrictEqual([
			'upload:cupboard-tenant'
		]);
	});

	it('uploads a Worker when a settings update removed its build tag', async () => {
		const { api, calls } = recordingApi({
			alreadyDeployed: {
				cupboard: noBuildVersion,
				'cupboard-tenant': artifact.buildVersion
			}
		});

		await runDeploy({
			artifact,
			api,
			reporter: silentReporter,
			options: {
				domain: undefined,
				secrets: { control: [], tenant: [] },
				githubWebhookKey: { during: 'A', after: 'A' }
			}
		});

		expect(calls.filter((call) => call.startsWith('upload:'))).toStrictEqual([
			'upload:cupboard'
		]);
	});

	it('never skips a dirty build, whose version cannot be trusted', async () => {
		const { api, calls } = recordingApi();

		await runDeploy({
			artifact: { ...artifact, buildVersion: 'abc123def456+dirty' },
			api,
			reporter: silentReporter,
			options: {
				domain: undefined,
				githubWebhookKey: { during: 'A', after: 'A' },
				secrets: { control: [], tenant: [] }
			}
		});

		expect(calls).toStrictEqual([
			'r2:cupboard-blobs',
			'lifecycle:cupboard-blobs',
			'queue:cupboard-maintenance',
			'queue:cupboard-maintenance-dlq',
			'd1:cupboard',
			'kv:cupboard-tenant-cache',
			...preparedFreshDatabase,
			'workers-dev:cupboard-tenant:false:false',
			'upload:cupboard-tenant',
			'upload:cupboard',
			'workers-dev:cupboard-tenant:false:false',
			'queue:cupboard-maintenance',
			'consumer:qid-cupboard-maintenance->cupboard',
			'cron:cupboard:0 * * * *',
			'domain:(none)->cupboard',
			...completedTransitions
		]);
	});

	it('sends each Worker its own trace sampling rate', async () => {
		const { api } = recordingApi();
		const sent: { name: string; traces: unknown }[] = [];

		await runDeploy({
			artifact: {
				...artifact,
				config: {
					control: {
						...artifact.config.control,
						tracing: true,
						traceSamplingRate: 0.05
					},
					tenant: {
						...artifact.config.tenant,
						tracing: true,
						traceSamplingRate: 0.25
					}
				}
			},
			api: {
				...api,
				uploadScript: (scriptName, metadata, bundle) => {
					sent.push({
						name: scriptName,
						traces: metadata.observability?.traces
					});

					return api.uploadScript(scriptName, metadata, bundle);
				}
			},
			now: fixedNow,
			reporter: silentReporter,
			options: {
				domain: undefined,
				githubWebhookKey: { during: 'A', after: 'A' },
				secrets: { control: [], tenant: [] }
			}
		});

		expect(sent).toStrictEqual([
			{
				name: 'cupboard-tenant',
				traces: { enabled: true, head_sampling_rate: 0.25 }
			},
			{
				name: 'cupboard',
				traces: { enabled: true, head_sampling_rate: 0.05 }
			}
		]);
	});

	it('retries an upload without CPU limits when the plan rejects them', async () => {
		const { api, calls } = recordingApi();
		const warnings: string[] = [];
		const cpuLimitsRejected = APIError.generate(
			400,
			{
				errors: [
					{
						code: 100_328,
						message: 'CPU limits are not supported for the Free plan.'
					}
				]
			},
			'400 CPU limits are not supported',
			new Headers()
		);

		const planLimitedApi: CloudflareApi = {
			...api,
			uploadScript: (scriptName, metadata, bundle) => {
				if (metadata.limits !== undefined) {
					return Promise.reject(cpuLimitsRejected);
				}

				return api.uploadScript(scriptName, metadata, bundle);
			}
		};

		await runDeploy({
			artifact: {
				...artifact,
				config: {
					control: artifact.config.control,
					tenant: { ...artifact.config.tenant, cpuMs: undefined }
				}
			},
			api: planLimitedApi,
			reporter: {
				...silentReporter,
				phase: (_label, body) =>
					Promise.resolve(
						body({
							fact: vi.fn(),
							warn: (label, options) => {
								warnings.push(`${label}: ${options?.value ?? ''}`);
							},
							result: vi.fn()
						})
					)
			},
			options: {
				domain: undefined,
				githubWebhookKey: { during: 'A', after: 'A' },
				secrets: { control: [], tenant: [] }
			}
		});

		expect({ calls, warnings }).toStrictEqual({
			calls: [
				'r2:cupboard-blobs',
				'lifecycle:cupboard-blobs',
				'queue:cupboard-maintenance',
				'queue:cupboard-maintenance-dlq',
				'd1:cupboard',
				'kv:cupboard-tenant-cache',
				...preparedFreshDatabase,
				'config:cupboard-tenant',
				'config:cupboard',
				'workers-dev:cupboard-tenant:false:false',
				'upload:cupboard-tenant',
				'upload:cupboard',
				'workers-dev:cupboard-tenant:false:false',
				'queue:cupboard-maintenance',
				'consumer:qid-cupboard-maintenance->cupboard',
				'cron:cupboard:0 * * * *',
				'domain:(none)->cupboard',
				...completedTransitions
			],
			warnings: [
				"CPU limit not applied: cupboard: this plan does not support CPU limits, so the Worker runs within the plan's CPU budget"
			]
		});
	});

	it.each([
		{
			label: 'a script still splits traffic across versions',
			versions: [
				{ versionId: 'v1', percentage: 60 },
				{ versionId: 'v2', percentage: 40 }
			],
			scripts: ['cupboard', 'cupboard-tenant']
		},
		{
			label: 'a script has no deployment at all',
			versions: [],
			scripts: ['cupboard', 'cupboard-tenant']
		}
	])(
		'does not contract a transition when $label',
		async ({ versions, scripts }) => {
			const recording = recordingApi();
			await seedApplied(recording, [expandMigration]);
			// A tenant makes this an existing deployment, not a fresh one.
			insertTenants(recording.database, [{ id: 'alpha', localStep: 5 }]);
			const splitApi: CloudflareApi = {
				...recording.api,
				listDeployedVersions: () => Promise.resolve(versions)
			};

			let failure: unknown;

			try {
				await runDeploy({
					artifact,
					api: splitApi,
					now: fixedNow,
					reporter: silentReporter,
					options: {
						domain: undefined,
						secrets: { control: [], tenant: [] },
						githubWebhookKey: { during: 'A', after: 'A' }
					}
				});
			} catch (error) {
				failure = error;
			}

			// The expand migrations ran before the upload; the contract migrations
			// run only once both Workers serve the build.
			expect({
				failure,
				applied: appliedMigrations(recording.database),
				transitions: recordedTransitions(recording.database),
				phase: recordedPhase(recording.database)
			}).toStrictEqual({
				failure: new WorkersNotServingBuildError(
					scripts,
					artifact.buildVersion
				),
				applied: ['0000_a.sql', '0002_independent.sql'],
				transitions: {
					'cache-identity': 'expanded@2026-01-01T00:00:00.000Z',
					'deployment-transitions': 'complete@2026-01-01T00:00:00.000Z'
				},
				phase: undefined
			});
		}
	);

	it("does not contract a transition while a tenant is below the transition's contract step", async () => {
		const recording = recordingApi();
		await seedApplied(recording, [expandMigration]);
		insertTenants(recording.database, [
			{ id: 'alpha', localStep: undefined },
			{ id: 'beta', localStep: 1 },
			{ id: 'gamma', localStep: expansionLocalStep }
		]);

		let failure: unknown;

		try {
			await runDeploy({
				artifact,
				api: recording.api,
				now: fixedNow,
				reporter: silentReporter,
				options: {
					domain: undefined,
					secrets: { control: [], tenant: [] },
					githubWebhookKey: { during: 'A', after: 'A' }
				}
			});
		} catch (error) {
			failure = error;
		}

		expect({
			failure,
			applied: appliedMigrations(recording.database),
			transitions: recordedTransitions(recording.database),
			phase: recordedPhase(recording.database)
		}).toStrictEqual({
			failure: new LocalStepUnreachedError({
				kind: 'below-step',
				pending: 2,
				requiredStep: expansionLocalStep,
				stragglers: ['alpha', 'beta']
			}),
			applied: ['0000_a.sql', '0002_independent.sql'],
			transitions: {
				'cache-identity': 'expanded@2026-01-01T00:00:00.000Z',
				'deployment-transitions': 'complete@2026-01-01T00:00:00.000Z'
			},
			phase: undefined
		});
	});

	it('stops before a migration or an upload when D1 records a transition state that this build does not define', async () => {
		const recording = recordingApi();
		recording.database.exec(
			"CREATE TABLE deployment_transition (id TEXT PRIMARY KEY NOT NULL, state TEXT NOT NULL, updated_at TEXT NOT NULL, contracted_at TEXT); INSERT INTO deployment_transition (id, state, updated_at) VALUES ('cache-identity', 'later-state', '2026-01-01T00:00:00.000Z');"
		);

		let failure: unknown;

		try {
			await runDeploy({
				artifact,
				api: recording.api,
				now: fixedNow,
				reporter: silentReporter,
				options: {
					domain: undefined,
					secrets: { control: [], tenant: [] },
					githubWebhookKey: { during: 'A', after: 'A' }
				}
			});
		} catch (error) {
			failure = error;
		}

		expect({ failure, calls: recording.calls }).toStrictEqual({
			failure: new UnknownDeploymentTransitionError(
				'cache-identity',
				'later-state',
				'unknown-state'
			),
			calls: [
				'r2:cupboard-blobs',
				'lifecycle:cupboard-blobs',
				'queue:cupboard-maintenance',
				'queue:cupboard-maintenance-dlq',
				'd1:cupboard',
				'kv:cupboard-tenant-cache',
				'd1qr:SELECT name ',
				'd1qr:SELECT tbl_n',
				'd1qr:SELECT tbl_n',
				'd1qr:SELECT COALE'
			]
		});
	});

	it('reconciles the phase that the preceding release recorded and applies only the new transition', async () => {
		const recording = recordingApi();
		await seedApplied(recording, [expandMigration, contractMigration]);
		recording.database.exec(
			"INSERT INTO deployment_phase VALUES ('current', 'contracted', 5, '2025-12-01T00:00:00.000Z')"
		);
		const facts: [string, unknown][] = [];

		await runDeploy({
			artifact,
			api: recording.api,
			now: fixedNow,
			reporter: factReporter(facts),
			options: {
				domain: undefined,
				secrets: { control: [], tenant: [] },
				githubWebhookKey: { during: 'A', after: 'A' }
			}
		});

		expect({
			facts,
			serving: recording.calls.filter((call) => call.startsWith('versions:')),
			applied: appliedMigrations(recording.database),
			transitions: recordedTransitions(recording.database),
			phase: recordedPhase(recording.database)
		}).toStrictEqual({
			facts: [
				['resources', 5],
				['cache-identity', 'complete (from the recorded phase)'],
				['deployment-transitions', 'expanded · applied 1'],
				['deployment-transitions', 'complete · applied 0'],
				['build', 'abc123def456']
			],
			serving: ['versions:cupboard', 'versions:cupboard-tenant'],
			applied: ['0000_a.sql', '0001_contract.sql', '0002_independent.sql'],
			transitions: {
				'cache-identity': 'complete@2025-12-01T00:00:00.000Z',
				'deployment-transitions': 'complete@2026-01-01T00:00:00.000Z'
			},
			phase: 'contracted'
		});
	});

	// A run that created the database and stopped before its first migration
	// leaves an existing database without a tenant table.
	it('treats an existing database without a tenant table as fresh in the plan and the run', async () => {
		const recording = recordingApi({ alreadyDeployed: {}, existing: true });
		const order: string[] = [];
		const observed: CloudflareApi = {
			...recording.api,
			uploadScript(name, metadata, bundle) {
				order.push(`upload:${name}`);
				return recording.api.uploadScript(name, metadata, bundle);
			},
			d1QueryBatch(database, statements) {
				for (const statement of statements) {
					const sql = typeof statement === 'string' ? statement : statement.sql;
					const [, migration] =
						/^INSERT INTO d1_migrations \(name, sha256, verification_state\) VALUES \('([^']+)'/.exec(
							sql
						) ?? [];

					if (migration !== undefined) {
						order.push(`migration:${migration}`);
					}
				}
				return recording.api.d1QueryBatch(database, statements);
			}
		};
		const observation = await observeDeployment(
			observed,
			artifact,
			testTransitions
		);
		const plan = transitionPlanRows(
			planDeployment(
				artifact,
				observation,
				{ kind: 'offline' },
				testTransitions
			)
		);

		await runDeploy({
			artifact,
			api: observed,
			now: fixedNow,
			reporter: silentReporter,
			options: {
				domain: undefined,
				secrets: { control: [], tenant: [] },
				githubWebhookKey: { during: 'A', after: 'A' }
			}
		});

		expect({
			observation,
			plan: plan.filter((row) => row.label.startsWith('Transition ')),
			order
		}).toStrictEqual({
			observation: { kind: 'new' },
			plan: [
				{
					label: 'Transition cache-identity',
					value: 'new deployment; expand and contract before upload'
				},
				{
					label: 'Transition deployment-transitions',
					value: 'new deployment; expand and contract before upload'
				}
			],
			order: [
				'migration:0000_a.sql',
				'migration:0001_contract.sql',
				'migration:0002_independent.sql',
				'upload:cupboard-tenant',
				'upload:cupboard'
			]
		});
	});

	it('leaves a completed deployment as it is when the deploy is run again', async () => {
		const recording = recordingApi();
		await seedApplied(recording, [expandMigration]);
		// A tenant makes this an existing deployment, not a fresh one.
		insertTenants(recording.database, [{ id: 'alpha', localStep: 5 }]);
		const first: [string, unknown][] = [];
		const second: [string, unknown][] = [];

		await runDeploy({
			artifact,
			api: recording.api,
			now: fixedNow,
			reporter: factReporter(first),
			options: {
				domain: undefined,
				secrets: { control: [], tenant: [] },
				githubWebhookKey: { during: 'A', after: 'A' }
			}
		});
		const afterFirst = recordedTransitions(recording.database);
		recording.calls.length = 0;

		await runDeploy({
			artifact,
			api: recording.api,
			reporter: factReporter(second),
			now: () => new Date('2026-02-01T00:00:00.000Z'),
			options: {
				domain: undefined,
				secrets: { control: [], tenant: [] },
				githubWebhookKey: { during: 'A', after: 'A' }
			}
		});

		expect({
			first,
			second,
			afterFirst,
			afterSecond: recordedTransitions(recording.database),
			rerun: recording.calls.filter(
				(call) =>
					call.startsWith('upload:') ||
					call.startsWith('versions:') ||
					call === 'd1q:ALTER TABLE '
			)
		}).toStrictEqual({
			first: [
				['resources', 5],
				['cache-identity', 'expanded · applied 0'],
				['deployment-transitions', 'expanded · applied 1'],
				['deployment-transitions', 'complete · applied 0'],
				['build', 'abc123def456'],
				[
					'cache-identity',
					`tenants at local step ${String(expansionLocalStep)}`
				],
				['cache-identity', 'complete · applied 1']
			],
			second: [
				['resources', 5],
				['build', 'abc123def456']
			],
			afterFirst: {
				'cache-identity': 'complete@2026-01-01T00:00:00.000Z',
				'deployment-transitions': 'complete@2026-01-01T00:00:00.000Z'
			},
			afterSecond: {
				'cache-identity': 'complete@2026-01-01T00:00:00.000Z',
				'deployment-transitions': 'complete@2026-01-01T00:00:00.000Z'
			},
			rerun: ['versions:cupboard', 'versions:cupboard-tenant']
		});
	});
});

describe('contract migrations within a deploy', () => {
	it.each(['control-upload', 'serving-check', 'contract'] as const)(
		'keeps path deletion inactive after interruption at %s and completes on retry',
		async (stage) => {
			const authority = schemaTransitions.find(
				(transition) => transition.id === 'blob-reference-read-authority'
			);
			if (authority === undefined) {
				throw new Error('The path read authority transition is missing.');
			}
			const migrations = [...authority.expand, ...authority.contract].map(
				(name) => ({
					name,
					sha256: 'c'.repeat(64),
					statements: [
						authority.contract.includes(name) ? 'SELECT 123;' : 'SELECT 124;'
					]
				})
			);
			const guard = {
				PathReadAuthorityRollbackGuard: {
					type: 'durable-object' as const,
					storage: 'sqlite' as const
				}
			};
			const source: DeploymentArtifact = {
				...artifact,
				buildVersion: 'authority-build',
				config: {
					control: { ...artifact.config.control, exports: guard },
					tenant: {
						...artifact.config.tenant,
						exports: { ...artifact.config.tenant.exports, ...guard }
					}
				},
				d1Migrations: [...artifact.d1Migrations, ...migrations]
			};
			const recording = recordingApi();
			await seedApplied(recording, [expandMigration]);
			insertTenants(recording.database, [
				{ id: 'alpha', localStep: currentLocalStep }
			]);
			await runDeploy({
				artifact,
				api: recording.api,
				now: fixedNow,
				reporter: silentReporter,
				options: {
					domain: undefined,
					secrets: { control: [], tenant: [] },
					githubWebhookKey: { during: 'A', after: 'A' }
				}
			});
			const interruption = new Error(`Interrupted ${stage}`);
			let shouldInterrupt = true;
			const uploaded: string[] = [];
			const api: CloudflareApi = {
				...recording.api,
				async uploadScript(name, metadata, bundle) {
					if (
						shouldInterrupt &&
						stage === 'control-upload' &&
						name === source.config.control.name
					) {
						throw interruption;
					}
					expect(
						metadata.exports?.PathReadAuthorityRollbackGuard
					).toStrictEqual(guard.PathReadAuthorityRollbackGuard);
					uploaded.push(name);
					await recording.api.uploadScript(name, metadata, bundle);
				},
				listDeployedVersions(name) {
					if (
						shouldInterrupt &&
						stage === 'serving-check' &&
						uploaded.length === 2
					) {
						throw interruption;
					}
					return recording.api.listDeployedVersions(name);
				},
				d1QueryBatch(id, statements) {
					if (
						shouldInterrupt &&
						stage === 'contract' &&
						statements.includes('SELECT 123;')
					) {
						throw interruption;
					}
					return recording.api.d1QueryBatch(id, statements);
				}
			};
			const deploy = () =>
				runPlannedDeploy({
					plan: {
						artifact: source,
						allowanceSource: { kind: 'offline' },
						observation: { kind: 'offline' },
						transitions: planTransitions(source.d1Migrations, [
							...testTransitions,
							authority
						])
					},
					api,
					now: fixedNow,
					reporter: silentReporter,
					options: {
						domain: undefined,
						secrets: { control: [], tenant: [] },
						githubWebhookKey: { during: 'A', after: 'A' }
					}
				});
			const readAuthority = () => {
				const row = recording.database
					.prepare(
						'SELECT state, contracted_at FROM deployment_transition WHERE id = ?'
					)
					.get(authority.id);
				return {
					state: row?.state,
					contracted_at: row?.contracted_at ?? undefined
				};
			};
			await expect(deploy()).rejects.toBe(interruption);
			expect({
				uploaded,
				authority: readAuthority(),
				contractApplied: appliedMigrations(recording.database).includes(
					authority.contract[0] ?? ''
				)
			}).toStrictEqual({
				uploaded:
					stage === 'control-upload'
						? ['cupboard-tenant']
						: ['cupboard-tenant', 'cupboard'],
				authority: {
					state: 'expanded',
					contracted_at:
						stage === 'contract' ? fixedNow().toISOString() : undefined
				},
				contractApplied: false
			});
			shouldInterrupt = false;
			await deploy();
			expect({
				authority: readAuthority(),
				contractApplied: appliedMigrations(recording.database).includes(
					authority.contract[0] ?? ''
				)
			}).toStrictEqual({
				authority: {
					state: 'complete',
					contracted_at: fixedNow().toISOString()
				},
				contractApplied: true
			});
		}
	);

	it('contracts once both Workers serve the build and records the transition complete afterwards', async () => {
		const recording = recordingApi();
		await seedApplied(recording, [expandMigration]);
		// A tenant makes this an existing deployment, not a fresh one.
		insertTenants(recording.database, [{ id: 'alpha', localStep: 5 }]);
		const events: string[] = [];
		const observed: CloudflareApi = {
			...recording.api,
			async uploadScript(name, metadata, bundle) {
				events.push(`upload:${name}`);
				return recording.api.uploadScript(name, metadata, bundle);
			},
			async listDeployedVersions(name) {
				events.push(`serving:${name}`);
				return recording.api.listDeployedVersions(name);
			},
			async d1QueryBatch(database, statements) {
				for (const statement of statements) {
					const sql = typeof statement === 'string' ? statement : statement.sql;
					if (sql === contractMigration.statements[0]) {
						events.push('contract');
					}
					if (sql.startsWith('INSERT INTO deployment_phase')) {
						events.push(
							sql.includes("VALUES ('current', 'native-reads'")
								? 'phase:native-reads'
								: 'phase:contracted'
						);
					}
					if (
						sql.startsWith('INSERT INTO deployment_transition') &&
						sql.includes("'cache-identity'")
					) {
						events.push(
							sql.includes("VALUES ('cache-identity', 'complete'")
								? 'cache-identity:complete'
								: sql.includes(', NULL)')
									? 'cache-identity:expanded'
									: 'cache-identity:contract-started'
						);
					}
				}
				return recording.api.d1QueryBatch(database, statements);
			}
		};
		await runDeploy({
			artifact,
			api: observed,
			now: fixedNow,
			reporter: silentReporter,
			options: {
				domain: undefined,
				secrets: { control: [], tenant: [] },
				githubWebhookKey: { during: 'A', after: 'A' }
			}
		});
		expect(events).toStrictEqual([
			'cache-identity:expanded',
			'upload:cupboard-tenant',
			'upload:cupboard',
			'serving:cupboard',
			'serving:cupboard-tenant',
			'phase:native-reads',
			'cache-identity:contract-started',
			'contract',
			'cache-identity:complete',
			'phase:contracted'
		]);
	});
});

describe('automatic tenant wakes', () => {
	it('checks tenant schema readiness even when every tenant recorded the final data step', async () => {
		const recording = recordingApi();
		await seedApplied(recording, [
			expandMigration,
			contractMigration,
			independentMigration
		]);
		recording.database.exec(
			"INSERT INTO deployment_phase VALUES ('current', 'contracted', 5, '2026-01-01T00:00:00.000Z')"
		);
		insertTenants(recording.database, [
			{ id: 'alpha', localStep: currentLocalStep }
		]);
		const steps: number[] = [];
		await runDeploy({
			artifact,
			api: recording.api,
			settleTenants: (requiredStep) => {
				steps.push(requiredStep);
				return Promise.resolve();
			},
			now: fixedNow,
			reporter: silentReporter,
			options: {
				domain: undefined,
				secrets: { control: [], tenant: [] },
				githubWebhookKey: { during: 'A', after: 'A' }
			}
		});
		expect(steps).toStrictEqual([currentLocalStep]);
	});

	it('wakes tenants to the required local step before the contract and to the current step afterwards', async () => {
		const recording = recordingApi();
		await seedApplied(recording, [expandMigration]);
		insertTenants(recording.database, [{ id: 'alpha', localStep: undefined }]);
		const steps: number[] = [];
		await runDeploy({
			artifact,
			api: recording.api,
			settleTenants: (requiredStep) => {
				steps.push(requiredStep);
				recording.database
					.prepare('UPDATE tenant SET local_step = ?')
					.run(requiredStep);
				return Promise.resolve();
			},
			now: fixedNow,
			reporter: silentReporter,
			options: {
				domain: undefined,
				secrets: { control: [], tenant: [] },
				githubWebhookKey: { during: 'A', after: 'A' }
			}
		});
		expect({
			steps,
			transitions: recordedTransitions(recording.database)
		}).toStrictEqual({
			steps: [expansionLocalStep, currentLocalStep],
			transitions: {
				'cache-identity': 'complete@2026-01-01T00:00:00.000Z',
				'deployment-transitions': 'complete@2026-01-01T00:00:00.000Z'
			}
		});
	});
});

describe('deployments that stop before any change', () => {
	it('rejects a migration outside the transitions before changing D1 or uploading a Worker', async () => {
		const { api, calls } = recordingApi();
		const migration = {
			name: '9999_unclassified.sql',
			sha256: 'a'.repeat(64),
			statements: ['SELECT 1;']
		};
		await expect(
			runDeploy({
				artifact: {
					...artifact,
					d1Migrations: [...artifact.d1Migrations, migration]
				},
				api,
				now: fixedNow,
				reporter: silentReporter,
				options: {
					domain: undefined,
					secrets: { control: [], tenant: [] },
					githubWebhookKey: { during: 'A', after: 'A' }
				}
			})
		).rejects.toBeInstanceOf(MisclassifiedD1MigrationsError);
		expect(
			calls.filter(
				(call) => call.startsWith('d1q:') || call.startsWith('upload:')
			)
		).toStrictEqual([]);
	});
});

describe('reviewed deployment plan', () => {
	const sharedTransitions = schemaTransitions.filter(
		(transition) => transition.database === undefined
	);
	const releaseMigrations = sharedTransitions
		.flatMap((transition) => [...transition.expand, ...transition.contract])
		.map((name) => ({ name, sha256: 'digest', statements: ['SELECT 1;'] }));

	it.each([
		{ override: 'paid' as const, allowance: '10000' },
		{ override: 'free' as const, allowance: '1000' }
	])(
		'applies the explicit $override allowance in an offline plan',
		({ override, allowance }) => {
			const plan = planOfflineDeployment(
				{ ...artifact, d1Migrations: releaseMigrations },
				override
			);
			expect({
				control:
					plan.artifact.config.control.vars.CUPBOARD_SUBREQUESTS_PER_INVOCATION,
				tenant:
					plan.artifact.config.tenant.vars.CUPBOARD_SUBREQUESTS_PER_INVOCATION,
				observation: plan.observation
			}).toStrictEqual({
				control: allowance,
				tenant: allowance,
				observation: { kind: 'offline' }
			});
		}
	);

	it("keeps every transition's migrations in the reviewed execution plan", () => {
		const source = { ...artifact, d1Migrations: releaseMigrations };
		const plan = planDeployment(source, { kind: 'new' });
		expect({
			transitions: plan.transitions.map((planned) => ({
				id: planned.transition.id,
				expand: planned.expand.map((migration) => migration.name),
				contract: planned.contract.map((migration) => migration.name)
			})),
			artifact: plan.artifact
		}).toStrictEqual({
			transitions: sharedTransitions.map((transition) => ({
				id: transition.id,
				expand: transition.expand,
				contract: transition.contract
			})),
			artifact: source
		});
		expect(
			transitionPlanRows(plan).filter(
				(row) => row.label === 'Rollback boundary'
			)
		).toStrictEqual([
			{
				label: 'Rollback boundary',
				value:
					'Uploading the tenant Worker allows each object to contract its local SQLite schema. After that point, recover by completing this deployment; redeploying an older Worker cannot restore removed tables.'
			}
		]);
	});

	it.each([
		{
			name: 'an offline plan',
			observation: { kind: 'offline' as const },
			stage:
				'unknown (offline); expand before upload: 0000_a.sql; contract after upload once every active or suspended tenant has recorded local step 4: 0001_contract.sql',
			readiness: 'unknown (offline)'
		},
		{
			name: 'a new deployment',
			observation: { kind: 'new' as const },
			stage: 'new deployment; expand and contract before upload',
			readiness: 'no existing tenants'
		},
		{
			name: 'a deployment that recorded nothing',
			observation: {
				kind: 'existing' as const,
				blocked: undefined,
				unrecognised: [],
				transitions: new Map(),
				readiness: { pending: 2, stragglers: ['alpha', 'beta'] }
			},
			stage:
				'pending; expand before upload: 0000_a.sql; contract after upload once every active or suspended tenant has recorded local step 4: 0001_contract.sql',
			readiness: '2 pending at local step 4'
		},
		{
			name: 'an expanded deployment',
			observation: {
				kind: 'existing' as const,
				blocked: undefined,
				unrecognised: [],
				transitions: new Map([
					['cache-identity' as const, 'expanded' as const]
				]),
				readiness: { pending: 0, stragglers: [] }
			},
			stage:
				'expanded; contract after upload once every active or suspended tenant has recorded local step 4: 0001_contract.sql',
			readiness: '0 pending at local step 4'
		},
		{
			name: 'a complete deployment',
			observation: {
				kind: 'existing' as const,
				blocked: undefined,
				unrecognised: [],
				transitions: new Map([
					['cache-identity' as const, 'complete' as const]
				]),
				readiness: { pending: 0, stragglers: [] }
			},
			stage: 'complete',
			readiness: '0 pending at local step 5'
		}
	])(
		'describes the cache-identity transition for $name',
		({ observation, stage, readiness }) => {
			const rows = transitionPlanRows({
				artifact,
				allowanceSource: { kind: 'offline' },
				observation,
				transitions: planTransitions(artifact.d1Migrations, testTransitions)
			});

			expect(
				rows.filter(
					(row) =>
						row.label === 'Transition cache-identity' ||
						row.label === 'Tenant readiness'
				)
			).toStrictEqual([
				{ label: 'Transition cache-identity', value: stage },
				{ label: 'Tenant readiness', value: readiness }
			]);
		}
	);

	it.each(['expanded', 'complete'])(
		'lists a %s transition that this build does not define and whose contract migrations have not started',
		(state) => {
			const rows = transitionPlanRows({
				artifact,
				allowanceSource: { kind: 'offline' },
				observation: {
					kind: 'existing',
					blocked: undefined,
					unrecognised: [
						{
							id: 'later-transition',
							state,
							updatedAt: '2026-01-02T00:00:00.000Z'
						}
					],
					transitions: new Map([
						['cache-identity', 'complete'],
						['deployment-transitions', 'complete']
					]),
					readiness: { pending: 0, stragglers: [] }
				},
				transitions: planTransitions(artifact.d1Migrations, testTransitions)
			});

			expect(
				rows.filter((row) => row.label.startsWith('Transition '))
			).toStrictEqual([
				{ label: 'Transition cache-identity', value: 'complete' },
				{ label: 'Transition deployment-transitions', value: 'complete' },
				{
					label: 'Transition later-transition',
					value: `${state}; this build does not define this transition, and no contract migration of it has started, so the deploy leaves it unchanged`
				}
			]);
		}
	);

	// A database with an empty tenant table and no Worker scripts looks fresh,
	// but a row that this build refuses must still stop the plan.
	it('refuses a row before it reports a new deployment', async () => {
		const recording = recordingApi({ alreadyDeployed: {}, existing: true });
		recording.database.exec(
			"CREATE TABLE tenant (id TEXT PRIMARY KEY, status TEXT NOT NULL, local_step INTEGER); CREATE TABLE deployment_transition (id TEXT PRIMARY KEY NOT NULL, state TEXT NOT NULL, updated_at TEXT NOT NULL, contracted_at TEXT); INSERT INTO deployment_transition VALUES ('later-transition', 'complete', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')"
		);

		await expect(
			observeDeployment(recording.api, artifact, testTransitions)
		).rejects.toStrictEqual(
			new UnrecognisedTransitionContractedError('later-transition', 'cupboard')
		);
	});

	it('shows and returns the blocking error when a transition that is not independent follows an incomplete one', async () => {
		const recording = recordingApi({ alreadyDeployed: {}, existing: true });
		await seedApplied(recording, [expandMigration]);
		// A tenant makes this an existing deployment, not a fresh one.
		insertTenants(recording.database, [{ id: 'alpha', localStep: 5 }]);
		const [cacheIdentity] = testTransitions;
		const dependent: SchemaTransition = {
			id: 'deployment-transitions',
			expand: ['0002_independent.sql'],
			contract: []
		};
		const transitions =
			cacheIdentity === undefined ? [] : [cacheIdentity, dependent];

		const observation = await observeDeployment(
			recording.api,
			artifact,
			transitions
		);
		const rows = transitionPlanRows(
			planDeployment(artifact, observation, { kind: 'offline' }, transitions)
		);

		expect({
			blocked: observation.kind === 'existing' && observation.blocked,
			thrown: planBlockedError(observation),
			rows: rows.filter((row) => row.label.startsWith('Transition '))
		}).toStrictEqual({
			blocked: { transition: dependent, waitsFor: cacheIdentity },
			thrown: new TransitionIncompleteError(
				'cache-identity',
				'deployment-transitions',
				'v0.0.34'
			),
			rows: [
				{
					label: 'Transition cache-identity',
					value:
						'pending; expand before upload: 0000_a.sql; contract after upload once every active or suspended tenant has recorded local step 4: 0001_contract.sql'
				},
				{
					label: 'Transition deployment-transitions',
					value:
						"blocked: 'cache-identity' must be complete before this transition can expand; first run cupboard deploy with a release of v0.0.34 or later that is not older than the deployed release and does not include 'deployment-transitions'; if the deployed release is one of these, rerun its cupboard deploy"
				}
			]
		});
	});
});

describe('deployment review for operators', () => {
	it('marks an offline preview as unchecked and excludes implementation facts', () => {
		const rows = deploymentReviewRows(
			planDeployment(artifact, { kind: 'offline' }, undefined, testTransitions),
			{ control: [], tenant: [] },
			undefined
		);
		expect(rows).toContainEqual({
			label: 'Checks',
			value:
				'Account, existing resources, credentials and tenant readiness have not been checked.'
		});
		expect(rows.map((row) => row.label)).not.toContain('D1 migrations');
		expect(rows.some((row) => row.label.startsWith('Transition '))).toBe(false);
	});
	it('does not mistake the data-step preflight for complete tenant readiness', () => {
		const plan = planDeployment(
			artifact,
			{
				kind: 'existing',
				transitions: new Map(),
				readiness: { pending: 0, stragglers: [] },
				blocked: undefined,
				unrecognised: []
			},
			undefined,
			testTransitions
		);
		const rows = deploymentReviewRows(
			plan,
			{ control: [], tenant: [] },
			undefined
		);
		expect(rows).toContainEqual({
			label: 'Tenant readiness',
			value:
				'No pending data updates in the preflight check. Full readiness will be checked during deployment.'
		});
		expect(rows).toContainEqual({
			label: 'Recovery',
			value:
				'Deploying an older release will not undo this upgrade. If deployment stops partway through, fix the reported problem and rerun it with the same release and source.'
		});
	});
	it.each<
		[string, DeploymentTarget | undefined, string | undefined, ResultRow[]]
	>([
		[
			'names the deployment without checking it',
			undefined,
			undefined,
			[
				{
					label: 'Deployment',
					value: 'cupboard (the account has not been checked)'
				},
				{ label: 'Deployment URL', value: 'Assigned during deployment' }
			]
		],
		[
			'says that it creates a deployment',
			{ isExisting: false, domainChange: undefined },
			'cache.example.com',
			[
				{ label: 'Deployment', value: 'Create the deployment cupboard' },
				{ label: 'Deployment URL', value: 'https://cache.example.com' }
			]
		],
		[
			'says that it updates an existing deployment',
			{ isExisting: true, domainChange: undefined },
			'cache.example.com',
			[
				{
					label: 'Deployment',
					value: 'Update the existing deployment cupboard'
				},
				{ label: 'Deployment URL', value: 'https://cache.example.com' }
			]
		],
		[
			'reports moving an existing deployment to another domain',
			{
				isExisting: true,
				domainChange: {
					kind: 'move',
					from: ['cache.example.com'],
					to: 'scratch.example.com'
				}
			},
			'scratch.example.com',
			[
				{
					label: 'Deployment',
					value: 'Update the existing deployment cupboard'
				},
				{ label: 'Deployment URL', value: 'https://scratch.example.com' },
				{
					label: 'Domain change',
					value:
						'Changes the custom domains of the existing deployment from https://cache.example.com to https://scratch.example.com. Tenants created at a removed domain lose that address.'
				}
			]
		],
		[
			'reports removing the other custom domains of an existing deployment',
			{
				isExisting: true,
				domainChange: {
					kind: 'removal',
					from: ['cache.example.com', 'old.example.com'],
					to: 'cache.example.com'
				}
			},
			'cache.example.com',
			[
				{
					label: 'Deployment',
					value: 'Update the existing deployment cupboard'
				},
				{ label: 'Deployment URL', value: 'https://cache.example.com' },
				{
					label: 'Domain change',
					value:
						'Removes the custom domain https://old.example.com from the existing deployment, which keeps https://cache.example.com. Tenants created at a removed domain lose that address.'
				}
			]
		],
		[
			'reports moving an existing deployment off its workers.dev address',
			{
				isExisting: true,
				domainChange: {
					kind: 'first-domain',
					from: [],
					to: 'scratch.example.com'
				}
			},
			'scratch.example.com',
			[
				{
					label: 'Deployment',
					value: 'Update the existing deployment cupboard'
				},
				{ label: 'Deployment URL', value: 'https://scratch.example.com' },
				{
					label: 'Domain change',
					value:
						'Adds the custom domain https://scratch.example.com to the existing deployment, which keeps its workers.dev address. Tenants keep the URL that they were created at.'
				}
			]
		]
	])('%s', (_name, target, domain, expected) => {
		const rows = deploymentReviewRows(
			planDeployment(artifact, { kind: 'offline' }, undefined, testTransitions),
			{ control: [], tenant: [] },
			domain,
			{ annotatedSecrets: [], presentation: 'summary', target }
		);

		expect(
			rows.filter((row) =>
				['Deployment', 'Deployment URL', 'Domain change'].includes(row.label)
			)
		).toStrictEqual(expected);
	});
	it('says that it recreates the control Worker of a deployment whose database is in use', () => {
		const rows = deploymentReviewRows(
			planDeployment(
				artifact,
				{
					kind: 'existing',
					transitions: new Map(),
					readiness: { pending: 0, stragglers: [] },
					blocked: undefined,
					unrecognised: []
				},
				undefined,
				testTransitions
			),
			{ control: [], tenant: [] },
			undefined,
			{
				annotatedSecrets: [],
				presentation: 'summary',
				target: { isExisting: false, domainChange: undefined }
			}
		);

		expect(rows.filter((row) => row.label === 'Deployment')).toStrictEqual([
			{
				label: 'Deployment',
				value:
					'Recreate the control Worker of the existing deployment cupboard, whose database is already in use'
			}
		]);
	});
	it.each<[string, GithubWebhookKeyPlan, string]>([
		['an unchanged key', { during: 'A', after: 'A' }, 'Keep slot A'],
		[
			'a generated key',
			{ during: 'A', after: 'A', generate: 'A' },
			'Slot A: generate GITHUB_WEBHOOK_KEY_A'
		],
		[
			'a restored key',
			{ during: 'A', after: 'A', restore: ['A'] },
			'Slot A: restore GITHUB_WEBHOOK_KEY_A on both Workers from the environment'
		],
		[
			'a rotation',
			{ during: 'A', after: 'B', generate: 'B' },
			'Slot B: generate GITHUB_WEBHOOK_KEY_B; switch the current slot from A to B; hooks keep working until slot A is retired'
		],
		[
			'a retirement',
			{ during: 'B', after: 'B', retire: 'A' },
			'Slot B: delete GITHUB_WEBHOOK_KEY_A from both Workers; hooks that still use slot A stop working'
		]
	])('shows %s of the GitHub webhook key', (_name, githubWebhookKey, value) => {
		const rows = deploymentReviewRows(
			planDeployment(artifact, { kind: 'offline' }, undefined, testTransitions),
			{ control: [], tenant: [] },
			undefined,
			{ githubWebhookKey }
		);

		expect(
			rows.filter((row) => row.label === 'GitHub webhook key')
		).toStrictEqual([{ label: 'GitHub webhook key', value }]);
	});
	it('disambiguates maintenance and failed-message queues in details', () => {
		const planned = {
			...artifact,
			config: {
				...artifact.config,
				control: {
					...artifact.config.control,
					queueProducers: [],
					queueConsumers: [
						{
							queue: 'maintenance',
							deadLetterQueue: 'failed',
							maxBatchSize: 1,
							maxBatchTimeout: 1,
							maxRetries: 1,
							maxConcurrency: 1
						}
					]
				}
			}
		};
		const rows = deploymentReviewRows(
			planDeployment(planned, { kind: 'offline' }, undefined, testTransitions),
			{ control: [], tenant: [] },
			undefined,
			{ annotatedSecrets: [], presentation: 'details' }
		);
		expect(rows.filter((row) => row.label.includes('queue'))).toStrictEqual([
			{ label: 'Dead-letter queue', value: 'failed' },
			{ label: 'Maintenance queue', value: 'maintenance' }
		]);
	});
});

function databases() {
	const recording = recordingApi();
	const control = new DatabaseSync(':memory:');
	const writes: string[] = [];
	const api: CloudflareApi = {
		...recording.api,
		ensureD1Database: (name) =>
			Promise.resolve(
				databaseId(name === 'cupboard-control' ? 'control-id' : 'db-id')
			),
		findD1Database: (name) =>
			Promise.resolve(
				databaseId(name === 'cupboard-control' ? 'control-id' : 'db-id')
			),
		d1QueryRows: (id, sql) => {
			if (id !== 'control-id') {
				return recording.api.d1QueryRows(id, sql);
			}
			return Promise.resolve(
				control
					.prepare(sql)
					.all()
					.flatMap((row) =>
						Object.values(row).filter(
							(value): value is string => typeof value === 'string'
						)
					)
			);
		},
		d1QueryBatch: (id, statements) => {
			writes.push(id);
			if (id !== 'control-id') {
				return recording.api.d1QueryBatch(id, statements);
			}
			for (const statement of statements) {
				if (typeof statement === 'string') {
					control.exec(statement);
					continue;
				}
				control.prepare(statement.sql).run(...statement.params);
			}
			return Promise.resolve();
		}
	};
	return { ...recording, control, api, writes };
}

describe('database-specific transitions', () => {
	const controlMigration: D1Migration = {
		name: '0000_control.sql',
		sha256: 'a'.repeat(64),
		statements: ['CREATE TABLE control_only (id TEXT PRIMARY KEY);']
	};
	const controlTransition: SchemaTransition = {
		id: 'control-database-initial',
		database: 'CONTROL_DB',
		expand: [controlMigration.name],
		contract: [],
		independent: true
	};
	const source: DeploymentArtifact = {
		...artifact,
		config: {
			...artifact.config,
			control: {
				...artifact.config.control,
				d1Databases: [
					{ binding: 'CONTROL_DB', databaseName: 'cupboard-control' },
					...artifact.config.control.d1Databases
				]
			}
		},
		d1MigrationSets: { CONTROL_DB: [controlMigration] }
	};
	const transitions = [...testTransitions, controlTransition];

	it('counts the shared fallback alongside additional migration sets', () => {
		expect(
			derivedPlanRows(source, { control: [], tenant: [] }).filter(
				(row) => row.label === 'D1 migrations'
			)
		).toStrictEqual([{ label: 'D1 migrations', value: '4' }]);
	});

	it('prepares the control database first and applies each migration to its own ID', async () => {
		const world = databases();
		try {
			await runPlannedDeploy({
				plan: planDeployment(source, { kind: 'new' }, undefined, transitions),
				api: world.api,
				reporter: silentReporter,
				options: {
					domain: undefined,
					secrets: { control: [], tenant: [] },
					githubWebhookKey: { during: 'A', after: 'A' }
				},
				now: fixedNow
			});
			expect({
				firstWrite: world.writes[0],
				sharedTables: world.database
					.prepare(
						"SELECT name FROM sqlite_master WHERE type='table' AND name IN ('tenant', 'control_only') ORDER BY name"
					)
					.all()
					.map((row) => ({ ...row })),
				controlTables: world.control
					.prepare(
						"SELECT name FROM sqlite_master WHERE type='table' AND name IN ('tenant', 'control_only') ORDER BY name"
					)
					.all()
					.map((row) => ({ ...row })),
				controlStates: world.control
					.prepare('SELECT id, state FROM deployment_transition ORDER BY id')
					.all()
					.map((row) => ({ ...row }))
			}).toStrictEqual({
				firstWrite: 'control-id',
				sharedTables: [{ name: 'tenant' }],
				controlTables: [{ name: 'control_only' }],
				controlStates: [{ id: 'control-database-initial', state: 'complete' }]
			});
		} finally {
			world.database.close();
			world.control.close();
		}
	});

	it.each(['observe', 'deploy'])(
		'refuses an incompatible control row before %s changes either database',
		async (operation) => {
			const world = databases();
			try {
				world.control.exec(
					"CREATE TABLE deployment_transition (id TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at TEXT NOT NULL, contracted_at TEXT); INSERT INTO deployment_transition VALUES ('future', 'complete', '2026-01-01', '2026-01-01');"
				);
				const run =
					operation === 'observe'
						? observeDeployment(world.api, source, transitions)
						: runPlannedDeploy({
								plan: planDeployment(
									source,
									{ kind: 'new' },
									undefined,
									transitions
								),
								api: world.api,
								reporter: silentReporter,
								options: {
									domain: undefined,
									githubWebhookKey: { during: 'A', after: 'A' },
									secrets: { control: [], tenant: [] }
								}
							});
				await expect(run).rejects.toStrictEqual(
					new UnrecognisedTransitionContractedError(
						'future',
						'cupboard-control'
					)
				);
				expect({
					writes: world.writes,
					uploads: world.calls.filter((call) => call.startsWith('upload:'))
				}).toStrictEqual({ writes: [], uploads: [] });
			} finally {
				world.database.close();
				world.control.close();
			}
		}
	);
});

describe('GitHub webhook key slot', () => {
	const slotBindingSchema = z.looseObject({
		type: z.literal('plain_text'),
		name: z.literal('GITHUB_WEBHOOK_KEY_CURRENT'),
		text: z.string()
	});

	function slotOf(metadata: ScriptMetadata): string | undefined {
		return metadata.bindings
			?.map((binding) => slotBindingSchema.safeParse(binding).data?.text)
			.find((slot) => slot !== undefined);
	}

	function slotRecordingApi(): {
		readonly api: CloudflareApi;
		readonly events: string[];
	} {
		const { api } = recordingApi();
		const events: string[] = [];

		return {
			events,
			api: {
				...api,
				uploadScript(scriptName, metadata, bundle) {
					events.push(`upload:${scriptName}:${slotOf(metadata) ?? '(none)'}`);
					return api.uploadScript(scriptName, metadata, bundle);
				},
				putSecret(scriptName, secret) {
					events.push(`secret:${scriptName}:${secret.name}`);
					return api.putSecret(scriptName, secret);
				},
				deleteSecret(scriptName, name) {
					events.push(`delete-secret:${scriptName}:${name}`);
					return api.deleteSecret(scriptName, name);
				}
			}
		};
	}

	it('uploads the slot that a redeploy keeps', async () => {
		const { api, events } = slotRecordingApi();

		await runDeploy({
			artifact,
			api,
			reporter: silentReporter,
			options: {
				domain: undefined,
				secrets: { control: [], tenant: [] },
				githubWebhookKey: { during: 'B', after: 'B' }
			}
		});

		expect(events).toStrictEqual([
			'upload:cupboard-tenant:B',
			'upload:cupboard:B'
		]);
	});

	it('writes a rotated key to both Workers before either selects its slot', async () => {
		const { api, events } = slotRecordingApi();
		const key = { name: 'GITHUB_WEBHOOK_KEY_B', text: 'new-key' };

		await runDeploy({
			artifact,
			api,
			reporter: silentReporter,
			options: {
				domain: undefined,
				secrets: { control: [key], tenant: [key] },
				githubWebhookKey: { during: 'A', after: 'B', generate: 'B' }
			}
		});

		expect(events).toStrictEqual([
			'upload:cupboard-tenant:A',
			'upload:cupboard:A',
			'secret:cupboard:GITHUB_WEBHOOK_KEY_B',
			'secret:cupboard-tenant:GITHUB_WEBHOOK_KEY_B',
			'upload:cupboard-tenant:B',
			'upload:cupboard:B'
		]);
	});

	it('deletes a retired key from both Workers after the uploads', async () => {
		const { api, events } = slotRecordingApi();

		await runDeploy({
			artifact,
			api,
			reporter: silentReporter,
			options: {
				domain: undefined,
				secrets: { control: [], tenant: [] },
				githubWebhookKey: { during: 'B', after: 'B', retire: 'A' }
			}
		});

		expect(events).toStrictEqual([
			'upload:cupboard-tenant:B',
			'upload:cupboard:B',
			'delete-secret:cupboard:GITHUB_WEBHOOK_KEY_A',
			'delete-secret:cupboard-tenant:GITHUB_WEBHOOK_KEY_A'
		]);
	});
});
