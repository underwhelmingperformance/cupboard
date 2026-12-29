import {
	type AuthKeyId,
	authKeyIdSchema,
	type CacheGeneration,
	cacheGenerationSchema,
	type CacheName,
	type GraceSeconds,
	type IdleCloseSeconds,
	type NarInfoGeneration,
	narInfoGenerationSchema,
	type NixSha256HashString,
	type PredicateType,
	type RootName,
	type Sha256HexDigest,
	type SigningKeyGeneration,
	signingKeyGenerationSchema,
	type StorePathHash,
	type StorePathString,
	type TenantId,
	type TtlSeconds
} from '@cupboard/nix-store/scalars';
import type { AccessKeyId } from '@cupboard/protocol/access-keys';
import type { BackfillEntryDefect } from '@cupboard/protocol/keys';
import type {
	OidcIssuer,
	OidcSubject,
	TrustRuleId
} from '@cupboard/protocol/oidc';
import type {
	ReuseViewName,
	ReuseViewPriority,
	ReuseViewRevision
} from '@cupboard/protocol/reuse-views';
import { type IsoTimestamp, isoTimestamp } from '@cupboard/protocol/scalars';
import type { SessionId, UploadId } from '@cupboard/protocol/upload';
import { type SQL, sql, type SQLWrapper } from 'drizzle-orm';
import {
	check,
	index,
	integer,
	primaryKey,
	sqliteTable,
	text,
	unique,
	uniqueIndex
} from 'drizzle-orm/sqlite-core';

import type { R2ObjectKey } from '../http/http.ts';

import { type CacheId } from './cache.ts';
import {
	emptyRootRetentionRuleSetId,
	type RootRetentionRuleSetId
} from './retention-rule.ts';
import { type RootIncarnation } from './root-incarnation.ts';

function rootNameConstraint(column: SQLWrapper): SQL {
	return sql`length(${column}) BETWEEN 1 AND 256 AND instr(${column}, char(0)) = 0 AND ${column} NOT GLOB ('*[' || char(1) || '-' || char(31) || char(127) || ']*')`;
}

// One row per cache, live or deleted, under a surrogate id that the
// `cache_id` columns of the cache-scoped tables refer to. `access` is
// `private` for a cache stored under a `private/` name and null for a
// public named cache the backfill created: a migration of this store
// cannot read the tenant's read mode, so a later reconciliation fills it.
// The partial unique indexes allow one live row per name; a deleted cache
// keeps its row so the rows that still refer to it resolve.
export const cacheIdentities = sqliteTable(
	'cache_identity',
	{
		id: integer('id').primaryKey({ autoIncrement: true }).$type<CacheId>(),
		kind: text('kind', { enum: ['default', 'named'] }).notNull(),
		name: text('name'),
		access: text('access', { enum: ['public', 'private'] }).notNull(),
		priority: integer('priority').notNull(),
		// The generation from `cache_lifecycle_storage` in D1, copied when registration
		// returns. D1 remains authoritative.
		generation: integer('generation')
			.$type<CacheGeneration>()
			.notNull()
			.default(cacheGenerationSchema.parse(1)),
		rootRetentionRuleSetId: integer('root_retention_rule_set_id')
			.$type<RootRetentionRuleSetId>()
			.notNull()
			.default(emptyRootRetentionRuleSetId),
		defaultRootTtlSeconds: integer(
			'default_root_ttl_seconds'
		).$type<TtlSeconds>(),
		graceSeconds: integer('grace_seconds').$type<GraceSeconds>(),
		retentionEpoch: integer('retention_epoch').notNull().default(0),
		closeHistoryCursor: integer('close_history_cursor').notNull().default(0),
		// Never cleared, even by clear-grace: collection must finish draining
		// the cache after its last grace deadline expires.
		graceManaged: integer('grace_managed', { mode: 'boolean' })
			.notNull()
			.default(false),
		createdAt: text('created_at').$type<IsoTimestamp>().notNull(),
		// When the cache was last reopened, so a closure that a pull request's
		// webhook sent before then is stale.
		reopenedAt: text('reopened_at').$type<IsoTimestamp>(),
		deletedAt: text('deleted_at').$type<IsoTimestamp>()
	},
	(table) => [
		index('cache_identity_live_id_idx')
			.on(table.id)
			.where(sql`${table.deletedAt} IS NULL`),
		index('cache_identity_incomplete_access_idx')
			.on(table.access)
			.where(sql`${table.access} IS NULL`),
		index('cache_identity_history_scope_id_idx')
			.on(table.kind, table.name, table.id)
			.where(sql`${table.deletedAt} IS NOT NULL`),
		check(
			'cache_identity_shape_check',
			sql`(${table.kind} = 'default' AND ${table.name} IS NULL) OR (${table.kind} = 'named' AND ${table.name} IS NOT NULL)`
		),
		uniqueIndex('cache_identity_default_idx')
			.on(table.kind)
			.where(sql`${table.kind} = 'default' AND ${table.deletedAt} IS NULL`),
		uniqueIndex('cache_identity_name_idx')
			.on(table.name)
			.where(sql`${table.kind} = 'named' AND ${table.deletedAt} IS NULL`)
	]
);

const initialManagedRetirementCheckAt = isoTimestamp(new Date(0));

export const cacheCreationDefaults = sqliteTable('cache_creation_defaults', {
	id: integer('id').primaryKey(),
	graceSeconds: integer('grace_seconds').$type<GraceSeconds>()
});

export const managedCacheRetirements = sqliteTable(
	'managed_cache_retirement',
	{
		cacheId: integer('cache_id').$type<CacheId>().primaryKey(),
		retirementStartedAt: text('retirement_started_at').$type<IsoTimestamp>(),
		eligibleAfter: text('eligible_after').$type<IsoTimestamp>().notNull(),
		incarnation: text('incarnation').notNull().default(''),
		revision: integer('revision').notNull().default(0),
		nextCheckAt: text('next_check_at')
			.$type<IsoTimestamp>()
			.notNull()
			.default(initialManagedRetirementCheckAt)
	},
	(table) => [
		index('managed_cache_retirement_eligible_after_idx').on(
			table.eligibleAfter
		),
		index('managed_cache_retirement_next_check_at_idx').on(table.nextCheckAt)
	]
);

// A named cache's idle lifetime. The idle-close maintenance pass closes the
// cache once `due_at` has passed. A root write moves `due_at` later, a close
// sets it to NULL, and a reopen sets it again.
export const cacheIdleClose = sqliteTable(
	'cache_idle_close',
	{
		cacheId: integer('cache_id').$type<CacheId>().primaryKey(),
		idleSeconds: integer('idle_seconds').$type<IdleCloseSeconds>().notNull(),
		dueAt: text('due_at').$type<IsoTimestamp>()
	},
	(table) => [
		index('cache_idle_close_due_at_idx')
			.on(table.dueAt)
			.where(sql`${table.dueAt} IS NOT NULL`)
	]
);

// The outcome of each verified GitHub webhook delivery that the tenant
// processed, keyed on the SHA-256 of the signed body and the webhook key.
// GitHub sends the same body to every hook on a repository, so the key keeps
// the entries of two hooks apart. A retention pass deletes entries after 30
// days.
export const githubWebhookDeliveries = sqliteTable(
	'github_webhook_delivery',
	{
		payloadSha256: text('payload_sha256').notNull(),
		deliveryId: text('delivery_id').notNull(),
		hookId: text('hook_id'),
		accessKeyId: text('access_key_id').$type<AccessKeyId>().notNull(),
		event: text('event', { enum: ['pull_request', 'meta'] }).notNull(),
		repositoryId: text('repository_id').notNull(),
		repositoryName: text('repository_name'),
		pullRequest: integer('pull_request'),
		merged: integer('merged', { mode: 'boolean' }),
		closedAt: text('closed_at').$type<IsoTimestamp>(),
		receivedAt: text('received_at').$type<IsoTimestamp>().notNull(),
		processedAt: text('processed_at').$type<IsoTimestamp>().notNull(),
		attempts: integer('attempts').notNull(),
		keySlot: text('key_slot', { enum: ['A', 'B'] }).notNull(),
		outcome: text('outcome').notNull(),
		cacheName: text('cache_name').$type<CacheName>(),
		detail: text('detail'),
		correlationJson: text('correlation_json').notNull()
	},
	(table) => [
		primaryKey({ columns: [table.payloadSha256, table.accessKeyId] }),
		index('github_webhook_delivery_received_idx').on(
			table.receivedAt,
			table.payloadSha256,
			table.accessKeyId
		),
		index('github_webhook_delivery_repository_idx').on(
			table.repositoryId,
			table.receivedAt,
			table.payloadSha256,
			table.accessKeyId
		)
	]
);

