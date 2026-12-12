import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
	STATUS_CODES
} from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';

import {
	type CacheAccessMode,
	type CacheScope,
	type TenantId
} from '@cupboard/nix-store/scalars';
import {
	schemaTransitions,
	type TransitionId,
	transitionIds
} from '@cupboard/protocol/deployment';
import {
	subjectTokenTypeIdToken,
	tokenExchangeGrantType,
	tokenRateLimit,
	tokenResponseSchema
} from '@cupboard/protocol/oidc';
import { pushCredentialSchema } from '@cupboard/protocol/upload';
import { Miniflare } from 'miniflare';
import { build, type Plugin } from 'vite';
import { type RawData, type WebSocket, WebSocketServer } from 'ws';

import type { AccessCredential } from '../../packages/cli/src/client/credentials.ts';
import type { PushClient } from '../../packages/cli/src/push/push.ts';
import { pushClientFor } from '../../packages/cli/src/push/push-client.ts';
import { r2BlobUploader } from '../../packages/cli/src/push/r2-upload.ts';
import { fixtureTenant } from '../../packages/server/src/routing/tenant-routing.test-support.ts';

import { sharedWorkerBundle, type TestWorkerBundle } from './e2e-artifacts.ts';
import { FakeS3 } from './fake-s3.ts';
import { withManualAlarmControl } from './manual-alarms.ts';
import { bundleManifest, textEnv } from './miniflare-worker.ts';
import { StubOidcIssuer } from './oidc-issuer.ts';
import { signBound } from './subject-binding.ts';
import {
	bindingsWorker,
	bindingsWorkerScript,
	type TestD1Database,
	WorkerBindings
} from './worker-bindings.ts';

const root = path.resolve(import.meta.dirname, '../..');

// The owner identity the stub issuer asserts and the worker is configured to
// trust; the audience stands in for the CLI's registered OAuth client id.
export const ownerSubject = 'e2e-owner';
export const ownerAudience = 'cupboard-owner-client';

// The stub issuer's control-plane audience, and the claim secret that the
// harness sets on the Worker. `/signup` requires the secret for the first
// administrator claim.
export const signupAudience = 'cupboard-control-client';
export const signupSecret = 'e2e-signup-secret';

// The external subject the harness presents to provision the fixture tenant: it
// stands in for the operator who would do this through the control plane.
const harnessAdminSubject = 'harness-admin';

// How the harness provisions the fixture tenant: the default cache's access and
// the fallback credential for private cache reads.
export interface TenantProvisionSpec {
	readonly defaultCacheAccess: CacheAccessMode;
}

export const r2Credentials = {
	accountId: 'test-account-id',
	accessKeyId: 'test-access-key-id',
	secretAccessKey: 'test-secret-access-key',
	bucketName: 'cupboard-blobs'
} as const;

/**
What the commit sessions of a run did, as counted at the socket the worker
answered on. A test that needs to prove a publication waited on the socket it
already held, rather than re-dialling, reads the upgrade count; one that needs
to prove the credit budget was genuinely exhausted reads the queued count.
*/
export interface CommitSessionObservations {
	readonly upgrades: number;
	readonly creditFrames: number;
	readonly queuedFrames: number;
	/**
	Upgrades the worker accepted that never reached a client, because the
	client had gone by the time the handshake completed.
	*/
	readonly abandonedUpgrades: number;
}

interface CommitSessionCounters {
	readonly onAbandonedUpgrade: (() => void) | undefined;
	upgrades: number;
	creditFrames: number;
	queuedFrames: number;
	abandonedUpgrades: number;
}

type TestServerStartStage =
	| 'runtime-configuration'
	| 'runtime-start'
	| 'database-migrations'
	| 'deployment-transitions'
	| 'http-listen'
	| 'tenant-provisioning';

export class CupboardTestServerStartError extends Error {
	public readonly stage: TestServerStartStage;
	public readonly cleanupErrors: readonly unknown[];
	constructor(
		stage: TestServerStartStage,
		cause: unknown,
		cleanupErrors: readonly unknown[]
	) {
		super(`Test server startup failed during ${stage}`, { cause });
		this.stage = stage;
		this.cleanupErrors = cleanupErrors;
		this.name = 'CupboardTestServerStartError';
	}
}

function countWorkerFrame(counters: CommitSessionCounters, data: string): void {
	try {
		const frame: unknown = JSON.parse(data);

		if (typeof frame !== 'object' || frame === null || !('ev' in frame)) {
			return;
		}

		if (frame.ev === 'credit') {
			counters.creditFrames += 1;
		} else if (frame.ev === 'queued') {
			counters.queuedFrames += 1;
		}
	} catch {
		// Keepalive and WebSocket control messages are not JSON protocol frames.
	}
}

