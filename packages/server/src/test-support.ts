import { type Logger, rootLogger } from '@cupboard/logger';
import { atWarningOrAbove, startCapture } from '@cupboard/logger/testing';
import { bytesToHex } from '@cupboard/nix-store/encoding';
import { NixSha256Hash } from '@cupboard/nix-store/hash';
import { NarInfo } from '@cupboard/nix-store/narinfo';
import { NixPublicKey } from '@cupboard/nix-store/public-key';
import {
	type AuthKeyId,
	authKeyIdSchema,
	type CacheAccessMode,
	type CacheGeneration,
	cacheGenerationSchema,
	cacheNameSchema,
	cachePrioritySchema,
	type CacheScope,
	narInfoGenerationSchema,
	nixKeyNameSchema,
	nixSha256HashSchema,
	type NixSha256HashString,
	predicateTypeSchema,
	type Sha256HexDigest,
	sha256HexDigestSchema,
	type SigningKeyId,
	type StorePathHash,
	storePathHashSchema,
	type TenantId,
	tenantIdSchema,
	ttlSecondsSchema
} from '@cupboard/nix-store/scalars';
import { NixSignature } from '@cupboard/nix-store/signature';
import { byCodeUnit } from '@cupboard/nix-store/store-path';
import { zstdCompressionStream } from '@cupboard/nix-store/zstd';
import {
	accessKeyIdSchema,
	type BearerAccessKeyCreateResponse
} from '@cupboard/protocol/access-keys';
import { buildInputsCapability } from '@cupboard/protocol/build-inputs';
import {
	type TransitionId,
	type TransitionState
} from '@cupboard/protocol/deployment';
import {
	type AuthorizationDetails,
	authorizationDetailsSchema,
	type PermittedGrant
} from '@cupboard/protocol/grants';
import { instanceNameSchema } from '@cupboard/protocol/instance';
import {
	oidcAudienceSchema,
	type OidcIssuer,
	oidcIssuerSchema,
	oidcSubjectSchema,
	type TrustRuleId,
	trustRuleIdSchema
} from '@cupboard/protocol/oidc';
import { type VerifiedOidcClaims } from '@cupboard/protocol/oidc-trust-match';
import type {
	RootListResponseInput,
	RootRemoveResponseInput,
	RootSetBodyInput,
	RootSetResponseInput
} from '@cupboard/protocol/retention';
import {
	gcResponseSchema,
	rootListResponseSchema,
	rootRemoveResponseSchema,
	rootSetResponseSchema,
	rootTargetsPageSchema
} from '@cupboard/protocol/retention';
import { type IsoTimestamp, isoTimestamp } from '@cupboard/protocol/scalars';
import { type RefreshSessionId } from '@cupboard/protocol/sessions';
import {
	acceptCapabilitiesHeader,
	commitAcceptCapabilitiesHeader,
	commitBatchCapability,
	commitCapabilitiesHeader,
	commitCreditCapability,
	type CommitResponseInput,
	type CommitSessionFrame,
	commitSessionFrameSchema,
	type CommitSessionRequestInput,
	type DeletePathResponseInput,
	pathDeletionResponseSchema,
	type PushId,
	type StatsResponseInput,
	type UploadActionDecision,
	uploadActionDecisionSchema,
	type UploadCommitDecision,
	uploadCommitDecisionSchema,
	uploadDecisionSchema,
	uploadGraceFactsCapability,
	type UploadId,
	uploadIdSchema,
	type UploadNegotiateResponseInput,
	uploadNegotiateResponseSchema,
	type UploadPathMetadata,
	type UploadPathMetadataFields,
	uploadPathMetadataSchema,
	type UploadStatusResponseInput,
	uploadStatusResponseSchema
} from '@cupboard/protocol/upload';
import { withCleanup } from '@cupboard/shared/cleanup';
import { chunk } from '@cupboard/shared/collections';
import {
	abortAllDurableObjects,
	createExecutionContext,
	runInDurableObject,
	waitOnExecutionContext
} from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { and, count, eq, isNull, sql } from 'drizzle-orm';
import { drizzle as drizzleD1, type DrizzleD1Database } from 'drizzle-orm/d1';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { StatusCodes } from 'http-status-codes';
import { expect, onTestFinished, vi } from 'vitest';
import { z } from 'zod';

import migrations from '../drizzle/migrations.js';

import {
	abandonAlarmHandlers,
	abandonAllAlarmHandlers,
	closeAlarmFence,
	drainAlarms,
	openAlarmFence,
	runningAlarmHandlersOf,
	stopAlarms
} from './alarm-fence.test-support.ts';
import {
	type AccessIdentityKeyContext,
	SealedAccessIdentity
} from './auth/access-identity.ts';
import { issueAccessJwt, issueTenantAccessJwt } from './auth/auth.ts';
import { recordedOidcIdentity } from './auth/oidc-identity.ts';
import { NarReadBufferPool } from './blob/nar-read-buffers.ts';
import { type NarVerification } from './blob/nar-verify.ts';
import { queueObjectDeletion } from './blob/object-incarnation.ts';
import { pushIdSigningKey } from './blob/push-credential.ts';
import {
	issuePushId,
	issueV2PushId,
	pushIdNonceSchema,
	pushIdSigningKeySchema
} from './blob/push-id.ts';
import {
	activeControlKey,
	ensureControlKey
} from './control/control-key-store.ts';
import {
	invalidateTenantRow,
	refreshTenantMembership
} from './control/tenant-membership.ts';
import { testControlDatabase } from './control-database.test-support.ts';
import { generateSigningKey, parseJwk, sha256Hex } from './crypto/crypto.ts';
import { recordD1Statements } from './d1-statements.test-support.ts';
import { fakeD1Database } from './d1-test-double.ts';
import {
	cacheIdentityColumns,
	cacheIdSchema,
	cacheScopeFromRow,
	type ResolvedCache
} from './db/cache.ts';
import * as d1Schema from './db/d1-schema.ts';
import {
	blobReference,
	blobState,
	controlTrust,
	tenantBlob
} from './db/d1-schema.ts';
import {
	accessKeys,
	authKeys,
	generationSeq,
	narInfoDeletions,
	narInfos,
	oidcTrust,
	pendingAttestations,
	pendingUploads,
	signingKeys
} from './db/schema.ts';
import { type DescribeWebhookKey } from './do/access-key-store.ts';
import { maintenanceRetryPrefix } from './do/alarm.ts';
import { AttestationCasService } from './do/attestation-cas-service.ts';
import {
	AttestationsService,
	listGenerationMetadataKey
} from './do/attestations-service.ts';
import {
	fencedBlobStateDeletion,
	fencedCasObjectDeletion,
	type ObjectReaperPhase
} from './do/blob-reaper-service.ts';
import { CacheRegistrationService } from './do/cache-registration-service.ts';
import { CommitPipelineService } from './do/commit-pipeline-service.ts';
import type { ServerContext } from './do/context.ts';
import type { GarbageCollectionService } from './do/garbage-collection-service.ts';
import { jsonRowList, jsonValueLists } from './do/json-list.ts';
import { MaintenanceEligibilityService } from './do/maintenance-eligibility-service.ts';
import { applyMigrations, migrationsThrough } from './do/migrate.ts';
import { NarInfoObjectsService } from './do/narinfo-objects-service.ts';
import { withRowBudget } from './do/row-budget.ts';
import type { CupboardServer } from './do/server.ts';
import { withSubrequestSlice } from './do/subrequest-slice.ts';
import type { UploadStateService } from './do/upload-state-service.ts';
import type { VerificationService } from './do/verification-service.ts';
import {
	attestationListObjectKey,
	attestationStagingObjectKey,
	blobReaperBatchSize,
	blobReaperGraceMs,
	casObjectKey,
	internalOrigin,
	maxVerificationRpcRows,
	narInfoObjectKey,
	narObjectKey,
	type R2ObjectKey,
	stagingObjectKey
} from './http/http.ts';
import { tenantServer } from './routing/durable-object.ts';
import {
	runBlobReaper,
	runCasReaper,
	verifyTenant
} from './routing/scheduled.ts';
import { fixtureTenant } from './routing/tenant-routing.test-support.ts';
import { isDurableObjectReset } from './runtime-fault.ts';
import worker from './worker.ts';

export { testControlDatabase } from './control-database.test-support.ts';
export { fakeD1Database } from './d1-test-double.ts';

// The control-plane bindings live only on the public `cupboard` Worker in
// production, never on the `cupboard-tenant` script the Durable Object runs in. The
// test harness mirrors that: these are absent from the Durable Object's env (the
// pool binds the tenant config) and are supplied only to the control handler when
// a test drives a bare-host control route.
export const testControlEnv = {
	CONTROL_DB: testControlDatabase(),
	CONTROL_KEY_WRAP_SECRET: 'AAcOFRwjKjE4P0ZNVFtiaXB3foWMk5qhqK+2vcTL0tk=',
	CUPBOARD_CONTROL_AUDIENCE: 'cupboard-control'
} as const;

// A real zstd frame: it decompresses to a 1234-byte payload (the bytes
// `i % 256`), so the server's verify-before-serve decompress-and-rehash accepts
// it. `narHash`/`fileHash` are that payload's and this frame's Nix SHA-256s.
export const narBytes = new Uint8Array([
	40, 181, 47, 253, 96, 210, 3, 85, 8, 0, 4, 16, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9,
	10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28,
	29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
	48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66,
	67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85,
	86, 87, 88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101, 102, 103,
	104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118,
	119, 120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132, 133,
	134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146, 147, 148,
	149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163,
	164, 165, 166, 167, 168, 169, 170, 171, 172, 173, 174, 175, 176, 177, 178,
	179, 180, 181, 182, 183, 184, 185, 186, 187, 188, 189, 190, 191, 192, 193,
	194, 195, 196, 197, 198, 199, 200, 201, 202, 203, 204, 205, 206, 207, 208,
	209, 210, 211, 212, 213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223,
	224, 225, 226, 227, 228, 229, 230, 231, 232, 233, 234, 235, 236, 237, 238,
	239, 240, 241, 242, 243, 244, 245, 246, 247, 248, 249, 250, 251, 252, 253,
	254, 255, 1, 0, 0, 207, 7, 170, 53, 5
]);
export const narHash = nixSha256HashSchema.parse(
	'sha256:1qjpr1bqmj286dkawd7rrzplp9g0zdp50syslw15kg13pf2ra347'
);
export const fileHash = NixSha256Hash.parse(
	'sha256:0wzw5pz9bciz84825admrb4b848maxa2fh1isbsw4547mvra9czv'
);
export const testBase = new Date('2026-01-01T00:00:00.000Z');

// The owner identity the fixture tenant is provisioned with, matching the
// triple the admin-token and trust-rule tests issue their subject tokens for.
export const fixtureOwner = {
	issuer: oidcIssuerSchema.parse('https://accounts.google.com'),
	subject: oidcSubjectSchema.parse('owner-subject'),
	audience: oidcAudienceSchema.parse('client-id.apps.googleusercontent.com')
} as const;

// The owner triple for a tenant provisioned without an owner: every field is
// empty, so no owner rule is seeded.
const emptyOwner = {
	ownerIssuer: oidcIssuerSchema.parse(''),
	ownerSubject: oidcSubjectSchema.parse(''),
	ownerAudience: oidcAudienceSchema.parse('')
} as const;

const testRunId = crypto.randomUUID();

const harness = {
	origin: 'https://cupboard.test',
	server: tenantServer(env, tenantIdSchema.parse('initial')),
	serverName: 'initial',
	serversUsed: new Map<string, DurableObjectStub<CupboardServer>>(),
	nextTestServerId: 0,
	nextProvisionConfigVersion: 1
};

export type UploadDecision = z.output<typeof uploadDecisionSchema>;

export interface GcResult {
	readonly ok: true;
	readonly pendingUploadsDeleted: number;
	readonly pendingAttestationsDeleted: number;
	readonly rootsExpired: number;
	readonly pathsCollected: number;
	readonly narInfosDeleted: number;
	readonly orphanStagingDeleted: number;
}

/**
Points the harness at a fresh, isolated Durable Object so each test starts
from empty state, and configures it as the fixture tenant. The origin and the
DO name share the same counter so the URL and the stub agree.

The Worker routes every fixture-tenant request to one Durable Object,
{@link fixtureWorkerServer}, and the pool keeps that object's storage between
tests. The object copies facts from D1, such as each cache's generation. The
shared setup clears D1 before every test, so state left in the object can
contradict D1. This function aborts the object, purges its storage and then
configures it. The abort discards the object's in-memory state and stops an
alarm handler that an earlier test left running. The runtime retries an
alarm handler that an abort interrupts, so the purge must come after the
abort. The purge then deletes the retry and any data that the handler
wrote.

This function also deletes every object in R2, after it has reset the
fixture tenant's object. It does not clear D1. After a second call in the
same test, D1 still has the rows that the test wrote before that call.
*/
export async function resetTestServer(): Promise<void> {
	const serverName = `test-${testRunId}-${String(harness.nextTestServerId)}`;
	harness.origin = `https://cupboard-${serverName}.test`;
	harness.serverName = serverName;
	harness.server = testServerFor(harness.serverName);
	harness.nextTestServerId += 1;

	const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
	await database.delete(d1Schema.instanceConfig).run();
	await database
		.insert(d1Schema.instanceConfig)
		.values({
			id: 'singleton',
			name: instanceNameSchema.parse('cupboard'),
			createdAt: isoTimestamp(testBase)
		})
		.run();
	await provisionFixtureTenant();
	await configureFixtureTenant(harness.server);
	await abortFixtureWorkerServer();
	await fixtureWorkerServer().purgeStorage();
	await configureFixtureTenant(fixtureWorkerServer());
	await clearBlobStorage();
}

/**
Resets the fixture tenant's object so that its next request runs in a new
instance. `evictDurableObject` and `abortAllDurableObjects` are unsuitable
here. Eviction rejects when the object is not running and waits for the
object's in-flight requests to drain. Aborting every object breaks every stub
created before the abort, including the stubs in a second copy of this module
that `vi.resetModules()` creates. `abort()` resets only this object, at once,
and rejects the call that made it with an error that has `durableObjectReset`
set.
*/
async function abortFixtureWorkerServer(): Promise<void> {
	try {
		await runInDurableObject(fixtureWorkerServer(), (_instance, state) => {
			abandonAlarmHandlers(state.id);
			state.abort('test server reset');
		});
	} catch (error) {
		if (!isDurableObjectReset(error)) {
			throw error;
		}
	}
}

/**
Resets in-memory Durable Objects and refreshes the harness's stubs while
preserving persisted storage.
*/
export async function restartTestServers(): Promise<void> {
	registerServer(harness.server);
	const serverIds = harness.serversUsed
		.values()
		.map((stub) => stub.id)
		.toArray();
	const currentId = harness.server.id;
	abandonAllAlarmHandlers();
	await abortAllDurableObjects();

	const namespace = env.CUPBOARD_DO as DurableObjectNamespace<CupboardServer>;
	harness.server = namespace.get(currentId);
	harness.serversUsed.clear();
	for (const id of serverIds) {
		registerServer(namespace.get(id));
	}
}

/**
Writes the fixture tenant's authoritative D1 row and default cache, then
refreshes the negative membership hints. Repeated calls can change the default
cache without resetting usage counters.
*/
export async function provisionFixtureTenant(
	options: {
		readonly defaultCacheAccess?: 'public' | 'private';
		readonly quotaBytes?: number;
	} = {}
): Promise<void> {
	const defaultCacheAccess = options.defaultCacheAccess ?? 'public';
	const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
	const now = isoTimestamp(testBase);

	await database
		.insert(d1Schema.tenant)
		.values({
			id: fixtureTenant,
			status: 'active',
			ownerIssuer: fixtureOwner.issuer,
			ownerSubject: fixtureOwner.subject,
			ownerAudience: fixtureOwner.audience,
			configVersion: 1,
			createdAt: now
		})
		.onConflictDoNothing()
		.run();

	await provisionD1Cache(database, fixtureTenant, defaultCacheAccess, now);

	// The usage row is created with the tenant; a later call (e.g. switching read
	// mode) updates only the quota, leaving the accumulated counters intact.
	await database
		.insert(d1Schema.tenantUsage)
		.values({
			tenant: fixtureTenant,
			bytes: 0,
			narinfos: 0,
			blobs: 0,
			quotaBytes: options.quotaBytes,
			updatedAt: now
		})
		.onConflictDoUpdate({
			target: d1Schema.tenantUsage.tenant,
			set: { quotaBytes: options.quotaBytes, updatedAt: now }
		})
		.run();

	await refreshTenantMembership(env);
	await invalidateTenantRow(fixtureTenant);
}

/**
Provisions a named tenant for a route-level test. Writes its D1 row,
optionally configures its Durable Object with its path-based issuer, and
seeds the membership filter and marker. Returns the tenant's issuer URL.
With `configure: false`, the route admits the slug but leaves its Durable
Object unconfigured.
*/
export async function provisionNamedTenant(
	name: string,
	options: {
		readonly defaultCacheAccess?: 'public' | 'private';
		configure?: boolean;
	} = {}
): Promise<OidcIssuer> {
	const id = tenantIdSchema.parse(name);
	const defaultCacheAccess = options.defaultCacheAccess ?? 'public';
	const issuer = oidcIssuerSchema.parse(`${harness.origin}/t/${id}`);
	const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });

	// The workers pool keeps a Durable Object warm across tests, so a fixed-name
	// tenant starts from empty private state before receiving this test's identity.
	harness.nextProvisionConfigVersion += 1;
	const configVersion = harness.nextProvisionConfigVersion;
	const stub = tenantServer(env, id);
	await stub.purgeStorage();

	await database
		.insert(d1Schema.tenant)
		.values({
			id,
			status: 'active',
			ownerIssuer: '',
			ownerSubject: '',
			ownerAudience: '',
			configVersion,
			createdAt: isoTimestamp(testBase)
		})
		.onConflictDoUpdate({
			target: d1Schema.tenant.id,
			set: {
				status: 'active',
				configVersion,
				cacheCatalogueVersion: sql`null`
			}
		})
		.run();

	await provisionD1Cache(
		database,
		id,
		defaultCacheAccess,
		isoTimestamp(testBase)
	);

	await database
		.insert(d1Schema.tenantUsage)
		.values({
			tenant: id,
			bytes: 0,
			narinfos: 0,
			blobs: 0,
			updatedAt: isoTimestamp(testBase)
		})
		.onConflictDoNothing()
		.run();

	if (options.configure !== false) {
		await stub.configure({
			tenant: id,
			issuer,
			audience: oidcAudienceSchema.parse(issuer),
			...emptyOwner,
			configVersion
		});
	}

	await refreshTenantMembership(env);
	await invalidateTenantRow(tenantIdSchema.parse(id));

	return issuer;
}

async function provisionD1Cache(
	database: DrizzleD1Database<typeof d1Schema>,
	tenant: TenantId,
	access: 'public' | 'private',
	updatedAt: IsoTimestamp
): Promise<void> {
	await database
		.insert(d1Schema.cacheLifecycle)
		.values({
			tenant,
			...cacheIdentityColumns({ kind: 'default' }),
			access,
			generation: cacheGenerationSchema.parse(1),
			updatedAt
		})
		.onConflictDoUpdate({
			target: d1Schema.cacheLifecycle.tenant,
			targetWhere: sql`${d1Schema.cacheLifecycle.cacheKind} = 'default'`,
			set: {
				access,
				deletedAt: sql`null`,
				updatedAt
			}
		})
		.run();
}

/**
Marks a provisioned tenant suspended, as the control plane does. Every
admission reads the updated D1 status. The invalidation call remains as a
deployment-compatibility boundary and is a no-op in current code.
*/
export async function suspendTenant(id: string): Promise<void> {
	const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });

	await database
		.update(d1Schema.tenant)
		.set({ status: 'suspended' })
		.where(eq(d1Schema.tenant.id, tenantIdSchema.parse(id)))
		.run();
	await invalidateTenantRow(tenantIdSchema.parse(id));
}