export const cacheCloseEvents = sqliteTable(
	'cache_close_event',
	{
		cacheId: integer('cache_id').$type<CacheId>().notNull(),
		epoch: integer('epoch').notNull(),
		closedAt: text('closed_at').$type<IsoTimestamp>().notNull(),
		graceUntil: text('grace_until').$type<IsoTimestamp>().notNull()
	},
	(table) => [primaryKey({ columns: [table.cacheId, table.epoch] })]
);

export const cacheListingProjectionMigration = sqliteTable(
	'cache_listing_projection_migration',
	{
		id: integer('id').primaryKey(),
		narinfoInitialRowidHighWater: integer(
			'narinfo_initial_rowid_high_water'
		).notNull(),
		narinfoCursor: integer('narinfo_cursor').notNull(),
		narinfoComplete: integer('narinfo_complete', { mode: 'boolean' })
			.notNull()
			.default(false),
		// Releases up to v0.0.57 require `grace_complete`, which migration 0096
		// sets. This build does not read the grace columns.
		graceInitialRowidHighWater: integer(
			'grace_initial_rowid_high_water'
		).notNull(),
		graceCursor: integer('grace_cursor').notNull(),
		graceComplete: integer('grace_complete', { mode: 'boolean' })
			.notNull()
			.default(false)
	},
	(table) => [
		check('cache_listing_projection_migration_id_check', sql`${table.id} = 1`),
		check(
			'cache_listing_projection_narinfo_cursor_check',
			sql`${table.narinfoCursor} BETWEEN 0 AND ${table.narinfoInitialRowidHighWater}`
		),
		check(
			'cache_listing_projection_grace_cursor_check',
			sql`${table.graceCursor} BETWEEN 0 AND ${table.graceInitialRowidHighWater}`
		)
	]
);

export const cacheNarInfoCounts = sqliteTable(
	'cache_narinfo_count',
	{
		cacheId: integer('cache_id').$type<CacheId>().primaryKey(),
		count: integer('count').notNull()
	},
	(table) => [
		check('cache_narinfo_count_nonnegative_check', sql`${table.count} >= 0`)
	]
);

export const rootRetentionRuleSets = sqliteTable(
	'root_retention_rule_set',
	{
		id: integer('id')
			.$type<RootRetentionRuleSetId>()
			.primaryKey({ autoIncrement: true }),
		contentHash: text('content_hash').$type<Sha256HexDigest>().notNull()
	},
	(table) => [
		index('root_retention_rule_set_content_hash_idx').on(table.contentHash)
	]
);

export const rootRetentionRules = sqliteTable(
	'root_retention_rule',
	{
		ruleSetId: integer('rule_set_id').$type<RootRetentionRuleSetId>().notNull(),
		rootPrefix: text('root_prefix').$type<RootName>().notNull(),
		kind: text('kind', { enum: ['permanent', 'duration'] }).notNull(),
		ttlSeconds: integer('ttl_seconds').$type<TtlSeconds>()
	},
	(table) => [
		primaryKey({ columns: [table.ruleSetId, table.rootPrefix] }),
		check(
			'root_retention_rule_prefix_check',
			rootNameConstraint(table.rootPrefix)
		),
		check(
			'root_retention_rule_value_check',
			sql`(${table.kind} = 'permanent' AND ${table.ttlSeconds} IS NULL) OR (${table.kind} = 'duration' AND ${table.ttlSeconds} BETWEEN 1 AND 315360000)`
		)
	]
);

export const retentionMigrationState = sqliteTable(
	'retention_migration_state',
	{
		id: integer('id').primaryKey(),
		status: text('status', {
			enum: ['pending', 'complete']
		})
			.notNull()
			.default('pending'),
		ruleCursor: text('rule_cursor'),
		cacheCursor: integer('cache_cursor').notNull().default(0),
		ruleSetId: integer('rule_set_id').$type<RootRetentionRuleSetId>(),
		discardedRuleCount: integer('discarded_rule_count').notNull().default(0)
	},
	(table) => [
		check('retention_migration_singleton_check', sql`${table.id} = 1`),
		check(
			'retention_migration_cache_cursor_nonnegative',
			sql`${table.cacheCursor} >= 0`
		),
		check(
			'retention_migration_discarded_nonnegative',
			sql`${table.discardedRuleCount} >= 0`
		)
	]
);

export const retentionMigrationRules = sqliteTable(
	'retention_migration_rule',
	{
		sourceId: text('source_id').primaryKey(),
		rootPrefix: text('root_prefix').$type<RootName>().notNull(),
		ttlSeconds: integer('ttl_seconds').$type<TtlSeconds>().notNull()
	},
	(table) => [
		check(
			'retention_migration_rule_prefix_check',
			rootNameConstraint(table.rootPrefix)
		),
		check(
			'retention_migration_rule_ttl_check',
			sql`${table.ttlSeconds} BETWEEN 1 AND 315360000`
		)
	]
);

export const narInfos = sqliteTable(
	'narinfo',
	{
		cacheId: integer('cache_id').$type<CacheId>().notNull(),
		storePathHash: text('store_path_hash').$type<StorePathHash>().notNull(),
		storePath: text('store_path').$type<StorePathString>().notNull(),
		narHash: text('nar_hash').$type<NixSha256HashString>().notNull(),
		narSize: integer('nar_size').notNull(),
		referencesJson: text('references_json').notNull(),
		deriver: text('deriver'),
		ca: text('ca'),
		sigsJson: text('sigs_json').notNull().default('[]'),
		// The narinfo version, sourced from `generation_seq` on each (re)commit and
		// captured by the D1 reference edge, so a stale deletion compares against it
		// and can never remove a newer recommitted edge.
		generation: integer('generation')
			.$type<NarInfoGeneration>()
			.notNull()
			.default(narInfoGenerationSchema.parse(0)),
		signatureGeneration: integer('signature_generation')
			.$type<SigningKeyGeneration>()
			.notNull()
			.default(signingKeyGenerationSchema.parse(0)),
		pendingSignatureGeneration: integer(
			'pending_signature_generation'
		).$type<SigningKeyGeneration>(),
		createdAt: text('created_at').$type<IsoTimestamp>().notNull(),
		retentionEpoch: integer('retention_epoch').notNull().default(0),
		inheritanceExhausted: integer('inheritance_exhausted', { mode: 'boolean' })
			.notNull()
			.default(false),
		buildInputsJson: text('build_inputs_json'),
		// The version of the client's build-input algorithm that produced
		// `build_inputs_json`. Null when no build inputs were recorded.
		buildInputsVersion: integer('build_inputs_version'),
		// Whether this generation may have attestation references in D1. It is
		// false only when no reference was ever reserved for the generation.
		hasAttestations: integer('has_attestations', { mode: 'boolean' })
			.notNull()
			.default(true)
	},
	(table) => [
		primaryKey({ columns: [table.cacheId, table.storePathHash] }),
		// Reuse-view lookup starts with a store-path hash and then narrows to the
		// caches the view selects. Keep `store_path_hash` first in this index.
		index('narinfo_inheritance_source_idx').on(
			table.storePathHash,
			table.narHash,
			table.cacheId,
			table.generation
		),
		index('narinfo_store_path_hash_cache_idx').on(
			table.storePathHash,
			table.cacheId
		),
		index('narinfo_nar_hash_cache_id_store_path_hash_idx').on(
			table.narHash,
			table.cacheId,
			table.storePathHash
		),
		index('narinfo_pending_signature_generation_idx')
			.on(
				table.pendingSignatureGeneration,
				table.signatureGeneration,
				table.cacheId,
				table.storePathHash
			)
			.where(sql`${table.pendingSignatureGeneration} IS NOT NULL`),
		index('narinfo_signature_generation_idx').on(table.signatureGeneration)
	]
);

