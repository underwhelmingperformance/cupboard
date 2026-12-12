import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { bearerAccessKeyCreateResponseSchema } from '@cupboard/protocol/access-keys';
import type { CacheListResponse } from '@cupboard/protocol/caches';
import {
	currentLocalStep,
	type ParsedDeploymentTransitionsResponse,
	type ParsedLocalStepStatus,
	type ParsedLocalStepWakeResponse,
	type SchemaTransition,
	schemaTransitions
} from '@cupboard/protocol/deployment';
import {
	subjectTokenTypeIdToken,
	tokenExchangeGrantType,
	tokenResponseSchema
} from '@cupboard/protocol/oidc';
import { type TenantStatus } from '@cupboard/protocol/tenants';
import {
	Miniflare,
	type MiniflareOptions,
	type WorkerOptions
} from 'miniflare';
import { z } from 'zod';

import { controlRpc, tenantRpc } from '../../packages/cli/src/client/orpc.ts';
import type { DeploymentArtifact } from '../../packages/cli/src/deploy/artifact.ts';
import { buildArtifactFromTree } from '../../packages/cli/src/deploy/artifact.ts';
import { createEsbuildBundler } from '../../packages/cli/src/deploy/bundle.ts';
import type { CloudflareApi } from '../../packages/cli/src/deploy/cloudflare-api.ts';
import { transferControlDatabase } from '../../packages/cli/src/deploy/control-database-transfer.ts';
import {
	type DatabaseId,
	databaseIdSchema
} from '../../packages/cli/src/deploy/identifiers.ts';
import { applyD1Migrations } from '../../packages/cli/src/deploy/migrations.ts';
import {
	planTransitions,
	type TransitionHooks,
	type TransitionWalk
} from '../../packages/cli/src/deploy/transitions.ts';
import {
	cacheNameSchema,
	storePathHashSchema,
	tenantIdSchema
} from '../../packages/nix-store/src/scalars.ts';
import { tenantMemberKey } from '../../packages/server/src/control/tenant-member-key.ts';
import {
	type FixtureTenant,
	fixtureTenants,
	predecessorD1Migration,
	predecessorVersionTag
} from '../fixtures/cache-deployment-predecessor/constants.ts';

import { sharedStagedDeployment } from './e2e-artifacts.ts';
import {
	intermediateArtifact,
	intermediateTransitions
} from './intermediate-deployment.ts';
import { scriptManifest, textEnv } from './miniflare-worker.ts';
import { StubOidcIssuer } from './oidc-issuer.ts';
import { signBound } from './subject-binding.ts';
import {
	bindingsWorker,
	bindingsWorkerScript,
	type TestD1Database,
	type TestR2Bucket,
	WorkerBindings
} from './worker-bindings.ts';

