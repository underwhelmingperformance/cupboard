import { startCapture } from '@cupboard/logger/testing';
import {
	type GraceSeconds,
	graceSecondsSchema,
	narInfoGenerationSchema,
	rootNameSchema,
	storePathHashSchema,
	storePathSchema
} from '@cupboard/nix-store/scalars';
import { rootSetMaxTargets } from '@cupboard/protocol/retention';
import {
	type UploadAttachRootInput,
	type UploadNegotiateResponseInput,
	uploadNegotiateResponseSchema
} from '@cupboard/protocol/upload';
import { runInDurableObject } from 'cloudflare:test';
import { eq, type SQL, sql } from 'drizzle-orm';
import { StatusCodes } from 'http-status-codes';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../db/schema.ts';
import {
	authorisedFetch,
	commitUpload,
	currentServer,
	defaultCache,
	initialise,
	narBytes,
	narInfoGeneration,
	putNarBytes,
	removeRoot,
	resetTestServer,
	resolvedCache,
	runGcResult,
	setRoot,
	singleDecision,
	testBase,
	testPushId,
	uploadMetadata,
	uploadPathNegotiation
} from '../test-support.ts';

const runRoot: UploadAttachRootInput = {
	name: 'ci/run-1',
	retention: { kind: 'duration', seconds: 3600 }
};
// The Durable Object's SQLite caps bound variables per statement, so seeding
// inserts in small row batches.
const seedInsertBatchSize = 20;

async function negotiateWithRoot(
	token: string,
	paths: readonly ReturnType<typeof uploadMetadata>[],
	attachRoot?: UploadAttachRootInput
): Promise<UploadNegotiateResponseInput> {
	const response = await authorisedFetch('/uploads', token, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			pushId: testPushId,
			paths: paths.map((path) => uploadPathNegotiation(path)),
			...(attachRoot !== undefined && { attachRoot })
		})
	});

	expect(response.status).toBe(StatusCodes.OK);

	return uploadNegotiateResponseSchema.parse(await response.json());
}

async function pushWithRoot(
	token: string,
	metadata: ReturnType<typeof uploadMetadata>,
	attachRoot?: UploadAttachRootInput
): Promise<void> {
	const decision = singleDecision(
		await negotiateWithRoot(token, [metadata], attachRoot)
	);

	if (decision.action === 'skip') {
		return;
	}

	if (decision.action === 'upload') {
		await putNarBytes(decision.r2Key);
	}

	await commitUpload(token, decision.uploadId);
}

// Every target row, with whether the root of its name keeps it: the root
// exists and has the row's incarnation.
async function rootTargetRows() {
	return runInDurableObject(currentServer(), (instance) => {
		const incarnations = new Map(
			instance.context.db
				.select({
					cacheId: schema.retentionRoots.cacheId,
					name: schema.retentionRoots.name,
					incarnation: schema.retentionRoots.incarnation
				})
				.from(schema.retentionRoots)
				.all()
				.map((root) => [`${String(root.cacheId)} ${root.name}`, root])
		);

		return instance.context.db
			.select()
			.from(schema.retentionRootTargets)
			.all()
			.map(({ cacheId, incarnation, ...row }) => ({
				...row,
				cache: instance.context.cacheRepository.scopeForId(cacheId),
				isKept:
					incarnations.get(`${String(cacheId)} ${row.rootName}`)
						?.incarnation === incarnation
			}))
			.toSorted((left, right) =>
				`${left.rootName} ${left.storePathHash}`.localeCompare(
					`${right.rootName} ${right.storePathHash}`
				)
			);
	});
}

async function retentionRootRows(): Promise<readonly unknown[]> {
	return runInDurableObject(currentServer(), (instance) =>
		instance.context.db
			.select({
				cacheId: schema.retentionRoots.cacheId,
				name: schema.retentionRoots.name,
				expiresAt: schema.retentionRoots.expiresAt,
				createdAt: schema.retentionRoots.createdAt,
				updatedAt: schema.retentionRoots.updatedAt
			})
			.from(schema.retentionRoots)
			.all()
			.map(({ cacheId, ...row }) => ({
				...row,
				cache: instance.context.cacheRepository.scopeForId(cacheId),
				expiresAt: row.expiresAt ?? undefined
			}))
			.toSorted((left, right) => left.name.localeCompare(right.name))
	);
}

function seededTarget(index: number): {
	storePathHash: string;
	storePath: string;
} {
	const suffix = String(index).padStart(4, '0');
	const storePathHash = `${'a'.repeat(28)}${suffix}`;

	return {
		storePathHash,
		storePath: `/nix/store/${storePathHash}-seed-${suffix}`
	};
}