// A delete or offboarding does not reset this counter. Recommitting the same NAR
// therefore receives a generation above any deletion that captured the earlier
// row. The tenant's Durable Object owns this database, so the counter does not
// need a tenant column.
//
// `cache_kind` and `cache_name` mirror `cache`. There is no `cache_id`: the
// counter outlives the identity row of a deleted cache and carries over to a
// recreated cache of the same name.
export const generationSeq = sqliteTable(
	'generation_seq',
	{
		cacheKind: text('cache_kind', { enum: ['default', 'named'] }).notNull(),
		cacheName: text('cache_name').$type<CacheName>(),
		storePathHash: text('store_path_hash').$type<StorePathHash>().notNull(),
		nextGeneration: integer('next_generation')
			.$type<NarInfoGeneration>()
			.notNull()
			.default(narInfoGenerationSchema.parse(0))
	},
	(table) => [
		check(
			'generation_seq_cache_identity_check',
			sql`(${table.cacheKind} = 'default' AND ${table.cacheName} IS NULL) OR (${table.cacheKind} = 'named' AND ${table.cacheName} IS NOT NULL)`
		),
		uniqueIndex('generation_seq_default_identity_idx')
			.on(table.storePathHash)
			.where(sql`${table.cacheKind} = 'default'`),
		uniqueIndex('generation_seq_named_identity_idx')
			.on(table.cacheName, table.storePathHash)
			.where(sql`${table.cacheKind} = 'named'`)
	]
);

export const workSequence = sqliteTable('work_sequence', {
	id: integer('id').primaryKey(),
	value: integer('value').notNull().default(0)
});

export const publicationOperations = sqliteTable(
	'publication_operation',
	{
		id: text('id').$type<UploadId>().primaryKey(),
		cacheId: integer('cache_id').$type<CacheId>().notNull(),
		cacheGeneration: integer('cache_generation')
			.$type<CacheGeneration>()
			.notNull(),
		pushId: text('push_id').notNull(),
		canonicalJson: text('canonical_json').notNull(),
		acceptedAt: text('accepted_at').notNull(),
		pushExpiresAt: text('push_expires_at').notNull(),
		recoveryDeadline: text('recovery_deadline').notNull(),
		pruneAfter: text('prune_after').notNull(),
		blobJson: text('blob_json'),
		graceDecisionJson: text('grace_decision_json').notNull(),
		graceDeadline: text('grace_deadline').$type<IsoTimestamp>(),
		// No code uses this column. Dropping it needs a migration in every
		// tenant's Durable Object.
		rootExpiresAt: text('root_expires_at').$type<IsoTimestamp>(),
		state: text('state', {
			enum: ['accepted', 'servable', 'failed', 'expired']
		})
			.notNull()
			.default('accepted'),
		resultJson: text('result_json')
	},
	(table) => [
		index('publication_operation_prune_idx').on(table.state, table.pruneAfter),
		index('publication_operation_deadline_idx').on(
			table.state,
			table.recoveryDeadline,
			table.id
		)
	]
);

export const pendingUploads = sqliteTable(
	'pending_upload',
	{
		id: text('id').$type<UploadId>().primaryKey(),
		acceptedSequence: integer('accepted_sequence').notNull().default(0),
		acceptedExpiresAt: text('accepted_expires_at').$type<IsoTimestamp>(),
		commitStartedSequence: integer('commit_started_sequence'),
		cacheId: integer('cache_id').$type<CacheId>().notNull(),
		retentionEpoch: integer('retention_epoch').notNull().default(0),
		narHash: text('nar_hash').$type<NixSha256HashString>().notNull(),
		r2Key: text('r2_key').$type<R2ObjectKey>().notNull(),
		metadataJson: text('metadata_json').notNull(),
		recoveryDeadline: text('recovery_deadline'),
		createdAt: text('created_at').$type<IsoTimestamp>().notNull(),
		expiresAt: text('expires_at').$type<IsoTimestamp>().notNull(),
		// This marker survives an interrupted commit so `push --wait` can report the
		// result. Invalid content never creates a shared blob row.
		verdict: text('verdict', {
			enum: ['committing', 'pending', 'servable', 'mismatch', 'over-quota']
		}),
		settleFailures: integer('settle_failures').notNull().default(0),
		settleRetryAfter: text('settle_retry_after').$type<IsoTimestamp>(),
		lastSettleError: text('last_settle_error'),
		retryStartedActiveMs: integer('retry_started_active_ms'),
		settleExhaustion: text('settle_exhaustion', {
			enum: ['attempt-limit', 'eligible-age-limit']
		}),
		narRefreshPending: integer('nar_refresh_pending', { mode: 'boolean' })
			.notNull()
			.default(false),
		// Verification re-reads the subscribed session before sending a terminal
		// verdict, so a reconnect can replace this value while verification is running.
		sessionId: text('session_id').$type<SessionId>(),
		// `claimed_at` records the lease time, and `claim_owner` identifies the
		// verification pass. Owner checks prevent an expired pass from changing a row
		// after another pass claims it. Both columns are null while unclaimed; a client
		// re-drive clears them without changing the retry deadline.
		claimedAt: text('claimed_at').$type<IsoTimestamp>(),
		claimOwner: text('claim_owner'),
		// Whether a failure released the upload's share of its reservation. A new
		// start of the commit or a verification claim clears it, and the commit
		// counts as started again. `pending_upload_unreleased_commit_idx` lists
		// the started commits for which it is false.
		commitReleased: integer('commit_released', { mode: 'boolean' })
			.notNull()
			.default(false),
		// Capture the retention decision during negotiation so a later cache update
		// cannot alter this upload. Null also supports rows created before decisions
		// were stored and means that the cache granted no grace.
		graceDecisionJson: text('grace_decision_json'),
		// A commit attaches the path to the run root captured during negotiation.
		// Null preserves the behaviour of pushes that did not request a root.
		attachRootName: text('attach_root_name').$type<RootName>(),
		// The verdict reported by the queue consumer. It remains here until a pass
		// has enough subrequest allowance to apply it. A recorded verdict prevents another
		// consumer from claiming the row and repeating the decode. Rows created
		// before this column was added contain null.
		recordedVerdictJson: text('recorded_verdict_json'),
		// The compressed object's SHA-256 and byte length that the client declared
		// when it committed the upload. The first declaration is kept. Null for an
		// upload committed without one, including every row created before these
		// columns were added.
		declaredFileHash: text('declared_file_hash').$type<NixSha256HashString>(),
		declaredFileSize: integer('declared_file_size'),
		// When the client first committed the upload. Null for rows committed
		// before this column was added.
		committedAt: text('committed_at').$type<IsoTimestamp>(),
		// JSON: the latest attempt to create the upload's canonical object, and a
		// reservation that a write may still have used. Null until an attempt
		// starts.
		promotionJson: text('promotion_json')
	},
	// Maintenance finds the soonest-expiring upload, probes for work awaiting
	// verification, and checks listed staging keys for pending owners. Without
	// these indexes each pass scans the whole in-flight set.
	(table) => [
		index('pending_upload_fresh_ready_idx')
			.on(
				sql`MAX(COALESCE(${table.settleRetryAfter}, ''), COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', ${table.claimedAt}, '+360 seconds'), ''))`,
				table.id
			)
			.where(
				sql`(${table.verdict} = 'pending' OR ${table.verdict} = 'committing') AND (${table.recordedVerdictJson} IS NULL OR ${table.claimOwner} IS NULL) AND ${table.settleExhaustion} IS NULL`
			),
		index('pending_upload_recorded_ready_idx')
			.on(
				sql`CASE WHEN ${table.recordedVerdictJson} IS NOT NULL THEN COALESCE(${table.settleRetryAfter}, '') ELSE MAX(COALESCE(${table.settleRetryAfter}, ''), COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', ${table.claimedAt}, '+360 seconds'), '')) END`,
				table.id
			)
			.where(
				sql`${table.recordedVerdictJson} IS NOT NULL OR ${table.settleExhaustion} IS NOT NULL`
			),

		index('pending_upload_exhausted_ready_idx')
			.on(
				sql`MAX(COALESCE(${table.settleRetryAfter}, ''), COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', ${table.claimedAt}, '+360 seconds'), ''))`,
				table.id
			)
			.where(sql`${table.settleExhaustion} IS NOT NULL`),
		index('pending_upload_cache_retention_epoch_idx').on(
			table.cacheId,
			table.retentionEpoch
		),
		index('pending_upload_expires_at_idx').on(table.expiresAt),
		index('pending_upload_terminal_expires_at_idx')
			.on(table.expiresAt, table.id)
			.where(
				sql`${table.verdict} IS NULL OR ${table.verdict} = 'servable' OR ${table.verdict} = 'mismatch' OR ${table.verdict} = 'over-quota'`
			),
		index('pending_upload_verdict_idx')
			.on(table.verdict)
			.where(
				sql`${table.verdict} = 'pending' OR ${table.verdict} = 'committing'`
			),
		index('pending_upload_r2_key_idx').on(table.r2Key),
		index('pending_upload_recorded_retry_idx')
			.on(sql`COALESCE(${table.settleRetryAfter}, '')`, table.id)
			.where(
				sql`${table.recordedVerdictJson} IS NOT NULL AND ${table.settleExhaustion} IS NULL`
			)
	]
);

