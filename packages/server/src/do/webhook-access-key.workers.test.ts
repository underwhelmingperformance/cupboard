import { rootLogger } from '@cupboard/logger';
import {
	accessKeyIdSchema,
	accessKeyListResponseSchema,
	webhookAccessKeyCreateRequestSchema,
	webhookAccessKeySummarySchema
} from '@cupboard/protocol/access-keys';
import { authorizationDetailsSchema } from '@cupboard/protocol/grants';
import { oidcSubjectSchema } from '@cupboard/protocol/oidc';
import { runInDurableObject } from 'cloudflare:test';
import { StatusCodes } from 'http-status-codes';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
	authorisedFetch,
	bootstrap,
	createTestAccessKey,
	currentServer,
	fetchPath,
	installTestAccessKeyRule,
	latestMigrationIndex,
	migrateThrough,
	migrationIndexNamed,
	resetTestServer,
	testAccessKeyRule,
	testServerFor,
	testTokenIdentity,
	testWebhookKeyState
} from '../test-support.ts';

import { OidcTrustService } from './oidc-trust-service.ts';
import { rowsReadBy } from './operation-cost.test-support.ts';
import { TenantIdentityService } from './tenant-identity-service.ts';
import { WebhookKeyStates } from './webhook-key-state.ts';

const template = {
	type: 'cupboard_cache',
	actions: ['cache:close'],
	resources: {
		cache: {
			kind: 'named',
			equalsTemplate: 'gh-1234-pr-{pr}',
			substitutions: {
				pr: {
					claim: 'pull_request_number',
					capture: { pattern: '^(?<pr>[1-9][0-9]*)$', group: 'pr' }
				}
			},
			validate: 'cacheName'
		}
	}
};

const webhookRequest = {
	kind: 'webhook',
	actor: { kind: 'github-repository-webhook', repositoryId: '1234' },
	grantTemplates: [template]
};

const errorBodySchema = z.looseObject({
	code: z.string(),
	data: z.unknown().optional()
});

function postWebhookKey(
	secret: string,
	request: unknown = webhookRequest
): Promise<Response> {
	return authorisedFetch('/access-keys', secret, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(request)
	});
}

async function listKeys(secret: string) {
	const response = await authorisedFetch('/access-keys', secret);

	return accessKeyListResponseSchema.parse(await response.json());
}

// The hook URL of a webhook key at secret version 1 in the current test
// tenant.
function hookUrl(id: string): Promise<string> {
	return runInDurableObject(currentServer(), (instance, state) => {
		const origin = new URL(
			state.storage.sql
				.exec<{ audience: string }>('SELECT audience FROM tenant_identity')
				.one().audience
		).origin;

		return `${origin}/github/webhooks/${instance.context.requireTenant()}/${id}/1`;
	});
}

async function createWebhookKey(token: string) {
	const response = await postWebhookKey(token);
	expect(response.status, await response.clone().text()).toBe(StatusCodes.OK);

	return webhookAccessKeySummarySchema.parse(await response.json());
}

// Lists the keys twice with one state instance and returns the rows that the
// second listing reads. The first listing loads the trust rules and the
// tenant URL.
function listingRowsRead(): Promise<number> {
	return runInDurableObject(currentServer(), async (instance) => {
		const states = new WebhookKeyStates(
			instance.context,
			new OidcTrustService(
				instance.context,
				new TenantIdentityService(instance.context)
			),
			rootLogger()
		);
		const list = () =>
			rowsReadBy(() =>
				instance.context.accessKeys.list(
					[{ type: 'cupboard_wildcard' }],
					(key) => states.describe(key)
				)
			);
		await list();

		return list();
	});
}