// The run's first negotiation creates the run root, and the seeded targets
// get the root's incarnation.
async function seedRunRootTargets(token: string, count: number): Promise<void> {
	await negotiateWithRoot(token, [], runRoot);
	await runInDurableObject(currentServer(), (instance) => {
		const cache = resolvedCache(instance.context);
		const incarnation = instance.context.db
			.select({ incarnation: schema.retentionRoots.incarnation })
			.from(schema.retentionRoots)
			.where(eq(schema.retentionRoots.name, rootNameSchema.parse(runRoot.name)))
			.get()?.incarnation;

		for (let offset = 0; offset < count; offset += seedInsertBatchSize) {
			const rows: (typeof schema.retentionRootTargets.$inferInsert)[] =
				Array.from(
					{ length: Math.min(seedInsertBatchSize, count - offset) },
					(_, index) => {
						const target = seededTarget(offset + index);

						return {
							cacheId: cache.id,
							rootName: rootNameSchema.parse(runRoot.name),
							storePathHash: storePathHashSchema.parse(target.storePathHash),
							storePath: storePathSchema.parse(target.storePath),
							incarnation
						};
					}
				);

			instance.context.db
				.insert(schema.retentionRootTargets)
				.values(rows)
				.run();
		}
	});
}

async function setDefaultCacheGrace(
	graceSeconds: GraceSeconds | SQL = graceSecondsSchema.parse(3600)
): Promise<void> {
	await runInDurableObject(currentServer(), (instance) => {
		const cache = resolvedCache(instance.context, defaultCache());

		instance.context.db
			.update(schema.cacheIdentities)
			.set({ graceSeconds })
			.where(eq(schema.cacheIdentities.id, cache.id))
			.run();
	});
}