export const retryEligibility = sqliteTable('retry_eligibility', {
	id: text('id').primaryKey(),
	isEligible: integer('is_eligible', { mode: 'boolean' }).notNull()
});

export const pendingAttestations = sqliteTable(
	'pending_attestation',
	{
		id: text('id').$type<UploadId>().primaryKey(),
		cacheId: integer('cache_id').$type<CacheId>().notNull(),
		storePathHash: text('store_path_hash').$type<StorePathHash>(),
		validatedBundleJson: text('validated_bundle_json'),
		digest: text('digest').$type<Sha256HexDigest>().notNull(),
		predicateType: text('predicate_type').$type<PredicateType>(),
		r2Key: text('r2_key').$type<R2ObjectKey>().notNull(),
		createdAt: text('created_at').$type<IsoTimestamp>().notNull(),
		expiresAt: text('expires_at').$type<IsoTimestamp>().notNull()
	},
	// Maintenance finds the soonest-expiring upload or completed response and
	// checks listed staging keys for their owners. The indexes spare scans of
	// every staged bundle.
	(table) => [
		index('pending_attestation_cache_id_idx').on(table.cacheId),
		index('pending_attestation_expires_at_idx').on(table.expiresAt),
		index('pending_attestation_r2_key_idx').on(table.r2Key)
	]
);

export const pendingAttestationSubjects = sqliteTable(
	'pending_attestation_subject',
	{
		uploadId: text('upload_id').$type<UploadId>().notNull(),
		subjectName: text('subject_name').notNull(),
		narDigest: text('nar_digest').$type<Sha256HexDigest>().notNull()
	},
	(table) => [
		primaryKey({
			columns: [table.uploadId, table.subjectName, table.narDigest]
		})
	]
);

export const cacheTeardowns = sqliteTable('cache_teardown', {
	cacheId: integer('cache_id').$type<CacheId>().primaryKey()
});

export const stagingCleanup = sqliteTable(
	'staging_cleanup',
	{
		cacheId: integer('cache_id').$type<CacheId>().notNull(),
		r2Key: text('r2_key').$type<R2ObjectKey>().notNull()
	},
	(table) => [primaryKey({ columns: [table.cacheId, table.r2Key] })]
);

export const narInfoDeletions = sqliteTable(
	'narinfo_deletion',
	{
		cacheId: integer('cache_id').$type<CacheId>().notNull(),
		storePathHash: text('store_path_hash').$type<StorePathHash>().notNull(),
		narHash: text('nar_hash').$type<NixSha256HashString>().notNull(),
		// The generation of the narinfo version this deletion captured, so the D1
		// reference edge it retires is targeted by exact `(…, generation)` and a
		// replayed deletion compares against the live row before acting.
		generation: integer('generation')
			.$type<NarInfoGeneration>()
			.notNull()
			.default(narInfoGenerationSchema.parse(0)),
		createdAt: text('created_at').$type<IsoTimestamp>().notNull(),
		explicit: integer('explicit', { mode: 'boolean' }).notNull().default(false),
		protectionCutoff: integer('protection_cutoff'),
		protectionCapturedAt: text('protection_captured_at').$type<IsoTimestamp>(),
		// Whether a deletion deferred for attestation inheritance has already
		// deleted its narinfo object. Garbage collection does not treat such an
		// entry as work until the deferral ends.
		withdrawn: integer('withdrawn', { mode: 'boolean' })
			.notNull()
			.default(false),
		// The value of the deleted narinfo row's `has_attestations`, or true when
		// the deletion did not record it.
		hasAttestations: integer('has_attestations', { mode: 'boolean' })
			.notNull()
			.default(true)
	},
	(table) => [
		primaryKey({
			columns: [table.cacheId, table.storePathHash, table.generation]
		}),
		index('narinfo_deletion_inheritance_source_idx').on(
			table.storePathHash,
			table.narHash,
			table.cacheId,
			table.generation
		)
	]
);

/**
The generations of planned narinfo replacements whose charge can still reach
D1. The row that a replacement inserts removes the entry in the same
transaction. Otherwise garbage collection queues the generation for narinfo
deletion once `due_at` passes, which is after the charge's D1 deadline.
*/
export const replacementChargeCleanups = sqliteTable(
	'replacement_charge_cleanup',
	{
		cacheId: integer('cache_id').$type<CacheId>().notNull(),
		storePathHash: text('store_path_hash').$type<StorePathHash>().notNull(),
		generation: integer('generation').$type<NarInfoGeneration>().notNull(),
		narHash: text('nar_hash').$type<NixSha256HashString>().notNull(),
		dueAt: text('due_at').$type<IsoTimestamp>().notNull()
	},
	(table) => [
		primaryKey({
			columns: [table.cacheId, table.storePathHash, table.generation]
		}),
		index('replacement_charge_cleanup_due_idx').on(table.dueAt)
	]
);

/**
Committed paths that have yet to inherit attestations from other caches. The
maintenance alarm drains the rows. A row leaves the queue when inheritance
ends or its narinfo row no longer has the queued generation. Failed attempts
remain queued for a retry.
*/
export const attestationInheritances = sqliteTable(
	'attestation_inheritance',
	{
		cacheId: integer('cache_id').$type<CacheId>().notNull(),
		storePathHash: text('store_path_hash').$type<StorePathHash>().notNull(),
		generation: integer('generation').$type<NarInfoGeneration>().notNull(),
		narHash: text('nar_hash').$type<NixSha256HashString>().notNull(),
		acceptedUploadId: text('accepted_upload_id').$type<UploadId>(),
		acceptedSequence: integer('accepted_sequence').notNull().default(0),
		acceptedExpiresAt: text('accepted_expires_at').$type<IsoTimestamp>(),
		commitStartedSequence: integer('commit_started_sequence'),
		queuedSequence: integer('queued_sequence').notNull().default(0),
		sourceEndCacheId: integer('source_end_cache_id'),
		sourceEndGeneration: integer('source_end_generation'),
		sourceCacheId: integer('source_cache_id').notNull().default(0),
		sourceGeneration: integer('source_generation').notNull().default(-1),
		sourceReferenceCacheId: integer('source_reference_cache_id')
			.notNull()
			.default(0),
		sourceReferenceEndGeneration: integer('source_reference_end_generation'),
		sourceReferenceGeneration: integer('source_reference_generation')
			.notNull()
			.default(-1),
		sourceReferenceComplete: integer('source_reference_complete', {
			mode: 'boolean'
		})
			.notNull()
			.default(false),
		sourcePredicateType: text('source_predicate_type').$type<PredicateType>(),
		sourceDigest: text('source_digest').$type<Sha256HexDigest>(),
		attempts: integer('attempts').notNull().default(0),
		deferrals: integer('deferrals').notNull().default(0),
		retryStartedActiveMs: integer('retry_started_active_ms'),
		claimOwner: text('claim_owner'),
		notBefore: text('not_before').$type<IsoTimestamp>().notNull()
	},
	(table) => [
		primaryKey({
			columns: [table.cacheId, table.storePathHash, table.generation]
		}),
		index('attestation_inheritance_not_before_idx').on(table.notBefore),
		index('attestation_inheritance_cutoff_idx').on(
			table.storePathHash,
			table.narHash,
			table.acceptedSequence,
			table.cacheId,
			table.generation,
			table.queuedSequence,
			table.acceptedExpiresAt,
			table.commitStartedSequence
		),
		index('attestation_inheritance_path_nar_idx').on(
			table.storePathHash,
			table.narHash,
			table.cacheId,
			table.generation
		)
	]
);

