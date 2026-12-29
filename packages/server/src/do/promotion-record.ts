import { type Logger } from '@cupboard/logger';
import { type NixSha256HashString } from '@cupboard/nix-store/scalars';
import { type UploadStatusResponse } from '@cupboard/protocol/upload';
import { type DrizzleD1Database } from 'drizzle-orm/d1';
import { z } from 'zod';

import { abandonWrittenBlob } from '../blob/promote-blob.ts';
import * as d1Schema from '../db/d1-schema.ts';
import * as schema from '../db/schema.ts';
import { withSpan } from '../observability/span.ts';

import { parseStoredUploadPathMetadata } from './upload-metadata.ts';

type PendingUploadRow = typeof schema.pendingUploads.$inferSelect;

const promotionRecordSchema = z.strictObject({
	mode: z.enum(['fused', 'copy']),
	bytes: z.number().int().nonnegative().optional(),
	durationMs: z.number().nonnegative().optional(),
	r2ErrorCode: z.number().int().optional(),
	reservation: z
		.strictObject({
			incarnation: z.number().int().positive(),
			owner: z.string()
		})
		.optional()
});

/**
The latest attempt to create an upload's canonical object, as the upload row
stores it. In `fused` mode the queue consumer writes the object while it
verifies the staged object; in `copy` mode the Durable Object copies the
staged object after verification. `bytes` and `durationMs` describe the R2
transfer once the attempt has reported it, and `r2ErrorCode` is the code of
the R2 error that stopped the attempt.

`reservation` is an incarnation that the queue consumer was allowed to write
and that no promotion has activated. The upload gives it up when the upload
row leaves verification.
*/
export type PromotionRecord = z.output<typeof promotionRecordSchema>;

/**
Parses a stored promotion record, or returns `undefined` when the row has
none or this build cannot read it.
*/
export function parsePromotionRecord(
	promotionJson: string | null
): PromotionRecord | undefined {
	if (promotionJson === null) {
		return undefined;
	}

	let document: unknown;

	try {
		document = JSON.parse(promotionJson);
	} catch {
		return undefined;
	}

	const parsed = promotionRecordSchema.safeParse(document);

	return parsed.success ? parsed.data : undefined;
}

/**
The status with which an upload leaves verification.
*/
export type UploadOutcome = Exclude<UploadStatusResponse['status'], 'pending'>;

/**
The logger for an upload's terminal transition and the status with which the
upload leaves verification.
*/
export interface UploadConclusion {
	readonly logger: Logger;
	readonly outcome: UploadOutcome;
}

/**
The path that one upload provides.
*/
export interface PromotedPath {
	readonly uploadId: string;
	readonly storePathHash: string;
	readonly narHash: NixSha256HashString;
}

/**
Facts of a failed or interrupted promotion attempt.
*/
export interface FailedPromotionAttempt {
	readonly mode: PromotionRecord['mode'];
	readonly outcome: 'failed' | 'aborted';
	readonly bytes: number;
	readonly durationMs: number;
	readonly r2ErrorCode?: number;
}

/**
Reports a failed or interrupted promotion attempt. The upload's terminal
transition reports the final outcome separately through `concludePromotion`.
*/
export function logPromotionAttemptFailed(
	logger: Logger,
	path: PromotedPath,
	attempt: FailedPromotionAttempt
): void {
	logger.info('nar promotion attempt failed', { ...path, ...attempt });
}

/**
Records the promotion of an upload that has just left verification on a
`nar-promotion` span, then gives up a reserved incarnation that no promotion
activated. Call it once, from the transition that removed the upload from
verification. An upload without a promotion record never started a
promotion and records no span. One pass can conclude several uploads, so each
upload has its own span.

A failure to give up the incarnation is logged and otherwise ignored. The
registry's recovery pass later activates such an incarnation.
*/
export async function concludePromotion(
	d1: DrizzleD1Database<typeof d1Schema>,
	upload: PendingUploadRow,
	conclusion: UploadConclusion
): Promise<void> {
	const { outcome } = conclusion;
	const record = parsePromotionRecord(upload.promotionJson);

	if (record === undefined) {
		return;
	}

	const metadata = parseStoredUploadPathMetadata(
		upload.id,
		upload.metadataJson
	);
	const commitToServableMs =
		outcome === 'servable' && upload.committedAt !== null
			? Date.now() - Date.parse(upload.committedAt)
			: undefined;

	await withSpan(
		'nar-promotion',
		{
			'cupboard.promotion.upload_id': upload.id,
			'cupboard.promotion.store_path_hash': metadata.storePathHash,
			'cupboard.promotion.nar_hash': metadata.narHash,
			'cupboard.promotion.mode': record.mode,
			'cupboard.promotion.outcome': outcome,
			'cupboard.promotion.bytes': record.bytes,
			'cupboard.promotion.duration_ms': record.durationMs,
			'cupboard.promotion.r2_error_code': record.r2ErrorCode,
			'cupboard.promotion.commit_to_servable_ms': commitToServableMs
		},
		() =>
			giveUpReservation(d1, conclusion.logger, {
				uploadId: upload.id,
				narHash: metadata.narHash,
				reservation: record.reservation
			})
	);
}

async function giveUpReservation(
	d1: DrizzleD1Database<typeof d1Schema>,
	logger: Logger,
	{
		uploadId,
		narHash,
		reservation
	}: Pick<PromotedPath, 'uploadId' | 'narHash'> &
		Pick<PromotionRecord, 'reservation'>
): Promise<void> {
	if (reservation === undefined) {
		return;
	}

	try {
		await abandonWrittenBlob(
			d1,
			narHash,
			reservation.incarnation,
			reservation.owner
		);
	} catch (error) {
		logger.warn('reserved canonical incarnation not given up', {
			uploadId,
			narHash,
			incarnation: reservation.incarnation,
			error
		});
	}
}
