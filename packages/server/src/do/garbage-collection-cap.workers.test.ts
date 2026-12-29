import { startCapture } from '@cupboard/logger/testing';
import {
	narInfoGenerationSchema,
	rootNameSchema,
	type StorePathHash
} from '@cupboard/nix-store/scalars';
import { StorePath } from '@cupboard/nix-store/store-path';
import { isoTimestamp, isoTimestampSchema } from '@cupboard/protocol/scalars';
import { type UploadPathMetadata } from '@cupboard/protocol/upload';
import { runInDurableObject } from 'cloudflare:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { type SQLiteColumn, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { StatusCodes } from 'http-status-codes';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { cacheIdSchema } from '../db/cache.ts';
import {
	cacheIdentities,
	garbageCollectionFrontier,
	garbageCollectionInputs,
	garbageCollectionMarks,
	garbageCollectionScans,
	garbageCollectionTenantRuns,
	narInfoDeletions,
	retentionRoots,
	retentionRootTargets,
	verificationCursor
} from '../db/schema.ts';
import {
	StoredBuildInputsInvalidError,
	StoredBuildInputsJsonMalformedError,
	StoredBuildInputsNotArrayError,
	StoredReferencesJsonMalformedError,
	StoredReferencesNotArrayError
} from '../errors.ts';
import {
	authorisedFetch,
	bootstrap,
	currentServer,
	defaultCache,
	driveToCompletion,
	namedCache,
	narBytes,
	narInfoGeneration,
	pushPath,
	putTestCache,
	resetTestServer,
	resolvedCache,
	runAlarmPass,
	setRoot,
	syntheticNarHash,
	syntheticStorePathHash,
	underOneUnitOfWork,
	uploadMetadata,
	useTestServer,
	withoutAlarmArming
} from '../test-support.ts';

import { chunk } from './bulk.ts';
import { teardownEntryPrefix } from './cache-admin-service.ts';
import type { ServerContext } from './context.ts';
import { maxNarInfoDeletionsFlushedPerRun } from './deletion-queue-service.ts';
import {
	collectionState,
	insertNarInfo,
	insertRoot
} from './garbage-collection.test-support.ts';
import { phaseStepSize } from './garbage-collection-service.ts';
import { withRowBudget } from './row-budget.ts';
import { gcContinuationKey } from './server.ts';

const repeated = (character: string): string => character.repeat(32);
const tenantWideContinuation = { scope: 'tenant' };
const updateReferences =
	'UPDATE narinfo SET references_json = ? WHERE cache_id = ? AND store_path_hash = ?';
const updateBuildInputs =
	'UPDATE narinfo SET build_inputs_json = ? WHERE cache_id = ? AND store_path_hash = ?';

async function continuation(): Promise<unknown> {
	return runInDurableObject(currentServer(), (_instance, state) =>
		state.storage.get(gcContinuationKey)
	);
}

async function seedNarInfoDeletions(count: number): Promise<void> {
	const createdAt = isoTimestamp(new Date());

	await runInDurableObject(currentServer(), (instance, state) => {
		const cache = resolvedCache(instance.context);
		const rows = Array.from({ length: count }, (_unused, index) => ({
			cacheId: cache.id,
			storePathHash: syntheticStorePathHash(index),
			narHash: syntheticNarHash(index),
			generation: narInfoGenerationSchema.parse(1),
			createdAt
		}));
		const database = drizzle(state.storage, { schema: { narInfoDeletions } });

		for (const batch of chunk(rows, 14)) {
			database.insert(narInfoDeletions).values(batch).run();
		}
	});
}

async function fireAlarm(): Promise<void> {
	// The test pool does not deliver alarms predictably, so invoke the same handler
	// directly.
	await runInDurableObject(currentServer(), (instance) =>
		underOneUnitOfWork(() => runAlarmPass(instance))
	);
}

/**
Runs collection passes one unit of work at a time and holds the continuation
they arm.

The runtime can deliver an alarm it has already queued, and deleting the
alarm does not cancel that delivery. A delivery would advance the walk under
the alarm's own budget instead of the one these tests set. Each driven pass
therefore removes the continuation, so a stray delivery finds no work and
returns without advancing the walk. `restore` puts the continuation back so
the alarms resume the remaining work.
*/
class DrivenCollection {
	private continuation: unknown;

	get isContinuationArmed(): boolean {
		return this.continuation !== undefined;
	}

	reset(): void {
		this.continuation = undefined;
	}

	async collectOneUnitOfWork(): Promise<void> {
		await this.collectUnderRowBudget(1);
	}

	async collectUnderRowBudget(rows: number): Promise<void> {
		await runInDurableObject(currentServer(), async (instance, state) => {
			await withRowBudget(() => instance.runGarbageCollection(), rows);
			await this.takeContinuation(state.storage);
		});
	}

	/**
	Removes the continuation and the alarm that a pass armed, and keeps the
	continuation for `restore`. Run it inside the same `runInDurableObject`
	callback as the pass, straight after the pass, with no D1, R2 or `fetch`
	await in between. Workerd can deliver the alarm at such an await, so the
	alarm could then run between the pass and this method.
	*/
	async takeContinuation(storage: DurableObjectStorage): Promise<void> {
		this.continuation = await storage.get(gcContinuationKey);
		await storage.delete(gcContinuationKey);
		await storage.deleteAlarm();
	}

	async restore(): Promise<void> {
		const { continuation } = this;

		await runInDurableObject(currentServer(), async (_instance, state) => {
			if (continuation !== undefined) {
				await state.storage.put(gcContinuationKey, continuation);
			}
		});
	}
}

const driven = new DrivenCollection();

