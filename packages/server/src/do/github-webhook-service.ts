import { type Logger } from '@cupboard/logger';
import { type CacheName } from '@cupboard/nix-store/scalars';
import { tenantContract } from '@cupboard/protocol/contract';
import {
	type GithubWebhookConfiguration,
	type GithubWebhookConfigureInput,
	githubWebhookCorrelationSchema,
	type GithubWebhookDelivery,
	type GithubWebhookDeliveryListInput,
	type GithubWebhookDeliveryListResponse,
	type GithubWebhookDeliveryOutcome,
	githubWebhookDeliveryOutcomeSchema,
	githubWebhookDeliveryPageSize
} from '@cupboard/protocol/github-webhooks';
import { isGrantPermittedByRule } from '@cupboard/protocol/grant-match';
import { type AuthorizationDetail } from '@cupboard/protocol/grants';
import { type IsoTimestamp, isoTimestamp } from '@cupboard/protocol/scalars';
import {
	and,
	asc,
	desc,
	eq,
	inArray,
	lt,
	max,
	min,
	notInArray,
	sql
} from 'drizzle-orm';

import { type AuthenticatedPrincipal } from '../auth/principal.ts';
import { type CacheId } from '../db/cache.ts';
import * as schema from '../db/schema.ts';
import {
	GithubWebhookKeyNotFoundError,
	GithubWebhookSecretUnavailableError,
	InsufficientScopeError,
	knownServerError
} from '../errors.ts';
import { finalGithubWebhookDeliveryAttempt } from '../github/webhook-delivery-attempts.ts';
import { currentGithubWebhookKey } from '../github/webhook-keys.ts';
import { type GithubWebhookMessage } from '../github/webhook-messages.ts';
import { deriveGithubWebhookSecret } from '../github/webhook-secret.ts';
import { authoriseRequest } from '../orpc/authorise.ts';

import {
	deleteAccessKeysBelow,
	type StoredWebhookKey
} from './access-key-store.ts';
import { type CacheAdminService } from './cache-admin-service.ts';
import { type SchemaWriter, type ServerContext } from './context.ts';
import { jsonValueList } from './json-list.ts';
import { type OidcTrustService } from './oidc-trust-service.ts';
import {
	pullRequestCacheName,
	pullRequestCloseGrant,
	WebhookKeyStates
} from './webhook-key-state.ts';

/**
How long the delivery log keeps an entry. It covers a 14-day idle lifetime
and a typical grace period, so an administrator can still see why a cache
closed.
*/
export const githubWebhookDeliveryRetentionMs = 30 * 24 * 60 * 60 * 1000;

/**
The most entries that one run of the retention pass deletes.
*/
export const githubWebhookDeliveriesDeletedPerRun = 256;

const maxDetailLength = 4096;

// The outcomes that changed the tenant: the delivery closed a cache or
// deleted its key.
const changingOutcomes: readonly GithubWebhookDeliveryOutcome[] = [
	'closed',
	'key-deleted'
];

/**
The outcome of a delivery, and the cache that the delivery refers to, if
any.
*/
export interface GithubWebhookDeliveryResult {
	readonly outcome: GithubWebhookDeliveryOutcome;
	readonly cacheName?: CacheName;
}

/**
Processes verified GitHub webhook deliveries in the tenant object, serves
the delivery log, and gives setup the URL and secret of a webhook key's hook.
*/
export class GithubWebhookService {
	// The receipt time of the oldest log entry, once a read has found it, or
	// `{ at: undefined }` when a read found the log empty. Every maintenance
	// alarm asks when the retention pass is due, so the object reads the log
	// only when a write or a deletion may have changed the answer.
	private oldestEntry: { readonly at: IsoTimestamp | undefined } | undefined;
	readonly #context: ServerContext;
	readonly #cacheAdmin: Pick<CacheAdminService, 'closeInSection'>;
	readonly #oidcTrust: OidcTrustService;

