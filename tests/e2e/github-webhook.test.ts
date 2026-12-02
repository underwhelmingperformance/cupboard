import { createHmac } from 'node:crypto';

import { cacheNameSchema } from '@cupboard/nix-store/scalars';
import { webhookAccessKeySummarySchema } from '@cupboard/protocol/access-keys';
import { isoTimestamp } from '@cupboard/protocol/scalars';
import { StatusCodes } from 'http-status-codes';
import { describe, expect, it } from 'vitest';

import { tenantRpc } from '../../packages/cli/src/client/orpc.ts';
import { CupboardTestServer } from '../support/cupboard-server.ts';
import { withTemporaryDirectory } from '../support/filesystem.ts';

const cacheName = cacheNameSchema.parse('gh-1234-pr-7');
const deliveryId = '72d3162e-cc78-11e3-81ab-4c9367dc0958';

describe('GitHub webhook closure', () => {
	it('closes a pull request cache from a signed closed delivery', () =>
		withTemporaryDirectory('cupboard-e2e-webhook-', async (directory) => {
			const server = await CupboardTestServer.start(directory, {
				isMaintenanceQueueCaptured: true
			});

			try {
				const admin = tenantRpc(server.tenantUrl, {
					credential: await server.ownerAdminToken()
				});
				await admin.caches.put.inNamedCache({
					cacheName,
					access: 'public',
					priority: 30
				});
				const key = webhookAccessKeySummarySchema.parse(
					await admin.accessKeys.create({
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
					})
				);
				const hook = await admin.githubWebhooks.configure({ id: key.id });
				// The pull request closes after the cache was created, so the
				// delivery is not stale.
				const closedAt = isoTimestamp(new Date(Date.now() + 60_000));
				const body = JSON.stringify({
					action: 'closed',
					number: 7,
					pull_request: { number: 7, merged: true, closed_at: closedAt },
					repository: { id: 1234, full_name: 'acme/app', owner: { id: 5678 } }
				});
				const signature = createHmac('sha256', hook.secret)
					.update(body)
					.digest('hex');

				const response = await fetch(
					new URL(new URL(hook.url).pathname, server.url),
					{
						method: 'POST',
						headers: {
							'content-type': 'application/json',
							'x-github-event': 'pull_request',
							'x-github-delivery': deliveryId,
							'x-hub-signature-256': `sha256=${signature}`
						},
						body
					}
				);
				// The consumer receives the message that the endpoint enqueued.
				const message = await server.nextMaintenanceQueueMessage();
				const result = await server.processGithubWebhookDelivery(message);
				const cache = await admin.caches.get.inNamedCache({ cacheName });
				const log = await admin.githubWebhooks.deliveries.list({});

				expect({
					status: response.status,
					result,
					closed: cache.retirementStartedAt !== undefined,
					outcomes: log.deliveries.map((entry) => entry.outcome)
				}).toStrictEqual({
					status: StatusCodes.ACCEPTED,
					result: { outcome: 'closed', cacheName },
					closed: true,
					outcomes: ['closed']
				});
			} finally {
				await server.stop();
			}
		}));
});