async function seedExpiredRefreshFamily(memberCount: number): Promise<void> {
	await runInDurableObject(currentServer(), (_instance, state) => {
		const activeGeneration = memberCount - 1;
		state.storage.sql.exec(
			"INSERT INTO refresh_session_family (id, active_member_id, generation, created_at, expires_at) VALUES ('expired-family', 'expired-active', ?, '2019-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z')",
			activeGeneration
		);
		state.storage.sql.exec(
			`WITH digits(digit) AS (VALUES (0), (1), (2), (3), (4), (5), (6), (7), (8), (9)),
			 generations(value) AS (
			   SELECT ones.digit + tens.digit * 10 + hundreds.digit * 100 + thousands.digit * 1000
			   FROM digits AS ones
			   CROSS JOIN digits AS tens
			   CROSS JOIN digits AS hundreds
			   CROSS JOIN digits AS thousands
			 )
			 INSERT INTO refresh_session_member (id, family_id, generation, credential_hash, created_at)
			 SELECT CASE WHEN value = ? THEN 'expired-active' ELSE printf('expired-spent-%d', value) END,
			        'expired-family', value, lower(hex(randomblob(32))), '2019-01-01T00:00:00.000Z'
			 FROM generations
			 WHERE value < ?`,
			activeGeneration,
			memberCount
		);
	});
}

async function refreshFamilyCounts(): Promise<{
	readonly families: number;
	readonly members: number;
}> {
	return runInDurableObject(currentServer(), (_instance, state) => ({
		families:
			state.storage.sql
				.exec<{ count: number }>(
					'SELECT count(*) AS count FROM refresh_session_family'
				)
				.toArray()[0]?.count ?? 0,
		members:
			state.storage.sql
				.exec<{ count: number }>(
					'SELECT count(*) AS count FROM refresh_session_member'
				)
				.toArray()[0]?.count ?? 0
	}));
}

// A pass under a one-row budget advances the walk by one step (seeding roots,
// marking a page of paths and queuing their references, walking a step of the
// references of a path that has too many for one step, or collecting paths) or
// completes one scan phase, and one alarm runs one such pass. These fixtures
// hold at most three paths, so sixteen passes is ample. The bound is reached
// only when the walk has wedged; the assertions after the loop then fail, and
// their output shows the state it reached.
const maxDrivenPasses = 16;

async function drainContinuation(): Promise<void> {
	await driveToCompletion(
		fireAlarm,
		async () => (await continuation()) === undefined,
		maxDrivenPasses
	);
}

// A root that has already expired, with one target, so the expiry phase has
// exactly one unit of work to do.
async function seedExpiredRoot(target: UploadPathMetadata): Promise<void> {
	const name = rootNameSchema.parse('expired');
	const expiresAt = isoTimestamp(new Date(Date.now() - 1000));

	await runInDurableObject(currentServer(), (instance) => {
		const cache = resolvedCache(instance.context);

		instance.context.db
			.insert(retentionRoots)
			.values({
				cacheId: cache.id,
				name,
				expiresAt,
				createdAt: expiresAt,
				updatedAt: expiresAt
			})
			.run();
		instance.context.db
			.insert(retentionRootTargets)
			.values({
				cacheId: cache.id,
				rootName: name,
				storePathHash: target.storePathHash,
				storePath: target.storePath
			})
			.run();
	});
}

async function queueFrontier(storePathHash: StorePathHash): Promise<void> {
	await runInDurableObject(currentServer(), (instance) => {
		instance.context.db
			.insert(garbageCollectionFrontier)
			.values({ cacheId: resolvedCache(instance.context).id, storePathHash })
			.onConflictDoNothing()
			.run();
	});
}

async function retentionRootCounts(): Promise<{
	readonly roots: number;
	readonly targets: number;
}> {
	return runInDurableObject(currentServer(), (instance) => ({
		roots: instance.context.db.select().from(retentionRoots).all().length,
		targets: instance.context.db.select().from(retentionRootTargets).all()
			.length
	}));
}

interface ScanProgress {
	readonly phase: string;
	readonly cursor: string;
	readonly frontier: number;
	readonly marks: number;
}

function scanProgress(
	context: ServerContext,
	state: DurableObjectState
): ScanProgress | undefined {
	const cache = resolvedCache(context);
	const scan = state.storage.sql
		.exec<{ phase: string; cursor: string }>(
			`SELECT phase, cursor
			 FROM garbage_collection_scan
			 WHERE cache_id = ?`,
			cache.id
		)
		.toArray()[0];

	if (scan === undefined) {
		return undefined;
	}

	const count = (table: string): number =>
		state.storage.sql
			.exec<{ count: number }>(
				`SELECT count(*) AS count FROM ${table} WHERE cache_id = ?`,
				cache.id
			)
			.toArray()[0]?.count ?? 0;

	return {
		...scan,
		frontier: count('garbage_collection_frontier'),
		marks: count('garbage_collection_mark')
	};
}

async function currentScanProgress(): Promise<ScanProgress | undefined> {
	return runInDurableObject(currentServer(), (instance, state) =>
		scanProgress(instance.context, state)
	);
}

// Runs unit-budget passes until the scan reaches the state a test acts on.
async function driveScanTo(
	hasReached: (progress: ScanProgress | undefined) => boolean
): Promise<void> {
	await driveToCompletion(
		() => driven.collectOneUnitOfWork(),
		async () => hasReached(await currentScanProgress()),
		maxDrivenPasses
	);
}

// Where the mark phase has reached in one path's references, with the number of
// paths waiting behind it.
async function referenceWalk(): Promise<unknown> {
	return runInDurableObject(currentServer(), (instance, state) => {
		const cache = resolvedCache(instance.context);
		const scan = state.storage.sql
			.exec<{
				phase: string;
				markStorePathHash: string | null;
				referenceCursor: number;
			}>(
				`SELECT phase,
				        mark_store_path_hash AS markStorePathHash,
				        reference_cursor AS referenceCursor
				 FROM garbage_collection_scan
				 WHERE cache_id = ?`,
				cache.id
			)
			.toArray()[0];
		const frontier = state.storage.sql
			.exec<{ count: number }>(
				`SELECT count(*) AS count
				 FROM garbage_collection_frontier
				 WHERE cache_id = ?`,
				cache.id
			)
			.toArray()[0]?.count;

		return {
			scan:
				scan === undefined
					? undefined
					: {
							...scan,
							// The column is SQL NULL while no path is being walked.
							markStorePathHash: scan.markStorePathHash ?? undefined
						},
			frontier
		};
	});
}