/**
Begins offboarding a provisioned tenant, as the control plane does. It updates
the authoritative D1 status and tells the Durable Object to stop
re-materialising its objects, so the cron can drain them. The invalidation
call is a no-op retained for deployments with the old row cache.
*/
export async function offboardTenant(id: string): Promise<void> {
	const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });

	await database
		.update(d1Schema.tenant)
		.set({ status: 'offboarding' })
		.where(eq(d1Schema.tenant.id, tenantIdSchema.parse(id)))
		.run();
	await invalidateTenantRow(tenantIdSchema.parse(id));
	await tenantServer(env, tenantIdSchema.parse(id)).beginOffboard();
}

/**
A tenant's registry row, for asserting the offboarding lifecycle.
*/
export async function tenantRow(id: string): Promise<
	| undefined
	| {
			status: string;
			readUser: string | undefined;
			readPasswordHash: string | undefined;
			readPasswordSalt: string | undefined;
	  }
> {
	const row = await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
		.select({
			status: d1Schema.tenant.status,
			readUser: d1Schema.tenant.readUser,
			readPasswordHash: d1Schema.tenant.readPasswordHash,
			readPasswordSalt: d1Schema.tenant.readPasswordSalt
		})
		.from(d1Schema.tenant)
		.where(eq(d1Schema.tenant.id, tenantIdSchema.parse(id)))
		.get();

	if (row === undefined) {
		return undefined;
	}

	// A cleared credential reads as undefined, so a test asserts the scrub without a
	// null literal.
	return {
		status: row.status,
		readUser: row.readUser ?? undefined,
		readPasswordHash: row.readPasswordHash ?? undefined,
		readPasswordSalt: row.readPasswordSalt ?? undefined
	};
}

/**
The R2 object keys under a tenant's namespace, sorted, for drain assertions.
*/
export async function tenantObjectKeys(id: string): Promise<string[]> {
	const listed = await env.BLOBS.list({ prefix: `t/${id}/` });

	return listed.objects.map((object) => object.key).toSorted(byCodeUnit);
}

/**
The origin the harness is currently targeting.
*/
export function currentOrigin(): string {
	return harness.origin;
}

// The issuer and audience the Durable Object is configured with and issues under in
// low-level tests. A fixed value, independent of the per-test origin, so a token
// stays valid when a test switches origin via useTestServer. Route-level behaviour
// (a provisioned tenant's path-based issuer) is proved separately. It is a
// canonical tenant URL, because the targets of a nonce-bound subject token must
// include the tenant's issuer.
export const tenantTestIssuer = 'https://cupboard.test/t/v1';

// Configures a Durable Object as the fixture tenant, the way provisioning would,
// with the fixed legacy issuer for low-level token round-trips.
async function configureFixtureTenant(
	stub: DurableObjectStub<CupboardServer>
): Promise<void> {
	const issuer = tenantTestIssuer;

	await stub.configure({
		tenant: fixtureTenant,
		issuer: oidcIssuerSchema.parse(issuer),
		audience: oidcAudienceSchema.parse(issuer),
		ownerIssuer: fixtureOwner.issuer,
		ownerSubject: fixtureOwner.subject,
		ownerAudience: fixtureOwner.audience,
		configVersion: 1
	});
}

/**
Redirects the harness at a named server, e.g. for a test that needs a
distinct DO from the one {@link resetTestServer} assigned, configuring it.
*/
export async function useTestServer(name: string): Promise<void> {
	harness.origin = `https://cupboard-${name}.test`;
	harness.serverName = name;
	harness.server = testServerFor(name);

	await provisionFixtureTenant();
	await configureFixtureTenant(harness.server);
}

/**
Returns the stub for a named tenant's Durable Object and registers the object
with the harness. The shared `afterEach` stops the object's alarms and audits
it for stalled maintenance passes.
*/
export function testServerFor(name: string): DurableObjectStub<CupboardServer> {
	const stub = tenantServer(env, tenantIdSchema.parse(name));
	registerServer(stub);

	return stub;
}

function registerServer(stub: DurableObjectStub<CupboardServer>): void {
	harness.serversUsed.set(stub.id.toString(), stub);
}

/**
The Durable Object stub the harness is currently targeting.
*/
export function currentServer(): DurableObjectStub<CupboardServer> {
	return harness.server;
}

/**
Returns the Durable Object's own garbage-collection service, which is a private
field of `CupboardServer`.
*/
export function garbageCollectionOf(
	instance: CupboardServer
): GarbageCollectionService {
	return (
		instance as unknown as { garbageCollection: GarbageCollectionService }
	).garbageCollection;
}

/**
Returns the Durable Object's own verification service, which is a private
field of `CupboardServer`.
*/
export function verificationOf(instance: CupboardServer): VerificationService {
	return (instance as unknown as { verification: VerificationService })
		.verification;
}

/**
Returns the Durable Object's own upload-state service, which is a private field
of `CupboardServer`. The verification service uses the same instance.
*/
export function uploadStateOf(instance: CupboardServer): UploadStateService {
	return (instance as unknown as { uploadState: UploadStateService })
		.uploadState;
}

/**
Returns the Durable Object's own commit pipeline, which is a private field of
`CupboardServer`. Session commits and verification use the same instance.
*/
export function commitPipelineOf(
	instance: CupboardServer
): CommitPipelineService {
	const pipeline: unknown = Reflect.get(instance, 'commitPipeline');
	if (!(pipeline instanceof CommitPipelineService)) {
		throw new TypeError('The test server has no commit pipeline.');
	}

	return pipeline;
}

/**
Identifies a fixture wait whose operation finished first, so the awaited
point can no longer be reached.
*/
export class FixtureOperationSettledError extends Error {
	public readonly awaited: string;
	constructor(awaited: string, options?: ErrorOptions) {
		super(`The operation finished before it reached ${awaited}.`, options);
		this.awaited = awaited;
		this.name = 'FixtureOperationSettledError';
	}
}

/**
Waits until `reached` resolves while `operation` runs. Rejects with
{@link FixtureOperationSettledError} if `operation` finishes or fails first.
*/
export async function waitUntilReached(
	reached: Promise<unknown>,
	operation: Promise<unknown>,
	awaited: string
): Promise<void> {
	const settledFirst = async (): Promise<never> => {
		try {
			await operation;
		} catch (error) {
			throw new FixtureOperationSettledError(awaited, { cause: error });
		}

		throw new FixtureOperationSettledError(awaited);
	};

	await Promise.race([reached, settledFirst()]);
}

/**
Returns the current test server's subrequest allowance. The pool defaults
to Workers Free; `withDeployedSubrequestAllowance` can override that value.
*/
export function deployedSubrequestAllowance(): Promise<number> {
	return runInDurableObject(
		currentServer(),
		(instance) => instance.context.subrequestsPerInvocation
	);
}

/**
Runs `body` with the Durable Object's subrequest allowance replaced, and
restores the deployed allowance afterwards.

Maintenance page sizes and subsequent dispatches use the replacement. An
already open subrequest slice keeps its existing allowance. Tests can use
smaller pages to exercise continuation without production-sized fixtures.
*/
export async function withDeployedSubrequestAllowance<T>(
	context: ServerContext,
	subrequests: number,
	body: () => Promise<T>
): Promise<T> {
	const deployed = context.subrequestsPerInvocation;
	const set = (value: number): void => {
		Object.defineProperty(context, 'subrequestsPerInvocation', {
			configurable: true,
			value
		});
	};
	set(subrequests);

	try {
		return await body();
	} finally {
		set(deployed);
	}
}

/**
Claims an upload and records one owner-fenced verification verdict.
*/
export async function recordClaimedVerification(
	uploadId: UploadId,
	verification: NarVerification
): Promise<number> {
	const claim = await currentServer().claimVerificationBatch(
		maxVerificationRpcRows,
		Number.MAX_SAFE_INTEGER
	);

	return currentServer().recordVerifications(claim.owner, [
		{ uploadId, verdict: { kind: 'verified', verification } }
	]);
}

/**
Claims an upload and records that its staged object is missing.
*/
export async function recordClaimedMissingObject(
	uploadId: UploadId
): Promise<number> {
	const claim = await currentServer().claimVerificationBatch(
		maxVerificationRpcRows,
		Number.MAX_SAFE_INTEGER
	);

	return currentServer().recordVerifications(claim.owner, [
		{ uploadId, verdict: { kind: 'missing' } }
	]);
}

/**
Deletes the alarm of every server that the harness selected during the test
and of the fixture tenant's object. It does not stop the objects from arming
another alarm. A file that deletes alarms in its own `afterEach` calls this
function. The shared `afterEach` calls {@link finishTestServerLifecycle}
instead, which also stops alarms on objects that armed an alarm without the
harness.
*/
export async function clearAbandonedAlarms(): Promise<void> {
	for (const stub of testServersUsed()) {
		await runInDurableObject(stub, (_instance, state) =>
			state.storage.deleteAlarm()
		);
	}
}

/**
Thrown by the shared `afterEach` for a maintenance pass parked behind a
retry deadline the pinned test clock never reaches. A pass that reports a
stall is not run again before `now + noProgressRetryMs`; with `Date` pinned
that time never comes, so the pass is parked for the rest of the test.
*/
export class StalledMaintenancePassError extends Error {
	public readonly pass: string;
	public readonly waitMs: number;
	constructor(pass: string, waitMs: number) {
		super(
			`The ${pass} maintenance pass reported a stall and is parked for ${String(waitMs)}ms. The test clock does not advance, so the pass will not run again in this test.`
		);
		this.pass = pass;
		this.waitMs = waitMs;
		this.name = 'StalledMaintenancePassError';
	}
}

/**
Returns every maintenance pass parked behind a retry deadline the pinned
test clock cannot reach, and deletes those deadlines so they do not survive
into the next test.

The shared `afterEach` calls this and fails the test on the first pass it
finds. A test that means to leave a pass stalled calls this function itself
and asserts on the result. It covers every server selected by the harness
during the test and the fixture tenant's object.
*/
export async function takeStalledMaintenancePasses(): Promise<
	{ readonly pass: string; readonly waitMs: number }[]
> {
	return stalledMaintenancePassesFor(testServersUsed());
}

// `resetTestServer` aborts the fixture tenant's object, and a stub from before
// the abort no longer reaches it. Every call therefore creates a new stub for
// that object and leaves out the earlier ones, including any that
// `useTestServer` added.
function testServersUsed(): readonly DurableObjectStub<CupboardServer>[] {
	const fixture = fixtureWorkerServer();
	registerServer(harness.server);

	const others = harness.serversUsed
		.values()
		.filter((stub) => !stub.id.equals(fixture.id))
		.toArray();

	return [...others, fixture];
}

async function stalledMaintenancePassesFor(
	servers: readonly DurableObjectStub<CupboardServer>[]
): Promise<{ readonly pass: string; readonly waitMs: number }[]> {
	const now = Date.now();
	const stalled: { pass: string; waitMs: number }[] = [];

	for (const stub of servers) {
		const parked = await runInDurableObject(stub, async (_instance, state) => {
			const deadlines = await state.storage.list<number>({
				prefix: maintenanceRetryPrefix
			});
			const found: { pass: string; waitMs: number }[] = [];

			for (const [key, deadline] of deadlines) {
				if (deadline <= now) {
					continue;
				}

				found.push({
					pass: key.slice(maintenanceRetryPrefix.length),
					waitMs: deadline - now
				});
				await state.storage.delete(key);
			}

			return found;
		});

		stalled.push(...parked);
	}

	return stalled;
}

/**
Stops alarms on every Durable Object that armed an alarm during the test or
that the harness selected, and audits stalled maintenance on one snapshot of
the objects that the harness selected. Alarms stay stopped until the shared
`beforeEach` of the next test resumes them. The shared `afterEach` calls this
before the next test resets the registry.
*/
export async function finishTestServerLifecycle(): Promise<
	{ readonly pass: string; readonly waitMs: number }[]
> {
	const servers = testServersUsed();

	const stopped = stopAlarms(servers.map((stub) => stub.id));

	for (const id of stopped) {
		await runInDurableObject(env.CUPBOARD_DO.get(id), (_instance, state) =>
			state.storage.deleteAlarm()
		);
	}

	const stalled = await stalledMaintenancePassesFor(servers);
	harness.serversUsed.clear();

	return stalled;
}

/**
Waits for every alarm handler that is running, as {@link drainAlarms}
describes. The shared `afterAll` hook calls it.
*/
export function drainAlarmHandlers(): Promise<void> {
	return drainAlarms((objectId) =>
		runInDurableObject(
			env.CUPBOARD_DO.get(env.CUPBOARD_DO.idFromString(objectId)),
			async () => {
				await Promise.all(runningAlarmHandlersOf(objectId));
			}
		)
	);
}

/**
Prevents a Durable Object, by default the harness's current server, from
arming an alarm while `body` runs. The function restores `setAlarm` before
it returns.

Workerd schedules alarms with the real clock even when the test pool isolates
storage. An immediate alarm can therefore run before a test inspects the state
produced by the method that armed it. Deleting an alarm after it becomes due
does not cancel delivery. This function disables `setAlarm`, deletes any
alarm armed before the fence opened, and skips a delivery that workerd had
already dispatched. The test runs passes itself at the required point with
{@link runAlarmPass}; a direct `alarm()` call is the delivery entry point
and is skipped while the fence is open.

The fence also applies to an instance that replaces the object while `body`
runs (see `alarm-fence.test-support.ts`). Overlapping fences share a
reference count, and the last fence to close restores `setAlarm`. If `body`
fails, its error is reported even when restoring `setAlarm` also fails.
*/
export async function withoutAlarmArming<T>(
	body: () => Promise<T>,
	stub: DurableObjectStub<CupboardServer> = currentServer()
): Promise<T> {
	await runInDurableObject(stub, async (_instance, state) => {
		openAlarmFence(state);
		await state.storage.deleteAlarm();
	});

	return withCleanup(body, () =>
		runInDurableObject(stub, (_instance, state) => {
			closeAlarmFence(state);
		})
	);
}

/**
Runs one alarm pass on `instance`, as a test driving maintenance itself.

`instance.alarm()` is the entry point that workerd delivers to, so the alarm
controls skip it while a fence is open, while deliveries are ignored, or
after the object's alarms have stopped. The test worker's class adds
`runAlarmPass`, which runs the same handler without those controls. This
module cannot import that class, because node tests import this module and
the test worker imports `cloudflare:workers`, so the method is checked
structurally.
*/
export function runAlarmPass(instance: CupboardServer): Promise<void> {
	if (!hasRunAlarmPass(instance)) {
		throw new TypeError('The object must run the test worker class.');
	}

	return instance.runAlarmPass();
}

interface AlarmPassInstance {
	runAlarmPass(): Promise<void>;
}

function hasRunAlarmPass(
	instance: CupboardServer
): instance is CupboardServer & AlarmPassInstance {
	return (
		'runAlarmPass' in instance && typeof instance.runAlarmPass === 'function'
	);
}

/**
An in-memory replacement for a Durable Object's alarm, from
{@link fakeAlarm}.
*/
export interface FakeAlarm {
	/**
	The time that the object last armed, or `Infinity` when no alarm is armed.
	An alarm at `Infinity` is later than any time that the object asks for, so
	`armAlarmNoLaterThan` treats it as no alarm.
	*/
	scheduled(): number;
	clear(): void;
	restore(): void;
}

/**
Replaces `getAlarm` and `setAlarm` on `storage` with an in-memory alarm that
is never delivered.

Workerd moves an alarm armed before the real time to the real time, and the
test clock is fixed in the past, so the real `getAlarm` cannot report the
time that the object asked for. Call `restore` in a `finally` block.
*/
export function fakeAlarm(storage: DurableObjectStorage): FakeAlarm {
	let scheduled = Infinity;
	const getAlarm = vi
		.spyOn(storage, 'getAlarm')
		.mockImplementation(() => Promise.resolve(scheduled));
	const setAlarm = vi
		.spyOn(storage, 'setAlarm')
		.mockImplementation((scheduledTime) => {
			scheduled = new Date(scheduledTime).getTime();

			return Promise.resolve();
		});

	return {
		scheduled: () => scheduled,
		clear: () => {
			scheduled = Infinity;
		},
		restore: () => {
			getAlarm.mockRestore();
			setAlarm.mockRestore();
		}
	};
}

/**
Runs `operation` and returns its result with the arguments of each `put` and
`delete` call that it made on the object's key-value storage. Durable Objects
bill each of these calls as a written row, also when it changes nothing.
*/
export async function keyValueWrites<T>(
	storage: DurableObjectStorage,
	operation: () => Promise<T>
): Promise<{ value: T; puts: unknown[][]; deletes: unknown[][] }> {
	const put = vi.spyOn(storage, 'put');
	const remove = vi.spyOn(storage, 'delete');

	try {
		const value = await operation();

		return {
			value,
			puts: [...put.mock.calls],
			deletes: [...remove.mock.calls]
		};
	} finally {
		put.mockRestore();
		remove.mockRestore();
	}
}

/**
Drives a capped maintenance drain to completion: runs `step` until `isDone`
returns true, at most `maxSteps` times. A capped pass advances only when an
alarm or an explicit resume call runs it again, so a test watching one
drain makes those calls itself. Every call makes progress, so the number of
steps a drain needs follows from the fixture and the cap, not from how fast
the machine is.

The caller asserts the terminal state after the loop. If the drain has not
finished within `maxSteps`, those assertions fail and their output shows
the state the drain reached. If `step` throws, the error propagates
immediately.
*/
export async function driveToCompletion(
	step: () => Promise<void>,
	isDone: () => Promise<boolean>,
	maxSteps: number
): Promise<void> {
	for (let taken = 0; taken < maxSteps; taken += 1) {
		if (await isDone()) {
			return;
		}

		await step();
	}
}

/**
The slug the current harness server is addressed by, for a worker-side call
(a queue consumer) that resolves the same Durable Object through
`tenantServer(env, tenant)`.
*/
export function currentServerTenant(): TenantId {
	return tenantIdSchema.parse(harness.serverName);
}

/**
Runs the production queue-consumer verification path for the current tenant.
*/
export function verifyCurrentTenant(): Promise<void> {
	return verifyTenant(
		rootLogger(),
		env,
		new NarReadBufferPool(),
		currentServerTenant()
	);
}

export interface InitialisedServer {
	readonly url: string;
	readonly publicKey: string;
	readonly token: string;
}

interface BootstrapCache {
	readonly scope: CacheScope;
	readonly access?: CacheAccessMode;
	readonly priority?: number;
}

interface BootstrapOptions {
	readonly caches?: readonly BootstrapCache[];
}

/**
Brings a server up the way a deployment is: it issues an owner-equivalent admin
token from the active auth key and reads the published signing key, standing
in for what the old bootstrap exchange returned.
*/
export async function bootstrap(
	options: BootstrapOptions = {}
): Promise<InitialisedServer> {
	const token = await issueServerSignedToken(adminGrants());
	const caches = options.caches ?? [];

	for (const cache of caches) {
		await putTestCache(token, cache.scope, cache.access, cache.priority);
	}

	const response = await fetchPath('/pubkey');
	const body = await response.text();

	return { url: harness.origin, publicKey: body.trim(), token };
}

