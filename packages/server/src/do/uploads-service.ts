import {
	type CacheScope,
	firstCacheGeneration,
	type NixSha256HashString,
	type RootName,
	type StorePathHash
} from '@cupboard/nix-store/scalars';
import { type AuthorizationDetails } from '@cupboard/protocol/grants';
import {
	publicationCleanupMarginMs,
	publicationIdentity,
	publicationRecoveryMs,
	publicationStagingKey
} from '@cupboard/protocol/publication';
import { type IsoTimestamp, isoTimestamp } from '@cupboard/protocol/scalars';
import {
	commitBlobDeclarationSchema,
	type PublicationEntry,
	type PushCredentialInput,
	type PushId,
	trailingEligibilitySubrequests,
	uploadConfirmBlobStateSubrequests,
	uploadConfirmMaxPathsFor,
	type UploadConfirmResponse,
	type UploadDecision,
	type UploadGraceFact,
	type UploadId,
	uploadIdSchema,
	type UploadNegotiateRequest,
	type UploadNegotiateResponse,
	type UploadPathMetadata,
	type UploadPathNegotiation,
	uploadPlanMaxPaths,
	type UploadPlanResponse,
	type UploadPreviewDecision,
	type UploadPreviewRequest,
	type UploadPreviewResponse,
	type UploadStatusResponse
} from '@cupboard/protocol/upload';
import { and, eq, inArray } from 'drizzle-orm';

import {
	pushCredentialMaxTtlSeconds,
	pushCredentialTtlSeconds
} from '../blob/push-credential.ts';
import { pushIdExpiresAtSeconds } from '../blob/push-id.ts';
import { type ResolvedCache } from '../db/cache.ts';
import { currentCacheGeneration } from '../db/cache-generation.ts';
import * as d1Schema from '../db/d1-schema.ts';
import * as schema from '../db/schema.ts';
import {
	CacheNotFoundError,
	InvalidPushIdError,
	PublicationConflictError,
	PublicationPathChangedError,
	PublicationPushExpiredError,
	PublicationRecoveryExpiredError,
	PublicationStagingDeletePendingError,
	TenantWritesStoppedError,
	UploadConfirmSubrequestsExhaustedError,
	UploadPageSplitRequiredError,
	UploadRequestLimitExceededError
} from '../errors.ts';
import {
	narObjectKey,
	r2ObjectKeySchema,
	type RequestOrigin,
	stagingObjectKey
} from '../http/http.ts';
import { rootLogger } from '../observability/logging.ts';
import { annotateActiveSpan } from '../observability/span.ts';
import { requireServedStorePaths } from '../policy/served-store.ts';

import { armAlarmNoLaterThan } from './alarm.ts';
import { type CacheRegistrationService } from './cache-registration-service.ts';
import { type ServerContext } from './context.ts';
import { type DeletionQueueService } from './deletion-queue-service.ts';
import {
	confirmGraceBatch,
	type GraceDecision,
	parseStoredGraceDecision,
	serialiseGraceDecision,
	storedGraceDeadlines
} from './grace-decision.ts';
import { jsonValueList, jsonValueLists } from './json-list.ts';
import { type NarInfoObjectsService } from './narinfo-objects-service.ts';
import {
	factsFromHints,
	type NegotiateFacts,
	type NegotiateHints
} from './negotiate-hints.ts';
import { PathReadAuthorityService } from './path-read-authority-service.ts';
import { PublicationStore } from './publication-store.ts';
import {
	type ReconcileQueueService,
	subrequestsPerReconcileRemoval
} from './reconcile-queue-service.ts';
import { type RetentionService } from './retention-service.ts';
import { type ReuseAuthority } from './reuse-authority.ts';
import { ReuseViewLookupService } from './reuse-view-lookup-service.ts';
import { type RootsService } from './roots-service.ts';
import {
	hasSubrequestsFor,
	subrequestsAvailable,
	withHeldSubrequests
} from './subrequest-slice.ts';
import { commitMetadataFromPathAndBlob } from './upload-metadata.ts';
import { type UploadStateService } from './upload-state-service.ts';

type NarInfoRow = typeof schema.narInfos.$inferSelect;
type BlobStateRow = typeof d1Schema.blobState.$inferSelect;

type ReusableBlob = Pick<
	BlobStateRow,
	'fileHash' | 'fileSize' | 'compression' | 'narSize'
>;

import { WorkSequenceService } from './work-sequence-service.ts';

const uploadTtlMs = 15 * 60 * 1000;

type PendingUploadRow = typeof schema.pendingUploads.$inferSelect;

/**
The result of a `renew-uploads` request: the uploads with a new expiry and
the uploads that the server refused to extend.
*/
export interface UploadRenewal {
	readonly renewed: UploadId[];
	readonly refused: UploadId[];
}

// Returns the new expiry for an upload, or `undefined` if the server refuses to
// renew it. The upload must belong to this cache and push, have no verdict and
// still be live. A renewal never sets the expiry later than six hours after
// negotiation, the longest lifetime of a push credential, so an abandoned
// upload still expires.
function renewedExpiry(
	row: Pick<
		PendingUploadRow,
		'id' | 'cacheId' | 'r2Key' | 'verdict' | 'createdAt' | 'expiresAt'
	>,
	cache: ResolvedCache,
	pushId: PushId,
	now: Date
): IsoTimestamp | undefined {
	if (
		row.cacheId !== cache.id ||
		row.verdict !== null ||
		row.r2Key !== stagingObjectKey(pushId, row.id) ||
		row.expiresAt < isoTimestamp(now)
	) {
		return undefined;
	}

	const limit = new Date(
		new Date(row.createdAt).getTime() + pushCredentialMaxTtlSeconds * 1000
	);
	const extended = new Date(
		Math.min(now.getTime() + uploadTtlMs, limit.getTime())
	);
	const expiresAt = isoTimestamp(extended);

	return expiresAt > row.expiresAt ? expiresAt : undefined;
}

interface ClosureClassification {
	readonly facts: NegotiateFacts | undefined;
	readonly existingByStorePathHash: ReadonlyMap<StorePathHash, NarInfoRow>;
	readonly committed: ReadonlySet<StorePathHash>;
	readonly missingCanonicalNars: ReadonlySet<NixSha256HashString>;
	readonly skippableRows: readonly NarInfoRow[];
	readonly skippable: ReadonlySet<StorePathHash>;
	readonly reusableByNarHash: ReadonlyMap<string, ReusableBlob>;
}

interface ClosureRequest {
	readonly paths: readonly UploadPathNegotiation[];
}

