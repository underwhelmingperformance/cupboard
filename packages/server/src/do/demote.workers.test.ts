import { rootLogger } from '@cupboard/logger';
import { NarInfo } from '@cupboard/nix-store/narinfo';
import {
	type NixSha256HashString,
	type Sha256HexDigest,
	sha256HexDigestSchema,
	type StorePathHash,
	type TenantId,
	tenantIdSchema
} from '@cupboard/nix-store/scalars';
import { runInDurableObject } from 'cloudflare:test';
import { env as tenantEnv } from 'cloudflare:workers';
import { StatusCodes } from 'http-status-codes';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { NarReadBufferPool } from '../blob/nar-read-buffers.ts';
import { narInfoObjectKey } from '../http/http.ts';
import {
	enqueueNarInfoRefreshTenants,
	executeMaintenanceQueueMessage,
	type MaintenanceQueueMessage,
	runCasReaperDemote,
	runReaperDemote
} from '../routing/scheduled.ts';
import {
	blobReferenceRows,
	blobStateNarHashes,
	cacheWriteGrants,
	currentNarObjectKey,
	handlerFetch,
	issueTokenForTenant,
	md5Etag,
	provisionNamedTenant,
	pushPathToTenant,
	resetTestServer,
	runAlarmPass,
	seedCasObjects,
	storedObjectVersion,
	testBase,
	testControlEnv,
	testServerFor,
	uploadMetadata,
	verifiableNar
} from '../test-support.ts';

const env = Object.assign({}, tenantEnv, testControlEnv);

// Remove tenant narinfo objects before deleting the shared `blob_state` row.
// If a pass stops early, that row makes the next pass try again. Keep reference
// edges so another upload of the missing NAR can restore the narinfo objects.
//
// Use a separately provisioned tenant for each test. The reaper routes by tenant
// slug, but the test harness rotates the fixture Durable Object ID without
// changing its slug; using the fixture tenant would route to an empty object.

function* countFromOne(): Generator<number, never> {
	for (let value = 1; ; value++) {
		yield value;
	}
}

const tenantNumbers = countFromOne();

async function committedTenantPath(seed: string, emitted?: unknown[]) {
	const tenant = tenantIdSchema.parse(
		`demote-test-${String(tenantNumbers.next().value)}`
	);
	const issuer = await provisionNamedTenant(tenant);
	const token = await issueTokenForTenant(
		testServerFor(tenant),
		issuer,
		cacheWriteGrants()
	);
	const nar = await verifiableNar(seed);
	const metadata = uploadMetadata({
		storePathHash: 'a'.repeat(32),
		references: [],
		narHash: nar.narHash,
		narSize: nar.narSize,
		fileHash: nar.fileHash,
		fileSize: nar.narBytes.byteLength
	});
	if (emitted !== undefined) {
		await runInDurableObject(testServerFor(tenant), (instance) => {
			const queue = instance.context.env.MAINTENANCE_QUEUE;
			instance.context.env = {
				...instance.context.env,
				MAINTENANCE_QUEUE: {
					send: async (message: unknown) => {
						emitted.push(message);
						return queue.send(message);
					},
					sendBatch: queue.sendBatch.bind(queue),
					metrics: queue.metrics.bind(queue)
				}
			};
			return Promise.resolve();
		});
	}

	await pushPathToTenant(tenant, token, metadata, { nar });

	return { tenant, token, metadata, nar, narHash: nar.narHash };
}

async function isNarInfoPresent(
	tenant: TenantId,
	storePathHash: StorePathHash
): Promise<boolean> {
	const object = await env.BLOBS.head(
		narInfoObjectKey(tenant, storePathHash, { kind: 'default' })
	);

	return object !== null;
}

async function isNarPresent(narHash: NixSha256HashString): Promise<boolean> {
	const object = await env.BLOBS.head(await currentNarObjectKey(narHash));

	return object !== null;
}

async function edgeCount(): Promise<number> {
	const edges = await blobReferenceRows();

	return edges.length;
}