/**
A running cupboard worker backed by Miniflare, fronted by a local HTTP server
so that Nix can reach it over a real socket. A push's NAR bytes are written
straight into the bound R2 bucket because the real upload signs with a
temporary credential against Cloudflare's S3 endpoint, which Miniflare does
not serve.
*/
export class CupboardTestServer {
	static async start(
		directory: string,
		options: {
			readonly bindings?: Readonly<Record<string, string>>;
			readonly provision?: false | TenantProvisionSpec;
			readonly completedTransitions?: readonly TransitionId[];
			readonly onAbandonedUpgrade?: () => void;
			/**
			Send maintenance queue messages to the test bindings Worker instead of
			the control Worker, so a test can read each message with
			`nextMaintenanceQueueMessage`, pass it to its consumer and await the
			result.
			*/
			readonly isMaintenanceQueueCaptured?: boolean;
		} = {}
	): Promise<CupboardTestServer> {
		const bundle =
			(await sharedWorkerBundle(root)) ??
			(await buildTestWorkerBundle(root, directory));
		const issuer = await StubOidcIssuer.start();

		// The Durable Object runs in its own `cupboard-tenant` script, so its
		// bindings exclude the control-plane signing key, exactly as in production.
		// The control-plane Worker binds the wrapping secret and reaches the Durable
		// Object across scripts via `scriptName`.
		const tenantBindings = {
			CUPBOARD_LOCAL_DEV: 'true',
			PUSH_ID_SIGNING_KEY: 'e2e-push-id-signing-key',
			GITHUB_WEBHOOK_KEY_A: 'e2e-github-webhook-key',
			GITHUB_WEBHOOK_KEY_CURRENT: 'A',
			R2_ACCESS_KEY_ID: r2Credentials.accessKeyId,
			R2_ACCOUNT_ID: r2Credentials.accountId,
			R2_BUCKET_NAME: r2Credentials.bucketName,
			R2_SECRET_ACCESS_KEY: r2Credentials.secretAccessKey,
			...options.bindings
		};
		const controlBindings = {
			...tenantBindings,
			CUPBOARD_CONTROL_AUDIENCE: 'cupboard-control',
			CONTROL_KEY_WRAP_SECRET: 'AAcOFRwjKjE4P0ZNVFtiaXB3foWMk5qhqK+2vcTL0tk=',
			CUPBOARD_SIGNUP_SECRET: signupSecret,
			...options.bindings
		};
		let stage: TestServerStartStage = 'runtime-configuration';
		let cleanupWorker: Miniflare | undefined;
		let httpServer: Server | undefined;

		try {
			const bindingsScript = await bindingsWorkerScript();
			const worker = new Miniflare({
				// The harnesses are isolated instances; Miniflare 5 would otherwise
				// register their Workers for cross-process discovery.
				enableDevRegistry: false,
				workers: [
					{
						config: {
							name: 'cupboard',
							compatibilityDate: '2026-05-15',
							compatibilityFlags: ['nodejs_compat'],
							manifest: bundleManifest(
								bundle.directory,
								bundle.controlEntrypoint
							),
							env: {
								...textEnv(controlBindings),
								CUPBOARD_DO: {
									type: 'durable-object',
									worker: 'cupboard-tenant',
									exportName: 'CupboardServer'
								},
								CUPBOARD_DB: { type: 'd1', id: 'cupboard-e2e' },
								CONTROL_DB: {
									type: 'd1',
									id: 'cupboard-control-e2e'
								},
								BLOBS: { type: 'r2', name: r2Credentials.bucketName },
								TENANT_CACHE: { type: 'kv', id: 'tenant-cache' },
								// The maintenance queue, consumed by the control Worker as
								// in production, so a deferred commit's verification
								// request is processed.
								MAINTENANCE_QUEUE: {
									type: 'queue',
									name: 'cupboard-maintenance'
								},
								TOKEN_RATE_LIMITER: {
									type: 'rate-limit',
									namespace: '1',
									simple: {
										limit: tokenRateLimit.limit,
										period: tokenRateLimit.periodSeconds
									}
								}
							},
							...(options.isMaintenanceQueueCaptured !== true && {
								triggers: [
									{
										type: 'queue' as const,
										name: 'cupboard-maintenance',
										maxBatchSize: 1,
										maxBatchTimeout: 0
									}
								]
							})
						}
					},
					{
						config: {
							name: 'cupboard-tenant',
							compatibilityDate: '2026-05-15',
							compatibilityFlags: ['nodejs_compat'],
							manifest: bundleManifest(
								bundle.directory,
								bundle.tenantEntrypoint
							),
							env: {
								...textEnv(tenantBindings),
								CUPBOARD_DO: {
									type: 'durable-object',
									worker: 'cupboard-tenant',
									exportName: 'CupboardServer'
								},
								CUPBOARD_DB: { type: 'd1', id: 'cupboard-e2e' },
								BLOBS: { type: 'r2', name: r2Credentials.bucketName },
								MAINTENANCE_QUEUE: {
									type: 'queue',
									name: 'cupboard-maintenance'
								}
							},
							exports: {
								CupboardServer: {
									type: 'durable-object',
									storage: 'sqlite'
								}
							}
						}
					},
					bindingsWorker(
						bindingsScript,
						{
							CUPBOARD_DB: { type: 'd1', id: 'cupboard-e2e' },
							CONTROL_DB: { type: 'd1', id: 'cupboard-control-e2e' },
							BLOBS: { type: 'r2', name: r2Credentials.bucketName },
							CUPBOARD_DO: {
								type: 'durable-object',
								worker: 'cupboard-tenant',
								exportName: 'CupboardServer'
							}
						},
						options.isMaintenanceQueueCaptured === true
							? [
									{
										type: 'queue',
										name: 'cupboard-maintenance',
										maxBatchSize: 1,
										maxBatchTimeout: 0
									}
								]
							: undefined
					)
				]
			});
			cleanupWorker = worker;
			stage = 'runtime-start';
			await worker.ready;
			const bindings = new WorkerBindings(worker);
			const database = bindings.database('CUPBOARD_DB');
			const controlDatabase = bindings.database('CONTROL_DB');
			stage = 'database-migrations';
			await applyD1Migrations(database, {
				directory: 'drizzle-d1',
				phase: 'expand'
			});
			await applyD1Migrations(controlDatabase, {
				directory: 'drizzle-control-d1',
				phase: 'all'
			});
			await controlDatabase
				.prepare(
					"INSERT INTO control_database_ready (id, source_database_id, state) VALUES ('current', 'cupboard-e2e', 'ready')"
				)
				.run();
			await database
				.prepare(
					"INSERT INTO control_database_split (id, target_database_id, frozen_at, copied_at) VALUES ('current', 'cupboard-control-e2e', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
				)
				.run();
			await applyD1Migrations(database, {
				directory: 'drizzle-d1',
				phase: 'contract'
			});
			stage = 'deployment-transitions';
			const timestamp = new Date().toISOString();
			const completedTransitions =
				options.completedTransitions ?? transitionIds;

			for (const transition of completedTransitions) {
				const target =
					schemaTransitions.find(({ id }) => id === transition)?.database ===
					'CONTROL_DB'
						? controlDatabase
						: database;
				await target
					.prepare(
						'INSERT OR REPLACE INTO deployment_transition (id, state, updated_at, contracted_at) VALUES (?, ?, ?, ?)'
					)
					.bind(transition, 'complete', timestamp, timestamp)
					.run();
			}
			const requests: { method: string; path: string; status: number }[] = [];
			httpServer = createServer((request, response) => {
				response.on('finish', () => {
					requests.push({
						method: request.method ?? 'GET',
						path: new URL(request.url ?? '/', 'http://localhost').pathname,
						status: response.statusCode
					});
				});

				void forwardToWorker(worker, request, response);
			});
			const upgrades = new WebSocketServer({ noServer: true });
			upgrades.on('headers', forwardWorkerUpgradeHeaders);
			const commitCounters: CommitSessionCounters = {
				onAbandonedUpgrade: options.onAbandonedUpgrade,
				upgrades: 0,
				creditFrames: 0,
				queuedFrames: 0,
				abandonedUpgrades: 0
			};
			httpServer.on('upgrade', (request, socket, head) => {
				void forwardUpgradeToWorker(
					worker,
					upgrades,
					request,
					socket,
					head,
					commitCounters
				);
			});
			stage = 'http-listen';
			const url = await listen(httpServer);
			const instance = new CupboardTestServer(
				url,
				issuer,
				worker,
				bindings,
				httpServer,
				commitCounters,
				requests
			);

			// Mirror a deployment: the fixture tenant is provisioned through the control
			// plane before it can serve. A test that exercises a fresh bootstrap (or only
			// the control surface) opts out with `provision: false`.
			if (options.provision !== false) {
				stage = 'tenant-provisioning';
				await instance.provisionFixtureTenant(
					options.provision ?? { defaultCacheAccess: 'public' }
				);
			}

			return instance;
		} catch (error) {
			const cleanups = [issuer.stop()];

			if (cleanupWorker !== undefined) {
				cleanups.push(cleanupWorker.dispose());
			}

			if (httpServer?.listening === true) {
				cleanups.push(closeServer(httpServer));
			}

			const results = await Promise.allSettled(cleanups);
			const cleanupErrors = results.flatMap((result): unknown[] =>
				result.status === 'rejected' ? [result.reason] : []
			);
			throw new CupboardTestServerStartError(stage, error, cleanupErrors);
		}
	}