/**
Provisions a cache through the same admin routes a client uses.
*/
export async function putTestCache(
	token: string,
	scope: CacheScope,
	access: CacheAccessMode = 'public',
	priority = 40
): Promise<void> {
	const path =
		scope.kind === 'default'
			? '/cache'
			: `/caches/${encodeURIComponent(scope.name)}`;
	const parsedPriority = cachePrioritySchema.parse(priority);

	if (scope.kind === 'named') {
		const response = await authorisedFetch(path, token, {
			body: JSON.stringify({ access, priority: parsedPriority }),
			headers: { 'content-type': 'application/json' },
			method: 'PUT'
		});

		expect(response.status).toBe(StatusCodes.OK);
		return;
	}

	const accessResponse = await authorisedFetch(path, token, {
		body: JSON.stringify({ kind: 'access', access }),
		headers: { 'content-type': 'application/json' },
		method: 'PATCH'
	});
	const priorityResponse = await authorisedFetch(path, token, {
		body: JSON.stringify({ kind: 'priority', priority: parsedPriority }),
		headers: { 'content-type': 'application/json' },
		method: 'PATCH'
	});

	expect({
		access: accessResponse.status,
		priority: priorityResponse.status
	}).toStrictEqual({ access: StatusCodes.OK, priority: StatusCodes.OK });
}

/**
Provisions a cache through the fixture Worker's admin API. A cache retained
by another test receives the requested properties through the update API.
*/
export async function putWorkerTestCache(
	token: string,
	scope: CacheScope,
	access: CacheAccessMode = 'public',
	priority = 40
): Promise<void> {
	const path =
		scope.kind === 'default'
			? '/cache'
			: `/caches/${encodeURIComponent(scope.name)}`;
	const parsedPriority = cachePrioritySchema.parse(priority);
	const created = await authorisedWorkerFetch(path, token, {
		body: JSON.stringify({ access, priority: parsedPriority }),
		headers: { 'content-type': 'application/json' },
		method: 'PUT'
	});

	if (created.ok) {
		return;
	}

	expect(created.status).toBe(StatusCodes.CONFLICT);

	const accessUpdated = await authorisedWorkerFetch(path, token, {
		body: JSON.stringify({ kind: 'access', access }),
		headers: { 'content-type': 'application/json' },
		method: 'PATCH'
	});
	const priorityUpdated = await authorisedWorkerFetch(path, token, {
		body: JSON.stringify({ kind: 'priority', priority: parsedPriority }),
		headers: { 'content-type': 'application/json' },
		method: 'PATCH'
	});

	expect({
		access: accessUpdated.status,
		priority: priorityUpdated.status
	}).toStrictEqual({ access: StatusCodes.OK, priority: StatusCodes.OK });
}

/**
An admin token against the current per-test server.
*/
export function initialise(): Promise<string> {
	return issueServerSignedToken(adminGrants());
}

/**
An admin token against the shared `v1` server the Worker routes to.
*/
export function initialiseViaWorker(): Promise<string> {
	return issueServerSignedTokenFor(fixtureWorkerServer(), adminGrants());
}

// The cache operations the old `write` scope (a CI push) carried: upload and
// attestation. Root writes are granted per root selector so a token can set
// only the roots its rule named.
const cacheWriteActions = [
	'upload:negotiate',
	'upload:status',
	'upload:commit',
	'attestation:negotiate',
	'attestation:attach'
] as const;

/**
The owner's grant set: a single wildcard covering every operation.
*/
export function adminGrants(): AuthorizationDetails {
	return [{ type: 'cupboard_wildcard' }];
}

export function defaultCache(): CacheScope {
	return { kind: 'default' };
}

export function namedCache(
	name: string
): Extract<CacheScope, { kind: 'named' }> {
	return { kind: 'named', name: cacheNameSchema.parse(name) };
}

export function resolvedCache(
	context: ServerContext,
	scope: CacheScope = defaultCache()
): ResolvedCache {
	return context.cacheRepository.require(scope);
}

/**
A CI-style write grant set: upload and attestation on one cache, plus
`root:set` on each named root selector. It authorises exactly the push path,
so tests can prove an admin-only route refuses it.
*/
export function cacheWriteGrants(
	options: {
		readonly roots?: readonly string[];
		readonly cache?: CacheScope;
	} = {}
): AuthorizationDetails {
	const { roots = [], cache = defaultCache() } = options;
	return authorizationDetailsSchema.parse([
		{ type: 'cupboard_cache', actions: cacheWriteActions, cache },
		...roots.map((root) => ({
			type: 'cupboard_cache',
			actions: ['root:set'],
			cache,
			root
		}))
	]);
}

/**
Issues an access token signed by the active server key carrying an explicit
grant set, so tests can prove authorisation (e.g. a write grant refused by an
admin route). The active key is the newest one still in service, matching what
the server issues with, so a token stays valid across a rotation.
*/
export function issueServerSignedToken(
	grants: AuthorizationDetails,
	options: {
		readonly subject?: string;
		readonly lineage?: TestTokenLineage;
	} = {}
): Promise<string> {
	const { subject = 'grant-test', lineage = {} } = options;
	return issueServerSignedTokenFor(harness.server, grants, subject, lineage);
}

/**
The trust rule and refresh session that a test token records.
*/
export interface TestTokenLineage {
	readonly ruleId?: TrustRuleId;
	readonly sessionId?: RefreshSessionId;
}

/**
The identity that a test token records for `subject`, with the issuer and
audience that `installTrustedIdp` uses by default.
*/
export function testTokenIdentity(subject: string): VerifiedOidcClaims {
	const identity = recordedOidcIdentity({
		iss: 'https://idp.test',
		sub: subject,
		aud: 'cupboard-aud'
	});

	if (identity === undefined) {
		throw new Error('The test identity is not a policy identity');
	}

	return identity;
}

/**
The trust rule that {@link createTestAccessKey} installs. It allows the
identity `alice` from the test issuer every grant.
*/
export const testAccessKeyRule = trustRuleIdSchema.parse('alice-rule');

export function installTestAccessKeyRule(context: ServerContext): void {
	context.db
		.insert(oidcTrust)
		.values({
			id: testAccessKeyRule,
			issuer: 'https://idp.test',
			audience: 'cupboard-aud',
			claimsJson: JSON.stringify({ sub: 'alice' }),
			permittedGrantsJson: JSON.stringify([{ type: 'cupboard_wildcard' }]),
			createdAt: isoTimestamp(testBase)
		})
		.onConflictDoNothing()
		.run();
}

/**
Installs {@link testAccessKeyRule} in `server` and creates an access key with
`grants` whose root is that rule and the identity `alice`.
*/
/**
A webhook key state for tests that create or list webhook keys without
checking their state.
*/
export const testWebhookKeyState: DescribeWebhookKey = () => ({
	status: 'valid',
	hookUrl: 'https://cupboard.example.test/github/webhooks'
});

export function createTestAccessKey(
	server: DurableObjectStub<CupboardServer>,
	grants: AuthorizationDetails,
	expiresAt?: Date
): Promise<BearerAccessKeyCreateResponse> {
	return runInDurableObject(server, async (instance) => {
		installTestAccessKeyRule(instance.context);

		return instance.context.accessKeys.create(
			{
				subject: oidcSubjectSchema.parse('alice'),
				identity: testTokenIdentity('alice'),
				ruleId: testAccessKeyRule
			},
			{
				grants,
				...(expiresAt !== undefined && {
					expiresAt: isoTimestamp(expiresAt)
				})
			}
		);
	});
}

const fixtureReaderId = accessKeyIdSchema.parse(
	'00000000-0000-4000-8000-00000000f00d'
);

/**
The secret of the access key that {@link provisionFixtureReader} stores. Every
test uses the same key, so the Worker's key cache in the test isolate can
answer for it from an earlier test until the entry expires.
*/
export const fixtureReaderSecret = `cupboard_ak_${fixtureReaderId}_${'f'.repeat(64)}`;

/**
The value of a Basic `Authorization` header that presents
{@link fixtureReaderSecret}.
*/
export const fixtureReaderAuthorization = `Basic ${new TextEncoder().encode(`cupboard:${fixtureReaderSecret}`).toBase64()}`;

/**
Stores an access key in the fixture tenant that can read every cache and
reuse view, with the secret {@link fixtureReaderSecret}. Its root is
{@link testAccessKeyRule} and the identity `alice`.
*/
export async function provisionFixtureReader(): Promise<void> {
	const secretHash = await sha256Hex(fixtureReaderSecret);

	await runInDurableObject(fixtureWorkerServer(), (instance) => {
		installTestAccessKeyRule(instance.context);
		instance.context.db
			.insert(accessKeys)
			.values({
				id: fixtureReaderId,
				secretHash,
				grantsJson: JSON.stringify([{ type: 'cupboard_wildcard' }]),
				rootIdentityJson: JSON.stringify(testTokenIdentity('alice')),
				rootRule: testAccessKeyRule,
				creatorSubject: oidcSubjectSchema.parse('alice'),
				createdAt: isoTimestamp(testBase)
			})
			.onConflictDoNothing()
			.run();
	});
}

// Wraps a prepared statement so that running it fails. With `isCommitted`, the
// statement commits before the failure, as when D1 loses the response.
function failingStatement(
	statement: D1PreparedStatement,
	isCommitted: boolean
): D1PreparedStatement {
	return new Proxy(statement, {
		get(target, key, receiver): unknown {
			if (key === 'bind') {
				return (...values: unknown[]) =>
					failingStatement(target.bind(...values), isCommitted);
			}

			if (key === 'run') {
				return async () => {
					if (isCommitted) {
						await target.run();
					}

					throw new Error('D1 response lost');
				};
			}

			const value: unknown = Reflect.get(target, key, receiver);

			return typeof value === 'function' ? value.bind(target) : value;
		}
	});
}

/**
Makes the next update of the D1 cache lifecycle table fail, and returns the
function that removes the fault. With `isCommitted`, the update commits before
the failure, as when D1 loses the response.
*/
export function failNextCacheLifecycleUpdate(isCommitted: boolean): () => void {
	const prepare = env.CUPBOARD_DB.prepare.bind(env.CUPBOARD_DB);
	let isArmed = true;
	const spy = vi
		.spyOn(env.CUPBOARD_DB, 'prepare')
		.mockImplementation((query) => {
			const statement = prepare(query);

			if (!isArmed || !query.startsWith('update "cache_lifecycle')) {
				return statement;
			}

			isArmed = false;

			return failingStatement(statement, isCommitted);
		});

	return () => {
		spy.mockRestore();
	};
}

export function issueWorkerSignedToken(
	grants: AuthorizationDetails,
	subject = 'grant-test',
	issuedAt = new Date()
): Promise<string> {
	return issueServerSignedTokenFor(
		fixtureWorkerServer(),
		grants,
		subject,
		{},
		issuedAt
	);
}

async function issueServerSignedTokenFor(
	stub: DurableObjectStub<CupboardServer>,
	grants: AuthorizationDetails,
	subject = 'grant-test',
	lineage: TestTokenLineage = {},
	issuedAt = new Date()
): Promise<string> {
	const key = await activeAuthKeyFor(stub);

	return issueTenantAccessJwt(
		key.privateJwk,
		{
			issuer: oidcIssuerSchema.parse(tenantTestIssuer),
			audience: oidcAudienceSchema.parse(tenantTestIssuer),
			subject: oidcSubjectSchema.parse(subject),
			grants,
			kid: key.kid,
			ttlSeconds: ttlSecondsSchema.parse(600),
			identity: await sealedTestIdentity(stub, subject),
			...lineage
		},
		issuedAt
	);
}

/**
Seals the test identity of `subject` with the key context of the object
behind `stub`, as the object seals the identity in the tokens that it
issues.
*/
export async function sealedTestIdentity(
	stub: DurableObjectStub<CupboardServer>,
	subject: string
): Promise<SealedAccessIdentity> {
	const keys = await runInDurableObject(
		stub,
		(instance): AccessIdentityKeyContext => ({
			signingKey: pushIdSigningKey(instance.context.env),
			tenant: instance.context.tenant() ?? fixtureTenant
		})
	);

	return SealedAccessIdentity.seal(
		testTokenIdentity(subject),
		oidcSubjectSchema.parse(subject),
		keys
	);
}

/**
Issues a token signed by a Durable Object's active auth key but pinned to an
explicit issuer and audience, so a route-level test can verify a tenant issues
under its own path-based issuer.
*/
export async function issueTokenForTenant(
	stub: DurableObjectStub<CupboardServer>,
	issuer: OidcIssuer,
	grants: AuthorizationDetails,
	subject = 'route-test'
): Promise<string> {
	const key = await activeAuthKeyFor(stub);

	return issueTenantAccessJwt(
		key.privateJwk,
		{
			issuer,
			audience: oidcAudienceSchema.parse(issuer),
			subject: oidcSubjectSchema.parse(subject),
			grants,
			kid: key.kid,
			ttlSeconds: ttlSecondsSchema.parse(600),
			identity: await sealedTestIdentity(stub, subject)
		},
		new Date()
	);
}

async function activeAuthKeyFor(
	stub: DurableObjectStub<CupboardServer>
): Promise<{ kid: AuthKeyId; privateJwk: JsonWebKey }> {
	// The auth key is created on first use; a JWKS request creates it without
	// issuing anything, so reading it straight after always finds a key.
	const jwks = await stub.fetch(
		new URL('/.well-known/jwks.json', harness.origin)
	);
	expect(jwks.status).toBe(StatusCodes.OK);
	await jwks.text();

	return runInDurableObject(stub, (_instance, state) => {
		const database = drizzle(state.storage, { schema: { authKeys } });
		const row = z
			.object({
				kid: authKeyIdSchema,
				privateJwkJson: z.string()
			})
			.parse(
				database
					.select()
					.from(authKeys)
					.where(isNull(authKeys.retiredAt))
					.orderBy(sql`rowid`)
					.all()
					.at(-1)
			);

		return {
			kid: row.kid,
			privateJwk: parseJwk(row.privateJwkJson)
		};
	});
}

// Deployment endpoints stay at the bare host; everything else a read addresses is
// tenant content, served under the fixture tenant's prefix the Worker routes by.
function tenantReadPath(pathname: string): string {
	return pathname.startsWith('/_')
		? pathname
		: `/t/${fixtureTenant}${pathname}`;
}

export function fetchPath(
	pathname: string,
	init?: RequestInit
): Promise<Response> {
	return harness.server.fetch(new URL(pathname, harness.origin), init);
}

export function workerFetch(
	pathname: string,
	init?: RequestInit
): Promise<Response> {
	return fixtureWorkerServer().fetch(new URL(pathname, harness.origin), init);
}

/**
The control Worker's `fetch` handler. A test that injects a delay into the
control Worker passes the handler of `controlWorker(delay)`.
*/
export type ControlFetchHandler = Pick<typeof worker, 'fetch'>;

export function readFetch(
	pathname: string,
	options: {
		readonly init?: RequestInit;
		readonly envOverride?: Partial<Env>;
		readonly handler?: ControlFetchHandler;
	} = {}
): Promise<Response> {
	const { init, envOverride, handler } = options;
	return handlerFetch(tenantReadPath(pathname), { init, envOverride, handler });
}

// Drives the real Worker handler for an exact path (no tenant prefix added), so a
// test can exercise routing, admission and dispatch for any `/t/<slug>/…` path.
// A per-call binding override lets a test observe or fault what the request
// reaches; the tenant read app runs in process here, so it sees the same
// bindings.
export async function handlerFetch(
	pathname: string,
	options: {
		readonly init?: RequestInit;
		readonly envOverride?: Partial<Env>;
		readonly handler?: ControlFetchHandler;
	} = {}
): Promise<Response> {
	const { init, envOverride = {}, handler = worker } = options;
	const ctx = createExecutionContext();
	const request = new Request<unknown, IncomingRequestCfProperties>(
		new URL(pathname, harness.origin),
		init as RequestInit<IncomingRequestCfProperties>
	);
	const response = await handler.fetch(
		request,
		Object.assign({}, env, envOverride),
		ctx
	);

	return settledResponse(response, ctx);
}

/**
Reads the whole body of `response`, then waits for the background work of
`ctx`, and returns a response with the same status, headers and bytes. A body
that failed fails again in the same way after its bytes.

A bounded body keeps its pipe in `waitUntil` until the body has been read, so
waiting for `ctx` first would wait until the body's deadline.
*/
export async function settledResponse(
	response: Response,
	ctx: ExecutionContext
): Promise<Response> {
	if (response.body === null || response.webSocket !== null) {
		await waitOnExecutionContext(ctx);

		return response;
	}

	const chunks: Uint8Array[] = [];
	const ending: { failure?: { readonly error: unknown } } = {};
	const reader = response.body.getReader();

	try {
		for (;;) {
			const result = await reader.read();

			if (result.done) {
				break;
			}

			const value: unknown = result.value;

			if (!(value instanceof Uint8Array)) {
				throw new TypeError('The response body returned a non-byte chunk');
			}

			chunks.push(value);
		}
	} catch (error) {
		ending.failure = { error };
	}

	await waitOnExecutionContext(ctx);

	// Erroring a stream discards its queued chunks, so each chunk is enqueued
	// only when the reader asks for it.
	const remaining = chunks.values();
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			const next = remaining.next();

			if (!next.done) {
				controller.enqueue(next.value);
				return;
			}

			if (ending.failure === undefined) {
				controller.close();
				return;
			}

			controller.error(ending.failure.error);
		}
	});

	return new Response(body, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers
	});
}

/**
Runs `body` and returns the records that it logged at warning level or above,
so an unexpected error-level record fails the test.
*/
export async function loggedAtWarning(body: () => Promise<void>) {
	const capture = startCapture();

	try {
		await body();
	} finally {
		capture.stop();
	}

	return atWarningOrAbove(capture.logs);
}

/**
What {@link flakyD1} injects: how many matching reads throw before it heals.
*/
export interface FlakyD1Plan {
	failures: number;
	/**
	Restricts the faults to matching queries; every query when absent.
	*/
	readonly matches?: (query: string) => boolean;
	/**
	The error message to throw; defaults to 'transient D1 fault'.
	*/
	readonly message?: string;
	/**
	The error to throw, so a test can assert which fault reached the caller.
	It takes precedence over `message`.
	*/
	readonly error?: Error;
	/**
	Runs when a matching query is prepared, before any fault is applied: a
	deterministic point for a test to interleave a concurrent mutation with
	the code under test.
	*/
	readonly onMatch?: () => void;
}

/**
A D1 binding that throws for the next `failures` matching reads and delegates
all later operations. This models a transient control-plane fault during an
authoritative D1 read.
*/
export function flakyD1(inner: D1Database, plan: FlakyD1Plan): D1Database {
	return fakeD1Database({
		prepare(query) {
			if (plan.matches?.(query) ?? true) {
				plan.onMatch?.();

				if (plan.failures > 0) {
					plan.failures -= 1;
					throw plan.error ?? new Error(plan.message ?? 'transient D1 fault');
				}
			}

			return inner.prepare(query);
		},
		batch: (statements) => inner.batch(statements),
		exec: (query) => inner.exec(query),
		withSession: (constraint) => inner.withSession(constraint),
		// The request-path reads never dump; the member exists only to satisfy
		// the binding's shape.
		dump: () => Promise.reject(new Error('dump is not supported here'))
	});
}

/**
Wraps a service so direct test calls use one invocation's subrequest
slice.

Production dispatch opens the slice before it calls a service. Tests that
call the service directly bypass that dispatch, so this wrapper adds the same
boundary to one instance without changing the shared prototype.
*/
export function drivenDirectly<Service extends object>(
	service: Service
): Service {
	return new Proxy(service, {
		get(target, property) {
			// Bind to the target, not the proxy: `#` private fields reject
			// a proxy receiver, because the proxy's class did not declare
			// them. The subrequest slice is already open for the call, so
			// methods reached through `this` do not need the proxy again.
			const value: unknown = Reflect.get(target, property, target);

			if (typeof value !== 'function') {
				return value;
			}

			return (...parameters: unknown[]): unknown =>
				withSubrequestSlice((): unknown =>
					withRowBudget((): unknown => Reflect.apply(value, target, parameters))
				);
		}
	});
}