describe('missing blob demotion', () => {
	beforeEach(async () => {
		vi.useFakeTimers();
		vi.setSystemTime(testBase);
		await resetTestServer();
	});

	it('does not queue a global refresh for the first upload of a NAR', async () => {
		const emitted: unknown[] = [];
		const first = await committedTenantPath('first-upload-refresh', emitted);
		const refreshes = emitted.filter(
			(message) =>
				message !== null &&
				typeof message === 'object' &&
				'kind' in message &&
				message.kind === 'narinfo-refresh'
		);
		expect({
			refreshes,
			present: await isNarPresent(first.narHash)
		}).toStrictEqual({
			refreshes: [],
			present: true
		});
	});

	it('does not queue another global refresh when a later tenant uploads the same NAR', async () => {
		const first = await committedTenantPath('replacement-later-upload');
		await env.BLOBS.delete(await currentNarObjectKey(first.narHash));
		await pushPathToTenant(first.tenant, first.token, first.metadata, {
			nar: first.nar
		});

		const laterTenant = tenantIdSchema.parse(
			`demote-test-${String(tenantNumbers.next().value)}`
		);
		const issuer = await provisionNamedTenant(laterTenant);
		const token = await issueTokenForTenant(
			testServerFor(laterTenant),
			issuer,
			cacheWriteGrants()
		);
		const emitted: unknown[] = [];
		await runInDurableObject(testServerFor(laterTenant), (instance) => {
			const queue = instance.context.env.MAINTENANCE_QUEUE;
			instance.context.env = {
				...instance.context.env,
				MAINTENANCE_QUEUE: {
					send: async (message: unknown) => {
						emitted.push(message);

						return queue.send(message);
					},
					sendBatch: queue.sendBatch.bind(queue),
					metrics: queue.metrics.bind(queue)
				}
			};

			return Promise.resolve();
		});
		await pushPathToTenant(laterTenant, token, first.metadata, {
			nar: first.nar
		});

		const object = await env.BLOBS.get(
			narInfoObjectKey(laterTenant, first.metadata.storePathHash, {
				kind: 'default'
			})
		);
		const refreshes = emitted.filter(
			(message) =>
				message !== null &&
				typeof message === 'object' &&
				'kind' in message &&
				message.kind === 'narinfo-refresh'
		);

		expect({
			refreshes,
			narUrl:
				object === null ? undefined : NarInfo.parse(await object.text()).url
		}).toStrictEqual({
			refreshes: [],
			narUrl: await currentNarObjectKey(first.narHash)
		});
	});

	it('refreshes a second tenant after another tenant replaces a missing NAR', async () => {
		const first = await committedTenantPath('shared-cross-tenant');
		const secondTenant = tenantIdSchema.parse(
			`demote-test-${String(tenantNumbers.next().value)}`
		);
		const issuer = await provisionNamedTenant(secondTenant);
		const secondToken = await issueTokenForTenant(
			testServerFor(secondTenant),
			issuer,
			cacheWriteGrants()
		);
		await pushPathToTenant(secondTenant, secondToken, first.metadata, {
			nar: first.nar
		});
		const emitted: unknown[] = [];
		await runInDurableObject(testServerFor(first.tenant), (instance) => {
			const queue = instance.context.env.MAINTENANCE_QUEUE;
			instance.context.env = {
				...instance.context.env,
				MAINTENANCE_QUEUE: {
					send: async (message: unknown) => {
						emitted.push(message);

						return queue.send(message);
					},
					sendBatch: queue.sendBatch.bind(queue),
					metrics: queue.metrics.bind(queue)
				}
			};

			return Promise.resolve();
		});
		const lostKey = await currentNarObjectKey(first.narHash);
		await env.BLOBS.delete(lostKey);
		await pushPathToTenant(first.tenant, first.token, first.metadata, {
			nar: first.nar
		});
		const refreshes = emitted.filter(
			(message) =>
				message !== null &&
				typeof message === 'object' &&
				'kind' in message &&
				message.kind === 'narinfo-refresh'
		);
		expect(refreshes).toStrictEqual([
			{ kind: 'narinfo-refresh', narHash: first.narHash }
		]);

		const messages: MaintenanceQueueMessage[] = [];
		await enqueueNarInfoRefreshTenants(env, first.narHash, undefined, {
			sendBatch: (batch) => {
				messages.push(...Array.from(batch, (entry) => entry.body));

				return Promise.resolve({
					metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } }
				});
			}
		});
		const secondMessage = messages.find(
			(message) =>
				message.kind === 'narinfo-refresh-tenant' &&
				message.tenant === secondTenant
		);

		if (secondMessage === undefined) {
			throw new Error('The second tenant received no narinfo refresh');
		}

		const key = narInfoObjectKey(secondTenant, first.metadata.storePathHash, {
			kind: 'default'
		});
		const before = await env.BLOBS.get(key);
		const oldUrl =
			before === null ? undefined : NarInfo.parse(await before.text()).url;
		const decision = await executeMaintenanceQueueMessage(
			rootLogger(),
			env,
			new NarReadBufferPool(),
			secondMessage
		);
		await runInDurableObject(testServerFor(secondTenant), (instance) =>
			runAlarmPass(instance)
		);
		const after = await env.BLOBS.get(key);
		const newUrl =
			after === null ? undefined : NarInfo.parse(await after.text()).url;
		const current = await currentNarObjectKey(first.narHash);

		expect({ decision, oldUrl, newUrl, current }).toStrictEqual({
			decision: { action: 'ack' },
			oldUrl: lostKey,
			newUrl: current,
			current
		});
	});

	it('serves a narinfo that another tenant restored without the time of the restoring write', async () => {
		const first = await committedTenantPath('restored-narinfo');
		const secondTenant = tenantIdSchema.parse(
			`demote-test-${String(tenantNumbers.next().value)}`
		);
		const issuer = await provisionNamedTenant(secondTenant);
		const secondToken = await issueTokenForTenant(
			testServerFor(secondTenant),
			issuer,
			cacheWriteGrants()
		);
		await pushPathToTenant(secondTenant, secondToken, first.metadata, {
			nar: first.nar
		});
		await env.BLOBS.delete(await currentNarObjectKey(first.narHash));
		await pushPathToTenant(first.tenant, first.token, first.metadata, {
			nar: first.nar
		});
		const messages: MaintenanceQueueMessage[] = [];
		await enqueueNarInfoRefreshTenants(env, first.narHash, undefined, {
			sendBatch: (batch) => {
				messages.push(...Array.from(batch, (entry) => entry.body));

				return Promise.resolve({
					metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } }
				});
			}
		});
		const secondMessage = messages.find(
			(message) =>
				message.kind === 'narinfo-refresh-tenant' &&
				message.tenant === secondTenant
		);

		if (secondMessage === undefined) {
			throw new Error('The second tenant received no narinfo refresh');
		}

		const key = narInfoObjectKey(secondTenant, first.metadata.storePathHash, {
			kind: 'default'
		});
		const ownVersion = await storedObjectVersion(key);
		await executeMaintenanceQueueMessage(
			rootLogger(),
			env,
			new NarReadBufferPool(),
			secondMessage
		);
		await runInDurableObject(testServerFor(secondTenant), (instance) =>
			runAlarmPass(instance)
		);
		const restored = await env.BLOBS.get(key);
		const body = new Uint8Array((await restored?.arrayBuffer()) ?? []);
		const read = async (init?: RequestInit) => {
			const response = await handlerFetch(
				`/t/${secondTenant}/${first.metadata.storePathHash}.narinfo`,
				{ init }
			);
			await response.arrayBuffer();

			return {
				status: response.status,
				etag: response.headers.get('etag'),
				lastModified: response.headers.get('last-modified') ?? undefined
			};
		};
		const served = {
			status: StatusCodes.OK,
			etag: await md5Etag(body),
			lastModified: undefined
		};

		expect({
			ownVersion: typeof ownVersion,
			isRewritten: restored !== null && restored.version !== ownVersion,
			get: await read(),
			ifModifiedSince: await read({
				headers: { 'if-modified-since': 'Fri, 01 Jan 2100 00:00:00 GMT' }
			})
		}).toStrictEqual({
			ownVersion: 'string',
			isRewritten: true,
			get: served,
			ifModifiedSince: served
		});
	});

	it('removes narinfo objects and the `blob_state` row for a missing NAR', async () => {
		const { tenant, metadata, narHash } =
			await committedTenantPath('demote-basic');

		// Delete the shared NAR while leaving its `blob_state` row, tenant
		// reference and materialised narinfo in place.
		await env.BLOBS.delete(await currentNarObjectKey(narHash));

		expect({
			isNarPresent: await isNarPresent(narHash),
			isNarInfoPresent: await isNarInfoPresent(tenant, metadata.storePathHash),
			blobState: await blobStateNarHashes(),
			edges: await edgeCount()
		}).toStrictEqual({
			isNarPresent: false,
			isNarInfoPresent: true,
			blobState: [{ narHash }],
			edges: 1
		});

		const demoted = await runReaperDemote(rootLogger(), env);

		expect({
			demoted,
			blobState: await blobStateNarHashes(),
			isNarInfoPresent: await isNarInfoPresent(tenant, metadata.storePathHash),
			edges: await edgeCount()
		}).toStrictEqual({
			demoted: 1,
			blobState: [],
			isNarInfoPresent: false,
			edges: 1
		});
	});

	it('removes narinfo objects for every tenant that references a missing NAR', async () => {
		const first = await committedTenantPath('demote-shared');
		const second = await committedTenantPath('demote-shared');

		await env.BLOBS.delete(await currentNarObjectKey(first.narHash));

		expect({
			sharedHash: first.narHash === second.narHash,
			blobState: await blobStateNarHashes(),
			edges: await edgeCount()
		}).toStrictEqual({
			sharedHash: true,
			blobState: [{ narHash: first.narHash }],
			edges: 2
		});

		const demoted = await runReaperDemote(rootLogger(), env);

		expect({
			demoted,
			blobState: await blobStateNarHashes(),
			firstNarInfo: await isNarInfoPresent(
				first.tenant,
				first.metadata.storePathHash
			),
			secondNarInfo: await isNarInfoPresent(
				second.tenant,
				second.metadata.storePathHash
			),
			edges: await edgeCount()
		}).toStrictEqual({
			demoted: 1,
			blobState: [],
			firstNarInfo: false,
			secondNarInfo: false,
			edges: 2
		});
	});

	it('keeps narinfo objects and the `blob_state` row while the NAR is present', async () => {
		const { tenant, metadata, narHash } =
			await committedTenantPath('demote-present');

		const demoted = await runReaperDemote(rootLogger(), env);

		expect({
			demoted,
			blobState: await blobStateNarHashes(),
			isNarInfoPresent: await isNarInfoPresent(tenant, metadata.storePathHash),
			isNarPresent: await isNarPresent(narHash)
		}).toStrictEqual({
			demoted: 0,
			blobState: [{ narHash }],
			isNarInfoPresent: true,
			isNarPresent: true
		});
	});

	it('serves the path after the missing NAR is uploaded again', async () => {
		const { tenant, token, metadata, nar, narHash } =
			await committedTenantPath('demote-heal');

		await env.BLOBS.delete(await currentNarObjectKey(narHash));
		await runReaperDemote(rootLogger(), env);

		await pushPathToTenant(tenant, token, metadata, { nar });

		expect({
			blobState: await blobStateNarHashes(),
			isNarInfoPresent: await isNarInfoPresent(tenant, metadata.storePathHash),
			isNarPresent: await isNarPresent(narHash)
		}).toStrictEqual({
			blobState: [{ narHash }],
			isNarInfoPresent: true,
			isNarPresent: true
		});
	});
});