	private s3: Promise<FakeS3> | undefined;
	readonly #worker: Miniflare;
	readonly #bindings: WorkerBindings;
	readonly #server: Server;
	readonly #commitCounters: CommitSessionCounters;
	public readonly url: URL;
	public readonly issuer: StubOidcIssuer;
	public readonly requests: readonly {
		method: string;
		path: string;
		status: number;
	}[];

	private constructor(
		url: URL,
		issuer: StubOidcIssuer,
		worker: Miniflare,
		bindings: WorkerBindings,
		server: Server,
		commitCounters: CommitSessionCounters,
		requests: readonly {
			method: string;
			path: string;
			status: number;
		}[]
	) {
		this.url = url;
		this.issuer = issuer;
		this.requests = requests;
		this.#worker = worker;
		this.#bindings = bindings;
		this.#server = server;
		this.#commitCounters = commitCounters;
	}

	private objectStore(): Promise<FakeS3> {
		this.s3 ??= FakeS3.start({
			onObject: (key, bytes) => this.stageObject(key, bytes)
		});

		return this.s3;
	}

	// Mints a control admin token at the bare-host `/token`, the control issuer,
	// exchanging the harness admin's external subject token.
	private async exchangeControlAdminToken(): Promise<string> {
		const bound = await signBound(
			this.issuer,
			{ aud: signupAudience, sub: harnessAdminSubject },
			this.url
		);
		const body = new URLSearchParams({
			grant_type: tokenExchangeGrantType,
			subject_token: bound.token,
			subject_token_type: subjectTokenTypeIdToken,
			...bound.form
		});
		const response = await fetch(new URL('/token', this.url), {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: body.toString()
		});

		if (!response.ok) {
			throw new TokenExchangeFailedError(
				response.status,
				await response.text()
			);
		}

		const payload = tokenResponseSchema.parse(await response.json());

		return payload.access_token;
	}