	constructor(
		context: ServerContext,
		cacheAdmin: Pick<CacheAdminService, 'closeInSection'>,
		oidcTrust: OidcTrustService
	) {
		this.#context = context;
		this.#cacheAdmin = cacheAdmin;
		this.#oidcTrust = oidcTrust;
	}

	private async processInSection(
		logger: Logger,
		message: GithubWebhookMessage,
		attempts: number
	): Promise<GithubWebhookDeliveryResult> {
		const key = this.#context.accessKeys.webhookKey(message.accessKeyId);
		const refusal = keyRefusal(key, message);

		if (refusal !== undefined || key === undefined) {
			return this.recordOnly(message, attempts, {
				outcome: refusal ?? 'key-absent'
			});
		}

		switch (message.kind) {
			case 'github-hook-deleted': {
				return this.deleteKey(logger, key, message, attempts);
			}
			case 'github-pull-request-closed': {
				return this.close(logger, key, message, attempts);
			}
			default: {
				const unknown: never = message;

				throw new Error(
					`unknown webhook message kind: ${JSON.stringify(unknown)}`
				);
			}
		}
	}

	// A hook that GitHub reports as deleted revokes its own key. The access-key
	// delete procedure lets a request authenticated with a key delete that key
	// (`self: true` in its contract), and this deletion relies on the same rule,
	// so it needs no grant. The key is the actor, and both the delivery log
	// entry and the log record contain its ID.
	private deleteKey(
		logger: Logger,
		key: StoredWebhookKey,
		message: GithubWebhookMessage,
		attempts: number
	): GithubWebhookDeliveryResult {
		if (key.actor.hookId !== undefined && message.hookId !== key.actor.hookId) {
			return this.recordOnly(message, attempts, { outcome: 'hook-mismatch' });
		}

		const result: GithubWebhookDeliveryResult = { outcome: 'key-deleted' };

		this.#context.db.transaction((tx) => {
			deleteAccessKeysBelow(tx, { kind: 'access-key', id: key.id });
			this.record(tx, message, attempts, result);
		});
		logger.info('webhook key deleted by its own hook', {
			actor: { kind: 'access-key', id: key.id },
			hookId: message.hookId
		});

		return result;
	}

	private principalOf(
		key: StoredWebhookKey,
		grants: AuthorizationDetail[]
	): AuthenticatedPrincipal {
		return {
			kind: 'access-key',
			key: {
				id: key.id,
				grants,
				creatorSubject: key.creatorSubject,
				rootIdentity: key.rootIdentity,
				...(key.rootRule !== undefined && { rootRule: key.rootRule })
			}
		};
	}

	private async close(
		logger: Logger,
		key: StoredWebhookKey,
		message: Extract<
			GithubWebhookMessage,
			{ kind: 'github-pull-request-closed' }
		>,
		attempts: number
	): Promise<GithubWebhookDeliveryResult> {
		const cacheName = pullRequestCacheName(
			message.repositoryId,
			message.pullRequest
		);
		const grant = pullRequestCloseGrant(
			message.repositoryId,
			message.pullRequest
		);
		const claims = { pull_request_number: String(message.pullRequest) };

		if (!isGrantPermittedByRule(key.grantTemplates, grant, claims)) {
			return this.recordOnly(message, attempts, {
				outcome: 'grant-refused',
				cacheName
			});
		}

		const status = new WebhookKeyStates(
			this.#context,
			this.#oidcTrust,
			logger
		).chainStatus(key, grant);

		if (status !== 'valid') {
			return this.recordOnly(message, attempts, {
				outcome: 'rule-refused',
				cacheName
			});
		}

		const principal = this.principalOf(key, [grant]);

		try {
			await authoriseRequest(
				principal,
				tenantContract.caches.close['~orpc'].meta,
				{ cacheName }
			);
		} catch (error) {
			if (error instanceof InsufficientScopeError) {
				return this.recordOnly(message, attempts, {
					outcome: 'grant-refused',
					cacheName
				});
			}

			throw error;
		}

		const cache = this.#context.cacheRepository.resolve({
			kind: 'named',
			name: cacheName
		});

		if (cache === undefined) {
			return this.recordOnly(message, attempts, {
				outcome: 'cache-absent',
				cacheName
			});
		}

		if (this.isSuperseded(cache.id, message.closedAt)) {
			return this.recordOnly(message, attempts, {
				outcome: 'superseded',
				cacheName
			});
		}

		return this.#context.db.transaction((tx) => {
			const closed = this.#cacheAdmin.closeInSection(cache, new Date(), tx);
			const result: GithubWebhookDeliveryResult = {
				outcome: closed.outcome,
				cacheName
			};

			this.record(tx, message, attempts, result);

			return result;
		});
	}

	// The cache was used after the pull request closed: it was created after
	// that time, reopened at or after it, or one of its roots was written after
	// it. The preset reopens a closed cache at the start of each publishing run
	// and writes its roots at the end, so either time means that the pull
	// request is active again. A replayed closure therefore cannot close a
	// reopened cache.
	private isSuperseded(cacheId: CacheId, closedAt: IsoTimestamp): boolean {
		const identity = this.#context.db
			.select({
				createdAt: schema.cacheIdentities.createdAt,
				reopenedAt: schema.cacheIdentities.reopenedAt
			})
			.from(schema.cacheIdentities)
			.where(eq(schema.cacheIdentities.id, cacheId))
			.get();
		const created = identity?.createdAt;
		const reopened = identity?.reopenedAt ?? undefined;
		const written = this.#context.db
			.select({ updatedAt: max(schema.retentionRoots.updatedAt) })
			.from(schema.retentionRoots)
			.where(eq(schema.retentionRoots.cacheId, cacheId))
			.get()?.updatedAt;

		return (
			(created !== undefined && created > closedAt) ||
			(reopened !== undefined && reopened >= closedAt) ||
			(written !== undefined && written !== null && written > closedAt)
		);
	}

	private recordOnly(
		message: GithubWebhookMessage,
		attempts: number,
		result: GithubWebhookDeliveryResult
	): GithubWebhookDeliveryResult {
		this.#context.db.transaction((tx) => {
			this.record(tx, message, attempts, result);
		});

		return result;
	}

	private record(
		database: SchemaWriter,
		message: GithubWebhookMessage,
		attempts: number,
		result: GithubWebhookDeliveryResult,
		error?: unknown
	): void {
		const empty = sql`NULL`;
		const closure =
			message.kind === 'github-pull-request-closed' ? message : undefined;
		const event: 'pull_request' | 'meta' =
			closure === undefined ? 'meta' : 'pull_request';
		const row = {
			deliveryId: message.deliveryId,
			hookId: message.hookId ?? empty,
			accessKeyId: message.accessKeyId,
			event,
			repositoryId: message.repositoryId,
			repositoryName: closure?.repositoryFullName ?? empty,
			pullRequest: closure?.pullRequest ?? empty,
			merged: closure?.merged ?? empty,
			closedAt: closure?.closedAt ?? empty,
			receivedAt: message.receivedAt,
			processedAt: isoTimestamp(new Date()),
			attempts,
			keySlot: message.keySlot,
			outcome: result.outcome,
			cacheName: result.cacheName ?? empty,
			detail: error === undefined ? empty : failureCode(error),
			correlationJson: JSON.stringify(message.correlation)
		};

		this.oldestEntry = undefined;
		database
			.insert(schema.githubWebhookDeliveries)
			.values({ payloadSha256: message.payloadSha256, ...row })
			// A replay or a redelivery of the same body to the same key keeps an
			// entry that closed a cache or deleted the key, so the log keeps the
			// record of the change. Any other entry changed nothing, and a later
			// outcome replaces it.
			.onConflictDoUpdate({
				target: [
					schema.githubWebhookDeliveries.payloadSha256,
					schema.githubWebhookDeliveries.accessKeyId
				],
				set: row,
				setWhere: notInArray(
					schema.githubWebhookDeliveries.outcome,
					jsonValueList(changingOutcomes)
				)
			})
			.run();
	}

	/**
	Processes one delivery in a critical section, and records its outcome in
	the delivery log in the same transaction as any change that it makes.

	The webhook key in the URL must still exist, with the URL's secret version
	and the signed repository as its actor. A closure derives the cache name
	`gh-<repository id>-pr-<number>` from the signed repository and pull
	request number only. The key's templates must permit closing that cache,
	an enabled trust rule must still allow the key's creator to close it, and
	the authoriser then decides with the access-key principal, as for any
	request. A closure is stale and changes nothing when the cache was created
	or one of its roots was written after the pull request closed, or when the
	cache was reopened at or after that time.
	*/
	async process(
		logger: Logger,
		message: GithubWebhookMessage,
		attempts: number
	): Promise<GithubWebhookDeliveryResult> {
		try {
			return await this.#context.criticalSection(() =>
				this.processInSection(logger, message, attempts)
			);
		} catch (error) {
			if (attempts >= finalGithubWebhookDeliveryAttempt) {
				this.#context.db.transaction((tx) => {
					this.record(tx, message, attempts, { outcome: 'failed' }, error);
				});
			}

			throw error;
		}
	}

	/**
	Lists one page of the delivery log, newest first, optionally for one
	repository. The cursor is the last entry's receipt time, body digest and
	key ID.
	*/
	listDeliveries(
		input: GithubWebhookDeliveryListInput
	): GithubWebhookDeliveryListResponse {
		const limit = input.limit ?? githubWebhookDeliveryPageSize;
		const table = schema.githubWebhookDeliveries;
		const after = parseCursor(input.cursor);
		const beforeCursor =
			after === undefined
				? undefined
				: sql`(${table.receivedAt}, ${table.payloadSha256}, ${table.accessKeyId}) < (${after.receivedAt}, ${after.payloadSha256}, ${after.accessKeyId})`;
		const repository =
			input.repositoryId === undefined
				? undefined
				: eq(table.repositoryId, input.repositoryId);
		const rows = this.#context.db
			.select()
			.from(table)
			.where(and(repository, beforeCursor))
			.orderBy(
				desc(table.receivedAt),
				desc(table.payloadSha256),
				desc(table.accessKeyId)
			)
			.limit(limit + 1)
			.all();
		const page = rows.slice(0, limit);
		const last = page.at(-1);

		return {
			deliveries: page.map((row) => deliveryFromRow(row)),
			...(rows.length > limit &&
				last !== undefined && {
					cursor: `${last.receivedAt}|${last.payloadSha256}|${last.accessKeyId}`
				})
		};
	}

	/**
	Returns a webhook key's hook URL and secret from the current deployment
	key slot, after moving the key to its next secret version when `rotate`
	is set, and recording GitHub's hook id when the input contains one.
	*/
	async configure(
		input: GithubWebhookConfigureInput
	): Promise<GithubWebhookConfiguration> {
		const deploymentKey = currentGithubWebhookKey(this.#context.env);

		if (deploymentKey === undefined) {
			throw new GithubWebhookSecretUnavailableError();
		}

		const key = await this.#context.criticalSection(() => {
			const store = this.#context.accessKeys;

			if (store.webhookKey(input.id) === undefined) {
				throw new GithubWebhookKeyNotFoundError();
			}

			if (input.rotate === true) {
				store.rotateWebhookSecret(input.id);
			}

			if (input.hookId !== undefined) {
				store.recordWebhookHook(input.id, input.hookId);
			}

			return Promise.resolve(store.webhookKey(input.id));
		});

		if (key === undefined) {
			throw new GithubWebhookKeyNotFoundError();
		}

		const tenant = this.#context.requireTenant();
		const identity = this.#context.db
			.select({ audience: schema.tenantIdentity.audience })
			.from(schema.tenantIdentity)
			.get();
		const origin = new URL(identity?.audience ?? '').origin;
		const secret = await deriveGithubWebhookSecret(deploymentKey, {
			tenant,
			accessKeyId: key.id,
			secretVersion: key.secretVersion
		});

		return {
			url: `${origin}/github/webhooks/${tenant}/${key.id}/${String(key.secretVersion)}`,
			secret,
			keySlot: deploymentKey.slot,
			secretVersion: key.secretVersion
		};
	}

	/**
	When the oldest log entry expires, read through the receipt index.
	*/
	retentionDueAt(): number | undefined {
		this.oldestEntry ??= {
			at:
				this.#context.db
					.select({
						receivedAt: min(schema.githubWebhookDeliveries.receivedAt)
					})
					.from(schema.githubWebhookDeliveries)
					.get()?.receivedAt ?? undefined
		};

		return this.oldestEntry.at === undefined
			? undefined
			: Date.parse(this.oldestEntry.at) + githubWebhookDeliveryRetentionMs;
	}

	/**
	Deletes up to {@link githubWebhookDeliveriesDeletedPerRun} entries that
	are older than the retention period. Returns how many it deleted.
	*/
	deleteExpiredDeliveries(now: Date): number {
		const table = schema.githubWebhookDeliveries;
		const cutoff = isoTimestamp(
			new Date(now.getTime() - githubWebhookDeliveryRetentionMs)
		);
		const expired = this.#context.db
			.select({ rowid: sql<number>`rowid` })
			.from(table)
			.where(lt(table.receivedAt, cutoff))
			.orderBy(asc(table.receivedAt))
			.limit(githubWebhookDeliveriesDeletedPerRun);

		this.oldestEntry = undefined;

		return this.#context.db
			.delete(table)
			.where(inArray(sql`rowid`, expired))
			.returning({ payloadSha256: table.payloadSha256 })
			.all().length;
	}
}