/**
Runs `body` under one invocation's subrequest slice and row budget.

Use this when a test calls code below the Durable Object dispatch boundary.
A dispatch opens both scopes, and code that consults either one refuses to
run without it.
*/
export function asOneInvocation<T>(body: () => T): T {
	return withSubrequestSlice(() => withRowBudget(body));
}

/**
Runs `body` under a Durable Object row budget that its first statement
spends.

A pass under this budget advances by one unit of work, because the phase that
is due always reads at least one row and the pass stops before starting
another unit. A test can therefore drive a pass one unit at a time. Wrap the
dispatched method: the dispatch wrapper reuses this budget rather than opening
the full one.
*/
export function underOneUnitOfWork<T>(body: () => T): T {
	return withRowBudget(body, 1);
}

/**
Wraps a D1 binding and counts prepared statements as a query diagnostic.

Drizzle prepares each statement before execution, including every batch
member. A batch is one subrequest even when this counter reports several
statements.
*/
export function countingD1(inner: D1Database): {
	readonly binding: D1Database;
	readonly statementsSent: () => number;
} {
	let sent = 0;

	return {
		statementsSent: () => sent,
		binding: fakeD1Database({
			prepare: (query) => {
				sent += 1;

				return inner.prepare(query);
			},
			batch: (statements) => inner.batch(statements),
			exec: (query) => {
				sent += 1;

				return inner.exec(query);
			},
			withSession: (constraint) => inner.withSession(constraint),
			dump: () => Promise.reject(new Error('dump is not supported here'))
		})
	};
}

export interface StatementCounter {
	readonly statementsSent: () => number;
}

/**
The method used to exclude automatic alarm delivery from a measured run.

`input-gate` keeps the Durable Object's input gate locked for the complete run.
Workerd defers scheduled work until the run finishes, so only the measured
calls can change the observed state.

`disarmed-alarm` deletes any armed alarm before each measured call and once
more after the run. Use it when a measured call opens or waits for its own
critical section. The runtime does not enter a nested input gate while
The runtime cannot enter a nested input gate while the outer gate is locked,
so `input-gate` would time out in this case.
*/
export type InvocationIsolation = 'input-gate' | 'disarmed-alarm';

export type MeasuredInvocation<Observation extends object> = {
	readonly invocation: number;
	readonly statements: number;
} & Observation;

export interface MeasureInvocationsOptions<Observation extends object> {
	/**
	The maximum number of calls. The run stops early when `isDue` returns false.
	*/
	readonly attempts: number;
	readonly isolation?: InvocationIsolation;
	/**
	Sets up the run's starting state, under the same isolation.
	*/
	readonly prepare?: () => unknown;
	/**
	Whether another call has work to do. If absent, every attempt runs.
	*/
	readonly isDue?: () => Promise<boolean> | boolean;
	/**
	Makes one complete call and returns its observation.
	*/
	readonly run: () => Promise<Observation>;
}

/**
Makes up to `attempts` complete calls. For each call, it records the number
of D1 statements and the observation returned by `run`.

Queued maintenance leaves an armed alarm. Fake timers freeze `Date` in the
isolate, but the alarm scheduler continues to use real time, so the alarm
remains due. Workerd can deliver it at any `await` inside
`runInDurableObject`, which would add another pass's statements to the
measured call. `isolation` selects how the run prevents that delivery.

`run` can read state before and after the call it measures. Those reads occur
inside the statement-counting window, so they must use only the Durable
Object's local storage.
*/
export async function measureInvocations<Observation extends object>(
	state: DurableObjectState,
	counting: StatementCounter,
	options: MeasureInvocationsOptions<Observation>
): Promise<readonly MeasuredInvocation<Observation>[]> {
	const isolation = options.isolation ?? 'input-gate';
	const measured: MeasuredInvocation<Observation>[] = [];
	const drive = async (): Promise<void> => {
		await options.prepare?.();

		for (let attempt = 0; attempt < options.attempts; attempt += 1) {
			if (options.isDue !== undefined && !(await options.isDue())) {
				break;
			}

			if (isolation === 'disarmed-alarm') {
				await state.storage.deleteAlarm();
			}

			const before = counting.statementsSent();
			const observed = await options.run();
			measured.push({
				invocation: measured.length + 1,
				statements: counting.statementsSent() - before,
				...observed
			});
		}

		if (isolation === 'disarmed-alarm') {
			await state.storage.deleteAlarm();
		}
	};

	await (isolation === 'input-gate'
		? state.blockConcurrencyWhile(drive)
		: drive());

	return measured;
}

export interface FlakyR2Plan {
	failures: number;
	/**
	The error message to throw; defaults to 'transient R2 fault'.
	*/
	readonly message?: string;
	/**
	Runs when a head probe is issued, before any fault is applied: a
	deterministic point for a test to interleave a concurrent mutation with
	the code under test.
	*/
	readonly onMatch?: () => void;
	/**
	Limits the fault to the keys this predicate accepts. Probes run
	concurrently, so a test that needs one named object to fail must select it
	by key rather than by the order the probes reach the binding. Every key
	matches when the predicate is absent.
	*/
	readonly matches?: (key: string) => boolean;
}

/**
An R2 binding that throws for the next `failures` HEAD requests and delegates
all later operations. This models a transient storage fault during a presence
check. Every other operation passes straight through.
*/
export function flakyR2(inner: R2Bucket, plan: FlakyR2Plan): R2Bucket {
	return {
		head(key) {
			plan.onMatch?.();

			if (plan.matches?.(key) === false) {
				return inner.head(key);
			}

			if (plan.failures > 0) {
				plan.failures -= 1;
				throw new Error(plan.message ?? 'transient R2 fault');
			}

			return inner.head(key);
		},
		get: inner.get.bind(inner),
		put: inner.put.bind(inner),
		delete: inner.delete.bind(inner),
		list: inner.list.bind(inner),
		createMultipartUpload: inner.createMultipartUpload.bind(inner),
		resumeMultipartUpload: inner.resumeMultipartUpload.bind(inner)
	};
}

// Fetches a bare-host path through the real Worker (the control surface, with no
// tenant prefix). A per-call env copy lets a test vary the control configuration.
export async function controlFetch(
	pathname: string,
	options: {
		readonly init?: RequestInit;
		readonly envOverride?: Readonly<Record<string, unknown>>;
	} = {}
): Promise<Response> {
	const { init, envOverride = {} } = options;
	const ctx = createExecutionContext();
	const request = new Request<unknown, IncomingRequestCfProperties>(
		new URL(pathname, harness.origin),
		init as RequestInit<IncomingRequestCfProperties>
	);
	const response = await worker.fetch(
		request,
		Object.assign({}, env, testControlEnv, envOverride),
		ctx
	);
	await waitOnExecutionContext(ctx);

	return response;
}

// The Request-shaped variant of {@link controlFetch}, for callers that build
// their own requests (the derived contract client's link).
export async function controlWorkerFetch(request: Request): Promise<Response> {
	const ctx = createExecutionContext();
	const response = await worker.fetch(
		new Request<unknown, IncomingRequestCfProperties>(request),
		Object.assign({}, env, testControlEnv),
		ctx
	);
	await waitOnExecutionContext(ctx);

	return response;
}

// A control admin token, issued the way the control plane does: signed by the
// active control key for the control issuer (the current origin) and audience.
export async function issueControlAdminToken(
	subject = 'global-admin',
	grants: AuthorizationDetails = adminGrants()
): Promise<string> {
	const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
	const wrappingSecret = testControlEnv.CONTROL_KEY_WRAP_SECRET;

	const ensureAt = new Date();
	await ensureControlKey(database, wrappingSecret, isoTimestamp(ensureAt));
	const active = await activeControlKey(database, wrappingSecret);

	const originUrl = new URL(harness.origin);
	return issueAccessJwt(
		active.privateJwk,
		{
			issuer: oidcIssuerSchema.parse(originUrl.origin),
			audience: oidcAudienceSchema.parse(
				testControlEnv.CUPBOARD_CONTROL_AUDIENCE
			),
			subject: oidcSubjectSchema.parse(subject),
			grants,
			kid: active.kid,
			ttlSeconds: ttlSecondsSchema.parse(600)
		},
		new Date()
	);
}

// Seeds a control trust rule directly, standing in for the gated first-signup
// claim that will seed it. A pinned `sub` goes in `claims`, matched exactly.
export async function seedControlTrust(fields: {
	readonly issuer: string;
	readonly audience: string;
	readonly claims?: Readonly<Record<string, string>>;
	readonly permittedGrants?: readonly PermittedGrant[];
}): Promise<TrustRuleId> {
	const createdAt = new Date();
	const id = trustRuleIdSchema.parse(crypto.randomUUID());
	await drizzleD1(env.CUPBOARD_DB, { schema: { controlTrust } })
		.insert(controlTrust)
		.values({
			id,
			issuer: fields.issuer,
			audience: fields.audience,
			claimsJson: JSON.stringify(fields.claims ?? {}),
			...(fields.permittedGrants !== undefined && {
				permittedGrantsJson: JSON.stringify(fields.permittedGrants)
			}),
			createdAt: isoTimestamp(createdAt)
		})
		.run();

	return id;
}

export async function authorisedFetch(
	pathname: string,
	token: string,
	init: RequestInit = {}
): Promise<Response> {
	const headers = new Headers(init.headers);
	headers.set('authorization', `Bearer ${token}`);

	return fetchPath(pathname, {
		...init,
		headers
	});
}

export async function authorisedWorkerFetch(
	pathname: string,
	token: string,
	init: RequestInit = {}
): Promise<Response> {
	const headers = new Headers(init.headers);
	headers.set('authorization', `Bearer ${token}`);

	return workerFetch(pathname, {
		...init,
		headers
	});
}

/**
Deletes every object in the R2 bucket. A listing returns at most 1,000
objects, so this function lists and deletes until a listing is empty.
*/
export async function clearBlobStorage(): Promise<void> {
	for (;;) {
		const { objects } = await env.BLOBS.list();

		if (objects.length === 0) {
			return;
		}

		await env.BLOBS.delete(objects.map((object) => object.key));
	}
}

/**
The R2 key for the object version D1 currently records for a NAR.
*/
export async function currentNarObjectKey(
	narHash: NixSha256HashString
): Promise<R2ObjectKey> {
	const row = await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
		.select({ incarnation: d1Schema.objectIncarnation.incarnation })
		.from(d1Schema.objectIncarnation)
		.where(
			and(
				eq(d1Schema.objectIncarnation.kind, 'nar'),
				eq(d1Schema.objectIncarnation.objectId, narHash)
			)
		)
		.get();

	if (row === undefined) {
		throw new TypeError(`No NAR object version is registered for ${narHash}`);
	}

	return narObjectKey(narHash, row.incarnation);
}

/**
The R2 key for the object version D1 currently records for a CAS object.
*/
export async function currentCasObjectKey(
	digest: Sha256HexDigest
): Promise<R2ObjectKey> {
	const row = await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
		.select({ incarnation: d1Schema.objectIncarnation.incarnation })
		.from(d1Schema.objectIncarnation)
		.where(
			and(
				eq(d1Schema.objectIncarnation.kind, 'cas'),
				eq(d1Schema.objectIncarnation.objectId, digest)
			)
		)
		.get();

	if (row === undefined) {
		throw new TypeError(`No CAS object version is registered for ${digest}`);
	}

	return casObjectKey(digest, row.incarnation);
}

/**
The shared `blob_state` rows in D1, sorted by NAR hash for deterministic assertions.
*/
export async function blobStateNarHashes(): Promise<
	{ narHash: NixSha256HashString }[]
> {
	const rows = await drizzleD1(env.CUPBOARD_DB, { schema: { blobState } })
		.select({ narHash: blobState.narHash })
		.from(blobState)
		.all();

	return rows.toSorted((left, right) =>
		byCodeUnit(left.narHash, right.narHash)
	);
}

/**
How many shared blobs D1 records as available.
*/
export async function blobStateCount(): Promise<number> {
	const row = await drizzleD1(env.CUPBOARD_DB, { schema: { blobState } })
		.select({ count: count() })
		.from(blobState)
		.get();

	return row?.count ?? 0;
}

// The Nix base32 alphabet (no e, o, t or u), for fabricating syntactically
// valid hashes when a test seeds shared facts in volume.
const nixBase32Alphabet = '0123456789abcdfghijklmnpqrsvwxyz';

/**
A deterministic, syntactically valid NAR hash derived from an index.
*/
export function syntheticNarHash(index: number): NixSha256HashString {
	let remaining = index;
	let suffix = '';

	for (let position = 0; position < 8; position += 1) {
		suffix = nixBase32Alphabet.charAt(remaining % 32) + suffix;
		remaining = Math.floor(remaining / 32);
	}

	return nixSha256HashSchema.parse(`sha256:${'0'.repeat(44)}${suffix}`);
}

/**
A deterministic, syntactically valid store-path hash derived from an index.
Its lexical order follows the index so a seeded backlog drains predictably.
*/
export function syntheticStorePathHash(index: number): StorePathHash {
	let remaining = index;
	let suffix = '';

	for (let position = 0; position < 4; position += 1) {
		suffix = nixBase32Alphabet.charAt(remaining % 32) + suffix;
		remaining = Math.floor(remaining / 32);
	}

	return storePathHashSchema.parse(`${'0'.repeat(28)}${suffix}`);
}

/**
A deterministic, syntactically valid CAS digest derived from an index.
*/
export function syntheticCasDigest(index: number): Sha256HexDigest {
	return sha256HexDigestSchema.parse(index.toString(16).padStart(64, '0'));
}

/**
Seeds shared blob facts directly, for tests that need candidate volume.
*/
export async function seedBlobStates(
	narHashes: readonly NixSha256HashString[]
): Promise<void> {
	const verifiedAt = isoTimestamp(new Date());
	const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });

	for (const hashes of jsonValueLists(narHashes)) {
		const hash = hashes.element();

		await database.batch([
			database
				.insert(blobState)
				.select(
					hashes.insertSource([
						hash,
						hash,
						sql`1`,
						sql`'zstd'`,
						sql`1`,
						sql`1`,
						sql`${verifiedAt}`,
						sql`null`
					])
				),
			database
				.insert(d1Schema.objectIncarnation)
				.select(
					hashes.insertSource([
						sql`'nar'`,
						hash,
						sql`1`,
						sql`'live'`,
						sql`null`,
						sql`'1970-01-01T00:00:00.000Z'`
					])
				)
		]);
	}
}

/**
Seeds shared CAS object facts directly, for tests that need candidate volume.
*/
export async function seedCasObjects(
	digests: readonly Sha256HexDigest[]
): Promise<void> {
	const storedAt = isoTimestamp(new Date());
	const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });

	for (const hashes of jsonValueLists(digests)) {
		const hash = hashes.element();

		await database.batch([
			database
				.insert(d1Schema.casObject)
				.select(
					hashes.insertSource([
						hash,
						sql`1`,
						sql`1`,
						sql`${storedAt}`,
						sql`null`
					])
				),
			database
				.insert(d1Schema.objectIncarnation)
				.select(
					hashes.insertSource([
						sql`'cas'`,
						hash,
						sql`1`,
						sql`'live'`,
						sql`null`,
						sql`'1970-01-01T00:00:00.000Z'`
					])
				)
		]);
	}
}

/**
Arms a shared blob's reaper grace timer directly.
*/
export async function armBlobReaperTimer(
	narHash: NixSha256HashString,
	graceUntil: IsoTimestamp = isoTimestamp(new Date(Date.now() + 60_000))
): Promise<void> {
	await drizzleD1(env.CUPBOARD_DB, { schema: { blobState } })
		.update(blobState)
		.set({ deleteAfter: graceUntil })
		.where(eq(blobState.narHash, narHash))
		.run();
}

/**
The shared blob facts with their reaper timers, sorted by NAR hash.
*/
export async function blobStateArmTimes(): Promise<
	{ narHash: NixSha256HashString; deleteAfter: string | undefined }[]
> {
	const rows = await drizzleD1(env.CUPBOARD_DB, { schema: { blobState } })
		.select({ narHash: blobState.narHash, deleteAfter: blobState.deleteAfter })
		.from(blobState)
		.all();

	return rows
		.map((row) => ({ ...row, deleteAfter: row.deleteAfter ?? undefined }))
		.toSorted((left, right) => byCodeUnit(left.narHash, right.narHash));
}

/**
Runs `interleave` once, when the first D1 batch with a statement that starts
with `prefix` reaches D1, and then runs that batch. `batches` counts the
batches with such a statement. Call `restore` when the test ends.
*/
export function interleaveBeforeStatement(
	prefix: string,
	interleave: () => Promise<void>
): { hasInterleaved(): boolean; batches(): number; restore(): void } {
	const database = env.CUPBOARD_DB;
	const batch = database.batch.bind(database);
	const log = recordD1Statements(database);
	let hasInterleaved = false;
	let batches = 0;
	const isMatch = (statement: D1PreparedStatement): boolean =>
		log.sql(statement)?.startsWith(prefix) ?? false;
	const spy = vi
		.spyOn(database, 'batch')
		.mockImplementation(async <T>(statements: D1PreparedStatement[]) => {
			if (statements.every((statement) => !isMatch(statement))) {
				return batch<T>(statements);
			}

			batches += 1;

			if (!hasInterleaved) {
				hasInterleaved = true;
				await interleave();
			}

			return batch<T>(statements);
		});

	return {
		hasInterleaved: () => hasInterleaved,
		batches: () => batches,
		restore: () => {
			log.restore();
			spy.mockRestore();
		}
	};
}

/**
Runs `interleave` once, when the first D1 batch that inserts into `table`
reaches D1, and then runs that batch. `inserts` counts the batches that
insert into `table`. Call `restore` when the test ends.
*/
export function interleaveBeforeInsert(
	table: string,
	interleave: () => Promise<void>
): { hasInterleaved(): boolean; inserts(): number; restore(): void } {
	const interleaving = interleaveBeforeStatement(
		`insert into "${table}"`,
		interleave
	);

	return {
		hasInterleaved: () => interleaving.hasInterleaved(),
		inserts: () => interleaving.batches(),
		restore: () => {
			interleaving.restore();
		}
	};
}

async function narStateIncarnation(
	narHash: NixSha256HashString
): Promise<number> {
	const row = await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
		.select({ incarnation: d1Schema.blobState.incarnation })
		.from(d1Schema.blobState)
		.where(eq(d1Schema.blobState.narHash, narHash))
		.get();

	if (row === undefined) {
		throw new TypeError(`No blob_state row exists for ${narHash}`);
	}

	return row.incarnation;
}

/**
Each function changes a NAR's current object version in the same way as
another writer can between a commit's probe and its charge batch.
*/
export const narObjectVersionChanges = {
	// The reaper collects the unreferenced object.
	collected: async (narHash: NixSha256HashString): Promise<void> => {
		const elapsed = isoTimestamp(new Date(Date.now() - 1));
		await armBlobReaperTimer(narHash, elapsed);
		await runBlobReaperToCompletion(rootLogger(), env);
	},
	// The demote scan finds the object missing and deletes its state row.
	demoted: async (narHash: NixSha256HashString): Promise<void> => {
		const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
		const incarnation = await narStateIncarnation(narHash);
		const { retire, remove } = fencedBlobStateDeletion(
			database,
			jsonRowList([{ narHash, incarnation }])
		);

		await database.batch([retire, remove]);
	},
	// A promotion wrote the state row after collection had set the registry
	// state to `absent` and queued the object for deletion.
	retired: async (narHash: NixSha256HashString): Promise<void> => {
		const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
		const incarnation = await narStateIncarnation(narHash);

		await database
			.update(d1Schema.objectIncarnation)
			.set({ state: 'absent' })
			.where(
				and(
					eq(d1Schema.objectIncarnation.kind, 'nar'),
					eq(d1Schema.objectIncarnation.objectId, narHash)
				)
			);
		await queueObjectDeletion(database, 'nar', narHash, incarnation);
	}
};