// The collection state of a cache whose scan has completed. Parsing it checks
// that `scanCompletedAt` is a timestamp without comparing it with the clock.
const completedCollectionSchema = z.object({
	narInfos: z.array(z.string()),
	roots: z.array(z.string()),
	inputs: z.object({
		inputsChanged: z.boolean(),
		scanCompletedAt: isoTimestampSchema
	})
});
const walkPositionWrite =
	'update "garbage_collection_scan" set "mark_store_path_hash"';

// A root keeps a parent, which references a child, which references a
// grandchild. The child's build inputs are malformed JSON, so the step that
// walks the child's edges throws after the pass has marked the child.
async function seedMalformedChild(): Promise<{
	readonly parent: StorePathHash;
	readonly child: StorePathHash;
	readonly grandchild: StorePathHash;
}> {
	const parent = syntheticStorePathHash(80_001);
	const child = syntheticStorePathHash(80_002);
	const grandchild = syntheticStorePathHash(80_003);
	const unretained = syntheticStorePathHash(80_004);

	await runInDurableObject(currentServer(), (instance, state) => {
		insertNarInfo(instance.context, parent, 80_001, {
			edges: { references: [child] }
		});
		insertNarInfo(instance.context, child, 80_002, {
			edges: { references: [grandchild] }
		});
		insertNarInfo(instance.context, grandchild, 80_003);
		insertNarInfo(instance.context, unretained, 80_004);
		insertRoot(instance.context, { name: 'channel', target: parent });
		state.storage.sql.exec(
			updateBuildInputs,
			'{',
			resolvedCache(instance.context).id,
			child
		);
	});

	return { parent, child, grandchild };
}

// The failed pass arms its continuation and an alarm that is already due.
// `driven.restore` puts the continuation back for the rest of the collection.
async function garbageCollectionRejection(): Promise<unknown> {
	return runInDurableObject(currentServer(), async (instance, state) => {
		try {
			await instance.runGarbageCollection();
		} catch (error) {
			return error;
		} finally {
			await driven.takeContinuation(state.storage);
		}

		return;
	});
}

