import { rootLogger } from '@cupboard/logger';
import { tenantIdSchema } from '@cupboard/nix-store/scalars';
import {
	type AccessKeyId,
	webhookAccessKeyCreateRequestSchema
} from '@cupboard/protocol/access-keys';
import { cacheSummarySchema } from '@cupboard/protocol/caches';
import {
	githubWebhookConfigurationSchema,
	githubWebhookDeliveryListResponseSchema
} from '@cupboard/protocol/github-webhooks';
import {
	authorizationDetailsSchema,
	domainOperations
} from '@cupboard/protocol/grants';
import { oidcSubjectSchema } from '@cupboard/protocol/oidc';
import { isoTimestamp } from '@cupboard/protocol/scalars';
import { runInDurableObject } from 'cloudflare:test';
import { StatusCodes } from 'http-status-codes';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { githubWebhookVerificationKeys } from '../github/webhook-keys.ts';
import { type GithubWebhookMessage } from '../github/webhook-messages.ts';
import { deriveGithubWebhookSecret } from '../github/webhook-secret.ts';
import {
	authorisedFetch,
	bootstrap,
	createTestAccessKey,
	currentServer,
	installTestAccessKeyRule,
	migrateThroughConvertedCatalogue,
	resetTestServer,
	testAccessKeyRule,
	testBase,
	testTokenIdentity,
	testWebhookKeyState
} from '../test-support.ts';

import { GithubWebhookService } from './github-webhook-service.ts';
import { OidcTrustService } from './oidc-trust-service.ts';
import { rowsReadBy, rowsWrittenBy } from './operation-cost.test-support.ts';
import { TenantIdentityService } from './tenant-identity-service.ts';

const closedAt = isoTimestamp(new Date(testBase.getTime() + 60_000));
const errorBodySchema = z.looseObject({ code: z.string() });
const later = isoTimestamp(new Date(testBase.getTime() + 120_000));
const payloadSha256 = 'a'.repeat(64);

function webhookRequest(templateRepository = '1234') {
	return webhookAccessKeyCreateRequestSchema.parse({
		kind: 'webhook',
		actor: { kind: 'github-repository-webhook', repositoryId: '1234' },
		grantTemplates: [
			{
				type: 'cupboard_cache',
				actions: ['cache:close'],
				resources: {
					cache: {
						kind: 'named',
						equalsTemplate: ['gh', templateRepository, 'pr', '{pr}'].join('-'),
						substitutions: {
							pr: {
								claim: 'pull_request_number',
								capture: { pattern: '^(?<pr>[1-9][0-9]*)$', group: 'pr' }
							}
						},
						validate: 'cacheName'
					}
				}
			}
		]
	});
}

// Creates a webhook key whose root is the test rule for `alice`, so a test
// can remove that rule.
function createKey(templateRepository = '1234'): Promise<AccessKeyId> {
	return runInDurableObject(currentServer(), (instance) => {
		installTestAccessKeyRule(instance.context);

		return instance.context.accessKeys.createWebhook(
			{
				subject: oidcSubjectSchema.parse('alice'),
				identity: testTokenIdentity('alice'),
				ruleId: testAccessKeyRule
			},
			[{ type: 'cupboard_wildcard' }],
			webhookRequest(templateRepository),
			testWebhookKeyState
		).id;
	});
}

async function setUp(options: { readonly withCache?: boolean } = {}) {
	const { token } = await bootstrap();
	await runInDurableObject(currentServer(), async (_instance, state) => {
		await migrateThroughConvertedCatalogue(state);
	});

	if (options.withCache !== false) {
		const response = await authorisedFetch('/caches/gh-1234-pr-7', token, {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ access: 'public', priority: 30 })
		});
		expect(response.status).toBe(StatusCodes.OK);
	}

	// The cache must exist before the pull request closed for a closure to
	// apply, so the test moves its creation time back.
	await runInDurableObject(currentServer(), (_instance, state) => {
		state.storage.sql.exec(
			'UPDATE cache_identity SET created_at = ?1',
			testBase.toISOString()
		);
	});

	return token;
}

type ClosureMessage = Extract<
	GithubWebhookMessage,
	{ kind: 'github-pull-request-closed' }
>;