type PendingVerdict = (typeof schema.pendingUploads.$inferSelect)['verdict'];

// Successful materialisation removes the pending row. An `absent` status is
// therefore not proof of failure; clients check narinfo to confirm servability.
export function uploadStatusOf(
	pending: undefined | { readonly verdict: PendingVerdict }
): UploadStatusResponse['status'] {
	if (pending === undefined) {
		return 'absent';
	}

	switch (pending.verdict) {
		case 'servable': {
			return 'servable';
		}
		case 'mismatch': {
			return 'mismatch';
		}
		case 'over-quota': {
			return 'over-quota';
		}
		default: {
			return 'pending';
		}
	}
}

import { CacheClosureService } from './cache-closure-service.ts';

export class UploadsService {
	readonly #context: ServerContext;
	readonly #registration: CacheRegistrationService;
	readonly #uploadState: UploadStateService;
	readonly #narInfoObjects: NarInfoObjectsService;
	readonly #deletionQueue: DeletionQueueService;
	readonly #reconcileQueue: ReconcileQueueService;
	readonly #retention: RetentionService;
	readonly #roots: RootsService;
	constructor(
		context: ServerContext,
		registration: CacheRegistrationService,
		uploadState: UploadStateService,
		narInfoObjects: NarInfoObjectsService,
		deletionQueue: DeletionQueueService,
		reconcileQueue: ReconcileQueueService,
		retention: RetentionService,
		roots: RootsService
	) {
		this.#context = context;
		this.#registration = registration;
		this.#uploadState = uploadState;
		this.#narInfoObjects = narInfoObjects;
		this.#deletionQueue = deletionQueue;
		this.#reconcileQueue = reconcileQueue;
		this.#retention = retention;
		this.#roots = roots;
	}

	private async publicationGeneration(
		scope: CacheScope,
		shouldRequireWrite = false
	) {
		const tenant = this.#context.requireTenant();
		const row = await this.#context.d1
			.select({
				generation: currentCacheGeneration(tenant, scope),
				status: d1Schema.tenant.status
			})
			.from(d1Schema.tenant)
			.where(eq(d1Schema.tenant.id, tenant))
			.get();
		if (
			shouldRequireWrite &&
			(this.#context.offboarding || row?.status !== 'active')
		) {
			throw new TenantWritesStoppedError(
				tenant,
				this.#context.offboarding ? 'offboarding' : row?.status
			);
		}
		return row?.generation ?? firstCacheGeneration;
	}

	// The cache that admits a publication entry. `acceptedCacheId` is the cache
	// of an operation that was accepted earlier, and undefined for a new
	// operation, which may create the cache at the planned generation.
	private async admissionCache(
		scope: CacheScope,
		entry: PublicationEntry,
		acceptedCacheId: ResolvedCache['id'] | undefined
	): Promise<ResolvedCache> {
		if (
			(await this.publicationGeneration(scope, true)) !== entry.cacheGeneration
		) {
			throw new PublicationConflictError(
				'The cache generation changed. Start a fresh push.',
				'generation-conflict'
			);
		}
		await new PathReadAuthorityService(this.#context).requireWritable();
		const cache =
			acceptedCacheId === undefined
				? await this.#registration.forWrite(scope, entry.cacheGeneration)
				: this.#context.cacheRepository.resolve(scope);
		if (
			cache?.generation !== entry.cacheGeneration ||
			(acceptedCacheId !== undefined && acceptedCacheId !== cache.id)
		) {
			throw new PublicationConflictError(
				'The cache generation changed. Start a fresh push.',
				'generation-conflict'
			);
		}

		return cache;
	}

	private existingNarInfos(
		cache: ResolvedCache,
		storePathHashes: readonly StorePathHash[]
	): Map<StorePathHash, NarInfoRow> {
		const rows = jsonValueLists(storePathHashes).flatMap((list) =>
			this.#context.db
				.select()
				.from(schema.narInfos)
				.where(
					and(
						eq(schema.narInfos.cacheId, cache.id),
						inArray(schema.narInfos.storePathHash, list)
					)
				)
				.all()
		);

		return new Map(rows.map((row) => [row.storePathHash, row]));
	}

	// A fresh upload uses a private staging key. Reuse records the canonical key but
	// gives the client no write access to the shared object.
	private planUpload(
		cache: ResolvedCache,
		pushId: PushId,
		metadata: UploadPathNegotiation,
		existingBlob: ReusableBlob | undefined,
		graceDecision: GraceDecision,
		attachRootName: RootName | undefined
	): UploadDecision {
		const uploadId = uploadIdSchema.parse(crypto.randomUUID());
		const now = new Date();
		const expiresAt = new Date(now.getTime() + uploadTtlMs);
		const pendingMetadata: UploadPathNegotiation | UploadPathMetadata =
			existingBlob === undefined
				? metadata
				: {
						...commitMetadataFromPathAndBlob(metadata, existingBlob),
						// The server already verified the reusable blob's `narSize`. Use
						// that value because reuse skips content verification and the
						// client's declared size remains untrusted.
						narSize: existingBlob.narSize
					};
		const r2Key =
			existingBlob === undefined
				? stagingObjectKey(pushId, uploadId)
				: narObjectKey(metadata.narHash);

		this.#context.db.transaction((tx) => {
			tx.insert(schema.pendingUploads)
				.values({
					id: uploadId,
					acceptedSequence: new WorkSequenceService(tx).allocate(),
					acceptedExpiresAt: isoTimestamp(expiresAt),
					// Commit accepts only the upload identifier, so the cache recorded
					// here is what prevents cross-cache redirection.
					cacheId: cache.id,
					narHash: metadata.narHash,
					r2Key,
					metadataJson: JSON.stringify(pendingMetadata),
					createdAt: isoTimestamp(now),
					expiresAt: isoTimestamp(expiresAt),
					graceDecisionJson: serialiseGraceDecision(graceDecision),
					retentionEpoch: graceDecision.retentionEpoch,
					attachRootName
				})
				.run();
		});

		if (existingBlob !== undefined) {
			return {
				action: 'commit',
				storePathHash: metadata.storePathHash,
				narHash: metadata.narHash,
				uploadId
			};
		}

		return {
			action: 'upload',
			storePathHash: metadata.storePathHash,
			narHash: metadata.narHash,
			uploadId,
			r2Key,
			expiresAt: isoTimestamp(expiresAt)
		};
	}