// Why a delivery cannot use the webhook key in its URL, or undefined when it
// can. A deleted key, and a key below a revoked session, no longer exist.
function keyRefusal(
	key: StoredWebhookKey | undefined,
	message: GithubWebhookMessage
): GithubWebhookDeliveryOutcome | undefined {
	if (key === undefined) {
		return 'key-absent';
	}

	if (message.secretVersion !== key.secretVersion) {
		return 'version-stale';
	}

	return message.repositoryId === key.actor.repositoryId
		? undefined
		: 'repository-mismatch';
}

// A failure's class, which the log records in place of its message, because
// a message can contain internal details such as SQL.
function failureCode(error: unknown): string {
	return (
		knownServerError(error)?.name.slice(0, maxDetailLength) ??
		'unexpected-error'
	);
}

interface DeliveryCursor {
	readonly receivedAt: string;
	readonly payloadSha256: string;
	readonly accessKeyId: string;
}

// The input schema has already checked the cursor's format.
function parseCursor(cursor: string | undefined): DeliveryCursor | undefined {
	const [receivedAt, payloadSha256, accessKeyId] = cursor?.split('|') ?? [];

	return receivedAt === undefined ||
		payloadSha256 === undefined ||
		accessKeyId === undefined
		? undefined
		: { receivedAt, payloadSha256, accessKeyId };
}

function deliveryFromRow(
	row: typeof schema.githubWebhookDeliveries.$inferSelect
): GithubWebhookDelivery {
	return {
		payloadSha256: row.payloadSha256,
		deliveryId: row.deliveryId,
		...(row.hookId !== null && { hookId: row.hookId }),
		accessKeyId: row.accessKeyId,
		event: row.event,
		repositoryId: row.repositoryId,
		...(row.repositoryName !== null && {
			repositoryFullName: row.repositoryName
		}),
		...(row.pullRequest !== null && { pullRequest: row.pullRequest }),
		...(row.merged !== null && { merged: row.merged }),
		...(row.closedAt !== null && { closedAt: row.closedAt }),
		receivedAt: row.receivedAt,
		processedAt: row.processedAt,
		attempts: row.attempts,
		keySlot: row.keySlot,
		outcome: githubWebhookDeliveryOutcomeSchema.parse(row.outcome),
		...(row.cacheName !== null && { cacheName: row.cacheName }),
		...(row.detail !== null && { detail: row.detail }),
		correlation: githubWebhookCorrelationSchema.parse(
			JSON.parse(row.correlationJson)
		)
	};
}