describe('garbage collection cap', () => {
	beforeEach(async () => {
		driven.reset();
		await resetTestServer();
	});

	it('caps each collection and drains the remainder across alarm firings', async () => {
		await useTestServer('gc-cap');
		const { token } = await bootstrap();

		const kept = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('a'),
			name: 'kept'
		});
		const first = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('b'),
			name: 'first'
		});
		const second = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('c'),
			name: 'second'
		});

		await pushPath(token, kept);
		await pushPath(token, first);
		await pushPath(token, second);

		await setRoot(token, { name: 'channel', targets: [kept.storePath] });

		const collectableRemaining = async (): Promise<number> => {
			const generations = await Promise.all([
				narInfoGeneration(first.storePathHash),
				narInfoGeneration(second.storePathHash)
			]);

			return generations.filter((generation) => generation !== undefined)
				.length;
		};

		expect(await collectableRemaining()).toBe(2);

		await driven.collectOneUnitOfWork();
		await driven.restore();

		await drainContinuation();

		expect({
			collectable: await collectableRemaining(),
			continuation: await continuation()
		}).toStrictEqual({ collectable: 0, continuation: undefined });

		expect(await narInfoGeneration(kept.storePathHash)).not.toBeUndefined();
	});

	it('starts a tenant collection at the lowest cache identity', async () => {
		await useTestServer('gc-cache-order');
		const { token } = await bootstrap();

		// Create the caches in reverse name order so their identity order differs.
		await putTestCache(token, namedCache('zebra'));
		await putTestCache(token, namedCache('alpha'));

		await pushPath(
			token,
			uploadMetadata({
				fileSize: narBytes.byteLength,
				storePathHash: repeated('d'),
				name: 'zebra-path'
			}),
			{ cache: namedCache('zebra') }
		);
		await pushPath(
			token,
			uploadMetadata({
				fileSize: narBytes.byteLength,
				storePathHash: repeated('f'),
				name: 'alpha-path'
			}),
			{ cache: namedCache('alpha') }
		);

		// The default cache sorts first in both orders and would hide the mismatch.
		// The tenant sweep visits the caches that have an input row, so delete the
		// default cache's row with its identity.
		await runInDurableObject(currentServer(), (_instance, state) => {
			const database = drizzle(state.storage, {
				schema: { cacheIdentities, garbageCollectionInputs }
			});
			const removed = database
				.delete(cacheIdentities)
				.where(eq(cacheIdentities.kind, 'default'))
				.returning({ id: cacheIdentities.id })
				.all();

			for (const { id } of removed) {
				database
					.delete(garbageCollectionInputs)
					.where(eq(garbageCollectionInputs.cacheId, id))
					.run();
			}
		});

		await driven.collectOneUnitOfWork();

		const observed = await runInDurableObject(
			currentServer(),
			(_instance, state) => {
				const database = drizzle(state.storage, {
					schema: { cacheIdentities, garbageCollectionTenantRuns }
				});

				return {
					identities: database
						.select({
							id: cacheIdentities.id,
							name: cacheIdentities.name
						})
						.from(cacheIdentities)
						.orderBy(cacheIdentities.id)
						.all(),
					startedAt: database
						.select({ cacheId: garbageCollectionTenantRuns.cacheId })
						.from(garbageCollectionTenantRuns)
						.get()?.cacheId
				};
			}
		);

		await driven.restore();

		expect(observed).toStrictEqual({
			identities: [
				{ id: 2, name: 'zebra' },
				{ id: 3, name: 'alpha' }
			],
			startedAt: 2
		});
	});

	it('spends one budget across the refresh-family and collection phases', async () => {
		await useTestServer('gc-refresh-and-path-cap');
		const { token } = await bootstrap();
		const kept = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('a'),
			name: 'kept'
		});
		const collectable = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('b'),
			name: 'collectable'
		});

		await pushPath(token, kept);
		await pushPath(token, collectable);
		await setRoot(token, { name: 'channel', targets: [kept.storePath] });
		await seedExpiredRefreshFamily(phaseStepSize + 1);

		const firstPass = await runInDurableObject(
			currentServer(),
			async (instance, state) => {
				await underOneUnitOfWork(() => instance.runGarbageCollection());
				const progress = scanProgress(instance.context, state);
				const refresh = {
					families:
						state.storage.sql
							.exec<{ count: number }>(
								'SELECT count(*) AS count FROM refresh_session_family'
							)
							.toArray()[0]?.count ?? 0,
					members:
						state.storage.sql
							.exec<{ count: number }>(
								'SELECT count(*) AS count FROM refresh_session_member'
							)
							.toArray()[0]?.count ?? 0
				};
				const pending = await state.storage.get(gcContinuationKey);
				await state.storage.deleteAlarm();

				return { progress, refresh, continuation: pending };
			}
		);
		// The refresh-family phase spends the budget on its first step of members
		// and leaves the rest, so the collection phases that follow advance by a
		// single step: the scan completes the expiry phase, which has no expired
		// root to read, and stops there.
		expect(firstPass).toStrictEqual({
			progress: {
				phase: 'expire-grace',
				cursor: '',
				frontier: 0,
				marks: 0
			},
			refresh: { families: 1, members: 1 },
			continuation: [tenantWideContinuation]
		});

		await drainContinuation();
		const keptGeneration = await narInfoGeneration(kept.storePathHash);

		expect(typeof keptGeneration).toBe('number');

		expect({
			collectable: await narInfoGeneration(collectable.storePathHash),
			kept: keptGeneration,
			refresh: await refreshFamilyCounts(),
			continuation: await continuation()
		}).toStrictEqual({
			collectable: undefined,
			kept: keptGeneration,
			refresh: { families: 0, members: 0 },
			continuation: undefined
		});
	});

	it('expires a root in a pass whose budget was already spent', async () => {
		await useTestServer('gc-spent-budget');
		const { token } = await bootstrap();
		const expiring = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('a'),
			name: 'expiring'
		});

		await pushPath(token, expiring);
		await seedExpiredRoot(expiring);

		const seeded = await retentionRootCounts();

		// The work that precedes collection in this pass spends the budget, so the
		// expiry phase becomes due with nothing left to spend. The pass consults
		// the budget after a step and not before one, so the phase still runs a
		// whole step and expires the root.
		await driven.collectOneUnitOfWork();

		expect({ seeded, expired: await retentionRootCounts() }).toStrictEqual({
			seeded: { roots: 1, targets: 1 },
			expired: { roots: 0, targets: 0 }
		});
	});

	it('continues a reachability walk instead of rescanning its roots', async () => {
		await useTestServer('gc-bounded-mark');
		const { token } = await bootstrap();
		const child = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('b'),
			name: 'child',
			references: []
		});
		const parent = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('a'),
			name: 'parent',
			references: [StorePath.basename(child.storePath)]
		});
		const collectable = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('c'),
			name: 'collectable',
			references: []
		});

		await pushPath(token, child);
		await pushPath(token, parent);
		await pushPath(token, collectable);
		await setRoot(token, { name: 'channel', targets: [parent.storePath] });

		// Drive to the unit that ends the seed phases. The walk continues from
		// there: the next unit marks the root's own path and queues the path's one
		// reference, and the unit after that marks the reference.
		await driveScanTo((scan) => scan?.phase === 'mark');
		const seeded = await currentScanProgress();

		await driven.collectOneUnitOfWork();
		const parentMarked = await currentScanProgress();

		await driven.collectOneUnitOfWork();
		const closureMarked = await currentScanProgress();
		const progress = { seeded, parentMarked, closureMarked };

		expect(progress).toStrictEqual({
			seeded: {
				phase: 'mark',
				cursor: '',
				frontier: 1,
				marks: 0
			},
			parentMarked: {
				phase: 'mark',
				cursor: '',
				frontier: 1,
				marks: 1
			},
			closureMarked: {
				phase: 'mark',
				cursor: '',
				frontier: 0,
				marks: 2
			}
		});

		await driven.restore();

		await drainContinuation();

		expect(await continuation()).toBeUndefined();

		const generations = {
			parent: await narInfoGeneration(parent.storePathHash),
			child: await narInfoGeneration(child.storePathHash),
			collectable: await narInfoGeneration(collectable.storePathHash)
		};

		expect(typeof generations.parent).toBe('number');
		expect(typeof generations.child).toBe('number');
		expect(generations.collectable).toBeUndefined();
	});

	it('returns to marking when a path is queued during the collect phase', async () => {
		await useTestServer('gc-collect-requeue');
		const { token } = await bootstrap();
		const child = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('c'),
			name: 'child',
			references: []
		});
		const parent = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('b'),
			name: 'parent',
			references: [StorePath.basename(child.storePath)]
		});
		const rooted = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('a'),
			name: 'rooted',
			references: []
		});

		await pushPath(token, child);
		await pushPath(token, parent);
		await pushPath(token, rooted);
		await setRoot(token, { name: 'channel', targets: [rooted.storePath] });

		const generations = async (): Promise<
			Record<string, number | undefined>
		> => ({
			rooted: await narInfoGeneration(rooted.storePathHash),
			parent: await narInfoGeneration(parent.storePathHash),
			child: await narInfoGeneration(child.storePathHash)
		});
		const pushed = await generations();

		// Park the continuation with the scan about to collect, so the queued path
		// arrives after the mark phase finished and before anything is deleted.
		await driveScanTo((scan) => scan?.phase === 'collect');
		const collecting = await currentScanProgress();

		await queueFrontier(parent.storePathHash);

		await driven.collectOneUnitOfWork();
		const requeued = await currentScanProgress();

		await driven.restore();
		await drainContinuation();

		expect({
			collecting,
			requeued,
			scan: await currentScanProgress(),
			continuation: await continuation(),
			stored: await generations()
		}).toStrictEqual({
			collecting: {
				phase: 'collect',
				cursor: '',
				frontier: 0,
				marks: 1
			},
			requeued: {
				phase: 'mark',
				cursor: '',
				frontier: 1,
				marks: 1
			},
			scan: undefined,
			continuation: undefined,
			stored: pushed
		});
	});

	it('continues an in-progress walk and marks a target attached between chunks', async () => {
		await useTestServer('gc-bounded-mutation');
		const { token } = await bootstrap();
		const kept = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('a'),
			name: 'kept',
			references: []
		});
		const newlyRetained = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('c'),
			name: 'newly-retained',
			references: []
		});

		await pushPath(token, kept);
		await pushPath(token, newlyRetained);
		await setRoot(token, { name: 'channel', targets: [kept.storePath] });

		await driveScanTo((scan) => scan?.phase === 'mark' && scan.marks === 1);
		const initial = await currentScanProgress();

		expect(driven.isContinuationArmed).toBe(true);

		await setRoot(token, {
			name: 'channel',
			targets: [kept.storePath, newlyRetained.storePath]
		});

		// The write moves the marked target into the root's new incarnation,
		// which fires no barrier, and inserts the new target, which the barrier
		// queues. Observe the scan once the queue contains it.
		await driveScanTo((scan) => scan?.frontier === 1);
		const attached = await currentScanProgress();

		expect(driven.isContinuationArmed).toBe(true);

		expect({ initial, attached }).toStrictEqual({
			initial: {
				phase: 'mark',
				cursor: '',
				frontier: 0,
				marks: 1
			},
			attached: {
				phase: 'mark',
				cursor: '',
				frontier: 1,
				marks: 1
			}
		});

		await driven.restore();

		await drainContinuation();

		expect({
			continuation: await continuation(),
			scan: await currentScanProgress(),
			kept: await narInfoGeneration(kept.storePathHash),
			newlyRetained: await narInfoGeneration(newlyRetained.storePathHash)
		}).toStrictEqual({
			continuation: undefined,
			scan: undefined,
			kept: 0,
			newlyRetained: 0
		});
	});

	it('completes a scan while a commit lands after every invocation', async () => {
		await useTestServer('gc-sustained-commits');
		const { token } = await bootstrap();
		const chainLength = 300;
		const chainPath = (index: number): StorePathHash =>
			syntheticStorePathHash(1000 + index);
		const collectable = syntheticStorePathHash(5000);

		await runInDurableObject(currentServer(), (instance) => {
			for (let index = 0; index < chainLength; index += 1) {
				insertNarInfo(instance.context, chainPath(index), 1000 + index, {
					scope: defaultCache(),
					edges: {
						references: index + 1 < chainLength ? [chainPath(index + 1)] : []
					}
				});
			}

			insertNarInfo(instance.context, collectable, 5000);
			insertRoot(instance.context, { name: 'channel', target: chainPath(0) });
		});

		let committed = 0;
		const hasCollectablePath = async (): Promise<boolean> =>
			(await narInfoGeneration(collectable)) !== undefined;

		// The barrier queues each committed path, which costs the scan a mark
		// step. A pass of `passRows` rows marks fewer than `chainLength` paths,
		// so the scan needs several passes, and a commit follows every pass. The
		// scan has to reach the mark phase first, because a pass with this budget
		// would otherwise decide the whole cache in memory.
		const passRows = 2000;

		await driveScanTo((scan) => scan?.phase === 'mark');

		await withoutAlarmArming(() =>
			driveToCompletion(
				async () => {
					await driven.collectUnderRowBudget(passRows);
					await pushPath(
						token,
						uploadMetadata({
							fileSize: narBytes.byteLength,
							storePathHash: syntheticStorePathHash(committed),
							name: `committed-${String(committed)}`,
							references: []
						})
					);
					committed += 1;
				},
				async () => !(await hasCollectablePath()),
				maxDrivenPasses
			)
		);

		expect({
			isCommittedAcrossPasses: committed > 1,
			collectable: await narInfoGeneration(collectable),
			chainEnd: await narInfoGeneration(chainPath(chainLength - 1))
		}).toStrictEqual({
			isCommittedAcrossPasses: true,
			collectable: undefined,
			chainEnd: 0
		});
	});

	it('pages one high-fanout path across bounded mark chunks', async () => {
		await useTestServer('gc-bounded-references');
		const { token } = await bootstrap();
		const references = Array.from(
			{ length: phaseStepSize + 5 },
			(_unused, index) => `${syntheticStorePathHash(index)}-reference`
		);
		const parent = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('a'),
			name: 'parent',
			references
		});

		await pushPath(token, parent);
		await setRoot(token, { name: 'channel', targets: [parent.storePath] });

		// Drive to the unit that marks the path itself, which leaves the walk about
		// to read its references. The path holds more of them than one step walks,
		// so the step records how far it reached and the next resumes from there.
		await driveScanTo(
			(scan) =>
				scan?.phase === 'mark' && scan.marks === 1 && scan.frontier === 0
		);

		await driven.collectOneUnitOfWork();
		const firstStep = await referenceWalk();

		await driven.collectOneUnitOfWork();
		const secondStep = await referenceWalk();

		expect({ firstStep, secondStep }).toStrictEqual({
			firstStep: {
				scan: {
					phase: 'mark',
					markStorePathHash: parent.storePathHash,
					referenceCursor: phaseStepSize - 1
				},
				frontier: phaseStepSize
			},
			// The remaining references fit in one step, so the walk finishes the path
			// and releases its cursor.
			secondStep: {
				scan: {
					phase: 'mark',
					markStorePathHash: undefined,
					referenceCursor: -1
				},
				frontier: phaseStepSize + 5
			}
		});
	});

	it('pages the references and build inputs of one path as one sequence', async () => {
		await useTestServer('gc-bounded-build-inputs');
		await bootstrap();
		const parent = syntheticStorePathHash(10_000);
		const references = Array.from({ length: 5 }, (_unused, index) =>
			syntheticStorePathHash(1000 + index)
		);
		const buildInputs = Array.from(
			{ length: phaseStepSize },
			(_unused, index) => syntheticStorePathHash(index)
		);

		await runInDurableObject(currentServer(), (instance) => {
			insertNarInfo(instance.context, parent, 10_000, {
				scope: defaultCache(),
				edges: {
					references,
					buildInputs
				}
			});
			insertRoot(instance.context, { name: 'channel', target: parent });

			for (const [index, input] of buildInputs.entries()) {
				insertNarInfo(instance.context, input, index);
			}
		});

		// The references are absent and the build inputs are present. The first
		// step walks the five references and the first build inputs, and the
		// second step walks the build inputs that remain.
		await driveScanTo(
			(scan) =>
				scan?.phase === 'mark' && scan.marks === 1 && scan.frontier === 0
		);

		await driven.collectOneUnitOfWork();
		const firstStep = await referenceWalk();

		await driven.collectOneUnitOfWork();
		const secondStep = await referenceWalk();

		await driven.restore();
		await drainContinuation();

		expect({
			firstStep,
			secondStep,
			collection: await runInDurableObject(currentServer(), (instance) =>
				collectionState(instance.context)
			)
		}).toStrictEqual({
			firstStep: {
				scan: {
					phase: 'mark',
					markStorePathHash: parent,
					referenceCursor: phaseStepSize - 1
				},
				frontier: phaseStepSize
			},
			secondStep: {
				scan: {
					phase: 'mark',
					markStorePathHash: undefined,
					referenceCursor: -1
				},
				frontier: phaseStepSize + 5
			},
			collection: {
				narInfos: [...buildInputs, parent],
				roots: ['channel'],
				inputs: {
					inputsChanged: false,
					scanCompletedAt: isoTimestamp(new Date())
				}
			}
		});
	});

	it.each([
		{
			kind: 'malformed JSON',
			edges: 'references',
			server: 'gc-invalid-json',
			update: updateReferences,
			stored: '{',
			error: StoredReferencesJsonMalformedError
		},
		{
			kind: 'a non-array container',
			edges: 'references',
			server: 'gc-invalid-container',
			update: updateReferences,
			stored: JSON.stringify({ reference: `${repeated('b')}-child` }),
			error: StoredReferencesNotArrayError
		},
		{
			kind: 'malformed JSON',
			edges: 'build inputs',
			server: 'gc-invalid-build-inputs-json',
			update: updateBuildInputs,
			stored: '{',
			error: StoredBuildInputsJsonMalformedError
		},
		{
			kind: 'a non-array container',
			edges: 'build inputs',
			server: 'gc-invalid-build-inputs-container',
			update: updateBuildInputs,
			stored: JSON.stringify({ input: `${repeated('b')}-child` }),
			error: StoredBuildInputsNotArrayError
		},
		{
			kind: 'an entry that is not a store path basename',
			edges: 'build inputs',
			server: 'gc-invalid-build-input-entry',
			update: updateBuildInputs,
			stored: JSON.stringify(['not-a-path']),
			error: StoredBuildInputsInvalidError
		}
	])(
		'reports $kind as invalid stored $edges',
		async ({ server, update, stored, error: ErrorClass }) => {
			await useTestServer(server);
			const { token } = await bootstrap();
			const parent = uploadMetadata({
				fileSize: narBytes.byteLength,
				storePathHash: repeated('a'),
				name: 'parent',
				references: []
			});

			await pushPath(token, parent);
			await setRoot(token, { name: 'channel', targets: [parent.storePath] });

			let rejection: unknown;

			try {
				await runInDurableObject(currentServer(), async (instance, state) => {
					const cache = resolvedCache(instance.context);

					state.storage.sql.exec(
						update,
						stored,
						cache.id,
						parent.storePathHash
					);

					await instance.runGarbageCollection();
				});
			} catch (error) {
				rejection = error;
			}

			expect({
				isExpectedError: rejection instanceof ErrorClass,
				storePathHash:
					rejection instanceof ErrorClass ? rejection.storePathHash : undefined
			}).toStrictEqual({
				isExpectedError: true,
				storePathHash: parent.storePathHash
			});
		}
	);

	it('resumes the walk of a path whose step threw after the pass marked it', async () => {
		await useTestServer('gc-interrupted-mark-step');
		await bootstrap();
		const { parent, child, grandchild } = await seedMalformedChild();
		const rejection = await garbageCollectionRejection();
		const interrupted = await referenceWalk();

		await runInDurableObject(currentServer(), (instance, state) => {
			state.storage.sql.exec(
				updateBuildInputs,
				JSON.stringify([]),
				resolvedCache(instance.context).id,
				child
			);
		});
		await driven.restore();
		await drainContinuation();
		const { inputs, ...collection } = completedCollectionSchema.parse(
			await runInDurableObject(currentServer(), (instance) =>
				collectionState(instance.context)
			)
		);

		expect({
			failedPath:
				rejection instanceof StoredBuildInputsJsonMalformedError
					? rejection.storePathHash
					: undefined,
			interrupted,
			collection,
			inputsChanged: inputs.inputsChanged
		}).toStrictEqual({
			failedPath: child,
			interrupted: {
				scan: { phase: 'mark', markStorePathHash: child, referenceCursor: -1 },
				frontier: 0
			},
			collection: {
				narInfos: [parent, child, grandchild],
				roots: ['channel']
			},
			inputsChanged: false
		});
	});

	it('keeps the paths of a step that threw when the walk position cannot be written', async () => {
		await useTestServer('gc-interrupted-mark-write');
		await bootstrap();
		const { parent, child, grandchild } = await seedMalformedChild();
		const capture = startCapture();
		let rejection: unknown;

		try {
			rejection = await runInDurableObject(
				currentServer(),
				async (instance, state) => {
					const { sql } = state.storage;
					const exec = sql.exec.bind(sql);
					const refusal = vi
						.spyOn(sql, 'exec')
						.mockImplementation((query: string, ...bindings: unknown[]) => {
							if (query.startsWith(walkPositionWrite)) {
								throw new Error('walk position write refused');
							}

							return exec(query, ...bindings);
						});

					try {
						await instance.runGarbageCollection();
					} catch (error) {
						return error;
					} finally {
						refusal.mockRestore();
						// The failed pass arms its continuation and an alarm that is
						// already due. An alarm pass that ran before `referenceWalk`
						// would repeat the step and write the position.
						await driven.takeContinuation(state.storage);
					}

					return;
				}
			);
		} finally {
			capture.stop();
		}

		const interrupted = await referenceWalk();

		await runInDurableObject(currentServer(), (instance, state) => {
			state.storage.sql.exec(
				updateBuildInputs,
				JSON.stringify([]),
				resolvedCache(instance.context).id,
				child
			);
		});
		await driven.restore();
		await drainContinuation();
		const { inputs, ...collection } = completedCollectionSchema.parse(
			await runInDurableObject(currentServer(), (instance) =>
				collectionState(instance.context)
			)
		);

		expect({
			failedPath:
				rejection instanceof StoredBuildInputsJsonMalformedError
					? rejection.storePathHash
					: undefined,
			writeFailures: capture.logs
				.filter((entry) => entry.message === 'mark walk position write failed')
				.map((entry) => entry.level),
			interrupted,
			collection,
			inputsChanged: inputs.inputsChanged
		}).toStrictEqual({
			failedPath: child,
			writeFailures: ['warning'],
			interrupted: {
				scan: {
					phase: 'mark',
					markStorePathHash: undefined,
					referenceCursor: -1
				},
				frontier: 1
			},
			collection: {
				narInfos: [parent, child, grandchild],
				roots: ['channel']
			},
			inputsChanged: false
		});
	});

	it('keeps a referenced child when mark lookup fails during a batched frontier page', async () => {
		await useTestServer('gc-frontier-page-lookup-failure');
		await bootstrap();
		const parent = syntheticStorePathHash(81_001);
		const child = syntheticStorePathHash(81_002);
		const unretained = syntheticStorePathHash(81_003);

		await runInDurableObject(currentServer(), (instance, state) => {
			insertNarInfo(instance.context, parent, 81_001, {
				edges: { references: [child] }
			});
			insertNarInfo(instance.context, child, 81_002);
			insertNarInfo(instance.context, unretained, 81_003);
			insertRoot(instance.context, { name: 'channel', target: parent });
			const cacheId = resolvedCache(instance.context).id;

			state.storage.sql.exec(
				'INSERT INTO garbage_collection_scan (cache_id, phase, cursor, present_seed_hash) VALUES (?, ?, ?, ?)',
				cacheId,
				'mark',
				'',
				parent
			);
			state.storage.sql.exec(
				'INSERT INTO garbage_collection_frontier (cache_id, store_path_hash) VALUES (?, ?)',
				cacheId,
				parent
			);
			state.storage.sql.exec(
				'UPDATE garbage_collection_input SET inputs_changed = 0 WHERE cache_id = ?',
				cacheId
			);
		});

		const rejection = await runInDurableObject(
			currentServer(),
			async (instance, state) => {
				const { sql } = state.storage;
				const exec = sql.exec.bind(sql);
				let hasFailed = false;
				const refusal = vi
					.spyOn(sql, 'exec')
					.mockImplementation((query: string, ...bindings: unknown[]) => {
						if (
							!hasFailed &&
							query.startsWith('select') &&
							query.includes('"garbage_collection_mark"')
						) {
							hasFailed = true;
							throw new Error('mark lookup refused');
						}

						return exec(query, ...bindings);
					});

				try {
					await instance.runGarbageCollection();
				} catch (error) {
					return error;
				} finally {
					refusal.mockRestore();
					await driven.takeContinuation(state.storage);
				}

				return;
			}
		);

		const interrupted = await referenceWalk();

		await driven.restore();
		await drainContinuation();
		const { inputs, ...collection } = completedCollectionSchema.parse(
			await runInDurableObject(currentServer(), (instance) =>
				collectionState(instance.context)
			)
		);

		expect({
			message: rejection instanceof Error ? rejection.message : undefined,
			interrupted,
			collection,
			inputsChanged: inputs.inputsChanged
		}).toStrictEqual({
			message: 'mark lookup refused',
			interrupted: {
				scan: {
					phase: 'mark',
					markStorePathHash: undefined,
					referenceCursor: -1
				},
				frontier: 1
			},
			collection: {
				narInfos: [parent, child],
				roots: ['channel']
			},
			inputsChanged: false
		});
	});
});

