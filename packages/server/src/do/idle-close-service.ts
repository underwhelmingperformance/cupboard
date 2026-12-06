import { type IdleCloseSeconds } from '@cupboard/nix-store/scalars';
import { type CacheIdleClose } from '@cupboard/protocol/caches';
import { type IsoTimestamp, isoTimestamp } from '@cupboard/protocol/scalars';
import {
	and,
	asc,
	eq,
	inArray,
	isNotNull,
	lt,
	lte,
	max,
	min,
	sql
} from 'drizzle-orm';

import { type CacheId } from '../db/cache.ts';
import * as schema from '../db/schema.ts';

import { armAlarmNoLaterThan } from './alarm.ts';
import { type SchemaWriter, type ServerContext } from './context.ts';
import { jsonValueList } from './json-list.ts';

/**
How long a root write may leave `due_at` unchanged. A cache can therefore
close up to this long before its full idle lifetime has passed, and repeated
root writes update the row at most once in this period.
*/
export const idleCloseRenewalSlackSeconds = 3600;

/**
The most caches that one run of the idle-close pass closes.
*/
export const idleClosesPerRun = 16;

// SQLite's `strftime` with `%f` writes seconds with three decimal places, so
// the result has the same form as `Date#toISOString`, and the two compare as
// strings in time order.
const isoFormat = '%Y-%m-%dT%H:%M:%fZ';

function addSeconds(at: IsoTimestamp, seconds: number): IsoTimestamp {
	return isoTimestamp(new Date(Date.parse(at) + seconds * 1000));
}

/**
Stores the idle lifetimes of named caches and decides when each cache is due
to close. The callers close the caches.
*/
export class IdleCloseService {
	readonly #context: ServerContext;
	constructor(context: ServerContext) {
		this.#context = context;
	}

	/**
	Gives the cache an idle lifetime of `seconds`. The lifetime counts from
	the later of the cache's creation and its newest root write, so a cache
	that has already been idle that long is due at once. Call it for an open
	cache, inside the caller's critical section.
	*/
	async set(
		cacheId: CacheId,
		seconds: IdleCloseSeconds,
		database: SchemaWriter = this.#context.db
	): Promise<void> {
		await this.arm(this.write(cacheId, seconds, database));
	}

	/**
	Stores the lifetime and returns when the cache becomes due. The caller
	arms the alarm for that time with {@link arm}.
	*/
	write(
		cacheId: CacheId,
		seconds: IdleCloseSeconds,
		database: SchemaWriter = this.#context.db
	): IsoTimestamp {
		const created = database
			.select({ createdAt: schema.cacheIdentities.createdAt })
			.from(schema.cacheIdentities)
			.where(eq(schema.cacheIdentities.id, cacheId))
			.get()?.createdAt;
		const newestRoot = database
			.select({ updatedAt: max(schema.retentionRoots.updatedAt) })
			.from(schema.retentionRoots)
			.where(eq(schema.retentionRoots.cacheId, cacheId))
			.get()?.updatedAt;
		const idleSince =
			newestRoot !== null &&
			newestRoot !== undefined &&
			(created === undefined || newestRoot > created)
				? newestRoot
				: (created ?? isoTimestamp(new Date()));
		const dueAt = addSeconds(idleSince, seconds);

		database
			.insert(schema.cacheIdleClose)
			.values({ cacheId, idleSeconds: seconds, dueAt })
			.onConflictDoUpdate({
				target: schema.cacheIdleClose.cacheId,
				set: { idleSeconds: seconds, dueAt }
			})
			.run();

		return dueAt;
	}