async function casObjectIncarnation(digest: Sha256HexDigest): Promise<number> {
	const row = await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
		.select({ incarnation: d1Schema.casObject.incarnation })
		.from(d1Schema.casObject)
		.where(eq(d1Schema.casObject.digest, digest))
		.get();

	if (row === undefined) {
		throw new TypeError(`No cas_object row exists for ${digest}`);
	}

	return row.incarnation;
}

/**
Each function changes a bundle's current object version in the same way as
another writer can between an attach's promotion and its reserve batch.
*/
export const casObjectVersionChanges = {
	// The reaper collects the unreferenced object.
	collected: async (digest: Sha256HexDigest): Promise<void> => {
		const elapsed = isoTimestamp(new Date(Date.now() - 1));
		await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
			.update(d1Schema.casObject)
			.set({ deleteAfter: elapsed })
			.where(eq(d1Schema.casObject.digest, digest));
		await runCasReaperToCompletion(rootLogger(), env);
	},
	// The demote scan finds the object missing and deletes its row.
	demoted: async (digest: Sha256HexDigest): Promise<void> => {
		const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
		const incarnation = await casObjectIncarnation(digest);
		const { retire, remove } = fencedCasObjectDeletion(
			database,
			jsonRowList([{ digest, incarnation }])
		);

		await database.batch([retire, remove]);
	},
	// A promotion wrote the object row after collection had set the registry
	// state to `absent` and queued the object for deletion.
	retired: async (digest: Sha256HexDigest): Promise<void> => {
		const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
		const incarnation = await casObjectIncarnation(digest);

		await database
			.update(d1Schema.objectIncarnation)
			.set({ state: 'absent' })
			.where(
				and(
					eq(d1Schema.objectIncarnation.kind, 'cas'),
					eq(d1Schema.objectIncarnation.objectId, digest)
				)
			);
		await queueObjectDeletion(database, 'cas', digest, incarnation);
	}
};

/**
Whether the cron has stamped a tenant as maintained, for asserting which tenants a
pass picked up: the maintenance pass orders active tenants by `last_maintained_at`
(oldest first, NULL first) and stamps the batch it processes.
*/
export async function wasTenantMaintained(id: string): Promise<boolean> {
	const row = await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
		.select({ lastMaintainedAt: d1Schema.tenant.lastMaintainedAt })
		.from(d1Schema.tenant)
		.where(eq(d1Schema.tenant.id, tenantIdSchema.parse(id)))
		.get();

	return (row?.lastMaintainedAt ?? undefined) !== undefined;
}

/**
The durable cron pass record for one tenant/pass pair.
*/
export async function tenantMaintenanceFailureRow(
	id: string,
	pass: typeof d1Schema.tenantMaintenanceFailure.$inferSelect.pass
): Promise<
	| undefined
	| {
			consecutiveFailures: number;
			lastError: string | undefined;
			lastFailedAt: string | undefined;
			lastSuccessAt: string | undefined;
	  }
> {
	const tenant = tenantIdSchema.parse(id);
	const row = await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
		.select({
			consecutiveFailures:
				d1Schema.tenantMaintenanceFailure.consecutiveFailures,
			lastError: d1Schema.tenantMaintenanceFailure.lastError,
			lastFailedAt: d1Schema.tenantMaintenanceFailure.lastFailedAt,
			lastSuccessAt: d1Schema.tenantMaintenanceFailure.lastSuccessAt
		})
		.from(d1Schema.tenantMaintenanceFailure)
		.where(
			and(
				eq(d1Schema.tenantMaintenanceFailure.tenant, tenant),
				eq(d1Schema.tenantMaintenanceFailure.pass, pass)
			)
		)
		.get();

	if (row === undefined) {
		return undefined;
	}

	return {
		consecutiveFailures: row.consecutiveFailures,
		lastError: row.lastError ?? undefined,
		lastFailedAt: row.lastFailedAt ?? undefined,
		lastSuccessAt: row.lastSuccessAt ?? undefined
	};
}

/**
The D1 reference edges, sorted for deterministic assertions.
*/
export async function blobReferenceRows(): Promise<
	{
		tenant: TenantId;
		cache: CacheScope;
		storePathHash: StorePathHash;
		generation: number;
		narHash: NixSha256HashString;
		cacheGeneration: CacheGeneration | null;
	}[]
> {
	const rows = await drizzleD1(env.CUPBOARD_DB, { schema: { blobReference } })
		.select({
			tenant: blobReference.tenant,
			cacheKind: blobReference.cacheKind,
			cacheName: blobReference.cacheName,
			storePathHash: blobReference.storePathHash,
			generation: blobReference.generation,
			narHash: blobReference.narHash,
			cacheGeneration: blobReference.cacheGeneration
		})
		.from(blobReference)
		.all();

	return rows
		.map((row) => ({
			tenant: row.tenant,
			cache: cacheScopeFromRow({
				kind: row.cacheKind,
				name: row.cacheName
			}),
			storePathHash: row.storePathHash,
			generation: row.generation,
			narHash: row.narHash,
			cacheGeneration: row.cacheGeneration
		}))
		.toSorted((left, right) =>
			`${left.storePathHash}:${String(left.generation)}` >
			`${right.storePathHash}:${String(right.generation)}`
				? 1
				: -1
		);
}

/**
The per-tenant blob-presence rows, sorted by NAR hash.
*/
export async function tenantBlobRows(): Promise<
	{ tenant: TenantId; narHash: NixSha256HashString; fileSize: number }[]
> {
	const rows = await drizzleD1(env.CUPBOARD_DB, { schema: { tenantBlob } })
		.select()
		.from(tenantBlob)
		.all();

	return rows.toSorted((left, right) =>
		byCodeUnit(left.narHash, right.narHash)
	);
}

export async function casObjectRows(): Promise<
	{ digest: Sha256HexDigest; size: number; deleteAfter: string | undefined }[]
> {
	const rows = await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
		.select({
			digest: d1Schema.casObject.digest,
			size: d1Schema.casObject.size,
			deleteAfter: d1Schema.casObject.deleteAfter
		})
		.from(d1Schema.casObject)
		.all();

	return rows
		.map((row) => ({ ...row, deleteAfter: row.deleteAfter ?? undefined }))
		.toSorted((left, right) => byCodeUnit(left.digest, right.digest));
}

export async function attestationReferenceRows(): Promise<
	{
		tenant: TenantId;
		cache: CacheScope;
		storePathHash: StorePathHash;
		generation: number;
		predicateType: string;
		digest: Sha256HexDigest;
	}[]
> {
	const rows = await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
		.select({
			tenant: d1Schema.attestationReference.tenant,
			cacheKind: d1Schema.attestationReference.cacheKind,
			cacheName: d1Schema.attestationReference.cacheName,
			storePathHash: d1Schema.attestationReference.storePathHash,
			generation: d1Schema.attestationReference.generation,
			predicateType: d1Schema.attestationReference.predicateType,
			digest: d1Schema.attestationReference.digest
		})
		.from(d1Schema.attestationReference)
		.all();

	return rows
		.map((row) => ({
			tenant: row.tenant,
			cache: cacheScopeFromRow({
				kind: row.cacheKind,
				name: row.cacheName
			}),
			storePathHash: row.storePathHash,
			generation: row.generation,
			predicateType: row.predicateType,
			digest: row.digest
		}))
		.toSorted((left, right) =>
			byCodeUnit(
				`${left.storePathHash}:${String(left.generation)}:${left.predicateType}`,
				`${right.storePathHash}:${String(right.generation)}:${right.predicateType}`
			)
		);
}

export async function tenantCasBlobRows(): Promise<
	{ tenant: TenantId; digest: Sha256HexDigest; size: number }[]
> {
	const rows = await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
		.select()
		.from(d1Schema.tenantCasBlob)
		.all();

	return rows.toSorted(
		(left, right) =>
			byCodeUnit(left.digest, right.digest) ||
			byCodeUnit(left.tenant, right.tenant)
	);
}

export async function pendingAttestationRows(): Promise<
	{ id: string; r2Key: string; expiresAt: string }[]
> {
	const rows = await runInDurableObject(
		fixtureWorkerServer(),
		(_instance, state) =>
			drizzle(state.storage, { schema: { pendingAttestations } })
				.select({
					id: pendingAttestations.id,
					r2Key: pendingAttestations.r2Key,
					expiresAt: pendingAttestations.expiresAt
				})
				.from(pendingAttestations)
				.all()
	);

	return rows.toSorted((left, right) => byCodeUnit(left.id, right.id));
}

/**
Publishes an attestation list object for a path, as the server does when a
bundle is attached to `generation`. Omit `generation` to reproduce a legacy
list object without generation metadata.
*/
export async function publishAttestationList(fields: {
	readonly cache?: CacheScope;
	readonly storePathHash: StorePathHash;
	readonly generation?: number;
	readonly attestations?: readonly unknown[];
}): Promise<void> {
	await env.BLOBS.put(
		attestationListObjectKey(
			fixtureTenant,
			fields.storePathHash,
			fields.cache ?? defaultCache()
		),
		JSON.stringify({ attestations: fields.attestations ?? [] }),
		fields.generation === undefined
			? undefined
			: {
					customMetadata: {
						[listGenerationMetadataKey]: String(fields.generation)
					}
				}
	);
}

export async function stageAttestationBundle(
	uploadId: string,
	bytes: Uint8Array
): Promise<R2ObjectKey> {
	const key = attestationStagingObjectKey(
		testPushId,
		uploadIdSchema.parse(uploadId)
	);
	await env.BLOBS.put(key, bytes);

	return key;
}

export async function fileAttestationReference(options: {
	readonly uploadId: string;
	readonly bytes: Uint8Array;
	readonly cache?: CacheScope;
	readonly storePathHash: StorePathHash;
	readonly generation: number;
	readonly predicateType?: string;
	readonly tenant?: string;
}): Promise<{
	digest: Sha256HexDigest;
	size: number;
	stagingKey: R2ObjectKey;
}> {
	const stagingKey = await stageAttestationBundle(
		options.uploadId,
		options.bytes
	);
	const measured = await testServerFor(
		options.tenant ?? fixtureTenant
	).measureAttestationBundle(stagingKey);
	const incarnation = await testServerFor(
		options.tenant ?? fixtureTenant
	).promoteAttestationBundle(stagingKey, measured);

	await testServerFor(
		options.tenant ?? fixtureTenant
	).reserveAttestationReference(
		{
			cache: options.cache ?? defaultCache(),
			storePathHash: options.storePathHash,
			generation: narInfoGenerationSchema.parse(options.generation),
			predicateType: predicateTypeSchema.parse(
				options.predicateType ?? 'https://slsa.dev/provenance/v1'
			),
			digest: measured.digest
		},
		measured.size,
		incarnation
	);

	return { ...measured, stagingKey };
}

/**
Marks every path of `server` as one that may have attestations. The tenant
object does this when it files a reference. A test that writes references to D1
directly, or through another object, calls this before a second cache commits
the path.
*/
export async function markPathsAttested(
	server: DurableObjectStub<CupboardServer>
): Promise<void> {
	await runInDurableObject(server, (instance) => {
		instance.context.db.update(narInfos).set({ hasAttestations: true }).run();
	});
}

/**
The fixture tenant's usage counters and quota, for asserting charge and credit.
*/
export async function tenantUsageRow(): Promise<
	| undefined
	| {
			bytes: number;
			narinfos: number;
			blobs: number;
			casBytes: number;
			casBlobs: number;
			quotaBytes: number | undefined;
	  }
> {
	const row = await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
		.select({
			bytes: d1Schema.tenantUsage.bytes,
			narinfos: d1Schema.tenantUsage.narinfos,
			blobs: d1Schema.tenantUsage.blobs,
			casBytes: d1Schema.tenantUsage.casBytes,
			casBlobs: d1Schema.tenantUsage.casBlobs,
			quotaBytes: d1Schema.tenantUsage.quotaBytes
		})
		.from(d1Schema.tenantUsage)
		.where(eq(d1Schema.tenantUsage.tenant, fixtureTenant))
		.get();

	if (row === undefined) {
		return undefined;
	}

	// An unset quota reads as undefined, so a test asserts it without a null literal.
	return { ...row, quotaBytes: row.quotaBytes ?? undefined };
}

/**
Whether a tenant still has a usage row, for asserting offboard finalisation.
*/
export async function isTenantUsagePresent(id: string): Promise<boolean> {
	const row = await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
		.select({ tenant: d1Schema.tenantUsage.tenant })
		.from(d1Schema.tenantUsage)
		.where(eq(d1Schema.tenantUsage.tenant, tenantIdSchema.parse(id)))
		.get();

	return row !== undefined;
}

/**
Models a deletion where the row transaction committed before D1 received the
queued cleanup. The captured reference edge remains in D1.
*/
export async function queueUnflushedNarInfoDeletion(fields: {
	readonly storePathHash: StorePathHash;
	readonly cache?: CacheScope;
}): Promise<void> {
	const scope = fields.cache ?? defaultCache();

	await runInDurableObject(currentServer(), (instance, state) => {
		const database = drizzle(state.storage, {
			schema: { narInfoDeletions, narInfos }
		});
		const cache = resolvedCache(instance.context, scope);

		database.transaction((tx) => {
			const row = tx
				.select({
					cacheId: narInfos.cacheId,
					storePathHash: narInfos.storePathHash,
					narHash: narInfos.narHash,
					generation: narInfos.generation
				})
				.from(narInfos)
				.where(
					and(
						eq(narInfos.cacheId, cache.id),
						eq(narInfos.storePathHash, fields.storePathHash)
					)
				)
				.get();

			const deletion = z
				.object({
					cacheId: cacheIdSchema,
					storePathHash: storePathHashSchema,
					narHash: nixSha256HashSchema,
					generation: z.number()
				})
				.parse(row);
			expect({
				cache: instance.context.cacheRepository.scopeForId(cache.id),
				storePathHash: deletion.storePathHash
			}).toStrictEqual({
				cache: scope,
				storePathHash: fields.storePathHash
			});

			tx.delete(narInfos)
				.where(
					and(
						eq(narInfos.cacheId, deletion.cacheId),
						eq(narInfos.storePathHash, deletion.storePathHash)
					)
				)
				.run();
			const createdAt = new Date();
			tx.insert(narInfoDeletions)
				.values({
					cacheId: cache.id,
					storePathHash: deletion.storePathHash,
					narHash: deletion.narHash,
					generation: narInfoGenerationSchema.parse(deletion.generation),
					createdAt: isoTimestamp(createdAt)
				})
				.onConflictDoNothing()
				.run();
		});
	});
}

export async function seedNarInfoDeletion(fields: {
	readonly storePathHash: StorePathHash;
	readonly narHash: NixSha256HashString;
	readonly generation: number;
}): Promise<void> {
	const createdAt = new Date();
	await runInDurableObject(currentServer(), (instance, state) => {
		const cache = resolvedCache(instance.context);

		drizzle(state.storage, { schema: { narInfoDeletions } })
			.insert(narInfoDeletions)
			.values({
				cacheId: cache.id,
				storePathHash: fields.storePathHash,
				narHash: fields.narHash,
				generation: narInfoGenerationSchema.parse(fields.generation),
				createdAt: isoTimestamp(createdAt)
			})
			.onConflictDoNothing()
			.run();
	});
}

// The queued narinfo-deletion markers, sorted by store-path hash. A surviving
// marker is the durable record of an in-flight delete the repair pass re-drives.
export async function narInfoDeletionRows(): Promise<
	{
		cache: CacheScope;
		storePathHash: StorePathHash;
		narHash: NixSha256HashString;
		generation: number;
	}[]
> {
	return runInDurableObject(currentServer(), (instance, state) =>
		drizzle(state.storage, { schema: { narInfoDeletions } })
			.select({
				cacheId: narInfoDeletions.cacheId,
				storePathHash: narInfoDeletions.storePathHash,
				narHash: narInfoDeletions.narHash,
				generation: narInfoDeletions.generation
			})
			.from(narInfoDeletions)
			.all()
			.map((row) => ({
				cache: instance.context.cacheRepository.scopeForId(row.cacheId),
				storePathHash: row.storePathHash,
				narHash: row.narHash,
				generation: row.generation
			}))
			.toSorted((left, right) =>
				byCodeUnit(left.storePathHash, right.storePathHash)
			)
	);
}

// Deletes a committed narinfo row directly, leaving its D1 edge, shared fact and
// R2 object behind: the cross-store state a delete leaves after its row
// transaction but before the repair retires the edge and object.
export async function deleteNarInfoRow(
	storePathHash: StorePathHash
): Promise<void> {
	await runInDurableObject(currentServer(), (_instance, state) => {
		drizzle(state.storage, { schema: { narInfos } })
			.delete(narInfos)
			.where(eq(narInfos.storePathHash, storePathHash))
			.run();
	});
}

// Deletes a shared blob's `blob_state` fact directly while leaving its R2 object,
// standing in for the residue a reaper crash leaves between the D1 delete and the
// R2 delete: an orphan object with no fact, which the next promote must adopt.
export async function deleteBlobState(
	narHash: NixSha256HashString
): Promise<void> {
	const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
	const registryFilter = and(
		eq(d1Schema.objectIncarnation.kind, 'nar'),
		eq(d1Schema.objectIncarnation.objectId, narHash)
	);

	await database.batch([
		database
			.update(d1Schema.objectIncarnation)
			.set({ state: 'absent' })
			.where(registryFilter),
		database.delete(blobState).where(eq(blobState.narHash, narHash))
	]);
}

export async function deleteBlobReferenceEdge(
	storePathHash: StorePathHash,
	generation: number
): Promise<void> {
	const captured = narInfoGenerationSchema.parse(generation);

	await drizzleD1(env.CUPBOARD_DB, { schema: { blobReference } })
		.delete(blobReference)
		.where(
			and(
				eq(blobReference.storePathHash, storePathHash),
				eq(blobReference.generation, captured)
			)
		)
		.run();
}

/**
The generation stamped on a committed narinfo, or undefined if absent.
*/
export async function narInfoGeneration(
	storePathHash: StorePathHash
): Promise<number | undefined> {
	return runInDurableObject(currentServer(), (_instance, state) => {
		const row = drizzle(state.storage, { schema: { narInfos } })
			.select({ generation: narInfos.generation })
			.from(narInfos)
			.where(eq(narInfos.storePathHash, storePathHash))
			.get();

		return row?.generation;
	});
}

export function scheduledController(): ScheduledController {
	return {
		cron: '0 4 * * *',
		noRetry() {
			return;
		},
		scheduledTime: Date.now()
	};
}

export function fixtureWorkerServer(): DurableObjectStub<CupboardServer> {
	return tenantServer(env, fixtureTenant);
}

/**
The path for a cache-scoped route: the bare suffix for the default cache, and
the suffix under `/cache/<name>` for a named one.
*/
export function cacheScopedPath(cache: CacheScope, suffix: string): string {
	if (cache.kind === 'default') {
		return suffix;
	}

	return `/cache/${cache.name}${suffix}`;
}

// A push id signed with the test signing key (the PUSH_ID_SIGNING_KEY the worker
// pool binds) over a fixed nonce, so a negotiated decision's staging key under
// `staging/<pushId>/` is deterministic to assert. The server verifies it exactly
// as production would.
const testPushIdSigningKey = pushIdSigningKeySchema.parse(
	'test-push-id-signing-key'
);
// A different `nonceFill` produces the push ID of another push for the same
// tenant.
export async function testPushIdFor(
	tenant: string,
	nonceFill = 0,
	expiresAtSeconds = 0xff_ff_ff_ff
): Promise<PushId> {
	return testPushIdExpiringAt(tenant, nonceFill, expiresAtSeconds * 1000);
}

