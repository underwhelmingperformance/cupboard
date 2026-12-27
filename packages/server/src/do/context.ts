import { type NarInfo } from '@cupboard/nix-store/narinfo';
import {
	type AuthKeyId,
	type NarInfoGeneration,
	type NixSha256HashString,
	type RootName,
	type TenantId,
	tenantIdSchema
} from '@cupboard/nix-store/scalars';
import { type ResolvedRootTarget } from '@cupboard/nix-store/store-path';
import {
	oidcTrustDisplaySchema,
	storedPermittedGrantsSchema
} from '@cupboard/protocol/grants';
import {
	claimMatchSchema,
	type OidcAudience,
	oidcAudienceSchema,
	type OidcIssuer,
	oidcIssuerSchema,
	type OidcSubject,
	type OidcTrustSummary,
	trustRuleIdSchema
} from '@cupboard/protocol/oidc';
import { type OidcTrustRule } from '@cupboard/protocol/oidc-trust-match';
import type { RootRetentionRequest } from '@cupboard/protocol/retention';
import {
	type ReuseViewSelector,
	type ReuseViewSummary
} from '@cupboard/protocol/reuse-views';
import { type IsoTimestamp } from '@cupboard/protocol/scalars';
import { type TenantStatus } from '@cupboard/protocol/tenants';
import { chunk } from '@cupboard/shared/collections';
import { type DrizzleConfig, type SQL } from 'drizzle-orm';
import { drizzle as drizzleD1, type DrizzleD1Database } from 'drizzle-orm/d1';
import {
	drizzle,
	type DrizzleSqliteDODatabase
} from 'drizzle-orm/durable-sqlite';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';

import { r2PresignConfiguration, R2Presigner } from '../blob/presign.ts';
import {
	PushCredentialIssuer,
	pushIdSigningKey
} from '../blob/push-credential.ts';
import type { CacheId, ResolvedCache } from '../db/cache.ts';
import { CacheRepository } from '../db/cache-repository.ts';
import * as d1Schema from '../db/d1-schema.ts';
import * as schema from '../db/schema.ts';
import {
	StoredNarInfoRowInvalidError,
	StoredOidcTrustInvalidError,
	TenantNotConfiguredError,
	WorkersCachePurgeError
} from '../errors.ts';
import { parseStored } from '../http/parse.ts';
import {
	canUseLoopbackHttp,
	isAllowedIssuerTransport
} from '../oidc/issuer-policy.ts';
import { OidcDiscoveryStore } from '../oidc/oidc.ts';
import type { GarbageCollectionEnv } from '../policy/garbage-collection.ts';
import { subrequestsPerInvocation } from '../policy/subrequests.ts';

import { AccessKeyStore } from './access-key-store.ts';
import { boundedBlobs, boundedD1 } from './bounded-io.ts';
import { type CandidateBudget } from './candidate-budget.ts';
import { observeCriticalSection } from './critical-section-telemetry.ts';
import { DatabaseCostMeter, meteredStorage } from './database-cost-meter.ts';
import {
	criticalSectionBudgetMs,
	type DeadlineClock,
	systemClock
} from './deadline.ts';
import { boundedSubrequest } from './deadline.ts';
import { NarInfoDemotionWatches } from './narinfo-demotion-watches.ts';
import { NegotiateHintStore } from './negotiate-hints.ts';
import { ObjectWriteOrder } from './object-write-order.ts';
import { currentOperationCost } from './operation-cost.ts';
import { PlanArchiveStore } from './plan-archive-store.ts';
import { currentRowBudgetMeter } from './row-budget.ts';
import { StagingDeletes } from './staging-deletes.ts';
import { TransitionGate } from './transition-gate.ts';

/**
The most tags that one purge request may list. Cloudflare accepts at most 100
operations in one purge request, on every plan. See the "Hostname, tag, prefix
URL, and purge everything limits" table at
https://developers.cloudflare.com/cache/how-to/purge-cache/.
*/
export const tagsPerPurgeRequest = 100;

type WidenStringBindings<T> = {
	readonly [Key in keyof T]: T[Key] extends string ? string : T[Key];
};

// Keep this environment narrower than the control plane's environment. Tenant
// Durable Objects cannot access control-plane secrets or bindings.
export type RuntimeEnv = WidenStringBindings<TenantEnv> & GarbageCollectionEnv;