	private requireCurrentCache(
		cache: ResolvedCache,
		hasPublication = false
	): void {
		if (hasPublication && this.#context.offboarding) {
			throw new TenantWritesStoppedError(
				this.#context.requireTenant(),
				'offboarding'
			);
		}
		const current = this.#context.cacheRepository.resolve(cache.scope);
		if (
			hasPublication &&
			(current?.id !== cache.id || current.generation !== cache.generation)
		) {
			throw new PublicationConflictError(
				'The cache generation changed. Start a fresh push.',
				'generation-conflict'
			);
		}
		new CacheClosureService(this.#context).assertWritable(cache);

		if (current?.id !== cache.id || current.generation !== cache.generation) {
			throw new CacheNotFoundError(cache.scope);
		}
	}

	// Worker hints cover only NAR hashes in the current request. An existing
	// narinfo can refer to a different hash when the same store path has been
	// rebuilt. Query those uncovered hashes here so absence from the hint set does
	// not cause negotiate to remove healthy narinfo.
	private async backedNarHashes(
		facts: NegotiateFacts | undefined,
		body: ClosureRequest,
		existingRows: readonly NarInfoRow[]
	): Promise<ReadonlySet<NixSha256HashString>> {
		const rowHashes = existingRows.map((row) => row.narHash);

		if (facts === undefined) {
			return this.#uploadState.presentNarHashes(rowHashes);
		}

		const requested = new Set(body.paths.map((path) => path.narHash));
		const uncovered = rowHashes.filter((hash) => !requested.has(hash));

		if (uncovered.length === 0) {
			return facts.backedNarHashes;
		}

		const present = await this.#uploadState.presentNarHashes(uncovered);

		return new Set([...facts.backedNarHashes, ...present]);
	}

	// Preview must use the non-claiming lookup because classification must not
	// clear reaper timers. The canonical NAR probe checks would-be skips; clients
	// split large requests so those R2 heads fit the invocation's allowance.
	private async classifyClosure(
		cache: ResolvedCache,
		body: ClosureRequest,
		hints: NegotiateHints | undefined,
		shouldClaim: boolean,
		authority: ReuseAuthority
	): Promise<ClosureClassification> {
		const facts =
			hints === undefined ? undefined : factsFromHints(hints, authority);

		const existingByStorePathHash = this.existingNarInfos(
			cache,
			body.paths.map((path) => path.storePathHash)
		);
		const existingRows = existingByStorePathHash.values().toArray();
		// The presence query must include every existing row, including mid-saga
		// reservations, because request hints do not cover all of their hashes.
		const [committed, backedNarHashes] = await Promise.all([
			facts?.committedEdges === undefined
				? this.#narInfoObjects.committedReferences(cache, existingRows)
				: this.#narInfoObjects.committedReferencesFrom(
						facts.committedEdges,
						existingRows
					),
			this.backedNarHashes(facts, body, existingRows)
		]);

		const backedRows = existingRows.filter(
			(row) =>
				committed.has(row.storePathHash) && backedNarHashes.has(row.narHash)
		);
		const canonicalNars = await this.#uploadState.presentCanonicalNars(
			backedRows.map((row) => row.narHash)
		);
		const missingCanonicalNars = new Set(
			backedRows
				.map((row) => row.narHash)
				.filter((narHash) => !canonicalNars.has(narHash))
		);
		const skippableRows = backedRows.filter((row) =>
			canonicalNars.has(row.narHash)
		);
		const skippable = new Set(skippableRows.map((row) => row.storePathHash));