function closure(
	accessKeyId: AccessKeyId,
	overrides: Partial<ClosureMessage> = {}
): ClosureMessage {
	return {
		kind: 'github-pull-request-closed',
		tenant: tenantIdSchema.parse('acme'),
		accessKeyId,
		secretVersion: 1,
		repositoryId: '1234',
		repositoryOwnerId: '5678',
		repositoryFullName: 'acme/app',
		pullRequest: 7,
		merged: true,
		closedAt,
		deliveryId: '72d3162e-cc78-11e3-81ab-4c9367dc0958',
		hookId: '42',
		payloadSha256,
		keySlot: 'A',
		receivedAt: closedAt,
		correlation: { requestId: 'request-1', cfRay: 'ray-1' },
		...overrides
	};
}

function deliver(message: GithubWebhookMessage, attempts = 1) {
	return currentServer().processGithubWebhookDelivery(message, attempts);
}

async function cacheSummary(token: string) {
	const response = await authorisedFetch('/caches/gh-1234-pr-7', token);

	return cacheSummarySchema.parse(await response.json());
}

// Reads one page of the delivery log. The processing time comes from the
// clock, so each entry keeps only its type.
async function deliveryLog(token: string, query: Record<string, string> = {}) {
	const search = new URLSearchParams(query).toString();
	const response = await authorisedFetch(
		`/github/webhook-deliveries${search === '' ? '' : `?${search}`}`,
		token
	);
	expect(response.status).toBe(StatusCodes.OK);
	const log = githubWebhookDeliveryListResponseSchema.parse(
		await response.json()
	);

	return {
		...log,
		deliveries: log.deliveries.map(({ processedAt, ...entry }) => ({
			...entry,
			processedAt: typeof processedAt
		}))
	};
}

// An override of `undefined` removes the field from the entry.
function logEntry(
	accessKeyId: AccessKeyId,
	outcome: string,
	overrides: Partial<Record<string, unknown>> = {}
) {
	const entry: Record<string, unknown> = {
		payloadSha256,
		deliveryId: '72d3162e-cc78-11e3-81ab-4c9367dc0958',
		hookId: '42',
		accessKeyId,
		event: 'pull_request',
		repositoryId: '1234',
		repositoryFullName: 'acme/app',
		pullRequest: 7,
		merged: true,
		closedAt,
		receivedAt: closedAt,
		processedAt: 'string',
		attempts: 1,
		keySlot: 'A',
		outcome,
		cacheName: 'gh-1234-pr-7',
		correlation: { requestId: 'request-1', cfRay: 'ray-1' },
		...overrides
	};

	return Object.fromEntries(
		Object.entries(entry).filter(([, value]) => value !== undefined)
	);
}

function hookDeleted(
	accessKeyId: AccessKeyId,
	hookId = '42'
): GithubWebhookMessage {
	return {
		kind: 'github-hook-deleted',
		tenant: tenantIdSchema.parse('acme'),
		accessKeyId,
		secretVersion: 1,
		repositoryId: '1234',
		deliveryId: '72d3162e-cc78-11e3-81ab-4c9367dc0958',
		hookId,
		payloadSha256,
		keySlot: 'A',
		receivedAt: closedAt,
		correlation: {}
	};
}

function webhookKey(key: AccessKeyId) {
	return runInDurableObject(currentServer(), (instance) =>
		instance.context.accessKeys.webhookKey(key)
	);
}

