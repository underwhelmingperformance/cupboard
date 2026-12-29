import {
	type CacheScope,
	narInfoGenerationSchema,
	nixSha256HashSchema,
	type StorePathHash
} from '@cupboard/nix-store/scalars';
import { cacheRemoveResponseSchema } from '@cupboard/protocol/caches';
import { isoTimestamp } from '@cupboard/protocol/scalars';
import { type UploadPathMetadata } from '@cupboard/protocol/upload';
import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { eq } from 'drizzle-orm';
import { StatusCodes } from 'http-status-codes';
import { beforeEach, describe, expect, it } from 'vitest';

import { cacheIdentityCondition, type ResolvedCache } from '../db/cache.ts';
import * as d1Schema from '../db/d1-schema.ts';
import * as schema from '../db/schema.ts';
import {
	attestationListObjectKey,
	narInfoObjectKey,
	requestOriginSchema
} from '../http/http.ts';
import { fixtureTenant } from '../routing/tenant-routing.test-support.ts';
import {
	asOneInvocation,
	authorisedFetch,
	blobReferenceRows,
	bootstrap,
	currentNarObjectKey,
	currentServer,
	defaultCache,
	driveToCompletion,
	keyValueWrites,
	namedCache,
	narBytes,
	narInfoDeletionRows,
	narInfoGeneration,
	pushPath,
	queueUnflushedNarInfoDeletion,
	readFetch,
	resetTestServer,
	tenantBlobRows,
	tenantUsageRow,
	uploadMetadata,
	useTestServer,
	withoutAlarmArming
} from '../test-support.ts';

import { teardownEntryPrefix } from './cache-admin-service.ts';
import {
	cacheAdminOf,
	InterruptedDrainError,
	interruptedDrainFor
} from './cache-teardown.test-support.ts';

const buildsCache = namedCache('builds');
const otherCache = namedCache('other');
const origin = requestOriginSchema.parse('https://cache.example');
const repeated = (character: string): string => character.repeat(32);

function buildMetadata(character: string): UploadPathMetadata {
	return uploadMetadata({
		fileSize: narBytes.byteLength,
		storePathHash: repeated(character),
		name: `path-${character}`
	});
}

function teardownEntryKey(cache: ResolvedCache): string {
	return `${teardownEntryPrefix}${String(cache.id)}`;
}

async function teardownPending(): Promise<unknown> {
	return runInDurableObject(currentServer(), (instance, state) => {
		const row = instance.context.db
			.select({ id: schema.cacheIdentities.id })
			.from(schema.cacheIdentities)
			.where(
				cacheIdentityCondition(
					schema.cacheIdentities.kind,
					schema.cacheIdentities.name,
					buildsCache
				)
			)
			.get();

		if (row === undefined) {
			return;
		}

		return state.storage.get(`${teardownEntryPrefix}${String(row.id)}`);
	});
}

async function queuedPurges(): Promise<unknown[]> {
	return runInDurableObject(currentServer(), (instance) =>
		instance.context.db
			.select({
				priority: schema.cachePurgeContinuations.priority,
				entriesJson: schema.cachePurgeContinuations.entriesJson
			})
			.from(schema.cachePurgeContinuations)
			.all()
			.map(({ priority, entriesJson }) => {
				const tags: unknown = JSON.parse(entriesJson);

				return { priority, tags };
			})
	);
}

async function isNarInfoObjectPresent(
	storePathHash: StorePathHash,
	cache: CacheScope = defaultCache()
): Promise<boolean> {
	const object = await env.BLOBS.head(
		narInfoObjectKey(fixtureTenant, storePathHash, cache)
	);

	return object !== null;
}

async function rowsRemaining(
	paths: readonly UploadPathMetadata[]
): Promise<number> {
	const generations = await Promise.all(
		paths.map((path) => narInfoGeneration(path.storePathHash))
	);

	return generations.filter((generation) => generation !== undefined).length;
}