	private async createTenant(
		adminToken: string,
		id: TenantId,
		spec: TenantProvisionSpec
	): Promise<void> {
		const body = {
			id,
			defaultCacheAccess: spec.defaultCacheAccess,
			ownerIssuer: this.issuer.issuer,
			ownerSubject,
			ownerAudience
		};
		const response = await fetch(new URL('/control/tenants', this.url), {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				authorization: `Bearer ${adminToken}`
			},
			body: JSON.stringify(body)
		});

		if (!response.ok) {
			throw new TenantProvisionFailedError(
				response.status,
				await response.text()
			);
		}
	}

	/**
	What the commit sessions have done so far. A test that spans one run reads
	this before and after it and compares, since the counts are the server's
	and outlive any one run.
	*/
	get commitSessions(): CommitSessionObservations {
		return {
			upgrades: this.#commitCounters.upgrades,
			creditFrames: this.#commitCounters.creditFrames,
			queuedFrames: this.#commitCounters.queuedFrames,
			abandonedUpgrades: this.#commitCounters.abandonedUpgrades
		};
	}

	/**
	The fixture tenant's base URL: the `/t/<tenant>/` prefix every tenant route
	(token exchange, uploads, narinfo and NAR reads) lives under. The bare
	{@link URL} is the deployment/control surface.
	*/
	get tenantUrl(): URL {
		return this.tenantUrlFor(fixtureTenant);
	}

	tenantUrlFor(tenant: TenantId): URL {
		return new URL(`/t/${tenant}`, this.url);
	}

	tenantPath(path: string): URL {
		const url = this.tenantUrl;
		url.pathname = `${url.pathname}${path}`;

		return url;
	}

	/**
	Sends a GET to the Worker through Miniflare, bypassing the loopback HTTP
	server. Miniflare's entry Worker forwards the request to the Worker over a
	service binding, and workerd writes the entry Worker's response to a socket.
	The response's `content-length` and `transfer-encoding` are therefore the
	framing that workerd chose for the entry Worker's response.
	*/
	dispatchGet(url: URL): Promise<MiniflareResponse> {
		return this.#worker.dispatchFetch(url.href);
	}

	/**
	Passes a GitHub webhook message to the fixture tenant's consumer and
	returns its result once processing finishes.
	*/
	processGithubWebhookDelivery(message: unknown): Promise<unknown> {
		return this.#bindings.processGithubWebhookDelivery(fixtureTenant, message);
	}

	/**
	Returns the body of the next message that the server sent to the
	maintenance queue, waiting until the queue delivers it. Start the server
	with `isMaintenanceQueueCaptured`.
	*/
	nextMaintenanceQueueMessage(): Promise<unknown> {
		return this.#bindings.nextMaintenanceQueueMessage();
	}

	withManualAlarms<T>(
		use: (runAlarmPass: () => Promise<void>) => Promise<T>
	): Promise<T> {
		return withManualAlarmControl(
			this.#bindings.manualAlarms(fixtureTenant),
			use
		);
	}

	isManualAlarmFenceOpen(): Promise<boolean> {
		return this.#bindings.manualAlarms(fixtureTenant).isManualAlarmFenceOpen();
	}

	/**
	Provisions the fixture tenant the way an operator would: it seeds the control
	trust policy, mints a control admin token, and creates the tenant through the
	control API, which configures its Durable Object and publishes the admission
	manifest. After this the fixture tenant serves and accepts writes.
	*/
	async provisionFixtureTenant(spec: TenantProvisionSpec): Promise<void> {
		await this.seedControlTrust({
			issuer: this.issuer.issuer,
			audience: signupAudience,
			claims: { sub: harnessAdminSubject }
		});

		const adminToken = await this.exchangeControlAdminToken();
		const instanceResponse = await fetch(
			new URL('/control/instance', this.url),
			{
				method: 'PUT',
				headers: {
					'content-type': 'application/json',
					authorization: `Bearer ${adminToken}`
				},
				body: JSON.stringify({ name: 'cupboard-e2e' })
			}
		);

		if (!instanceResponse.ok) {
			throw new InstanceInitialisationFailedError(
				instanceResponse.status,
				await instanceResponse.text()
			);
		}

		await this.createTenant(adminToken, fixtureTenant, spec);
	}

	/**
	Provisions another tenant beside the fixture tenant, with the same owner.
	The fixture tenant must already be provisioned, because that seeds the
	control trust policy and initialises the instance.
	*/
	async provisionTenant(
		id: TenantId,
		spec: TenantProvisionSpec
	): Promise<void> {
		await this.createTenant(await this.exchangeControlAdminToken(), id, spec);
	}

	/**
	Builds the push client an e2e test drives. Negotiation, commit and
	retention speak to the running worker. Miniflare does not serve
	Cloudflare's S3 endpoint, so the CLI's uploader sends each NAR to a
	loopback S3 endpoint, which writes the completed object into the bound R2
	bucket that the worker verifies against. Other objects, such as
	attestation bundles, are written into the bucket directly.
	*/
	pushClient(
		credential: AccessCredential,
		options: { readonly cache?: CacheScope } = {}
	): PushClient {
		const base = pushClientFor(this.tenantUrl, credential, {
			cache: options.cache ?? { kind: 'default' }
		});

		return {
			...base,
			uploadNar: async (r2Key, body) =>
				this.stageObject(r2Key, await collectStreamBytes(body)),
			uploadCompressedNar: async (r2Key, source, narSize, observer) => {
				const s3 = await this.objectStore();

				return r2BlobUploader({
					endpoint: s3.endpoint,
					bucket: r2Credentials.bucketName,
					provider: () => Promise.resolve(stagingCredential)
				}).uploadNar(r2Key, source, narSize, observer);
			}
		};
	}

	async stageObject(r2Key: string, bytes: Uint8Array): Promise<void> {
		await this.#bindings.bucket().put(r2Key, bytes, {
			sha256: createHash('sha256').update(bytes).digest('hex')
		});
	}

	async ownerAdminToken(tenant: TenantId = fixtureTenant): Promise<string> {
		const bound = await signBound(
			this.issuer,
			{ aud: ownerAudience, sub: ownerSubject },
			this.tenantUrlFor(tenant)
		);

		return this.exchangeIdToken(bound.token, undefined, bound.form, tenant);
	}

	/**
	Exchanges an issuer-signed id_token for a cupboard access token via
	`/token`. A claim-bound (CI) rule must name the `authorizationDetails` it
	wants; the interactive owner may omit them and receive its wildcard.
	`binding` is the binding parameters of a nonce-bound token, from
	`signBound`. A token whose audience is the tenant URL needs none.
	*/
	async exchangeIdToken(
		idToken: string,
		authorizationDetails?: unknown,
		binding: Readonly<Record<string, string>> = {},
		tenant: TenantId = fixtureTenant
	): Promise<string> {
		const body = new URLSearchParams({
			grant_type: tokenExchangeGrantType,
			subject_token: idToken,
			subject_token_type: subjectTokenTypeIdToken,
			...(authorizationDetails !== undefined && {
				authorization_details: JSON.stringify(authorizationDetails)
			}),
			...binding
		});
		const response = await fetch(new URL(`/t/${tenant}/token`, this.url), {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: body.toString()
		});

		if (!response.ok) {
			throw new TokenExchangeFailedError(
				response.status,
				await response.text()
			);
		}

		const payload = tokenResponseSchema.parse(await response.json());

		return payload.access_token;
	}

	/**
	Seeds a control trust rule directly in D1, standing in for the gated
	first-signup claim that will seed it. A pinned `sub` goes in `claims`.
	*/
	async seedControlTrust(rule: {
		readonly issuer: string;
		readonly audience: string;
		readonly claims?: Readonly<Record<string, string>>;
	}): Promise<void> {
		const now = new Date();

		await this.#bindings
			.database('CONTROL_DB')
			.prepare(
				'INSERT INTO control_trust (id, issuer, audience, claims_json, created_at) VALUES (?, ?, ?, ?, ?)'
			)
			.bind(
				crypto.randomUUID(),
				rule.issuer,
				rule.audience,
				JSON.stringify(rule.claims ?? {}),
				now.toISOString()
			)
			.run();
	}

	async stop(): Promise<void> {
		await Promise.all([
			closeServer(this.#server),
			this.#worker.dispose(),
			this.issuer.stop(),
			stopObjectStore(this.s3)
		]);
	}
}