describe('GitHub webhook deliveries', () => {
	beforeEach(resetTestServer);

	it('closes the pull request cache and records the delivery', async () => {
		const token = await setUp();
		const key = await createKey();

		const result = await deliver(closure(key));
		const cache = await cacheSummary(token);

		expect({
			result,
			log: await deliveryLog(token),
			closed: typeof cache.retirementStartedAt
		}).toStrictEqual({
			result: { outcome: 'closed', cacheName: 'gh-1234-pr-7' },
			log: { deliveries: [logEntry(key, 'closed')] },
			closed: 'string'
		});
	});

	it('keeps the first outcome when the same body arrives again', async () => {
		const token = await setUp();
		const key = await createKey();

		await deliver(closure(key));
		const repeated = await deliver(
			closure(key, { deliveryId: '72d3162e-cc78-11e3-81ab-4c9367dc0959' }),
			2
		);

		expect({ repeated, log: await deliveryLog(token) }).toStrictEqual({
			repeated: { outcome: 'already-closed', cacheName: 'gh-1234-pr-7' },
			log: { deliveries: [logEntry(key, 'closed')] }
		});
	});

	it('replaces a refusal when a redelivery of the same body closes the cache', async () => {
		const token = await setUp();
		const key = await createKey();
		await runInDurableObject(currentServer(), (_instance, state) => {
			state.storage.sql.exec(
				'DELETE FROM oidc_trust WHERE id = ?1',
				testAccessKeyRule
			);
		});
		const refused = await deliver(closure(key));
		await runInDurableObject(currentServer(), (instance) => {
			installTestAccessKeyRule(instance.context);
		});

		const redelivered = await deliver(
			closure(key, { deliveryId: '72d3162e-cc78-11e3-81ab-4c9367dc0959' })
		);

		expect({
			refused,
			redelivered,
			log: await deliveryLog(token)
		}).toStrictEqual({
			refused: { outcome: 'rule-refused', cacheName: 'gh-1234-pr-7' },
			redelivered: { outcome: 'closed', cacheName: 'gh-1234-pr-7' },
			log: {
				deliveries: [
					logEntry(key, 'closed', {
						deliveryId: '72d3162e-cc78-11e3-81ab-4c9367dc0959'
					})
				]
			}
		});
	});

	it('keeps an entry for each key that receives the same body', async () => {
		const token = await setUp();
		const first = await createKey();
		const second = await createKey();

		await deliver(closure(first));
		await deliver(closure(second));
		const log = await deliveryLog(token);

		expect(
			log.deliveries.toSorted((left, right) =>
				left.outcome.localeCompare(right.outcome)
			)
		).toStrictEqual([
			logEntry(second, 'already-closed'),
			logEntry(first, 'closed')
		]);
	});

	// The test clock reads `testBase`, so the pull request closes before it
	// and the cache was created before that.
	it('leaves a cache open that was reopened after the close', async () => {
		const token = await setUp();
		const key = await createKey();
		const closedEarlier = new Date(testBase.getTime() - 60_000);
		const earlier = closure(key, { closedAt: isoTimestamp(closedEarlier) });
		await runInDurableObject(currentServer(), (_instance, state) => {
			state.storage.sql.exec(
				'UPDATE cache_identity SET created_at = ?1',
				new Date(testBase.getTime() - 3_600_000).toISOString()
			);
		});
		await deliver(earlier);
		const reopened = await authorisedFetch(
			'/caches/gh-1234-pr-7/reopen',
			token,
			{ method: 'POST' }
		);
		expect(reopened.status).toBe(StatusCodes.OK);

		const replayed = await deliver(earlier);
		const cache = await cacheSummary(token);

		expect({
			replayed,
			open: cache.retirementStartedAt === undefined,
			log: await deliveryLog(token)
		}).toStrictEqual({
			replayed: { outcome: 'superseded', cacheName: 'gh-1234-pr-7' },
			open: true,
			log: {
				deliveries: [
					logEntry(key, 'closed', { closedAt: isoTimestamp(closedEarlier) })
				]
			}
		});
	});

	it.each([
		{
			name: 'a cache that does not exist',
			withCache: false,
			outcome: 'cache-absent'
		},
		{
			name: 'a cache whose root was written after the close',
			rootWrittenAt: later,
			outcome: 'superseded'
		},
		{
			name: 'a cache created after the close',
			createdAt: later,
			outcome: 'superseded'
		}
	])(
		'leaves $name open',
		async ({ withCache, rootWrittenAt, createdAt, outcome }) => {
			const token = await setUp({ withCache: withCache !== false });
			const key = await createKey();
			await runInDurableObject(currentServer(), (_instance, state) => {
				if (createdAt !== undefined) {
					state.storage.sql.exec(
						'UPDATE cache_identity SET created_at = ?1',
						createdAt
					);
				}

				if (rootWrittenAt !== undefined) {
					state.storage.sql.exec(
						"INSERT INTO retention_root (cache_id, name, created_at, updated_at) SELECT id, 'run', ?1, ?1 FROM cache_identity WHERE name = 'gh-1234-pr-7'",
						rootWrittenAt
					);
				}
			});

			const result = await deliver(closure(key));

			expect({ result, log: await deliveryLog(token) }).toStrictEqual({
				result: { outcome, cacheName: 'gh-1234-pr-7' },
				log: { deliveries: [logEntry(key, outcome)] }
			});
		}
	);

	it.each([
		{
			name: 'a deleted key',
			prepare: (key: AccessKeyId) =>
				runInDurableObject(currentServer(), (instance) => {
					instance.context.accessKeys.delete(key);
				}),
			message: (key: AccessKeyId) => closure(key),
			outcome: 'key-absent',
			entry: { cacheName: undefined }
		},
		{
			name: 'a stale secret version',
			prepare: (key: AccessKeyId) =>
				runInDurableObject(currentServer(), (instance) => {
					instance.context.accessKeys.rotateWebhookSecret(key);
				}),
			message: (key: AccessKeyId) => closure(key),
			outcome: 'version-stale',
			entry: { cacheName: undefined }
		},
		{
			name: 'another repository in the signed body',
			prepare: () => Promise.resolve(),
			message: (key: AccessKeyId) => closure(key, { repositoryId: '9999' }),
			outcome: 'repository-mismatch',
			entry: { cacheName: undefined, repositoryId: '9999' }
		},
		{
			name: 'a trust rule that no longer allows the key',
			prepare: () =>
				runInDurableObject(currentServer(), (_instance, state) => {
					state.storage.sql.exec(
						'DELETE FROM oidc_trust WHERE id = ?1',
						testAccessKeyRule
					);
				}),
			message: (key: AccessKeyId) => closure(key),
			outcome: 'rule-refused',
			entry: {}
		}
	])(
		'refuses $name and leaves the cache open',
		async ({ prepare, message, outcome, entry }) => {
			const token = await setUp();
			const key = await createKey();
			await prepare(key);

			const result = await deliver(message(key));
			const cache = await cacheSummary(token);

			expect({
				outcome: result.outcome,
				log: await deliveryLog(token),
				open: cache.retirementStartedAt === undefined
			}).toStrictEqual({
				outcome,
				log: { deliveries: [logEntry(key, outcome, entry)] },
				open: true
			});
		}
	);

	it('refuses a closure that the key templates do not permit', async () => {
		const token = await setUp();
		const key = await createKey('9999');

		const result = await deliver(closure(key));

		expect({ result, log: await deliveryLog(token) }).toStrictEqual({
			result: { outcome: 'grant-refused', cacheName: 'gh-1234-pr-7' },
			log: { deliveries: [logEntry(key, 'grant-refused')] }
		});
	});

	// The close fails through the service's close dependency, so nothing else
	// in the object sees a broken table.
	it('records a failure on the last attempt and rethrows it', async () => {
		const token = await setUp();
		const key = await createKey();

		const isFailure = await runInDurableObject(
			currentServer(),
			async (instance) => {
				const service = new GithubWebhookService(
					instance.context,
					{
						closeInSection: () => {
							throw new Error('the close failed');
						}
					},
					new OidcTrustService(
						instance.context,
						new TenantIdentityService(instance.context)
					)
				);

				try {
					await service.process(rootLogger(), closure(key), 4);

					return false;
				} catch (error) {
					return error instanceof Error;
				}
			}
		);
		const log = await deliveryLog(token);

		expect({ failure: isFailure, log }).toStrictEqual({
			failure: true,
			log: {
				deliveries: [
					logEntry(key, 'failed', {
						attempts: 4,
						cacheName: undefined,
						detail: 'unexpected-error'
					})
				]
			}
		});
	});

	// The key is the actor of its own deletion, so the log entry records the
	// deleted key's ID.
	it('deletes the key of a hook that GitHub reports as deleted', async () => {
		const token = await setUp();
		const key = await createKey();

		const result = await deliver(hookDeleted(key));
		const remaining = await webhookKey(key);

		expect({ result, remaining, log: await deliveryLog(token) }).toStrictEqual({
			result: { outcome: 'key-deleted' },
			remaining: undefined,
			log: {
				deliveries: [
					{
						payloadSha256,
						deliveryId: '72d3162e-cc78-11e3-81ab-4c9367dc0958',
						hookId: '42',
						accessKeyId: key,
						event: 'meta',
						repositoryId: '1234',
						receivedAt: closedAt,
						processedAt: 'string',
						attempts: 1,
						keySlot: 'A',
						outcome: 'key-deleted',
						correlation: {}
					}
				]
			}
		});
	});

	it('keeps the key when GitHub reports the deletion of another hook', async () => {
		const token = await setUp();
		const key = await createKey();
		await runInDurableObject(currentServer(), (instance) => {
			instance.context.accessKeys.recordWebhookHook(key, '42');
		});
		const before = await webhookKey(key);

		const result = await deliver(hookDeleted(key, '43'));

		expect({
			result,
			remaining: await webhookKey(key),
			log: await deliveryLog(token)
		}).toStrictEqual({
			result: { outcome: 'hook-mismatch' },
			remaining: before,
			log: {
				deliveries: [
					{
						payloadSha256,
						deliveryId: '72d3162e-cc78-11e3-81ab-4c9367dc0958',
						hookId: '43',
						accessKeyId: key,
						event: 'meta',
						repositoryId: '1234',
						receivedAt: closedAt,
						processedAt: 'string',
						attempts: 1,
						keySlot: 'A',
						outcome: 'hook-mismatch',
						correlation: {}
					}
				]
			}
		});
	});

	// SQLite counts every index entry as a row. A refused delivery writes its
	// log entry with its primary-key and two secondary index entries. A
	// closing delivery also updates the cache identity and inserts the close
	// event and the retirement row with their indexes.
	it('measures the rows that a delivery writes', async () => {
		await setUp();
		const key = await createKey();
		const absent = await createKey();
		await runInDurableObject(currentServer(), (instance) => {
			instance.context.accessKeys.delete(absent);
		});

		const measured = await runInDurableObject(
			currentServer(),
			async (instance) => {
				const service = instance.githubWebhooks;

				return {
					closing: await rowsWrittenBy(() =>
						service.process(rootLogger(), closure(key), 1)
					),
					refused: await rowsWrittenBy(() =>
						service.process(
							rootLogger(),
							closure(absent, { payloadSha256: 'b'.repeat(64) }),
							1
						)
					)
				};
			}
		);

		expect(measured).toStrictEqual({ closing: 12, refused: 4 });
	});
});