export const attestationInheritanceFailures = sqliteTable(
	'attestation_inheritance_failure',
	{
		cacheId: integer('cache_id').$type<CacheId>().notNull(),
		storePathHash: text('store_path_hash').$type<StorePathHash>().notNull(),
		generation: integer('generation').$type<NarInfoGeneration>().notNull(),
		category: text('category', { enum: ['inheritance-failed'] }).notNull(),
		exhaustion: text('exhaustion', {
			enum: ['attempt-limit', 'eligible-age-limit']
		}).notNull(),
		failures: integer('failures').notNull(),
		exhaustedAt: text('exhausted_at').$type<IsoTimestamp>().notNull(),
		expiresAt: text('expires_at').$type<IsoTimestamp>().notNull()
	},
	(table) => [
		primaryKey({
			columns: [table.cacheId, table.storePathHash, table.generation]
		}),
		index('attestation_inheritance_failure_expiry_idx').on(table.expiresAt)
	]
);

export const authKeys = sqliteTable(
	'auth_key',
	{
		id: text('id').primaryKey(),
		// New keys always have a JWKS key ID so verifiers can select a key across
		// rotation. The empty default preserves rows created before key IDs existed.
		kid: text('kid')
			.$type<AuthKeyId>()
			.notNull()
			.default(authKeyIdSchema.parse('')),
		privateJwkJson: text('private_jwk_json').notNull(),
		publicJwkJson: text('public_jwk_json').notNull(),
		createdAt: text('created_at').$type<IsoTimestamp>().notNull(),
		scheduledRetireAt: text('scheduled_retire_at').$type<IsoTimestamp>(),
		retiredAt: text('retired_at').$type<IsoTimestamp>()
	},
	// The maintenance pass finds the soonest scheduled retirement among the keys
	// still in service; filtering on `retired_at` then ordering by
	// `scheduled_retire_at` uses this index.
	(table) => [
		index('auth_key_retirement_idx').on(
			table.retiredAt,
			table.scheduledRetireAt
		)
	]
);

// Keep the retired table empty for one expand-contract window. A preceding
// Worker can then finish or be restored after this migration applies: its token
// lookup returns no row and its expiry cleanup remains valid. Current runtime
// services do not read or write this table.
export const legacyRefreshTokens = sqliteTable(
	'refresh_token',
	{
		id: text('id').primaryKey(),
		secretHash: text('secret_hash').notNull(),
		ruleId: text('rule_id').$type<TrustRuleId>().notNull(),
		subject: text('subject').$type<OidcSubject>().notNull(),
		createdAt: text('created_at').$type<IsoTimestamp>().notNull(),
		expiresAt: text('expires_at').$type<IsoTimestamp>().notNull()
	},
	(table) => [index('refresh_token_expires_at_idx').on(table.expiresAt)]
);

// A refresh-token family has one active member and an absolute expiry. Rotation
// advances the active member. Spent members remain so later replay can revoke
// the family. The stored grants start with the authority granted by the external
// exchange and narrow when a refresh requests less authority. Every later
// rotation is bounded by the stored grants.
export const legacyRefreshTokenFamilies = sqliteTable(
	'refresh_token_family',
	{
		id: text('id').primaryKey(),
		activeMemberId: text('active_member_id').notNull(),
		generation: integer('generation').notNull(),
		ruleId: text('rule_id').$type<TrustRuleId>().notNull(),
		subject: text('subject').$type<OidcSubject>().notNull(),
		grantsJson: text('grants_json'),
		createdAt: text('created_at').$type<IsoTimestamp>().notNull(),
		expiresAt: text('expires_at').$type<IsoTimestamp>().notNull()
	},
	(table) => [
		unique('refresh_token_family_active_member_unique').on(
			table.activeMemberId
		),
		index('refresh_token_family_rule_idx').on(table.ruleId, table.id),
		index('refresh_token_family_expires_at_idx').on(table.expiresAt, table.id)
	]
);

// Every member remains until its family expires or is revoked. A spent member
// may also store an encrypted successor secret for retry recovery.
export const legacyRefreshTokenMembers = sqliteTable(
	'refresh_token_member',
	{
		id: text('id').primaryKey(),
		familyId: text('family_id').notNull(),
		generation: integer('generation').notNull(),
		secretHash: text('secret_hash').notNull(),
		successorEnvelope: text('successor_envelope'),
		createdAt: text('created_at').$type<IsoTimestamp>().notNull()
	},
	(table) => [
		unique('refresh_token_member_family_generation_unique').on(
			table.familyId,
			table.generation
		),
		index('refresh_token_member_family_idx').on(table.familyId)
	]
);

export const refreshTokenFamilies = sqliteTable(
	'refresh_session_family',
	{
		id: text('id').primaryKey(),
		activeMemberId: text('active_member_id').notNull(),
		generation: integer('generation').notNull(),
		createdAt: text('created_at').$type<IsoTimestamp>().notNull(),
		expiresAt: text('expires_at').$type<IsoTimestamp>().notNull(),
		// Families created before these columns existed have no recorded owner
		// until their next rotation.
		issuer: text('issuer').$type<OidcIssuer>(),
		subject: text('subject').$type<OidcSubject>(),
		rule: text('rule').$type<TrustRuleId>(),
		// When a replayed refresh token ended the family. The family then has no
		// members, so it cannot renew, and the row remains so that the tenant
		// can find the session and revoke it with the access keys below it.
		replayedAt: text('replayed_at').$type<IsoTimestamp>(),
		// Whether a replay ended the family while access keys remain below it.
		// Collection keeps such a family. Deleting or collecting the last key
		// below it clears the flag.
		retainedByKeys: integer('retained_by_keys', { mode: 'boolean' })
			.notNull()
			.default(false)
	},
	(table) => [
		unique('refresh_session_family_active_member_unique').on(
			table.activeMemberId
		),
		// Releases before migration 0090_access_keys read families through this
		// index in collection and maintenance. Later releases use the two partial
		// indexes below. Drop this index once no supported rollback target
		// predates 0090_access_keys.
		index('refresh_session_family_expires_at_idx').on(
			table.expiresAt,
			table.id
		),
		// Collection and maintenance scans read families in expiry order. The
		// families that keys retain stay out of this index, so those scans never
		// read them.
		index('refresh_session_family_collectable_idx')
			.on(table.expiresAt, table.id)
			.where(sql`${table.retainedByKeys} = 0`),
		index('refresh_session_family_retained_idx')
			.on(table.id)
			.where(sql`${table.retainedByKeys} = 1`)
	]
);

// The nonce of each target-bound subject token that the tenant has accepted. The
// tenant keeps each row until verification would refuse the token anyway, and
// refuses a replay of the token until then.
export const consumedSubjectNonces = sqliteTable(
	'consumed_subject_nonce',
	{
		nonce: text('nonce').primaryKey(),
		expiresAt: text('expires_at').$type<IsoTimestamp>().notNull()
	},
	(table) => [
		index('consumed_subject_nonce_expires_at_idx').on(table.expiresAt)
	]
);