export type SchemaDatabase = DrizzleSqliteDODatabase<typeof schema>;

export type SchemaWriter =
	SchemaDatabase | Parameters<Parameters<SchemaDatabase['transaction']>[0]>[0];

// Admin-created rules use generated IDs, so this reserved ID cannot collide
// with them.
export const ownerRuleId = trustRuleIdSchema.parse('owner');

// Parse both forms accepted by `addRule`. Rejecting a stored pattern would make
// every trust-rule read fail for the tenant, including token exchange.
export const storedClaimsSchema = z.record(z.string(), claimMatchSchema);

export interface OwnerConfig {
	readonly issuer: OidcIssuer;
	readonly subject: OidcSubject;
	readonly audience: OidcAudience;
}

export interface GarbageCollectionOutcome {
	// One entry for each visited cache with an eligible managed retirement.
	// `scanAllowedAt` is present when the cache needs a scan that the minimum
	// interval delays.
	readonly retirementRechecks: readonly {
		readonly cacheId: CacheId;
		readonly incarnation: string;
		readonly revision: number;
		readonly cacheGraphComplete: boolean;
		readonly scanAllowedAt?: IsoTimestamp;
		readonly pendingExpiryBacklog: boolean;
	}[];
	readonly pendingUploadsDeleted: number;
	readonly pendingAttestationsDeleted: number;
	readonly rootsExpired: number;
	readonly pathsCollected: number;
	readonly hasMoreExpiredRoots: boolean;
	readonly hasMoreWork: boolean;
	readonly narInfosDeleted: number;
	readonly orphanStagingDeleted: number;
}

export type GarbageCollectionTarget =
	| { readonly scope: 'tenant' }
	| { readonly scope: 'cache'; readonly cache: ResolvedCache };

// The newest non-retired key signs tokens. Every non-retired key verifies
// tokens and appears in the JWKS; retirement removes it from all three uses.
export interface AuthKey {
	readonly kid: AuthKeyId;
	readonly privateJwk: JsonWebKey;
	readonly publicJwk: JsonWebKey;
	readonly createdAt: IsoTimestamp;
	readonly scheduledRetireAt?: IsoTimestamp;
	readonly retired: boolean;
}

export interface RootSetCommand {
	readonly name: RootName;
	readonly targets: readonly ResolvedRootTarget[];
	readonly retention: RootRetentionRequest;
}

export type ReserveOutcome =
	| { kind: 'reserved'; generation: NarInfoGeneration }
	| { kind: 'mine'; generation: NarInfoGeneration }
	| { kind: 'lost'; narHash: NixSha256HashString }
	| { kind: 'cache-removed' };

export type MaterialiseOutcome =
	| {
			readonly kind: 'materialised';
			readonly narInfo: NarInfo;
			readonly graceRetainUntil?: IsoTimestamp;
	  }
	| { readonly kind: 'superseded' }
	| { readonly kind: 'blob-gone' }
	| { readonly kind: 'over-quota' }
	| {
			readonly kind: 'tenant-inactive';
			readonly tenantStatus: TenantStatus | undefined;
	  };

function* parsedCandidateRows<T>(
	rows: Iterable<unknown>,
	rowSchema: z.ZodType<T>
): Generator<T, void, undefined> {
	for (const row of rows) {
		const result = rowSchema.safeParse(row);

		if (!result.success) {
			throw new StoredNarInfoRowInvalidError(result.error);
		}

		yield result.data;
	}
}