describe('garbage collection narinfo-deletion continuation', () => {
	beforeEach(resetTestServer);

	it('arms the alarm while a narinfo-deletion backlog exceeds the flush cap', async () => {
		const backlog = maxNarInfoDeletionsFlushedPerRun + 5;
		await seedNarInfoDeletions(backlog);

		// Read the backlog in the same Durable Object turn as collection so the alarm
		// cannot drain it first. With no committed paths, only the capped deletion
		// flush can arm this continuation.
		const observed = await runInDurableObject(
			currentServer(),
			async (instance, state) => {
				await instance.runGarbageCollection();

				const remaining = drizzle(state.storage, {
					schema: { narInfoDeletions }
				})
					.select({ storePathHash: narInfoDeletions.storePathHash })
					.from(narInfoDeletions)
					.all().length;

				const observed = {
					armed: (await state.storage.getAlarm()) !== null,
					continuation: await state.storage.get(gcContinuationKey),
					remaining
				};

				await state.storage.deleteAlarm();

				return observed;
			}
		);

		expect(observed).toStrictEqual({
			armed: true,
			continuation: [tenantWideContinuation],
			remaining: backlog - maxNarInfoDeletionsFlushedPerRun
		});
	});
});

/**
The cache columns of every collection-state row and of the verification
cursor. A cache-keyed table is read in cache order.
*/
interface CollectionStateIdentities {
	readonly scans: { cacheId: number }[];
	readonly frontier: { cacheId: number }[];
	readonly marks: { cacheId: number }[];
	readonly tenantRun: { cacheId: number }[];
	readonly cursor: { cacheId: number }[];
}

