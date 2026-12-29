import { narInfoGenerationSchema } from '@cupboard/nix-store/scalars';
import { isoTimestamp } from '@cupboard/protocol/scalars';
import { uploadIdSchema } from '@cupboard/protocol/upload';
import { runInDurableObject } from 'cloudflare:test';
import { eq, sql } from 'drizzle-orm';
import { type SQLiteUpdateSetSource } from 'drizzle-orm/sqlite-core';
import { StatusCodes } from 'http-status-codes';
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';

import {
	deliverAlarms,
	ignoreAlarmDeliveries
} from '../alarm-fence.test-support.ts';
import * as schema from '../db/schema.ts';
import { r2ObjectKeySchema } from '../http/http.ts';
import {
	authorisedFetch,
	currentServer,
	initialise,
	namedCache,
	putTestCache,
	resetTestServer,
	resolvedCache,
	syntheticNarHash,
	syntheticStorePathHash,
	uploadMetadata
} from '../test-support.ts';

import { drainTeardown, seedCacheRows } from './cache-teardown.test-support.ts';
import { rowsReadBy, rowsWrittenBy } from './operation-cost.test-support.ts';
import { ProtectedInheritanceService } from './protected-inheritance-service.ts';
import { UploadStateService } from './upload-state-service.ts';

const builds = namedCache('builds');
const smallPaths = 200;
const largePaths = 1200;

const past = isoTimestamp(new Date('2026-01-01T00:00:00.000Z'));
const future = isoTimestamp(new Date('2099-01-01T00:00:00.000Z'));
const later = isoTimestamp(new Date('2099-01-02T00:00:00.000Z'));

// Seeds `builds` with `paths` paths, each with a narinfo, a root target, a
// grace row, a mark and a frontier row. Removes the cache through the API and
// returns the rows that the teardown passes wrote.
async function teardownRowsWritten(paths: number): Promise<number> {
	await resetTestServer();
	const id = currentServer().id;
	ignoreAlarmDeliveries(id);
	onTestFinished(() => {
		deliverAlarms(id);
	});
	const token = await initialise();
	await putTestCache(token, builds);
	const cacheId = await runInDurableObject(
		currentServer(),
		(instance, state) => {
			const cache = resolvedCache(instance.context, builds);
			seedCacheRows(instance.context, state.storage, cache, 'b', paths);

			return cache.id;
		}
	);
	const response = await authorisedFetch('/caches/builds?force=true', token, {
		method: 'DELETE'
	});

	expect(response.status).toBe(StatusCodes.OK);

	const passes = await drainTeardown(cacheId);

	return passes.reduce((sum, pass) => sum + pass.rowsWritten, 0);
}