describe('cache teardown', () => {
	beforeEach(resetTestServer);

	it('leaves narinfo rows and objects when cache deletion returns and drains them later', async () => {
		await useTestServer('teardown-drain');
		const { token } = await bootstrap({
			caches: [{ scope: buildsCache }, { scope: otherCache }]
		});
		const first = buildMetadata('a');
		const paths = [first, buildMetadata('b'), buildMetadata('c')];

		for (const metadata of paths) {
			await pushPath(token, metadata, { cache: buildsCache });
		}

		// Observe the object and marker immediately after runCacheTeardown
		// returns, within the same Durable Object invocation. Workerd can deliver
		// the due alarm once the invocation ends, and its teardown pass would
		// remove both before a later observation. Use the instance's R2 binding
		// because workerd refuses I/O through a binding from another worker
		// instance.
		const onReturn = await runInDurableObject(
			currentServer(),
			async (instance, state) => {
				const cache = instance.context.cacheRepository.require(buildsCache);
				await instance.runCacheTeardown(buildsCache, origin);

				const object = await instance.context.env.BLOBS.head(
					narInfoObjectKey(fixtureTenant, first.storePathHash, buildsCache)
				);

				return {
					object: object !== null,
					rows: instance.context.db
						.select({ storePathHash: schema.narInfos.storePathHash })
						.from(schema.narInfos)
						.where(eq(schema.narInfos.cacheId, cache.id))
						.all().length,
					pending: await state.storage.get(
						`${teardownEntryPrefix}${String(cache.id)}`
					)
				};
			}
		);

		await driveToCompletion(
			() => currentServer().resumeCacheTeardown(),
			async () => (await teardownPending()) === undefined,
			paths.length + 1
		);

		expect({
			onReturn,
			rows: await rowsRemaining(paths),
			object: await isNarInfoObjectPresent(first.storePathHash, buildsCache),
			pending: await teardownPending()
		}).toStrictEqual({
			onReturn: { object: true, rows: paths.length, pending: origin },
			rows: 0,
			object: false,
			pending: undefined
		});
	});

	it('arms the marker and drains an over-cap teardown across resumes', async () => {
		await useTestServer('teardown-resume');
		const { token } = await bootstrap({
			caches: [{ scope: buildsCache }, { scope: otherCache }]
		});
		const paths = [buildMetadata('a'), buildMetadata('b'), buildMetadata('c')];

		for (const metadata of paths) {
			await pushPath(token, metadata, { cache: buildsCache });
		}

		await currentServer().runCacheTeardown(buildsCache, origin);

		await driveToCompletion(
			() => currentServer().resumeCacheTeardown(1),
			async () => (await teardownPending()) === undefined,
			paths.length + 1
		);

		const present = await Promise.all(
			paths.map((path) =>
				isNarInfoObjectPresent(path.storePathHash, buildsCache)
			)
		);

		expect({
			rows: await rowsRemaining(paths),
			objectsLeft: present.filter(Boolean).length,
			pending: await teardownPending()
		}).toStrictEqual({ rows: 0, objectsLeft: 0, pending: undefined });
	});

	it('refuses reads as soon as an over-cap teardown returns, then drains the edges', async () => {
		await useTestServer('teardown-edges');
		const { token } = await bootstrap({
			caches: [{ scope: buildsCache }, { scope: otherCache }]
		});
		const first = buildMetadata('a');
		const paths = [first, buildMetadata('b'), buildMetadata('c')];

		for (const metadata of paths) {
			await pushPath(token, metadata, { cache: buildsCache });
		}

		// The three paths share one NAR, so one read covers the cache.
		const narPath = `/cache/builds/${await currentNarObjectKey(
			nixSha256HashSchema.parse(first.narHash)
		)}`;
		const beforeTeardown = await readFetch(narPath);

		// Count the surviving edges in the same Durable Object invocation as the
		// deletion. Once the invocation ends, workerd can deliver the due alarm.
		// Its teardown pass could retire the edges before a later count. The
		// subsequent read returns 404 because the deletion revoked the generation.
		const undrainedEdges = await runInDurableObject(
			currentServer(),
			async (instance) => {
				await instance.runCacheTeardown(buildsCache, origin);

				return blobReferenceRows();
			}
		);
		const afterTeardown = await readFetch(narPath);

		await driveToCompletion(
			() => currentServer().resumeCacheTeardown(1),
			async () => (await teardownPending()) === undefined,
			paths.length + 1
		);

		expect({
			beforeTeardown: beforeTeardown.status,
			afterTeardown: afterTeardown.status,
			undrained: undrainedEdges.length,
			edges: await blobReferenceRows()
		}).toStrictEqual({
			beforeTeardown: StatusCodes.OK,
			afterTeardown: StatusCodes.NOT_FOUND,
			undrained: paths.length,
			edges: []
		});
	});

	it('retires a chunk-spanning teardown with correct accounting and one purge', async () => {
		await useTestServer('teardown-batch');

		// Ninety-five distinct hashes span several 45-row retirement chunks.
		const pathCount = 95;
		const alphabet = '0123456789abcdfghijklmnpqrsvwxyz';
		const paths = Array.from({ length: pathCount }, (_, index) => {
			const suffix =
				alphabet.charAt(Math.floor(index / 32)) + alphabet.charAt(index % 32);
			const narHash = nixSha256HashSchema.parse(
				`sha256:0${'0'.repeat(49)}${suffix}`
			);

			return uploadMetadata({
				fileSize: 1,
				storePathHash: `${'0'.repeat(30)}${suffix}`,
				name: `path-${suffix}`,
				narHash,
				fileHash: narHash,
				narSize: 1
			});
		});

		const { token } = await withoutAlarmArming(async () => {
			const initial = await bootstrap({
				caches: [{ scope: buildsCache }, { scope: otherCache }]
			});
			await runInDurableObject(currentServer(), async (instance) => {
				const cache = instance.context.cacheRepository.require(buildsCache);
				const now = isoTimestamp(new Date());
				const generation = narInfoGenerationSchema.parse(0);
				for (let offset = 0; offset < paths.length; offset += 7) {
					const batch = paths.slice(offset, offset + 7);
					instance.context.db
						.insert(schema.narInfos)
						.values(
							batch.map((path) => ({
								cacheId: cache.id,
								storePathHash: path.storePathHash,
								storePath: path.storePath,
								narHash: path.narHash,
								narSize: path.narSize,
								referencesJson: '[]',
								generation,
								createdAt: now
							}))
						)
						.run();
					await instance.context.d1
						.insert(d1Schema.blobReference)
						.values(
							batch.map((path) => ({
								tenant: fixtureTenant,
								cacheKind: 'named' as const,
								cacheName: buildsCache.name,
								storePathHash: path.storePathHash,
								generation,
								narHash: path.narHash,
								cacheGeneration: cache.generation
							}))
						)
						.run();
					await instance.context.d1
						.insert(d1Schema.tenantBlob)
						.values(
							batch.map((path) => ({
								tenant: fixtureTenant,
								narHash: path.narHash,
								fileSize: path.fileSize
							}))
						)
						.run();
				}
				await instance.context.d1
					.update(d1Schema.tenantUsage)
					.set({
						bytes: pathCount,
						narinfos: pathCount,
						blobs: pathCount,
						updatedAt: now
					})
					.where(eq(d1Schema.tenantUsage.tenant, fixtureTenant))
					.run();
			});

			return initial;
		});

		// An alarm would send the queued purges and delete their rows.
		const { response, purges } = await withoutAlarmArming(async () => {
			const response = await authorisedFetch(
				'/caches/builds?force=true',
				token,
				{ method: 'DELETE' }
			);

			await driveToCompletion(
				() => currentServer().resumeCacheTeardown(),
				async () => (await teardownPending()) === undefined,
				4
			);

			return { response, purges: await queuedPurges() };
		});
		const removed = cacheRemoveResponseSchema.parse(await response.json());

		const usage = await tenantUsageRow();

		expect({
			status: response.status,
			removed,
			rows: await rowsRemaining(paths),
			queued: await narInfoDeletionRows(),
			edges: await blobReferenceRows(),
			presence: await tenantBlobRows(),
			purges,
			usage: {
				bytes: usage?.bytes,
				narinfos: usage?.narinfos,
				blobs: usage?.blobs
			}
		}).toStrictEqual({
			status: StatusCodes.OK,
			removed: {
				scope: buildsCache,
				removed: true,
				storePathsRemoved: pathCount
			},
			rows: 0,
			queued: [],
			edges: [],
			presence: [],
			purges: [{ priority: 0, tags: [`cache:${fixtureTenant}:named:builds`] }],
			usage: { bytes: 0, narinfos: 0, blobs: 0 }
		});
	});

	it('credits each path once when a pass stops between retiring paths and deleting their rows', async () => {
		await useTestServer('teardown-replay');
		const { token } = await bootstrap({
			caches: [{ scope: buildsCache }, { scope: otherCache }]
		});
		const paths = [buildMetadata('a'), buildMetadata('b'), buildMetadata('c')];

		for (const metadata of paths) {
			await pushPath(token, metadata, { cache: buildsCache });
		}
		await pushPath(token, buildMetadata('d'), { cache: otherCache });

		const observed = async () => {
			const usage = await tenantUsageRow();
			const edges = await blobReferenceRows();

			return {
				rows: await rowsRemaining(paths),
				queued: await narInfoDeletionRows(),
				edges: edges.map((row) => row.cache),
				narinfos: usage?.narinfos
			};
		};

		const { interrupted, finished } = await withoutAlarmArming(async () => {
			const wasInterrupted = await runInDurableObject(
				currentServer(),
				async (instance) => {
					const { context } = instance;
					const cache = context.cacheRepository.require(buildsCache);
					await instance.runCacheTeardown(buildsCache, origin);

					try {
						await asOneInvocation(() =>
							context.criticalSection(() =>
								interruptedDrainFor(context).drain(cache)
							)
						);
					} catch (error: unknown) {
						return error instanceof InterruptedDrainError;
					}

					return false;
				}
			);
			const interrupted = { wasInterrupted, ...(await observed()) };

			await driveToCompletion(
				() => currentServer().resumeCacheTeardown(),
				async () => (await teardownPending()) === undefined,
				2
			);

			return { interrupted, finished: await observed() };
		});

		expect({ interrupted, finished }).toStrictEqual({
			interrupted: {
				wasInterrupted: true,
				rows: paths.length,
				queued: [],
				edges: [otherCache],
				narinfos: 1
			},
			finished: {
				rows: 0,
				queued: [],
				edges: [otherCache],
				narinfos: 1
			}
		});
	});

	it('queues no purge when a private cache is removed', async () => {
		await useTestServer('teardown-private');
		const { token } = await bootstrap({ caches: [{ scope: buildsCache }] });
		await pushPath(token, buildMetadata('a'), { cache: buildsCache });

		const purges = await withoutAlarmArming(async () => {
			await runInDurableObject(currentServer(), (instance) => {
				instance.context.cacheRepository.setAccess(
					instance.context.cacheRepository.require(buildsCache),
					'private'
				);
			});
			await currentServer().runCacheTeardown(buildsCache, origin);
			await driveToCompletion(
				() => currentServer().resumeCacheTeardown(),
				async () => (await teardownPending()) === undefined,
				3
			);

			return queuedPurges();
		});

		expect({ purges, pending: await teardownPending() }).toStrictEqual({
			purges: [],
			pending: undefined
		});
	});

	it('writes the teardown cursor only when the claimed cache changes', async () => {
		await useTestServer('teardown-cursor');
		await bootstrap({
			caches: [{ scope: buildsCache }, { scope: otherCache }]
		});

		const result = await withoutAlarmArming(() =>
			runInDurableObject(currentServer(), async (instance, state) => {
				const cacheAdmin = cacheAdminOf(instance);
				const builds = instance.context.cacheRepository.require(buildsCache);
				const other = instance.context.cacheRepository.require(otherCache);
				const claimed = async (times: number) => {
					const scopes: (CacheScope | undefined)[] = [];

					for (let claim = 0; claim < times; claim += 1) {
						const teardown = await cacheAdmin.claimTeardown();
						scopes.push(teardown?.cache.scope);
					}

					return scopes;
				};

				await cacheAdmin.tearDownCache(builds, origin);
				const single = await keyValueWrites(state.storage, () => claimed(3));
				await cacheAdmin.tearDownCache(other, origin);
				const alternating = await keyValueWrites(state.storage, () =>
					claimed(3)
				);

				await state.storage.delete([
					teardownEntryKey(builds),
					teardownEntryKey(other)
				]);
				instance.context.db.delete(schema.cacheTeardowns).run();
				const drained = await keyValueWrites(state.storage, () => claimed(2));

				return {
					keys: {
						builds: teardownEntryKey(builds),
						other: teardownEntryKey(other)
					},
					single,
					alternating,
					drained
				};
			})
		);
		const { keys } = result;
		const cursor = 'maintenance:teardown-cursor';

		expect(result).toStrictEqual({
			keys,
			single: {
				value: [buildsCache, buildsCache, buildsCache],
				puts: [[cursor, keys.builds]],
				deletes: []
			},
			alternating: {
				value: [otherCache, buildsCache, otherCache],
				puts: [
					[cursor, keys.other],
					[cursor, keys.builds],
					[cursor, keys.other]
				],
				deletes: []
			},
			drained: {
				value: [undefined, undefined],
				puts: [],
				deletes: [[cursor]]
			}
		});
	});

	it('clears only the generations a chunk actually retired', async () => {
		await useTestServer('teardown-generations');
		const { token } = await bootstrap({
			caches: [{ scope: buildsCache }, { scope: otherCache }]
		});
		const path = buildMetadata('a');

		// A delete whose queued cleanup never flushed, then a recommit: the queue
		// holds two generations of the one path. A cap of one splits them across
		// drain chunks, so the first chunk's clear must remove only the generation
		// it retired; wiping the path's other row would drop the second
		// generation's edge retirement and credits on the floor.
		await pushPath(token, path, { cache: buildsCache });
		await queueUnflushedNarInfoDeletion({
			storePathHash: path.storePathHash,
			cache: buildsCache
		});
		await pushPath(token, path, { cache: buildsCache });

		await currentServer().runCacheTeardown(buildsCache, origin);

		await driveToCompletion(
			() => currentServer().resumeCacheTeardown(1),
			async () => (await teardownPending()) === undefined,
			3
		);

		const usage = await tenantUsageRow();

		expect({
			queued: await narInfoDeletionRows(),
			edges: await blobReferenceRows(),
			presence: await tenantBlobRows(),
			pending: await teardownPending(),
			object: await isNarInfoObjectPresent(path.storePathHash, buildsCache),
			usage: {
				bytes: usage?.bytes,
				narinfos: usage?.narinfos,
				blobs: usage?.blobs
			}
		}).toStrictEqual({
			queued: [],
			edges: [],
			presence: [],
			pending: undefined,
			object: false,
			usage: { bytes: 0, narinfos: 0, blobs: 0 }
		});
	});

	it('spares presence a sibling cache still references', async () => {
		await useTestServer('teardown-shared');
		const { token } = await bootstrap({
			caches: [{ scope: buildsCache }, { scope: otherCache }]
		});
		const torn = buildMetadata('a');
		const kept = buildMetadata('b');

		await pushPath(token, torn, { cache: buildsCache });
		await pushPath(token, kept, { cache: otherCache });

		const response = await authorisedFetch('/caches/builds?force=true', token, {
			method: 'DELETE'
		});
		const removed = cacheRemoveResponseSchema.parse(await response.json());

		await driveToCompletion(
			() => currentServer().resumeCacheTeardown(),
			async () => (await teardownPending()) === undefined,
			3
		);

		const usage = await tenantUsageRow();
		const presence = await tenantBlobRows();
		const edges = await blobReferenceRows();

		expect({
			status: response.status,
			removed,
			presence: presence.map((row) => row.fileSize),
			edges: edges.map((row) => ({
				cache: row.cache,
				storePathHash: row.storePathHash
			})),
			usage: {
				bytes: usage?.bytes,
				narinfos: usage?.narinfos,
				blobs: usage?.blobs
			}
		}).toStrictEqual({
			status: StatusCodes.OK,
			removed: { scope: buildsCache, removed: true, storePathsRemoved: 1 },
			presence: [narBytes.byteLength],
			edges: [{ cache: otherCache, storePathHash: kept.storePathHash }],
			usage: { bytes: narBytes.byteLength, narinfos: 1, blobs: 1 }
		});
	});

	it('removes a stale attestation list object on a replayed retirement', async () => {
		await useTestServer('teardown-attestation-list');
		const { token } = await bootstrap({
			caches: [{ scope: buildsCache }, { scope: otherCache }]
		});
		const path = buildMetadata('a');

		await pushPath(token, path, { cache: buildsCache });

		// The residue of a teardown chunk that crashed after removing the path's
		// attestation references but before re-rendering its list object. The
		// replayed retirement finds no reference rows, and must still remove the
		// object and stop it advertising deleted bundles.
		const listKey = attestationListObjectKey(
			fixtureTenant,
			path.storePathHash,
			buildsCache
		);

		await env.BLOBS.put(listKey, JSON.stringify({ attestations: [] }));

		const response = await authorisedFetch('/caches/builds?force=true', token, {
			method: 'DELETE'
		});

		await driveToCompletion(
			() => currentServer().resumeCacheTeardown(),
			async () => (await teardownPending()) === undefined,
			3
		);

		expect({
			status: response.status,
			listObject: (await env.BLOBS.head(listKey)) !== null
		}).toStrictEqual({
			status: StatusCodes.OK,
			listObject: false
		});
	});

	it('keeps a path recommitted above a queued retirement generation', async () => {
		await useTestServer('teardown-fence');
		const { token } = await bootstrap({
			caches: [{ scope: buildsCache }, { scope: otherCache }]
		});
		const path = buildMetadata('a');

		await pushPath(token, path);

		// Model the state a teardown leaves for one path: its row is gone and its
		// retirement is queued at the committed generation. The recommit then lands a
		// fresh row at a higher generation while that retirement is still queued.
		await queueUnflushedNarInfoDeletion({ storePathHash: path.storePathHash });
		await pushPath(token, path);

		const recommittedGeneration = await narInfoGeneration(path.storePathHash);

		const response = await authorisedFetch('/gc', token, { method: 'POST' });

		expect({
			status: response.status,
			recommittedGeneration,
			generation: await narInfoGeneration(path.storePathHash),
			object: await isNarInfoObjectPresent(path.storePathHash),
			queued: await narInfoDeletionRows()
		}).toStrictEqual({
			status: StatusCodes.OK,
			recommittedGeneration: 1,
			generation: 1,
			object: true,
			queued: []
		});
	});

	// The previous build keyed the marker by the cache's stored name. A
	// teardown that was in progress when this build was deployed must finish
	// under it.
	it('finishes a teardown whose marker the previous build keyed by name', async () => {
		await useTestServer('teardown-legacy-marker');
		const { token } = await bootstrap({
			caches: [{ scope: buildsCache, access: 'private' }]
		});
		const metadata = buildMetadata('a');

		await pushPath(token, metadata, { cache: buildsCache });
		await currentServer().runCacheTeardown(buildsCache, origin);
		await runInDurableObject(currentServer(), async (instance, state) => {
			const cache = instance.context.cacheRepository.lastDeleted(buildsCache);

			if (cache === undefined) {
				throw new Error('The teardown left no deleted identity');
			}

			await state.storage.delete(`${teardownEntryPrefix}${String(cache.id)}`);
			await state.storage.put(`${teardownEntryPrefix}private/builds`, origin);
		});

		const markers = (): Promise<string[]> =>
			runInDurableObject(currentServer(), async (_instance, state) => {
				const entries = await state.storage.list({
					prefix: teardownEntryPrefix
				});

				return entries.keys().toArray();
			});

		await driveToCompletion(
			() => currentServer().resumeCacheTeardown(),
			async () => {
				const remaining = await markers();

				return remaining.length === 0;
			},
			3
		);

		expect({
			markers: await markers(),
			object: await isNarInfoObjectPresent(metadata.storePathHash, buildsCache),
			queued: await narInfoDeletionRows()
		}).toStrictEqual({ markers: [], object: false, queued: [] });
	});
});
