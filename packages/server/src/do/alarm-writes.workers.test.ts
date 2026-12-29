import { sessionIdSchema } from '@cupboard/protocol/upload';
import { runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
	currentServer,
	initialise,
	resetTestServer,
	runAlarmPass,
	takeStalledMaintenancePasses,
	withoutAlarmArming
} from '../test-support.ts';

import { maintenanceRetryKey, noProgressRetryMs } from './alarm.ts';
import { CacheListingProjection } from './cache-listing-projection.ts';
import { verifyBackstopKey } from './commit-pipeline-service.ts';
import {
	commitReuseGrantsPrefix,
	CommitReuseGrantsService
} from './commit-reuse-grants-service.ts';
import { type CupboardServer, maintenancePassCursorKey } from './server.ts';
import { SigningKeysService } from './signing-keys-service.ts';

const repeatedPass = 'cache-listing-projection';

interface StorageWrites {
	readonly puts: readonly unknown[];
	readonly deletes: readonly unknown[];
	readonly alarms: readonly unknown[];
}

/**
Runs one alarm as workerd delivers it, with no alarm stored, and returns the
keys that it wrote and the times that it armed.
*/
async function alarmWrites(
	instance: CupboardServer,
	storage: DurableObjectStorage
): Promise<StorageWrites> {
	await storage.deleteAlarm();
	const put = vi.spyOn(storage, 'put');
	const remove = vi.spyOn(storage, 'delete');
	const setAlarm = vi.spyOn(storage, 'setAlarm');

	try {
		await runAlarmPass(instance);

		return {
			puts: put.mock.calls.map(([key]) => key),
			deletes: remove.mock.calls.map(([key]) => key),
			alarms: setAlarm.mock.calls.map(([at]) => at)
		};
	} finally {
		put.mockRestore();
		remove.mockRestore();
		setAlarm.mockRestore();
	}
}

// Gives the cache listing projection work that no pass finishes, so every
// alarm runs the same pass and the pass always reports progress.
async function withRepeatedPass<T>(body: () => Promise<T>): Promise<T> {
	const hasPending = vi
		.spyOn(CacheListingProjection.prototype, 'hasPending')
		.mockReturnValue(true);
	const advance = vi
		.spyOn(CacheListingProjection.prototype, 'advance')
		.mockReturnValue(undefined);

	try {
		return await body();
	} finally {
		hasPending.mockRestore();
		advance.mockRestore();
	}
}