interface DemoteCursorCase {
	readonly name: string;
	readonly key: string;
	readonly run: (limit: number) => Promise<number>;
	readonly seedOne: () => Promise<string>;
}

const demoteCursorCases: readonly DemoteCursorCase[] = [
	{
		name: 'blob',
		key: 'reaper:demote-cursor',
		run: (limit) => runReaperDemote(rootLogger(), env, limit),
		seedOne: async () => {
			const { narHash } = await committedTenantPath('cursor-moves');

			return narHash;
		}
	},
	{
		name: 'CAS',
		key: 'reaper:cas-demote-cursor',
		run: (limit) => runCasReaperDemote(rootLogger(), env, limit),
		seedOne: async () => {
			const digest: Sha256HexDigest = sha256HexDigestSchema.parse(
				'a'.repeat(64)
			);
			await seedCasObjects([digest]);

			return digest;
		}
	}
];

describe('demote cursor writes', () => {
	beforeEach(async () => {
		await resetTestServer();
	});

	it.each(demoteCursorCases)(
		'does not write the $name cursor when the pass leaves it empty',
		async ({ run }) => {
			const put = vi.spyOn(env.CRON_STATE, 'put');

			try {
				const demoted = await run(10);
				const stored = await env.CRON_STATE.list();

				expect({
					demoted,
					puts: put.mock.calls,
					storedKeys: stored.keys.map((entry) => entry.name)
				}).toStrictEqual({ demoted: 0, puts: [], storedKeys: [] });
			} finally {
				put.mockRestore();
			}
		}
	);

	it.each(demoteCursorCases)(
		'does not write the $name cursor when a short page leaves it empty',
		async ({ run, seedOne }) => {
			await seedOne();
			const put = vi.spyOn(env.CRON_STATE, 'put');

			try {
				await run(10);
				const stored = await env.CRON_STATE.list();

				expect({
					puts: put.mock.calls,
					storedKeys: stored.keys.map((entry) => entry.name)
				}).toStrictEqual({ puts: [], storedKeys: [] });
			} finally {
				put.mockRestore();
			}
		}
	);

	it.each(demoteCursorCases)(
		'writes the $name cursor when a pass moves it and when the scan wraps',
		async ({ key, run, seedOne }) => {
			const position = await seedOne();
			const put = vi.spyOn(env.CRON_STATE, 'put');

			try {
				await run(1);
				await run(1);

				expect({
					puts: put.mock.calls,
					stored: await env.CRON_STATE.get(key)
				}).toStrictEqual({
					puts: [
						[key, position],
						[key, '']
					],
					stored: ''
				});
			} finally {
				put.mockRestore();
			}
		}
	);
});