export class TokenExchangeFailedError extends Error {
	public readonly status: number;
	public readonly body: string;
	constructor(status: number, body: string) {
		super(`Token exchange failed with ${String(status)}: ${body}`);
		this.status = status;
		this.body = body;
		this.name = 'TokenExchangeFailedError';
	}
}

export class TenantProvisionFailedError extends Error {
	public readonly status: number;
	public readonly body: string;
	constructor(status: number, body: string) {
		super(`Tenant provisioning failed with ${String(status)}: ${body}`);
		this.status = status;
		this.body = body;
		this.name = 'TenantProvisionFailedError';
	}
}

class InstanceInitialisationFailedError extends Error {
	public readonly status: number;
	public readonly body: string;
	constructor(status: number, body: string) {
		super(`Instance initialisation failed with ${String(status)}: ${body}`);
		this.status = status;
		this.body = body;
		this.name = 'InstanceInitialisationFailedError';
	}
}

async function stopObjectStore(s3: Promise<FakeS3> | undefined): Promise<void> {
	if (s3 === undefined) {
		return;
	}

	const started = await s3;
	await started.stop();
}

// The loopback S3 endpoint ignores signatures, so the uploader signs with a
// fixed credential.
const stagingCredential = pushCredentialSchema.parse({
	pushId: 'e2e-staging',
	accessKeyId: 'e2e-staging',
	secretAccessKey: 'e2e-staging',
	sessionToken: 'e2e-staging',
	endpoint: 'http://127.0.0.1',
	bucket: r2Credentials.bucketName,
	expiresAt: '2099-01-01T00:00:00.000Z'
});