async function collectionStateIdentities(): Promise<CollectionStateIdentities> {
	return runInDurableObject(currentServer(), (instance) => {
		const read = (
			table: SQLiteTable & { cacheId: SQLiteColumn }
		): { cacheId: number }[] =>
			instance.context.db
				.select({ cacheId: table.cacheId })
				.from(table)
				.orderBy(table.cacheId)
				.all()
				.map((row) => ({
					cacheId: Number(row.cacheId)
				}));

		return {
			scans: read(garbageCollectionScans),
			frontier: read(garbageCollectionFrontier),
			marks: read(garbageCollectionMarks),
			tenantRun: read(garbageCollectionTenantRuns),
			cursor: read(verificationCursor)
		};
	});
}

describe('garbage collection identity columns', () => {
	beforeEach(resetTestServer);

	it('records the cache identity on collection state and the verification cursor', async () => {
		await useTestServer('gc-identity-columns');
		const { token } = await bootstrap();
		const kept = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('a'),
			name: 'kept',
			references: []
		});
		const collectable = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('b'),
			name: 'collectable',
			references: []
		});

		await pushPath(token, kept, { cache: namedCache('builds') });
		await pushPath(token, collectable, { cache: namedCache('builds') });
		await authorisedFetch('/cache/builds/roots/channel', token, {
			body: JSON.stringify({ targets: [kept.storePath] }),
			headers: { 'content-type': 'application/json' },
			method: 'PUT'
		});

		// The tenant-wide run reaches `builds` after the empty default cache. Stop
		// at the step that has seeded the root's target into the frontier and
		// marked nothing yet, so every collection table holds a row for `builds`.
		await driveToCompletion(
			() => driven.collectOneUnitOfWork(),
			async () => {
				const rows = await collectionStateIdentities();

				return (
					rows.scans.some((scan) => scan.cacheId === 2) &&
					rows.frontier.length === 1
				);
			},
			maxDrivenPasses
		);
		const seeded = await collectionStateIdentities();

		await driveToCompletion(
			() => driven.collectOneUnitOfWork(),
			async () => {
				const rows = await collectionStateIdentities();

				return rows.marks.length === 1;
			},
			maxDrivenPasses
		);
		const marked = await collectionStateIdentities();

		await driven.restore();
		await drainContinuation();

		// One row per pass: the first stops on a `builds` row and the second
		// reaches the end of the scan and wraps.
		let stoppedCursor: CollectionStateIdentities['cursor'] = [];

		for (const limit of [1, 500]) {
			const response = await authorisedFetch('/verify', token, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ limit })
			});

			expect(response.status).toBe(StatusCodes.OK);

			if (limit !== 1) {
				continue;
			}

			const rows = await collectionStateIdentities();

			stoppedCursor = rows.cursor;
		}

		const builds = { cacheId: 2 };

		expect({
			seeded: { ...seeded, cursor: undefined },
			marked: {
				scans: marked.scans,
				frontier: marked.frontier,
				marks: marked.marks,
				tenantRun: marked.tenantRun
			},
			completed: {
				...(await collectionStateIdentities()),
				stoppedCursor
			}
		}).toStrictEqual({
			seeded: {
				scans: [builds],
				frontier: [builds],
				marks: [],
				tenantRun: [builds],
				cursor: undefined
			},
			marked: {
				scans: [builds],
				frontier: [],
				marks: [builds],
				tenantRun: [builds]
			},
			completed: {
				scans: [],
				frontier: [],
				marks: [],
				tenantRun: [],
				cursor: [],
				stoppedCursor: [builds]
			}
		});
	});

	// A teardown keeps the cache's identity row, so a run row that still refers
	// to the cache resolves and the pass moves on to the next cache.
	it('advances a tenant-wide pass past a cache torn down between passes', async () => {
		await useTestServer('gc-identity-torn-down');
		const { token } = await bootstrap({
			caches: [{ scope: namedCache('builds') }, { scope: namedCache('docs') }]
		});
		const nextCache = namedCache('docs');
		const kept = syntheticStorePathHash(1);
		const released = syntheticStorePathHash(2);
		const markers = (): Promise<number> =>
			runInDurableObject(currentServer(), async (_instance, state) => {
				const entries = await state.storage.list({
					prefix: teardownEntryPrefix,
					limit: 1
				});

				return entries.size;
			});

		await withoutAlarmArming(async () => {
			await authorisedFetch('/caches/builds?force=true', token, {
				method: 'DELETE'
			});
			await driveToCompletion(
				() => currentServer().resumeCacheTeardown(),
				async () => (await markers()) === 0,
				3
			);
			// The run row a pass left pointing at `builds` before its teardown. The
			// identities are numbered in creation order: the default cache,
			// `builds`, `docs`. The root in `docs` keeps one path, so a scan of
			// `docs` collects the other.
			await runInDurableObject(currentServer(), (instance) => {
				instance.context.db
					.insert(garbageCollectionTenantRuns)
					.values({
						id: 1,
						cacheId: cacheIdSchema.parse(2)
					})
					.run();
				insertNarInfo(instance.context, kept, 1, { scope: nextCache });
				insertRoot(instance.context, {
					name: 'live',
					target: kept,
					scope: nextCache
				});
				insertNarInfo(instance.context, released, 2, { scope: nextCache });
			});

			await currentServer().runGarbageCollection();
			await drainContinuation();
		});

		const identities = await collectionStateIdentities();

		expect({
			docs: await runInDurableObject(currentServer(), (instance) =>
				collectionState(instance.context, nextCache)
			),
			tenantRun: identities.tenantRun
		}).toStrictEqual({
			docs: {
				narInfos: [kept],
				roots: ['live'],
				inputs: {
					inputsChanged: false,
					scanCompletedAt: isoTimestamp(new Date())
				}
			},
			tenantRun: []
		});
	});
});