// The stale check reads the newest root write of the cache through the
// primary key, so a closing delivery reads one row for each root of that
// cache. The roots of a pull-request cache expire with their TTL.
describe('the rows that a closing delivery reads', () => {
	beforeEach(resetTestServer);

	it('grows with the roots of the closed cache only', async () => {
		await setUp();
		const key = await createKey();

		const measured = await runInDurableObject(
			currentServer(),
			async (instance, state) => {
				const measure = async (payload: string) => {
					state.storage.sql.exec(
						'DELETE FROM managed_cache_retirement; DELETE FROM cache_close_event'
					);

					return rowsReadBy(() =>
						instance.githubWebhooks.process(
							rootLogger(),
							closure(key, { payloadSha256: payload.repeat(64) }),
							1
						)
					);
				};
				// The first delivery also loads the trust rules into their cache.
				await measure('d');
				const withoutRoots = await measure('b');
				for (let index = 0; index < 50; index += 1) {
					state.storage.sql.exec(
						"INSERT INTO retention_root (cache_id, name, created_at, updated_at) SELECT id, ?1, ?2, ?2 FROM cache_identity WHERE name = 'gh-1234-pr-7'",
						`run-${String(index)}`,
						testBase.toISOString()
					);
				}
				const withRoots = await measure('c');

				return { withoutRoots, withRoots };
			}
		);

		expect(measured).toStrictEqual({ withoutRoots: 14, withRoots: 64 });
	});
});

