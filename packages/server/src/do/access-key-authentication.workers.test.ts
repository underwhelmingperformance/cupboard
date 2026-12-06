import { byCodeUnit } from '@cupboard/nix-store/store-path';
import {
	accessKeyListResponseSchema,
	type BearerAccessKeyCreateResponse,
	bearerAccessKeyCreateResponseSchema
} from '@cupboard/protocol/access-keys';
import {
	type AuthorizationDetails,
	authorizationDetailsSchema
} from '@cupboard/protocol/grants';
import { isoTimestamp } from '@cupboard/protocol/scalars';
import { runInDurableObject } from 'cloudflare:test';
import { eq } from 'drizzle-orm';
import { StatusCodes } from 'http-status-codes';
import { beforeEach, describe, expect, it } from 'vitest';

import { accessKeys, narInfos, oidcTrust } from '../db/schema.ts';
import {
	authorisedFetch,
	bootstrap,
	cacheWriteGrants,
	closeSessionAndWait,
	createTestAccessKey,
	currentServer,
	fetchPath,
	narBytes,
	pushPath,
	resetTestServer,
	testAccessKeyRule,
	testPushId,
	testTokenIdentity,
	uploadMetadata,
	uploadPathNegotiation
} from '../test-support.ts';

import { type ServerContext } from './context.ts';

// Creates a key with `grants` in the test tenant. Its root is the identity
// `alice` and the rule that allows her every grant.
async function aliceKey(
	grants: AuthorizationDetails,
	expiresAt?: Date
): Promise<BearerAccessKeyCreateResponse> {
	await bootstrap();

	return createTestAccessKey(currentServer(), grants, expiresAt);
}

const listGrants = authorizationDetailsSchema.parse([
	{ type: 'cupboard_domain', actions: ['access-key:list'] }
]);

function listKeys(secret: string): Promise<Response> {
	return authorisedFetch('/access-keys', secret);
}

const readDefault = authorizationDetailsSchema.parse([
	{
		type: 'cupboard_cache',
		cache: { kind: 'default' },
		actions: ['cache:content-read']
	}
]);

function createWith(secret: string, body: unknown): Promise<Response> {
	return authorisedFetch('/access-keys', secret, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	});
}

function storedKeyCount(): Promise<number> {
	return runInDurableObject(
		currentServer(),
		(instance) => instance.context.db.select().from(accessKeys).all().length
	);
}