export const planArchiveIdentities = sqliteTable(
	'plan_archive_identity',
	{
		ticket: text('ticket').primaryKey(),
		binding: text('binding').notNull(),
		identity: text('identity').notNull(),
		expiresAt: text('expires_at').$type<IsoTimestamp>().notNull()
	},
	(table) => [index('plan_archive_identity_expiry_idx').on(table.expiresAt)]
);

export const refreshTokenMembers = sqliteTable(
	'refresh_session_member',
	{
		id: text('id').primaryKey(),
		familyId: text('family_id').notNull(),
		generation: integer('generation').notNull(),
		credentialHash: text('credential_hash').notNull(),
		successorEnvelope: text('successor_envelope'),
		successorExpiresAt: text('successor_expires_at').$type<IsoTimestamp>(),
		createdAt: text('created_at').$type<IsoTimestamp>().notNull()
	},
	(table) => [
		unique('refresh_session_member_family_generation_unique').on(
			table.familyId,
			table.generation
		),
		index('refresh_session_member_family_idx').on(table.familyId),
		index('refresh_session_member_successor_expiry_idx')
			.on(table.successorExpiresAt, table.id)
			.where(sql`${table.successorExpiresAt} IS NOT NULL`)
	]
);

// The parent is the session or access key that created the key, or neither
// for a key that a token without a session created.
export const accessKeys = sqliteTable(
	'access_key',
	{
		id: text('id').$type<AccessKeyId>().primaryKey(),
		// A bearer key has a secret hash and issued grants. A webhook key has
		// neither: it has an actor, grant templates and a secret version, and
		// its secret is derived from a deployment key.
		kind: text('kind', { enum: ['bearer', 'webhook'] })
			.notNull()
			.default('bearer'),
		secretHash: text('secret_hash'),
		grantsJson: text('grants_json'),
		actorJson: text('actor_json'),
		grantTemplatesJson: text('grant_templates_json'),
		secretVersion: integer('secret_version'),
		parentKind: text('parent_kind', { enum: ['session', 'access-key'] }),
		parentId: text('parent_id'),
		rootIdentityJson: text('root_identity_json').notNull(),
		rootRule: text('root_rule').$type<TrustRuleId>(),
		creatorSubject: text('creator_subject').$type<OidcSubject>().notNull(),
		createdAt: text('created_at').$type<IsoTimestamp>().notNull(),
		expiresAt: text('expires_at').$type<IsoTimestamp>(),
		// Whether a session is above the key, at any depth. The keys of a
		// subject that have no session above them are one origin.
		sessionAbove: integer('session_above', { mode: 'boolean' })
			.notNull()
			.default(false)
	},
	(table) => [
		check(
			'access_key_parent_check',
			sql`(${table.parentKind} IS NULL) = (${table.parentId} IS NULL)`
		),
		check(
			'access_key_kind_check',
			sql`(${table.kind} = 'bearer' AND ${table.secretHash} IS NOT NULL AND ${table.grantsJson} IS NOT NULL AND ${table.actorJson} IS NULL AND ${table.grantTemplatesJson} IS NULL AND ${table.secretVersion} IS NULL) OR (${table.kind} = 'webhook' AND ${table.secretHash} IS NULL AND ${table.grantsJson} IS NULL AND ${table.actorJson} IS NOT NULL AND ${table.grantTemplatesJson} IS NOT NULL AND ${table.secretVersion} IS NOT NULL)`
		),
		// The origin count must repeat this literal predicate, or SQLite cannot
		// use the partial index.
		index('access_key_subject_origin_idx')
			.on(table.creatorSubject)
			.where(sql`${table.sessionAbove} = 0`),
		index('access_key_expires_at_idx')
			.on(table.expiresAt, table.id)
			.where(sql`${table.expiresAt} IS NOT NULL`)
	]
);

// Triggers on `access_key` keep `key_count` equal to the number of rows, so a
// creation checks the tenant limit without counting the keys.
export const accessKeyState = sqliteTable('access_key_state', {
	id: integer('id').primaryKey(),
	keyCount: integer('key_count').notNull()
});

// Triggers on `oidc_trust` increment `revision` on every insert, update and
// delete. A tenant object keeps its parsed enabled rules while the revision
// stays the same. Writes outside the trust service, such as migrations, reach
// the revision through the triggers too.
export const oidcTrustRevision = sqliteTable('oidc_trust_revision', {
	id: integer('id').primaryKey(),
	revision: integer('revision').notNull()
});

// One row for each session or access key above an access key. When the
// garbage collector deletes an expired key, it deletes the rows where that key
// is the descendant and keeps the rows where it is the ancestor. Revoking a
// session or key further up then still reaches the keys below the expired key.
export const accessKeyAncestors = sqliteTable(
	'access_key_ancestor',
	{
		ancestorKind: text('ancestor_kind', {
			enum: ['session', 'access-key']
		}).notNull(),
		ancestorId: text('ancestor_id').notNull(),
		descendantId: text('descendant_id').$type<AccessKeyId>().notNull()
	},
	(table) => [
		primaryKey({
			columns: [table.ancestorKind, table.ancestorId, table.descendantId]
		}),
		index('access_key_ancestor_descendant_idx').on(table.descendantId)
	]
);

// `configure` persists the identity assigned by the control plane. The Durable
// Object uses these values for its tenant namespace, token identity, and fixed
// owner rule. The version fence rejects equal or older deliveries so a retry
// cannot restore stale identity or owner access.
export const tenantIdentity = sqliteTable('tenant_identity', {
	id: text('id').primaryKey(),
	tenant: text('tenant').$type<TenantId>().notNull(),
	issuer: text('issuer').notNull(),
	audience: text('audience').notNull(),
	ownerIssuer: text('owner_issuer').notNull(),
	ownerSubject: text('owner_subject').notNull(),
	ownerAudience: text('owner_audience').notNull(),
	configVersion: integer('config_version').notNull()
});

export const signingKeys = sqliteTable('signing_key', {
	id: text('id').primaryKey(),
	privateJwkJson: text('private_jwk_json').notNull(),
	publicKey: text('public_key').notNull(),
	signing: integer('signing', { mode: 'boolean' }).notNull().default(true),
	published: integer('published', { mode: 'boolean' }).notNull().default(true),
	generation: integer('generation')
		.$type<SigningKeyGeneration>()
		.notNull()
		.default(signingKeyGenerationSchema.parse(0)),
	createdAt: text('created_at').$type<IsoTimestamp>().notNull()
});

export const signingKeySequence = sqliteTable('signing_key_sequence', {
	id: text('id').primaryKey(),
	nextGeneration: integer('next_generation')
		.$type<SigningKeyGeneration>()
		.notNull()
});

export const signingKeyBackfills = sqliteTable('signing_key_backfill', {
	keyId: text('key_id').primaryKey(),
	generation: integer('generation').$type<SigningKeyGeneration>().notNull(),
	state: text('state', {
		enum: ['running', 'retrying', 'complete']
	}).notNull(),
	startedAt: text('started_at').$type<IsoTimestamp>().notNull(),
	updatedAt: text('updated_at').$type<IsoTimestamp>().notNull(),
	completedAt: text('completed_at').$type<IsoTimestamp>(),
	resigned: integer('resigned').notNull().default(0),
	failureOperation: text('failure_operation', {
		enum: ['resigning', 'cache-purge']
	}),
	failedAt: text('failed_at').$type<IsoTimestamp>(),
	failureMessage: text('failure_message')
});

// A narinfo that the backfill of `target_generation` set aside because it
// cannot be published. The row applies only while the narinfo keeps
// `narinfo_generation`, so a re-commit of the path makes it stale. The key
// starts with the narinfo's own key, because the backfill looks a narinfo up
// with a range on the target generation.
export const backfillUnpublishableNarInfos = sqliteTable(
	'backfill_unpublishable_narinfo',
	{
		cacheId: integer('cache_id').$type<CacheId>().notNull(),
		storePathHash: text('store_path_hash').$type<StorePathHash>().notNull(),
		targetGeneration: integer('target_generation')
			.$type<SigningKeyGeneration>()
			.notNull(),
		narInfoGeneration: integer('narinfo_generation')
			.$type<NarInfoGeneration>()
			.notNull(),
		defect: text('defect').$type<BackfillEntryDefect>().notNull(),
		failedAttempts: integer('failed_attempts').notNull(),
		setAsideAt: text('set_aside_at').$type<IsoTimestamp>().notNull()
	},
	(table) => [
		primaryKey({
			columns: [table.cacheId, table.storePathHash, table.targetGeneration]
		})
	]
);

