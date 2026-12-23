import { idleCloseSecondsSchema } from '@cupboard/nix-store/scalars';
import { cacheSummarySchema } from '@cupboard/protocol/caches';
import { isoTimestamp } from '@cupboard/protocol/scalars';
import { runInDurableObject } from 'cloudflare:test';
import { eq, sql } from 'drizzle-orm';
import { StatusCodes } from 'http-status-codes';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import * as schema from '../db/schema.ts';
import {
	authorisedFetch,
	currentServer,
	initialise,
	migrateThroughConvertedCatalogue,
	namedCache,
	resetTestServer,
	runAlarmPass,
	testBase
} from '../test-support.ts';

import { IdleCloseService } from './idle-close-service.ts';
import { rowsWrittenBy } from './operation-cost.test-support.ts';
import { maintenancePassCursorKey } from './server.ts';

const cache = namedCache('gh-1234-pr-7');
const fortnight = idleCloseSecondsSchema.parse(1_209_600);
const hour = 3_600_000;

const errorBodySchema = z.looseObject({ code: z.string() });

async function createCache(
	idleClose: { seconds: number } | undefined
): Promise<string> {
	const token = await initialise();
	await runInDurableObject(currentServer(), async (_instance, state) => {
		await migrateThroughConvertedCatalogue(state);
	});
	const response = await authorisedFetch('/caches/gh-1234-pr-7', token, {
		method: 'PUT',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			access: 'public',
			priority: 30,
			...(idleClose !== undefined && { idleClose })
		})
	});
	expect(response.status, await response.clone().text()).toBe(StatusCodes.OK);
	return token;
}

async function summary(token: string) {
	const response = await authorisedFetch('/caches/gh-1234-pr-7', token);
	expect(response.status).toBe(StatusCodes.OK);
	return cacheSummarySchema.parse(await response.json());
}

async function update(token: string, path: string, body: unknown) {
	return authorisedFetch(path, token, {
		method: 'PATCH',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	});
}

async function lifecycle(token: string, action: 'close' | 'reopen') {
	const response = await authorisedFetch(
		`/caches/gh-1234-pr-7/${action}`,
		token,
		{ method: 'POST' }
	);
	expect(response.status, await response.clone().text()).toBe(StatusCodes.OK);
}

function cacheRow() {
	return runInDurableObject(currentServer(), (instance) => {
		const resolved = instance.context.cacheRepository.require(cache);
		const identity = instance.context.db
			.select({ createdAt: schema.cacheIdentities.createdAt })
			.from(schema.cacheIdentities)
			.where(eq(schema.cacheIdentities.id, resolved.id))
			.get();
		const idle = instance.context.db
			.select()
			.from(schema.cacheIdleClose)
			.where(eq(schema.cacheIdleClose.cacheId, resolved.id))
			.get();

		return {
			id: resolved.id,
			createdAt: identity?.createdAt,
			idle:
				idle === undefined
					? undefined
					: { ...idle, dueAt: idle.dueAt ?? undefined }
		};
	});
}

// An undefined deadline stores NULL, which marks a closed cache.
function setDueAt(dueAt: Date | undefined) {
	return runInDurableObject(currentServer(), (instance) => {
		const resolved = instance.context.cacheRepository.require(cache);
		instance.context.db
			.update(schema.cacheIdleClose)
			.set({ dueAt: dueAt === undefined ? sql`NULL` : isoTimestamp(dueAt) })
			.where(eq(schema.cacheIdleClose.cacheId, resolved.id))
			.run();
	});
}

// The alarm runs the first due pass after the pass in its cursor, and the
// idle-close pass follows `managed-retirement`.
function runIdleClosePass() {
	return runInDurableObject(currentServer(), async (instance, state) => {
		await state.storage.put(maintenancePassCursorKey, 'managed-retirement');
		await runAlarmPass(instance);
	});
}