async function collectStreamBytes(
	stream: ReadableStream<Uint8Array>
): Promise<Uint8Array> {
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

function byCodeUnit(a: string, b: string): number {
	if (a < b) {
		return -1;
	}

	if (a > b) {
		return 1;
	}

	return 0;
}

// Applies the D1 migrations the way `wrangler d1 migrations apply` would for a
// deployment, so the e2e worker starts with the shared-blob schema in place.
// drizzle names migrations with a zero-padded numeric prefix, so filename order
// is apply order; statements within a file are split on its breakpoint marker.
async function applyD1Migrations(
	d1: TestD1Database,
	spec: {
		readonly directory: string;
		readonly phase: 'expand' | 'contract' | 'all';
	}
): Promise<void> {
	const directory = path.join(root, 'packages/server', spec.directory);
	const files = readdirSync(directory)
		.filter(
			(name) =>
				name.endsWith('.sql') &&
				(spec.phase === 'all' ||
					(spec.phase === 'contract') ===
						(name === '0042_control_database_contract.sql'))
		)
		.toSorted(byCodeUnit);

	const statements = files.flatMap((file) =>
		readFileSync(path.join(directory, file), 'utf8')
			.split('--> statement-breakpoint')
			.map((statement) => statement.trim())
			.filter((statement) => statement.length > 0)
			.map((sql) => ({ sql, params: [] }))
	);

	await d1.run(statements);
}

// Bundles both Worker scripts into standalone modules. The e2e tenant entrypoint
// differs only in treating cache-tag purges as delivered because Miniflare does
// not implement the Worker cache purge API. The two-worker layout and the
// cross-script Durable Object binding otherwise match production.
export async function buildTestWorkerBundle(
	checkoutRoot: string,
	directory: string
): Promise<TestWorkerBundle> {
	const outputDirectory = path.join(directory, 'worker-bundle');

	await bundleEntry(
		checkoutRoot,
		outputDirectory,
		'packages/server/src/worker.ts',
		'worker',
		true
	);
	await bundleEntry(
		checkoutRoot,
		outputDirectory,
		'packages/server/src/test-worker.ts',
		'tenant',
		false
	);

	return {
		directory: outputDirectory,
		controlEntrypoint: 'worker.mjs',
		tenantEntrypoint: 'tenant.mjs'
	};
}

async function bundleEntry(
	checkoutRoot: string,
	outputDirectory: string,
	entry: string,
	name: string,
	shouldEmptyOutDirectory: boolean
): Promise<void> {
	await build({
		build: {
			emptyOutDir: shouldEmptyOutDirectory,
			lib: {
				entry: path.join(checkoutRoot, entry),
				fileName: name,
				formats: ['es']
			},
			minify: false,
			outDir: outputDirectory,
			rolldownOptions: {
				// Leave `node:*` to workerd's `nodejs_compat` runtime, as
				// `wrangler deploy` does. The polyfilled `node:zlib` lacks the
				// native zstd the verifier needs.
				external: ['cloudflare:workers', /^node:/],
				output: {
					entryFileNames: `${name}.mjs`
				}
			},
			target: 'es2023'
		},
		configFile: false,
		logLevel: 'silent',
		plugins: [sqlTextPlugin()],
		root: checkoutRoot
	});
}

function sqlTextPlugin(): Plugin {
	return {
		name: 'cupboard-sql-text',
		transform(source, id) {
			if (!id.endsWith('.sql')) {
				return;
			}

			return {
				code: `export default ${JSON.stringify(source)};`
			};
		}
	};
}

async function forwardToWorker(
	worker: Miniflare,
	request: IncomingMessage,
	response: ServerResponse
): Promise<void> {
	try {
		type MiniflareRequestInit = NonNullable<
			Parameters<Miniflare['dispatchFetch']>[1]
		>;
		const body = await requestBody(request);
		const init: MiniflareRequestInit = {
			headers: requestHeaders(request),
			method: request.method ?? 'GET',
			...(body !== undefined && { body })
		};

		const requestUrl = new URL(request.url ?? '/', localOrigin(request));
		const workerResponse = await worker.dispatchFetch(requestUrl.href, init);
		const bytes = new Uint8Array(await workerResponse.arrayBuffer());

		response.writeHead(
			workerResponse.status,
			Object.fromEntries(workerResponse.headers)
		);
		response.end(bytes);
	} catch (error) {
		response.writeHead(500, {
			'content-type': 'text/plain; charset=utf-8'
		});
		response.end(`${error instanceof Error ? error.message : String(error)}\n`);
	}
}

type MiniflareResponse = Awaited<ReturnType<Miniflare['dispatchFetch']>>;
type WorkerSocket = NonNullable<MiniflareResponse['webSocket']>;

// The worker's 101 carries the capability headers a client reads to learn what
// this connection offers, the commit credit grant among them. ws completes the
// client handshake with headers of its own, so the worker's must be carried
// across the bridge explicitly. Without them the two ends negotiate different
// protocols: the worker reads the client's declaration from the request, which
// crosses the bridge intact, while the client finds no offer in the response
// and falls back.
const upgradeResponseHeaders = new WeakMap<
	IncomingMessage,
	readonly string[]
>();

function forwardWorkerUpgradeHeaders(
	headers: string[],
	request: IncomingMessage
): void {
	const workerHeaders = upgradeResponseHeaders.get(request);

	if (workerHeaders !== undefined) {
		headers.push(...workerHeaders);
	}
}

function capabilityHeaderLines(
	headers: Awaited<ReturnType<Miniflare['dispatchFetch']>>['headers']
): readonly string[] {
	const lines: string[] = [];

	headers.forEach((value, name) => {
		if (name.startsWith('x-cupboard-')) {
			lines.push(`${name}: ${value}`);
		}
	});

	return lines;
}

// Dispatch the authenticated upgrade through Miniflare. Accepted connections
// relay frames in both directions; refused upgrades preserve the HTTP status,
// headers, and body.
async function forwardUpgradeToWorker(
	worker: Miniflare,
	upgrades: WebSocketServer,
	request: IncomingMessage,
	socket: Duplex,
	head: Buffer,
	counters: CommitSessionCounters
): Promise<void> {
	try {
		const requestUrl = new URL(request.url ?? '/', localOrigin(request));
		const response = await worker.dispatchFetch(requestUrl.href, {
			headers: requestHeaders(request),
			method: 'GET'
		});
		const workerSocket = response.webSocket;

		if (workerSocket === null) {
			await refuseUpgrade(socket, response);

			return;
		}

		const isCommitUpgrade = requestUrl.pathname.endsWith('/commit');
		workerSocket.accept();
		upgradeResponseHeaders.set(
			request,
			capabilityHeaderLines(response.headers)
		);

		upgrades.handleUpgrade(request, socket, head, (client) => {
			if (isCommitUpgrade) {
				counters.upgrades += 1;
			}

			relaySockets(client, workerSocket, counters);
		});

		// Dispatching to the worker is asynchronous, so a client that opens a
		// session and finishes with it at once can be gone by the time the worker
		// answers. `ws` abandons the handshake for a socket it can no longer write
		// to, and it does so without calling back: what it leaves behind is a
		// destroyed socket, where a handshake it completed leaves one it writes
		// frames over. Without this, the worker socket accepted above would stay
		// open with nothing on the other end of it, holding whatever its upgrade
		// granted until the server's own idle close.
		if (socket.writable) {
			return;
		}

		counters.abandonedUpgrades += 1;
		workerSocket.close();
		counters.onAbandonedUpgrade?.();
	} catch (error) {
		socket.destroy(error instanceof Error ? error : new Error(String(error)));
	}
}

function relaySockets(
	client: WebSocket,
	workerSocket: WorkerSocket,
	counters: CommitSessionCounters
): void {
	client.on('message', (data, isBinary) => {
		const bytes = rawDataBytes(data);
		workerSocket.send(
			isBinary ? new Uint8Array(bytes) : bytes.toString('utf8')
		);
	});
	client.on('close', () => {
		workerSocket.close();
	});
	client.on('error', () => {
		workerSocket.close();
	});

	workerSocket.addEventListener('message', (event) => {
		if (typeof event.data === 'string') {
			countWorkerFrame(counters, event.data);
		}

		client.send(event.data);
	});
	workerSocket.addEventListener('close', (event) => {
		// `ws` only accepts codes a close frame may carry; anything else (1005
		// "no status", 1006 "abnormal") closes with the default.
		if (event.code === 1000 || (event.code >= 3000 && event.code <= 4999)) {
			client.close(event.code, event.reason);

			return;
		}

		client.close();
	});
	workerSocket.addEventListener('error', () => {
		client.close();
	});
}

function rawDataBytes(data: RawData): Buffer {
	if (Array.isArray(data)) {
		return Buffer.concat(data);
	}

	if (data instanceof ArrayBuffer) {
		return Buffer.from(data);
	}

	return data;
}

async function refuseUpgrade(
	socket: Duplex,
	response: MiniflareResponse
): Promise<void> {
	const body = Buffer.from(await response.arrayBuffer());
	const lines = [
		`HTTP/1.1 ${String(response.status)} ${STATUS_CODES[response.status] ?? ''}`,
		'connection: close',
		`content-length: ${String(body.byteLength)}`
	];

	for (const [name, value] of response.headers) {
		if (['connection', 'content-length', 'transfer-encoding'].includes(name)) {
			continue;
		}

		lines.push(`${name}: ${value}`);
	}

	socket.write(`${lines.join('\r\n')}\r\n\r\n`);
	socket.write(body);
	socket.end();
}

function listen(server: Server): Promise<URL> {
	return new Promise((resolve, reject) => {
		const onError = (error: Error): void => {
			reject(error);
		};

		server.once('error', onError);
		server.listen(0, '127.0.0.1', () => {
			server.removeListener('error', onError);
			const address = server.address();

			if (typeof address === 'object' && address !== null) {
				resolve(localUrl(address));
				return;
			}

			reject(new LocalServerAddressUnavailableError());
		});
	});
}

function closeServer(server: Server): Promise<void> {
	return new Promise((resolve, reject) => {
		server.close((error) => {
			if (error !== undefined) {
				reject(error);
				return;
			}

			resolve();
		});
	});
}

function localUrl(address: AddressInfo): URL {
	const url = new URL(`http://${address.address}:${String(address.port)}`);

	if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') {
		return url;
	}

	throw new InvalidLocalUrlError(url);
}