describe('alarm storage writes', () => {
	beforeEach(resetTestServer);

	it('writes only the next alarm when the same pass progresses again', async () => {
		await initialise();
		const now = Date.now();

		const alarms = await withoutAlarmArming(() =>
			withRepeatedPass(() =>
				runInDurableObject(currentServer(), async (instance, state) => {
					await state.storage.delete(maintenancePassCursorKey);

					return [
						await alarmWrites(instance, state.storage),
						await alarmWrites(instance, state.storage),
						await alarmWrites(instance, state.storage)
					];
				})
			)
		);

		expect(alarms).toStrictEqual([
			{ puts: [maintenancePassCursorKey], deletes: [], alarms: [now] },
			{ puts: [], deletes: [], alarms: [now] },
			{ puts: [], deletes: [], alarms: [now] }
		]);
	});

	it('writes nothing when no pass has work', async () => {
		await initialise();

		const writes = await withoutAlarmArming(() =>
			runInDurableObject(currentServer(), (instance, state) =>
				alarmWrites(instance, state.storage)
			)
		);

		expect(writes).toStrictEqual({ puts: [], deletes: [], alarms: [] });
	});

	it('deletes a stored retry deadline once its pass progresses', async () => {
		await initialise();
		const retryKey = maintenanceRetryKey(repeatedPass);

		const observed = await withoutAlarmArming(() =>
			withRepeatedPass(() =>
				runInDurableObject(currentServer(), async (instance, state) => {
					await state.storage.put(maintenancePassCursorKey, repeatedPass);
					await state.storage.put(retryKey, Date.now() - 1);

					return {
						first: await alarmWrites(instance, state.storage),
						stored: await state.storage.get(retryKey),
						second: await alarmWrites(instance, state.storage)
					};
				})
			)
		);

		expect(observed).toStrictEqual({
			first: { puts: [], deletes: [retryKey], alarms: [Date.now()] },
			stored: undefined,
			second: { puts: [], deletes: [], alarms: [Date.now()] }
		});
	});

	it('arms once for the earliest of several future deadlines', async () => {
		await initialise();
		const now = Date.now();
		const grantsExpireAt = now + 50_000;
		const backstopAt = now + 40_000;

		const observed = await withoutAlarmArming(() =>
			runInDurableObject(currentServer(), async (instance, state) => {
				await new CommitReuseGrantsService(state.storage).save(
					sessionIdSchema.parse('open-session'),
					grantsExpireAt,
					[]
				);
				await state.storage.put(verifyBackstopKey, backstopAt);

				return {
					writes: await alarmWrites(instance, state.storage),
					backstop: await state.storage.get(verifyBackstopKey)
				};
			})
		);

		expect(observed).toStrictEqual({
			writes: { puts: [], deletes: [], alarms: [backstopAt] },
			backstop: backstopAt
		});
	});

	it('arms once when a pass stalls while another pass has work', async () => {
		await initialise();
		const now = Date.now();
		const stalledPass = 'signing-key-backfill';
		const workAt = vi
			.spyOn(SigningKeysService.prototype, 'backfillWorkAt')
			.mockResolvedValue(now);
		const run = vi
			.spyOn(SigningKeysService.prototype, 'runBackfillOnce')
			.mockResolvedValue('stalled');

		try {
			const writes = await withoutAlarmArming(() =>
				withRepeatedPass(() =>
					runInDurableObject(currentServer(), async (instance, state) => {
						// The backfill pass follows the backstop pass in the rotation.
						await state.storage.put(
							maintenancePassCursorKey,
							'verify-backstop'
						);

						return alarmWrites(instance, state.storage);
					})
				)
			);

			expect({
				writes,
				stalled: await takeStalledMaintenancePasses()
			}).toStrictEqual({
				writes: {
					puts: [maintenancePassCursorKey, maintenanceRetryKey(stalledPass)],
					deletes: [],
					alarms: [now]
				},
				stalled: [{ pass: stalledPass, waitMs: noProgressRetryMs }]
			});
		} finally {
			workAt.mockRestore();
			run.mockRestore();
		}
	});
});

describe('commit reuse grants cleanup', () => {
	beforeEach(resetTestServer);

	it('lists grants only after a write or once the earliest has expired', async () => {
		await initialise();
		const now = Date.now();
		const expiresAt = now + 60_000;
		const session = sessionIdSchema.parse('saved-after-an-empty-scan');

		const observed = await withoutAlarmArming(() =>
			runInDurableObject(currentServer(), async (_instance, state) => {
				const store = new CommitReuseGrantsService(state.storage);
				const list = vi.spyOn(state.storage, 'list');
				const listsDuring = async (
					body: () => Promise<unknown>
				): Promise<number> => {
					list.mockClear();
					await body();

					return list.mock.calls.length;
				};

				try {
					const lists = {
						firstScan: await listsDuring(() => store.cleanupExpired(now)),
						knownEmpty: await listsDuring(() => store.cleanupExpired(now)),
						afterSave: await listsDuring(async () => {
							await store.save(session, expiresAt, []);
							await store.cleanupExpired(now);
						}),
						beforeExpiry: await listsDuring(() => store.cleanupExpired(now)),
						atExpiry: await listsDuring(() => store.cleanupExpired(expiresAt))
					};
					const remaining = await state.storage.list({
						prefix: commitReuseGrantsPrefix
					});

					return { lists, remaining: remaining.size };
				} finally {
					list.mockRestore();
				}
			})
		);

		expect(observed).toStrictEqual({
			lists: {
				firstScan: 2,
				knownEmpty: 0,
				afterSave: 2,
				beforeExpiry: 0,
				atExpiry: 2
			},
			remaining: 0
		});
	});
});