export const cachePurgeContinuations = sqliteTable(
	'cache_purge_continuation',
	{
		id: text('id').primaryKey(),
		kind: text('kind', { enum: ['backfill', 'mutation'] }).notNull(),
		signingKeyId: text('signing_key_id'),
		entriesJson: text('entries_json').notNull(),
		createdAt: text('created_at').$type<IsoTimestamp>().notNull(),
		expiresAt: text('expires_at').$type<IsoTimestamp>().notNull(),
		lastAttemptAt: text('last_attempt_at').$type<IsoTimestamp>(),
		lastError: text('last_error'),
		nextAttemptAt: text('next_attempt_at').$type<IsoTimestamp>(),
		failedAttempts: integer('failed_attempts').notNull().default(0),
		// The queue sends lower values first: 0 for an urgent purge, 1 for a
		// routine one. A backfill row has 1, or 2 when it has a recorded
		// failure.
		priority: integer('priority').notNull().default(1)
	},
	(table) => [
		index('cache_purge_kind_priority_created_at_idx').on(
			table.kind,
			table.priority,
			table.createdAt
		)
	]
);

export const retentionRoots = sqliteTable(
	'retention_root',
	{
		cacheId: integer('cache_id').$type<CacheId>().notNull(),
		name: text('name').$type<RootName>().notNull(),
		retentionEpoch: integer('retention_epoch').notNull().default(0),
		closeAppliedEpoch: integer('close_applied_epoch').notNull().default(0),
		closeGraceUntil: text('close_grace_until').$type<IsoTimestamp>(),
		expiresAt: text('expires_at').$type<IsoTimestamp>(),
		createdAt: text('created_at').$type<IsoTimestamp>().notNull(),
		updatedAt: text('updated_at').$type<IsoTimestamp>().notNull(),
		incarnation: integer('incarnation').$type<RootIncarnation>(),
		// The number of target rows of the root's incarnation. A root that
		// existed before migration 0085 has NULL until the backfill counts its
		// rows, and a listing counts them itself until then.
		targetCount: integer('target_count')
	},
	// The maintenance pass finds the soonest-expiring TTL root; the index spares
	// it a scan of every root.
	(table) => [
		primaryKey({ columns: [table.cacheId, table.name] }),
		index('retention_root_cache_retention_epoch_idx').on(
			table.cacheId,
			table.retentionEpoch,
			table.name
		),
		index('retention_root_close_applied_epoch_idx').on(
			table.cacheId,
			table.closeAppliedEpoch,
			table.name
		),
		index('retention_root_expires_at_idx').on(table.expiresAt),
		index('retention_root_cache_expires_at_name_idx').on(
			table.cacheId,
			table.expiresAt,
			table.name
		)
	]
);

export const retentionRootTargets = sqliteTable(
	'retention_root_target',
	{
		cacheId: integer('cache_id').$type<CacheId>().notNull(),
		rootName: text('root_name').$type<RootName>().notNull(),
		storePathHash: text('store_path_hash').$type<StorePathHash>().notNull(),
		storePath: text('store_path').$type<StorePathString>().notNull(),
		incarnation: integer('incarnation').$type<RootIncarnation>()
	},
	(table) => [
		primaryKey({
			columns: [table.cacheId, table.rootName, table.storePathHash]
		}),
		// SQLite uses a partial index only when the query's terms imply its
		// predicate. `incarnation = ?` implies `IS NOT NULL`; no comparison with
		// a bound parameter implies a range such as `> 0`.
		index('retention_root_target_incarnation_idx')
			.on(table.incarnation, table.storePathHash)
			.where(sql`${table.incarnation} IS NOT NULL`),
		// Rows without an incarnation belong to a root that an earlier version
		// of cupboard created and that nothing has replaced since, or were left
		// by such a version under a name without a root. This version adds
		// them only when it attaches paths to such a root, and a release of
		// them removes them.
		index('retention_root_target_legacy_idx')
			.on(table.cacheId, table.rootName)
			.where(sql`${table.incarnation} IS NULL`),
		// A commit that reclaims a path deletes the path's rows in every root,
		// and the collection scan seeds from every row of the cache in path
		// order. Both read rows of every incarnation, including released ones,
		// so this index must not be partial.
		index('retention_root_target_path_idx').on(
			table.cacheId,
			table.storePathHash
		)
	]
);

// The progress of the backfill of `retention_root.target_count`. The backfill
// visits the roots in rowid order up to the highest rowid at migration time.
// Every root inserted after the migration has a count.
export const rootTargetCountBackfill = sqliteTable(
	'root_target_count_backfill',
	{
		id: integer('id').primaryKey(),
		rowidHighWater: integer('rowid_high_water').notNull(),
		cursor: integer('cursor').notNull()
	},
	(table) => [
		check('root_target_count_backfill_id_check', sql`${table.id} = 1`),
		check(
			'root_target_count_backfill_cursor_check',
			sql`${table.cursor} BETWEEN 0 AND ${table.rowidHighWater}`
		)
	]
);

// An incarnation of a root that a replacement, a removal or an expiry has
// released, and whose target rows are still to be drained. The drain grants
// `retain_until` to each released path whose narinfo row was created at or
// before `released_at`. A closed-root release also requires the row's
// retention epoch to be at most `close_retention_epoch`.
export const retentionRootReleases = sqliteTable(
	'retention_root_release',
	{
		id: integer('id').primaryKey({ autoIncrement: true }),
		cacheId: integer('cache_id').$type<CacheId>().notNull(),
		rootName: text('root_name').$type<RootName>().notNull(),
		incarnation: integer('incarnation').$type<RootIncarnation>(),
		releasedAt: text('released_at').$type<IsoTimestamp>().notNull(),
		retainUntil: text('retain_until').$type<IsoTimestamp>(),
		closeRetentionEpoch: integer('close_retention_epoch')
	},
	(table) => [
		index('retention_root_release_cache_idx').on(table.cacheId, table.id),
		index('retention_root_release_root_idx').on(
			table.cacheId,
			table.rootName,
			table.incarnation
		)
	]
);

// The collector treats an unexpired grace deadline as another reachability
// source, so it retains the path's whole closure. Deadlines extend monotonically
// and disappear when they expire or when the narinfo is deleted. Admin summaries
// expose only the earliest live deadline for each cache.
export const retentionGrace = sqliteTable(
	'retention_grace',
	{
		cacheId: integer('cache_id').$type<CacheId>().notNull(),
		storePathHash: text('store_path_hash').$type<StorePathHash>().notNull(),
		retainUntil: text('retain_until').$type<IsoTimestamp>().notNull()
	},
	(table) => [
		primaryKey({ columns: [table.cacheId, table.storePathHash] }),
		index('retention_grace_retain_until_idx').on(table.retainUntil),
		// Do not add `store_path_hash`. SQLite would then prefer this index to
		// the primary key for a lookup by a list of paths, because it would cover
		// the query, and the lookup would read every grace row of the cache.
		index('retention_grace_cache_deadline_idx').on(
			table.cacheId,
			table.retainUntil
		)
	]
);

export const garbageCollectionScans = sqliteTable('garbage_collection_scan', {
	cacheId: integer('cache_id').$type<CacheId>().primaryKey(),
	phase: text('phase', {
		enum: [
			'expire-roots',
			'expire-grace',
			'roots',
			'grace',
			'mark',
			'collect',
			'clear'
		]
	}).notNull(),
	cursor: text('cursor').notNull().default(''),
	markStorePathHash: text('mark_store_path_hash').$type<StorePathHash>(),
	referenceCursor: integer('reference_cursor').notNull().default(-1),
	allowEmptyCollection: integer('allow_empty_collection', { mode: 'boolean' })
		.notNull()
		.default(false),
	// A root target or grace path that the seed phases found with a narinfo
	// row in the cache, or null. The empty-cache guard checks that the path
	// still has one.
	presentSeedHash: text('present_seed_hash').$type<StorePathHash>()
});