		const candidateNarHashes = body.paths
			.filter((path) => !skippable.has(path.storePathHash))
			.map((path) => path.narHash);
		const reusableByNarHash: ReadonlyMap<string, ReusableBlob> =
			await this.#uploadState.withoutMissingCanonicalNars(
				facts?.reusableByNarHash ??
					(await (shouldClaim
						? this.#uploadState.findReusableBlobs(candidateNarHashes, authority)
						: this.#uploadState.peekReusableBlobs(
								candidateNarHashes,
								authority
							))),
				shouldClaim
			);
		const missingCanonicalNarStrings = new Set<string>(missingCanonicalNars);
		const presentReusable = new Map(
			reusableByNarHash
				.entries()
				.filter(([narHash]) => !missingCanonicalNarStrings.has(narHash))
		);

		return {
			facts,
			existingByStorePathHash,
			committed,
			missingCanonicalNars,
			skippableRows,
			skippable,
			reusableByNarHash: presentReusable
		};
	}

	private reuseAuthority(
		destination: CacheScope,
		grants: AuthorizationDetails
	): ReuseAuthority {
		return new ReuseViewLookupService(this.#context).reuseAuthority(
			destination,
			grants
		);
	}

	// The operation's state and the path's narinfo row.
	private admissionKey(cache: ResolvedCache, entry: PublicationEntry): string {
		return JSON.stringify({
			state:
				new PublicationStore(this.#context).get(entry.operationId)?.state ??
				'none',
			path: this.pathRowKey(cache, entry)
		});
	}

	// The path's narinfo row. A commit or deletion of the path by another
	// operation changes it.
	private pathRowKey(cache: ResolvedCache, entry: PublicationEntry): string {
		const row = this.#context.db
			.select({
				generation: schema.narInfos.generation,
				narHash: schema.narInfos.narHash
			})
			.from(schema.narInfos)
			.where(
				and(
					eq(schema.narInfos.cacheId, cache.id),
					eq(schema.narInfos.storePathHash, entry.metadata.storePathHash)
				)
			)
			.get();
		return JSON.stringify(row ?? 'none');
	}

	// A replayed operation's pending row can refer to a canonical NAR that is
	// gone. When the row's commit started and reserved the path's narinfo row,
	// or a verification pass has claimed the row, admission answers the entry
	// from the row and leaves the row to verification. Verification's
	// missing-object path releases the reservation and clears the row as
	// `absent`, or clears it with the publication's verdict when the
	// reservation's generation is charged. Admission does not release the
	// reservation itself, so the client's request does not make the R2 delete
	// of the reservation's narinfo object. Otherwise nothing is reserved, and
	// admission clears the row as `absent` and asks for the bytes.
	private async clearMissingReuse(
		cache: ResolvedCache,
		entry: PublicationEntry
	): Promise<void> {
		const pendingRow = () =>
			this.#context.db
				.select()
				.from(schema.pendingUploads)
				.where(eq(schema.pendingUploads.id, entry.operationId))
				.get();
		const observed = pendingRow();
		if (observed?.r2Key !== narObjectKey(entry.metadata.narHash)) {
			return;
		}
		const reserved = this.existingNarInfos(cache, [
			entry.metadata.storePathHash
		]).get(entry.metadata.storePathHash);
		const isReserved =
			(observed.verdict === 'committing' || observed.verdict === 'pending') &&
			reserved?.narHash === entry.metadata.narHash;
		if (isReserved || observed.claimOwner !== null) {
			return;
		}
		const observedPath = this.pathRowKey(cache, entry);
		const operations = new PublicationStore(this.#context);
		const cleared = await this.#context.criticalSection(() => {
			this.requireCurrentCache(cache, true);
			if (
				JSON.stringify(pendingRow()) !== JSON.stringify(observed) ||
				this.pathRowKey(cache, entry) !== observedPath
			) {
				throw new PublicationPathChangedError();
			}
			if (operations.get(entry.operationId)?.state !== 'accepted') {
				return Promise.resolve(undefined);
			}
			operations.assertLive(entry.operationId);
			return Promise.resolve(
				this.#uploadState.clearPendingUploadRow(entry.operationId, {
					logger: rootLogger(),
					outcome: 'absent'
				})
			);
		});
		if (cleared !== undefined) {
			await this.#uploadState.concludeClearedUpload(cleared, {
				logger: rootLogger(),
				outcome: 'absent'
			});
		}
	}

	uploadStatus(uploadId: UploadId): UploadStatusResponse {
		const pending = this.#context.db
			.select({
				verdict: schema.pendingUploads.verdict,
				cacheId: schema.pendingUploads.cacheId
			})
			.from(schema.pendingUploads)
			.where(eq(schema.pendingUploads.id, uploadId))
			.get();

		// The teardown drain deletes a removed cache's uploads later.
		return {
			status:
				pending === undefined ||
				this.#context.cacheRepository.isRemoved(pending.cacheId)
					? 'absent'
					: uploadStatusOf(pending)
		};
	}

	async plan(
		scope: CacheScope,
		body: UploadNegotiateRequest,
		grants: AuthorizationDetails
	): Promise<UploadPlanResponse> {
		if (body.paths.length > uploadPlanMaxPaths) {
			throw new UploadRequestLimitExceededError(uploadPlanMaxPaths);
		}
		const expiresAtSeconds = pushIdExpiresAtSeconds(body.pushId);
		if (
			expiresAtSeconds === undefined ||
			!(await this.#context.pushCredentials().verify(body.pushId))
		) {
			throw new InvalidPushIdError();
		}
		this.#registration.refusePushOfRemovedCache(scope, body.pushId);
		const cacheGeneration = await this.publicationGeneration(scope);
		const preview = await this.preview(
			scope,
			{ paths: body.paths },
			undefined,
			false,
			grants
		);
		const tenant = this.#context.requireTenant();
		const uploads = await Promise.all(
			body.paths.map(async (metadata, index) => {
				const identity = await publicationIdentity({
					tenant,
					cache: scope,
					cacheGeneration,
					pushId: body.pushId,
					metadata,
					attachRoot: body.attachRoot
				});
				const decision = preview.uploads[index];
				return {
					action: decision?.action ?? 'upload',
					storePathHash: metadata.storePathHash,
					narHash: decision?.narHash ?? metadata.narHash,
					operationId: identity.id,
					r2Key: publicationStagingKey(tenant, body.pushId, identity.id)
				};
			})
		);
		annotateActiveSpan({
			'cupboard.cache.generation': cacheGeneration,
			'cupboard.upload.paths': uploads.length
		});
		return {
			cacheGeneration,
			pushExpiresAt: isoTimestamp(new Date(expiresAtSeconds * 1000)),
			uploads
		};
	}

	async admitPublication(
		scope: CacheScope,
		pushId: PushId,
		entry: PublicationEntry,
		grants: AuthorizationDetails
	): Promise<{
		readonly cache: ResolvedCache;
		readonly kind: 'pending' | 'needs-upload' | 'concluded';
	}> {
		requireServedStorePaths([entry.metadata.storePath]);
		const tenant = this.#context.requireTenant();
		const identity = await publicationIdentity({
			tenant,
			cache: scope,
			cacheGeneration: entry.cacheGeneration,
			pushId,
			metadata: entry.metadata,
			attachRoot: entry.attachRoot
		});
		if (identity.id !== entry.operationId) {
			throw new PublicationConflictError(
				'The publication identity does not match its parameters.',
				'parameters-changed'
			);
		}
		// Before the generation checks, so an entry planned before the removal is
		// refused because the cache was removed.
		this.#registration.refusePushOfRemovedCache(scope, pushId);
		const operations = new PublicationStore(this.#context);
		const original = operations.get(entry.operationId);
		if (
			original?.blobJson !== null &&
			original?.blobJson !== undefined &&
			entry.blob !== undefined &&
			original.blobJson !== JSON.stringify(entry.blob)
		) {
			throw new PublicationConflictError(
				'The compressed declaration changed.',
				'declaration-changed'
			);
		}
		if (
			original !== undefined &&
			original.canonicalJson !== identity.canonical
		) {
			throw new PublicationConflictError(
				'The publication parameters changed.',
				'parameters-changed'
			);
		}
		if (
			original === undefined &&
			!(await this.#context.pushCredentials().verify(pushId))
		) {
			throw new InvalidPushIdError();
		}
		if (original?.state === 'failed') {
			throw new PublicationConflictError(
				'The publication failed. Start a fresh push.'
			);
		}
		const cache = await this.admissionCache(scope, entry, original?.cacheId);
		// Demotion deletes a narinfo object without changing the path's row, so
		// the row checks below cannot detect it. Watch the path until admission
		// has decided whether the path is served and whether bytes are needed.
		return this.#context.narInfoDemotions.watching(
			cache.id,
			[entry.metadata.storePathHash],
			async (demotions) => {
				let pathRow = this.pathRowKey(cache, entry);
				const present = await this.#narInfoObjects.servableStorePathHashes(
					cache,
					[entry.metadata.storePathHash]
				);
				const isDemoted = (): boolean =>
					demotions.wasDemoted(entry.metadata.storePathHash);
				// The record was read before the availability check, so the replay
				// answers a completed operation from the record as it is now.
				if (
					original?.state === 'servable' &&
					present.has(entry.metadata.storePathHash) &&
					!isDemoted()
				) {
					return { cache, kind: 'concluded' };
				}
				operations.assertLive(entry.operationId);
				const reusable = await this.#uploadState.peekReusableBlobs(
					[entry.metadata.narHash],
					this.reuseAuthority(scope, grants)
				);
				const backed = await this.#uploadState.presentCanonicalNars([
					entry.metadata.narHash
				]);
				const blob = backed.has(entry.metadata.narHash)
					? reusable.get(entry.metadata.narHash)
					: undefined;
				if (original !== undefined && blob === undefined) {
					await this.clearMissingReuse(cache, entry);
				}

				const pushExpiry = pushIdExpiresAtSeconds(pushId);
				if (pushExpiry === undefined) {
					throw new InvalidPushIdError();
				}
				const now = new Date();
				// The record can become completed after the first read. Verify the push ID
				// for every entry, so the gate can refuse a repair whose push ID did not
				// verify.
				const isPushVerified = await this.#context
					.pushCredentials()
					.verify(pushId);
				const deadline =
					original?.recoveryDeadline ??
					new Date(now.getTime() + publicationRecoveryMs).toISOString();
				const pruneAfter = new Date(
					Math.max(pushExpiry * 1000, Date.parse(deadline)) +
						publicationCleanupMarginMs
				).toISOString();
				const staged = r2ObjectKeySchema.parse(
					publicationStagingKey(tenant, pushId, entry.operationId)
				);
				// Wait before entering the gate, which would otherwise stay closed to
				// every other request for as long as the R2 delete takes.
				if (blob === undefined) {
					await this.#context.stagingDeletes.finished(staged);
				}
				// The gate checks only local state, so whether a completed operation's
				// path is served is read before it.
				const observed = this.admissionKey(cache, entry);
				const repairable =
					operations.get(entry.operationId)?.state === 'servable'
						? await this.#narInfoObjects.servableStorePathHashes(cache, [
								entry.metadata.storePathHash
							])
						: new Set<StorePathHash>();
				await this.#context.criticalSection(() => {
					this.requireCurrentCache(cache, true);
					if (operations.get(entry.operationId)?.state === 'servable') {
						if (this.admissionKey(cache, entry) !== observed) {
							throw new PublicationPathChangedError();
						}
						if (repairable.has(entry.metadata.storePathHash) && !isDemoted()) {
							return Promise.resolve();
						}
					}
					if (Date.now() >= Date.parse(deadline)) {
						throw new PublicationRecoveryExpiredError();
					}
					this.#context.db.transaction((tx) => {
						const current = operations.get(entry.operationId);
						if (current?.state === 'failed') {
							throw new PublicationConflictError(
								'The publication failed. Start a fresh push.'
							);
						}
						if (current?.state === 'expired') {
							throw new PublicationRecoveryExpiredError();
						}
						// Orphan staging collection deletes a staging object outside the
						// gate once its push expires, so a repair must not start tracking
						// the object after the push expires.
						if (
							current?.state === 'servable' &&
							(!isPushVerified || Date.now() >= pushExpiry * 1000)
						) {
							throw new PublicationPushExpiredError();
						}
						const declared =
							entry.blob === undefined ? undefined : JSON.stringify(entry.blob);
						if (
							declared !== undefined &&
							current?.blobJson !== null &&
							current?.blobJson !== undefined &&
							current.blobJson !== declared
						) {
							throw new PublicationConflictError(
								'The compressed declaration changed.',
								'declaration-changed'
							);
						}
						const graceSeconds = this.#retention.resolveGraceSeconds(cache);
						const graceDecision: GraceDecision = {
							reportsGrace: true,
							graceSeconds,
							retentionEpoch: new CacheClosureService(this.#context).epoch(
								cache
							),
							publicationId: entry.operationId,
							recoveryDeadline: isoTimestamp(new Date(deadline))
						};
						const graceJson =
							current?.graceDecisionJson ??
							serialiseGraceDecision(graceDecision);
						if (current === undefined) {
							if (Date.now() >= pushExpiry * 1000) {
								throw new InvalidPushIdError();
							}
							tx.insert(schema.publicationOperations)
								.values({
									id: entry.operationId,
									cacheId: cache.id,
									cacheGeneration: cache.generation,
									pushId,
									canonicalJson: identity.canonical,
									acceptedAt: now.toISOString(),
									pushExpiresAt: new Date(pushExpiry * 1000).toISOString(),
									recoveryDeadline: deadline,
									pruneAfter,
									blobJson: declared,
									graceDecisionJson: graceJson
								})
								.run();
							if (entry.attachRoot !== undefined) {
								this.#roots.bindRunRoot(
									cache,
									entry.attachRoot.name,
									entry.attachRoot.retention,
									tx
								);
							}
						} else if (declared !== undefined && current.blobJson === null) {
							tx.update(schema.publicationOperations)
								.set({ blobJson: declared })
								.where(eq(schema.publicationOperations.id, entry.operationId))
								.run();
						}
						const savedBlob =
							current?.blobJson === null || current?.blobJson === undefined
								? entry.blob
								: commitBlobDeclarationSchema.parse(
										JSON.parse(current.blobJson)
									);
						const pending = tx
							.select()
							.from(schema.pendingUploads)
							.where(eq(schema.pendingUploads.id, entry.operationId))
							.get();
						if (pending !== undefined) {
							if (
								savedBlob !== undefined &&
								pending.declaredFileHash === null
							) {
								tx.update(schema.pendingUploads)
									.set({
										declaredFileHash: savedBlob.fileHash,
										declaredFileSize: savedBlob.fileSize
									})
									.where(eq(schema.pendingUploads.id, entry.operationId))
									.run();
							}
							return;
						}
						// A pass that cleared this operation's pending row can still be
						// deleting its staged object, which would remove the bytes that this
						// admission tracks again.
						if (
							blob === undefined &&
							this.#context.stagingDeletes.has(staged)
						) {
							throw new PublicationStagingDeletePendingError();
						}
						const captured = parseStoredGraceDecision(graceJson);
						tx.update(schema.publicationOperations)
							.set({ state: 'accepted' })
							.where(eq(schema.publicationOperations.id, entry.operationId))
							.run();
						tx.insert(schema.pendingUploads)
							.values({
								id: entry.operationId,
								cacheId: cache.id,
								acceptedSequence: new WorkSequenceService(tx).allocate(),
								acceptedExpiresAt: isoTimestamp(new Date(deadline)),
								narHash: entry.metadata.narHash,
								r2Key:
									blob === undefined
										? staged
										: narObjectKey(entry.metadata.narHash),
								metadataJson: JSON.stringify(
									blob === undefined
										? entry.metadata
										: commitMetadataFromPathAndBlob(
												{ ...entry.metadata, narSize: blob.narSize },
												blob
											)
								),
								createdAt: isoTimestamp(now),
								expiresAt: isoTimestamp(new Date(deadline)),
								recoveryDeadline: deadline,
								declaredFileHash: savedBlob?.fileHash,
								declaredFileSize: savedBlob?.fileSize,
								graceDecisionJson: graceJson,
								retentionEpoch: captured?.retentionEpoch,
								attachRootName: entry.attachRoot?.name
							})
							.onConflictDoNothing()
							.run();
					});
					return Promise.resolve();
				});
				await armAlarmNoLaterThan(
					this.#context.ctx.storage,
					Date.parse(deadline)
				);
				if (blob !== undefined) {
					await this.#uploadState.clearReaperTimers([entry.metadata.narHash]);
				}
				let isServed =
					present.has(entry.metadata.storePathHash) && !isDemoted();
				// A committed path that is not served may have lost its NAR. Admission
				// keeps the path's row and asks for the bytes, and verification of the
				// bytes restores the NAR or replaces the row. The reference is read before
				// availability, so a reservation that another upload commits between the
				// two reads counts as uncommitted.
				let wasCommitted = false;
				if (!isServed) {
					const checked = this.pathRowKey(cache, entry);
					const existing = this.existingNarInfos(cache, [
						entry.metadata.storePathHash
					]).get(entry.metadata.storePathHash);
					wasCommitted =
						existing !== undefined &&
						(await this.#narInfoObjects.hasCommittedReference(cache, existing));
					const available = await this.#narInfoObjects.servableStorePathHashes(
						cache,
						[entry.metadata.storePathHash]
					);
					isServed =
						available.has(entry.metadata.storePathHash) && !isDemoted();
					await this.#context.criticalSection(() => {
						this.requireCurrentCache(cache, true);
						operations.assertLive(entry.operationId);
						if (this.pathRowKey(cache, entry) !== checked) {
							throw new PublicationPathChangedError();
						}
						pathRow = checked;
						return Promise.resolve();
					});
				}

				const stagedKey = () =>
					this.#context.db
						.select({ r2Key: schema.pendingUploads.r2Key })
						.from(schema.pendingUploads)
						.where(eq(schema.pendingUploads.id, entry.operationId))
						.get()?.r2Key;
				const isStagedMissing =
					!isServed &&
					stagedKey() === staged &&
					(await this.#context.env.BLOBS.head(staged)) === null;
				// Another operation's verification commits a reservation without changing
				// the path's narinfo row, so read the reservation's D1 edge before asking
				// for bytes.
				const reservation = isStagedMissing
					? this.existingNarInfos(cache, [entry.metadata.storePathHash]).get(
							entry.metadata.storePathHash
						)
					: undefined;
				const isReservationCommitted =
					reservation !== undefined &&
					(await this.#narInfoObjects.hasCommittedReference(
						cache,
						reservation
					));
				// Read the operation and its pending row after checking the staged object.
				// Verification can complete the operation and delete the object while the
				// R2 check waits.
				const stored = operations.get(entry.operationId);
				if (
					stored !== undefined &&
					(stored.state !== 'accepted' ||
						Date.parse(stored.recoveryDeadline) <= Date.now())
				) {
					return { cache, kind: 'concluded' };
				}
				// The last availability check decided whether the path is served. A commit
				// or deletion of the path since then changes its narinfo row or commits its
				// reservation, so admission runs again and checks the path again.
				if (
					(isReservationCommitted && !wasCommitted) ||
					this.pathRowKey(cache, entry) !== pathRow
				) {
					throw new PublicationPathChangedError();
				}
				const requiresUpload = isStagedMissing && stagedKey() === staged;
				if (requiresUpload && Date.now() >= pushExpiry * 1000) {
					throw new PublicationPushExpiredError();
				}
				annotateActiveSpan({
					'cupboard.publication.is_replay': original !== undefined,
					'cupboard.publication.recovery_deadline': stored?.recoveryDeadline,
					'cupboard.publication.requires_upload': requiresUpload
				});
				return { cache, kind: requiresUpload ? 'needs-upload' : 'pending' };
			}
		);
	}

	/**
	Extends uploads whose bytes are still being sent. Each renewed upload
	expires 15 minutes from `now`, up to the limit in {@link renewedExpiry}.
	If the push ID does not verify, every upload is refused.
	*/
	async renewUploads(
		cache: ResolvedCache,
		pushId: PushId,
		uploadIds: readonly UploadId[],
		now: Date
	): Promise<UploadRenewal> {
		if (!(await this.#context.pushCredentials().verify(pushId))) {
			return { renewed: [], refused: [...uploadIds] };
		}

		const rows = this.#context.db
			.select({
				id: schema.pendingUploads.id,
				cacheId: schema.pendingUploads.cacheId,
				r2Key: schema.pendingUploads.r2Key,
				verdict: schema.pendingUploads.verdict,
				createdAt: schema.pendingUploads.createdAt,
				expiresAt: schema.pendingUploads.expiresAt
			})
			.from(schema.pendingUploads)
			.where(inArray(schema.pendingUploads.id, jsonValueList(uploadIds)))
			.all();
		const rowById = new Map(rows.map((row) => [row.id, row]));
		const renewal: UploadRenewal = { renewed: [], refused: [] };

		for (const uploadId of uploadIds) {
			const row = rowById.get(uploadId);
			const expiresAt =
				row === undefined ? undefined : renewedExpiry(row, cache, pushId, now);

			if (expiresAt === undefined) {
				renewal.refused.push(uploadId);
				continue;
			}

			this.#context.db
				.update(schema.pendingUploads)
				.set({ expiresAt })
				.where(eq(schema.pendingUploads.id, uploadId))
				.run();
			renewal.renewed.push(uploadId);
		}

		return renewal;
	}

	async negotiate(
		cacheScope: CacheScope,
		body: UploadNegotiateRequest,
		origin: RequestOrigin,
		hints: NegotiateHints | undefined,
		shouldReportGrace: boolean,
		grants: AuthorizationDetails
	): Promise<UploadNegotiateResponse> {
		if (!(await this.#context.pushCredentials().verify(body.pushId))) {
			throw new InvalidPushIdError();
		}
		this.#registration.refusePushOfRemovedCache(cacheScope, body.pushId);

		requireServedStorePaths(body.paths.map((path) => path.storePath));

		if (body.paths.length === 0 && body.attachRoot === undefined) {
			return { uploads: [] };
		}

		const cache = await this.#registration.forWrite(cacheScope);

		if (body.paths.length === 0) {
			const attachRoot = body.attachRoot;

			return this.#context.criticalSection(() => {
				this.requireCurrentCache(cache);
				if (attachRoot !== undefined) {
					this.#roots.bindRunRoot(cache, attachRoot.name, attachRoot.retention);
				}

				return Promise.resolve({ uploads: [] });
			});
		}

		const {
			facts,
			existingByStorePathHash,
			committed,
			missingCanonicalNars,
			skippableRows,
			skippable,
			reusableByNarHash
		} = await this.classifyClosure(
			cache,
			body,
			hints,
			true,
			this.reuseAuthority(cache.scope, grants)
		);

		const missingRows = body.paths.filter((metadata) => {
			const existing = existingByStorePathHash.get(metadata.storePathHash);

			return (
				existing !== undefined &&
				committed.has(metadata.storePathHash) &&
				missingCanonicalNars.has(existing.narHash)
			);
		});

		if (
			!hasSubrequestsFor(
				missingRows.length * subrequestsPerReconcileRemoval +
					jsonValueLists(body.paths.map((path) => path.narHash)).length
			)
		) {
			throw new UploadPageSplitRequiredError();
		}

		for (const narHash of missingCanonicalNars) {
			await this.#uploadState.markCanonicalNarMissing(narHash);
		}

		// Capture grace once and store it with every pending upload. A later cache
		// change cannot alter the decision before commit finishes. Attach grace facts
		// only when the client requested them, so a client that did not ask still
		// receives the legacy response shape.
		const resolvedGraceSeconds = this.#retention.resolveGraceSeconds(cache);
		const graceDecision: GraceDecision = {
			reportsGrace: shouldReportGrace,
			...(resolvedGraceSeconds !== undefined && {
				graceSeconds: resolvedGraceSeconds
			})
		};
		const plannedGraceFact: UploadGraceFact =
			resolvedGraceSeconds === undefined
				? {}
				: { graceSeconds: resolvedGraceSeconds };

		const armedReuseHashes = new Set<NixSha256HashString>();
		const removedRows: NarInfoRow[] = [];

		const uploads = await this.#context.criticalSection(async () => {
			this.requireCurrentCache(cache);
			graceDecision.retentionEpoch = new CacheClosureService(
				this.#context
			).epoch(cache);

			for (const metadata of body.paths) {
				const existing = existingByStorePathHash.get(metadata.storePathHash);

				if (
					existing !== undefined &&
					!skippable.has(metadata.storePathHash) &&
					committed.has(metadata.storePathHash) &&
					(await this.#deletionQueue.reconcileMissingNar(
						existing,
						origin,
						true
					))
				) {
					removedRows.push(existing);
				}
			}

			if (body.attachRoot !== undefined) {
				this.#roots.bindRunRoot(
					cache,
					body.attachRoot.name,
					body.attachRoot.retention
				);
			}

			// A skip completes publication during negotiate, so confirm its grace even
			// when the client did not request grace facts. Capability negotiation controls
			// only the response shape. The batch re-checks each row identity because the
			// classification awaited shared facts; a replaced row receives no grace and
			// will not be returned as a skip below.
			const skipFacts = confirmGraceBatch(
				this.#context,
				this.#retention,
				cache,
				skippableRows.map((row) => ({
					storePathHash: row.storePathHash,
					generation: row.generation,
					narHash: row.narHash
				})),
				graceDecision
			);

			// A skip has no later commit step. Attach each confirmed skip to the run root
			// now, using the same identity-checked set that the response loop uses.
			if (body.attachRoot !== undefined) {
				this.#roots.attachRunRootTargets(
					cache,
					body.attachRoot.name,
					body.paths.filter((path) => skipFacts.has(path.storePathHash))
				);
			}

			const decisions: UploadDecision[] = [];

			for (const metadata of body.paths) {
				const existing = existingByStorePathHash.get(metadata.storePathHash);
				const skipFact =
					existing !== undefined && skippable.has(metadata.storePathHash)
						? skipFacts.get(metadata.storePathHash)
						: undefined;

				// `skipFacts` contains only rows that survived the identity check. If the
				// row changed during classification, plan this request's bytes and let the
				// commit saga resolve the concurrent publication.
				if (existing !== undefined && skipFact !== undefined) {
					decisions.push({
						action: 'skip',
						storePathHash: metadata.storePathHash,
						narHash: existing.narHash,
						...(shouldReportGrace && { grace: skipFact })
					});
					continue;
				}

				const hinted = facts?.reusableByNarHash.get(metadata.narHash);

				if (hinted !== undefined && hinted.deleteAfter !== null) {
					armedReuseHashes.add(metadata.narHash);
				}

				const decision = this.planUpload(
					cache,
					body.pushId,
					metadata,
					reusableByNarHash.get(metadata.narHash),
					graceDecision,
					body.attachRoot?.name
				);

				decisions.push(
					shouldReportGrace
						? { ...decision, grace: plannedGraceFact }
						: decision
				);
			}

			return decisions;
		});

		// Remove the published objects of the rows removed above, so readers get a
		// 404 for the narinfo instead of a narinfo whose NAR is missing.
		await this.#deletionQueue.cleanUpRemovedNarInfos(removedRows, origin);

		// Worker hints bypass `findReusableBlobs`, which normally clears armed
		// timers. Clear the hinted timers before returning the decisions. Otherwise
		// the reaper could remove a canonical object after the client receives a
		// commit decision but before that commit binds its new reference.
		await this.#uploadState.clearReaperTimers([...armedReuseHashes]);

		await this.#reconcileQueue.enqueue(
			origin,
			skippableRows.map((row) => ({
				cacheId: cache.id,
				storePathHash: row.storePathHash
			}))
		);

		return { uploads };
	}

	// Preview does not create pending rows, repair stale publications, enqueue
	// reconciliation, claim reusable blobs, or extend grace. A skip reports its
	// stored deadline; commit and upload actions report the grace that a new
	// publication would capture.
	async preview(
		cacheScope: CacheScope,
		body: UploadPreviewRequest,
		hints: NegotiateHints | undefined,
		shouldReportGrace: boolean,
		grants: AuthorizationDetails
	): Promise<UploadPreviewResponse> {
		if (body.paths.length === 0) {
			return { uploads: [] };
		}

		requireServedStorePaths(body.paths.map((path) => path.storePath));
		const cache = this.#context.cacheRepository.resolve(cacheScope);
		const resolvedGraceSeconds =
			cache === undefined
				? undefined
				: this.#retention.resolveGraceSeconds(cache);
		const authority = this.reuseAuthority(cacheScope, grants);

		if (cache === undefined) {
			const facts =
				hints === undefined ? undefined : factsFromHints(hints, authority);
			const reusableByNarHash =
				facts?.reusableByNarHash ??
				(await this.#uploadState.peekReusableBlobs(
					body.paths.map((path) => path.narHash),
					authority
				));
			const plannedGraceFact: UploadGraceFact =
				resolvedGraceSeconds === undefined
					? {}
					: { graceSeconds: resolvedGraceSeconds };

			return {
				uploads: body.paths.map((metadata): UploadPreviewDecision => {
					const decision: UploadPreviewDecision = {
						action: reusableByNarHash.has(metadata.narHash)
							? 'commit'
							: 'upload',
						storePathHash: metadata.storePathHash,
						narHash: metadata.narHash
					};

					return shouldReportGrace
						? { ...decision, grace: plannedGraceFact }
						: decision;
				})
			};
		}

		const { existingByStorePathHash, skippable, reusableByNarHash } =
			await this.classifyClosure(cache, body, hints, false, authority);
		const plannedGraceFact: UploadGraceFact =
			resolvedGraceSeconds === undefined
				? {}
				: { graceSeconds: resolvedGraceSeconds };
		const storedDeadlines = storedGraceDeadlines(
			this.#context.db,
			cache,
			body.paths
				.map((metadata) => metadata.storePathHash)
				.filter(
					(storePathHash) =>
						existingByStorePathHash.has(storePathHash) &&
						skippable.has(storePathHash)
				)
		);

		return {
			uploads: body.paths.map((metadata): UploadPreviewDecision => {
				const existing = existingByStorePathHash.get(metadata.storePathHash);

				if (existing !== undefined && skippable.has(metadata.storePathHash)) {
					const retainUntil = storedDeadlines.get(metadata.storePathHash);

					// A skip without a stored deadline reports the current cache grace. An
					// empty grace fact means that grace was not configured.
					const decision: UploadPreviewDecision = {
						action: 'skip',
						storePathHash: metadata.storePathHash,
						narHash: existing.narHash
					};

					return shouldReportGrace
						? {
								...decision,
								grace:
									retainUntil === undefined ? plannedGraceFact : { retainUntil }
							}
						: decision;
				}

				const decision: UploadPreviewDecision = {
					action: reusableByNarHash.has(metadata.narHash) ? 'commit' : 'upload',
					storePathHash: metadata.storePathHash,
					narHash: metadata.narHash
				};

				return shouldReportGrace
					? { ...decision, grace: plannedGraceFact }
					: decision;
			})
		};
	}

	// Confirmation requires a committed reference, a present canonical NAR, and the
	// same narinfo identity when grace is applied. If any condition fails, the path
	// is reported as unconfirmed and receives no grace extension.
	//
	// The response answers a prefix of the request. It covers the paths that the
	// remaining subrequests can probe and repair in the worst case, and the client
	// sends the other paths in another request.
	async confirmPaths(
		cacheScope: CacheScope,
		requestedHashes: readonly StorePathHash[]
	): Promise<UploadConfirmResponse> {
		if (requestedHashes.length === 0) {
			return { paths: [] };
		}

		const cache = this.#context.cacheRepository.resolve(cacheScope);

		if (cache === undefined) {
			return {
				paths: requestedHashes.map((storePathHash) => ({
					storePathHash,
					confirmed: false
				}))
			};
		}

		const available = subrequestsAvailable();
		const maxPaths = uploadConfirmMaxPathsFor(available);

		if (maxPaths === 0) {
			throw new UploadConfirmSubrequestsExhaustedError(available);
		}

		const probedHashes = requestedHashes.slice(0, maxPaths);
		// Deduplicate the storage queries without removing duplicate response entries.
		const uniqueHashes = [...new Set(probedHashes)];
		const { answeredHashes, facts } =
			await this.#context.narInfoDemotions.watching(
				cache.id,
				uniqueHashes,
				async (demotions) => {
					const probe = await withHeldSubrequests(
						uploadConfirmBlobStateSubrequests + trailingEligibilitySubrequests,
						() =>
							this.#narInfoObjects.servableNarInfoPrefix(cache, uniqueHashes)
					);
					const backed = await this.#uploadState.presentNarHashes(
						probe.versions
							.values()
							.map((version) => version.narHash)
							.toArray()
					);
					const answeredUnique = uniqueHashes.slice(0, probe.evaluated);
					const evaluated = new Set(answeredUnique);
					const firstUnanswered = probedHashes.findIndex(
						(storePathHash) => !evaluated.has(storePathHash)
					);
					const resolvedGraceSeconds =
						this.#retention.resolveGraceSeconds(cache);

					const confirmable = answeredUnique.flatMap((storePathHash) => {
						const version = probe.versions.get(storePathHash);

						if (version === undefined || !backed.has(version.narHash)) {
							return [];
						}

						return { storePathHash, ...version };
					});
					// The shared-fact reads allow a concurrent publication to replace a
					// row. Re-check identity while applying grace and confirm only
					// unchanged rows. Skip a path when demotion deleted its narinfo
					// object during the probe.
					const confirmed = await this.#context.criticalSection(() => {
						new CacheClosureService(this.#context).assertWritable(cache);
						return Promise.resolve(
							confirmGraceBatch(
								this.#context,
								this.#retention,
								cache,
								confirmable.filter(
									({ storePathHash }) => !demotions.wasDemoted(storePathHash)
								),
								{
									reportsGrace: true,
									graceSeconds: resolvedGraceSeconds,
									retentionEpoch: new CacheClosureService(this.#context).epoch(
										cache
									)
								}
							)
						);
					});

					return {
						answeredHashes:
							firstUnanswered === -1
								? probedHashes
								: probedHashes.slice(0, firstUnanswered),
						facts: confirmed
					};
				}
			);

		return {
			paths: answeredHashes.map((storePathHash) => {
				const fact = facts.get(storePathHash);

				if (fact === undefined) {
					return { storePathHash, confirmed: false };
				}

				return { storePathHash, confirmed: true, grace: fact };
			})
		};
	}

	// The credential is write-only and restricted to one push's staging prefix. Its
	// expiry cannot exceed the access-token expiry.
	async issuePushCredential(
		tokenExpiresAt: Date,
		pushId?: PushId,
		hasPublication = false
	): Promise<PushCredentialInput> {
		const now = new Date();
		const ttlSeconds = pushCredentialTtlSeconds(tokenExpiresAt, now);
		const issuer = this.#context.pushCredentials();

		if (pushId === undefined) {
			return issuer.issue(ttlSeconds, now, hasPublication);
		}

		if (!(await issuer.verify(pushId))) {
			throw new InvalidPushIdError();
		}

		return issuer.issueFor(pushId, ttlSeconds, now, hasPublication);
	}
}
