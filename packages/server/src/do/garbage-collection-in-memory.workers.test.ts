import { type StorePathHash } from '@cupboard/nix-store/scalars';
import { isoTimestamp } from '@cupboard/protocol/scalars';
import { runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';

import {
	currentServer,
	initialise,
	resetTestServer,
	resolvedCache,
	syntheticStorePathHash,
	withoutAlarmArming
} from '../test-support.ts';

import {
	collectionState,
	collectOneUnitOfWork,
	collectTenant,
	driveScanTo,
	futureInstant,
	insertNarInfo,
	insertRoot,
	pastInstant,
	storePathString
} from './garbage-collection.test-support.ts';
import {
	maxInMemoryDeletions,
	maxInMemoryPaths,
	phaseStepSize
} from './garbage-collection-service.ts';

const target = syntheticStorePathHash(1);
const child = syntheticStorePathHash(2);
const buildInput = syntheticStorePathHash(3);
const graced = syntheticStorePathHash(4);
const gracedChild = syntheticStorePathHash(5);
const uploading = syntheticStorePathHash(6);
const lastOfMany = syntheticStorePathHash(7);
const unreachable = syntheticStorePathHash(8);
const unreachableParent = syntheticStorePathHash(9);

const insertGrace =
	'INSERT INTO retention_grace (cache_id, store_path_hash, retain_until) VALUES (?, ?, ?)';
const insertPendingUpload =
	"INSERT INTO pending_upload (id, cache_id, nar_hash, r2_key, metadata_json, created_at, expires_at, verdict) VALUES ('upload', ?, 'sha256:nar', 'staging/fixture/upload', ?, ?, ?, 'pending')";
const insertRootTarget =
	"INSERT INTO retention_root_target (cache_id, root_name, store_path_hash, store_path) VALUES (?, 'channel', ?, ?)";
const insertUnreachablePaths = `WITH RECURSIVE sequence(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < ?2)
	INSERT INTO narinfo (cache_id, store_path_hash, store_path, nar_hash, nar_size, references_json, created_at)
	SELECT ?1, printf('z%031d', n), printf('/nix/store/z%031d-app', n), 'sha256:nar', 1, '[]', ?3 FROM sequence`;
const pathCountUpdate =
	'UPDATE cache_narinfo_count SET count = ? WHERE cache_id = ?';
const markRecordTable = 'CREATE TABLE recorded_mark (hash TEXT)';
const markRecordTrigger = `CREATE TRIGGER record_mark AFTER INSERT ON garbage_collection_mark
	BEGIN INSERT INTO recorded_mark VALUES (NEW.store_path_hash); END`;
const countCollectionRows =
	'SELECT (SELECT count(*) FROM recorded_mark) > 0 AS wroteMarks, (SELECT count(*) FROM garbage_collection_scan) + (SELECT count(*) FROM garbage_collection_mark) + (SELECT count(*) FROM garbage_collection_frontier) AS remaining';

// A scan that has reached the mark phase stays in the resumable phases,
// whatever budget the later passes have.
async function collectResumably(): Promise<void> {
	await driveScanTo(collectOneUnitOfWork, 'mark');
	await collectTenant();
}

async function collectionResult(): Promise<unknown> {
	return runInDurableObject(currentServer(), (instance, state) => {
		const rows = state.storage.sql
			.exec<{ wroteMarks: number; remaining: number }>(countCollectionRows)
			.one();

		return {
			state: collectionState(instance.context),
			wroteMarks: rows.wroteMarks === 1,
			remainingScanRows: rows.remaining
		};
	});
}

function completed(narInfos: readonly StorePathHash[]): unknown {
	return {
		narInfos,
		roots: ['channel'],
		inputs: {
			inputsChanged: false,
			scanCompletedAt: isoTimestamp(new Date())
		}
	};
}

const modes = [
	{ mode: 'in memory', collect: collectTenant, wroteMarks: false },
	{ mode: 'resumably', collect: collectResumably, wroteMarks: true }
] as const;

describe('garbage collection in memory', () => {
	beforeEach(async () => {
		await resetTestServer();
		await initialise();
		await runInDurableObject(currentServer(), (_instance, state) => {
			state.storage.sql.exec(markRecordTable);
			state.storage.sql.exec(markRecordTrigger);
		});
	});

	// The target has more edges than either scan reads with a page of paths, so
	// both read them separately. `lastOfMany` is its last reference.
	it.each(modes)(
		'keeps the paths that roots, grace deadlines and uploads retain when it collects $mode',
		async ({ collect, wroteMarks }) =>
			withoutAlarmArming(async () => {
				const absent = Array.from(
					{ length: 9 * phaseStepSize },
					(_unused, index) => syntheticStorePathHash(1000 + index)
				);

				await runInDurableObject(currentServer(), (instance, state) => {
					const { context } = instance;
					const cacheId = resolvedCache(context).id;

					insertNarInfo(context, target, 1, {
						edges: {
							references: [target, child, ...absent, lastOfMany],
							buildInputs: [...absent, buildInput]
						}
					});
					insertNarInfo(context, child, 2, { edges: { references: [target] } });
					insertNarInfo(context, buildInput, 3);
					insertNarInfo(context, graced, 4, {
						edges: { references: [gracedChild] }
					});
					insertNarInfo(context, gracedChild, 5);
					insertNarInfo(context, uploading, 6);
					insertNarInfo(context, lastOfMany, 7);
					insertNarInfo(context, unreachable, 8);
					insertNarInfo(context, unreachableParent, 9, {
						edges: { references: [unreachable, child] }
					});
					insertRoot(context, { name: 'channel', target });
					state.storage.sql.exec(insertGrace, cacheId, graced, futureInstant);
					state.storage.sql.exec(
						insertPendingUpload,
						cacheId,
						JSON.stringify({ storePathHash: uploading }),
						pastInstant,
						futureInstant
					);
				});

				await collect();

				expect(await collectionResult()).toStrictEqual({
					state: completed([
						target,
						child,
						buildInput,
						graced,
						gracedChild,
						uploading,
						lastOfMany
					]),
					wroteMarks,
					remainingScanRows: 0
				});
			})
	);

	it.each(modes)(
		'deletes nothing when no retained path is in the cache and it collects $mode',
		async ({ collect, wroteMarks }) =>
			withoutAlarmArming(async () => {
				await runInDurableObject(currentServer(), (instance) => {
					insertNarInfo(instance.context, unreachable, 8);
					insertRoot(instance.context, { name: 'channel', target });
				});

				await collect();

				expect(await collectionResult()).toStrictEqual({
					state: completed([unreachable]),
					wroteMarks,
					remainingScanRows: 0
				});
			})
	);

	it.each([
		{
			limit: 'paths',
			unreachablePaths: 1,
			recordedPaths: maxInMemoryPaths + 1
		},
		{
			limit: 'unreachable paths',
			unreachablePaths: maxInMemoryDeletions + 1,
			recordedPaths: maxInMemoryDeletions + 2
		}
	])(
		'collects a cache with too many $limit resumably',
		async ({ unreachablePaths, recordedPaths }) =>
			withoutAlarmArming(async () => {
				await runInDurableObject(currentServer(), (instance, state) => {
					const cacheId = resolvedCache(instance.context).id;

					insertNarInfo(instance.context, target, 1);
					insertRoot(instance.context, { name: 'channel', target });
					state.storage.sql.exec(
						insertUnreachablePaths,
						cacheId,
						unreachablePaths,
						pastInstant
					);
					state.storage.sql.exec(pathCountUpdate, recordedPaths, cacheId);
				});

				await collectTenant();

				expect(await collectionResult()).toStrictEqual({
					state: completed([target]),
					wroteMarks: true,
					remainingScanRows: 0
				});
			})
	);

	// The write leaves the inputs changed, because the scan had started. In the
	// `roots` phase, the barrier also queues the new target.
	it.each(['expire-grace', 'roots'])(
		'finishes in memory a scan that stopped before the %s phase',
		async (phase) =>
			withoutAlarmArming(async () => {
				await runInDurableObject(currentServer(), (instance) => {
					insertNarInfo(instance.context, target, 1);
					insertNarInfo(instance.context, child, 2);
					insertNarInfo(instance.context, unreachable, 8);
					insertRoot(instance.context, { name: 'channel', target });
				});
				await driveScanTo(collectOneUnitOfWork, phase);
				await runInDurableObject(currentServer(), (instance, state) => {
					state.storage.sql.exec(
						insertRootTarget,
						resolvedCache(instance.context).id,
						child,
						storePathString(child)
					);
				});

				await currentServer().runGarbageCollection();

				expect(await collectionResult()).toStrictEqual({
					state: {
						narInfos: [target, child],
						roots: ['channel'],
						inputs: {
							inputsChanged: true,
							scanCompletedAt: isoTimestamp(new Date())
						}
					},
					wroteMarks: false,
					remainingScanRows: 0
				});
			})
	);
});