export async function testPushIdExpiringAt(
	tenant: string,
	nonceFill: number,
	expiresAtMilliseconds: number
): Promise<PushId> {
	return issuePushId(
		testPushIdSigningKey,
		tenantIdSchema.parse(tenant),
		expiresAtMilliseconds,
		pushIdNonceSchema.parse(new Uint8Array(16).fill(nonceFill))
	);
}

// The v2 push ID that a server issued before v3 push IDs, which records its
// expiry in whole seconds.
export async function testV2PushIdFor(
	tenant: string,
	nonceFill: number,
	expiresAtSeconds: number
): Promise<PushId> {
	return issueV2PushId(
		testPushIdSigningKey,
		tenantIdSchema.parse(tenant),
		expiresAtSeconds,
		pushIdNonceSchema.parse(new Uint8Array(16).fill(nonceFill))
	);
}

export const testPushId = await testPushIdFor('v1');

export async function negotiateUploads(
	token: string,
	paths: readonly UploadPathMetadata[],
	cache: CacheScope = defaultCache(),
	shouldReportGrace = false
): Promise<UploadNegotiateResponseInput> {
	const response = await authorisedFetch(
		cacheScopedPath(cache, '/uploads'),
		token,
		{
			body: JSON.stringify({
				pushId: testPushId,
				paths: paths.map((path) => uploadPathNegotiation(path))
			}),
			headers: {
				'content-type': 'application/json',
				...acceptedUploadCapabilities(paths, shouldReportGrace)
			},
			method: 'POST'
		}
	);

	expect(response.status, await response.clone().text()).toBe(StatusCodes.OK);

	return uploadNegotiateResponseSchema.parse(await response.json());
}

// The capabilities that a client accepts on a negotiation: grace facts when
// asked for, and `build-inputs-v1` whenever a path has build inputs.
function acceptedUploadCapabilities(
	paths: readonly UploadPathMetadata[],
	shouldReportGrace: boolean
): Record<string, string> {
	const capabilities = [
		...(shouldReportGrace ? [uploadGraceFactsCapability] : []),
		...(paths.some((path) => path.buildInputs !== undefined)
			? [buildInputsCapability]
			: [])
	];

	return capabilities.length === 0
		? {}
		: { [acceptCapabilitiesHeader]: capabilities.join(',') };
}

// Drives a single-path negotiate straight at a Durable Object instance, for a
// test that needs the request and its cost on the same object call.
export function negotiateViaInstance(
	instance: { fetch(request: Request): Promise<Response> },
	token: string,
	storePathHash: string,
	cache: CacheScope = defaultCache()
): Promise<Response> {
	const metadata = uploadMetadata({ storePathHash, fileSize: 1 });
	const url = new URL(cacheScopedPath(cache, '/uploads'), currentOrigin());
	const request = new Request(url, {
		method: 'POST',
		headers: {
			authorization: `Bearer ${token}`,
			'content-type': 'application/json'
		},
		body: JSON.stringify({
			pushId: testPushId,
			paths: [uploadPathNegotiation(metadata)]
		})
	});

	return instance.fetch(request);
}

export async function negotiateViaWorker(
	token: string,
	paths: readonly UploadPathMetadata[]
): Promise<UploadNegotiateResponseInput> {
	const response = await authorisedWorkerFetch('/uploads', token, {
		body: JSON.stringify({
			pushId: testPushId,
			paths: paths.map((path) => uploadPathNegotiation(path))
		}),
		headers: {
			'content-type': 'application/json'
		},
		method: 'POST'
	});

	expect(response.status).toBe(StatusCodes.OK);

	return uploadNegotiateResponseSchema.parse(await response.json());
}

/**
Pushes one path without making assertions against the upload expiry clock.
*/
export async function pushPath(
	token: string,
	metadata: UploadPathMetadata,
	options: {
		readonly cache?: CacheScope;
		readonly nar?: VerifiableNar;
	} = {}
): Promise<void> {
	const { cache = defaultCache(), nar } = options;
	const decision = singleDecision(
		await negotiateUploads(token, [metadata], cache)
	);

	if (decision.action === 'skip') {
		return;
	}

	if (decision.action === 'upload') {
		await putNarBytes(decision.r2Key, nar);
	}

	await commitUpload(token, decision.uploadId, { cache });
}

/**
Publishes `paths`, which must share one NAR, faster than pushing each one.
The first path uploads the NAR, and the others commit against it in one
commit session, 100 at a time.
*/
export async function pushSharedNarPaths(
	token: string,
	paths: readonly UploadPathMetadata[]
): Promise<void> {
	const [first, ...rest] = paths;
	if (first === undefined) {
		return;
	}
	await pushPath(token, first);
	if (rest.length === 0) {
		return;
	}

	const session = await openCommitSession(token);
	try {
		for (const page of chunk(rest, 100)) {
			const { uploads } = await negotiateUploads(token, page);
			const commits = [];
			for (const decision of uploads) {
				if (decision.action === 'commit') {
					commits.push({
						uploadId: decision.uploadId,
						storePathHash: decision.storePathHash,
						narHash: decision.narHash
					});
				}
			}
			session.send({ op: 'commit-batch', commits });
			const frames = [];
			for (const _commit of commits) {
				const frame = await session.nextFrame();
				frames.push(frame.ev);
			}
			expect(frames).toStrictEqual(page.map(() => 'settled'));
		}
	} finally {
		await closeSessionAndWait(session.socket);
	}
}

export async function pushPathToTenant(
	tenant: TenantId,
	token: string,
	metadata: UploadPathMetadata,
	options: {
		readonly nar?: VerifiableNar;
		readonly cache?: CacheScope;
	} = {}
): Promise<void> {
	const { nar, cache = defaultCache() } = options;
	const pushId = await testPushIdFor(tenant);
	const negotiated = await tenantWorkerFetch(
		tenant,
		cacheScopedPath(cache, '/uploads'),
		token,
		{
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				pushId,
				paths: [uploadPathNegotiation(metadata)]
			})
		}
	);

	expect(negotiated.status).toBe(StatusCodes.OK);
	const decision = singleDecision(
		uploadNegotiateResponseSchema.parse(await negotiated.json())
	);

	if (decision.action === 'skip') {
		return;
	}

	if (decision.action === 'upload') {
		await putNarBytes(decision.r2Key, nar);
	}

	const committed = await commitUploadViaWorker(token, decision.uploadId, {
		tenant,
		cache
	});

	expect(committed.status).toBe('committed');
}

/**
Negotiates, uploads and commits a tenant path through the Worker, returning the
HTTP status the commit refusal carried (or OK when it settles), so a test can
assert a commit that the Durable Object refuses (for example one settling after
offboarding began).
*/
export async function attemptPushToTenant(
	tenant: TenantId,
	token: string,
	metadata: UploadPathMetadata,
	nar?: VerifiableNar
): Promise<number> {
	const pushId = await testPushIdFor(tenant);
	const negotiated = await tenantWorkerFetch(tenant, '/uploads', token, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			pushId,
			paths: [uploadPathNegotiation(metadata)]
		})
	});

	expect(negotiated.status).toBe(StatusCodes.OK);
	const decision = expectSingleUploadDecision(
		uploadNegotiateResponseSchema.parse(await negotiated.json()),
		metadata,
		pushId
	);

	await putNarBytes(decision.r2Key, nar);

	const upgraded = await tenantWorkerFetch(tenant, '/commit', token, {
		headers: { upgrade: 'websocket' }
	});

	const switchingProtocols: number = StatusCodes.SWITCHING_PROTOCOLS;

	if (upgraded.status !== switchingProtocols) {
		return upgraded.status;
	}

	try {
		await completeCommitSession(
			commitSessionFromResponse(upgraded),
			decision.uploadId,
			() => verifyUploadPass(tenant, decision.uploadId),
			{}
		);
	} catch (error) {
		if (error instanceof CommitSocketError) {
			return error.status;
		}

		throw error;
	}

	return StatusCodes.OK;
}

// Leave the upload pending so a test can run scheduled verification for the
// named tenant without first opening a commit session.
export async function stageDeferredForTenant(
	tenant: TenantId,
	token: string,
	metadata: UploadPathMetadata,
	nar?: VerifiableNar
): Promise<UploadId> {
	const pushId = await testPushIdFor(tenant);
	const negotiated = await tenantWorkerFetch(tenant, '/uploads', token, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			pushId,
			paths: [uploadPathNegotiation(metadata)]
		})
	});

	expect(negotiated.status).toBe(StatusCodes.OK);
	const decision = expectSingleUploadDecision(
		uploadNegotiateResponseSchema.parse(await negotiated.json()),
		metadata,
		pushId
	);

	await putNarBytes(decision.r2Key, nar);
	await markUploadPendingVerification(decision.uploadId, testServerFor(tenant));

	return decision.uploadId;
}

function tenantWorkerFetch(
	tenant: TenantId,
	path: string,
	token: string,
	init: RequestInit
): Promise<Response> {
	const headers = new Headers(init.headers);
	headers.set('authorization', `Bearer ${token}`);

	return handlerFetch(`/t/${tenant}${path}`, { init: { ...init, headers } });
}

/**
What the commit socket said when it refused the commit.
*/
export class CommitSocketError extends Error {
	public readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
		this.name = 'CommitSocketError';
	}
}

/**
The HTTP response that refused a commit WebSocket upgrade.
*/
export class CommitUpgradeError extends Error {
	public readonly status: number;
	constructor(status: number) {
		super(`Commit WebSocket upgrade failed with HTTP ${String(status)}`);
		this.status = status;
		this.name = 'CommitUpgradeError';
	}
}

/**
A deferred upload's verification settled on a non-servable verdict.
*/
export class CommitVerdictError extends Error {
	public readonly verdict: string;
	constructor(verdict: string) {
		super(`Upload verification settled on ${verdict}`);
		this.verdict = verdict;
		this.name = 'CommitVerdictError';
	}
}

/**
The commit socket conversation departed from the frame protocol.
*/
export class CommitSocketProtocolError extends Error {
	constructor(detail: string) {
		super(`Commit socket protocol violation: ${detail}`);
		this.name = 'CommitSocketProtocolError';
	}
}

/**
Accepts the client end of a commit upgrade and returns it alongside a frame
reader. The listener attaches before `accept()` so no frame the server sent
during the commit transition is missed.
*/
export interface CommitConversation {
	readonly socket: WebSocket;
	readonly send: (request: CommitSessionRequestInput) => void;
	readonly nextFrame: () => Promise<CommitSessionFrame>;
	readonly diagnostics: () => {
		readonly socketState: number;
		readonly queuedFrames: number;
		readonly pendingReaders: number;
		readonly closed: boolean;
	};
	// The capability header the 101 carried, which is where a credited session's
	// opening grant is advertised.
	readonly capabilities: string | null;
}

export function commitSessionFromResponse(
	response: Response
): CommitConversation {
	const switchingProtocolsStatus: number = StatusCodes.SWITCHING_PROTOCOLS;

	if (response.status !== switchingProtocolsStatus) {
		throw new CommitUpgradeError(response.status);
	}

	const socket = response.webSocket;

	if (socket === null) {
		throw new CommitSocketProtocolError(
			'the upgrade response did not include a WebSocket'
		);
	}

	let closeError: CommitSocketProtocolError | undefined;
	const frames: CommitSessionFrame[] = [];
	const waiters: {
		resolve: (frame: CommitSessionFrame) => void;
		reject: (reason: Error) => void;
	}[] = [];

	socket.addEventListener('message', (event) => {
		const frame = commitSessionFrameSchema.parse(
			JSON.parse(String(event.data))
		);
		const waiter = waiters.shift();

		if (waiter === undefined) {
			frames.push(frame);
		} else {
			waiter.resolve(frame);
		}
	});
	socket.addEventListener('close', () => {
		closeError = new CommitSocketProtocolError(
			'the socket closed before the frame'
		);
		const pending = [...waiters];
		waiters.length = 0;
		for (const waiter of pending) {
			waiter.reject(closeError);
		}
	});
	socket.accept();

	const nextFrame = (): Promise<CommitSessionFrame> => {
		const queued = frames.shift();

		if (queued !== undefined) {
			return Promise.resolve(queued);
		}

		if (closeError !== undefined) {
			return Promise.reject(closeError);
		}

		const waiter = Promise.withResolvers<CommitSessionFrame>();
		waiters.push(waiter);

		return waiter.promise;
	};

	const send = (request: CommitSessionRequestInput): void => {
		socket.send(JSON.stringify(request));
	};

	return {
		socket,
		send,
		nextFrame,
		diagnostics: () => ({
			socketState: socket.readyState,
			queuedFrames: frames.length,
			pendingReaders: waiters.length,
			closed: closeError !== undefined
		}),
		capabilities: response.headers.get(commitCapabilitiesHeader)
	};
}

// The client declares these capabilities during the upgrade when it asks the
// server to pace commits. A legacy session does not use server-side pacing or
// credit accounting.
export const commitCreditAccept = `${commitBatchCapability},${commitCreditCapability}`;

/**
Opens a push's commit session WebSocket against the Durable Object stub.
*/
export async function openCommitSession(
	token: string,
	cache: CacheScope = defaultCache(),
	accepted?: string
): Promise<CommitConversation> {
	const response = await fetchPath(cacheScopedPath(cache, '/commit'), {
		headers: {
			authorization: `Bearer ${token}`,
			upgrade: 'websocket',
			...(accepted !== undefined && {
				[commitAcceptCapabilitiesHeader]: accepted
			})
		}
	});

	return commitSessionFromResponse(response);
}

// Closes a session socket and waits for the close handshake to complete, so
// the server has handled the close before the caller opens another session; a
// close still in flight counts against the commit sockets the tenant holds.
export function closeSessionAndWait(socket: WebSocket): Promise<void> {
	if (socket.readyState === WebSocket.READY_STATE_CLOSED) {
		return Promise.resolve();
	}

	return new Promise((resolve) => {
		socket.addEventListener('close', () => {
			resolve();
		});
		socket.close();
	});
}

/**
The server's answer to the request that {@link framesThroughProbe} sends.
*/
export const probeAnswer: CommitSessionFrame = {
	ev: 'unsupported',
	op: 'request-credit'
};

/**
Sends `request-credit` on a session that did not negotiate credit, which the
server answers with an `unsupported` frame whatever the state of the session's
cache. Returns the session's frames up to and including that answer. The
server sends a session's frames in order, so the result includes every frame
that the server sent before it received the request.
*/
export async function framesThroughProbe(
	session: CommitConversation
): Promise<CommitSessionFrame[]> {
	session.send({ op: 'request-credit', entries: 1 });
	const frames: CommitSessionFrame[] = [];

	for (;;) {
		const frame = await session.nextFrame();
		frames.push(frame);
		if (frame.ev === 'unsupported') {
			return frames;
		}
	}
}

export class CommitFixturePassesExhaustedError extends Error {
	public readonly uploadId: UploadId;
	public readonly server: string;
	public readonly passes: number;
	public readonly conversation: ReturnType<CommitConversation['diagnostics']>;
	constructor(
		uploadId: UploadId,
		server: string,
		passes: number,
		conversation: ReturnType<CommitConversation['diagnostics']>
	) {
		super(
			`The commit fixture used all ${String(passes)} verification passes for upload ${uploadId} on ${server} without a verdict. Conversation state: ${JSON.stringify(conversation)}`
		);
		this.uploadId = uploadId;
		this.server = server;
		this.passes = passes;
		this.conversation = conversation;
		this.name = 'CommitFixturePassesExhaustedError';
	}
}

type CommitFixturePhase = 'initial frame' | 'verdict' | 'close';

/**
Identifies a commit fixture that was still waiting when its test ended, as
happens when the Vitest hang limit stops a test that never gets a frame.
*/
export class CommitFixtureStalledError extends Error {
	public readonly phase: CommitFixturePhase;
	public readonly uploadId: UploadId;
	public readonly server: string;
	public readonly conversation: ReturnType<CommitConversation['diagnostics']>;
	constructor(
		phase: CommitFixturePhase,
		uploadId: UploadId,
		server: string,
		conversation: ReturnType<CommitConversation['diagnostics']>
	) {
		super(
			`The commit fixture was still waiting for ${phase} for upload ${uploadId} on ${server} when its test ended. Conversation state: ${JSON.stringify(conversation)}`
		);
		this.phase = phase;
		this.uploadId = uploadId;
		this.server = server;
		this.conversation = conversation;
		this.name = 'CommitFixtureStalledError';
	}
}

export const maxVerificationPasses = 100;
type VerificationPassAcknowledgement = 'pending' | 'complete';

async function verifyUploadPass(
	tenant: TenantId,
	uploadId: UploadId
): Promise<VerificationPassAcknowledgement> {
	await verifyTenant(rootLogger(), env, new NarReadBufferPool(), tenant);
	const verdict = await pendingUploadVerdictAt(
		tenantServer(env, tenant),
		uploadId
	);
	const pendingVerdicts: readonly (string | null | undefined)[] = [
		'pending',
		'committing'
	];

	return pendingVerdicts.includes(verdict) ? 'pending' : 'complete';
}

/**
Concurrent promotion can leave an upload pending after verification. The
test pool does not deliver verification queue messages, and alarm fences
disable the backstop. This fixture therefore runs another pass while the
stored verdict is pending.
*/
async function verifyUntilFrame(
	conversation: CommitConversation,
	uploadId: UploadId,
	runVerification: () => Promise<VerificationPassAcknowledgement>
): Promise<CommitSessionFrame> {
	const frame = conversation.nextFrame();
	const arrival = { isSettled: false };
	void frameArrival(frame).then(() => {
		arrival.isSettled = true;
	});

	for (let pass = 0; pass < maxVerificationPasses; pass += 1) {
		if (arrival.isSettled) {
			return frame;
		}

		const acknowledgement = await runVerification();

		if (acknowledgement === 'complete') {
			return frame;
		}
	}

	if (arrival.isSettled) {
		return frame;
	}

	throw new CommitFixturePassesExhaustedError(
		uploadId,
		harness.serverName,
		maxVerificationPasses,
		conversation.diagnostics()
	);
}

/**
Resolves once `frame` settles. The caller of {@link verifyUntilFrame}
receives a rejected frame, so this promise does not reject.
*/
async function frameArrival(frame: Promise<CommitSessionFrame>): Promise<void> {
	try {
		await frame;
	} catch {
		// The caller awaits `frame` and receives the rejection.
	}
}

// Sends a commit operation and waits for its response. For a deferred upload,
// the helper runs the verification passes that the queue runs in production and
// waits for the verdict. With `wait: false`, it returns `pending` immediately.
// The helper closes the session after every result or error. When Vitest ends
// a test that never gets a frame, the cleanup that the helper registers closes
// the session and fails with the phase that stalled. `registerCleanup` defaults
// to `onTestFinished`.
export async function completeCommitSession(
	conversation: CommitConversation,
	uploadId: UploadId,
	runVerification: () => Promise<VerificationPassAcknowledgement>,
	options: {
		readonly wait?: boolean;
		readonly registerCleanup?: (cleanup: () => Promise<void>) => void;
	}
): Promise<CommitResponseInput> {
	const { socket, send, nextFrame } = conversation;
	let stalledPhase: CommitFixturePhase | undefined = 'initial frame';
	(options.registerCleanup ?? onTestFinished)(() => {
		if (stalledPhase === undefined) {
			return Promise.resolve();
		}

		const stalled = new CommitFixtureStalledError(
			stalledPhase,
			uploadId,
			harness.serverName,
			conversation.diagnostics()
		);
		// The tenant object that stalled the commit may not complete the close
		// handshake either, so the cleanup starts the close and does not wait.
		void closeSessionAndWait(socket);

		return Promise.reject(stalled);
	});

	try {
		send({ op: 'commit', uploadId });
		const first = await nextFrame();

		if (first.ev === 'settled') {
			return first.response;
		}

		if (first.ev === 'error') {
			throw new CommitSocketError(first.status, first.message);
		}

		if (first.ev !== 'deferred') {
			throw new CommitSocketProtocolError(
				`unexpected first frame: ${first.ev}`
			);
		}

		if (options.wait === false) {
			return {
				storePathHash: first.storePathHash,
				narHash: first.narHash,
				status: 'pending'
			};
		}

		stalledPhase = 'verdict';
		const verdict = await verifyUntilFrame(
			conversation,
			uploadId,
			runVerification
		);

		if (verdict.ev !== 'verdict') {
			throw new CommitSocketProtocolError(`unexpected frame: ${verdict.ev}`);
		}

		if (verdict.status !== 'servable') {
			throw new CommitVerdictError(verdict.status);
		}

		return {
			storePathHash: first.storePathHash,
			narHash: first.narHash,
			status: 'committed'
		};
	} finally {
		stalledPhase = 'close';
		await closeSessionAndWait(socket);
		stalledPhase = undefined;
	}
}