describe('GitHub webhook configuration and log access', () => {
	beforeEach(resetTestServer);

	it('returns the hook URL and the secret from the current slot, and rotates it', async () => {
		const token = await setUp();
		const key = await createKey();
		const configure = async (body: unknown) => {
			const response = await authorisedFetch(
				`/github/webhook-keys/${key}/configure`,
				token,
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(body)
				}
			);
			expect(response.status, await response.clone().text()).toBe(
				StatusCodes.OK
			);

			return githubWebhookConfigurationSchema.parse(await response.json());
		};
		const [slot] = githubWebhookVerificationKeys({
			GITHUB_WEBHOOK_KEY_A: 'cupboard-test-github-webhook-key'
		});
		const { tenant, origin } = await runInDurableObject(
			currentServer(),
			(instance, state) => ({
				tenant: instance.context.requireTenant(),
				origin: new URL(
					state.storage.sql
						.exec<{ audience: string }>('SELECT audience FROM tenant_identity')
						.one().audience
				).origin
			})
		);

		const first = await configure({ hookId: '42' });
		const rotated = await configure({ rotate: true });
		const secrets = await Promise.all(
			[1, 2].map(async (secretVersion) =>
				slot === undefined
					? undefined
					: deriveGithubWebhookSecret(slot, {
							tenant,
							accessKeyId: key,
							secretVersion
						})
			)
		);

		expect({ first, rotated }).toStrictEqual({
			first: {
				url: `${origin}/github/webhooks/${tenant}/${key}/1`,
				secret: secrets[0],
				keySlot: 'A',
				secretVersion: 1
			},
			rotated: {
				url: `${origin}/github/webhooks/${tenant}/${key}/2`,
				secret: secrets[1],
				keySlot: 'A',
				secretVersion: 2
			}
		});
	});

	// Only the wildcard grant covers these procedures, so a key with every
	// domain operation is refused.
	it.each([
		{
			name: 'the delivery log',
			method: 'GET',
			path: () => '/github/webhook-deliveries'
		},
		{
			name: 'a webhook configuration',
			method: 'POST',
			path: (key: AccessKeyId) => `/github/webhook-keys/${key}/configure`
		}
	])(
		'refuses $name to a key without the wildcard grant',
		async ({ method, path }) => {
			await setUp();
			const key = await createKey();
			const holder = await createTestAccessKey(
				currentServer(),
				authorizationDetailsSchema.parse([
					{ type: 'cupboard_domain', actions: [...domainOperations] }
				])
			);

			const response = await authorisedFetch(path(key), holder.secret, {
				method,
				...(method === 'POST' && {
					headers: { 'content-type': 'application/json' },
					body: '{}'
				})
			});

			expect({
				status: response.status,
				code: errorBodySchema.parse(await response.json()).code
			}).toStrictEqual({ status: StatusCodes.FORBIDDEN, code: 'FORBIDDEN' });
		}
	);

	it('refuses a malformed cursor', async () => {
		const token = await setUp();

		const response = await authorisedFetch(
			'/github/webhook-deliveries?cursor=x%7Cy',
			token
		);

		expect({
			status: response.status,
			code: errorBodySchema.parse(await response.json()).code
		}).toStrictEqual({ status: StatusCodes.BAD_REQUEST, code: 'BAD_REQUEST' });
	});

	// Two keys receive the same body at the same time, so the two entries
	// differ only in the key ID, the last part of the cursor.
	it('pages through entries that differ only in their key', async () => {
		const token = await setUp();
		const first = await createKey();
		const second = await createKey();
		await deliver(closure(first));
		await deliver(closure(second));
		const one = await deliveryLog(token, { limit: '1' });
		const two = await deliveryLog(token, {
			limit: '1',
			...(one.cursor !== undefined && { cursor: one.cursor })
		});
		// The listing orders these entries by key ID, descending, comparing bytes.
		const [newer, older] = [first, second].toSorted(
			(left, right) => Number(left < right) - Number(left > right)
		);
		const entry = (key: AccessKeyId | undefined) =>
			key === first
				? logEntry(first, 'closed')
				: logEntry(second, 'already-closed');

		expect({
			one: one.deliveries,
			hasCursor: one.cursor !== undefined,
			two: two.deliveries,
			end: two.cursor
		}).toStrictEqual({
			one: [entry(newer)],
			hasCursor: true,
			two: [entry(older)],
			end: undefined
		});
	});

	it('deletes only entries older than 30 days, at most 256 a run', async () => {
		await setUp();
		const old = new Date(testBase.getTime() - 31 * 24 * 3_600_000);

		const result = await runInDurableObject(
			currentServer(),
			(instance, state) => {
				for (let index = 0; index < 300; index += 1) {
					state.storage.sql.exec(
						"INSERT INTO github_webhook_delivery (payload_sha256, delivery_id, access_key_id, event, repository_id, received_at, processed_at, attempts, key_slot, outcome, correlation_json) VALUES (?1, 'd', 'k', 'pull_request', '1234', ?2, ?2, 1, 'A', 'closed', '{}')",
						index.toString(16).padStart(64, '0'),
						old.toISOString()
					);
				}
				state.storage.sql.exec(
					"INSERT INTO github_webhook_delivery (payload_sha256, delivery_id, access_key_id, event, repository_id, received_at, processed_at, attempts, key_slot, outcome, correlation_json) VALUES (?1, 'd', 'k', 'pull_request', '1234', ?2, ?2, 1, 'A', 'closed', '{}')",
					'f'.repeat(64),
					testBase.toISOString()
				);
				const service = instance.githubWebhooks;
				const count = () =>
					state.storage.sql
						.exec<{ n: number }>(
							'SELECT COUNT(*) AS n FROM github_webhook_delivery'
						)
						.one().n;

				return {
					first: service.deleteExpiredDeliveries(testBase),
					afterFirst: count(),
					second: service.deleteExpiredDeliveries(testBase),
					afterSecond: count()
				};
			}
		);

		expect(result).toStrictEqual({
			first: 256,
			afterFirst: 45,
			second: 44,
			afterSecond: 1
		});
	});
});