async function requestBody(
	request: IncomingMessage
): Promise<Uint8Array | undefined> {
	if (request.method === 'GET' || request.method === 'HEAD') {
		return undefined;
	}

	return new Promise((resolve, reject) => {
		const chunks: Uint8Array[] = [];

		request.on('data', (chunk: Buffer | string) => {
			chunks.push(requestChunkBytes(chunk));
		});

		request.once('error', reject);
		request.once('end', () => {
			resolve(Buffer.concat(chunks));
		});
	});
}

function requestChunkBytes(chunk: Buffer | string): Uint8Array {
	if (Buffer.isBuffer(chunk)) {
		return chunk;
	}

	return Buffer.from(chunk);
}

function requestHeaders(request: IncomingMessage): [string, string][] {
	const headers: [string, string][] = [];

	for (const [name, value] of Object.entries(request.headers)) {
		if (value === undefined) {
			continue;
		}

		if (Array.isArray(value)) {
			for (const item of value) {
				headers.push([name, item]);
			}
			continue;
		}

		headers.push([name, value]);
	}

	return headers;
}

function localOrigin(request: IncomingMessage): string {
	const host = request.headers.host ?? '127.0.0.1';

	return `http://${host}`;
}

class LocalServerAddressUnavailableError extends Error {
	constructor() {
		super('Could not determine local server address');
		this.name = 'LocalServerAddressUnavailableError';
	}
}

class InvalidLocalUrlError extends Error {
	public readonly url: URL;
	constructor(url: URL) {
		super(`Invalid local server URL: ${url.href}`);
		this.url = url;
		this.name = 'InvalidLocalUrlError';
	}
}
