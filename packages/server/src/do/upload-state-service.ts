import { type Logger } from '@cupboard/logger';
import {
	type NixSha256HashString,
	type TenantId
} from '@cupboard/nix-store/scalars';
import { isoTimestamp } from '@cupboard/protocol/scalars';
import {
	type SessionId,
	type UploadId,
	uploadIdSchema,
	type UploadPathNegotiation
} from '@cupboard/protocol/upload';
import { mapWithConcurrency } from '@cupboard/shared/concurrency';
import {
	and,
	eq,
	getTableColumns,
	inArray,
	isNotNull,
	isNull,
	notInArray,
	or,
	sql
} from 'drizzle-orm';
import { z } from 'zod';

import {
	abandonWrittenBlob,
	type CanonicalIncarnation,
	commitStagedBlobPromotion,
	reserveCanonicalIncarnation,
	type StagedBlobPromotion,
	stagePromotedBlob,
	stageWrittenBlob
} from '../blob/promote-blob.ts';
import { type ResolvedCache } from '../db/cache.ts';
import * as d1Schema from '../db/d1-schema.ts';
import * as schema from '../db/schema.ts';
import { narObjectKey, type R2ObjectKey } from '../http/http.ts';

import { armAlarmNoLaterThan } from './alarm.ts';
import {
	batchNonEmpty,
	chunk,
	maxOutgoingConnections,
	presentNarObjects
} from './bulk.ts';
import { type ServerContext } from './context.ts';
import { jsonValueList, jsonValueLists } from './json-list.ts';
import {
	concludePromotion,
	parsePromotionRecord,
	type PromotionRecord,
	type UploadConclusion
} from './promotion-record.ts';
import { PublicationStore } from './publication-store.ts';
import {
	readableReferenceSelect,
	type ReusableReference,
	reusableReference,
	type ReuseAuthority
} from './reuse-authority.ts';
import { requireSubrequestsFor } from './subrequest-slice.ts';
import { type CanonicalBlob } from './upload-metadata.ts';
import { WorkSequenceService } from './work-sequence-service.ts';

type BlobStateRow = typeof d1Schema.blobState.$inferSelect;
type PendingUploadRow = typeof schema.pendingUploads.$inferSelect;

// Negotiation offers a reuse commit from D1 rows, which cannot show that the
// canonical object is gone. A key under this prefix records a NAR hash whose
// object a reuse commit found missing, so that negotiation plans an upload for
// it instead. The value is the time until which the record applies. After an
// hour, negotiation offers reuse again, and a commit that finds the object
// still missing records the hash again.
const missingCanonicalNarPrefix = 'uploads:missing-canonical-nar:';
const pendingNarRefreshPrefix = 'uploads:pending-nar-refresh:';
const pendingNarRefreshMigrationCursorKey =
	'uploads:pending-nar-refresh-migration-cursor';
const missingCanonicalNarTtlMs = 60 * 60 * 1000;
// Durable Object storage reads at most this many keys in one call.
const maxStorageKeysPerGet = 128;

function missingCanonicalNarKey(narHash: NixSha256HashString): string {
	return `${missingCanonicalNarPrefix}${narHash}`;
}

// Terminal rows remain authoritative during their observation window.
// Overlapping verification passes must not reopen them.
export function isAwaitingVerdict(
	row: Pick<typeof schema.pendingUploads.$inferSelect, 'verdict'>
): boolean {
	return row.verdict === 'pending' || row.verdict === 'committing';
}

// What clearing an upload with an `absent` outcome does to its publication
// operation.
export type AbsentPublication =
	'keep-publication-accepted' | 'fail-publication';

export class UploadStateService {
	// Whether this instance has imported every marker of an older build. This
	// build sets the row's flag before it writes a marker, so no marker that it
	// writes later needs the import.
	private hasImportedNarRefreshMarkers = false;
	readonly #context: ServerContext;
	constructor(context: ServerContext) {
		this.#context = context;
	}