describe('access-key authentication in the tenant object', () => {
	beforeEach(resetTestServer);

	it('authenticates an admin request with a Bearer access key', async () => {
		const key = await aliceKey(listGrants);
		const response = await listKeys(key.secret);
		const { secret: _secret, ...summary } = key;

		expect({
			status: response.status,
			body: accessKeyListResponseSchema.parse(await response.json())
		}).toStrictEqual({
			status: StatusCodes.OK,
			body: { accessKeys: [summary], unreadableAccessKeys: [] }
		});
	});

	it.each([
		{
			name: 'a wrong secret for a stored key',
			secret: (key: BearerAccessKeyCreateResponse) =>
				key.secret.replace(/[\da-f]{64}$/u, '0'.repeat(64))
		},
		{
			name: 'a malformed key',
			secret: () => 'cupboard_ak_not-a-key'
		}
	])('refuses $name', async ({ secret }) => {
		const key = await aliceKey(listGrants);
		const response = await listKeys(secret(key));

		expect({
			status: response.status,
			stored: await storedKeyCount()
		}).toStrictEqual({ status: StatusCodes.UNAUTHORIZED, stored: 1 });
	});

	it('refuses an expired key', async () => {
		const key = await aliceKey(listGrants, new Date(Date.now() + 60_000));
		await runInDurableObject(currentServer(), (instance) => {
			instance.context.db
				.update(accessKeys)
				.set({ expiresAt: isoTimestamp(new Date(0)) })
				.where(eq(accessKeys.id, key.id))
				.run();
		});

		const response = await listKeys(key.secret);

		expect(response.status).toBe(StatusCodes.UNAUTHORIZED);
	});

	it.each([
		{
			name: 'disabled',
			change: (context: ServerContext) => {
				context.db
					.update(oidcTrust)
					.set({ disabledAt: isoTimestamp(new Date()) })
					.where(eq(oidcTrust.id, testAccessKeyRule))
					.run();
			}
		},
		{
			name: 'replaced by a rule for another identity',
			change: (context: ServerContext) => {
				context.db
					.update(oidcTrust)
					.set({ claimsJson: JSON.stringify({ sub: 'bob' }) })
					.where(eq(oidcTrust.id, testAccessKeyRule))
					.run();
			}
		}
	])(
		'refuses a key whose trust rule is $name and keeps its record',
		async ({ change }) => {
			const key = await aliceKey(listGrants);
			const before = await listKeys(key.secret);
			await runInDurableObject(currentServer(), (instance) => {
				change(instance.context);
			});
			const after = await listKeys(key.secret);

			expect({
				before: before.status,
				after: after.status,
				stored: await storedKeyCount()
			}).toStrictEqual({
				before: StatusCodes.OK,
				after: StatusCodes.UNAUTHORIZED,
				stored: 1
			});
		}
	);

	it('refuses a key whose grants this release cannot read and keeps its record', async () => {
		const key = await aliceKey(listGrants);
		await runInDurableObject(currentServer(), (instance) => {
			instance.context.db
				.update(accessKeys)
				.set({
					grantsJson: JSON.stringify([
						{ type: 'cupboard_domain', actions: ['access-key:future'] }
					])
				})
				.where(eq(accessKeys.id, key.id))
				.run();
		});
		const response = await listKeys(key.secret);

		expect({
			status: response.status,
			stored: await storedKeyCount()
		}).toStrictEqual({ status: StatusCodes.UNAUTHORIZED, stored: 1 });
	});

	it('publishes and commits over the WebSocket with a key that has write grants', async () => {
		const key = await aliceKey(cacheWriteGrants());
		const metadata = uploadMetadata({ fileSize: narBytes.byteLength });

		await pushPath(key.secret, metadata);

		const published = await runInDurableObject(currentServer(), (instance) =>
			instance.context.db
				.select({ storePathHash: narInfos.storePathHash })
				.from(narInfos)
				.all()
		);

		expect(published).toStrictEqual([
			{ storePathHash: metadata.storePathHash }
		]);
	});

	it.each(['cupboard', 'machine-7'])(
		'authenticates an admin call, an upload and a commit upgrade with a key in the Basic password of user %s',
		async (user) => {
			const key = await aliceKey([...cacheWriteGrants(), ...listGrants]);
			const authorization = `Basic ${new TextEncoder().encode(`${user}:${key.secret}`).toBase64()}`;
			const metadata = uploadMetadata({ fileSize: narBytes.byteLength });

			const listed = await fetchPath('/access-keys', {
				headers: { authorization }
			});
			const negotiated = await fetchPath('/uploads', {
				method: 'POST',
				headers: { authorization, 'content-type': 'application/json' },
				body: JSON.stringify({
					pushId: testPushId,
					paths: [uploadPathNegotiation(metadata)]
				})
			});
			const upgraded = await fetchPath('/commit', {
				headers: { authorization, upgrade: 'websocket' }
			});
			const statuses = {
				listed: listed.status,
				negotiated: negotiated.status,
				upgraded: upgraded.status
			};
			await Promise.all([listed.body?.cancel(), negotiated.body?.cancel()]);
			if (upgraded.webSocket !== null) {
				upgraded.webSocket.accept();
				await closeSessionAndWait(upgraded.webSocket);
			}

			expect(statuses).toStrictEqual({
				listed: StatusCodes.OK,
				negotiated: StatusCodes.OK,
				upgraded: StatusCodes.SWITCHING_PROTOCOLS
			});
		}
	);

	it.each<{
		readonly name: string;
		readonly headers: Readonly<Record<string, string>>;
	}>([
		{ name: 'Sec-Fetch-Site', headers: { 'sec-fetch-site': 'cross-site' } },
		{ name: 'Origin', headers: { origin: 'https://attacker.example' } }
	])(
		'refuses a commit upgrade that $name marks as cross-site',
		async ({ headers }) => {
			const key = await aliceKey(cacheWriteGrants());

			const response = await fetchPath('/commit', {
				headers: {
					authorization: `Basic ${new TextEncoder().encode(`cupboard:${key.secret}`).toBase64()}`,
					upgrade: 'websocket',
					...headers
				}
			});
			await response.body?.cancel();

			expect({
				status: response.status,
				hasSocket: response.webSocket !== null
			}).toStrictEqual({ status: StatusCodes.FORBIDDEN, hasSocket: false });
		}
	);

	it('refuses a publication to a key with only read grants', async () => {
		const key = await aliceKey(readDefault);
		const metadata = uploadMetadata({ fileSize: narBytes.byteLength });
		const response = await authorisedFetch('/uploads', key.secret, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				pushId: testPushId,
				paths: [uploadPathNegotiation(metadata)]
			})
		});

		expect(response.status).toBe(StatusCodes.FORBIDDEN);
	});
});