/**
Commits an upload over the session WebSocket the way a client does, against
the Durable Object stub. A deferred upload's verification is driven
synchronously and the verdict awaited, so callers see the settled
`committed` result; `wait: false` returns the deferral as `pending`
instead. A refused commit throws {@link CommitSocketError} with the status
the error frame carried; a non-servable verdict throws
{@link CommitVerdictError}.
*/
export async function commitUpload(
	token: string,
	uploadId: UploadId,
	options: {
		readonly cache?: CacheScope;
		readonly wait?: boolean;
	} = {}
): Promise<CommitResponseInput> {
	const { cache = defaultCache(), wait } = options;
	const conversation = await openCommitSession(token, cache);

	return completeCommitSession(
		conversation,
		uploadId,
		() => verifyUploadPass(currentServerTenant(), uploadId),
		{ wait }
	);
}

/**
Runs a commit that the server is expected to refuse. Returns the rejection so
the test can compare it structurally. Fails if the commit succeeds, and a
deferral counts as success: with `wait: false` it is returned as `pending`
without running verification.
*/
export async function commitUploadRejection(
	token: string,
	uploadId: UploadId,
	options: {
		readonly cache?: CacheScope;
		readonly wait?: boolean;
	} = {}
): Promise<unknown> {
	const { cache = defaultCache(), wait } = options;
	let result:
		| { kind: 'committed'; response: Awaited<ReturnType<typeof commitUpload>> }
		| { kind: 'rejected'; error: unknown };
	try {
		result = {
			kind: 'committed',
			response: await commitUpload(token, uploadId, { cache, wait })
		};
	} catch (error: unknown) {
		result = { kind: 'rejected', error };
	}

	expect({
		kind: result.kind,
		uploadId
	}).toStrictEqual({
		kind: 'rejected',
		uploadId
	});

	if (result.kind === 'rejected') {
		return result.error;
	}

	return result.response;
}

/**
As {@link commitUpload}, routed through the Worker like a real client.
*/
export async function commitUploadViaWorker(
	token: string,
	uploadId: UploadId,
	options: {
		readonly wait?: boolean;
		readonly tenant?: string;
		readonly cache?: CacheScope;
	} = {}
): Promise<CommitResponseInput> {
	const tenant = tenantIdSchema.parse(options.tenant ?? fixtureTenant);
	const socketPath = cacheScopedPath(
		options.cache ?? defaultCache(),
		'/commit'
	);
	const response = await tenantWorkerFetch(tenant, socketPath, token, {
		headers: { upgrade: 'websocket' }
	});

	return completeCommitSession(
		commitSessionFromResponse(response),
		uploadId,
		() => verifyUploadPass(tenant, uploadId),
		options
	);
}

export async function commitPath(
	token: string,
	metadata: UploadPathMetadata,
	nar?: VerifiableNar
): Promise<void> {
	const upload = expectSingleUploadDecision(
		await negotiateUploads(token, [metadata]),
		metadata
	);
	await putNarBytes(upload.r2Key, nar);
	await commitUpload(token, upload.uploadId);
}

export async function commitSharedPath(
	token: string,
	metadata: UploadPathMetadata
): Promise<void> {
	const decision = expectSingleCommitDecision(
		await negotiateUploads(token, [metadata]),
		metadata
	);
	await commitUpload(token, decision.uploadId);
}

export async function deletePath(
	token: string,
	storePathHash: StorePathHash
): Promise<DeletePathResponseInput> {
	const response = await authorisedFetch(`/paths/${storePathHash}`, token, {
		method: 'DELETE'
	});

	expect(response.status).toBe(StatusCodes.OK);

	return pathDeletionResponseSchema.parse(await response.json());
}

export async function setRoot(
	token: string,
	fields: RootSetBodyInput & { readonly name: string }
): Promise<RootSetResponseInput> {
	const { name, ...body } = fields;
	const response = await authorisedFetch(
		`/roots/${encodeURIComponent(name)}`,
		token,
		{
			body: JSON.stringify(body),
			headers: { 'content-type': 'application/json' },
			method: 'PUT'
		}
	);

	expect(response.status).toBe(StatusCodes.OK);

	return rootSetResponseSchema.parse(await response.json());
}

export async function listRoots(
	token: string,
	options: { readonly cursor?: string; readonly limit?: number } = {}
): Promise<RootListResponseInput> {
	const response = await authorisedFetch(
		`/roots${listPageQuery(options)}`,
		token
	);

	expect(response.status).toBe(StatusCodes.OK);

	return rootListResponseSchema.parse(await response.json());
}

/**
One page of a root's targets, with the per-target serve probe applied.
*/
export async function listRootTargets(
	token: string,
	name: string,
	options: { readonly cursor?: string; readonly limit?: number } = {}
): Promise<z.output<typeof rootTargetsPageSchema>> {
	const response = await authorisedFetch(
		`/roots/${encodeURIComponent(name)}/targets${listPageQuery(options)}`,
		token
	);

	expect(response.status).toBe(StatusCodes.OK);

	return rootTargetsPageSchema.parse(await response.json());
}

function listPageQuery(options: {
	readonly cursor?: string;
	readonly limit?: number;
}): string {
	const query = new URLSearchParams({
		...(options.cursor !== undefined && { cursor: options.cursor }),
		...(options.limit !== undefined && { limit: String(options.limit) })
	}).toString();

	return query === '' ? '' : `?${query}`;
}

export async function removeRoot(
	token: string,
	name: string
): Promise<RootRemoveResponseInput> {
	const response = await authorisedFetch(
		`/roots/${encodeURIComponent(name)}`,
		token,
		{
			method: 'DELETE'
		}
	);

	expect(response.status).toBe(StatusCodes.OK);

	return rootRemoveResponseSchema.parse(await response.json());
}

export async function runGcResult(): Promise<GcResult> {
	const token = await initialise();
	const response = await authorisedFetch('/gc', token, { method: 'POST' });

	expect(response.status).toBe(StatusCodes.OK);

	return gcResponseSchema.parse(await response.json());
}

/**
Calls the HTTP GC route from an origin that has no edge-cache purge binding.
*/
export async function runGcFromInternalOrigin(): Promise<void> {
	const token = await initialise();
	const response = await harness.server.fetch(new URL('/gc', internalOrigin), {
		headers: { authorization: `Bearer ${token}` },
		method: 'POST'
	});

	expect(response.status).toBe(StatusCodes.OK);
	await response.text();
}

export function afterGrace(): Date {
	return new Date(testBase.getTime() + blobReaperGraceMs + 60_000);
}

async function runReaperToCompletion(
	run: (
		logger: Logger,
		env: Env,
		batchSize: number,
		continueReaper: (phase: ObjectReaperPhase) => Promise<void>,
		phase: ObjectReaperPhase
	) => Promise<number>,
	logger: Logger,
	targetEnv: Env,
	batchSize: number
): Promise<number> {
	let deleted = 0;
	let phase: ObjectReaperPhase | undefined = 'delete-existing';

	while (phase !== undefined) {
		let continuation: ObjectReaperPhase | undefined;
		deleted += await run(
			logger,
			targetEnv,
			batchSize,
			(next) => {
				continuation = next;

				return Promise.resolve();
			},
			phase
		);
		phase = continuation;
	}

	return deleted;
}

export function runBlobReaperToCompletion(
	logger: Logger,
	targetEnv: Env,
	batchSize: number = blobReaperBatchSize
): Promise<number> {
	return runReaperToCompletion(runBlobReaper, logger, targetEnv, batchSize);
}

export function runCasReaperToCompletion(
	logger: Logger,
	targetEnv: Env,
	batchSize: number = blobReaperBatchSize
): Promise<number> {
	return runReaperToCompletion(runCasReaper, logger, targetEnv, batchSize);
}

/**
Drains the attestation inheritance queue once, as the maintenance alarm
does. A test that drives alarms by hand calls this to empty the queue, so the
inheritance pass does not take the next alarm.
*/
export async function drainAttestationInheritance(
	server: DurableObjectStub<CupboardServer> = currentServer()
): Promise<void> {
	await runInDurableObject(server, async (instance) => {
		const context = instance.context;

		const service = new AttestationsService(
			context,
			new CacheRegistrationService(context),
			new AttestationCasService(context),
			new NarInfoObjectsService(context)
		);

		await asOneInvocation(() => service.drainInheritanceQueue(rootLogger()));
	});
}

// Runs the reaper to completion against the current server: a first GC pass arms
// the unreferenced shared blobs, then time advances past the grace and a second
// pass collects them. Tests anchored at `testBase` use this to assert blob
// reclamation under the two-pass grace model. Requires fake timers.
export async function reapBlobsPastGrace(): Promise<void> {
	// Repair pass first: the owning Durable Object flushes any delete markers and
	// retires edges. Then the Worker reaper arms the now-unreferenced blobs and,
	// past the grace, collects them.
	await currentServer().runGarbageCollection();
	await runBlobReaperToCompletion(rootLogger(), env);
	vi.setSystemTime(afterGrace());
	await runBlobReaperToCompletion(rootLogger(), env);
}

export async function fetchNarInfo(
	storePathHash: StorePathHash
): Promise<NarInfo> {
	const response = await readFetch(`/${storePathHash}.narinfo`);

	expect(response.status).toBe(StatusCodes.OK);

	return NarInfo.parse(await response.text());
}

export async function expectNarResponse(
	hash: string,
	method: 'GET' | 'HEAD'
): Promise<void> {
	const narHash = nixSha256HashSchema.parse(decodeURIComponent(hash));
	const response = await readFetch(`/${await currentNarObjectKey(narHash)}`, {
		init: { method }
	});
	const etag = response.headers.get('etag');

	expect({
		status: response.status,
		cacheControl: response.headers.get('cache-control'),
		contentLength: response.headers.get('content-length'),
		contentType: response.headers.get('content-type'),
		etag: typeof etag,
		lastModified: response.headers.get('last-modified') ?? undefined
	}).toStrictEqual({
		status: StatusCodes.OK,
		cacheControl: 'public, max-age=31536000, immutable',
		contentLength: String(narBytes.length),
		contentType: 'application/zstd',
		etag: 'string',
		lastModified: undefined
	});

	const body = new Uint8Array(await response.arrayBuffer());

	expect([...body]).toStrictEqual(method === 'HEAD' ? [] : [...narBytes]);
}

export async function expectConditionalNotModified(
	pathname: string,
	fetcher: (
		pathname: string,
		init?: RequestInit
	) => Promise<Response> = fetchPath
): Promise<void> {
	const fresh = await fetcher(pathname);
	const etag = fresh.headers.get('etag');

	expect(typeof etag).toBe('string');

	const response = await fetcher(pathname, {
		headers: {
			'if-none-match': etag ?? ''
		}
	});

	expect({
		status: response.status,
		body: await response.text(),
		cacheControl: response.headers.get('cache-control'),
		contentLength: response.headers.get('content-length'),
		etag: response.headers.get('etag')
	}).toStrictEqual({
		status: StatusCodes.NOT_MODIFIED,
		body: '',
		cacheControl: fresh.headers.get('cache-control'),
		contentLength: fresh.headers.get('content-length'),
		etag
	});
}

export async function expectTextResponse(
	pathname: string,
	expected: {
		readonly body: string;
		readonly cacheControl: string;
		readonly contentType: string;
		readonly method: 'GET' | 'HEAD';
	},
	fetcher: (
		pathname: string,
		init?: RequestInit
	) => Promise<Response> = fetchPath
): Promise<void> {
	const response = await fetcher(pathname, { method: expected.method });
	const body = await response.text();
	const encoder = new TextEncoder();

	expect({
		status: response.status,
		body,
		cacheControl: response.headers.get('cache-control'),
		contentLength: response.headers.get('content-length'),
		contentType: response.headers.get('content-type'),
		etag: typeof response.headers.get('etag'),
		lastModified: response.headers.get('last-modified') ?? undefined
	}).toStrictEqual({
		status: StatusCodes.OK,
		body: expected.method === 'HEAD' ? '' : expected.body,
		cacheControl: expected.cacheControl,
		contentLength: String(encoder.encode(expected.body).length),
		contentType: expected.contentType,
		etag: 'string',
		lastModified: undefined
	});
}

export const defaultCacheStatsPath = '/stats';

export async function expectStats(
	token: string,
	expected: StatsExpectation
): Promise<void> {
	const response = await authorisedFetch(defaultCacheStatsPath, token);

	expect(response.status).toBe(StatusCodes.OK);
	expect(await response.json()).toStrictEqual(statsExpectation(expected));
}

export async function expectStatsViaWorker(
	token: string,
	expected: StatsExpectation
): Promise<void> {
	const response = await authorisedWorkerFetch(defaultCacheStatsPath, token);

	expect(response.status).toBe(StatusCodes.OK);
	expect(await response.json()).toStrictEqual(statsExpectation(expected));
}

export async function expectStatsForTenant(
	tenant: TenantId,
	token: string,
	expected: StatsExpectation
): Promise<void> {
	const response = await tenantWorkerFetch(
		tenant,
		defaultCacheStatsPath,
		token,
		{
			method: 'GET'
		}
	);

	expect(response.status).toBe(StatusCodes.OK);
	expect(await response.json()).toStrictEqual(statsExpectation(expected));
}

type StatsExpectation = Omit<
	StatsResponseInput,
	'casFileSize' | 'casObjects' | 'narFileSize' | 'totalFileSize'
> &
	Partial<
		Pick<
			StatsResponseInput,
			'casFileSize' | 'casObjects' | 'narFileSize' | 'totalFileSize'
		>
	>;

export function statsExpectation(
	expected: StatsExpectation
): StatsResponseInput {
	const narFileSize = expected.narFileSize ?? expected.totalFileSize ?? 0;
	const casFileSize = expected.casFileSize ?? 0;

	return {
		...expected,
		narFileSize,
		casObjects: expected.casObjects ?? 0,
		casFileSize,
		totalFileSize: expected.totalFileSize ?? narFileSize + casFileSize
	};
}

export interface VerifiableNar {
	readonly narBytes: Uint8Array;
	readonly narHash: NixSha256HashString;
	readonly narSize: number;
	readonly fileHash: NixSha256HashString;
}

const defaultNar: VerifiableNar = {
	narBytes,
	narHash,
	narSize: 1234,
	fileHash: fileHash.value
};

export async function putNarBytes(
	r2Key: string,
	nar: VerifiableNar = defaultNar
): Promise<void> {
	await env.BLOBS.put(r2Key, nar.narBytes, {
		sha256: NixSha256Hash.parse(nar.fileHash).digestBytes()
	});
}

/**
Seeds an already-available shared blob: writes its canonical object and the
`blob_state` row recording its compressed size, so a later upload of a different
encoding of the same NAR adopts this canonical size at promote. Lets a test
set up a canonical size that differs from the staged size, so it can check
that the quota charge uses the canonical size.
*/
export async function seedCanonicalBlob(nar: VerifiableNar): Promise<void> {
	await putNarBytes(narObjectKey(nar.narHash), nar);
	const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });

	await database.batch([
		database
			.insert(d1Schema.blobState)
			.values({
				narHash: nar.narHash,
				fileHash: nar.fileHash,
				fileSize: nar.narBytes.byteLength,
				compression: 'zstd',
				narSize: nar.narSize,
				verifiedAt: isoTimestamp(testBase)
			})
			.onConflictDoNothing(),
		database
			.insert(d1Schema.objectIncarnation)
			.values({
				kind: 'nar',
				objectId: nar.narHash,
				incarnation: 1,
				state: 'live'
			})
			.onConflictDoNothing()
	]);
}

function singleChunkStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		}
	});
}

/**
A distinct, self-consistent NAR for a seed: real zstd bytes whose decompressed
payload hashes to `narHash`, so the server's verify-before-serve accepts it.
Tests that need several distinct blobs (reference graphs, per-blob GC) build one
per path with this helper.
*/
export async function verifiableNar(seed: string): Promise<VerifiableNar> {
	const encoder = new TextEncoder();
	const uncompressed = encoder.encode(`cupboard-nar:${seed}\n`.repeat(64));
	const compressedStream = singleChunkStream(uncompressed).pipeThrough(
		zstdCompressionStream()
	);
	const compressedResponse = new Response(compressedStream);
	const compressed = new Uint8Array(await compressedResponse.arrayBuffer());
	const narDigest = await crypto.subtle.digest('SHA-256', uncompressed);
	const narHash = NixSha256Hash.fromDigest(new Uint8Array(narDigest));
	const narHashValue = narHash.value;
	const fileDigest = await crypto.subtle.digest('SHA-256', compressed);
	const fileHash = NixSha256Hash.fromDigest(new Uint8Array(fileDigest));
	const fileHashValue = fileHash.value;

	return {
		narBytes: compressed,
		narHash: narHashValue,
		narSize: uncompressed.byteLength,
		fileHash: fileHashValue
	};
}

/**
A minimal sigstore DSSE bundle whose in-toto statement attests the given
subject digest, byte-encoded the way the attach flow stages it.
*/
export function sigstoreBundleBytes(
	subjectDigest: string,
	predicateType = 'https://slsa.dev/provenance/v1'
): Uint8Array {
	const statement = {
		_type: 'https://in-toto.io/Statement/v1',
		subject: [{ name: 'nar', digest: { sha256: subjectDigest } }],
		predicateType,
		predicate: { buildDefinition: {}, runDetails: {} }
	};
	const bundle = {
		mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json',
		verificationMaterial: {
			publicKey: { hint: 'test-key' },
			tlogEntries: []
		},
		dsseEnvelope: {
			payload: new TextEncoder().encode(JSON.stringify(statement)).toBase64(),
			payloadType: 'application/vnd.in-toto+json',
			signatures: [{ sig: new TextEncoder().encode('signature').toBase64() }]
		}
	};

	const encoder = new TextEncoder();
	return encoder.encode(JSON.stringify(bundle));
}

/**
The lowercase hex digest of a `sha256:<base32>` NAR hash.
*/
export function narDigestHex(narHash: NixSha256HashString): string {
	return [...NixSha256Hash.parse(narHash).digestBytes()]
		.map((byte) => byte.toString(16).padStart(2, '0'))
		.join('');
}

/**
Decodes a lowercase hex digest into its bytes.
*/
export function hexBytes(value: string): Uint8Array {
	const bytes = new Uint8Array(value.length / 2);

	for (let index = 0; index < bytes.byteLength; index += 1) {
		bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
	}

	return bytes;
}

/**
The R2 version of the object at `key`, which changes on every write.
*/
export async function storedObjectVersion(
	key: R2ObjectKey
): Promise<string | undefined> {
	const object = await env.BLOBS.head(key);

	return object?.version;
}

/**
The ETag of a response served from an R2 object with these bytes.
*/
export async function md5Etag(bytes: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest('MD5', bytes);

	return `"md5:${bytesToHex(new Uint8Array(digest))}"`;
}

