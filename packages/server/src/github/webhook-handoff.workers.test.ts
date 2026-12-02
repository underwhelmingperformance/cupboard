import { rootLogger } from '@cupboard/logger';
import { type TenantId, tenantIdSchema } from '@cupboard/nix-store/scalars';
import {
	type AccessKeyId,
	webhookAccessKeyCreateRequestSchema
} from '@cupboard/protocol/access-keys';
import { githubWebhookDeliveryListResponseSchema } from '@cupboard/protocol/github-webhooks';
import { oidcSubjectSchema } from '@cupboard/protocol/oidc';
import { isoTimestamp } from '@cupboard/protocol/scalars';
import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { StatusCodes } from 'http-status-codes';
import { beforeEach, describe, expect, it } from 'vitest';

import { NarReadBufferPool } from '../blob/nar-read-buffers.ts';
import * as d1Schema from '../db/d1-schema.ts';
import { tenantServer } from '../routing/durable-object.ts';
import {
	executeMaintenanceQueueMessage,
	handleMaintenanceQueue,
	maintenanceQueueMessageSchema
} from '../routing/scheduled.ts';
import {
	authorisedFetch,
	bootstrap,
	controlFetch,
	currentServer,
	installTestAccessKeyRule,
	migrateThroughConvertedCatalogue,
	provisionNamedTenant,
	resetTestServer,
	testAccessKeyRule,
	testBase,
	testTokenIdentity,
	testWebhookKeyState
} from '../test-support.ts';

import {
	githubWebhookVerificationKeys,
	hmacSha256Hex
} from './webhook-keys.ts';
import {
	githubPullRequestClosedMessageSchema,
	type GithubWebhookMessage
} from './webhook-messages.ts';
import { deriveGithubWebhookSecret } from './webhook-secret.ts';

const textEncoder = new TextEncoder();
const closedAt = new Date(testBase.getTime() + 60_000).toISOString();

interface Tenant {
	readonly token: string;
	readonly tenant: TenantId;
	readonly key: AccessKeyId;
}

// A tenant with an active D1 record, a pull-request cache created before the
// pull request closed, and a webhook key for repository 1234.
async function setUp(): Promise<Tenant> {
	const { token } = await bootstrap();
	const response = await authorisedFetch('/caches/gh-1234-pr-7', token, {
		method: 'PUT',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ access: 'public', priority: 30 })
	});
	expect(response.status).toBe(StatusCodes.OK);

	const { tenant, key } = await runInDurableObject(
		currentServer(),
		async (instance, state) => {
			await migrateThroughConvertedCatalogue(state);
			state.storage.sql.exec(
				'UPDATE cache_identity SET created_at = ?1',
				testBase.toISOString()
			);
			installTestAccessKeyRule(instance.context);

			return {
				tenant: instance.context.requireTenant(),
				key: instance.context.accessKeys.createWebhook(
					{
						subject: oidcSubjectSchema.parse('alice'),
						identity: testTokenIdentity('alice'),
						ruleId: testAccessKeyRule
					},
					[{ type: 'cupboard_wildcard' }],
					webhookAccessKeyCreateRequestSchema.parse({
						kind: 'webhook',
						actor: { kind: 'github-repository-webhook', repositoryId: '1234' },
						grantTemplates: [
							{
								type: 'cupboard_cache',
								actions: ['cache:close'],
								resources: {
									cache: {
										kind: 'named',
										equalsTemplate: 'gh-1234-pr-{pr}',
										substitutions: {
											pr: {
												claim: 'pull_request_number',
												capture: {
													pattern: '^(?<pr>[1-9][0-9]*)$',
													group: 'pr'
												}
											}
										},
										validate: 'cacheName'
									}
								}
							}
						]
					}),
					testWebhookKeyState
				).id
			};
		}
	);

	await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
		.insert(d1Schema.tenant)
		.values({
			id: tenant,
			status: 'active',
			ownerIssuer: '',
			ownerSubject: '',
			ownerAudience: '',
			configVersion: 1,
			createdAt: isoTimestamp(testBase)
		})
		.onConflictDoNothing()
		.run();

	return { token, tenant, key };
}

// Posts a signed delivery to the webhook route and returns the messages that
// the handler sent to the queue.
async function signedDelivery(
	{ tenant, key }: Tenant,
	event: string,
	payload: unknown
): Promise<{ readonly status: number; readonly sent: unknown[] }> {
	const [slot] = githubWebhookVerificationKeys({
		GITHUB_WEBHOOK_KEY_A: 'cupboard-test-github-webhook-key'
	});

	if (slot === undefined) {
		throw new Error('the test key did not parse');
	}

	const secret = await deriveGithubWebhookSecret(slot, {
		tenant,
		accessKeyId: key,
		secretVersion: 1
	});
	const body = textEncoder.encode(JSON.stringify(payload));
	const sent: unknown[] = [];
	const response = await controlFetch(`/github/webhooks/${tenant}/${key}/1`, {
		init: {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'x-github-event': event,
				'x-github-delivery': '72d3162e-cc78-11e3-81ab-4c9367dc0958',
				'x-github-hook-id': '42',
				'x-hub-signature-256': `sha256=${await hmacSha256Hex(secret, body)}`
			},
			body
		},
		envOverride: {
			MAINTENANCE_QUEUE: {
				send(message: unknown): Promise<void> {
					sent.push(message);
					return Promise.resolve();
				}
			}
		}
	});

	return { status: response.status, sent };
}