	private setPendingNarRefresh(uploadId: UploadId): boolean {
		const rows = this.#context.db
			.update(schema.pendingUploads)
			.set({ narRefreshPending: true })
			.where(eq(schema.pendingUploads.id, uploadId))
			.returning({ id: schema.pendingUploads.id })
			.all();
		return rows.length === 1;
	}

	// Reuse visibility is tenant-scoped. Joining through `tenant_blob` exposes a
	// canonical blob only after this tenant has established its own presence edge,
	// so another tenant's identical bytes cannot become an existence oracle.
	// Within the tenant, a blob is reusable only through a reference that the
	// authority permits, so a push cannot publish bytes that it cannot read.
	private async reusableBlobStates(
		tenant: TenantId,
		narHashes: readonly NixSha256HashString[],
		authority: ReuseAuthority
	): Promise<Map<NixSha256HashString, BlobStateRow>> {
		const batches = await mapWithConcurrency(
			jsonValueLists(narHashes),
			maxOutgoingConnections,
			(list) => {
				const filter = and(
					eq(d1Schema.tenantBlob.tenant, tenant),
					inArray(d1Schema.tenantBlob.narHash, list)
				);

				const joinOn = eq(
					d1Schema.blobState.narHash,
					d1Schema.tenantBlob.narHash
				);

				// A D1 batch returns each row as an object keyed by column name, so a
				// name that both joined tables use, such as `nar_hash`, appears once
				// and shifts the remaining columns. Select only `blob_state` columns.
				return this.#context.d1.batch([
					this.#context.d1
						.select(getTableColumns(d1Schema.blobState))
						.from(d1Schema.tenantBlob)
						.innerJoin(d1Schema.blobState, joinOn)
						.where(filter),
					readableReferenceSelect(this.#context.d1, tenant, list)
				]);
			}
		);

		const permitted = authority.permittedNarHashes(
			batches.flatMap(([, references]) =>
				references.map((row) => reusableReference(row))
			)
		);
		const rows = batches
			.flatMap(([owned]) => owned)
			.filter((row) => permitted.has(row.narHash));