describe('webhook access keys', () => {
	beforeEach(resetTestServer);

	// The server-signed test token has no trust rule, so no rule allows the
	// creator's identity.
	it('creates a webhook key without a secret and lists its actor', async () => {
		const { token } = await bootstrap();

		const created = await createWebhookKey(token);
		const listed = await listKeys(token);

		expect({ created, listed }).toStrictEqual({
			created: {
				kind: 'webhook',
				id: created.id,
				actor: { kind: 'github-repository-webhook', repositoryId: '1234' },
				grantTemplates: [template],
				secretVersion: 1,
				status: 'identity-not-allowed',
				hookUrl: await hookUrl(created.id),
				keySlot: 'A',
				subject: created.subject,
				createdAt: created.createdAt
			},
			listed: { accessKeys: [created], unreadableAccessKeys: [] }
		});
	});

	it('lists a key whose trust rule no longer allows its creator', async () => {
		const { token } = await bootstrap();
		const created = await runInDurableObject(currentServer(), (instance) => {
			installTestAccessKeyRule(instance.context);

			return instance.context.accessKeys.createWebhook(
				{
					subject: oidcSubjectSchema.parse('alice'),
					identity: testTokenIdentity('alice'),
					ruleId: testAccessKeyRule
				},
				webhookAccessKeyCreateRequestSchema.parse(webhookRequest),
				testWebhookKeyState
			);
		});
		const listed = {
			...created,
			hookUrl: await hookUrl(created.id),
			keySlot: 'A'
		};

		const before = await listKeys(token);
		await runInDurableObject(currentServer(), (_instance, state) => {
			state.storage.sql.exec(
				'DELETE FROM oidc_trust WHERE id = ?1',
				testAccessKeyRule
			);
		});
		const after = await listKeys(token);

		expect({ before, after }).toStrictEqual({
			before: {
				accessKeys: [{ ...listed, status: 'valid' }],
				unreadableAccessKeys: []
			},
			after: {
				accessKeys: [{ ...listed, status: 'identity-not-allowed' }],
				unreadableAccessKeys: []
			}
		});
	});

	// The trust service keeps the parsed rules while their revision stays the
	// same, so each listed webhook key reads the same three rows.
	it('measures the rows that listing webhook keys reads', async () => {
		const { token } = await bootstrap();
		await createWebhookKey(token);

		const oneKey = await listingRowsRead();
		await createWebhookKey(token);
		await createWebhookKey(token);
		const measured = { oneKey, threeKeys: await listingRowsRead() };

		expect(measured).toStrictEqual({ oneKey: 3, threeKeys: 9 });
	});

	it('refuses a substituted template to a creator with a grant on one cache of its family', async () => {
		await bootstrap();
		const creator = await createTestAccessKey(
			currentServer(),
			authorizationDetailsSchema.parse([
				{
					type: 'cupboard_cache',
					cache: { kind: 'named', name: 'gh-1234-pr-7' },
					actions: ['cache:close', 'access-key:create']
				},
				{ type: 'cupboard_domain', actions: ['access-key:create'] }
			])
		);

		const response = await postWebhookKey(creator.secret);
		const { code, data } = errorBodySchema.parse(await response.json());

		expect({ status: response.status, code, data }).toStrictEqual({
			status: StatusCodes.FORBIDDEN,
			code: 'ACCESS_KEY_REFUSED',
			data: { problem: 'grants-not-covered' }
		});
	});

	// The authoriser lets a wildcard holder's invalid request through, so the
	// input validation that follows must refuse it.
	it.each([
		{
			name: 'both grants and templates',
			request: { ...webhookRequest, grants: [{ type: 'cupboard_wildcard' }] }
		},
		{
			name: 'a template that does not parse',
			request: { ...webhookRequest, grantTemplates: [{ type: 'unknown' }] }
		}
	])(
		'refuses a wildcard holder a webhook key request with $name and stores no key',
		async ({ request }) => {
			const { token } = await bootstrap();

			const response = await postWebhookKey(token, request);
			const { code } = errorBodySchema.parse(await response.json());
			const listed = await listKeys(token);

			expect({ status: response.status, code, listed }).toStrictEqual({
				status: StatusCodes.BAD_REQUEST,
				code: 'BAD_REQUEST',
				listed: { accessKeys: [], unreadableAccessKeys: [] }
			});
		}
	);

	it('creates, lists and deletes a webhook key with a concrete template for a caller with grants on its cache', async () => {
		await bootstrap();
		const caller = await createTestAccessKey(
			currentServer(),
			authorizationDetailsSchema.parse([
				{
					type: 'cupboard_cache',
					cache: { kind: 'named', name: 'gh-1234-pr-7' },
					actions: [
						'cache:close',
						'access-key:create',
						'access-key:list',
						'access-key:delete'
					]
				}
			])
		);
		const concreteTemplate = {
			type: 'cupboard_cache',
			actions: ['cache:close'],
			resources: {
				cache: { kind: 'named', exact: 'gh-1234-pr-7', validate: 'cacheName' }
			}
		};

		const creation = await postWebhookKey(caller.secret, {
			...webhookRequest,
			grantTemplates: [concreteTemplate]
		});
		const created = webhookAccessKeySummarySchema.parse(await creation.json());
		const listed = await listKeys(caller.secret);
		const deletion = await authorisedFetch(
			`/access-keys/${created.id}`,
			caller.secret,
			{ method: 'DELETE' }
		);

		expect({
			creation: creation.status,
			templates: created.grantTemplates,
			listedWebhookKeys: listed.accessKeys.filter((key) => 'kind' in key),
			deletion: { status: deletion.status, body: await deletion.json() }
		}).toStrictEqual({
			creation: StatusCodes.OK,
			templates: [concreteTemplate],
			listedWebhookKeys: [created],
			deletion: {
				status: StatusCodes.OK,
				body: { id: created.id, deleted: true }
			}
		});
	});

	it('hides a webhook key with a substituted template from a lister without the wildcard grant', async () => {
		const { token } = await bootstrap();
		await createWebhookKey(token);
		const lister = await createTestAccessKey(
			currentServer(),
			authorizationDetailsSchema.parse([
				{ type: 'cupboard_domain', actions: ['access-key:list'] }
			])
		);

		const listed = await listKeys(lister.secret);

		expect(listed.accessKeys.map(({ id }) => id)).toStrictEqual([lister.id]);
	});

	// A webhook key has no secret hash, so a secret in the access-key form
	// with its id matches no record, whatever the random part.
	it.each([
		{
			name: 'a Bearer credential',
			authorization: (secret: string) => `Bearer ${secret}`
		},
		{
			name: 'a Basic password',
			authorization: (secret: string) =>
				`Basic ${new TextEncoder().encode(`nix:${secret}`).toBase64()}`
		}
	])('accepts no webhook key as $name', async ({ authorization }) => {
		const { token } = await bootstrap();
		const created = await createWebhookKey(token);
		const secret = `cupboard_ak_${created.id}_${'0'.repeat(64)}`;

		const [listing, creation] = await Promise.all([
			fetchPath('/access-keys', {
				headers: { authorization: authorization(secret) }
			}),
			fetchPath('/access-keys', {
				method: 'POST',
				headers: {
					authorization: authorization(secret),
					'content-type': 'application/json'
				},
				body: JSON.stringify({
					grants: [{ type: 'cupboard_domain', actions: ['access-key:list'] }]
				})
			})
		]);
		const verifiable = await runInDurableObject(currentServer(), (instance) =>
			instance.context.accessKeys.verifiable(created.id, new Date())
		);

		expect({
			listing: listing.status,
			creation: creation.status,
			verifiable
		}).toStrictEqual({
			listing: StatusCodes.UNAUTHORIZED,
			creation: StatusCodes.UNAUTHORIZED,
			verifiable: undefined
		});
	});

	it('moves to the next secret version and records the hook', async () => {
		const { token } = await bootstrap();
		const created = await createWebhookKey(token);

		const stored = await runInDurableObject(currentServer(), (instance) => {
			const store = instance.context.accessKeys;
			const version = store.rotateWebhookSecret(created.id);
			store.recordWebhookHook(created.id, '42');
			const key = store.webhookKey(created.id);

			return {
				version,
				actor: key?.actor,
				secretVersion: key?.secretVersion
			};
		});

		expect(stored).toStrictEqual({
			version: 2,
			actor: {
				kind: 'github-repository-webhook',
				repositoryId: '1234',
				hookId: '42'
			},
			secretVersion: 2
		});
	});

	it('deletes a webhook key through the access-key delete procedure', async () => {
		const { token } = await bootstrap();
		const created = await createWebhookKey(token);

		const response = await authorisedFetch(
			`/access-keys/${created.id}`,
			token,
			{ method: 'DELETE' }
		);
		const remaining = await runInDurableObject(currentServer(), (instance) =>
			instance.context.accessKeys.webhookKey(created.id)
		);

		expect({
			status: response.status,
			body: await response.json(),
			remaining
		}).toStrictEqual({
			status: StatusCodes.OK,
			body: { id: created.id, deleted: true },
			remaining: undefined
		});
	});

	it('refuses to delete a webhook key with a substituted template for a caller without the wildcard grant', async () => {
		const { token } = await bootstrap();
		const created = await createWebhookKey(token);
		const deleter = await createTestAccessKey(
			currentServer(),
			authorizationDetailsSchema.parse([
				{
					type: 'cupboard_cache',
					cache: { kind: 'named', name: 'gh-1234-pr-7' },
					actions: ['cache:close', 'access-key:delete']
				},
				{ type: 'cupboard_domain', actions: ['access-key:delete'] }
			])
		);

		const response = await authorisedFetch(
			`/access-keys/${created.id}`,
			deleter.secret,
			{ method: 'DELETE' }
		);
		const remaining = await runInDurableObject(
			currentServer(),
			(instance) => instance.context.accessKeys.webhookKey(created.id)?.id
		);

		expect({
			status: response.status,
			code: errorBodySchema.parse(await response.json()).code,
			remaining
		}).toStrictEqual({
			status: StatusCodes.FORBIDDEN,
			code: 'FORBIDDEN',
			remaining: created.id
		});
	});
});