	async arm(dueAt: IsoTimestamp): Promise<void> {
		await armAlarmNoLaterThan(this.#context.ctx.storage, Date.parse(dueAt));
	}

	clear(cacheId: CacheId, database: SchemaWriter = this.#context.db): void {
		database
			.delete(schema.cacheIdleClose)
			.where(eq(schema.cacheIdleClose.cacheId, cacheId))
			.run();
	}

	/**
	Restarts the lifetime after a root write. The statement reads the cache's
	row, and writes it only when the new deadline is more than
	{@link idleCloseRenewalSlackSeconds} later than the stored one. A closed
	cache has no deadline and keeps none.
	*/
	renew(
		cacheId: CacheId,
		now: Date,
		database: SchemaWriter = this.#context.db
	): void {
		const nowIso = isoTimestamp(now);
		const renewed = sql<IsoTimestamp>`strftime(${isoFormat}, ${nowIso}, ${schema.cacheIdleClose.idleSeconds} || ' seconds')`;
		const threshold = sql<IsoTimestamp>`strftime(${isoFormat}, ${nowIso}, (${schema.cacheIdleClose.idleSeconds} - ${idleCloseRenewalSlackSeconds}) || ' seconds')`;

		database
			.update(schema.cacheIdleClose)
			.set({ dueAt: renewed })
			.where(
				and(
					eq(schema.cacheIdleClose.cacheId, cacheId),
					isNotNull(schema.cacheIdleClose.dueAt),
					lt(schema.cacheIdleClose.dueAt, threshold)
				)
			)
			.run();
	}

	/**
	Stops the timer of a cache that is closing. Call it in the close's
	transaction.
	*/
	suspend(cacheId: CacheId, database: SchemaWriter): void {
		database
			.update(schema.cacheIdleClose)
			.set({ dueAt: sql`NULL` })
			.where(
				and(
					eq(schema.cacheIdleClose.cacheId, cacheId),
					isNotNull(schema.cacheIdleClose.dueAt)
				)
			)
			.run();
	}

	/**
	Starts the timer again for a cache that has been reopened, from `now`.
	*/
	async resume(
		cacheId: CacheId,
		now: Date,
		database: SchemaWriter = this.#context.db
	): Promise<void> {
		const row = database
			.update(schema.cacheIdleClose)
			.set({
				dueAt: sql<IsoTimestamp>`strftime(${isoFormat}, ${isoTimestamp(now)}, ${schema.cacheIdleClose.idleSeconds} || ' seconds')`
			})
			.where(eq(schema.cacheIdleClose.cacheId, cacheId))
			.returning({ dueAt: schema.cacheIdleClose.dueAt })
			.all()
			.at(0);

		if (row?.dueAt !== undefined && row.dueAt !== null) {
			await armAlarmNoLaterThan(
				this.#context.ctx.storage,
				Date.parse(row.dueAt)
			);
		}
	}

	/**
	The earliest deadline of any open cache, read through the partial index,
	or undefined when no open cache has an idle lifetime.
	*/
	nextDueAt(): number | undefined {
		const earliest = this.#context.db
			.select({ dueAt: min(schema.cacheIdleClose.dueAt) })
			.from(schema.cacheIdleClose)
			.where(isNotNull(schema.cacheIdleClose.dueAt))
			.get()?.dueAt;

		return earliest === undefined || earliest === null
			? undefined
			: Date.parse(earliest);
	}

	/**
	The caches whose deadline has passed, earliest first, up to `limit`.
	*/
	dueCaches(now: Date, limit: number): CacheId[] {
		const nowIso = isoTimestamp(now);

		return this.#context.db
			.select({ cacheId: schema.cacheIdleClose.cacheId })
			.from(schema.cacheIdleClose)
			.where(
				and(
					isNotNull(schema.cacheIdleClose.dueAt),
					lte(schema.cacheIdleClose.dueAt, nowIso)
				)
			)
			.orderBy(asc(schema.cacheIdleClose.dueAt))
			.limit(limit)
			.all()
			.map(({ cacheId }) => cacheId);
	}

	summary(cacheId: CacheId): CacheIdleClose | undefined {
		return this.summaries([cacheId]).get(cacheId);
	}

	summaries(cacheIds: readonly CacheId[]): Map<CacheId, CacheIdleClose> {
		if (cacheIds.length === 0) {
			return new Map();
		}

		const rows = this.#context.db
			.select()
			.from(schema.cacheIdleClose)
			.where(inArray(schema.cacheIdleClose.cacheId, jsonValueList(cacheIds)))
			.all();

		return new Map(
			rows.map((row) => [
				row.cacheId,
				{
					seconds: row.idleSeconds,
					...(row.dueAt !== null && { dueAt: row.dueAt })
				}
			])
		);
	}
}