export class ServerContext {
	private presigner: R2Presigner | undefined;
	private credentialIssuer: PushCredentialIssuer | undefined;
	private readonly storageSql: SqlStorage;
	private readonly dialect: SQLiteSyncDialect;
	readonly db: SchemaDatabase;
	readonly d1: DrizzleD1Database<typeof d1Schema>;
	// One gate per object, so every service uses the same reading of the schema
	// transitions.
	readonly transitions: TransitionGate;
	grantsContracted = false;
	referenceStorageContracted = false;
	readonly planArchives: PlanArchiveStore;
	readonly accessKeys: AccessKeyStore;
	readonly cacheRepository: CacheRepository;
	readonly subrequestsPerInvocation: number;
	// The wall clock for the verification retry schedule. Verification writes
	// `settleRetryAfter` and `claimedAt` from it. Claiming, recorded-verdict
	// application, exhausted-upload cleanup and the retry alarm compare those
	// times with it.
	settleClock: Pick<DeadlineClock, 'now'> = systemClock;
	gateBudgetMs = criticalSectionBudgetMs;
	readonly dbCost = new DatabaseCostMeter();
	readonly stagingDeletes = new StagingDeletes();
	env: RuntimeEnv;
	readonly ctx: DurableObjectState;
	discovery: OidcDiscoveryStore;
	// This closes the warm-instance race between an in-flight commit and the
	// offboarding drain. New writes are already rejected at the Worker.
	offboarding = false;
	readonly negotiateHints = new NegotiateHintStore();
	// A timed-out R2 mutation can continue in the background. Keep later writes
	// to the same key behind it so they cannot land out of order.
	readonly objectWrites = new ObjectWriteOrder();
	readonly narInfoDemotions = new NarInfoDemotionWatches();

	constructor(ctx: DurableObjectState, env: RuntimeEnv) {
		this.ctx = ctx;
		// Bound all storage subrequests before a service can use them. Otherwise a
		// stalled request inside the input gate can force the runtime to reset the
		// Durable Object after about 30 seconds.
		//
		// These wrappers reach only the bindings this object holds. Worker code
		// reaches D1 and R2 through `boundedWorkerEnv`, which also counts their
		// terminal calls. The row meter applies only to Durable Object storage.
		this.env = { ...env, BLOBS: boundedBlobs(env.BLOBS) };
		this.discovery = new OidcDiscoveryStore({
			canUseLoopbackHttp: canUseLoopbackHttp(env)
		});
		const storage = meteredStorage(ctx.storage, this.dbCost, [
			currentRowBudgetMeter,
			currentOperationCost
		]);
		const config: DrizzleConfig<typeof schema> = { schema };
		this.storageSql = storage.sql;
		this.dialect = new SQLiteSyncDialect({ casing: config.casing });
		this.db = drizzle(storage, config);
		this.d1 = drizzleD1(boundedD1(env.CUPBOARD_DB), { schema: d1Schema });
		this.transitions = new TransitionGate(this.d1);
		this.subrequestsPerInvocation = subrequestsPerInvocation(env);
		this.planArchives = new PlanArchiveStore(this.db);
		this.accessKeys = new AccessKeyStore(this.db);
		this.cacheRepository = new CacheRepository(this.db);
	}

	/**
	Runs `query` on the same metered storage as `db`, parses each row with
	`rowSchema` as SQLite reads it, and counts the row against `budget`. At
	the first row over the budget, it throws
	`MetadataCandidateBudgetExceededError` and leaves the remaining rows
	unread. A row that does not match `rowSchema` throws
	`StoredNarInfoRowInvalidError`. This method exists because `db` reads
	every row of a result before it returns any.

	The query must return its rows in index order. When SQLite has to sort the
	rows or materialise the result, it reads every row before the first one
	reaches the budget.

	The storage cursor does not outlive this call, and no other statement runs
	while it is open. The meters therefore record the cursor's rows when the
	next statement starts.
	*/
	collectCandidateRows<T extends { readonly candidateBytes: number }>(
		query: SQL,
		rowSchema: z.ZodType<T>,
		budget: CandidateBudget
	): T[] {
		const { sql: text, params } = this.dialect.sqlToQuery(query);
		const cursor = this.storageSql.exec(text, ...params);

		return budget.collect(parsedCandidateRows(cursor, rowSchema));
	}

	// Do not let an error escape from `blockConcurrencyWhile`: the runtime would
	// break the Durable Object and fail every in-flight request. Return the error
	// through the gate and reject only this caller instead.
	async criticalSection<T>(run: () => Promise<T>): Promise<T> {
		type Outcome = { ok: true; value: T } | { ok: false; error: unknown };

		const outcome = await this.ctx.blockConcurrencyWhile(
			async (): Promise<Outcome> => {
				try {
					return {
						ok: true,
						value: await observeCriticalSection(run, this.gateBudgetMs)
					};
				} catch (error) {
					return { ok: false, error };
				}
			}
		);

		if (!outcome.ok) {
			throw outcome.error;
		}

		return outcome.value;
	}