describe('webhook access key migration', () => {
	it('keeps existing keys as bearer keys and keeps counting keys', async () => {
		const id = accessKeyIdSchema.parse('00000000-0000-4000-8000-000000000001');
		const result = await runInDurableObject(
			testServerFor('migration-webhook-access-keys'),
			async (_instance, state) => {
				await migrateThrough(
					state,
					migrationIndexNamed('0093_webhook_access_keys') - 1
				);
				state.storage.sql.exec(
					"INSERT INTO access_key (id, secret_hash, grants_json, root_identity_json, creator_subject, created_at) VALUES (?1, 'hash', '[]', '{}', 'alice', '2026-01-01T00:00:00.000Z')",
					id
				);
				await migrateThrough(state, latestMigrationIndex);
				state.storage.sql.exec(
					"INSERT INTO access_key (id, kind, actor_json, grant_templates_json, secret_version, root_identity_json, creator_subject, created_at) VALUES ('00000000-0000-4000-8000-000000000002', 'webhook', '{}', '[]', 1, '{}', 'alice', '2026-01-01T00:00:00.000Z')"
				);

				return {
					rows: state.storage.sql
						.exec<{ id: string; kind: string; hashed: number }>(
							'SELECT id, kind, secret_hash IS NOT NULL AS hashed FROM access_key ORDER BY id'
						)
						.toArray(),
					count: state.storage.sql
						.exec<{ key_count: number }>(
							'SELECT key_count FROM access_key_state WHERE id = 1'
						)
						.one().key_count,
					refused: (() => {
						try {
							state.storage.sql.exec(
								"INSERT INTO access_key (id, kind, secret_hash, grants_json, actor_json, grant_templates_json, secret_version, root_identity_json, creator_subject, created_at) VALUES ('00000000-0000-4000-8000-000000000003', 'webhook', 'hash', '[]', '{}', '[]', 1, '{}', 'alice', '2026-01-01T00:00:00.000Z')"
							);

							return false;
						} catch {
							return true;
						}
					})()
				};
			}
		);

		expect(result).toStrictEqual({
			rows: [
				{ id, kind: 'bearer', hashed: 1 },
				{
					id: '00000000-0000-4000-8000-000000000002',
					kind: 'webhook',
					hashed: 0
				}
			],
			count: 2,
			refused: true
		});
	});
});
