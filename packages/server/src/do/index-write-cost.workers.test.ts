import { startCapture } from '@cupboard/logger/testing';
import { runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import migrations from '../../drizzle/migrations.js';
import {
	currentServer,
	initialise,
	migrateThrough,
	migrationIndexNamed,
	resetTestServer,
	resolvedCache,
	syntheticStorePathHash,
	testServerFor,
	withoutAlarmArming
} from '../test-support.ts';

import { DatabaseCostMeter, meteredStorage } from './database-cost-meter.ts';
import {
	collectOneUnitOfWork,
	driveScanTo,
	futureInstant,
	insertNarInfo,
	pastInstant,
	storePathString
} from './garbage-collection.test-support.ts';
import { storedGraceDeadlines } from './grace-decision.ts';
import { applyMigrations, migrationsThrough } from './migrate.ts';
import {
	type OperationCostRecord,
	withOperationCost
} from './operation-cost.ts';

const indexMigration = '0096_trim_grace_and_signature_indexes';

const insertGrace =
	'INSERT INTO retention_grace (cache_id, store_path_hash, retain_until) VALUES (1, ?, ?)';
const extendGrace =
	'UPDATE retention_grace SET retain_until = ? WHERE cache_id = 1 AND store_path_hash = ?';
const graceDeletion =
	'DELETE FROM retention_grace WHERE cache_id = 1 AND store_path_hash = ?';
const insertNarInfoRow =
	"INSERT INTO narinfo (cache_id, store_path_hash, store_path, nar_hash, nar_size, references_json, created_at) VALUES (1, ?, ?, 'sha256:nar', 1, '[]', ?)";
const narInfoDeletion =
	'DELETE FROM narinfo WHERE cache_id = 1 AND store_path_hash = ?';
const insertGraceRows = `WITH RECURSIVE sequence(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < ?1)
	INSERT INTO retention_grace (cache_id, store_path_hash, retain_until)
	SELECT ?2, printf('%s%031d', ?3, n), ?4 FROM sequence`;
const insertNarInfoRows = `WITH RECURSIVE sequence(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < ?1)
	INSERT INTO narinfo (cache_id, store_path_hash, store_path, nar_hash, nar_size, references_json, created_at)
	SELECT 1, printf('n%031d', n), printf('/nix/store/n%031d-p', n), 'sha256:nar', 1, '[]', ?2 FROM sequence`;
const countGraceRows =
	'SELECT count(*) AS count FROM retention_grace WHERE cache_id = ?';

const methodLineSchema = z.object({
	method: z.string(),
	rowsRead: z.number(),
	rowsWritten: z.number()
});

// The rows that one statement writes for each operation, in a store that has
// applied the migrations up to `throughIndex`.
async function rowsWrittenPerPath(throughIndex: number) {
	return runInDurableObject(
		testServerFor(`index-write-cost-${String(throughIndex)}`),
		async (_instance, state) => {
			await migrateThrough(state, throughIndex);

			const run = (statement: string, ...bindings: string[]): number => {
				const cursor = state.storage.sql.exec(statement, ...bindings);
				cursor.toArray();

				return cursor.rowsWritten;
			};
			const path = syntheticStorePathHash(1);
			const warm = syntheticStorePathHash(2);

			// The first row of a cache also writes the cache's collection input
			// flag and its narinfo count.
			run(insertNarInfoRow, warm, storePathString(warm), pastInstant);
			run(insertGrace, warm, futureInstant);

			return {
				narInfoInsert: run(
					insertNarInfoRow,
					path,
					storePathString(path),
					pastInstant
				),
				graceInsert: run(insertGrace, path, pastInstant),
				graceExtend: run(extendGrace, futureInstant, path),
				graceDelete: run(graceDeletion, path),
				narInfoDelete: run(narInfoDeletion, path)
			};
		}
	);
}

describe('rows written for the grace and signature indexes', () => {
	beforeEach(resetTestServer);

	it('writes fewer rows for each path than the schema before 0096', async () => {
		const index = migrationIndexNamed(indexMigration);

		// A delete counts the table row but no index entry, so the narrower
		// signature index saves nothing when a narinfo is deleted.
		expect({
			before: await rowsWrittenPerPath(index - 1),
			after: await rowsWrittenPerPath(index)
		}).toStrictEqual({
			before: {
				narInfoInsert: 8,
				graceInsert: 5,
				graceExtend: 5,
				graceDelete: 2,
				narInfoDelete: 2
			},
			after: {
				narInfoInsert: 7,
				graceInsert: 4,
				graceExtend: 3,
				graceDelete: 1,
				narInfoDelete: 2
			}
		});
	});

	// The migration writes one index entry for each grace row and nine other
	// rows. The partial index has no entry for these narinfos.
	it.each([
		{ size: 150, cost: { rowsRead: 1896, rowsWritten: 159 } },
		{ size: 10_000, cost: { rowsRead: 31_604, rowsWritten: 10_009 } }
	])(
		'migrates a store with $size grace and narinfo rows',
		async ({ size, cost }) => {
			const migrated = await runInDurableObject(
				testServerFor(`index-migration-cost-${String(size)}`),
				async (_instance, state) => {
					const index = migrationIndexNamed(indexMigration);
					await migrateThrough(state, index - 1);
					state.storage.sql.exec(insertNarInfoRows, size, pastInstant);
					state.storage.sql.exec(insertGraceRows, size, 1, 'g', futureInstant);
					const meter = new DatabaseCostMeter();
					const result = await applyMigrations(
						drizzle(meteredStorage(state.storage, meter)),
						migrationsThrough(migrations, index)
					);
					meter.recordOutstanding();

					return {
						result,
						cost: { rowsRead: meter.rowsRead, rowsWritten: meter.rowsWritten }
					};
				}
			);

			expect(migrated).toStrictEqual({
				result: { kind: 'complete', hasCommitted: true },
				cost
			});
		}
	);

	it.each([{ size: 150 }, { size: 10_000 }])(
		'reads the stored deadlines of two paths at a constant cost in a cache with $size grace rows',
		async ({ size }) => {
			await initialise();
			const measured = await runInDurableObject(
				currentServer(),
				async (instance, state) => {
					const cache = resolvedCache(instance.context);
					const paths = [syntheticStorePathHash(1), syntheticStorePathHash(2)];
					let cost: OperationCostRecord | undefined;

					state.storage.sql.exec(
						insertGraceRows,
						size,
						cache.id,
						'b',
						futureInstant
					);

					for (const path of paths) {
						state.storage.sql.exec(insertGrace, path, futureInstant);
					}

					const deadlines = await withOperationCost(
						'lookup',
						() =>
							Promise.resolve(
								storedGraceDeadlines(instance.context.db, cache, paths)
							),
						(recorded) => {
							cost = recorded;
						}
					);

					return {
						rowsRead: cost?.rowsRead,
						deadlines: Object.fromEntries(deadlines)
					};
				}
			);

			expect(measured).toStrictEqual({
				rowsRead: 6,
				deadlines: {
					[syntheticStorePathHash(1)]: futureInstant,
					[syntheticStorePathHash(2)]: futureInstant
				}
			});
		}
	);

	// Both the passed deadlines and the future ones grow with the size, so the
	// step must read neither beyond its own page.
	it.each([{ size: 1000 }, { size: 10_000 }])(
		'expires a page of $size passed grace deadlines at a constant cost',
		async ({ size }) =>
			withoutAlarmArming(async () => {
				await initialise();
				await runInDurableObject(currentServer(), (instance) => {
					insertNarInfo(instance.context, syntheticStorePathHash(3), 3);
				});
				await driveScanTo(collectOneUnitOfWork, 'expire-grace');
				await runInDurableObject(currentServer(), (instance, state) => {
					const cacheId = resolvedCache(instance.context).id;

					state.storage.sql.exec(
						insertGraceRows,
						size,
						cacheId,
						'b',
						futureInstant
					);
					state.storage.sql.exec(
						insertGraceRows,
						size,
						cacheId,
						'c',
						pastInstant
					);
				});
				const capture = startCapture();

				try {
					await collectOneUnitOfWork();
				} finally {
					capture.stop();
				}

				const costs = capture.logs
					.filter((entry) => entry.message === 'method finished')
					.map((entry) => methodLineSchema.parse(entry.properties))
					.filter((line) => line.method === 'garbage-collection');
				const remaining = await runInDurableObject(
					currentServer(),
					(instance, state) =>
						state.storage.sql
							.exec(countGraceRows, resolvedCache(instance.context).id)
							.one()
				);

				expect({ costs, remaining }).toStrictEqual({
					costs: [
						{ method: 'garbage-collection', rowsRead: 1065, rowsWritten: 129 }
					],
					remaining: { count: 2 * size - 128 }
				});
			})
	);
});