describe('run root lifecycle', () => {
	beforeEach(resetTestServer);

	it('attaches past the per-request target bound without failing', async () => {
		const token = await initialise();
		const gated = uploadMetadata({
			fileSize: narBytes.byteLength,
			name: 'gated',
			storePathHash: 'b'.repeat(32)
		});

		// `rootSetMaxTargets` bounds one root-set request. A run root grows through
		// `attachRoot`, which carries no such bound, so the targets it accumulates
		// can pass that number.
		await seedRunRootTargets(token, rootSetMaxTargets);
		await pushWithRoot(token, gated, runRoot);

		const rows = await rootTargetRows();
		const gatedRows = rows.filter(
			(row) => row.storePathHash === gated.storePathHash
		);

		expect({ total: rows.length, gatedRows }).toStrictEqual({
			total: rootSetMaxTargets + 1,
			gatedRows: [
				{
					cache: defaultCache(),
					isKept: true,
					rootName: runRoot.name,
					storePathHash: gated.storePathHash,
					storePath: gated.storePath
				}
			]
		});
	});

	it('replaying permuted batches leaves the same attached row set', async () => {
		const token = await initialise();
		const first = uploadMetadata({
			fileSize: narBytes.byteLength,
			name: 'first',
			storePathHash: 'a'.repeat(32)
		});
		const second = uploadMetadata({
			fileSize: narBytes.byteLength,
			name: 'second',
			storePathHash: 'b'.repeat(32)
		});

		// Seed a partial earlier attempt before replaying both batches.
		await runInDurableObject(currentServer(), (instance) => {
			const cache = resolvedCache(instance.context);

			instance.context.db
				.insert(schema.retentionRootTargets)
				.values({
					cacheId: cache.id,
					rootName: rootNameSchema.parse(runRoot.name),
					storePathHash: first.storePathHash,
					storePath: first.storePath
				})
				.run();
		});

		await pushWithRoot(token, first, runRoot);
		await pushWithRoot(token, second, runRoot);
		const afterFirstPass = await rootTargetRows();

		await pushWithRoot(token, second, runRoot);
		await pushWithRoot(token, first, runRoot);

		const expected = [
			{
				cache: defaultCache(),
				isKept: true,
				rootName: runRoot.name,
				storePathHash: first.storePathHash,
				storePath: first.storePath
			},
			{
				cache: defaultCache(),
				isKept: true,
				rootName: runRoot.name,
				storePathHash: second.storePathHash,
				storePath: second.storePath
			}
		];

		expect({
			afterFirstPass,
			afterReplay: await rootTargetRows()
		}).toStrictEqual({ afterFirstPass: expected, afterReplay: expected });
	});

	it('replacing a target root leaves the run root undisturbed', async () => {
		const token = await initialise();
		const previous = uploadMetadata({
			fileSize: narBytes.byteLength,
			name: 'previous',
			storePathHash: 'a'.repeat(32)
		});
		const next = uploadMetadata({
			fileSize: narBytes.byteLength,
			name: 'next',
			storePathHash: 'b'.repeat(32)
		});

		// Leave the released target outside the run root so replacing the target
		// root genuinely releases it.
		await pushWithRoot(token, previous);
		await pushWithRoot(token, next, runRoot);
		await setRoot(token, { name: 'main', targets: [previous.storePath] });
		await setDefaultCacheGrace();

		await setRoot(token, { name: 'main', targets: [next.storePath] });
		await runInDurableObject(currentServer(), (instance) =>
			instance.resumeRootReleases()
		);

		const grace = await runInDurableObject(currentServer(), (instance) =>
			instance.context.db
				.select({ storePathHash: schema.retentionGrace.storePathHash })
				.from(schema.retentionGrace)
				.all()
				.map((row) => row.storePathHash)
		);

		expect({
			roots: await retentionRootRows(),
			targets: await rootTargetRows(),
			grace
		}).toStrictEqual({
			roots: [
				{
					cache: defaultCache(),
					name: runRoot.name,
					expiresAt: '2026-01-01T01:00:00.000Z',
					createdAt: '2026-01-01T00:00:00.000Z',
					updatedAt: '2026-01-01T00:00:00.000Z'
				},
				{
					cache: defaultCache(),
					name: 'main',
					expiresAt: undefined,
					createdAt: '2026-01-01T00:00:00.000Z',
					updatedAt: '2026-01-01T00:00:00.000Z'
				}
			],
			targets: [
				{
					cache: defaultCache(),
					isKept: true,
					rootName: runRoot.name,
					storePathHash: next.storePathHash,
					storePath: next.storePath
				},
				{
					cache: defaultCache(),
					isKept: true,
					rootName: 'main',
					storePathHash: next.storePathHash,
					storePath: next.storePath
				}
			],
			grace: [previous.storePathHash]
		});
	});

	it('multi-batch attachments stay servable until the run root expires', async () => {
		const token = await initialise();
		const kept = uploadMetadata({
			fileSize: narBytes.byteLength,
			name: 'kept',
			storePathHash: 'a'.repeat(32)
		});
		const batchOne = uploadMetadata({
			fileSize: narBytes.byteLength,
			name: 'batch-one',
			storePathHash: 'b'.repeat(32)
		});
		const batchTwo = uploadMetadata({
			fileSize: narBytes.byteLength,
			name: 'batch-two',
			storePathHash: 'c'.repeat(32)
		});

		await pushWithRoot(token, kept);
		await setRoot(token, { name: 'main', targets: [kept.storePath] });
		await pushWithRoot(token, batchOne, runRoot);
		await pushWithRoot(token, batchTwo, runRoot);

		const whileLive = await runGcResult();

		// After the run root expires, no remaining root retains either batch. The
		// permanently rooted path remains.
		vi.setSystemTime(new Date(testBase.getTime() + 2 * 3600 * 1000));
		const afterExpiry = await runGcResult();

		const narInfoHashes = await runInDurableObject(
			currentServer(),
			(instance) =>
				instance.context.db
					.select({ storePathHash: schema.narInfos.storePathHash })
					.from(schema.narInfos)
					.all()
					.map((row) => row.storePathHash)
		);

		expect({
			whileLive,
			afterExpiry,
			targets: await rootTargetRows(),
			narInfoHashes
		}).toStrictEqual({
			whileLive: {
				ok: true,
				pendingUploadsDeleted: 0,
				pendingAttestationsDeleted: 0,
				rootsExpired: 0,
				pathsCollected: 0,
				narInfosDeleted: 0,
				orphanStagingDeleted: 0
			},
			afterExpiry: {
				ok: true,
				pendingUploadsDeleted: 0,
				pendingAttestationsDeleted: 0,
				rootsExpired: 1,
				pathsCollected: 2,
				narInfosDeleted: 2,
				orphanStagingDeleted: 0
			},
			targets: [
				{
					cache: defaultCache(),
					isKept: true,
					rootName: 'main',
					storePathHash: kept.storePathHash,
					storePath: kept.storePath
				}
			],
			narInfoHashes: [kept.storePathHash]
		});
	});

	it('a skip-attached path outlives the run root that first published it', async () => {
		const token = await initialise();
		const shared = uploadMetadata({
			fileSize: narBytes.byteLength,
			name: 'shared',
			storePathHash: 'a'.repeat(32)
		});

		await pushWithRoot(token, shared, runRoot);

		// The second run reuses the shared path and attaches it to a longer-lived
		// root.
		const decision = singleDecision(
			await negotiateWithRoot(token, [shared], {
				name: 'ci/run-2',
				retention: { kind: 'duration', seconds: 7200 }
			})
		);

		// The second run root still retains the path after the first one expires.
		vi.setSystemTime(new Date(testBase.getTime() + 1.5 * 3600 * 1000));
		const afterFirstExpiry = await runGcResult();
		const heldTargets = await rootTargetRows();

		// No root retains the shared path after the second run root expires.
		vi.setSystemTime(new Date(testBase.getTime() + 3 * 3600 * 1000));
		const afterSecondExpiry = await runGcResult();

		const narInfoHashes = await runInDurableObject(
			currentServer(),
			(instance) =>
				instance.context.db
					.select({ storePathHash: schema.narInfos.storePathHash })
					.from(schema.narInfos)
					.all()
					.map((row) => row.storePathHash)
		);

		expect({
			action: decision.action,
			afterFirstExpiry,
			heldTargets,
			afterSecondExpiry,
			targets: await rootTargetRows(),
			narInfoHashes
		}).toStrictEqual({
			action: 'skip',
			afterFirstExpiry: {
				ok: true,
				pendingUploadsDeleted: 0,
				pendingAttestationsDeleted: 0,
				rootsExpired: 1,
				pathsCollected: 0,
				narInfosDeleted: 0,
				orphanStagingDeleted: 0
			},
			heldTargets: [
				{
					cache: defaultCache(),
					isKept: true,
					rootName: 'ci/run-2',
					storePathHash: shared.storePathHash,
					storePath: shared.storePath
				}
			],
			afterSecondExpiry: {
				ok: true,
				pendingUploadsDeleted: 0,
				pendingAttestationsDeleted: 0,
				rootsExpired: 1,
				pathsCollected: 1,
				narInfosDeleted: 1,
				orphanStagingDeleted: 0
			},
			targets: [],
			narInfoHashes: []
		});
	});

	it('keeps a path until the grace captured at negotiation ends when its run root is removed first', async () => {
		const token = await initialise();
		await setDefaultCacheGrace();
		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			name: 'graced',
			storePathHash: 'a'.repeat(32)
		});
		await pushWithRoot(token, path, runRoot);

		// The release of the root's targets reads the cache's current grace, which
		// is now unset. Only the deadline stored by the commit keeps the path.
		await setDefaultCacheGrace(sql`null`);
		await removeRoot(token, 'ci/run-1');
		vi.setSystemTime(new Date(testBase.getTime() + 30 * 60 * 1000));
		await runGcResult();
		const duringGrace = await narInfoGeneration(path.storePathHash);
		vi.setSystemTime(new Date(testBase.getTime() + 3 * 3600 * 1000));
		await runGcResult();
		const afterGrace = await narInfoGeneration(path.storePathHash);

		expect({
			targets: await rootTargetRows(),
			duringGrace,
			afterGrace
		}).toStrictEqual({
			targets: [],
			duringGrace: narInfoGenerationSchema.parse(0),
			afterGrace: undefined
		});
	});

	it('a second push substitutes shared work while the run root is live', async () => {
		const token = await initialise();
		const shared = uploadMetadata({
			fileSize: narBytes.byteLength,
			name: 'shared',
			storePathHash: 'a'.repeat(32)
		});

		await pushWithRoot(token, shared, runRoot);

		// The second run reuses the shared path while the first run root keeps it
		// servable.
		const decision = singleDecision(
			await negotiateWithRoot(token, [shared], {
				name: 'ci/run-2',
				retention: { kind: 'duration', seconds: 3600 }
			})
		);

		expect({
			action: decision.action,
			storePathHash: decision.storePathHash,
			gc: await runGcResult()
		}).toStrictEqual({
			action: 'skip',
			storePathHash: shared.storePathHash,
			gc: {
				ok: true,
				pendingUploadsDeleted: 0,
				pendingAttestationsDeleted: 0,
				rootsExpired: 0,
				pathsCollected: 0,
				narInfosDeleted: 0,
				orphanStagingDeleted: 0
			}
		});
	});

	it('gives a new run root an incarnation once and stamps every attached target with it', async () => {
		const token = await initialise();
		const first = uploadMetadata({
			fileSize: narBytes.byteLength,
			name: 'first',
			storePathHash: 'a'.repeat(32)
		});
		const second = uploadMetadata({
			fileSize: narBytes.byteLength,
			name: 'second',
			storePathHash: 'b'.repeat(32)
		});

		await pushWithRoot(token, first, runRoot);
		const afterFirst = await rootIncarnations();
		await pushWithRoot(token, second, runRoot);
		// A second run reuses `first`, so negotiation attaches it as a skip.
		await negotiateWithRoot(token, [first], {
			name: 'ci/run-2',
			retention: runRoot.retention
		});

		const roots = await rootIncarnations();

		expect({
			isFirstStable: afterFirst.get(runRoot.name) === roots.get(runRoot.name),
			areDistinct: roots.get(runRoot.name) !== roots.get('ci/run-2'),
			targets: await targetIncarnations()
		}).toStrictEqual({
			isFirstStable: true,
			areDistinct: true,
			targets: [
				{
					rootName: runRoot.name,
					storePathHash: first.storePathHash,
					incarnation: roots.get(runRoot.name)
				},
				{
					rootName: runRoot.name,
					storePathHash: second.storePathHash,
					incarnation: roots.get(runRoot.name)
				},
				{
					rootName: 'ci/run-2',
					storePathHash: first.storePathHash,
					incarnation: roots.get('ci/run-2')
				}
			]
		});
	});

	it('moves an attached path out of an earlier incarnation of the root', async () => {
		const token = await initialise();
		const shared = uploadMetadata({
			fileSize: narBytes.byteLength,
			name: 'shared',
			storePathHash: 'a'.repeat(32)
		});

		await pushWithRoot(token, shared, runRoot);
		// A row of an earlier incarnation of the root, which a release would
		// drain.
		await runInDurableObject(currentServer(), (_instance, state) => {
			state.storage.sql.exec(
				'UPDATE retention_root_target SET incarnation = 999999 WHERE root_name = ?',
				runRoot.name
			);
		});
		await negotiateWithRoot(token, [shared], runRoot);

		expect(await rootTargetRows()).toStrictEqual([
			{
				cache: defaultCache(),
				isKept: true,
				rootName: runRoot.name,
				storePathHash: shared.storePathHash,
				storePath: shared.storePath
			}
		]);
	});

	it('adds no target and warns when the run root is removed before the commit attaches its path', async () => {
		const token = await initialise();
		const late = uploadMetadata({
			fileSize: narBytes.byteLength,
			name: 'late',
			storePathHash: 'a'.repeat(32)
		});
		const decision = singleDecision(
			await negotiateWithRoot(token, [late], runRoot)
		);

		expect(decision.action).toBe('upload');

		if (decision.action !== 'upload') {
			return;
		}

		await putNarBytes(decision.r2Key);
		await removeRoot(token, runRoot.name);
		const capture = startCapture();

		try {
			await commitUpload(token, decision.uploadId);
		} finally {
			capture.stop();
		}

		const warnings = capture.logs
			.filter((entry) => entry.level === 'warning')
			.map((entry) => entry.properties);
		const cacheId = await runInDurableObject(
			currentServer(),
			(instance) => resolvedCache(instance.context).id
		);

		expect({
			targets: await rootTargetRows(),
			roots: await retentionRootRows(),
			warnings
		}).toStrictEqual({
			targets: [],
			roots: [],
			warnings: [
				{
					cacheId,
					rootName: runRoot.name,
					targets: 1
				}
			]
		});
	});
});

// The incarnation of each root, by name.
async function rootIncarnations(): Promise<ReadonlyMap<string, unknown>> {
	return runInDurableObject(
		currentServer(),
		(instance) =>
			new Map(
				instance.context.db
					.select({
						name: schema.retentionRoots.name,
						incarnation: schema.retentionRoots.incarnation
					})
					.from(schema.retentionRoots)
					.all()
					.map((root) => [root.name, root.incarnation])
			)
	);
}

// Each target row's root, path and incarnation.
async function targetIncarnations(): Promise<readonly unknown[]> {
	return runInDurableObject(currentServer(), (instance) =>
		instance.context.db
			.select({
				rootName: schema.retentionRootTargets.rootName,
				storePathHash: schema.retentionRootTargets.storePathHash,
				incarnation: schema.retentionRootTargets.incarnation
			})
			.from(schema.retentionRootTargets)
			.orderBy(
				schema.retentionRootTargets.rootName,
				schema.retentionRootTargets.storePathHash
			)
			.all()
	);
}