describe('rows written by high-churn tables', () => {
	beforeEach(resetTestServer);

	// A path costs ten rows. Deleting its root target, narinfo, mark, frontier
	// row and queued deletion writes one row each. Deleting its grace row also
	// deletes the matching deadline row, and queueing its deletion writes the
	// row and two index entries. The other rows are the cost of the passes and
	// of the uploads.
	it('tears down a cache with ten rows written for each path', async () => {
		const small = await teardownRowsWritten(smallPaths);
		const large = await teardownRowsWritten(largePaths);

		expect({ small, large }).toStrictEqual({ small: 2084, large: 12_216 });
	});

	it('writes only the index entries that an upload needs in each state', async () => {
		await initialise();

		const written = await runInDurableObject(
			currentServer(),
			async (instance) => {
				const context = instance.context;
				const table = schema.pendingUploads;
				const id = uploadIdSchema.parse('1'.padStart(64, '0'));
				const metadata = uploadMetadata({ fileSize: 1 });
				const update = (values: SQLiteUpdateSetSource<typeof table>) =>
					rowsWrittenBy(() =>
						context.db.update(table).set(values).where(eq(table.id, id)).run()
					);

				return {
					insert: await rowsWrittenBy(() =>
						context.db
							.insert(table)
							.values({
								id,
								cacheId: resolvedCache(context).id,
								narHash: metadata.narHash,
								r2Key: r2ObjectKeySchema.parse(`staging/${id}`),
								metadataJson: JSON.stringify(metadata),
								createdAt: past,
								expiresAt: future,
								acceptedSequence: 1,
								acceptedExpiresAt: future
							})
							.run()
					),
					startCommit: await update({
						verdict: 'committing',
						commitStartedSequence: 2,
						committedAt: past
					}),
					reschedule: await update({ settleRetryAfter: future }),
					recordVerdict: await update({
						recordedVerdictJson: '{}',
						settleRetryAfter: sql`null`
					}),
					finish: await update({ verdict: 'servable', expiresAt: later }),
					delete: await rowsWrittenBy(() =>
						context.db.delete(table).where(eq(table.id, id)).run()
					)
				};
			}
		);

		expect(written).toStrictEqual({
			insert: 9,
			startCommit: 7,
			reschedule: 2,
			recordVerdict: 4,
			finish: 8,
			delete: 1
		});
	});

	it('reads only uploads that await a verdict however many others are stored', async () => {
		await initialise();

		const costs = await runInDurableObject(
			currentServer(),
			async (instance, state) => {
				const uploads = new UploadStateService(instance.context);
				const cacheId = resolvedCache(instance.context).id;
				const insert = (prefix: string, verdict: string, count: number) =>
					state.storage.sql.exec(
						`WITH RECURSIVE sequence(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < ?)
						INSERT INTO pending_upload (id, cache_id, nar_hash, r2_key, metadata_json, created_at, expires_at, session_id, verdict)
						SELECT ? || n, ?, 'sha256:nar', 'staging/' || n, '{}', ?, ?, 'session', nullif(?, '') FROM sequence`,
						count,
						prefix,
						cacheId,
						past,
						future,
						verdict
					);
				const measure = async () => ({
					sessions: await rowsReadBy(() => uploads.sessionsAwaitingVerdict()),
					committing: await rowsReadBy(() => uploads.hasCommittingUploads([]))
				});
				insert('pending', 'pending', 1);
				insert('committing', 'committing', 1);
				insert('first-unstarted', '', 1);
				insert('first-servable', 'servable', 1);
				const small = await measure();
				insert('unstarted', '', 3000);
				insert('servable', 'servable', 3000);

				return { small, large: await measure() };
			}
		);

		expect(costs.large).toStrictEqual(costs.small);
	});

	it('queues a deletion with three rows and finds it without reading other paths', async () => {
		await initialise();

		const costs = await runInDurableObject(
			currentServer(),
			async (instance, state) => {
				const context = instance.context;
				const cache = resolvedCache(context);
				const service = new ProtectedInheritanceService(context);
				const generation = narInfoGenerationSchema.parse(0);
				const storePathHash = syntheticStorePathHash(1);
				const metadata = uploadMetadata({ fileSize: 1, storePathHash });
				const uploadId = uploadIdSchema.parse('1'.padStart(64, '0'));
				const queue = await rowsWrittenBy(() =>
					context.db
						.insert(schema.narInfoDeletions)
						.values({
							cacheId: cache.id,
							storePathHash,
							narHash: metadata.narHash,
							generation,
							createdAt: past,
							explicit: true,
							protectionCutoff: 5,
							protectionCapturedAt: past
						})
						.run()
				);
				context.db
					.insert(schema.pendingUploads)
					.values({
						id: uploadId,
						cacheId: cache.id,
						narHash: metadata.narHash,
						r2Key: r2ObjectKeySchema.parse(`staging/${uploadId}`),
						metadataJson: JSON.stringify(metadata),
						createdAt: past,
						expiresAt: future,
						acceptedSequence: 1,
						acceptedExpiresAt: future
					})
					.run();
				const measure = async () => ({
					protection: await rowsReadBy(() =>
						service.isReferenceProtected(
							cache,
							storePathHash,
							generation,
							cache.id,
							generation
						)
					),
					sources: await rowsReadBy(() =>
						service.deletedSourcesAfterAcceptance(uploadId, storePathHash)
					)
				});
				const insertOthers = (prefix: string, count: number) =>
					state.storage.sql.exec(
						`WITH RECURSIVE sequence(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < ?)
						INSERT INTO narinfo_deletion (cache_id, store_path_hash, nar_hash, generation, created_at, explicit)
						SELECT ?, printf('%s%031d', ?, n), ?, 0, ?, 1 FROM sequence`,
						count,
						cache.id,
						prefix,
						syntheticNarHash(2),
						past
					);
				insertOthers('y', 1);
				const small = await measure();
				insertOthers('z', 3000);

				return { queue, small, large: await measure() };
			}
		);

		expect(costs).toStrictEqual({
			queue: 3,
			small: costs.small,
			large: costs.small
		});
	});
});