	r2Presigner(): R2Presigner {
		this.presigner ??= new R2Presigner(r2PresignConfiguration(this.env));

		return this.presigner;
	}

	pushCredentials(): PushCredentialIssuer {
		const identity = this.db
			.select({ tenant: schema.tenantIdentity.tenant })
			.from(schema.tenantIdentity)
			.get();

		if (identity === undefined) {
			throw new TenantNotConfiguredError();
		}

		this.credentialIssuer ??= new PushCredentialIssuer(
			() => r2PresignConfiguration(this.env),
			pushIdSigningKey(this.env),
			tenantIdSchema.parse(identity.tenant)
		);

		return this.credentialIssuer;
	}

	/**
	Purges every supplied cache tag, in as many requests as the platform limit
	requires. A caller passes the tags it has and does not size its list.
	Rejects with `WorkersCachePurgeError` when the Cache API refuses a request.
	*/
	async purgeCacheTags(tags: readonly string[]): Promise<void> {
		interface CachePurgeEntrypoint {
			purgeTags(tags: string[]): Promise<CachePurgeResult>;
		}

		const { CachedTenantReads: entrypoint } = this.ctx.exports as unknown as {
			CachedTenantReads: CachePurgeEntrypoint;
		};

		for (const batch of chunk(tags, tagsPerPurgeRequest)) {
			await boundedSubrequest(async () => {
				const result = await entrypoint.purgeTags(batch);

				if (!result.success) {
					throw new WorkersCachePurgeError(result.errors);
				}
			}, 'cache.purge');
		}
	}

	// The tenant this object serves, or undefined before the control plane has
	// configured it.
	tenant(): TenantId | undefined {
		return this.db
			.select({ tenant: schema.tenantIdentity.tenant })
			.from(schema.tenantIdentity)
			.get()?.tenant;
	}

	// Derive D1 reference and R2 narinfo ownership from the Durable Object's
	// assigned tenant identity. Do not accept tenant scope from a request.
	requireTenant(): TenantId {
		const tenant = this.tenant();

		if (tenant === undefined) {
			throw new TenantNotConfiguredError();
		}

		return tenant;
	}
}

export function oidcTrustRuleFromRow(
	row: typeof schema.oidcTrust.$inferSelect,
	canUseLoopbackHttp = false
): OidcTrustRule {
	const fault = (cause: Error): StoredOidcTrustInvalidError =>
		new StoredOidcTrustInvalidError(row.id, cause);

	if (!isAllowedIssuerTransport(row.issuer, canUseLoopbackHttp)) {
		throw fault(new Error('an OIDC trust issuer must use HTTPS'));
	}

	return {
		id: row.id,
		issuer: oidcIssuerSchema.parse(row.issuer),
		audience: oidcAudienceSchema.parse(row.audience),
		claims: parseStored(storedClaimsSchema, row.claimsJson, fault),
		permittedGrants: parseStored(
			storedPermittedGrantsSchema,
			row.permittedGrantsJson,
			fault
		),
		...(row.displayJson !== null && {
			display: parseStored(oidcTrustDisplaySchema, row.displayJson, fault)
		})
	};
}

export function oidcTrustSummaryFromRow(
	row: typeof schema.oidcTrust.$inferSelect,
	canUseLoopbackHttp = false
): OidcTrustSummary {
	const rule = oidcTrustRuleFromRow(row, canUseLoopbackHttp);

	return {
		id: rule.id,
		issuer: rule.issuer,
		audience: rule.audience,
		claims: { ...rule.claims },
		permittedGrants: [...rule.permittedGrants],
		...(rule.display !== undefined && { display: rule.display }),
		disabled: Boolean(row.disabledAt)
	};
}

export function reuseViewSummaryFromRow(
	row: typeof schema.reuseViews.$inferSelect,
	selectors: readonly ReuseViewSelector[]
): ReuseViewSummary {
	return {
		name: row.name,
		access: row.access,
		revision: row.revision,
		priority: row.priority,
		selectors: [...selectors],
		createdAt: row.createdAt,
		updatedAt: row.updatedAt
	};
}