describe('access keys acting on access keys', () => {
	beforeEach(resetTestServer);

	it('creates a key below the key that authenticates the request', async () => {
		const parent = await aliceKey(readDefault);
		const response = await createWith(parent.secret, { grants: readDefault });
		const created = bearerAccessKeyCreateResponseSchema.parse(
			await response.json()
		);
		const stored = await runInDurableObject(currentServer(), (instance) =>
			instance.context.db
				.select({
					parentKind: accessKeys.parentKind,
					parentId: accessKeys.parentId,
					rootIdentityJson: accessKeys.rootIdentityJson,
					rootRule: accessKeys.rootRule,
					creatorSubject: accessKeys.creatorSubject
				})
				.from(accessKeys)
				.where(eq(accessKeys.id, created.id))
				.get()
		);

		expect({ status: response.status, stored }).toStrictEqual({
			status: StatusCodes.OK,
			stored: {
				parentKind: 'access-key',
				parentId: parent.id,
				rootIdentityJson: JSON.stringify(testTokenIdentity('alice')),
				rootRule: testAccessKeyRule,
				creatorSubject: 'alice'
			}
		});
	});

	it('lets a key delete itself and the keys below it without access-key:delete', async () => {
		const parent = await aliceKey(readDefault);
		const created = await createWith(parent.secret, { grants: readDefault });
		const beforeDeletion = await storedKeyCount();
		const response = await authorisedFetch(
			`/access-keys/${parent.id}`,
			parent.secret,
			{ method: 'DELETE' }
		);

		expect({
			created: created.status,
			beforeDeletion,
			status: response.status,
			body: await response.json(),
			afterDeletion: await storedKeyCount()
		}).toStrictEqual({
			created: StatusCodes.OK,
			beforeDeletion: 2,
			status: StatusCodes.OK,
			body: { id: parent.id, deleted: true },
			afterDeletion: 0
		});
	});

	it('leaves the keys below a collected key when its id is deleted', async () => {
		const expiry = new Date(Date.now() + 24 * 60 * 60 * 1000);
		const parent = await aliceKey(readDefault, expiry);
		const created = await createWith(parent.secret, {
			grants: readDefault,
			expiresAt: expiry.toISOString()
		});
		const child = bearerAccessKeyCreateResponseSchema.parse(
			await created.json()
		);
		await runInDurableObject(currentServer(), (instance) => {
			instance.context.db
				.update(accessKeys)
				.set({ expiresAt: isoTimestamp(new Date(0)) })
				.where(eq(accessKeys.id, parent.id))
				.run();
			instance.context.accessKeys.deleteExpired(isoTimestamp(new Date()), 100);
		});
		const unrelated = await createTestAccessKey(
			currentServer(),
			authorizationDetailsSchema.parse([
				{
					type: 'cupboard_cache',
					cache: { kind: 'named', name: 'other' },
					actions: ['access-key:delete']
				}
			])
		);
		const response = await authorisedFetch(
			`/access-keys/${parent.id}`,
			unrelated.secret,
			{ method: 'DELETE' }
		);
		const remaining = await runInDurableObject(currentServer(), (instance) =>
			instance.context.db
				.select({ id: accessKeys.id })
				.from(accessKeys)
				.all()
				.map((row) => row.id)
				.toSorted(byCodeUnit)
		);

		expect({
			status: response.status,
			body: await response.json(),
			remaining
		}).toStrictEqual({
			status: StatusCodes.OK,
			body: { id: parent.id, deleted: false },
			remaining: [child.id, unrelated.id].toSorted(byCodeUnit)
		});
	});
});