describe('idle lifetime', () => {
	beforeEach(resetTestServer);

	it('reports the lifetime and counts it from the creation of the cache', async () => {
		const token = await createCache({ seconds: fortnight });
		const row = await cacheRow();
		const created = row.createdAt ?? '';
		const dueAt = isoTimestamp(
			new Date(Date.parse(created) + fortnight * 1000)
		);

		const reported = await summary(token);

		expect({
			summary: reported.idleClose,
			row: row.idle
		}).toStrictEqual({
			summary: { seconds: fortnight, dueAt },
			row: { cacheId: row.id, idleSeconds: fortnight, dueAt }
		});
	});

	it('counts the lifetime from the newest root write of an existing cache', async () => {
		const token = await createCache(undefined);
		const { id } = await cacheRow();
		const rootWrittenAt = new Date(testBase.getTime() - 20 * 24 * hour);
		await runInDurableObject(currentServer(), (_instance, state) => {
			state.storage.sql.exec(
				'UPDATE cache_identity SET created_at = ?1 WHERE id = ?2',
				new Date(testBase.getTime() - 30 * 24 * hour).toISOString(),
				id
			);
			state.storage.sql.exec(
				"INSERT INTO retention_root (cache_id, name, created_at, updated_at) VALUES (?1, 'run', ?2, ?2)",
				id,
				rootWrittenAt.toISOString()
			);
		});

		const response = await update(token, '/caches/gh-1234-pr-7', {
			kind: 'set-idle-close',
			seconds: fortnight
		});
		const updated = cacheSummarySchema.parse(await response.json());
		const dueAt = isoTimestamp(
			new Date(rootWrittenAt.getTime() + fortnight * 1000)
		);

		expect({
			status: response.status,
			idleClose: updated.idleClose
		}).toStrictEqual({
			status: StatusCodes.OK,
			idleClose: { seconds: fortnight, dueAt }
		});
	});

	it('removes the lifetime', async () => {
		const token = await createCache({ seconds: fortnight });

		const response = await update(token, '/caches/gh-1234-pr-7', {
			kind: 'clear-idle-close'
		});
		const cleared = cacheSummarySchema.parse(await response.json());
		const row = await cacheRow();

		expect({
			status: response.status,
			summary: cleared.idleClose,
			row: row.idle
		}).toStrictEqual({
			status: StatusCodes.OK,
			summary: undefined,
			row: undefined
		});
	});

	it('refuses an idle lifetime for the default cache', async () => {
		const token = await createCache(undefined);

		const response = await update(token, '/cache', {
			kind: 'set-idle-close',
			seconds: 3600
		});

		expect({
			status: response.status,
			code: errorBodySchema.parse(await response.json()).code
		}).toStrictEqual({
			status: StatusCodes.BAD_REQUEST,
			code: 'CACHE_IDLE_CLOSE_NAMED_ONLY'
		});
	});

	it('closes a cache once its lifetime has ended', async () => {
		const token = await createCache({ seconds: fortnight });
		await setDueAt(new Date(testBase.getTime() - hour));

		await runIdleClosePass();

		const closed = await summary(token);
		expect({
			retirementStartedAt: typeof closed.retirementStartedAt,
			idleClose: closed.idleClose,
			nextDueAt: await runInDurableObject(currentServer(), (instance) =>
				new IdleCloseService(instance.context).nextDueAt()
			)
		}).toStrictEqual({
			retirementStartedAt: 'string',
			idleClose: { seconds: fortnight },
			nextDueAt: undefined
		});
	});

	it('leaves a closed cache out of the due caches', async () => {
		const token = await createCache({ seconds: fortnight });
		await lifecycle(token, 'close');

		const due = await runInDurableObject(currentServer(), (instance) => {
			const service = new IdleCloseService(instance.context);

			return {
				nextDueAt: service.nextDueAt(),
				dueCaches: service.dueCaches(new Date('2100-01-01T00:00:00.000Z'), 16)
			};
		});

		expect(due).toStrictEqual({ nextDueAt: undefined, dueCaches: [] });
	});

	it('restarts the lifetime and arms the alarm when the cache is reopened', async () => {
		const token = await createCache({ seconds: fortnight });
		await lifecycle(token, 'close');
		const reopenedAt = new Date('2100-01-01T00:00:00.000Z');

		const armed = await runInDurableObject(
			currentServer(),
			async (instance, state) => {
				const { id } = instance.context.cacheRepository.require(cache);
				await state.storage.deleteAlarm();
				await new IdleCloseService(instance.context).resume(id, reopenedAt);

				return state.storage.getAlarm();
			}
		);
		const dueAt = isoTimestamp(
			new Date(reopenedAt.getTime() + fortnight * 1000)
		);

		const reopened = await summary(token);

		expect({
			idleClose: reopened.idleClose,
			armed
		}).toStrictEqual({
			idleClose: { seconds: fortnight, dueAt },
			armed: Date.parse(dueAt)
		});
	});

	it('reopens a closed cache with a fresh deadline', async () => {
		const token = await createCache({ seconds: fortnight });
		await lifecycle(token, 'close');

		await lifecycle(token, 'reopen');

		const reopened = await summary(token);
		expect({
			retirementStartedAt: reopened.retirementStartedAt,
			dueAt: typeof reopened.idleClose?.dueAt
		}).toStrictEqual({ retirementStartedAt: undefined, dueAt: 'string' });
	});

	// The renewal reads the cache's row on every root write, and writes it at
	// most once an hour. A renewal writes the row and its partial-index entry.
	it.each([
		{
			name: 'within the hour',
			remainingMs: fortnight * 1000 - hour / 2,
			rows: 0
		},
		{
			name: 'after the hour',
			remainingMs: fortnight * 1000 - 2 * hour,
			rows: 2
		}
	])(
		'renews the deadline on a root write $name',
		async ({ remainingMs, rows }) => {
			await createCache({ seconds: fortnight });
			const writtenAt = new Date('2100-01-01T00:00:00.000Z');
			const stored = new Date(writtenAt.getTime() + remainingMs);
			const renewed = new Date(writtenAt.getTime() + fortnight * 1000);
			await setDueAt(stored);

			const measured = await runInDurableObject(currentServer(), (instance) => {
				const { id } = instance.context.cacheRepository.require(cache);
				const service = new IdleCloseService(instance.context);

				return rowsWrittenBy(() => {
					service.renew(id, writtenAt);
				});
			});

			const row = await cacheRow();

			expect({
				rowsWritten: measured,
				dueAt: row.idle?.dueAt
			}).toStrictEqual({
				rowsWritten: rows,
				dueAt: isoTimestamp(rows === 0 ? stored : renewed)
			});
		}
	);

	it('keeps a closed cache without a deadline when a root is written', async () => {
		await createCache({ seconds: fortnight });
		await setDueAt(undefined);

		const rowsWritten = await runInDurableObject(
			currentServer(),
			(instance) => {
				const { id } = instance.context.cacheRepository.require(cache);

				return rowsWrittenBy(() => {
					new IdleCloseService(instance.context).renew(id, new Date());
				});
			}
		);

		const row = await cacheRow();

		expect({ rowsWritten, idle: row.idle }).toStrictEqual({
			rowsWritten: 0,
			idle: { cacheId: row.id, idleSeconds: fortnight, dueAt: undefined }
		});
	});
});
