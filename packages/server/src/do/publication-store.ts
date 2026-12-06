import { type IsoTimestamp } from '@cupboard/protocol/scalars';
import { publicationIdSchema, type UploadId } from '@cupboard/protocol/upload';
import { and, asc, eq, lte, sql } from 'drizzle-orm';
import { z } from 'zod';

import * as schema from '../db/schema.ts';
import {
	PublicationConflictError,
	PublicationRecoveryExpiredError
} from '../errors.ts';

import { armAlarmNoLaterThan } from './alarm.ts';
import type { ServerContext } from './context.ts';
import { parseStoredUploadPathMetadata } from './upload-metadata.ts';

const maxTerminalPublicationsPrunedPerRun = 1000;

// A terminal record becomes prunable 15 minutes after both its push and its
// recovery window expire. It can wait up to this much longer, so one alarm
// prunes every record that became prunable in the same window.
const pruneWakeWindowMs = 5 * 60 * 1000;

const terminalPublicationStates = ['servable', 'failed', 'expired'] as const;

// The verdict that a live session received when the operation failed. A failed
// operation stores it in `result_json` so a subscription can send it again.
const publicationFailureSchema = z.strictObject({
	verdict: z.enum(['mismatch', 'over-quota', 'absent'])
});

export type PublicationFailure = z.infer<
	typeof publicationFailureSchema
>['verdict'];

export function publicationFailureJson(verdict: PublicationFailure): string {
	return JSON.stringify({ verdict });
}

// Operations that failed before their verdict was stored report `absent`.
export function publicationFailure(
	resultJson: string | null
): PublicationFailure {
	const parsed =
		resultJson === null
			? undefined
			: publicationFailureSchema.safeParse(JSON.parse(resultJson)).data;
	return parsed?.verdict ?? 'absent';
}

function pruneWakeTime(pruneAfter: number, notBefore: number): number {
	if (pruneAfter <= notBefore) {
		return pruneAfter;
	}

	return Math.ceil(pruneAfter / pruneWakeWindowMs) * pruneWakeWindowMs;
}

export class PublicationStore {
	readonly #context: ServerContext;
	constructor(context: ServerContext) {
		this.#context = context;
	}

	/**
	Returns the operation as every reader sees it. An accepted operation of a
	removed cache is read as failed with `absent`, which is the outcome that the
	teardown drain or the expiry pass later stores for it.
	*/
	get(id: UploadId) {
		if (!publicationIdSchema.safeParse(id).success) {
			return;
		}
		const operation = this.#context.db
			.select()
			.from(schema.publicationOperations)
			.where(eq(schema.publicationOperations.id, id))
			.get();
		if (
			operation?.state !== 'accepted' ||
			!this.#context.cacheRepository.isRemoved(operation.cacheId)
		) {
			return operation;
		}

		return {
			...operation,
			state: 'failed' as const,
			resultJson: publicationFailureJson('absent')
		};
	}

	/**
	Stores the failure of an accepted operation whose cache has been removed.
	Returns whether the operation was such an operation.
	*/
	failIfCacheRemoved(
		operation: Pick<
			typeof schema.publicationOperations.$inferSelect,
			'id' | 'state' | 'cacheId'
		>
	): boolean {
		if (
			operation.state !== 'accepted' ||
			!this.#context.cacheRepository.isRemoved(operation.cacheId)
		) {
			return false;
		}

		this.fail(operation.id, 'absent');

		return true;
	}

	assertLive(id: UploadId, now = Date.now()): void {
		const operation = this.get(id);
		if (operation === undefined || operation.state === 'servable') {
			return;
		}
		if (operation.state === 'failed') {
			throw new PublicationConflictError(
				'The publication failed. Start a fresh push.'
			);
		}
		if (
			operation.state === 'expired' ||
			Date.parse(operation.recoveryDeadline) <= now
		) {
			throw new PublicationRecoveryExpiredError();
		}
	}