const controlScript = 'cupboard';
const tenantScript = 'cupboard-tenant';
const databaseBinding = 'CUPBOARD_DB';
const databaseName = 'cupboard-upgrade';
const databaseId = databaseIdSchema.parse('cupboard-upgrade-database');
const controlDatabaseBinding = 'CONTROL_DB';
const controlDatabaseName = 'cupboard-upgrade-control';
const controlDatabaseId = databaseIdSchema.parse(
	'cupboard-upgrade-control-database'
);
const databaseValidationSecret = 'upgrade-fixture-control-validation';
const blobsBinding = 'BLOBS';
const blobsBucket = 'cupboard-upgrade-blobs';
const recoveryBucket = 'cupboard-upgrade-recovery';
const maintenanceQueue = 'cupboard-upgrade-maintenance';
const tenantCacheBinding = 'TENANT_CACHE';
const tenantCacheNamespace = 'cupboard-upgrade-tenant-cache';
const pathHash = storePathHashSchema.parse('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
const legacyCacheName = cacheNameSchema.parse('builds');
const attestationDigest = 'a'.repeat(64);
const narHash = 'sha256:1qjpr1bqmj286dkawd7rrzplp9g0zdp50syslw15kg13pf2ra347';
const fileHash = 'sha256:0wzw5pz9bciz84825admrb4b848maxa2fh1isbsw4547mvra9czv';
const controlWrapSecret = 'AAcOFRwjKjE4P0ZNVFtiaXB3foWMk5qhqK+2vcTL0tk=';
const operatorSubject = 'upgrade-deployment-operator';
const operatorAudience = 'upgrade-deployment-client';
const singleColumnRowsSchema = z.array(z.record(z.string(), z.unknown()));

// Each Worker serves its build version at this path, which is how the harness
// tells which build a script is running after a swap.
const versionPath = '/_version';

class FixtureD1QueryShapeError extends Error {
	public readonly columnCount: number;
	public readonly value: unknown;
	constructor(columnCount: number, value: unknown) {
		super('The D1 fixture query did not return exactly one text column');
		this.columnCount = columnCount;
		this.value = value;
		this.name = 'FixtureD1QueryShapeError';
	}
}

class FixtureRequestError extends Error {
	public readonly pathname: string;
	public readonly status: number;
	public readonly body: string;
	constructor(pathname: string, status: number, body: string) {
		super(`Fixture request ${pathname} failed with ${String(status)}: ${body}`);
		this.pathname = pathname;
		this.status = status;
		this.body = body;
		this.name = 'FixtureRequestError';
	}
}

class PredecessorSnapshotError extends Error {
	public readonly tenant: FixtureTenant;
	public readonly status: number;
	constructor(tenant: FixtureTenant, status: number) {
		super(`Predecessor snapshot for ${tenant} failed with ${String(status)}`);
		this.tenant = tenant;
		this.status = status;
		this.name = 'PredecessorSnapshotError';
	}
}

class RuntimeHealthError extends Error {
	public readonly runtime: 'control' | 'predecessor-pair';
	public readonly statuses: Readonly<Record<string, number>>;
	constructor(
		runtime: 'control' | 'predecessor-pair',
		statuses: Readonly<Record<string, number>>
	) {
		super(
			`${runtime === 'control' ? 'Control runtime' : 'The predecessor Worker pair'} is not healthy: ${JSON.stringify(statuses)}`
		);
		this.runtime = runtime;
		this.statuses = statuses;
		this.name = 'RuntimeHealthError';
	}
}

class RuntimeVersionRequestError extends Error {
	public readonly runtime: 'control';
	public readonly status: number;
	constructor(runtime: 'control', status: number) {
		super(
			`The ${runtime} Worker answered ${String(status)} for its build version`
		);
		this.runtime = runtime;
		this.status = status;
		this.name = 'RuntimeVersionRequestError';
	}
}

class RuntimeVersionMismatchError extends Error {
	public readonly runtime: 'control' | 'tenant';
	public readonly expected: string;
	public readonly serving: string;
	constructor(
		runtime: 'control' | 'tenant',
		expected: string,
		serving: string
	) {
		super(`The ${runtime} Worker serves ${serving}, not ${expected}`);
		this.runtime = runtime;
		this.expected = expected;
		this.serving = serving;
		this.name = 'RuntimeVersionMismatchError';
	}
}

class DeploymentTokenExchangeError extends Error {
	public readonly status: number;
	public readonly body: string;
	constructor(status: number, body: string) {
		super(`Deployment token exchange failed with ${String(status)}: ${body}`);
		this.status = status;
		this.body = body;
		this.name = 'DeploymentTokenExchangeError';
	}
}

class PredecessorMigrationMissingError extends Error {
	public readonly migration: string;
	constructor(migration: string) {
		super(`The artifact does not contain predecessor migration ${migration}`);
		this.migration = migration;
		this.name = 'PredecessorMigrationMissingError';
	}
}

class ArtifactD1MigrationMissingError extends Error {
	constructor() {
		super('The deployment artifact does not contain a D1 migration');
		this.name = 'ArtifactD1MigrationMissingError';
	}
}

export interface StagedDeploymentPaths {
	readonly root: string;
}

export interface PredecessorSnapshot {
	readonly migrationTags: readonly string[];
	readonly caches: readonly string[];
	readonly roots: readonly string[];
}

const predecessorSnapshotSchema = z.strictObject({
	migrationTags: z.array(z.string()),
	caches: z.array(z.string()),
	roots: z.array(z.string())
});
const catalogueVersionSchema = z.strictObject({
	version: z.number().int().nullable()
});
const terminalD1SnapshotSchema = z.strictObject({
	phase: z.string().nullable(),
	resumableTenantsBelowStep: z.number().int().nonnegative()
});
const nameRowsSchema = z.array(z.strictObject({ name: z.string() }));
const transitionRowsSchema = z.array(
	z.strictObject({ id: z.string(), state: z.string() })
);

export interface TerminalDeploymentSnapshot {
	/**
	The migrations that `d1_migrations` records, in the order they were applied.
	*/
	readonly appliedD1Migrations: readonly string[];
	/**
	The recorded state of each schema transition, by id.
	*/
	readonly transitions: Readonly<Record<string, string>>;
	/**
	The `deployment_phase` row, which the deploy writes for v0.0.35.
	*/
	readonly phase: string | null;
	readonly resumableTenantsBelowStep: number;
	readonly legacyNarInfoPresent: boolean;
}

interface FixtureBundles {
	readonly control: string;
	readonly tenant: string;
}

/**
The control procedures that a test reads after a deploy: the recorded schema
transitions, how many tenants have reached the required local step, and a
way to wake the tenants below it.
*/
export interface DeploymentClient {
	transitions(): Promise<ParsedDeploymentTransitionsResponse>;
	localStepStatus(): Promise<ParsedLocalStepStatus>;
	wakeLocalStep(): Promise<ParsedLocalStepWakeResponse>;
}

// Which Workers the persisted storage is currently served by. The harness swaps
// between the checked-in predecessor fixture and the artifact built from the
// working tree, keeping D1, R2 and Durable Object storage across the swap.
type PersistedRuntime =
	| { readonly kind: 'predecessor'; readonly bundles: FixtureBundles }
	| {
			readonly kind: 'release';
			readonly stage: 'intermediate' | 'current';
			readonly artifact: DeploymentArtifact;
	  };

function d1Api(
	database: TestD1Database
): Pick<CloudflareApi, 'd1QueryBatch' | 'd1QueryRows'> {
	return {
		async d1QueryBatch(_databaseId, statements) {
			await database.batch(
				statements.map((statement) => {
					if (typeof statement === 'string') {
						return database.prepare(statement);
					}
					return database.prepare(statement.sql).bind(...statement.params);
				})
			);
		},
		async d1QueryRows(_databaseId, sql) {
			const result = await database.prepare(sql).all();
			const rows = singleColumnRowsSchema.parse(result.results);

			return rows.map((row) => {
				const values = Object.values(row);
				const value = values.length === 1 ? values[0] : undefined;

				if (typeof value !== 'string') {
					throw new FixtureD1QueryShapeError(values.length, value);
				}

				return value;
			});
		}
	};
}

// Miniflare 5 persists every resource under one root, in a subdirectory per
// plugin, where Miniflare 4 took a path per resource. The harness is an
// isolated instance, so its Workers are not registered for cross-process
// discovery either.
function persistenceOptions(
	paths: StagedDeploymentPaths
): Pick<MiniflareOptions, 'enableDevRegistry' | 'resourcePersistencePath'> {
	return {
		enableDevRegistry: false,
		resourcePersistencePath: paths.root
	};
}

function commonBindings() {
	return {
		CUPBOARD_LOCAL_DEV: 'true',
		PUSH_ID_SIGNING_KEY: 'upgrade-fixture-push-signing-key',
		R2_ACCESS_KEY_ID: 'upgrade-fixture-access-key',
		R2_ACCOUNT_ID: 'upgrade-fixture-account',
		R2_BUCKET_NAME: blobsBucket,
		R2_SECRET_ACCESS_KEY: 'upgrade-fixture-secret-key'
	};
}

export async function buildPredecessorBundles(
	root: string
): Promise<FixtureBundles> {
	const bundler = createEsbuildBundler();
	const directory = path.join(
		root,
		'tests/fixtures/cache-deployment-predecessor'
	);
	const [control, tenant] = await Promise.all([
		bundler.bundle(path.join(directory, 'control-worker.ts'), 'worker.js'),
		bundler.bundle(path.join(directory, 'tenant-worker.ts'), 'tenant-worker.js')
	]);

	return { control: control.code, tenant: tenant.code };
}

function stagedBindingsWorker(script: string): WorkerOptions {
	return bindingsWorker(script, {
		[databaseBinding]: { type: 'd1', id: databaseName },
		[controlDatabaseBinding]: { type: 'd1', id: controlDatabaseName },
		[blobsBinding]: { type: 'r2', name: blobsBucket },
		[tenantCacheBinding]: { type: 'kv', id: tenantCacheNamespace }
	});
}

function predecessorOptions(
	paths: StagedDeploymentPaths,
	bundles: FixtureBundles,
	bindingsScript: string
): MiniflareOptions {
	return {
		...persistenceOptions(paths),
		workers: [
			{
				config: {
					name: controlScript,
					compatibilityDate: '2026-05-15',
					compatibilityFlags: ['nodejs_compat'],
					manifest: scriptManifest(bundles.control),
					env: {
						CUPBOARD_DO: {
							type: 'durable-object',
							worker: tenantScript,
							exportName: 'CupboardServer'
						},
						CUPBOARD_TENANT: { type: 'worker', worker: tenantScript },
						[databaseBinding]: { type: 'd1', id: databaseName },
						[blobsBinding]: { type: 'r2', name: blobsBucket }
					}
				}
			},
			{
				config: {
					name: tenantScript,
					compatibilityDate: '2026-05-15',
					compatibilityFlags: ['nodejs_compat'],
					manifest: scriptManifest(bundles.tenant),
					env: {
						...textEnv({
							CUPBOARD_AUTH_ISSUER: 'cupboard',
							CUPBOARD_AUTH_AUDIENCE: 'cupboard'
						}),
						CUPBOARD_DO: {
							type: 'durable-object',
							worker: tenantScript,
							exportName: 'CupboardServer'
						},
						[databaseBinding]: { type: 'd1', id: databaseName },
						[blobsBinding]: { type: 'r2', name: blobsBucket }
					},
					exports: {
						CupboardServer: {
							type: 'durable-object',
							storage: 'sqlite'
						}
					}
				}
			},
			stagedBindingsWorker(bindingsScript)
		]
	};
}

function currentOptions(
	paths: StagedDeploymentPaths,
	artifact: DeploymentArtifact,
	bindingsScript: string
): MiniflareOptions {
	const tenantBindings = commonBindings();
	const controlBindings = {
		...tenantBindings,
		CUPBOARD_CONTROL_AUDIENCE: 'cupboard-control',
		CONTROL_KEY_WRAP_SECRET: controlWrapSecret,
		CUPBOARD_SIGNUP_SECRET: '',
		CONTROL_DATABASE_VALIDATION_SECRET: databaseValidationSecret
	};

	return {
		...persistenceOptions(paths),
		workers: [
			{
				config: {
					name: controlScript,
					compatibilityDate: artifact.config.control.compatibilityDate,
					compatibilityFlags: [...artifact.config.control.compatibilityFlags],
					manifest: scriptManifest(artifact.controlBundle.code),
					env: {
						...textEnv(controlBindings),
						WORKER_VERSION: { type: 'version-metadata' },
						CUPBOARD_DO: {
							type: 'durable-object',
							worker: tenantScript,
							exportName: 'CupboardServer'
						},
						CUPBOARD_TENANT: {
							type: 'worker',
							worker: tenantScript,
							exportName: 'CachedTenantReads'
						},
						...Object.fromEntries(
							artifact.config.control.d1Databases.map((binding) => [
								binding.binding,
								{
									type: 'd1',
									id:
										binding.binding === controlDatabaseBinding
											? controlDatabaseName
											: databaseName
								}
							])
						),
						[blobsBinding]: { type: 'r2', name: blobsBucket },
						DEPLOYMENT_RECOVERY: { type: 'r2', name: recoveryBucket },
						[tenantCacheBinding]: {
							type: 'kv',
							id: tenantCacheNamespace
						},
						CRON_STATE: {
							type: 'kv',
							id: 'cupboard-upgrade-cron-state'
						},
						MAINTENANCE_QUEUE: { type: 'queue', name: maintenanceQueue },
						...Object.fromEntries(
							artifact.config.control.rateLimits.map((rateLimit) => [
								rateLimit.binding,
								{
									type: 'rate-limit',
									namespace: rateLimit.namespaceId,
									simple: {
										limit: rateLimit.limit,
										period: rateLimit.period
									}
								}
							])
						)
					},
					// The control Worker consumes the maintenance queue, so a wake
					// reaches the tenant objects as it does in production.
					triggers: [
						{
							type: 'queue',
							name: maintenanceQueue,
							maxBatchSize: 1,
							maxBatchTimeout: 1,
							maxRetries: 3
						}
					]
				}
			},
			{
				config: {
					name: tenantScript,
					compatibilityDate: artifact.config.tenant.compatibilityDate,
					compatibilityFlags: [...artifact.config.tenant.compatibilityFlags],
					manifest: scriptManifest(artifact.tenantBundle.code),
					env: {
						...textEnv(tenantBindings),
						WORKER_VERSION: { type: 'version-metadata' },
						CUPBOARD_DO: {
							type: 'durable-object',
							worker: tenantScript,
							exportName: 'CupboardServer'
						},
						[databaseBinding]: { type: 'd1', id: databaseName },
						[blobsBinding]: { type: 'r2', name: blobsBucket },
						MAINTENANCE_QUEUE: { type: 'queue', name: maintenanceQueue }
					},
					exports: {
						CupboardServer: {
							type: 'durable-object',
							storage: 'sqlite'
						}
					}
				},
				dev: {
					unsafeDirectSockets: [{ entrypoint: 'CachedTenantReads' }]
				}
			},
			stagedBindingsWorker(bindingsScript)
		]
	};
}

function runtimeOptions(
	paths: StagedDeploymentPaths,
	runtime: PersistedRuntime,
	bindingsScript: string
): MiniflareOptions {
	return runtime.kind === 'predecessor'
		? predecessorOptions(paths, runtime.bundles, bindingsScript)
		: currentOptions(paths, runtime.artifact, bindingsScript);
}

async function persistencePaths(): Promise<StagedDeploymentPaths> {
	const root = await mkdtemp(
		path.join(tmpdir(), 'cupboard-staged-deployment-')
	);

	return { root };
}

export class StagedDeploymentServer {
	static async start(checkoutRoot: string): Promise<StagedDeploymentServer> {
		const shared = await sharedStagedDeployment(checkoutRoot);
		const [paths, bundles, artifact, bindingsScript] = await Promise.all([
			persistencePaths(),
			shared?.bundles ?? buildPredecessorBundles(checkoutRoot),
			shared?.artifact ??
				buildArtifactFromTree(checkoutRoot, createEsbuildBundler()),
			bindingsWorkerScript()
		]);
		const issuer = await StubOidcIssuer.start();
		const miniflare = new Miniflare(
			predecessorOptions(paths, bundles, bindingsScript)
		);
		const server = new StagedDeploymentServer(
			paths,
			artifact,
			issuer,
			miniflare,
			{ kind: 'predecessor', bundles },
			bindingsScript
		);

		await server.applyPredecessorSchema();

		return server;
	}
	readonly #issuer: StubOidcIssuer;
	#miniflare: Miniflare;
	#persistedRuntime: PersistedRuntime;
	readonly #bindingsScript: string;
	public readonly paths: StagedDeploymentPaths;
	public readonly artifact: DeploymentArtifact;

	private constructor(
		paths: StagedDeploymentPaths,
		artifact: DeploymentArtifact,
		issuer: StubOidcIssuer,
		miniflare: Miniflare,
		persistedRuntime: PersistedRuntime,
		bindingsScript: string
	) {
		this.paths = paths;
		this.artifact = artifact;
		this.#issuer = issuer;
		this.#miniflare = miniflare;
		this.#persistedRuntime = persistedRuntime;
		this.#bindingsScript = bindingsScript;
	}

	private get bindings(): WorkerBindings {
		return new WorkerBindings(this.#miniflare);
	}

	private async deployArtifact(
		artifact: DeploymentArtifact,
		stage: 'intermediate' | 'current'
	): Promise<void> {
		await this.#miniflare.setOptions(
			currentOptions(this.paths, artifact, this.#bindingsScript)
		);
		this.#persistedRuntime = { kind: 'release', stage, artifact };
		const health = await this.workerFetch('/_health');

		if (!health.ok) {
			throw new RuntimeHealthError('control', { control: health.status });
		}

		// Miniflare replaces both scripts in the `setOptions` call above, and the
		// tenant Worker serves no route of its own, so the control Worker's build
		// version is the evidence that the swap took effect.
		const control = await this.controlServingVersion();

		if (control !== artifact.buildVersion) {
			throw new RuntimeVersionMismatchError(
				'control',
				artifact.buildVersion,
				control
			);
		}
	}

	private async operatorCredential(tenant?: FixtureTenant): Promise<string> {
		const target =
			tenant === undefined
				? new URL('https://cupboard.invalid')
				: this.tenantUrl(tenant);
		const bound = await signBound(
			this.#issuer,
			{ aud: operatorAudience, sub: operatorSubject },
			target
		);
		const response = await this.workerFetch(
			tenant === undefined ? '/token' : `/t/${tenant}/token`,
			{
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({
					grant_type: tokenExchangeGrantType,
					subject_token: bound.token,
					subject_token_type: subjectTokenTypeIdToken,
					...bound.form
				}).toString()
			}
		);

		if (!response.ok) {
			throw new DeploymentTokenExchangeError(
				response.status,
				await response.text()
			);
		}

		const value: unknown = await response.json();

		return tokenResponseSchema.parse(value).access_token;
	}

	private async connectDeploymentClient(): Promise<DeploymentClient> {
		const rpc = controlRpc(new URL('https://cupboard.invalid'), {
			credential: await this.operatorCredential(),
			fetcher: (input, init) => this.workerFetch(input, init)
		});

		return {
			transitions: () => rpc.deployment.transitions(),
			localStepStatus: () => rpc.localStep.status(),
			wakeLocalStep: () => rpc.localStep.wake()
		};
	}

	private async applyPredecessorSchema(): Promise<void> {
		const migrationIndex = this.artifact.d1Migrations.findIndex(
			(migration) => migration.name === predecessorD1Migration
		);

		if (migrationIndex === -1) {
			throw new PredecessorMigrationMissingError(predecessorD1Migration);
		}

		await applyD1Migrations(
			{
				queryBatch: (id, statements) => this.api.d1QueryBatch(id, statements),
				queryRows: (id, sql) => this.api.d1QueryRows(id, sql)
			},
			databaseId,
			this.artifact.d1Migrations.slice(0, migrationIndex + 1)
		);
	}

	private async seedD1(): Promise<void> {
		const database = this.database();
		const createdAt = '2026-01-01T00:00:00.000Z';
		const statuses: readonly (readonly [
			FixtureTenant,
			TenantStatus,
			'public' | 'private'
		])[] = [
			['upgrade-active', 'active', 'public'],
			['upgrade-suspended', 'suspended', 'private'],
			['upgrade-offboarding', 'offboarding', 'public'],
			['upgrade-offboarded', 'offboarded', 'public'],
			['upgrade-sleeping-0022', 'active', 'public'],
			['upgrade-sleeping-0024', 'active', 'public'],
			['upgrade-sleeping-0031', 'active', 'public']
		];

		await database.batch([
			database
				.prepare(
					`INSERT INTO global_admin (id, issuer, subject, claimed_at, audience)
					 VALUES ('singleton', ?, ?, ?, ?)`
				)
				.bind(
					this.#issuer.issuer,
					operatorSubject,
					createdAt,
					operatorAudience
				),
			database
				.prepare(
					`INSERT INTO control_trust (id, issuer, audience, claims_json, permitted_grants_json, created_at)
					 VALUES ('signup', ?, ?, ?, '[{"type":"cupboard_wildcard"}]', ?)`
				)
				.bind(
					this.#issuer.issuer,
					operatorAudience,
					JSON.stringify({ sub: operatorSubject }),
					createdAt
				),
			database
				.prepare(
					`INSERT INTO cas_object (digest, size, incarnation, stored_at, delete_after)
					 VALUES (?, 24, 1, ?, NULL)`
				)
				.bind(attestationDigest, createdAt),
			database
				.prepare(
					`INSERT INTO blob_state (nar_hash, file_hash, file_size, compression, nar_size, incarnation, verified_at, delete_after)
					 VALUES (?, ?, 12, 'zstd', 16, 1, ?, NULL)`
				)
				.bind(narHash, fileHash, createdAt)
		]);

		for (const [tenant, status, readMode] of statuses) {
			await database
				.prepare(
					`INSERT INTO tenant (id, status, read_mode, owner_issuer, owner_subject, owner_audience, config_version, created_at)
					 VALUES (?, ?, ?, 'https://issuer.invalid', 'owner', 'owner-client', 1, ?)`
				)
				.bind(tenant, status, readMode, createdAt)
				.run();
		}

		for (const tenant of fixtureTenants.slice(0, 3)) {
			await database.batch([
				database
					.prepare(
						`INSERT INTO cache_lifecycle (tenant, cache, generation, deleted_at, updated_at)
						 VALUES (?, '', 1, NULL, ?)`
					)
					.bind(tenant, createdAt),
				database
					.prepare(
						`INSERT INTO cache_lifecycle (tenant, cache, generation, deleted_at, updated_at)
						 VALUES (?, 'builds', 1, NULL, ?)`
					)
					.bind(tenant, createdAt),
				database
					.prepare(
						`INSERT INTO cache_lifecycle (tenant, cache, generation, deleted_at, updated_at)
						 VALUES (?, 'private/secrets', 1, NULL, ?)`
					)
					.bind(tenant, createdAt),
				database
					.prepare(
						`INSERT INTO blob_ref (tenant, cache, store_path_hash, generation, nar_hash, cache_generation)
						 VALUES (?, 'builds', ?, 0, ?, NULL)`
					)
					.bind(tenant, pathHash, narHash),
				database
					.prepare(
						`INSERT INTO tenant_blob (tenant, nar_hash, file_size)
						 VALUES (?, ?, 12)`
					)
					.bind(tenant, narHash),
				database
					.prepare(
						`INSERT INTO tenant_usage (tenant, bytes, narinfos, blobs, cas_bytes, cas_blobs, quota_bytes, updated_at)
						 VALUES (?, 12, 1, 1, 24, 1, NULL, ?)`
					)
					.bind(tenant, createdAt),
				database
					.prepare(
						`INSERT INTO attestation_ref (tenant, cache, store_path_hash, generation, predicate_type, digest)
						 VALUES (?, 'builds', ?, 0, 'https://slsa.dev/provenance/v1', ?)`
					)
					.bind(tenant, pathHash, attestationDigest),
				database
					.prepare(
						`INSERT INTO tenant_cas_blob (tenant, digest, size)
						 VALUES (?, ?, 24)`
					)
					.bind(tenant, attestationDigest)
			]);
		}
	}

	private async seedLegacyR2Object(): Promise<void> {
		const tenant = tenantIdSchema.parse('upgrade-active');
		const key = `t/${tenant}/narinfo/${legacyCacheName}/${pathHash}`;
		const body = [
			`StorePath: /nix/store/${pathHash}-predecessor`,
			`URL: nar/${narHash}.nar.zst`,
			'Compression: zstd',
			`FileHash: ${fileHash}`,
			'FileSize: 12',
			`NARHash: ${narHash}`,
			'NARSize: 16',
			'References: ',
			''
		].join('\n');

		const bucket = this.bucket();

		await bucket.put(key, body, {
			contentType: 'text/x-nix-narinfo; charset=utf-8'
		});
		await bucket.put(
			`t/upgrade-suspended/narinfo/private/secrets/${pathHash}`,
			body,
			{
				contentType: 'text/x-nix-narinfo; charset=utf-8',
				customMetadata: {
					generation: '0',
					narHash,
					narUrl: `nar/${narHash}.nar.zst`,
					signatureGeneration: '0'
				}
			}
		);
		const database = this.database();
		await database.batch([
			database.prepare(
				`INSERT INTO blob_ref (tenant, cache, store_path_hash, generation, nar_hash, cache_generation)
				 SELECT tenant, 'private/secrets', store_path_hash, generation, nar_hash, cache_generation
				 FROM blob_ref WHERE tenant = 'upgrade-suspended' AND cache = 'builds'`
			),
			database.prepare(
				"UPDATE tenant_usage SET narinfos = 2 WHERE tenant = 'upgrade-suspended'"
			)
		]);
		await bucket.put(`nar/${narHash}.nar.zst`, 'predecessor\n');
	}

	private async controlServingVersion(): Promise<string> {
		const response = await this.workerFetch(versionPath);

		if (!response.ok) {
			throw new RuntimeVersionRequestError('control', response.status);
		}

		const version = await response.text();

		return version.trim();
	}

	private async expectOk(pathname: string, init?: RequestInit): Promise<void> {
		const response = await this.dispatch(pathname, init);

		if (!response.ok) {
			throw new FixtureRequestError(
				pathname,
				response.status,
				await response.text()
			);
		}
	}

	private async workerFetch(
		input: URL | RequestInfo,
		init?: RequestInit
	): Promise<Response> {
		const source =
			typeof input === 'string'
				? new URL(input, 'https://cupboard.invalid')
				: input;
		const request = new Request(source, init);
		const response = await this.#miniflare.dispatchFetch(request.url, request);

		return new Response(
			response.body === null ? undefined : await response.arrayBuffer(),
			{
				headers: [...response.headers],
				status: response.status,
				statusText: response.statusText
			}
		);
	}

	get buildVersion(): string {
		return this.artifact.buildVersion;
	}

	get deploymentStage(): 'predecessor' | 'intermediate' | 'current' {
		return this.#persistedRuntime.kind === 'predecessor'
			? 'predecessor'
			: this.#persistedRuntime.stage;
	}

	/**
	Every D1 migration in the order that an upgrade from the predecessor
	applies them across the intermediate release and the current release.
	*/
	get upgradeMigrationOrder(): readonly string[] {
		if (this.artifact.d1Migrations.length === 0) {
			throw new ArtifactD1MigrationMissingError();
		}

		const completedIds = new Set(
			intermediateTransitions.map((transition) => transition.id)
		);
		const later = schemaTransitions.filter(
			(transition) =>
				(transition.database ?? databaseBinding) === databaseBinding &&
				!completedIds.has(transition.id)
		);

		return [
			...intermediateTransitions.flatMap((transition) => transition.expand),
			...intermediateTransitions.flatMap((transition) => transition.contract),
			...later.flatMap((transition) => transition.expand),
			...later.flatMap((transition) => transition.contract)
		];
	}

	/**
	The schema transition walk that `cupboard deploy` runs, over this
	harness's D1 database and Workers. The serving check covers both Workers,
	as the deploy's does. It reads the control Worker's build version. The
	tenant Worker refuses every request, so for it the check reads which
	Workers the harness configured. `hooks` can replace the clock and add
	`wakeTenants`; without `wakeTenants` the walk only checks that the tenants
	have recorded the contract step.
	*/
	transitionWalk(
		hooks: Partial<TransitionHooks> = {},
		stage: 'intermediate' | 'current' = 'current',
		binding = databaseBinding
	): TransitionWalk {
		const artifact = stage === 'current' ? this.artifact : intermediateArtifact;
		const stageTransitions: readonly SchemaTransition[] =
			stage === 'current' ? schemaTransitions : intermediateTransitions;
		const transitions = stageTransitions.filter(
			(transition) => (transition.database ?? databaseBinding) === binding
		);

		return {
			api: {
				queryBatch: (id, statements) => this.api.d1QueryBatch(id, statements),
				queryRows: (id, sql) => this.api.d1QueryRows(id, sql)
			},
			database:
				binding === controlDatabaseBinding
					? { id: controlDatabaseId, name: controlDatabaseName }
					: { id: databaseId, name: databaseName },
			transitions: planTransitions(
				artifact.d1MigrationSets?.[binding] ??
					(binding === databaseBinding ? artifact.d1Migrations : []),
				transitions
			),
			hooks: {
				now: () => new Date(),
				checkServing: async () => {
					const control = await this.controlServingVersion();

					if (control !== artifact.buildVersion) {
						throw new RuntimeVersionMismatchError(
							'control',
							artifact.buildVersion,
							control
						);
					}

					if (
						this.#persistedRuntime.kind !== 'release' ||
						this.#persistedRuntime.artifact.buildVersion !==
							artifact.buildVersion
					) {
						throw new RuntimeVersionMismatchError(
							'tenant',
							artifact.buildVersion,
							this.#persistedRuntime.kind === 'release'
								? this.#persistedRuntime.artifact.buildVersion
								: 'the predecessor fixture'
						);
					}
				},
				beforeContract: async (transition) => {
					if (transition !== 'control-database-split') {
						return;
					}
					await transferControlDatabase({
						api: {
							queryBatch: (id, statements) =>
								this.api.d1QueryBatch(id, statements),
							queryRows: (id, sql) => this.api.d1QueryRows(id, sql)
						},
						source: databaseId,
						target: controlDatabaseId,
						now: hooks.now?.() ?? new Date(),
						validateKeys: () => this.validateControlDatabase()
					});
				},
				...hooks
			}
		};
	}

	async validateControlDatabase(): Promise<void> {
		await controlRpc(new URL('https://cupboard.invalid'), {
			fetcher: (input, init) => this.workerFetch(input, init)
		}).database.validate({ secret: databaseValidationSecret });
	}

	get api(): Pick<CloudflareApi, 'd1QueryBatch' | 'd1QueryRows'> {
		return {
			d1QueryBatch: async (id, statements) =>
				d1Api(this.database(id)).d1QueryBatch(id, statements),
			d1QueryRows: async (id, sql) =>
				d1Api(this.database(id)).d1QueryRows(id, sql)
		};
	}

	async seedPredecessor(): Promise<void> {
		await this.seedD1();

		for (const tenant of fixtureTenants) {
			if (tenant === 'upgrade-offboarded') {
				continue;
			}

			await this.expectOk(`/fixture/tenant/${tenant}/seed`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					owner: {
						issuer: this.#issuer.issuer,
						subject: operatorSubject,
						audience: operatorAudience
					}
				})
			});
		}

		await this.seedLegacyR2Object();
	}

	async resumeTenant(tenant: FixtureTenant): Promise<void> {
		const rpc = controlRpc(new URL('https://cupboard.invalid'), {
			credential: await this.operatorCredential(),
			fetcher: (input, init) => this.workerFetch(input, init)
		});
		await rpc.tenants.resume({ id: tenantIdSchema.parse(tenant) });
	}

	/**
	Creates an access key that can read `cache` of `tenant`, and returns its
	secret.
	*/
	async createReadKey(tenant: FixtureTenant, cache: string): Promise<string> {
		const rpc = await this.tenantOwnerRpc(tenant);
		const created = await rpc.accessKeys.create({
			grants: [
				{
					type: 'cupboard_cache',
					cache: { kind: 'named', name: cacheNameSchema.parse(cache) },
					actions: ['cache:content-read']
				}
			]
		});

		return bearerAccessKeyCreateResponseSchema.parse(created).secret;
	}

	async tenantNarInfo(
		tenant: FixtureTenant,
		cache: string,
		secret: string
	): Promise<Response> {
		await this.announceTenant(tenant);
		const credential = Buffer.from(`cupboard:${secret}`).toBase64();
		return this.workerFetch(`/t/${tenant}/cache/${cache}/${pathHash}.narinfo`, {
			headers: { authorization: `Basic ${credential}` }
		});
	}

	async writeLateLegacyState(tenant: FixtureTenant): Promise<void> {
		await this.expectOk(`/fixture/tenant/${tenant}/late-write`, {
			method: 'POST'
		});
	}

	async predecessorSnapshot(
		tenant: FixtureTenant
	): Promise<PredecessorSnapshot> {
		const response = await this.dispatch(`/fixture/tenant/${tenant}/snapshot`);

		if (!response.ok) {
			throw new PredecessorSnapshotError(tenant, response.status);
		}

		const value: unknown = await response.json();

		return predecessorSnapshotSchema.parse(value);
	}

	async terminalSnapshot(): Promise<TerminalDeploymentSnapshot> {
		const database = this.database();
		const result = await database
			.prepare(
				`SELECT
					(SELECT phase FROM deployment_phase WHERE id = 'current') AS phase,
					(SELECT count(*) FROM tenant
						WHERE status IN ('active', 'suspended')
						  AND (local_step IS NULL OR local_step < ?)) AS resumableTenantsBelowStep`
			)
			.bind(currentLocalStep)
			.first();
		const d1 = terminalD1SnapshotSchema.parse(result);
		const appliedRows = await database
			.prepare('SELECT name FROM d1_migrations ORDER BY id')
			.all();
		const applied = nameRowsSchema.parse(appliedRows.results);
		const transitionRows = await database
			.prepare('SELECT id, state FROM deployment_transition ORDER BY id')
			.all();
		const transitions = transitionRowsSchema.parse(transitionRows.results);
		const tenant = tenantIdSchema.parse('upgrade-active');
		const bucket = this.bucket();
		const legacyNarInfo = await bucket.head(
			`t/${tenant}/narinfo/${legacyCacheName}/${pathHash}`
		);

		return {
			appliedD1Migrations: applied.map((row) => row.name),
			transitions: Object.fromEntries(
				transitions.map((row) => [row.id, row.state])
			),
			...d1,
			legacyNarInfoPresent: legacyNarInfo !== null
		};
	}

	/**
	Replaces the deployed Workers with the ones built from the working
	tree, keeping the persisted D1, R2 and Durable Object storage, and returns
	once both scripts serve this build.
	*/
	async deployCurrent(): Promise<void> {
		await this.deployArtifact(this.artifact, 'current');
	}

	/**
	Deploys the pinned intermediate Workers over the persisted storage.
	*/
	async deployIntermediate(): Promise<void> {
		await this.deployArtifact(intermediateArtifact, 'intermediate');
	}

	async restart(): Promise<void> {
		await this.#miniflare.dispose();
		this.#miniflare = new Miniflare(
			runtimeOptions(this.paths, this.#persistedRuntime, this.#bindingsScript)
		);
	}

	async legacyRuntimeObservation(): Promise<{
		readonly tenantVersionTag: string;
		readonly controlVersionTag: string;
		readonly tenantTrafficPercent: 100;
		readonly controlTrafficPercent: 100;
	}> {
		const [control, tenant] = await Promise.all([
			this.dispatch('/_health'),
			this.dispatch('/fixture/tenant-health')
		]);

		if (!control.ok || !tenant.ok) {
			throw new RuntimeHealthError('predecessor-pair', {
				control: control.status,
				tenant: tenant.status
			});
		}

		return {
			tenantVersionTag: predecessorVersionTag,
			controlVersionTag: predecessorVersionTag,
			tenantTrafficPercent: 100,
			controlTrafficPercent: 100
		};
	}

	/**
	A control client that exchanges a fresh token for every call. A restart or
	a Worker swap invalidates the previous one.
	*/
	async deploymentClient(): Promise<DeploymentClient> {
		await this.connectDeploymentClient();

		return {
			transitions: async () => {
				const client = await this.connectDeploymentClient();

				return client.transitions();
			},
			localStepStatus: async () => {
				const client = await this.connectDeploymentClient();

				return client.localStepStatus();
			},
			wakeLocalStep: async () => {
				const client = await this.connectDeploymentClient();

				return client.wakeLocalStep();
			}
		};
	}

	/**
	Writes a tenant's membership marker, which admission requires before any
	tenant route runs. The fixture seeds its tenants straight into D1, so this
	writes the marker that tenant creation would have written.
	*/
	async announceTenant(tenant: FixtureTenant): Promise<void> {
		await this.bindings.putTenantCacheValue(
			tenantMemberKey(tenantIdSchema.parse(tenant)),
			'1'
		);
	}

	/**
	The stub issuer to put in the `issuer` field of any trust rule seeded
	against this harness.
	*/
	get issuerUrl(): string {
		return this.#issuer.issuer;
	}

	/**
	The URL of a tenant's admin API inside the harness.
	*/
	tenantUrl(tenant: FixtureTenant): URL {
		return new URL(`https://cupboard.invalid/t/${tenant}`);
	}

	/**
	A tenant admin client with the operator's authority. Use tenantRpcAs
	with an exchanged token to exercise CI permissions.
	*/
	async tenantOwnerRpc(
		tenant: FixtureTenant
	): Promise<ReturnType<typeof tenantRpc>> {
		await this.announceTenant(tenant);

		return this.tenantRpcAs(tenant, await this.operatorCredential(tenant));
	}

	/**
	A tenant admin client that presents `credential` on every call.
	*/
	tenantRpcAs(
		tenant: FixtureTenant,
		credential: string
	): ReturnType<typeof tenantRpc> {
		return tenantRpc(this.tenantUrl(tenant), {
			credential,
			fetcher: (input, init) => this.workerFetch(input, init)
		});
	}

	/**
	Exchanges a signed ID token for one tenant's access token, the way a CI
	job does. The harness signs `claims` with its stub issuer, so a rule
	seeded with {@link issuerUrl} matches it. A claim-bound exchange must
	request the `authorizationDetails` it needs.
	*/
	async tenantCiCredential(
		tenant: FixtureTenant,
		claims: Readonly<Record<string, unknown>>,
		authorizationDetails: unknown
	): Promise<string> {
		await this.announceTenant(tenant);

		const response = await this.workerFetch(`/t/${tenant}/token`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				grant_type: tokenExchangeGrantType,
				subject_token: this.#issuer.sign(claims),
				subject_token_type: subjectTokenTypeIdToken,
				authorization_details: JSON.stringify(authorizationDetails)
			}).toString()
		});

		if (!response.ok) {
			throw new DeploymentTokenExchangeError(
				response.status,
				await response.text()
			);
		}

		const value: unknown = await response.json();

		return tokenResponseSchema.parse(value).access_token;
	}

	/**
	Lists a tenant's caches and retention properties from its Durable Object,
	using the operator's credential.
	*/
	async tenantCaches(tenant: FixtureTenant): Promise<CacheListResponse> {
		const rpc = await this.tenantOwnerRpc(tenant);

		return rpc.caches.list();
	}

	/**
	The catalogue version D1 records for a tenant. Its Durable Object writes it
	at the end of a successful start, so a version here means the object
	applied every migration this build carries.
	*/
	async catalogueVersion(tenant: FixtureTenant): Promise<number | null> {
		const database = this.database();
		const row = await database
			.prepare(
				'SELECT cache_catalogue_version AS version FROM tenant WHERE id = ?'
			)
			.bind(tenant)
			.first();

		return catalogueVersionSchema.parse(row).version;
	}

	async dispatch(pathname: string, init?: RequestInit): Promise<Response> {
		return this.workerFetch(pathname, init);
	}

	database(id: DatabaseId = databaseId): TestD1Database {
		if (id !== databaseId && id !== controlDatabaseId) {
			throw new Error(`Unknown staged database ${id}`);
		}
		return this.bindings.database(
			id === controlDatabaseId ? controlDatabaseBinding : databaseBinding
		);
	}

	controlDatabase(): TestD1Database {
		return this.database(controlDatabaseId);
	}

	bucket(): TestR2Bucket {
		return this.bindings.bucket();
	}

	async stop(): Promise<void> {
		await Promise.all([this.#miniflare.dispose(), this.#issuer.stop()]);
		await rm(this.paths.root, { recursive: true, force: true });
	}
}

export const stagedDeploymentDatabaseId = databaseId;