// Parses each queued body as the queue consumer does and executes it. The
// tenant object of this test is not the one that the tenant's slug selects,
// so the consumer reaches it through the injected processor.
async function consume(bodies: readonly unknown[]): Promise<string[]> {
	const decisions: string[] = [];

	for (const body of bodies) {
		const decision = await executeMaintenanceQueueMessage(
			rootLogger(),
			env,
			new NarReadBufferPool(),
			maintenanceQueueMessageSchema.parse(body),
			{
				attempts: 1,
				processGithubWebhookDelivery: (_env, message, attempts) =>
					currentServer().processGithubWebhookDelivery(message, attempts)
			}
		);
		decisions.push(decision.action);
	}

	return decisions;
}

async function outcomes(token: string): Promise<string[]> {
	const response = await authorisedFetch('/github/webhook-deliveries', token);
	const log = githubWebhookDeliveryListResponseSchema.parse(
		await response.json()
	);

	return log.deliveries.map((entry) => entry.outcome);
}

describe('the hand-off from the webhook route to the queue consumer', () => {
	beforeEach(resetTestServer);

	it('closes the cache with the message that the route enqueued', async () => {
		const tenant = await setUp();

		const delivered = await signedDelivery(tenant, 'pull_request', {
			action: 'closed',
			number: 7,
			pull_request: { number: 7, merged: false, closed_at: closedAt },
			repository: { id: 1234, full_name: 'acme/app', owner: { id: 5678 } }
		});
		const settled = await consume(delivered.sent);

		expect({
			status: delivered.status,
			queued: delivered.sent.length,
			settled,
			outcomes: await outcomes(tenant.token)
		}).toStrictEqual({
			status: StatusCodes.ACCEPTED,
			queued: 1,
			settled: ['ack'],
			outcomes: ['closed']
		});
	});

	it('deletes the key with the message that a meta deletion enqueued', async () => {
		const tenant = await setUp();

		const delivered = await signedDelivery(tenant, 'meta', {
			action: 'deleted',
			hook_id: 42,
			repository: { id: 1234 }
		});
		const settled = await consume(delivered.sent);
		const remaining = await runInDurableObject(currentServer(), (instance) =>
			instance.context.accessKeys.webhookKey(tenant.key)
		);

		expect({
			status: delivered.status,
			queued: delivered.sent.length,
			settled,
			outcomes: await outcomes(tenant.token),
			remaining
		}).toStrictEqual({
			status: StatusCodes.ACCEPTED,
			queued: 1,
			settled: ['ack'],
			outcomes: ['key-deleted'],
			remaining: undefined
		});
	});
});

// A closure for a key that the tenant does not have, so processing it only
// writes a `key-absent` log entry.
function closureFor(tenant: TenantId): GithubWebhookMessage {
	return githubPullRequestClosedMessageSchema.parse({
		kind: 'github-pull-request-closed',
		tenant,
		accessKeyId: '00000000-0000-4000-8000-000000000001',
		secretVersion: 1,
		repositoryId: '1234',
		repositoryOwnerId: '5678',
		repositoryFullName: 'acme/app',
		pullRequest: 7,
		merged: false,
		closedAt,
		deliveryId: '72d3162e-cc78-11e3-81ab-4c9367dc0958',
		hookId: '42',
		payloadSha256: 'a'.repeat(64),
		keySlot: 'A',
		receivedAt: closedAt,
		correlation: {}
	});
}

describe('the queue consumer for webhook messages', () => {
	beforeEach(resetTestServer);

	it('acknowledges a delivery for a tenant without an active record', async () => {
		const processed: GithubWebhookMessage[] = [];

		const decision = await executeMaintenanceQueueMessage(
			rootLogger(),
			env,
			new NarReadBufferPool(),
			closureFor(tenantIdSchema.parse('webhook-absent-tenant')),
			{
				processGithubWebhookDelivery: (_env, message) => {
					processed.push(message);
					return Promise.resolve({ outcome: 'closed' });
				}
			}
		);

		expect({ decision, processed }).toStrictEqual({
			decision: { action: 'ack' },
			processed: []
		});
	});

	it('records the attempt that the queue reports', async () => {
		const tenant = tenantIdSchema.parse('webhook-attempts');
		await provisionNamedTenant(tenant);
		const settled: string[] = [];
		const batch: MessageBatch = {
			queue: 'cupboard-maintenance',
			metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
			messages: [
				{
					id: 'message-1',
					timestamp: testBase,
					body: closureFor(tenant),
					attempts: 3,
					ack: () => {
						settled.push('ack');
					},
					retry: () => {
						settled.push('retry');
					}
				}
			],
			ackAll: () => {
				settled.push('ack-all');
			},
			retryAll: () => {
				settled.push('retry-all');
			}
		};

		await handleMaintenanceQueue(batch, env, new NarReadBufferPool());
		const logged = await runInDurableObject(
			tenantServer(env, tenant),
			(_instance, state) =>
				state.storage.sql
					.exec('SELECT outcome, attempts FROM github_webhook_delivery')
					.toArray()
		);

		expect({ settled, logged }).toStrictEqual({
			settled: ['ack'],
			logged: [{ outcome: 'key-absent', attempts: 3 }]
		});
	});

	it('retries a delivery whose processing throws', async () => {
		const tenant = tenantIdSchema.parse('webhook-retry');
		await provisionNamedTenant(tenant);
		const attempts: number[] = [];

		const decision = await executeMaintenanceQueueMessage(
			rootLogger(),
			env,
			new NarReadBufferPool(),
			closureFor(tenant),
			{
				attempts: 2,
				processGithubWebhookDelivery: (_env, _message, attempt) => {
					attempts.push(attempt);
					return Promise.reject(new Error('the tenant object failed'));
				}
			}
		);

		expect({
			action: decision.action,
			delaySeconds: 'delaySeconds' in decision && decision.delaySeconds,
			attempts
		}).toStrictEqual({ action: 'retry', delaySeconds: 60, attempts: [2] });
	});
});