	graceDeadline(id: UploadId, candidate: IsoTimestamp): IsoTimestamp {
		this.#context.db
			.update(schema.publicationOperations)
			.set({
				graceDeadline: sql`coalesce(${schema.publicationOperations.graceDeadline}, ${candidate})`
			})
			.where(eq(schema.publicationOperations.id, id))
			.run();
		return this.get(id)?.graceDeadline ?? candidate;
	}

	complete(
		pending: Pick<
			typeof schema.pendingUploads.$inferSelect,
			'id' | 'cacheId' | 'metadataJson'
		>
	): void {
		const operation = this.get(pending.id);
		if (operation === undefined) {
			return;
		}
		// An accepted operation of a removed cache reads as failed. Store that
		// outcome; a stored failure is left as it is.
		if (operation.state === 'failed') {
			this.fail(pending.id, 'absent');
			return;
		}
		const metadata = parseStoredUploadPathMetadata(
			pending.id,
			pending.metadataJson
		);
		const identity = and(
			eq(schema.narInfos.cacheId, pending.cacheId),
			eq(schema.narInfos.storePathHash, metadata.storePathHash)
		);
		const result = this.#context.db
			.select({
				storePathHash: schema.narInfos.storePathHash,
				narHash: schema.narInfos.narHash,
				generation: schema.narInfos.generation
			})
			.from(schema.narInfos)
			.where(identity)
			.get();
		this.finish(pending.id, 'servable', JSON.stringify(result));
	}

	finish(
		id: UploadId,
		state: 'accepted' | 'servable' | 'failed' | 'expired',
		resultJson?: string
	): void {
		if (!publicationIdSchema.safeParse(id).success) {
			return;
		}
		this.#context.db
			.update(schema.publicationOperations)
			.set({ state, resultJson })
			.where(
				and(
					eq(schema.publicationOperations.id, id),
					eq(schema.publicationOperations.state, 'accepted')
				)
			)
			.run();
	}

	fail(id: UploadId, verdict: PublicationFailure): void {
		this.finish(id, 'failed', publicationFailureJson(verdict));
	}

	prune(now: string, limit = maxTerminalPublicationsPrunedPerRun): void {
		const ids = this.#context.db
			.select({ id: schema.publicationOperations.id })
			.from(schema.publicationOperations)
			.where(
				and(
					sql`${schema.publicationOperations.state} IN ('servable', 'failed', 'expired')`,
					lte(schema.publicationOperations.pruneAfter, now)
				)
			)
			.limit(limit)
			.all();
		for (const { id } of ids) {
			this.#context.db
				.delete(schema.publicationOperations)
				.where(eq(schema.publicationOperations.id, id))
				.run();
		}
	}

	// Wake for the next recovery deadline or the next terminal record to prune.
	// A pass that reached its prune limit leaves records that are already due,
	// so the alarm then fires at `notBefore` and the next pass continues. A
	// record that becomes due after `notBefore` is pruned at the next multiple
	// of `pruneWakeWindowMs`. Recovery deadlines are armed exactly.
	async armRecoveryAlarm(notBefore: number): Promise<void> {
		const deadline = this.#context.db
			.select({ at: schema.publicationOperations.recoveryDeadline })
			.from(schema.publicationOperations)
			.where(eq(schema.publicationOperations.state, 'accepted'))
			.orderBy(asc(schema.publicationOperations.recoveryDeadline))
			.limit(1)
			.get();
		const pruneTimes = terminalPublicationStates.map((state) =>
			this.#context.db
				.select({ at: schema.publicationOperations.pruneAfter })
				.from(schema.publicationOperations)
				.where(eq(schema.publicationOperations.state, state))
				.orderBy(asc(schema.publicationOperations.pruneAfter))
				.limit(1)
				.get()
		);
		const times = [
			...(deadline === undefined ? [] : [Date.parse(deadline.at)]),
			...pruneTimes
				.filter((next) => next !== undefined)
				.map((next) => pruneWakeTime(Date.parse(next.at), notBefore))
		];
		if (times.length === 0) {
			return;
		}
		await armAlarmNoLaterThan(
			this.#context.ctx.storage,
			Math.max(notBefore, Math.min(...times))
		);
	}
}