// The paths an incremental scan still has to mark. The collection write barrier
// adds to this table from triggers whenever a write can make a path reachable,
// so the mark keeps up with commits and root writes that land between a scan's
// bounded chunks.
export const garbageCollectionFrontier = sqliteTable(
	'garbage_collection_frontier',
	{
		cacheId: integer('cache_id').$type<CacheId>().notNull(),
		storePathHash: text('store_path_hash').$type<StorePathHash>().notNull()
	},
	(table) => [primaryKey({ columns: [table.cacheId, table.storePathHash] })]
);

export const garbageCollectionMarks = sqliteTable(
	'garbage_collection_mark',
	{
		cacheId: integer('cache_id').$type<CacheId>().notNull(),
		storePathHash: text('store_path_hash').$type<StorePathHash>().notNull()
	},
	(table) => [primaryKey({ columns: [table.cacheId, table.storePathHash] })]
);

// One row per cache. Collection deletes the row of a deleted cache that has
// nothing left to collect, and an input trigger recreates it on a later write.
// `inputs_changed` records whether a write that can change which paths a
// collection scan keeps has happened since the last scan started.
// `scan_completed_at` records when the last scan completed; a new cache counts
// as scanned when it is created. Triggers set `inputs_changed`, and
// `GarbageCollectionInputs` clears it. The index finds the changed cache that
// can be scanned first.
export const garbageCollectionInputs = sqliteTable(
	'garbage_collection_input',
	{
		cacheId: integer('cache_id').$type<CacheId>().primaryKey(),
		inputsChanged: integer('inputs_changed', { mode: 'boolean' })
			.notNull()
			.default(true),
		scanCompletedAt: text('scan_completed_at').$type<IsoTimestamp>()
	},
	(table) => [
		index('garbage_collection_input_changed_idx').on(
			table.inputsChanged,
			table.scanCompletedAt
		)
	]
);

// A tenant-wide collection advances through the caches that have a
// `garbage_collection_input` row, in identity order. This table's single row
// records the cache that the next pass visits first: a cache whose scan or
// close-history cleanup is in progress, or the cache after the last one that a
// pass visited. The next cache is selected without loading the complete cache
// registry.
export const garbageCollectionTenantRuns = sqliteTable(
	'garbage_collection_tenant_run',
	{
		id: integer('id').primaryKey(),
		cacheId: integer('cache_id').$type<CacheId>().notNull()
	}
);

// Local step 4 imports these policies. The recovery service can list and
// remove them while import is pending.
export const legacyRetentionPolicies = sqliteTable(
	'retention_policy',
	{
		id: text('id').primaryKey(),
		kind: text('kind', { enum: ['cache', 'root-name-prefix'] }).notNull(),
		cacheId: integer('cache_id').$type<CacheId>(),
		rootNamePrefix: text('root_name_prefix'),
		defaultTtlSeconds: integer('default_ttl_seconds')
			.$type<TtlSeconds>()
			.notNull(),
		createdAt: text('created_at').$type<IsoTimestamp>().notNull()
	},
	(table) => [
		check(
			'retention_policy_identity_check',
			sql`(${table.kind} = 'cache' AND ${table.cacheId} IS NOT NULL AND ${table.rootNamePrefix} IS NULL) OR (${table.kind} = 'root-name-prefix' AND ${table.cacheId} IS NULL AND ${table.rootNamePrefix} IS NOT NULL)`
		),
		uniqueIndex('retention_policy_cache_idx')
			.on(table.cacheId)
			.where(sql`${table.kind} = 'cache'`),
		uniqueIndex('retention_policy_root_name_prefix_idx')
			.on(table.rootNamePrefix)
			.where(sql`${table.kind} = 'root-name-prefix'`)
	]
);

export const legacyRetentionGracePolicies = sqliteTable(
	'retention_grace_policy',
	{
		id: text('id').primaryKey(),
		cachePrefix: text('cache_prefix').notNull(),
		graceSeconds: integer('grace_seconds').$type<GraceSeconds>().notNull(),
		createdAt: text('created_at').$type<IsoTimestamp>().notNull()
	},
	(table) => [
		unique('retention_grace_policy_cache_prefix_unique').on(table.cachePrefix)
	]
);

// Background verification resumes after this composite cache and store-path
// position. An empty position starts, or wraps, at the first cache and hash.
export const verificationCursor = sqliteTable('verification_cursor', {
	id: text('id').primaryKey(),
	cacheId: integer('cache_id').$type<CacheId>().notNull(),
	lastStorePathHash: text('last_store_path_hash'),
	updatedAt: text('updated_at').$type<IsoTimestamp>().notNull()
});

// Decoded issuer and audience values select a configured verification target.
// After verification, the claims and requested grants select a policy rule.
// The owner rule takes its wildcard identity from `tenant_identity`.
// `display_json` records provenance from a preset, and disabling a rule retains
// its audit row.
export const oidcTrust = sqliteTable('oidc_trust', {
	id: text('id').$type<TrustRuleId>().primaryKey(),
	issuer: text('issuer').notNull(),
	audience: text('audience').notNull(),
	claimsJson: text('claims_json').notNull().default('{}'),
	permittedGrantsJson: text('permitted_grants_json').notNull().default('[]'),
	displayJson: text('display_json'),
	createdAt: text('created_at').$type<IsoTimestamp>().notNull(),
	disabledAt: text('disabled_at').$type<IsoTimestamp>()
});

export const reuseViews = sqliteTable(
	'reuse_view',
	{
		name: text('name').$type<ReuseViewName>().primaryKey(),
		access: text('access', { enum: ['public', 'private'] }).notNull(),
		revision: integer('revision').$type<ReuseViewRevision>().notNull(),
		priority: integer('priority').$type<ReuseViewPriority>().notNull(),
		createdAt: text('created_at').$type<IsoTimestamp>().notNull(),
		updatedAt: text('updated_at').$type<IsoTimestamp>().notNull()
	},
	(table) => [
		index('reuse_view_incomplete_access_idx')
			.on(table.access)
			.where(sql`${table.access} IS NULL`)
	]
);

export const nativeReuseViewSelectors = sqliteTable(
	'reuse_view_selector_native',
	{
		id: integer('id').primaryKey({ autoIncrement: true }),
		view: text('view').$type<ReuseViewName>().notNull(),
		kind: text('kind', {
			enum: ['default', 'named', 'prefix', 'all-named', 'all']
		}).notNull(),
		cacheName: text('cache_name'),
		prefix: text('prefix')
	},
	(table) => [
		check(
			'reuse_view_selector_native_shape_check',
			sql`(${table.kind} IN ('default', 'all-named', 'all') AND ${table.cacheName} IS NULL AND ${table.prefix} IS NULL) OR (${table.kind} = 'named' AND ${table.cacheName} IS NOT NULL AND ${table.prefix} IS NULL) OR (${table.kind} = 'prefix' AND ${table.cacheName} IS NULL AND ${table.prefix} IS NOT NULL AND length(${table.prefix}) > 0)`
		)
	]
);

// Removing a view does not delete its counter. A view recreated under the same
// name therefore receives a new revision, which lets the read path distinguish
// that replacement from an unchanged view.
export const reuseViewRevisionSeq = sqliteTable('reuse_view_revision_seq', {
	name: text('name').$type<ReuseViewName>().primaryKey(),
	nextRevision: integer('next_revision').$type<ReuseViewRevision>().notNull()
});

export const grantContraction = sqliteTable(
	'grant_contraction',
	{
		id: integer('id').primaryKey(),
		complete: integer('complete', { mode: 'boolean' }).notNull().default(false)
	},
	(table) => [check('grant_contraction_singleton_check', sql`${table.id} = 1`)]
);