// Wraps `payload` in a single uncompressed-block ("stored") zstd frame. It
// decompresses to `payload` unchanged, so it shares its NAR hash with a normally
// compressed frame of the same bytes, but its compressed bytes differ. Valid for a
// payload of 257..65791 bytes (the 2-byte frame-content-size encoding).
function storedZstdFrame(payload: Uint8Array): Uint8Array {
	const size = payload.byteLength;
	const contentSize = size - 256; // 2-byte Frame_Content_Size stores value − 256
	const blockHeader = (size << 3) | 0b001; // last block, Raw_Block, `size` bytes

	return new Uint8Array([
		0x28,
		0xb5,
		0x2f,
		0xfd, // magic
		0x60, // header descriptor: 2-byte FCS, single segment
		contentSize & 0xff,
		(contentSize >> 8) & 0xff,
		blockHeader & 0xff,
		(blockHeader >> 8) & 0xff,
		(blockHeader >> 16) & 0xff,
		...payload
	]);
}

/**
The same NAR payload as {@link verifiableNar} for a seed, but encoded as an
uncompressed "stored" zstd frame. It decompresses to the same bytes (sharing
the seed's `narHash`), yet its compressed bytes and thus `fileHash` differ,
modelling a client that compressed the same NAR with other zstd settings.
*/
export async function verifiableNarStored(
	seed: string
): Promise<VerifiableNar> {
	const encoder = new TextEncoder();
	const uncompressed = encoder.encode(`cupboard-nar:${seed}\n`.repeat(64));
	const frame = storedZstdFrame(uncompressed);

	const narDigest = await crypto.subtle.digest('SHA-256', uncompressed);
	const narHash = NixSha256Hash.fromDigest(new Uint8Array(narDigest));
	const fileDigest = await crypto.subtle.digest('SHA-256', frame);
	const fileHash = NixSha256Hash.fromDigest(new Uint8Array(fileDigest));

	return {
		narBytes: frame,
		narHash: narHash.value,
		narSize: uncompressed.byteLength,
		fileHash: fileHash.value
	};
}

/**
Reads a pending upload's verification verdict: `undefined` if the row is gone,
otherwise the stored verdict (`null`, `'committing'`, `'pending'`, `'servable'`,
`'mismatch'`, or `'over-quota'`).
*/
export async function pendingUploadVerdict(
	uploadId: UploadId
): Promise<string | null | undefined> {
	return pendingUploadVerdictAt(currentServer(), uploadId);
}

async function pendingUploadVerdictAt(
	server: DurableObjectStub<CupboardServer>,
	uploadId: UploadId
): Promise<string | null | undefined> {
	return runInDurableObject(server, (_instance, state) => {
		const row = drizzle(state.storage, { schema: { pendingUploads } })
			.select({ verdict: pendingUploads.verdict })
			.from(pendingUploads)
			.where(eq(pendingUploads.id, uploadId))
			.get();

		return row === undefined ? undefined : row.verdict;
	});
}

/**
Snapshots a pending upload's verdict and observation window, `undefined` if
the row is gone. A terminal row must survive a straggling verdict unchanged,
so tests compare whole snapshots taken either side of the straggler.
*/
export async function pendingUploadSnapshot(
	uploadId: UploadId
): Promise<{ verdict: string | null; expiresAt: string } | undefined> {
	return runInDurableObject(currentServer(), (_instance, state) => {
		const row = drizzle(state.storage, { schema: { pendingUploads } })
			.select({
				verdict: pendingUploads.verdict,
				expiresAt: pendingUploads.expiresAt
			})
			.from(pendingUploads)
			.where(eq(pendingUploads.id, uploadId))
			.get();

		return row;
	});
}

/**
Polls a deferred upload's status the way `push --wait` does, by its uploadId.
*/
export async function uploadStatus(
	uploadId: UploadId
): Promise<UploadStatusResponseInput['status']> {
	const token = await initialise();
	const response = await authorisedFetch(`/uploads/${uploadId}/status`, token, {
		method: 'GET'
	});

	expect(response.status).toBe(StatusCodes.OK);

	const body = uploadStatusResponseSchema.parse(await response.json());

	return body.status;
}

// The status a named tenant's `push --wait` would read, queried through the Worker
// under that tenant's prefix with its own write token.
export async function tenantUploadStatus(
	tenant: TenantId,
	token: string,
	uploadId: UploadId
): Promise<UploadStatusResponseInput['status']> {
	const response = await tenantWorkerFetch(
		tenant,
		`/uploads/${uploadId}/status`,
		token,
		{ method: 'GET' }
	);

	expect(response.status).toBe(StatusCodes.OK);

	const body = uploadStatusResponseSchema.parse(await response.json());

	return body.status;
}

export async function verifiablePath(
	seed: string,
	fields: {
		readonly name?: string;
		readonly storePathHash?: string;
		readonly references?: string[];
	}
): Promise<{ metadata: UploadPathMetadata; nar: VerifiableNar }> {
	const nar = await verifiableNar(seed);
	const metadata = uploadMetadata({
		name: fields.name,
		storePathHash: fields.storePathHash,
		references: fields.references,
		narHash: nar.narHash,
		narSize: nar.narSize,
		fileHash: nar.fileHash,
		fileSize: nar.narBytes.byteLength
	});

	return { metadata, nar };
}

/**
Negotiates, uploads and commits a path backed by a distinct verifiable NAR for
the seed, returning its metadata. Use for the second and later paths in a test:
each needs its own NAR hash so negotiate returns a fresh `upload` for each.
*/
export async function commitVerifiablePath(
	token: string,
	seed: string,
	fields: {
		readonly name?: string;
		readonly storePathHash?: string;
		readonly references?: string[];
	}
): Promise<UploadPathMetadata> {
	const { metadata, nar } = await verifiablePath(seed, fields);
	await commitPath(token, metadata, nar);

	return metadata;
}

/**
Collects every message the current server sends through its own queue
binding (the path `requestVerification` and its continuations take), by
swapping a recording stub onto the live instance before the code under test
runs.
*/
export async function collectVerificationPasses(): Promise<unknown[]> {
	const sent: unknown[] = [];
	const metrics = { backlogCount: 0, backlogBytes: 0 };
	await runInDurableObject(currentServer(), (instance) => {
		instance.context.env = {
			...instance.context.env,
			MAINTENANCE_QUEUE: {
				send: (message: unknown) => {
					sent.push(message);

					return Promise.resolve({ metadata: { metrics } });
				},
				sendBatch: () => Promise.resolve({ metadata: { metrics } }),
				metrics: () => Promise.resolve(metrics)
			}
		};

		return Promise.resolve();
	});

	return sent;
}

/**
Negotiates one fresh path, stages its bytes, and defers it as `pending`
background verification, returning the facts a verify claim carries for it.
*/
export async function deferFreshUpload(
	token: string,
	seed: string,
	storePathHash: string
): Promise<{
	uploadId: UploadId;
	r2Key: string;
	metadata: UploadPathMetadata;
	nar: VerifiableNar;
}> {
	const { metadata, nar } = await verifiablePath(seed, {
		storePathHash,
		name: seed
	});
	const upload = expectSingleUploadDecision(
		await negotiateUploads(token, [metadata]),
		metadata
	);

	await putNarBytes(upload.r2Key, nar);
	await markUploadPendingVerification(upload.uploadId);

	return { uploadId: upload.uploadId, r2Key: upload.r2Key, metadata, nar };
}

/**
Marks a staged upload as pending so a test can run background verification
without opening a commit session.
*/
export async function markUploadPendingVerification(
	uploadId: UploadId,
	stub: DurableObjectStub<CupboardServer> = currentServer()
): Promise<void> {
	await runInDurableObject(stub, (instance, state) => {
		drizzle(state.storage, { schema: { pendingUploads } })
			.update(pendingUploads)
			.set({ verdict: 'pending' })
			.where(eq(pendingUploads.id, uploadId))
			.run();
		const service = new MaintenanceEligibilityService(instance.context);
		return service.reconcile();
	});
}

// Reproduce a commit interrupted after its durable marker was written. A later
// verification pass must resume the same upload.
export async function markUploadCommitting(uploadId: UploadId): Promise<void> {
	await runInDurableObject(currentServer(), (_instance, state) => {
		drizzle(state.storage, { schema: { pendingUploads } })
			.update(pendingUploads)
			.set({ verdict: 'committing' })
			.where(eq(pendingUploads.id, uploadId))
			.run();
	});
}

// Plants a reserved-but-unmaterialised narinfo row, the state a crashed inline
// commit leaves between reserving the row and materialising it: the row exists at
// its generation with no D1 edge, no shared fact, and no R2 object. Signatures are
// a placeholder, since this row only ever exists mid-saga.
export async function seedReservedNarInfo(
	metadata: UploadPathMetadata,
	generation = 0
): Promise<void> {
	await runInDurableObject(currentServer(), (instance, state) => {
		const database = drizzle(state.storage, {
			schema: { generationSeq, narInfos }
		});
		const reserved = narInfoGenerationSchema.parse(generation);
		const nextGeneration = narInfoGenerationSchema.parse(generation + 1);
		const cache = resolvedCache(instance.context);

		database
			.insert(narInfos)
			.values({
				cacheId: cache.id,
				storePathHash: metadata.storePathHash,
				storePath: metadata.storePath,
				narHash: metadata.narHash,
				narSize: metadata.narSize,
				referencesJson: JSON.stringify(metadata.references),
				deriver: metadata.deriver,
				ca: metadata.ca,
				sigsJson: '[]',
				generation: reserved,
				createdAt: isoTimestamp(testBase)
			})
			.run();
		database
			.insert(generationSeq)
			.values({
				...cacheIdentityColumns(cache.scope),
				storePathHash: metadata.storePathHash,
				nextGeneration
			})
			.onConflictDoUpdate({
				target: generationSeq.storePathHash,
				targetWhere: sql`${generationSeq.cacheKind} = 'default'`,
				set: { nextGeneration }
			})
			.run();
	});
}

/**
Rewrites fields on a committed narinfo row directly, to plant a stored blob
that disagrees with the hash or size its narinfo signed. This is a state a
normal verified commit cannot produce, so the deep storage check's NAR
re-derivation can be exercised.
*/
export async function corruptCommittedNarInfo(
	storePathHash: StorePathHash,
	fields: Partial<{
		narHash: NixSha256HashString;
		narSize: number;
		deriver: string;
		ca: string;
	}>
): Promise<void> {
	await runInDurableObject(currentServer(), (_instance, state) => {
		drizzle(state.storage, { schema: { narInfos } })
			.update(narInfos)
			.set(fields)
			.where(eq(narInfos.storePathHash, storePathHash))
			.run();
	});
}

export async function isNarInfoSignatureValid(
	narInfo: NarInfo,
	publicKey: string
): Promise<boolean> {
	const key = new NixPublicKey(publicKey);
	// Each signature names its signing key, so only the signatures naming this
	// key are checked against it.
	const signatures = NixSignature.parseAll(narInfo.sigs).filter(
		(signature) => signature.name === key.name
	);

	if (signatures.length === 0) {
		return false;
	}

	const imported = await crypto.subtle.importKey(
		'raw',
		key.bytes,
		'Ed25519',
		false,
		['verify']
	);
	const encoder = new TextEncoder();
	const fingerprint = encoder.encode(narInfo.fingerprint());

	const verifications = await Promise.all(
		signatures.map((signature) =>
			crypto.subtle.verify('Ed25519', imported, signature.bytes, fingerprint)
		)
	);

	return verifications.some(Boolean);
}

export async function readStoredNarInfo(storePathHash: StorePathHash): Promise<{
	readonly body: string;
	readonly etag: string;
	readonly contentType: string | undefined;
	readonly cacheControl: string | undefined;
}> {
	const key = narInfoObjectKey(fixtureTenant, storePathHash, defaultCache());
	const stored = await env.BLOBS.get(key);
	const object = z
		.custom<R2ObjectBody>((value) => value !== null)
		.parse(stored);

	return {
		body: await object.text(),
		etag: object.httpEtag,
		contentType: object.httpMetadata?.contentType,
		cacheControl: object.httpMetadata?.cacheControl
	};
}

export function uploadPathNegotiation(metadata: UploadPathMetadata) {
	return {
		storePathHash: metadata.storePathHash,
		storePath: metadata.storePath,
		narHash: metadata.narHash,
		narSize: metadata.narSize,
		references: metadata.references,
		deriver: metadata.deriver,
		ca: metadata.ca,
		...(metadata.buildInputs !== undefined && {
			buildInputs: metadata.buildInputs,
			buildInputsVersion: metadata.buildInputsVersion
		})
	};
}

export function uploadMetadata(
	fields: Partial<UploadPathMetadataFields> & {
		readonly fileSize: number;
		readonly name?: string;
		readonly storePathHash?: string;
	}
): UploadPathMetadata {
	const storePathHash =
		fields.storePathHash ?? '11111111111111111111111111111111';
	const name = fields.name ?? 'first';

	return uploadPathMetadataSchema.parse({
		storePathHash,
		storePath: `/nix/store/${storePathHash}-${name}`,
		narHash: fields.narHash ?? narHash,
		narSize: fields.narSize ?? 1234,
		fileHash: fields.fileHash ?? fileHash.toString(),
		fileSize: fields.fileSize,
		compression: 'zstd',
		references: fields.references ?? [`${storePathHash}-${name}`],
		deriver: fields.deriver,
		ca: fields.ca
	});
}

export function nixSha256Hash(character: string): NixSha256HashString {
	// The most-significant base32 digit must leave the digest's overflow bits
	// zero, so pin it to '0' and fill the rest with the marker character to keep
	// each fixture canonical and distinct.
	return nixSha256HashSchema.parse(`sha256:0${character.repeat(51)}`);
}

export function tenantId(name: string): TenantId {
	return tenantIdSchema.parse(name);
}

export function expectSingleUploadDecision(
	response: UploadNegotiateResponseInput,
	metadata: UploadPathMetadata,
	pushId: PushId = testPushId
): UploadActionDecision {
	const decision = uploadActionDecisionSchema.parse(singleDecision(response));
	const expectedExpiresAt = uploadExpiryFromNow();

	expect(response.uploads).toStrictEqual([
		{
			action: 'upload',
			storePathHash: metadata.storePathHash,
			narHash: metadata.narHash,
			uploadId: decision.uploadId,
			r2Key: stagingObjectKey(pushId, decision.uploadId),
			expiresAt: expectedExpiresAt
		}
	]);

	return decision;
}

export function expectSingleCommitDecision(
	response: UploadNegotiateResponseInput,
	metadata: UploadPathMetadata
): UploadCommitDecision {
	const decision = uploadCommitDecisionSchema.parse(singleDecision(response));

	expect(response.uploads).toStrictEqual([
		{
			action: 'commit',
			storePathHash: metadata.storePathHash,
			narHash: metadata.narHash,
			uploadId: decision.uploadId
		}
	]);

	return decision;
}

export function singleDecision(
	response: UploadNegotiateResponseInput
): UploadDecision {
	const [decision] = z.tuple([uploadDecisionSchema]).parse(response.uploads);
	return uploadDecisionSchema.parse(decision);
}

export function uploadExpiryFromNow(): IsoTimestamp {
	return isoTimestamp(new Date(Date.now() + 15 * 60 * 1000));
}

/**
Records a schema transition's state as `cupboard deploy` does, in the row
that the tenant objects' transition gate reads.
*/
export async function recordTransition(
	id: TransitionId,
	state: TransitionState
): Promise<void> {
	await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
		.insert(d1Schema.deploymentTransition)
		.values({ id, state, updatedAt: isoTimestamp(testBase) })
		.onConflictDoUpdate({
			target: d1Schema.deploymentTransition.id,
			set: { state }
		})
		.run();
}

/**
The highest migration index registered in `drizzle/migrations.js`.
*/
export const latestMigrationIndex = Math.max(
	...migrations.journal.entries.map((entry) => entry.idx)
);

/**
The index of the migration with this tag, so a test can migrate to a point in
the history by name rather than by a number that shifts as migrations are
added.
*/
export function migrationIndexNamed(tag: string): number {
	const entry = migrations.journal.entries.find((item) => item.tag === tag);

	if (entry === undefined) {
		throw new Error(`no migration is tagged ${tag}`);
	}

	return entry.idx;
}

/**
The last migration before the one that makes every cache's access mandatory.
Rows in the legacy shape can be planted up to here.
*/
export const beforeCacheIdentityContract =
	migrationIndexNamed('0051_cache_identity_contract_assertions') - 1;

/**
Applies the registered migrations up to and including `throughIndex` against
a Durable Object's raw storage. Calling it twice with seeding in between lets
a test plant rows in an older table shape and then assert how a later
migration backfills them; the migrator skips migrations already applied.
*/
export async function migrateThrough(
	state: DurableObjectState,
	throughIndex: number
): Promise<void> {
	const database = drizzle(state.storage);
	const bundle = migrationsThrough(migrations, throughIndex);

	for (;;) {
		const result = await applyMigrations(database, bundle);

		if (result.kind === 'complete') {
			return;
		}
	}
}

/**
Applies every migration to a store seeded in a shape older than the cache
catalogue, giving each of its caches a public access on the way.

The contraction refuses an object whose caches record no access. A deployment
converts every tenant's catalogue before that release reaches its object, and
this stands in for that conversion so a test can seed an old row shape and
still migrate to the end of the history.
*/
export async function migrateThroughConvertedCatalogue(
	state: DurableObjectState
): Promise<void> {
	const hasJournal =
		state.storage.sql
			.exec(
				"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'"
			)
			.toArray().length > 0;
	const isAlreadyContracted =
		hasJournal &&
		state.storage.sql
			.exec(
				"SELECT 1 FROM __drizzle_migrations WHERE hash = '0052_cache_identity_contract' LIMIT 1"
			)
			.toArray().length > 0;

	if (isAlreadyContracted) {
		await migrateThrough(state, latestMigrationIndex);
		return;
	}

	await migrateThrough(state, beforeCacheIdentityContract);
	state.storage.sql.exec(
		"UPDATE cache_identity SET access = 'public' WHERE access IS NULL"
	);
	state.storage.sql.exec(
		"UPDATE reuse_view SET access = 'public' WHERE access IS NULL"
	);
	await migrateThrough(state, latestMigrationIndex);
}

export interface SigningKeySeed {
	readonly id: SigningKeyId;
	readonly name: string;
	readonly signing: boolean;
	readonly published: boolean;
}

export interface SeededSigningKey {
	readonly id: SigningKeyId;
	readonly name: string;
	readonly publicKey: string;
}

/**
Plants signing keys directly in the current Durable Object's storage so a
test can exercise multi-key signing without going through key rotation. Run
it before the DO first loads its keys (the load is cached for the DO's
lifetime), before the first bootstrap or read.
*/
export async function seedSigningKeys(
	seeds: readonly SigningKeySeed[]
): Promise<SeededSigningKey[]> {
	return runInDurableObject(harness.server, async (_instance, state) => {
		await migrateThrough(state, latestMigrationIndex);

		const database = drizzle(state.storage, { schema: { signingKeys } });
		const seeded: SeededSigningKey[] = [];

		for (const seed of seeds) {
			const generated = await generateSigningKey(
				nixKeyNameSchema.parse(seed.name)
			);
			const createdAt = new Date();

			database
				.insert(signingKeys)
				.values({
					id: seed.id,
					privateJwkJson: JSON.stringify(generated.privateJwk),
					publicKey: generated.publicKey.value,
					signing: seed.signing,
					published: seed.published,
					createdAt: isoTimestamp(createdAt)
				})
				.run();

			seeded.push({
				id: seed.id,
				name: seed.name,
				publicKey: generated.publicKey.value
			});
		}

		return seeded;
	});
}

export {
	type UploadActionDecision,
	type UploadCommitDecision
} from '@cupboard/protocol/upload';