		return new Map(rows.map((row) => [row.narHash, row]));
	}

	private async blobStatesByNarHash(
		narHashes: readonly NixSha256HashString[]
	): Promise<Map<NixSha256HashString, BlobStateRow>> {
		const batches = await mapWithConcurrency(
			jsonValueLists(narHashes),
			maxOutgoingConnections,
			(list) =>
				this.#context.d1
					.select()
					.from(d1Schema.blobState)
					.where(inArray(d1Schema.blobState.narHash, list))
					.all()
		);

		return new Map(batches.flat().map((row) => [row.narHash, row]));
	}

	// Negotiation deletes an expired record only for a NAR hash that it
	// considers again. Each new record therefore also deletes up to one page of
	// expired records, so records for NARs that are never negotiated again do not
	// stay in storage.
	private async deleteExpiredMissingRecords(now: number): Promise<void> {
		const records = await this.#context.ctx.storage.list({
			prefix: missingCanonicalNarPrefix,
			limit: maxStorageKeysPerGet
		});
		const expired = records
			.entries()
			.filter(([, until]) => {
				const parsed = z.number().safeParse(until);

				return !parsed.success || parsed.data <= now;
			})
			.map(([key]) => key)
			.toArray();

		if (expired.length > 0) {
			await this.#context.ctx.storage.delete(expired);
		}
	}

	private async deleteNarRefreshMarker(uploadId: UploadId): Promise<void> {
		const key = `${pendingNarRefreshPrefix}${uploadId}`;
		if ((await this.#context.ctx.storage.get(key)) !== undefined) {
			await this.#context.ctx.storage.delete(key);
		}
	}

	private async deleteNarRefreshMarkerBestEffort(
		uploadId: UploadId,
		logger: UploadConclusion['logger']
	): Promise<void> {
		try {
			await this.deleteNarRefreshMarker(uploadId);
		} catch (error) {
			// The row is already gone, so re-enable the orphan sweep to reclaim the
			// marker on the next alarm without skipping the caller's notification.
			this.hasImportedNarRefreshMarkers = false;
			logger.warn('legacy NAR refresh marker could not be deleted', {
				uploadId,
				error
			});
		}
	}

	private async clearPendingUploadAndRefresh(
		uploadId: UploadId,
		conclusion: UploadConclusion,
		owner?: string
	): Promise<PendingUploadRow | undefined> {
		const cleared = await this.clearPendingUpload(uploadId, conclusion, owner);
		if (cleared === undefined) {
			return undefined;
		}
		await this.deleteNarRefreshMarkerBestEffort(uploadId, conclusion.logger);
		return cleared;
	}

	// Negotiation and admission clear armed timers before they answer a reuse
	// entry. The reaper can arm a timer again if the blob loses its last
	// reference before the commit adds a new one.
	async clearReaperTimers(
		narHashes: readonly NixSha256HashString[]
	): Promise<void> {
		if (narHashes.length === 0) {
			return;
		}

		await mapWithConcurrency(
			jsonValueLists(narHashes),
			maxOutgoingConnections,
			(list) =>
				this.#context.d1
					.update(d1Schema.blobState)
					.set({ deleteAfter: sql`null` })
					.where(
						and(
							inArray(d1Schema.blobState.narHash, list),
							isNotNull(d1Schema.blobState.deleteAfter)
						)
					)
					.run()
		);
	}

	/**
	Records that the canonical object of a live blob is missing, so that
	negotiation plans an upload for the NAR instead of a reuse commit.
	*/
	async markCanonicalNarMissing(narHash: NixSha256HashString): Promise<void> {
		const now = Date.now();

		await this.#context.ctx.storage.put(
			missingCanonicalNarKey(narHash),
			now + missingCanonicalNarTtlMs
		);
		await this.deleteExpiredMissingRecords(now);
	}

	/**
	Removes the record for a NAR hash once an upload has promoted its bytes to
	a live object.
	*/
	async clearCanonicalNarMissing(narHash: NixSha256HashString): Promise<void> {
		await this.#context.ctx.storage.delete(missingCanonicalNarKey(narHash));
	}

	async markPendingNarRefresh(uploadId: UploadId): Promise<void> {
		if (!this.setPendingNarRefresh(uploadId)) {
			return;
		}
		// Older builds read this key after canonical activation. Re-enable the
		// orphan sweep so a row removed outside `clearPendingUpload` (such as by
		// expiry or teardown) still reclaims its marker on the next alarm.
		await this.#context.ctx.storage.put(
			`${pendingNarRefreshPrefix}${uploadId}`,
			true
		);
		this.hasImportedNarRefreshMarkers = false;
	}

	hasPendingNarRefresh(uploadId: UploadId): boolean {
		return (
			this.#context.db
				.select({ pending: schema.pendingUploads.narRefreshPending })
				.from(schema.pendingUploads)
				.where(eq(schema.pendingUploads.id, uploadId))
				.get()?.pending ?? false
		);
	}

	clearPendingNarRefresh(uploadId: UploadId): void {
		this.#context.db
			.update(schema.pendingUploads)
			.set({ narRefreshPending: false })
			.where(eq(schema.pendingUploads.id, uploadId))
			.run();
	}

	async clearDeliveredNarRefresh(uploadId: UploadId): Promise<void> {
		await this.deleteNarRefreshMarker(uploadId);
		this.clearPendingNarRefresh(uploadId);
	}

	async migratePendingNarRefreshMarkers(uploadId?: UploadId): Promise<void> {
		if (uploadId === undefined && this.hasImportedNarRefreshMarkers) {
			return;
		}

		const key = `${pendingNarRefreshPrefix}${uploadId ?? ''}`;
		const cursor =
			uploadId === undefined
				? await this.#context.ctx.storage.get<string>(
						pendingNarRefreshMigrationCursorKey
					)
				: undefined;
		const records =
			uploadId === undefined
				? await this.#context.ctx.storage.list({
						prefix: pendingNarRefreshPrefix,
						limit: maxStorageKeysPerGet,
						...(cursor !== undefined && { startAfter: cursor })
					})
				: await this.#context.ctx.storage.get([key]);
		const obsolete: string[] = [];
		let retained = 0;
		for (const [key, pending] of records) {
			const parsedUploadId = uploadIdSchema.safeParse(
				key.slice(pendingNarRefreshPrefix.length)
			);
			if (
				pending === true &&
				parsedUploadId.success &&
				this.setPendingNarRefresh(parsedUploadId.data)
			) {
				retained += 1;
				continue;
			}
			obsolete.push(key);
		}
		if (obsolete.length > 0) {
			await this.#context.ctx.storage.delete(obsolete);
		}
		if (uploadId !== undefined) {
			return;
		}
		const last = records.keys().toArray().at(-1);
		if (last !== undefined && records.size === maxStorageKeysPerGet) {
			await this.#context.ctx.storage.put(
				pendingNarRefreshMigrationCursorKey,
				last
			);
			await armAlarmNoLaterThan(this.#context.ctx.storage, Date.now());
			return;
		}
		if (cursor !== undefined) {
			await this.#context.ctx.storage.delete(
				pendingNarRefreshMigrationCursorKey
			);
		}
		// Only skip future scans once a full pass from the start finds no live
		// marker left in storage. Any live marker can outlive its row if a later
		// teardown or expiry deletes the row directly.
		this.hasImportedNarRefreshMarkers = cursor === undefined && retained === 0;
	}

	/**
	The reusable blobs, without those whose canonical object a reuse commit
	recently found missing. Expired records are deleted.
	*/
	async withoutMissingCanonicalNars<T>(
		reusable: ReadonlyMap<NixSha256HashString, T>,
		shouldCleanup = true
	): Promise<ReadonlyMap<NixSha256HashString, T>> {
		const now = Date.now();
		const missing = new Set<NixSha256HashString>();
		const expired: string[] = [];

		for (const narHashes of chunk(
			reusable.keys().toArray(),
			maxStorageKeysPerGet
		)) {
			const records = await this.#context.ctx.storage.get(
				narHashes.map((narHash) => missingCanonicalNarKey(narHash))
			);

			for (const narHash of narHashes) {
				const until = z
					.number()
					.safeParse(records.get(missingCanonicalNarKey(narHash)));

				if (!until.success) {
					continue;
				}

				if (until.data > now) {
					missing.add(narHash);
				} else {
					expired.push(missingCanonicalNarKey(narHash));
				}
			}
		}

		if (shouldCleanup && expired.length > 0) {
			await this.#context.ctx.storage.delete(expired);
		}

		if (missing.size === 0) {
			return reusable;
		}

		return new Map(
			reusable.entries().filter(([narHash]) => !missing.has(narHash))
		);
	}

	// Promotion writes the canonical object before `blob_state` and the reaper
	// deletes `blob_state` before the object, so a row means the object was
	// created and has not yet been deliberately removed. It does not mean the
	// object is present: the reaper's `demoteMissingBlobs` pass finds rows whose
	// object has gone. A caller that answers `skip` from this set must also check
	// the canonical object in R2.
	async presentNarHashes(
		narHashes: readonly NixSha256HashString[]
	): Promise<Set<NixSha256HashString>> {
		const unique = [...new Set(narHashes)];

		if (unique.length === 0) {
			return new Set();
		}

		const states = await this.blobStatesByNarHash(unique);

		return new Set(states.keys());
	}

	async presentCanonicalNars(
		narHashes: readonly NixSha256HashString[]
	): Promise<ReadonlySet<NixSha256HashString>> {
		const unique = [...new Set(narHashes)];

		if (unique.length === 0) {
			return new Set();
		}

		requireSubrequestsFor(
			unique.length + jsonValueLists(unique).length,
			'upload negotiation'
		);
		const states = await this.blobStatesByNarHash(unique);

		return presentNarObjects(
			this.#context.env.BLOBS,
			states.values().toArray()
		);
	}

	/**
	Removes the upload row while `owner` owns its claim, or while nobody does
	when `owner` is absent. When the row was still in verification, this
	concludes the upload's promotion with `conclusion`.

	An `absent` outcome leaves a publication operation accepted so the client
	can publish it again, unless `absentPublication` is `fail-publication`.

	Returns the deleted row. Its session is the one that the client attached
	last, which can differ from a copy of the row read earlier.
	*/
	async clearPendingUpload(
		uploadId: UploadId,
		conclusion: UploadConclusion,
		owner?: string,
		absentPublication: AbsentPublication = 'keep-publication-accepted'
	): Promise<PendingUploadRow | undefined> {
		const deleted = this.clearPendingUploadRow(
			uploadId,
			conclusion,
			owner,
			absentPublication
		);
		if (deleted === undefined) {
			return undefined;
		}
		await this.concludeClearedUpload(deleted, conclusion);
		if (deleted.narRefreshPending) {
			await this.deleteNarRefreshMarkerBestEffort(uploadId, conclusion.logger);
		}
		return deleted;
	}

	/**
	The local part of {@link clearPendingUpload}: it removes the row and records
	the publication operation's outcome in one transaction. The caller then
	passes the deleted row to {@link concludeClearedUpload}, which writes to D1,
	so a caller inside the input gate can do that after the gate.
	*/
	clearPendingUploadRow(
		uploadId: UploadId,
		conclusion: UploadConclusion,
		owner?: string,
		absentPublication: AbsentPublication = 'keep-publication-accepted'
	): PendingUploadRow | undefined {
		return this.#context.db.transaction(() => {
			const [deleted] = this.#context.db
				.delete(schema.pendingUploads)
				.where(
					and(
						eq(schema.pendingUploads.id, uploadId),
						owner === undefined
							? isNull(schema.pendingUploads.claimOwner)
							: eq(schema.pendingUploads.claimOwner, owner)
					)
				)
				.returning()
				.all();

			if (deleted === undefined) {
				return;
			}

			const operations = new PublicationStore(this.#context);
			if (conclusion.outcome === 'servable') {
				operations.complete(deleted);
			} else if (
				absentPublication === 'keep-publication-accepted' &&
				conclusion.outcome === 'absent'
			) {
				operations.finish(uploadId, 'accepted');
			} else {
				operations.fail(uploadId, conclusion.outcome);
			}

			return deleted;
		});
	}

	async concludeClearedUpload(
		deleted: PendingUploadRow,
		conclusion: UploadConclusion
	): Promise<void> {
		// A terminal row concluded its promotion when it became terminal.
		if (deleted.verdict === 'pending' || deleted.verdict === 'committing') {
			await concludePromotion(this.#context.d1, deleted, conclusion);
		}
	}

	/**
	Replaces the upload's promotion record while `owner` owns its claim.
	Returns whether the record was replaced.
	*/
	recordPromotion(
		uploadId: UploadId,
		owner: string,
		update: (current: PromotionRecord | undefined) => PromotionRecord
	): boolean {
		const owned = and(
			eq(schema.pendingUploads.id, uploadId),
			eq(schema.pendingUploads.claimOwner, owner)
		);
		const row = this.#context.db
			.select({ promotionJson: schema.pendingUploads.promotionJson })
			.from(schema.pendingUploads)
			.where(owned)
			.get();

		if (row === undefined) {
			return false;
		}

		const next = update(parsePromotionRecord(row.promotionJson));
		this.#context.db
			.update(schema.pendingUploads)
			.set({ promotionJson: JSON.stringify(next) })
			.where(owned)
			.run();

		return true;
	}

	// Remove an abandoned upload row only while the caller owns its claim, then
	// delete its private staging object. The orphan collector retries a failed R2
	// deletion. Reuse uploads refer to a shared canonical object, which this method
	// must not delete.
	async clearPendingUploadAndStaging(
		uploadId: UploadId,
		r2Key: R2ObjectKey,
		narHash: NixSha256HashString,
		conclusion: UploadConclusion,
		owner?: string
	): Promise<PendingUploadRow | undefined> {
		if (r2Key === narObjectKey(narHash)) {
			return this.clearPendingUploadAndRefresh(uploadId, conclusion, owner);
		}
		return this.#context.stagingDeletes.around(r2Key, async () => {
			const cleared = await this.clearPendingUploadAndRefresh(
				uploadId,
				conclusion,
				owner
			);
			if (cleared === undefined) {
				return;
			}
			await this.#context.stagingDeletes.delete(this.#context.env.BLOBS, r2Key);
			return cleared;
		});
	}

	// A new verification drive supersedes the claim lease. The retry deadline
	// and failure budget remain unchanged.
	markUploadPending(uploadId: UploadId): void {
		this.#context.db
			.update(schema.pendingUploads)
			.set({
				verdict: 'pending',
				claimedAt: sql`null`,
				claimOwner: sql`null`
			})
			.where(eq(schema.pendingUploads.id, uploadId))
			.run();
	}

	// A reconnect replaces the session associated with this upload. Verification
	// re-reads this value and sends the verdict to the latest connection.
	// A commit attaches its session before the commit pipeline checks the
	// upload's cache, so this update has to check the cache itself. It changes
	// the row only when the row belongs to the session's cache. If the upload
	// row is already gone, the update changes no row.
	attachSession(
		cache: ResolvedCache,
		uploadId: UploadId,
		sessionId: SessionId
	): void {
		this.#context.db
			.update(schema.pendingUploads)
			.set({ sessionId })
			.where(
				and(
					eq(schema.pendingUploads.id, uploadId),
					eq(schema.pendingUploads.cacheId, cache.id)
				)
			)
			.run();
	}

	// Deferred uploads have returned their entry credit, but verification can
	// exceed the socket idle interval. The idle-close pass uses this set to keep
	// their current sessions open. The verdict index limits the read to `pending`
	// and `committing` rows.
	sessionsAwaitingVerdict(): ReadonlySet<SessionId> {
		const liveVerdict = or(
			eq(schema.pendingUploads.verdict, 'pending'),
			eq(schema.pendingUploads.verdict, 'committing')
		);
		const rows = this.#context.db
			.selectDistinct({ sessionId: schema.pendingUploads.sessionId })
			.from(schema.pendingUploads)
			.where(and(isNotNull(schema.pendingUploads.sessionId), liveVerdict))
			.all();

		return new Set(rows.flatMap((row) => row.sessionId ?? []));
	}

	// Started commits of the same path and NAR share one reservation. A commit
	// that `releaseStartedCommit` released does not count.
	// `pending_upload_unreleased_commit_idx` lists only the started commits that
	// were not released, by cache, path and NAR hash, so the query reads at most
	// two of its rows: this upload's and one other. SQLite would choose an index
	// that also lists released commits, so the query names this one.
	hasOtherStartedCommit(
		uploadId: UploadId,
		cache: ResolvedCache,
		metadata: Pick<UploadPathNegotiation, 'storePathHash' | 'narHash'>
	): boolean {
		const others = this.#context.db.all<{ id: UploadId }>(
			sql`SELECT id FROM pending_upload INDEXED BY pending_upload_unreleased_commit_idx
			    WHERE cache_id = ${cache.id}
			      AND json_extract(metadata_json, '$.storePathHash') = ${metadata.storePathHash}
			      AND nar_hash = ${metadata.narHash}
			      AND verdict IN ('committing', 'pending')
			      AND commit_released = 0
			      AND id <> ${uploadId}
			    LIMIT 1`
		);

		return others.length > 0;
	}

	/**
	Records that a failed upload no longer shares the reservation that its
	commit started with. Call it inside the gate that decides to fail the
	upload. The upload's pending row can stay for some time after that gate,
	and another upload of the same reservation must not keep the row for it.

	The commit counts as started again when it starts again or a verification
	pass claims the row. A repair's new commit of the same operation has a new
	pending row, which counts.
	*/
	releaseStartedCommit(uploadId: UploadId): void {
		this.#context.db
			.update(schema.pendingUploads)
			.set({ commitReleased: true })
			.where(eq(schema.pendingUploads.id, uploadId))
			.run();
	}

	// Whether an upload outside `excluded` is marked `committing`. Reads at most
	// one entry of `pending_upload_verdict_idx` beyond the excluded uploads.
	hasCommittingUploads(excluded: readonly UploadId[]): boolean {
		const notExcluded =
			excluded.length === 0
				? undefined
				: notInArray(schema.pendingUploads.id, jsonValueList(excluded));
		const first = this.#context.db
			.select({ id: schema.pendingUploads.id })
			.from(schema.pendingUploads)
			.where(and(eq(schema.pendingUploads.verdict, 'committing'), notExcluded))
			.limit(1)
			.get();
		return first !== undefined;
	}

	// Set this marker before reservation or promotion. After a crash, verification
	// re-drives `committing`; a null verdict still means that commit work has not
	// begun.
	markUploadCommitting(uploadId: UploadId): void {
		this.#context.db.transaction((tx) => {
			tx.update(schema.pendingUploads)
				.set({
					verdict: 'committing',
					commitStartedSequence: sql`coalesce(${schema.pendingUploads.commitStartedSequence}, ${new WorkSequenceService(tx).allocate()})`,
					committedAt: sql`coalesce(${schema.pendingUploads.committedAt}, ${isoTimestamp(new Date())})`,
					claimedAt: sql`null`,
					claimOwner: sql`null`,
					commitReleased: false
				})
				.where(eq(schema.pendingUploads.id, uploadId))
				.run();
		});
	}

	// Keep a deferred upload's terminal verdict so `push --wait` and the status
	// endpoint can report it. The distinct mismatch and over-quota values prevent
	// a quota refusal from being reported as invalid content.
	async markUploadTerminal(
		uploadId: UploadId,
		verdict: 'servable' | 'mismatch' | 'over-quota',
		logger: Logger,
		owner?: string
	): Promise<boolean> {
		// Start a new observation window because verification can finish after the
		// upload's original expiry. GC removes the row after this window.
		const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
		const awaitingFilter = or(
			eq(schema.pendingUploads.verdict, 'pending'),
			eq(schema.pendingUploads.verdict, 'committing')
		);
		const ownerFilter =
			owner === undefined
				? isNull(schema.pendingUploads.claimOwner)
				: eq(schema.pendingUploads.claimOwner, owner);

		const settled = this.#context.db.transaction(() => {
			const updated = this.#context.db
				.update(schema.pendingUploads)
				.set({
					verdict,
					acceptedExpiresAt: sql`coalesce(${schema.pendingUploads.acceptedExpiresAt}, ${schema.pendingUploads.expiresAt})`,
					expiresAt: isoTimestamp(expiresAt)
				})
				.where(
					and(
						eq(schema.pendingUploads.id, uploadId),
						awaitingFilter,
						ownerFilter
					)
				)
				.returning()
				.all();
			const [settled] = updated;

			if (settled === undefined) {
				return;
			}

			if (verdict === 'servable') {
				new PublicationStore(this.#context).complete(settled);
			} else {
				new PublicationStore(this.#context).fail(uploadId, verdict);
			}
			return settled;
		});
		if (settled === undefined) {
			return false;
		}

		await concludePromotion(this.#context.d1, settled, {
			logger,
			outcome: verdict
		});

		return true;
	}

	/**
	The readable references to the listed NARs, from every cache in the
	tenant.
	*/
	async readableReferences(
		narHashes: readonly NixSha256HashString[]
	): Promise<ReusableReference[]> {
		const unique = [...new Set(narHashes)];
		const tenant = this.#context.requireTenant();
		const pages = await batchNonEmpty(
			this.#context.d1,
			jsonValueLists(unique).map((list) =>
				readableReferenceSelect(this.#context.d1, tenant, list)
			)
		);

		return pages.flat().map((row) => reusableReference(row));
	}

	// Preview must not change a reaper timer merely by reporting possible reuse, so
	// it reads tenant-visible canonical blobs without claiming them.
	async peekReusableBlobs(
		narHashes: readonly NixSha256HashString[],
		authority: ReuseAuthority
	): Promise<Map<NixSha256HashString, BlobStateRow>> {
		const unique = [...new Set(narHashes)];

		if (unique.length === 0) {
			return new Map();
		}

		const tenant = this.#context.requireTenant();

		return this.reusableBlobStates(tenant, unique, authority);
	}

	// Negotiate can direct the client to commit against each returned canonical
	// object. Cancel any armed reaper timer before returning so the object survives
	// until commit binds the new reference. Read-only callers must use
	// {@link peekReusableBlobs}.
	async findReusableBlobs(
		narHashes: readonly NixSha256HashString[],
		authority: ReuseAuthority
	): Promise<Map<NixSha256HashString, BlobStateRow>> {
		const blobStates = await this.peekReusableBlobs(narHashes, authority);

		if (blobStates.size === 0) {
			return blobStates;
		}

		const fence = blobStates
			.values()
			.filter((state) => state.deleteAfter !== null)
			.map((state) => state.narHash)
			.toArray();

		await this.clearReaperTimers(fence);

		return blobStates;
	}

	// Write verified bytes to a physical R2 object. The caller commits the returned
	// promotion only while it still owns the upload claim.
	stageStagingBlob(
		stagingKey: R2ObjectKey,
		metadata: UploadPathNegotiation,
		blob: CanonicalBlob | undefined,
		reservationOwner: string,
		isStillOwned: () => boolean
	): Promise<StagedBlobPromotion | undefined> {
		return stagePromotedBlob(
			this.#context.d1,
			this.#context.env.BLOBS,
			stagingKey,
			{ narHash: metadata.narHash, narSize: metadata.narSize },
			blob,
			reservationOwner,
			isStillOwned
		);
	}

	reserveCanonicalWrite(
		narHash: NixSha256HashString,
		reservationOwner: string
	): Promise<CanonicalIncarnation> {
		return reserveCanonicalIncarnation(
			this.#context.d1,
			narHash,
			reservationOwner
		);
	}

	// Prepare the promotion of an object that verification wrote at a reserved
	// incarnation. The caller commits it only while it still owns the claim.
	stageWrittenBlob(
		metadata: UploadPathNegotiation,
		incarnation: number,
		reservationOwner: string,
		isStillOwned: () => boolean
	): Promise<StagedBlobPromotion | undefined> {
		return stageWrittenBlob(
			this.#context.d1,
			this.#context.env.BLOBS,
			{ narHash: metadata.narHash, narSize: metadata.narSize },
			incarnation,
			reservationOwner,
			isStillOwned
		);
	}

	abandonWrittenBlob(
		narHash: NixSha256HashString,
		incarnation: number,
		reservationOwner: string
	): Promise<void> {
		return abandonWrittenBlob(
			this.#context.d1,
			narHash,
			incarnation,
			reservationOwner
		);
	}

	commitStagingBlob(
		staged: StagedBlobPromotion,
		isStillOwned: () => boolean = () => true
	): Promise<'live' | 'retired'> {
		return commitStagedBlobPromotion(this.#context.d1, staged, isStillOwned);
	}
}
