import { rootLogger } from '@cupboard/logger';
import {
	type CacheScope,
	firstCacheGeneration,
	graceSecondsSchema,
	narInfoGenerationSchema,
	rootNameSchema,
	type StorePathHash,
	storePathHashSchema,
	storePathSchema
} from '@cupboard/nix-store/scalars';
import {
	type AuthorizationDetails,
	authorizationDetailsSchema
} from '@cupboard/protocol/grants';
import { workersInvocationAllowances } from '@cupboard/protocol/platform';
import { publicationStagingKey } from '@cupboard/protocol/publication';
import { rootRetentionRequestSchema } from '@cupboard/protocol/retention';
import {
	type IsoTimestamp,
	isoTimestamp,
	isoTimestampSchema
} from '@cupboard/protocol/scalars';
import { type UploadId, uploadIdSchema } from '@cupboard/protocol/upload';
import {
	acceptCapabilitiesHeader,
	publicationCapability,
	publicationRefusalReasonsCapability,
	uploadCapabilitiesHeader,
	uploadCapabilitiesValue,
	uploadConfirmMaxPaths,
	type UploadConfirmResponseInput,
	uploadConfirmResponseSchema,
	uploadGraceFactsCapability,
	uploadNegotiateResponseSchema,
	type UploadPathMetadata,
	uploadPlanResponseSchema,
	uploadRequestMaxPathsHeader
} from '@cupboard/protocol/upload';
import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { StatusCodes } from 'http-status-codes';
import {
	beforeEach,
	describe,
	expect,
	it,
	type MockInstance,
	vi
} from 'vitest';
import { z } from 'zod';

import { NarReadBufferPool } from '../blob/nar-read-buffers.ts';
import { cacheIdentityColumns } from '../db/cache.ts';
import * as d1Schema from '../db/d1-schema.ts';
import * as schema from '../db/schema.ts';
import {
	UploadConfirmSubrequestsExhaustedError,
	UploadedObjectNotFoundError
} from '../errors.ts';
import {
	narInfoObjectKey,
	narObjectKey,
	r2ObjectKeySchema,
	requestOriginSchema
} from '../http/http.ts';
import { verifyTenant } from '../routing/scheduled.ts';
import { fixtureTenant } from '../routing/tenant-routing.test-support.ts';
import {
	adminGrants,
	asOneInvocation,
	authorisedFetch,
	bootstrap,
	cacheWriteGrants,
	clearBlobStorage,
	closeSessionAndWait,
	commitUpload,
	currentNarObjectKey,
	currentOrigin,
	currentServer,
	currentServerTenant,
	defaultCache,
	deferFreshUpload,
	deletePath,
	drivenDirectly,
	expectSingleCommitDecision,
	expectSingleUploadDecision,
	fakeD1Database,
	flakyD1,
	issueServerSignedToken,
	listRoots,
	listRootTargets,
	markPathsAttested,
	markUploadPendingVerification,
	namedCache,
	narBytes,
	narInfoGeneration,
	negotiateUploads,
	openCommitSession,
	pendingUploadVerdict,
	pushPath,
	pushSharedNarPaths,
	putNarBytes,
	removeRoot,
	resetTestServer,
	resolvedCache,
	runAlarmPass,
	setRoot,
	singleDecision,
	syntheticStorePathHash,
	testPushId,
	underOneUnitOfWork,
	uploadMetadata,
	uploadPathNegotiation,
	useTestServer,
	verifiableNar,
	verificationOf,
	verifyCurrentTenant,
	withDeployedSubrequestAllowance,
	withoutAlarmArming
} from '../test-support.ts';

import { AttestationCasService } from './attestation-cas-service.ts';
import { AttestationsService } from './attestations-service.ts';
import { CacheRegistrationService } from './cache-registration-service.ts';
import { CommitPipelineService } from './commit-pipeline-service.ts';
import { ServerContext } from './context.ts';
import { DeletionQueueService } from './deletion-queue-service.ts';
import {
	collectOneUnitOfWork,
	driveScanTo,
	insertNarInfo,
	insertRoot
} from './garbage-collection.test-support.ts';
import {
	maxRootsExpiredPerRun,
	phaseStepSize
} from './garbage-collection-service.ts';
import {
	confirmGraceBatch,
	parseStoredGraceDecision,
	serialiseGraceDecision
} from './grace-decision.ts';
import { NarInfoObjectsService } from './narinfo-objects-service.ts';
import { noCost } from './operation-cost.test-support.ts';
import {
	type OperationCostRecord,
	withOperationCost
} from './operation-cost.ts';
import { PublicationStore } from './publication-store.ts';
import { ReconcileQueueService } from './reconcile-queue-service.ts';
import { RetentionService } from './retention-service.ts';
import { ReuseAuthority } from './reuse-authority.ts';
import { RootsService } from './roots-service.ts';
import { gcContinuationKey } from './server.ts';
import { SigningKeysService } from './signing-keys-service.ts';
import { withSubrequestSlice } from './subrequest-slice.ts';
import { UploadStateService } from './upload-state-service.ts';
import { UploadsService } from './uploads-service.ts';
import {
	VerificationService,
	type VerificationVerdict
} from './verification-service.ts';

const repeated = (character: string): string => character.repeat(32);
const tenantWideContinuation = { scope: 'tenant' };

function pipelineFor(
	context: ServerContext,
	narInfoObjects = new NarInfoObjectsService(context)
): CommitPipelineService {
	return new CommitPipelineService(
		context,
		new SigningKeysService(context, narInfoObjects),
		new UploadStateService(context),
		narInfoObjects,
		new RetentionService(context),
		new AttestationsService(
			context,
			new CacheRegistrationService(context),
			new AttestationCasService(context),
			narInfoObjects
		)
	);
}

function uploadsServiceFor(
	context: ServerContext,
	narInfoObjects = new NarInfoObjectsService(context)
): UploadsService {
	const attestationCas = new AttestationCasService(context);
	const registration = new CacheRegistrationService(context);
	const attestations = new AttestationsService(
		context,
		registration,
		attestationCas,
		narInfoObjects
	);
	const deletionQueue = new DeletionQueueService(
		context,
		attestationCas,
		attestations,
		narInfoObjects
	);

	const retention = new RetentionService(context);
	const uploadState = new UploadStateService(context);

	return new UploadsService(
		context,
		registration,
		uploadState,
		narInfoObjects,
		deletionQueue,
		new ReconcileQueueService(context),
		retention,
		new RootsService(context, registration, retention, narInfoObjects)
	);
}

const buildsCache = namedCache('builds');
const pr5Cache = namedCache('pr-5');

// The shared test clock is pinned to 2026-01-01, so these bracket "now".
const liveDeadline = isoTimestampSchema.parse('2026-06-01T00:00:00.000Z');
const expiredDeadline = isoTimestampSchema.parse('2025-12-01T00:00:00.000Z');

async function seedGraceDeadline(
	cache: CacheScope,
	storePathHash: string,
	retainUntil: IsoTimestamp
): Promise<void> {
	await runInDurableObject(currentServer(), (instance) => {
		const resolved = resolvedCache(instance.context, cache);

		instance.context.db
			.insert(schema.retentionGrace)
			.values({
				cacheId: resolved.id,
				storePathHash: storePathHashSchema.parse(storePathHash),
				retainUntil
			})
			.run();
	});
}

async function markGraceManaged(cache: CacheScope): Promise<void> {
	await runInDurableObject(currentServer(), (instance) => {
		const resolved = resolvedCache(instance.context, cache);

		instance.context.db
			.update(schema.cacheIdentities)
			.set({ graceManaged: true })
			.where(eq(schema.cacheIdentities.id, resolved.id))
			.run();
	});
}

async function graceDeadlines(cache: CacheScope): Promise<readonly string[]> {
	return runInDurableObject(currentServer(), (instance) => {
		const resolved = instance.context.cacheRepository.resolve(cache);

		if (resolved === undefined) {
			return [];
		}

		return instance.context.db
			.select({ storePathHash: schema.retentionGrace.storePathHash })
			.from(schema.retentionGrace)
			.where(eq(schema.retentionGrace.cacheId, resolved.id))
			.all()
			.map((row) => row.storePathHash);
	});
}

async function runGc(): Promise<void> {
	await currentServer().runGarbageCollection();
}

describe('retention grace deadlines in garbage collection', () => {
	beforeEach(resetTestServer);

	it('keeps a live deadline and its transitive closure through a collection', async () => {
		await useTestServer('grace-live-closure');
		const { token } = await bootstrap();

		const dependency = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('a'),
			name: 'dependency'
		});
		const kept = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('b'),
			name: 'kept',
			references: [
				`${repeated('b')}-kept`,
				`${dependency.storePathHash}-dependency`
			]
		});
		const collectable = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('c'),
			name: 'collectable'
		});

		await pushPath(token, dependency);
		await pushPath(token, kept);
		await pushPath(token, collectable);
		await seedGraceDeadline(defaultCache(), kept.storePathHash, liveDeadline);

		await runGc();

		expect({
			kept: (await narInfoGeneration(kept.storePathHash)) !== undefined,
			dependency:
				(await narInfoGeneration(dependency.storePathHash)) !== undefined,
			collectable:
				(await narInfoGeneration(collectable.storePathHash)) !== undefined,
			deadlines: await graceDeadlines(defaultCache())
		}).toStrictEqual({
			kept: true,
			dependency: true,
			collectable: false,
			deadlines: [kept.storePathHash]
		});
	});

	it('drains a grace-managed cache once its deadlines expire', async () => {
		await useTestServer('grace-expiry-drain');
		const { token } = await bootstrap();

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('d'),
			name: 'expiring'
		});

		await pushPath(token, path);
		await seedGraceDeadline(
			defaultCache(),
			path.storePathHash,
			expiredDeadline
		);
		await markGraceManaged(defaultCache());

		await runGc();

		expect({
			path: await narInfoGeneration(path.storePathHash),
			deadlines: await graceDeadlines(defaultCache())
		}).toStrictEqual({ path: undefined, deadlines: [] });
	});

	it('drains a grace-managed cache with no deadlines', async () => {
		await useTestServer('grace-managed-empty');
		const { token } = await bootstrap();

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('g'),
			name: 'drained'
		});

		await pushPath(token, path);
		await markGraceManaged(defaultCache());

		await runGc();

		expect(await narInfoGeneration(path.storePathHash)).toBeUndefined();
	});

	it('keeps the empty-cache guard for a cache never grace-managed', async () => {
		await useTestServer('grace-guard-kept');
		const { token } = await bootstrap();

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('f'),
			name: 'guarded'
		});

		await pushPath(token, path);

		await runGc();

		expect(await narInfoGeneration(path.storePathHash)).not.toBeUndefined();
	});

	it('keeps the empty-cache guard when a path arrives during the scan', async () => {
		await useTestServer('grace-guard-arrival');
		const { token } = await bootstrap();
		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('f'),
			name: 'guarded'
		});
		const arrived = syntheticStorePathHash(1);

		await pushPath(token, path);
		await withoutAlarmArming(async () => {
			await driveScanTo(collectOneUnitOfWork, 'mark');
			await runInDurableObject(currentServer(), (instance) => {
				insertNarInfo(instance.context, arrived, 1);
			});
			await driveScanTo(collectOneUnitOfWork, undefined);
		});

		expect({
			guarded: await narInfoGeneration(path.storePathHash),
			arrived: await narInfoGeneration(arrived)
		}).toStrictEqual({ guarded: 0, arrived: 0 });
	});

	// A failed settle deletes a reserved narinfo row. Here the deleted row is
	// the cache's only present seed, which the seed phase has already seen.
	it('keeps the empty-cache guard when the only present seed is deleted during the scan', async () => {
		await useTestServer('grace-guard-deleted-seed');
		await bootstrap();
		const seed = syntheticStorePathHash(1);
		const unretained = syntheticStorePathHash(2);

		await withoutAlarmArming(async () => {
			await runInDurableObject(currentServer(), (instance) => {
				insertNarInfo(instance.context, seed, 1);
				insertRoot(instance.context, { name: 'channel', target: seed });
				insertNarInfo(instance.context, unretained, 2);
			});
			await driveScanTo(collectOneUnitOfWork, 'mark');
			await runInDurableObject(currentServer(), (instance, state) => {
				state.storage.sql.exec(
					'DELETE FROM narinfo WHERE cache_id = ? AND store_path_hash = ?',
					resolvedCache(instance.context).id,
					seed
				);
			});
			await driveScanTo(collectOneUnitOfWork, undefined);
		});

		expect({
			seed: await narInfoGeneration(seed),
			unretained: await narInfoGeneration(unretained)
		}).toStrictEqual({ seed: undefined, unretained: 0 });
	});

	it('drains a large expired closure across capped continuation runs', async () => {
		await useTestServer('grace-capped-drain');
		const { token } = await bootstrap();

		const first = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('1'),
			name: 'first'
		});
		const second = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('2'),
			name: 'second'
		});

		await pushPath(token, first);
		await pushPath(token, second);
		await seedGraceDeadline(
			defaultCache(),
			first.storePathHash,
			expiredDeadline
		);
		await seedGraceDeadline(
			defaultCache(),
			second.storePathHash,
			expiredDeadline
		);
		await markGraceManaged(defaultCache());

		await currentServer().runGarbageCollection();

		const continuation = () =>
			runInDurableObject(currentServer(), (_instance, state) =>
				state.storage.get(gcContinuationKey)
			);
		let progress = await continuation();
		while (progress !== undefined) {
			await runInDurableObject(currentServer(), (instance) =>
				runAlarmPass(instance)
			);
			progress = await continuation();
		}
		expect({
			generations: await Promise.all([
				narInfoGeneration(first.storePathHash),
				narInfoGeneration(second.storePathHash)
			]),
			continuation: progress
		}).toStrictEqual({
			generations: [undefined, undefined],
			continuation: undefined
		});
	});

	it('deletes the deadline with its narinfo', async () => {
		await useTestServer('grace-delete-cascade');
		const { token } = await bootstrap();

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('9'),
			name: 'deleted'
		});

		await pushPath(token, path);
		await seedGraceDeadline(defaultCache(), path.storePathHash, liveDeadline);

		const outcome = await deletePath(
			token,
			storePathHashSchema.parse(path.storePathHash)
		);

		expect({
			deleted: outcome.deleted,
			deadlines: await graceDeadlines(defaultCache())
		}).toStrictEqual({ deleted: true, deadlines: [] });
	});

	it('cache deletion removes its deadlines and grace-managed marker', async () => {
		await useTestServer('grace-cache-deletion');
		const { token } = await bootstrap({ caches: [{ scope: buildsCache }] });

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('8'),
			name: 'torn-down'
		});

		await pushPath(token, path, { cache: buildsCache });
		await seedGraceDeadline(buildsCache, path.storePathHash, liveDeadline);
		await markGraceManaged(buildsCache);

		const response = await authorisedFetch('/caches/builds?force=true', token, {
			method: 'DELETE'
		});
		const registryRow = await runInDurableObject(currentServer(), (instance) =>
			instance.context.db
				.select({ name: schema.cacheIdentities.name })
				.from(schema.cacheIdentities)
				.where(
					and(
						eq(schema.cacheIdentities.name, buildsCache.name),
						isNull(schema.cacheIdentities.deletedAt)
					)
				)
				.get()
		);

		expect({
			status: response.status,
			deadlines: await graceDeadlines(buildsCache),
			registryRow
		}).toStrictEqual({
			status: StatusCodes.OK,
			deadlines: [],
			registryRow: undefined
		});
	});
});

async function setDefaultCacheGrace(graceSeconds: number): Promise<void> {
	await runInDurableObject(currentServer(), (instance) => {
		const cache = resolvedCache(instance.context, defaultCache());

		instance.context.db
			.update(schema.cacheIdentities)
			.set({ graceSeconds: graceSecondsSchema.parse(graceSeconds) })
			.where(eq(schema.cacheIdentities.id, cache.id))
			.run();
	});
}

async function clearDefaultCacheGrace(): Promise<void> {
	await runInDurableObject(currentServer(), (instance) => {
		const cache = resolvedCache(instance.context, defaultCache());

		instance.context.db
			.update(schema.cacheIdentities)
			.set({ graceSeconds: sql`NULL` })
			.where(eq(schema.cacheIdentities.id, cache.id))
			.run();
	});
}

// Runs the pass that grants released targets their deadlines.
async function drainRootReleases(): Promise<void> {
	await runInDurableObject(currentServer(), (instance) =>
		instance.resumeRootReleases()
	);
}

async function graceDeadlineRows(
	cache: CacheScope
): Promise<readonly { storePathHash: string; retainUntil: string }[]> {
	return runInDurableObject(currentServer(), (instance) => {
		const resolved = resolvedCache(instance.context, cache);

		return instance.context.db
			.select({
				storePathHash: schema.retentionGrace.storePathHash,
				retainUntil: schema.retentionGrace.retainUntil
			})
			.from(schema.retentionGrace)
			.where(eq(schema.retentionGrace.cacheId, resolved.id))
			.orderBy(schema.retentionGrace.storePathHash)
			.all();
	});
}

async function hasGraceManagedMarker(cache: CacheScope): Promise<boolean> {
	return runInDurableObject(currentServer(), (instance) => {
		const resolved = instance.context.cacheRepository.resolve(cache);

		if (resolved === undefined) {
			return false;
		}

		return (
			instance.context.db
				.select({ graceManaged: schema.cacheIdentities.graceManaged })
				.from(schema.cacheIdentities)
				.where(eq(schema.cacheIdentities.id, resolved.id))
				.get()?.graceManaged ?? false
		);
	});
}

/**
The `grace_managed` flag of every cache identity, keyed by legacy name.
*/
describe('retention grace transitions', () => {
	beforeEach(resetTestServer);

	// The shared clock starts at 2026-01-01T00:00:00Z, so a 24-hour grace from a
	// transition processed immediately lands on the next midnight.
	const dayGraceSeconds = graceSecondsSchema.parse(86_400);
	const dayAfterStart = '2026-01-02T00:00:00.000Z';

	it('grants deadlines to the targets a replacement releases', async () => {
		await useTestServer('transition-replace');
		const { token } = await bootstrap();

		const kept = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('a'),
			name: 'kept'
		});
		const released = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('b'),
			name: 'released'
		});

		await pushPath(token, kept);
		await pushPath(token, released);
		// Grace is configured only after publication, so the replacement below is
		// the sole source of any deadline.
		await setDefaultCacheGrace(dayGraceSeconds);
		await setRoot(token, {
			name: 'channel',
			targets: [kept.storePath, released.storePath]
		});
		await setRoot(token, { name: 'channel', targets: [kept.storePath] });
		await drainRootReleases();

		expect({
			deadlines: await graceDeadlineRows(defaultCache()),
			graceManaged: await hasGraceManagedMarker(defaultCache())
		}).toStrictEqual({
			deadlines: [
				{ storePathHash: released.storePathHash, retainUntil: dayAfterStart }
			],
			graceManaged: true
		});
	});

	it('replaces a root with an empty target set and releases every target', async () => {
		await useTestServer('transition-settle-empty');
		const { token } = await bootstrap();

		const released = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('c'),
			name: 'released'
		});

		await pushPath(token, released);
		await setDefaultCacheGrace(dayGraceSeconds);
		await setRoot(token, { name: 'channel', targets: [released.storePath] });

		// Replacing the target set must preserve the root row and its expiry while
		// granting grace to the released path.
		const settled = await setRoot(token, { name: 'channel', targets: [] });
		await drainRootReleases();
		const { roots } = await listRoots(token);
		const remaining = await listRootTargets(token, 'channel');
		const deadlines = await graceDeadlineRows(defaultCache());

		await runGc();
		const wasHeldDuringGrace =
			(await narInfoGeneration(released.storePathHash)) !== undefined;

		vi.setSystemTime(new Date('2026-01-03T00:00:00.000Z'));
		await runGc();

		expect({
			settled,
			roots,
			remaining: remaining.targets,
			deadlines,
			duringGrace: wasHeldDuringGrace,
			afterGrace:
				(await narInfoGeneration(released.storePathHash)) !== undefined
		}).toStrictEqual({
			settled: {
				name: 'channel',
				expired: false,
				createdAt: '2026-01-01T00:00:00.000Z',
				updatedAt: '2026-01-01T00:00:00.000Z',
				targets: []
			},
			roots: [
				{
					name: 'channel',
					expired: false,
					createdAt: '2026-01-01T00:00:00.000Z',
					updatedAt: '2026-01-01T00:00:00.000Z',
					targetCount: 0
				}
			],
			remaining: [],
			deadlines: [
				{ storePathHash: released.storePathHash, retainUntil: dayAfterStart }
			],
			duringGrace: true,
			afterGrace: false
		});
	});

	it('grants no deadline to a released target whose path was deleted', async () => {
		await useTestServer('transition-deleted');
		const { token } = await bootstrap();

		const kept = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('7'),
			name: 'kept'
		});
		const deleted = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('8'),
			name: 'deleted'
		});

		await pushPath(token, kept);
		await pushPath(token, deleted);
		await setDefaultCacheGrace(dayGraceSeconds);
		await setRoot(token, {
			name: 'channel',
			targets: [kept.storePath, deleted.storePath]
		});
		// The delete leaves the root's target row behind, so the removal below
		// still releases the vanished hash; no deadline may back it.
		await deletePath(token, deleted.storePathHash);
		await removeRoot(token, 'channel');
		await drainRootReleases();

		expect(await graceDeadlineRows(defaultCache())).toStrictEqual([
			{ storePathHash: kept.storePathHash, retainUntil: dayAfterStart }
		]);
	});

	it('grants deadlines to every target of a removed root, surviving a collection', async () => {
		await useTestServer('transition-remove');
		const { token } = await bootstrap();

		const first = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('1'),
			name: 'first'
		});
		const second = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('2'),
			name: 'second'
		});

		await pushPath(token, first);
		await pushPath(token, second);
		// Grace is configured only after publication, so the removal below is the
		// sole source of the deadlines.
		await setDefaultCacheGrace(dayGraceSeconds);
		await setRoot(token, {
			name: 'channel',
			targets: [first.storePath, second.storePath]
		});
		await removeRoot(token, 'channel');
		await runGc();

		expect({
			deadlines: await graceDeadlineRows(defaultCache()),
			first: (await narInfoGeneration(first.storePathHash)) !== undefined,
			second: (await narInfoGeneration(second.storePathHash)) !== undefined
		}).toStrictEqual({
			deadlines: [
				{ storePathHash: first.storePathHash, retainUntil: dayAfterStart },
				{ storePathHash: second.storePathHash, retainUntil: dayAfterStart }
			],
			first: true,
			second: true
		});
	});

	it('anchors an expiry transition at the nominal expiry, not the collection', async () => {
		await useTestServer('transition-expiry');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('3'),
			name: 'expiring'
		});

		await pushPath(token, path);
		await setRoot(token, {
			name: 'channel',
			targets: [path.storePath],
			retention: { kind: 'duration', seconds: 3600 }
		});

		// The collection runs an hour after the root's expiry; the deadline must
		// still measure from the expiry itself.
		vi.setSystemTime(new Date('2026-01-01T02:00:00.000Z'));
		await runGc();

		expect({
			deadlines: await graceDeadlineRows(defaultCache()),
			path: (await narInfoGeneration(path.storePathHash)) !== undefined,
			graceManaged: await hasGraceManagedMarker(defaultCache())
		}).toStrictEqual({
			deadlines: [
				{
					storePathHash: path.storePathHash,
					retainUntil: '2026-01-02T01:00:00.000Z'
				}
			],
			path: true,
			graceManaged: true
		});
	});

	it('expires roots in bounded batches and resumes the remainder by alarm', async () => {
		await useTestServer('transition-expiry-continuation');
		const { token } = await bootstrap();
		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('6'),
			name: 'shared-target'
		});

		await pushPath(token, path);
		await setDefaultCacheGrace(dayGraceSeconds);

		const rootCount = maxRootsExpiredPerRun + 1;
		const firstExpiry = Date.now() - rootCount * 1000;
		const finalDeadline = new Date(
			firstExpiry + maxRootsExpiredPerRun * 1000 + dayGraceSeconds * 1000
		).toISOString();

		await runInDurableObject(currentServer(), (instance) => {
			const cache = resolvedCache(instance.context);

			for (let index = 0; index < rootCount; index += 1) {
				const name = rootNameSchema.parse(
					`expired-${String(index).padStart(2, '0')}`
				);
				const expiresAt = isoTimestamp(new Date(firstExpiry + index * 1000));

				instance.context.db
					.insert(schema.retentionRoots)
					.values({
						cacheId: cache.id,
						name,
						expiresAt,
						createdAt: expiresAt,
						updatedAt: expiresAt
					})
					.run();
				instance.context.db
					.insert(schema.retentionRootTargets)
					.values({
						cacheId: cache.id,
						rootName: name,
						storePathHash: path.storePathHash,
						storePath: path.storePath
					})
					.run();
			}
		});

		const resolveGrace = vi.spyOn(
			RetentionService.prototype,
			'resolveGraceSeconds'
		);

		try {
			const observed = await runInDurableObject(
				currentServer(),
				async (instance, state) => {
					// One step expires `maxRootsExpiredPerRun` roots and the budget stops
					// the pass there, leaving the remainder for the alarm.
					await underOneUnitOfWork(() => instance.runGarbageCollection());

					const firstPass = {
						remainingRoots: instance.context.db
							.select({ name: schema.retentionRoots.name })
							.from(schema.retentionRoots)
							.all().length,
						continuation: await state.storage.get(gcContinuationKey),
						graceResolutions: resolveGrace.mock.calls.length
					};

					await state.storage.deleteAlarm();
					resolveGrace.mockClear();
					// The maintenance passes take turns: the first alarm drains the
					// releases of the expired roots, and the second resumes the
					// collection.
					await runAlarmPass(instance);
					await runAlarmPass(instance);

					await state.storage.deleteAlarm();

					return {
						firstPass,
						settled: {
							remainingRoots: instance.context.db
								.select({ name: schema.retentionRoots.name })
								.from(schema.retentionRoots)
								.all().length,
							deadline: instance.context.db
								.select({ retainUntil: schema.retentionGrace.retainUntil })
								.from(schema.retentionGrace)
								.get()?.retainUntil,
							continuation: await state.storage.get(gcContinuationKey),
							graceResolutions: resolveGrace.mock.calls.length
						}
					};
				}
			);

			expect(observed).toStrictEqual({
				firstPass: {
					remainingRoots: 1,
					continuation: [tenantWideContinuation],
					graceResolutions: 1
				},
				settled: {
					remainingRoots: 0,
					deadline: finalDeadline,
					continuation: undefined,
					graceResolutions: 1
				}
			});
		} finally {
			resolveGrace.mockRestore();
		}
	});

	it('continues target batches within a stored root across passes', async () => {
		await useTestServer('transition-expiry-target-continuation');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);
		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('0'),
			name: 'retained-across-target-batches'
		});
		await pushPath(token, path);
		const rootName = rootNameSchema.parse('multi-target');
		const expiresAt = isoTimestamp(new Date(Date.now() - 1000));
		// More targets than one step covers. The first pass removes the root and
		// leaves some of its released targets outstanding.
		const targetCount = phaseStepSize + 2;

		const observed = await withoutAlarmArming(() =>
			runInDurableObject(currentServer(), async (instance, state) => {
				const cache = resolvedCache(instance.context);

				instance.context.db
					.insert(schema.retentionRoots)
					.values({
						cacheId: cache.id,
						name: rootName,
						expiresAt,
						createdAt: expiresAt,
						updatedAt: expiresAt
					})
					.run();
				instance.context.db
					.insert(schema.retentionRootTargets)
					.values({
						cacheId: cache.id,
						rootName,
						storePathHash: path.storePathHash,
						storePath: path.storePath
					})
					.run();
				state.storage.sql.exec(
					`WITH RECURSIVE numbers(value) AS (
							VALUES (1)
							UNION ALL
							SELECT value + 1 FROM numbers WHERE value < ?
						)
						INSERT INTO retention_root_target (
							cache_id, root_name, store_path_hash, store_path
						)
						SELECT ?, ?, printf('%032d', value),
							'/nix/store/' || printf('%032d', value) || '-target'
						FROM numbers`,
					targetCount - 1,
					cache.id,
					rootName
				);

				const stateSnapshot = (): {
					readonly roots: number;
					readonly targets: number;
					readonly pathPresent: boolean;
					readonly deadlines: number;
				} => ({
					roots:
						instance.context.db
							.select({ count: sql<number>`count(*)` })
							.from(schema.retentionRoots)
							.get()?.count ?? 0,
					targets:
						instance.context.db
							.select({ count: sql<number>`count(*)` })
							.from(schema.retentionRootTargets)
							.get()?.count ?? 0,
					pathPresent:
						instance.context.db
							.select({ storePathHash: schema.narInfos.storePathHash })
							.from(schema.narInfos)
							.where(eq(schema.narInfos.storePathHash, path.storePathHash))
							.get() !== undefined,
					deadlines:
						instance.context.db
							.select({ count: sql<number>`count(*)` })
							.from(schema.retentionGrace)
							.get()?.count ?? 0
				});

				await underOneUnitOfWork(() => instance.runGarbageCollection());
				const firstPass = {
					...stateSnapshot(),
					continuation: await state.storage.get(gcContinuationKey)
				};

				await state.storage.deleteAlarm();
				// The maintenance passes take turns: the first alarm drains the rest
				// of the release, and the second resumes the collection.
				await runAlarmPass(instance);
				await runAlarmPass(instance);
				await state.storage.deleteAlarm();

				return {
					firstPass,
					settled: {
						...stateSnapshot(),
						continuation: await state.storage.get(gcContinuationKey)
					}
				};
			})
		);

		expect(observed).toStrictEqual({
			firstPass: {
				roots: 0,
				targets: targetCount - phaseStepSize,
				pathPresent: true,
				deadlines: 1,
				continuation: [tenantWideContinuation]
			},
			settled: {
				roots: 0,
				targets: 0,
				pathPresent: true,
				deadlines: 1,
				continuation: undefined
			}
		});
	});

	it('cannot shorten a deadline with a later, earlier-anchored event', async () => {
		await useTestServer('transition-monotonic');
		await bootstrap();

		const hash = storePathHashSchema.parse(repeated('7'));

		await runInDurableObject(currentServer(), (instance) => {
			const service = new RetentionService(instance.context);
			const cache = resolvedCache(instance.context);
			service.extendGraceDeadlines(
				cache,
				[hash],
				isoTimestampSchema.parse('2026-03-01T00:00:00.000Z')
			);
			service.extendGraceDeadlines(
				cache,
				[hash],
				isoTimestampSchema.parse('2026-02-01T00:00:00.000Z')
			);
		});

		expect(await graceDeadlineRows(defaultCache())).toStrictEqual([
			{ storePathHash: hash, retainUntil: '2026-03-01T00:00:00.000Z' }
		]);
	});

	it('marks the cache on a zero grace without granting a deadline', async () => {
		await useTestServer('transition-zero');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(0);

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('4'),
			name: 'zero'
		});

		await pushPath(token, path);
		await setRoot(token, { name: 'channel', targets: [path.storePath] });
		await removeRoot(token, 'channel');

		expect({
			deadlines: await graceDeadlineRows(defaultCache()),
			graceManaged: await hasGraceManagedMarker(defaultCache())
		}).toStrictEqual({ deadlines: [], graceManaged: true });
	});

	it('leaves a cache with no configured grace untouched', async () => {
		await useTestServer('transition-no-grace');
		const { token } = await bootstrap();

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('5'),
			name: 'unmatched'
		});

		await pushPath(token, path);
		await setRoot(token, { name: 'channel', targets: [path.storePath] });
		await removeRoot(token, 'channel');

		expect({
			deadlines: await graceDeadlineRows(defaultCache()),
			graceManaged: await hasGraceManagedMarker(defaultCache())
		}).toStrictEqual({ deadlines: [], graceManaged: false });
	});

	it('resolves grace independently for each cache', async () => {
		await useTestServer('transition-cache-grace');
		await bootstrap();

		const resolved = await runInDurableObject(currentServer(), (instance) => {
			const service = new RetentionService(instance.context);
			const pr5 = instance.context.cacheRepository.resolveOrCreate(
				pr5Cache,
				'public'
			);
			const builds = instance.context.cacheRepository.resolveOrCreate(
				buildsCache,
				'public'
			);
			const withoutConfiguration = service.resolveGraceSeconds(pr5);

			instance.context.db
				.update(schema.cacheIdentities)
				.set({ graceSeconds: graceSecondsSchema.parse(3600) })
				.where(eq(schema.cacheIdentities.id, pr5.id))
				.run();
			instance.context.db
				.update(schema.cacheIdentities)
				.set({ graceSeconds: graceSecondsSchema.parse(604_800) })
				.where(eq(schema.cacheIdentities.id, builds.id))
				.run();

			return {
				withoutConfiguration,
				prCache: service.resolveGraceSeconds(pr5),
				otherCache: service.resolveGraceSeconds(builds)
			};
		});

		expect(resolved).toStrictEqual({
			withoutConfiguration: undefined,
			prCache: 3600,
			otherCache: 604_800
		});
	});

	it('supports grace on a private cache', async () => {
		await useTestServer('transition-cache-access');
		await bootstrap();

		const resolved = await runInDurableObject(currentServer(), (instance) => {
			const service = new RetentionService(instance.context);
			const privateCache = instance.context.cacheRepository.resolveOrCreate(
				buildsCache,
				'private'
			);
			const publicCache = instance.context.cacheRepository.resolveOrCreate(
				namedCache('private'),
				'public'
			);

			instance.context.db
				.update(schema.cacheIdentities)
				.set({ graceSeconds: graceSecondsSchema.parse(604_800) })
				.where(eq(schema.cacheIdentities.id, privateCache.id))
				.run();
			instance.context.db
				.update(schema.cacheIdentities)
				.set({ graceSeconds: graceSecondsSchema.parse(3600) })
				.where(eq(schema.cacheIdentities.id, publicCache.id))
				.run();

			return {
				privateCache: service.resolveGraceSeconds(privateCache),
				publicCache: service.resolveGraceSeconds(publicCache)
			};
		});

		expect(resolved).toStrictEqual({
			privateCache: 604_800,
			publicCache: 3600
		});
	});
});

describe('retention grace at publication', () => {
	beforeEach(resetTestServer);

	const dayGraceSeconds = graceSecondsSchema.parse(86_400);
	const dayAfterStart = '2026-01-02T00:00:00.000Z';

	it('normalises grace decisions across a rolling deployment', () => {
		const decision = {
			reportsGrace: true,
			graceSeconds: dayGraceSeconds
		};

		expect({
			current: parseStoredGraceDecision(JSON.stringify(decision)),
			rolling: parseStoredGraceDecision(
				JSON.stringify({ plan: true, graceSeconds: dayGraceSeconds })
			),
			written: serialiseGraceDecision(decision)
		}).toStrictEqual({
			current: decision,
			rolling: decision,
			written: JSON.stringify(decision)
		});
	});

	it('grants the deadline atomically with an immediate publication', async () => {
		await useTestServer('publication-immediate');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('a'),
			name: 'published'
		});

		await pushPath(token, path);
		await runGc();

		expect({
			deadlines: await graceDeadlineRows(defaultCache()),
			graceManaged: await hasGraceManagedMarker(defaultCache()),
			path: (await narInfoGeneration(path.storePathHash)) !== undefined
		}).toStrictEqual({
			deadlines: [
				{ storePathHash: path.storePathHash, retainUntil: dayAfterStart }
			],
			graceManaged: true,
			path: true
		});
	});

	it('rounds the deadline of a publication up to a whole hour', async () => {
		await useTestServer('publication-rounds');
		await bootstrap();
		await setDefaultCacheGrace(1800);
		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('a'),
			name: 'published'
		});
		vi.setSystemTime(new Date('2026-01-01T00:20:00.000Z'));

		await pushPath(await issueServerSignedToken(adminGrants()), path);

		expect(await graceDeadlineRows(defaultCache())).toStrictEqual([
			{
				storePathHash: path.storePathHash,
				retainUntil: '2026-01-01T01:00:00.000Z'
			}
		]);
	});

	it('grants the deadline to a rooted publication too', async () => {
		await useTestServer('publication-rooted');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('b'),
			name: 'rooted'
		});

		await pushPath(token, path);
		await setRoot(token, { name: 'channel', targets: [path.storePath] });

		expect(await graceDeadlineRows(defaultCache())).toStrictEqual([
			{ storePathHash: path.storePathHash, retainUntil: dayAfterStart }
		]);
	});

	it('keeps the captured grace after grace is cleared on a deferred upload', async () => {
		await useTestServer('publication-deferred');
		await clearBlobStorage();
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const nar = await verifiableNar('grace-deferred');
		const metadata = uploadMetadata({
			storePathHash: repeated('c'),
			references: [],
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});
		const upload = expectSingleUploadDecision(
			await negotiateUploads(token, [metadata]),
			metadata
		);

		await putNarBytes(upload.r2Key, nar);
		await markUploadPendingVerification(upload.uploadId);

		const pendingDecision = await runInDurableObject(
			currentServer(),
			(instance) =>
				parseStoredGraceDecision(
					instance.context.db
						.select({
							graceDecisionJson: schema.pendingUploads.graceDecisionJson
						})
						.from(schema.pendingUploads)
						.where(eq(schema.pendingUploads.id, upload.uploadId))
						.get()?.graceDecisionJson
				)
		);
		const beforeVerification = await graceDeadlineRows(defaultCache());

		await clearDefaultCacheGrace();
		await verifyTenant(
			rootLogger(),
			env,
			new NarReadBufferPool(),
			currentServerTenant(),
			{ batchSize: 10 }
		);

		expect({
			pendingDecision,
			beforeVerification,
			afterVerification: await graceDeadlineRows(defaultCache())
		}).toStrictEqual({
			pendingDecision: {
				reportsGrace: false,
				graceSeconds: dayGraceSeconds,
				retentionEpoch: 0
			},
			beforeVerification: [],
			afterVerification: [
				{ storePathHash: metadata.storePathHash, retainUntil: dayAfterStart }
			]
		});
	});

	// Rows written before the grace-decision column was added have NULL in that
	// column. Verification must treat NULL as no captured grace, even if the
	// cache now has grace configured.
	it('materialises a pre-decision pending row without granting grace', async () => {
		await useTestServer('publication-null-decision');
		await clearBlobStorage();
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const nar = await verifiableNar('grace-null-decision');
		const metadata = uploadMetadata({
			storePathHash: repeated('h'),
			references: [],
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});
		const upload = expectSingleUploadDecision(
			await negotiateUploads(token, [metadata]),
			metadata
		);

		await putNarBytes(upload.r2Key, nar);
		await markUploadPendingVerification(upload.uploadId);
		await runInDurableObject(currentServer(), (_instance, state) => {
			state.storage.sql.exec(
				'UPDATE pending_upload SET grace_decision_json = NULL WHERE id = ?',
				upload.uploadId
			);
		});
		await verifyCurrentTenant();

		expect({
			materialised:
				(await narInfoGeneration(metadata.storePathHash)) !== undefined,
			deadlines: await graceDeadlineRows(defaultCache()),
			graceManaged: await hasGraceManagedMarker(defaultCache())
		}).toStrictEqual({
			materialised: true,
			deadlines: [],
			graceManaged: false
		});
	});

	it('does not grant grace when verification fails', async () => {
		await useTestServer('publication-mismatch');
		await clearBlobStorage();
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const good = await verifiableNar('grace-good');
		const wrong = await verifiableNar('grace-wrong');
		const metadata = uploadMetadata({
			storePathHash: repeated('d'),
			references: [],
			narHash: good.narHash,
			narSize: good.narSize,
			fileHash: wrong.fileHash,
			fileSize: wrong.narBytes.byteLength
		});
		const upload = expectSingleUploadDecision(
			await negotiateUploads(token, [metadata]),
			metadata
		);

		// The compressed hash matches, but the bytes decode to a different NAR.
		await putNarBytes(upload.r2Key, wrong);
		await markUploadPendingVerification(upload.uploadId);
		await verifyCurrentTenant();

		expect({
			deadlines: await graceDeadlineRows(defaultCache()),
			graceManaged: await hasGraceManagedMarker(defaultCache())
		}).toStrictEqual({ deadlines: [], graceManaged: false });
	});

	it('marks the cache grace-managed at publication on a zero grace', async () => {
		await useTestServer('publication-zero');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(0);

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('f'),
			name: 'zero-grace'
		});

		await pushPath(token, path);

		const beforeCollection = {
			deadlines: await graceDeadlineRows(defaultCache()),
			graceManaged: await hasGraceManagedMarker(defaultCache())
		};

		await runGc();

		expect({
			...beforeCollection,
			path: await narInfoGeneration(path.storePathHash)
		}).toStrictEqual({
			deadlines: [],
			graceManaged: true,
			path: undefined
		});
	});

	it('leaves a publication without configured grace unmanaged', async () => {
		await useTestServer('publication-no-grace');
		const { token } = await bootstrap();

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('g'),
			name: 'unmatched'
		});

		await pushPath(token, path);

		expect({
			deadlines: await graceDeadlineRows(defaultCache()),
			graceManaged: await hasGraceManagedMarker(defaultCache())
		}).toStrictEqual({ deadlines: [], graceManaged: false });
	});

	it('reports the stored maximum deadline, not the shorter candidate this commit alone computed', async () => {
		await useTestServer('publication-stored-maximum');
		await clearBlobStorage();
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const nar = await verifiableNar('publication-stored-maximum');
		const seed = uploadMetadata({
			storePathHash: repeated('h'),
			name: 'seed',
			references: [],
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});

		await pushPath(token, seed, { cache: defaultCache(), nar });

		const reused = uploadMetadata({
			storePathHash: repeated('i'),
			name: 'reused',
			references: [],
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});

		// Seed a later deadline than this commit would calculate.
		await seedGraceDeadline(defaultCache(), reused.storePathHash, liveDeadline);

		const negotiated = await negotiateUploads(
			token,
			[reused],
			defaultCache(),
			true
		);
		const decision = negotiated.uploads[0];

		if (decision?.action !== 'commit') {
			throw new Error('the reused path must plan a commit');
		}

		const conversation = await openCommitSession(token);

		conversation.send({ op: 'commit', uploadId: decision.uploadId });
		const frame = await conversation.nextFrame();
		conversation.socket.close();

		if (frame.ev !== 'settled') {
			throw new Error('the reused path must settle immediately');
		}

		expect({
			frameGrace: frame.grace,
			deadlines: await graceDeadlineRows(defaultCache())
		}).toStrictEqual({
			frameGrace: { retainUntil: liveDeadline },
			deadlines: [
				{ storePathHash: seed.storePathHash, retainUntil: dayAfterStart },
				{ storePathHash: reused.storePathHash, retainUntil: liveDeadline }
			]
		});
	});

	// A losing reservation returns success without materialising its own upload.
	// It must apply its captured grace decision before discarding the pending
	// row. Negotiate both reservations before committing either one so the
	// second commit deterministically takes this path.
	it.each([
		{
			id: 'positive',
			configuredGraceSeconds: 3600,
			reportsGrace: true,
			expectManaged: true,
			expectRetainUntil: '2026-01-01T01:00:00.000Z',
			expectGrace: { retainUntil: '2026-01-01T01:00:00.000Z' }
		},
		{
			id: 'legacy',
			configuredGraceSeconds: undefined,
			reportsGrace: false,
			expectManaged: false,
			expectRetainUntil: undefined,
			expectGrace: undefined
		},
		{
			id: 'zero',
			configuredGraceSeconds: 0,
			reportsGrace: true,
			expectManaged: true,
			expectRetainUntil: undefined,
			expectGrace: { graceSeconds: 0 }
		}
	] as const)(
		'applies captured grace to a re-drive concede ($id)',
		async ({
			id,
			configuredGraceSeconds,
			reportsGrace: shouldReportGrace,
			expectManaged,
			expectRetainUntil,
			expectGrace
		}) => {
			await useTestServer(`concede-redrive-${id}`);
			const { token } = await bootstrap();

			if (configuredGraceSeconds !== undefined) {
				await setDefaultCacheGrace(configuredGraceSeconds);
			}

			const nar = await verifiableNar(`concede-redrive-${id}`);
			const metadata = uploadMetadata({
				storePathHash: repeated('r'),
				name: 'contested',
				references: [],
				narHash: nar.narHash,
				narSize: nar.narSize,
				fileHash: nar.fileHash,
				fileSize: nar.narBytes.byteLength
			});
			const first = await negotiateUploads(
				token,
				[metadata],
				defaultCache(),
				shouldReportGrace
			);
			const second = await negotiateUploads(
				token,
				[metadata],
				defaultCache(),
				shouldReportGrace
			);
			const winnerDecision = first.uploads[0];
			const loserDecision = second.uploads[0];

			if (
				winnerDecision?.action !== 'upload' ||
				loserDecision?.action !== 'upload'
			) {
				throw new Error('both negotiations must plan a fresh upload');
			}

			await putNarBytes(winnerDecision.r2Key, nar);
			// commitUpload also runs verification when this fresh upload is deferred.
			await commitUpload(token, uploadIdSchema.parse(winnerDecision.uploadId));

			const loserConversation = await openCommitSession(token);

			loserConversation.send({
				op: 'commit',
				uploadId: loserDecision.uploadId
			});
			const loserFrame = await loserConversation.nextFrame();
			loserConversation.socket.close();

			if (loserFrame.ev !== 'settled') {
				throw new Error('the loser must concede immediately, not defer');
			}

			expect({
				status: loserFrame.response.status,
				hasGraceKey: 'grace' in loserFrame,
				grace: loserFrame.grace,
				graceManaged: await hasGraceManagedMarker(defaultCache()),
				deadlines: await graceDeadlineRows(defaultCache())
			}).toStrictEqual({
				status: 'already-present',
				hasGraceKey: shouldReportGrace,
				grace: expectGrace,
				graceManaged: expectManaged,
				deadlines:
					expectRetainUntil === undefined
						? []
						: [
								{
									storePathHash: metadata.storePathHash,
									retainUntil: expectRetainUntil
								}
							]
			});
		}
	);

	it('applies captured grace when a fresh reservation concedes to a committed winner', async () => {
		await useTestServer('concede-to-winner');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(3600);

		const nar = await verifiableNar('concede-to-winner');
		const metadata = uploadMetadata({
			storePathHash: repeated('s'),
			name: 'contested',
			references: [],
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});

		// Commit the winning generation before exercising a losing reservation for
		// the same store path. This branch does not read the loser's pending row, so
		// the test can use a synthetic upload ID.
		await pushPath(token, metadata, { cache: defaultCache(), nar });

		const outcome = await runInDurableObject(
			currentServer(),
			async (instance) => {
				const cache = resolvedCache(instance.context);

				return pipelineFor(instance.context).concedeToWinner(
					rootLogger(),
					cache,
					uploadIdSchema.parse('loser-upload'),
					uploadPathNegotiation(metadata),
					await currentNarObjectKey(metadata.narHash),
					{ reportsGrace: true, graceSeconds: graceSecondsSchema.parse(3600) }
				);
			}
		);

		expect({
			outcome,
			graceManaged: await hasGraceManagedMarker(defaultCache()),
			deadlines: await graceDeadlineRows(defaultCache())
		}).toStrictEqual({
			outcome: {
				kind: 'settled',
				response: {
					storePathHash: metadata.storePathHash,
					narHash: metadata.narHash,
					status: 'already-present'
				},
				grace: { retainUntil: '2026-01-01T01:00:00.000Z' }
			},
			graceManaged: true,
			deadlines: [
				{
					storePathHash: metadata.storePathHash,
					retainUntil: '2026-01-01T01:00:00.000Z'
				}
			]
		});
	});

	// The captured grace decision exists only on the pending row. Apply it before
	// deleting that row and its staging object so a cleanup failure cannot lose
	// the grant.
	it('applies the captured grace before the concede destroys the decision', async () => {
		await useTestServer('concede-ordering');
		const { token } = await bootstrap();

		const nar = await verifiableNar('concede-ordering');
		const metadata = uploadMetadata({
			storePathHash: repeated('w'),
			name: 'contested',
			references: [],
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});

		const upload = expectSingleUploadDecision(
			await negotiateUploads(token, [metadata]),
			metadata
		);
		const loserRow = await pendingRowSnapshot(upload.uploadId);

		await putNarBytes(upload.r2Key, nar);
		await commitUpload(token, upload.uploadId);
		await runInDurableObject(currentServer(), (instance) => {
			instance.context.db
				.insert(schema.pendingUploads)
				.values({
					...loserRow,
					id: uploadIdSchema.parse('loser-upload'),
					r2Key: r2ObjectKeySchema.parse('staging/loser-upload')
				})
				.run();
		});

		const outcome = await runInDurableObject(
			currentServer(),
			async (instance) => {
				const cache = resolvedCache(instance.context);

				instance.context.env = {
					...instance.context.env,
					BLOBS: failingDeleteBucket(instance.context.env.BLOBS)
				};

				try {
					await pipelineFor(instance.context).concedeToWinner(
						rootLogger(),
						cache,
						uploadIdSchema.parse('loser-upload'),
						uploadPathNegotiation(metadata),
						r2ObjectKeySchema.parse('staging/loser-upload'),
						{ reportsGrace: true, graceSeconds: graceSecondsSchema.parse(3600) }
					);

					return 'settled' as const;
				} catch {
					return 'failed' as const;
				}
			}
		);

		expect({
			outcome,
			deadlines: await graceDeadlineRows(defaultCache())
		}).toStrictEqual({
			outcome: 'failed',
			deadlines: [
				{
					storePathHash: metadata.storePathHash,
					retainUntil: '2026-01-01T01:00:00.000Z'
				}
			]
		});
	});

	// A crash after the reference edge is committed can leave the grace decision
	// on the pending row. A later verification pass must apply that decision
	// before it clears the row.
	it('reapplies the stored decision when recovery re-claims a committed generation', async () => {
		await useTestServer('grace-recovery');
		await clearBlobStorage();
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const nar = await verifiableNar('grace-recovery');
		const metadata = uploadMetadata({
			storePathHash: repeated('x'),
			references: [],
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});
		const upload = expectSingleUploadDecision(
			await negotiateUploads(token, [metadata]),
			metadata
		);

		await putNarBytes(upload.r2Key, nar);
		await markUploadPendingVerification(upload.uploadId);

		const row = await pendingRowSnapshot(upload.uploadId);
		await verifyCurrentTenant();

		// Restore the pending row but remove the applied grace state to reproduce
		// that crash boundary.
		await runInDurableObject(currentServer(), (instance) => {
			const cache = resolvedCache(instance.context);

			instance.context.db
				.delete(schema.retentionGrace)
				.where(eq(schema.retentionGrace.cacheId, cache.id))
				.run();
			instance.context.db
				.update(schema.cacheIdentities)
				.set({ graceManaged: false })
				.where(eq(schema.cacheIdentities.id, cache.id))
				.run();
			instance.context.db
				.insert(schema.pendingUploads)
				.values({
					...row,
					r2Key: narObjectKey(metadata.narHash),
					verdict: 'pending',
					claimedAt: undefined
				})
				.run();
		});

		await verifyCurrentTenant();

		expect({
			deadlines: await graceDeadlineRows(defaultCache()),
			graceManaged: await hasGraceManagedMarker(defaultCache()),
			verdict: await pendingUploadVerdict(upload.uploadId)
		}).toStrictEqual({
			deadlines: [
				{ storePathHash: metadata.storePathHash, retainUntil: dayAfterStart }
			],
			graceManaged: true,
			verdict: undefined
		});
	});

	// The winner can change while object repair is awaited. Re-read its identity
	// before settling so a stale generation cannot discard the pending row and
	// its captured grace decision.
	it('defers when the winner changes during concession', async () => {
		await useTestServer('concede-moved-winner');
		const { token } = await bootstrap();

		const nar = await verifiableNar('concede-moved-winner');
		const metadata = uploadMetadata({
			storePathHash: repeated('0'),
			name: 'contested',
			references: [],
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});

		await pushPath(token, metadata, { cache: defaultCache(), nar });

		const hash = storePathHashSchema.parse(metadata.storePathHash);
		const result = await runInDurableObject(
			currentServer(),
			async (instance, state) => {
				const cache = resolvedCache(instance.context);

				// Change the generation during the first object-repair probe.
				let hasMoved = false;
				const moveWinner = (): void => {
					if (hasMoved) {
						return;
					}

					hasMoved = true;
					instance.context.db
						.update(schema.narInfos)
						.set({ generation: sql`${schema.narInfos.generation} + 1` })
						.where(
							and(
								eq(schema.narInfos.cacheId, cache.id),
								eq(schema.narInfos.storePathHash, hash)
							)
						)
						.run();
				};
				const context = new ServerContext(state, {
					...instance.context.env,
					BLOBS: headTappingBucket(instance.context.env.BLOBS, moveWinner)
				});
				const outcome = await pipelineFor(context).concedeToWinner(
					rootLogger(),
					cache,
					uploadIdSchema.parse('loser-upload'),
					uploadPathNegotiation(metadata),
					narObjectKey(metadata.narHash),
					{ reportsGrace: true, graceSeconds: graceSecondsSchema.parse(3600) }
				);

				return { outcome, hasMoved };
			}
		);

		// The replacement generation has no committed edge, so the losing upload
		// must remain pending for verification.
		expect({
			...result,
			deadlines: await graceDeadlineRows(defaultCache())
		}).toStrictEqual({
			outcome: {
				kind: 'deferred',
				storePathHash: metadata.storePathHash,
				narHash: metadata.narHash,
				grace: { graceSeconds: 3600 }
			},
			hasMoved: true,
			deadlines: []
		});
	});

	// Bound re-resolution so sustained recommits cannot keep one request alive
	// indefinitely. After the limit, retain the pending row for verification.
	it('defers after bounded attempts when the winner keeps moving', async () => {
		await useTestServer('concede-churn');
		const { token } = await bootstrap();

		const nar = await verifiableNar('concede-churn');
		const metadata = uploadMetadata({
			storePathHash: repeated('8'),
			name: 'churned',
			references: [],
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});

		await pushPath(token, metadata, { cache: defaultCache(), nar });

		const hash = storePathHashSchema.parse(metadata.storePathHash);
		const result = await runInDurableObject(
			currentServer(),
			async (instance, state) => {
				const cache = resolvedCache(instance.context);

				// Pre-seed reference edges and advance the generation on every probe so
				// each retry finds another committed winner.
				const database = drizzleD1(instance.context.env.CUPBOARD_DB, {
					schema: { blobReference: d1Schema.blobReference }
				});
				const live = instance.context.db
					.select({
						generation: schema.narInfos.generation,
						narHash: schema.narInfos.narHash
					})
					.from(schema.narInfos)
					.where(
						and(
							eq(schema.narInfos.cacheId, cache.id),
							eq(schema.narInfos.storePathHash, hash)
						)
					)
					.get();

				if (live === undefined) {
					throw new Error('the churned path must be committed');
				}

				await database.insert(d1Schema.blobReference).values(
					Array.from({ length: 8 }, (_, index) => ({
						tenant: instance.context.requireTenant(),
						...cacheIdentityColumns(cache.scope),
						storePathHash: hash,
						generation: narInfoGenerationSchema.parse(
							live.generation + index + 1
						),
						narHash: live.narHash,
						cacheGeneration: firstCacheGeneration
					}))
				);

				let bumpCount = 0;
				const churn = (): void => {
					bumpCount += 1;
					instance.context.db
						.update(schema.narInfos)
						.set({ generation: sql`${schema.narInfos.generation} + 1` })
						.where(
							and(
								eq(schema.narInfos.cacheId, cache.id),
								eq(schema.narInfos.storePathHash, hash)
							)
						)
						.run();
				};
				const context = new ServerContext(state, {
					...instance.context.env,
					BLOBS: headTappingBucket(instance.context.env.BLOBS, churn)
				});
				const outcome = await pipelineFor(context).concedeToWinner(
					rootLogger(),
					cache,
					uploadIdSchema.parse('loser-upload'),
					uploadPathNegotiation(metadata),
					narObjectKey(metadata.narHash),
					{ reportsGrace: true, graceSeconds: graceSecondsSchema.parse(3600) }
				);

				return { outcome, bumpCount };
			}
		);

		expect({
			outcome: result.outcome,
			boundedBumps: result.bumpCount <= 6,
			deadlines: await graceDeadlineRows(defaultCache())
		}).toStrictEqual({
			outcome: {
				kind: 'deferred',
				storePathHash: metadata.storePathHash,
				narHash: metadata.narHash,
				grace: { graceSeconds: 3600 }
			},
			boundedBumps: true,
			deadlines: []
		});
	});

	// The local row can change while the recovery path checks its D1 reference
	// edge. Recheck the row before treating that edge as proof of the current
	// generation.
	it('declines the recovery short-circuit when the row moves during the edge check', async () => {
		await useTestServer('recovery-moved-row');
		await clearBlobStorage();
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const nar = await verifiableNar('recovery-moved-row');
		const metadata = uploadMetadata({
			storePathHash: repeated('6'),
			references: [],
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});
		const upload = expectSingleUploadDecision(
			await negotiateUploads(token, [metadata]),
			metadata
		);

		await putNarBytes(upload.r2Key, nar);
		await markUploadPendingVerification(upload.uploadId);

		const row = await pendingRowSnapshot(upload.uploadId);
		await verifyCurrentTenant();

		// Restore the pending row so the next pass takes the recovery path.
		const hash = storePathHashSchema.parse(metadata.storePathHash);
		await runInDurableObject(currentServer(), (instance) => {
			const cache = resolvedCache(instance.context);

			instance.context.db
				.delete(schema.retentionGrace)
				.where(eq(schema.retentionGrace.cacheId, cache.id))
				.run();
			instance.context.db
				.insert(schema.pendingUploads)
				.values({ ...row, verdict: 'pending', claimedAt: undefined })
				.run();
		});

		// Change the row while the pass awaits the committed-edge query.
		const hasMoved = await runInDurableObject(
			currentServer(),
			async (instance, state) => {
				const cache = resolvedCache(instance.context);

				let hasMoved = false;
				const context = new ServerContext(state, {
					...instance.context.env,
					CUPBOARD_DB: prepareTappingD1(
						instance.context.env.CUPBOARD_DB,
						(query) => query.includes('blob_ref_storage'),
						() => {
							if (hasMoved) {
								return;
							}

							hasMoved = true;
							instance.context.db
								.update(schema.narInfos)
								.set({ generation: sql`${schema.narInfos.generation} + 1` })
								.where(
									and(
										eq(schema.narInfos.cacheId, cache.id),
										eq(schema.narInfos.storePathHash, hash)
									)
								)
								.run();
						}
					)
				});

				await asOneInvocation(() =>
					verificationFor(context).processPendingWithoutDecode(rootLogger(), 10)
				);

				return hasMoved;
			}
		);
		await verifyCurrentTenant();

		// The superseded upload must fail without granting grace to the replacement
		// generation.
		expect({
			hasMoved,
			verdict: await pendingUploadVerdict(upload.uploadId),
			deadlines: await graceDeadlineRows(defaultCache())
		}).toStrictEqual({
			hasMoved: true,
			verdict: 'mismatch',
			deadlines: []
		});
	});

	it('verifies its own bytes when demotion removes the present path during the probe', async () => {
		await useTestServer('commit-demoted-present');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(3600);

		const nar = await verifiableNar('commit-demoted-present');
		const metadata = uploadMetadata({
			storePathHash: repeated('5'),
			name: 'demoted',
			references: [],
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});
		const winner = plannedUploadDecision(
			await negotiateUploads(token, [metadata], defaultCache(), true)
		);
		const loser = plannedUploadDecision(
			await negotiateUploads(token, [metadata], defaultCache(), true)
		);
		await putNarBytes(winner.r2Key, nar);
		await commitUpload(token, uploadIdSchema.parse(winner.uploadId));
		await putNarBytes(loser.r2Key, nar);

		const outcome = await runInDurableObject(
			currentServer(),
			async (instance) => {
				const cache = resolvedCache(instance.context);

				return drivenDirectly(
					pipelineFor(
						instance.context,
						demotedAfterProbe(instance.context, metadata)
					)
				).commit(
					rootLogger(),
					cache,
					uploadIdSchema.parse(loser.uploadId),
					new ReuseAuthority({
						destination: cache.scope,
						grants: adminGrants(),
						views: []
					})
				);
			}
		);

		const deferred = {
			verdict: await pendingUploadVerdict(loser.uploadId),
			isNarInfoObjectPresent: await isNarInfoObjectPresent(
				metadata.storePathHash
			)
		};
		await verifyCurrentTenant();

		expect({
			outcome,
			deferred,
			verified: {
				verdict: await pendingUploadVerdict(loser.uploadId),
				isNarInfoObjectPresent: await isNarInfoObjectPresent(
					metadata.storePathHash
				)
			}
		}).toStrictEqual({
			outcome: {
				kind: 'deferred',
				storePathHash: metadata.storePathHash,
				narHash: metadata.narHash,
				grace: { graceSeconds: 3600 }
			},
			deferred: { verdict: 'committing', isNarInfoObjectPresent: false },
			verified: { verdict: undefined, isNarInfoObjectPresent: true }
		});
	});

	it('defers a concession to a winner that demotion removes during the probe', async () => {
		await useTestServer('concede-demoted-winner');
		const { token } = await bootstrap();

		const nar = await verifiableNar('concede-demoted-winner');
		const metadata = uploadMetadata({
			storePathHash: repeated('7'),
			name: 'demoted',
			references: [],
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});
		await pushPath(token, metadata, { cache: defaultCache(), nar });
		const stagingKey = await currentNarObjectKey(metadata.narHash);

		const outcome = await runInDurableObject(currentServer(), (instance) =>
			pipelineFor(
				instance.context,
				demotedAfterProbe(instance.context, metadata)
			).concedeToWinner(
				rootLogger(),
				resolvedCache(instance.context),
				uploadIdSchema.parse('loser-upload'),
				uploadPathNegotiation(metadata),
				stagingKey,
				{ reportsGrace: true, graceSeconds: graceSecondsSchema.parse(3600) }
			)
		);

		expect({
			outcome,
			graceManaged: await hasGraceManagedMarker(defaultCache()),
			deadlines: await graceDeadlineRows(defaultCache())
		}).toStrictEqual({
			outcome: {
				kind: 'deferred',
				storePathHash: metadata.storePathHash,
				narHash: metadata.narHash,
				grace: { graceSeconds: 3600 }
			},
			graceManaged: false,
			deadlines: []
		});
	});

	// The losing reuse commit fails materialisation because its stale facts say
	// that the tenant does not own the NAR, and the winning commit charges the
	// shared generation before the loser reads its reservation. Demotion then
	// removes the path before that read, or between the read and the gate that
	// decides the loser's outcome, or not at all.
	it.each([
		{ moment: 'none', isServed: true },
		{ moment: 'before', isServed: false },
		{ moment: 'after', isServed: false }
	] as const)(
		'concedes a failed reuse commit only to a served charge, with demotion $moment its reservation read',
		async ({ moment, isServed }) => {
			await useTestServer(`failed-reuse-demoted-${moment}`);
			const { token } = await bootstrap();
			await setDefaultCacheGrace(3600);

			const nar = await verifiableNar(`failed-reuse-demoted-${moment}`);
			const narFields = {
				narHash: nar.narHash,
				narSize: nar.narSize,
				fileHash: nar.fileHash,
				fileSize: nar.narBytes.byteLength
			};
			await pushPath(
				token,
				uploadMetadata({ ...narFields, storePathHash: repeated('3') }),
				{ cache: defaultCache(), nar }
			);
			const metadata = uploadMetadata({
				...narFields,
				storePathHash: repeated('8'),
				name: 'demoted'
			});
			const loser = expectSingleCommitDecision(
				await negotiateUploads(token, [metadata]),
				metadata
			);
			const winner = expectSingleCommitDecision(
				await negotiateUploads(token, [metadata]),
				metadata
			);
			await setRoot(token, { name: 'run', targets: [] });

			const outcomes = await runInDurableObject(
				currentServer(),
				async (instance) => {
					const { context } = instance;
					const cache = resolvedCache(context);
					context.db
						.update(schema.pendingUploads)
						.set({ attachRootName: rootNameSchema.parse('run') })
						.where(eq(schema.pendingUploads.id, loser.uploadId))
						.run();
					const narInfoObjects = new NarInfoObjectsService(context);
					const pipeline = pipelineFor(context, narInfoObjects);
					const driven = drivenDirectly(pipeline);
					const authority = new ReuseAuthority({
						destination: cache.scope,
						grants: adminGrants(),
						views: []
					});
					const account = await driven.readTenantAccount();
					const { blob } = await driven.probeMaterialisation(
						uploadPathNegotiation(metadata)
					);
					const gate = demotionAtNextGate(context, narInfoObjects, metadata);
					let winning: Promise<unknown> = Promise.resolve();
					const isCharged = vi
						.spyOn(pipeline, 'isGenerationCharged')
						.mockImplementationOnce(async (...parameters) => {
							await winning;
							// The winner applied its own grace decision. Remove the deadline
							// so that the test can see whether the loser applies its own.
							context.db.delete(schema.retentionGrace).run();
							if (moment === 'before') {
								await demote(context, narInfoObjects, metadata);
							}
							// Vitest removes a once implementation before calling it, so this
							// call runs the real read.
							const wasCharged = await pipeline.isGenerationCharged(
								...parameters
							);
							if (moment === 'after') {
								gate.arm();
							}
							return wasCharged;
						});

					try {
						// Both commits read the path's row before either reserves it.
						// The loser's stale facts say the tenant does not own the NAR.
						const losing = driven.commit(
							rootLogger(),
							cache,
							uploadIdSchema.parse(loser.uploadId),
							authority,
							{ account, prefetched: { blob, isOwned: false } }
						);
						winning = driven.commit(
							rootLogger(),
							cache,
							uploadIdSchema.parse(winner.uploadId),
							authority,
							{ account }
						);
						const [lost, won] = await Promise.allSettled([losing, winning]);

						return {
							lost:
								lost.status === 'rejected' &&
								lost.reason instanceof UploadedObjectNotFoundError
									? 'UploadedObjectNotFoundError'
									: lost,
							won
						};
					} finally {
						isCharged.mockRestore();
						gate.restore();
					}
				}
			);

			expect({
				outcomes,
				loser: await pendingUploadVerdict(loser.uploadId),
				isNarInfoObjectPresent: await isNarInfoObjectPresent(
					metadata.storePathHash
				),
				retention: await retainedPaths()
			}).toStrictEqual({
				outcomes: {
					lost: isServed
						? {
								status: 'fulfilled',
								value: {
									kind: 'settled',
									response: {
										storePathHash: metadata.storePathHash,
										narHash: metadata.narHash,
										status: 'already-present'
									}
								}
							}
						: 'UploadedObjectNotFoundError',
					won: {
						status: 'fulfilled',
						value: {
							kind: 'settled',
							response: {
								storePathHash: metadata.storePathHash,
								narHash: metadata.narHash,
								status: 'committed'
							}
						}
					}
				},
				loser: undefined,
				isNarInfoObjectPresent: isServed,
				retention: {
					deadlines: isServed ? [metadata.storePathHash] : [],
					rootTargets: isServed ? [metadata.storePathHash] : []
				}
			});
		}
	);
});

// The paths that a grace deadline or a root target of the default cache keeps.
async function retainedPaths(): Promise<{
	readonly deadlines: readonly string[];
	readonly rootTargets: readonly string[];
}> {
	const deadlines = await graceDeadlineRows(defaultCache());
	const rootTargets = await runInDurableObject(currentServer(), (instance) =>
		Promise.resolve(
			instance.context.db
				.select({ storePathHash: schema.retentionRootTargets.storePathHash })
				.from(schema.retentionRootTargets)
				.all()
				.map((row) => row.storePathHash)
		)
	);
	return {
		deadlines: deadlines.map((row) => row.storePathHash),
		rootTargets
	};
}

// An upload that a verification pass charged, either through the legacy
// negotiation or as a publication operation.
interface ChargedUpload {
	readonly uploadId: UploadId;
	readonly r2Key: string;
	readonly metadata: UploadPathMetadata;
	readonly nar: Awaited<ReturnType<typeof verifiableNar>>;
	readonly pending: typeof schema.pendingUploads.$inferSelect;
}

type UploadKind = 'legacy' | 'publication';

const publicationSession = `${publicationCapability},${publicationRefusalReasonsCapability}`;

/**
Stages a fresh upload of a new path, verifies it so that its own commit is
charged and published, and returns the upload's row as it was before the
pass cleared it.
*/
async function chargedUpload(
	token: string,
	seed: string,
	kind: UploadKind
): Promise<ChargedUpload> {
	if (kind === 'legacy') {
		const upload = await deferFreshUpload(token, seed, repeated('9'));
		const pending = await pendingRowSnapshot(upload.uploadId);
		await verifyCurrentTenant();
		return { ...upload, pending };
	}

	const nar = await verifiableNar(seed);
	const metadata = uploadMetadata({
		storePathHash: repeated('9'),
		name: seed,
		narHash: nar.narHash,
		narSize: nar.narSize,
		fileHash: nar.fileHash,
		fileSize: nar.narBytes.byteLength
	});
	const path = uploadPathNegotiation(metadata);
	const planned = await authorisedFetch('/uploads/plan', token, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ pushId: testPushId, paths: [path] })
	});
	const plan = uploadPlanResponseSchema.parse(await planned.json());
	const [entry] = plan.uploads;
	if (entry === undefined) {
		throw new Error('Expected a planned entry');
	}
	const uploadId = uploadIdSchema.parse(entry.operationId);
	const r2Key = publicationStagingKey(fixtureTenant, testPushId, uploadId);
	await putNarBytes(r2Key, nar);
	const session = await openCommitSession(token, undefined, publicationSession);
	try {
		session.send({
			op: 'publish-batch',
			pushId: testPushId,
			entries: [
				{
					operationId: uploadId,
					cacheGeneration: plan.cacheGeneration,
					metadata: path,
					blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
				}
			]
		});
		await session.nextFrame();
		await session.nextFrame();
	} finally {
		await closeSessionAndWait(session.socket);
	}
	const pending = await pendingRowSnapshot(uploadId);
	await commitUpload(token, uploadId);
	return { uploadId, r2Key, metadata, nar, pending };
}

// What a verification pass left after it decided an upload's verdict.
async function verdictState(upload: ChargedUpload): Promise<unknown> {
	return {
		pending: await pendingUploadVerdict(upload.uploadId),
		publication: await runInDurableObject(currentServer(), (instance) =>
			Promise.resolve(
				new PublicationStore(instance.context).get(upload.uploadId)?.state
			)
		),
		isStagedObjectPresent: (await env.BLOBS.head(upload.r2Key)) !== null,
		isNarInfoObjectPresent: await isNarInfoObjectPresent(
			upload.metadata.storePathHash
		),
		...(await retainedPaths()),
		inheritances: await runInDurableObject(currentServer(), (instance) =>
			Promise.resolve(
				instance.context.db
					.select({
						storePathHash: schema.attestationInheritances.storePathHash
					})
					.from(schema.attestationInheritances)
					.all()
					.map((row) => row.storePathHash)
			)
		)
	};
}

// Puts back the upload's row as the pass left it, with the run root `run`,
// and reopens its publication operation. Removes the path's grace deadline and
// queued inheritance, so that the test can see whether the next pass applies
// the upload's grace decision, run root and inheritance.
function restoreUploadRow(
	context: ServerContext,
	upload: ChargedUpload,
	row: Partial<typeof schema.pendingUploads.$inferInsert> = {}
): void {
	context.db
		.insert(schema.pendingUploads)
		.values({
			...upload.pending,
			verdict: 'pending',
			attachRootName: rootNameSchema.parse('run'),
			...row
		})
		.run();
	context.db.delete(schema.attestationInheritances).run();
	context.db
		.update(schema.publicationOperations)
		.set({ state: 'accepted' })
		.where(eq(schema.publicationOperations.id, upload.uploadId))
		.run();
	context.db.delete(schema.retentionGrace).run();
}

// The outcome of every call that cleared an upload's row.
function clearedOutcomes(
	clears: MockInstance<UploadStateService['clearPendingUploadRow']>
): string[] {
	return clears.mock.calls
		.filter((_, index) => clears.mock.results[index]?.value)
		.map(([, conclusion]) => conclusion.outcome);
}

// Claims the upload and records `verdict` for it, as the verifier does.
async function claimAndRecord(
	upload: ChargedUpload,
	verdict: VerificationVerdict
): Promise<void> {
	const claim = await currentServer().claimVerificationBatch(
		10,
		Number.MAX_SAFE_INTEGER
	);
	await currentServer().recordVerifications(claim.owner, [
		{ uploadId: upload.uploadId, verdict }
	]);
}

// A verification pass charged an upload's own generation and stopped before it
// cleared the upload's row. The pass also removed the narinfo object, as when
// it stops before publishing, so the next claim cannot finish the upload from
// its committed state. A later pass decides the upload's verdict from the D1
// edge. Demotion removes the path before that pass reads the reservation, or
// between the read and the gate that decides the verdict, or not at all.
describe('the verdict for a charged upload whose path demotion removes', () => {
	beforeEach(resetTestServer);

	interface VerdictPath {
		readonly name: string;
		readonly row: Partial<typeof schema.pendingUploads.$inferInsert>;
		readonly isTenantInactive: boolean;
		readonly isStagedObjectKept: boolean;
		readonly decide: (upload: ChargedUpload) => Promise<void>;
	}

	const paths: readonly VerdictPath[] = [
		{
			name: 'exhausted upload cleanup',
			row: { settleFailures: 12, settleExhaustion: 'attempt-limit' },
			isTenantInactive: false,
			isStagedObjectKept: false,
			decide: async () => {
				await runInDurableObject(currentServer(), (instance) =>
					asOneInvocation(() =>
						verificationOf(instance).processExhaustedUploads(rootLogger())
					)
				);
			}
		},
		{
			name: 'missing object verdict',
			row: {},
			isTenantInactive: false,
			isStagedObjectKept: true,
			decide: (upload) => claimAndRecord(upload, { kind: 'missing' })
		},
		{
			name: 'tenant-inactive materialisation',
			row: {},
			isTenantInactive: true,
			isStagedObjectKept: true,
			decide: (upload) =>
				claimAndRecord(upload, {
					kind: 'verified',
					verification: {
						ok: true,
						fileHash: upload.nar.fileHash,
						fileSize: upload.nar.narBytes.byteLength
					}
				})
		}
	];

	it.each(
		paths.flatMap((path) =>
			(['legacy', 'publication'] as const).flatMap((kind) =>
				(['none', 'before', 'after'] as const).map((moment) => ({
					path,
					kind,
					moment
				}))
			)
		)
	)(
		'answers a $kind upload from $path.name with demotion $moment its reservation read',
		async ({ path, kind, moment }) => {
			const seed = `charged-${String(paths.indexOf(path))}-${kind}-${moment}`;
			// D1 compares a publication's recovery deadline with its own clock.
			if (kind === 'publication') {
				vi.setSystemTime(vi.getRealSystemTime());
			}
			await useTestServer(seed);
			const { token } = await bootstrap();
			await setDefaultCacheGrace(3600);
			const upload = await chargedUpload(token, seed, kind);
			// The pass queues inheritance only for a path that may have attestations.
			await markPathsAttested(currentServer());
			await setRoot(token, { name: 'run', targets: [] });
			await runInDurableObject(currentServer(), (instance) =>
				env.BLOBS.delete(
					new NarInfoObjectsService(instance.context).objectKey(
						resolvedCache(instance.context),
						storePathHashSchema.parse(upload.metadata.storePathHash)
					)
				)
			);
			await putNarBytes(upload.r2Key, upload.nar);

			const verdicts: string[] = [];
			await withoutAlarmArming(async () => {
				const restore = await runInDurableObject(
					currentServer(),
					async (instance, state) => {
						await state.storage.deleteAlarm();
						const { context } = instance;
						restoreUploadRow(context, upload, path.row);
						const narInfoObjects = new NarInfoObjectsService(context);
						const gate = demotionAtNextGate(
							context,
							narInfoObjects,
							upload.metadata
						);
						const reservation = vi
							.spyOn(CommitPipelineService.prototype, 'readReservation')
							.mockImplementationOnce(async function (
								this: CommitPipelineService,
								...parameters
							) {
								if (moment === 'before') {
									await demote(context, narInfoObjects, upload.metadata);
								}
								// Vitest removes a once implementation before calling it, so
								// this call runs the real read.
								const result = await this.readReservation(...parameters);
								if (moment === 'after') {
									gate.arm();
								}
								return result;
							});
						const clears = vi.spyOn(
							UploadStateService.prototype,
							'clearPendingUploadRow'
						);
						const materialise = path.isTenantInactive
							? vi
									.spyOn(CommitPipelineService.prototype, 'materialiseBatched')
									.mockResolvedValueOnce({
										kind: 'tenant-inactive',
										tenantStatus: 'suspended'
									})
							: undefined;
						return () => {
							verdicts.push(...clearedOutcomes(clears));
							materialise?.mockRestore();
							clears.mockRestore();
							reservation.mockRestore();
							gate.restore();
						};
					}
				);
				try {
					await path.decide(upload);
				} finally {
					await runInDurableObject(currentServer(), () => {
						restore();
						return Promise.resolve();
					});
				}
			});

			const isServed = moment === 'none';
			expect({ verdicts, state: await verdictState(upload) }).toStrictEqual({
				verdicts: [isServed ? 'servable' : 'absent'],
				state: {
					pending: undefined,
					publication:
						kind === 'legacy' ? undefined : isServed ? 'servable' : 'accepted',
					isStagedObjectPresent: path.isStagedObjectKept,
					isNarInfoObjectPresent: isServed,
					deadlines: isServed ? [upload.metadata.storePathHash] : [],
					rootTargets: isServed ? [upload.metadata.storePathHash] : [],
					inheritances: isServed ? [upload.metadata.storePathHash] : []
				}
			});
		}
	);
});

// A verification pass charged an upload's own generation and published its
// narinfo object, then stopped before it cleared the upload's row. The next
// claim finds the generation committed with its NAR present and finishes the
// upload without decoding it. Demotion removes the path before that check, or
// between the check and the gate that clears the row, or not at all.
describe('finishing a committed upload whose path demotion removes', () => {
	beforeEach(resetTestServer);

	it.each(
		(['legacy', 'publication'] as const).flatMap((kind) =>
			(['none', 'before', 'after'] as const).map((moment) => ({
				kind,
				moment
			}))
		)
	)(
		'finishes a $kind upload only while its path is served, with demotion $moment the committed check',
		async ({ kind, moment }) => {
			const seed = `finalise-${kind}-${moment}`;
			// D1 compares a publication's recovery deadline with its own clock.
			if (kind === 'publication') {
				vi.setSystemTime(vi.getRealSystemTime());
			}
			await useTestServer(seed);
			const { token } = await bootstrap();
			await setDefaultCacheGrace(3600);
			const upload = await chargedUpload(token, seed, kind);
			// The pass queues inheritance only for a path that may have attestations.
			await markPathsAttested(currentServer());
			await setRoot(token, { name: 'run', targets: [] });
			await putNarBytes(upload.r2Key, upload.nar);

			const verdicts: string[] = [];
			const claimed = await withoutAlarmArming(async () => {
				const restore = await runInDurableObject(
					currentServer(),
					async (instance, state) => {
						await state.storage.deleteAlarm();
						const { context } = instance;
						restoreUploadRow(context, upload);
						const narInfoObjects = new NarInfoObjectsService(context);
						const gate = demotionAtNextGate(
							context,
							narInfoObjects,
							upload.metadata
						);
						// The reservation is the last step before the committed check.
						const reservation = vi
							.spyOn(CommitPipelineService.prototype, 'reserveNarInfoRow')
							.mockImplementationOnce(async function (
								this: CommitPipelineService,
								...parameters
							) {
								// Vitest removes a once implementation before calling it, so
								// this call runs the real reservation.
								const reserved = await this.reserveNarInfoRow(...parameters);
								if (moment === 'before') {
									await demote(context, narInfoObjects, upload.metadata);
								}
								return reserved;
							});
						// The publication status is the last read before the gate.
						const status = vi
							.spyOn(CommitPipelineService.prototype, 'publicationStatus')
							.mockImplementationOnce(async function (
								this: CommitPipelineService,
								...parameters
							) {
								const published = await this.publicationStatus(...parameters);
								if (moment === 'after') {
									gate.arm();
								}
								return published;
							});
						const clears = vi.spyOn(
							UploadStateService.prototype,
							'clearPendingUploadRow'
						);
						return () => {
							verdicts.push(...clearedOutcomes(clears));
							clears.mockRestore();
							status.mockRestore();
							reservation.mockRestore();
							gate.restore();
						};
					}
				);
				try {
					const claim = await currentServer().claimVerificationBatch(
						10,
						Number.MAX_SAFE_INTEGER
					);
					return claim.claims.map((entry) => entry.uploadId);
				} finally {
					await runInDurableObject(currentServer(), () => {
						restore();
						return Promise.resolve();
					});
				}
			});

			const isServed = moment === 'none';
			expect({
				claimed,
				verdicts,
				state: await verdictState(upload)
			}).toStrictEqual({
				claimed: isServed ? [] : [upload.uploadId],
				verdicts: isServed ? ['servable'] : [],
				state: {
					pending: isServed ? undefined : 'pending',
					publication:
						kind === 'legacy' ? undefined : isServed ? 'servable' : 'accepted',
					isStagedObjectPresent: !isServed,
					isNarInfoObjectPresent: isServed,
					deadlines: isServed ? [upload.metadata.storePathHash] : [],
					rootTargets: isServed ? [upload.metadata.storePathHash] : [],
					inheritances: isServed ? [upload.metadata.storePathHash] : []
				}
			});
		}
	);
});

// Delete the path's NAR and demote its narinfo object after the first
// servability probe returns, as the `blob-demote` scan does when it finds the
// NAR missing. Demotion leaves the path's row unchanged.
async function demote(
	context: ServerContext,
	narInfoObjects: NarInfoObjectsService,
	path: UploadPathMetadata
): Promise<void> {
	await env.BLOBS.delete(await currentNarObjectKey(path.narHash));
	await narInfoObjects.demoteUnbacked(
		resolvedCache(context),
		storePathHashSchema.parse(path.storePathHash),
		path.narHash
	);
}

/**
Demotes the path when the code under test next enters a critical section after
`arm` is called. Critical sections entered during a servability probe do not
count, so the demotion comes after every check that precedes the gate.
*/
function demotionAtNextGate(
	context: ServerContext,
	narInfoObjects: NarInfoObjectsService,
	path: UploadPathMetadata
): { readonly arm: () => void; readonly restore: () => void } {
	const enter = context.criticalSection.bind(context);
	let isArmed = false;
	// A probe's settled result stays `incomplete` until its promise settles.
	const probes = vi.spyOn(
		NarInfoObjectsService.prototype,
		'servableNarInfoVersions'
	);
	const isProbing = (): boolean =>
		probes.mock.settledResults.some((result) => result.type === 'incomplete');
	const sections = vi
		.spyOn(context, 'criticalSection')
		.mockImplementation(async (run) => {
			if (isArmed && !isProbing()) {
				isArmed = false;
				await demote(context, narInfoObjects, path);
			}
			return enter(run);
		});

	return {
		arm: () => {
			isArmed = true;
		},
		restore: () => {
			sections.mockRestore();
			probes.mockRestore();
		}
	};
}

function demotedAfterProbe(
	context: ServerContext,
	path: UploadPathMetadata
): NarInfoObjectsService {
	const narInfoObjects = new NarInfoObjectsService(context);
	const probe = narInfoObjects.servableNarInfoVersions.bind(narInfoObjects);
	vi.spyOn(narInfoObjects, 'servableNarInfoVersions').mockImplementationOnce(
		async (cache, hashes, options) => {
			const versions = await probe(cache, hashes, options);
			await demote(context, narInfoObjects, path);
			return versions;
		}
	);

	return narInfoObjects;
}

function demotedAfterPrefixProbe(
	context: ServerContext,
	path: UploadPathMetadata
): NarInfoObjectsService {
	const narInfoObjects = new NarInfoObjectsService(context);
	const probe = narInfoObjects.servableNarInfoPrefix.bind(narInfoObjects);
	vi.spyOn(narInfoObjects, 'servableNarInfoPrefix').mockImplementationOnce(
		async (cache, hashes) => {
			const versions = await probe(cache, hashes);
			await demote(context, narInfoObjects, path);
			return versions;
		}
	);

	return narInfoObjects;
}

async function isNarInfoObjectPresent(storePathHash: string): Promise<boolean> {
	return runInDurableObject(currentServer(), async (instance) => {
		const key = new NarInfoObjectsService(instance.context).objectKey(
			resolvedCache(instance.context),
			storePathHashSchema.parse(storePathHash)
		);

		return (await env.BLOBS.head(key)) !== null;
	});
}

// Run the tap before each R2 head so tests can place a mutation inside an await.
function headTappingBucket(inner: R2Bucket, onHead: () => void): R2Bucket {
	return {
		head(key) {
			onHead();

			return inner.head(key);
		},
		get: inner.get.bind(inner),
		put: inner.put.bind(inner),
		delete: inner.delete.bind(inner),
		list: inner.list.bind(inner),
		createMultipartUpload: inner.createMultipartUpload.bind(inner),
		resumeMultipartUpload: inner.resumeMultipartUpload.bind(inner)
	};
}

// Run the tap before matching D1 queries so tests can place a mutation inside
// an await.
function prepareTappingD1(
	inner: D1Database,
	isMatch: (query: string) => boolean,
	onMatch: () => void
): D1Database {
	return fakeD1Database({
		prepare(query) {
			if (isMatch(query)) {
				onMatch();
			}

			return inner.prepare(query);
		},
		batch: inner.batch.bind(inner),
		exec: inner.exec.bind(inner),
		withSession: inner.withSession.bind(inner),
		dump: () => Promise.reject(new Error('dump is not supported here'))
	});
}

function verificationFor(context: ServerContext): VerificationService {
	const narInfoObjects = new NarInfoObjectsService(context);
	const attestationCas = new AttestationCasService(context);
	const attestations = new AttestationsService(
		context,
		new CacheRegistrationService(context),
		attestationCas,
		narInfoObjects
	);
	const deletionQueue = new DeletionQueueService(
		context,
		attestationCas,
		attestations,
		narInfoObjects
	);
	const uploadState = new UploadStateService(context);
	const retention = new RetentionService(context);

	return new VerificationService(
		context,
		new CommitPipelineService(
			context,
			new SigningKeysService(context, narInfoObjects),
			uploadState,
			narInfoObjects,
			retention,
			attestations
		),
		deletionQueue,
		narInfoObjects,
		uploadState,
		retention,
		attestations
	);
}

function failingDeleteBucket(inner: R2Bucket): R2Bucket {
	return {
		head: inner.head.bind(inner),
		get: inner.get.bind(inner),
		put: inner.put.bind(inner),
		delete: () => Promise.reject(new Error('staging delete fault')),
		list: inner.list.bind(inner),
		createMultipartUpload: inner.createMultipartUpload.bind(inner),
		resumeMultipartUpload: inner.resumeMultipartUpload.bind(inner)
	};
}

async function pendingRowSnapshot(
	uploadId: UploadId
): Promise<typeof schema.pendingUploads.$inferSelect> {
	const row = await runInDurableObject(currentServer(), (instance) =>
		instance.context.db
			.select()
			.from(schema.pendingUploads)
			.where(eq(schema.pendingUploads.id, uploadId))
			.get()
	);

	if (row === undefined) {
		throw new Error(`no pending row for ${uploadId}`);
	}

	return row;
}

function plannedUploadDecision(
	response: Awaited<ReturnType<typeof negotiateUploads>>
): Extract<ReturnType<typeof singleDecision>, { action: 'upload' }> {
	const decision = singleDecision(response);

	if (decision.action !== 'upload') {
		throw new Error('expected a single upload decision');
	}

	return decision;
}

describe('retention grace facts reported to clients', () => {
	beforeEach(async () => {
		await resetTestServer();
	});

	const dayGraceSeconds = graceSecondsSchema.parse(86_400);
	const dayAfterStart = '2026-01-02T00:00:00.000Z';
	const shouldReportGrace = true;

	it.each([
		{ reportsGrace: false, capabilities: undefined },
		{ reportsGrace: true, capabilities: uploadCapabilitiesValue }
	])(
		'acknowledges grace facts only when requested ($reportsGrace)',
		async ({ reportsGrace: shouldAcceptGraceFacts, capabilities }) => {
			const { token } = await bootstrap();
			const response = await authorisedFetch('/uploads', token, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					...(shouldAcceptGraceFacts && {
						[acceptCapabilitiesHeader]: uploadGraceFactsCapability
					})
				},
				body: JSON.stringify({ pushId: testPushId, paths: [] })
			});

			expect({
				status: response.status,
				capabilities:
					response.headers.get(uploadCapabilitiesHeader) ?? undefined,
				body: uploadNegotiateResponseSchema.parse(await response.json())
			}).toStrictEqual({
				status: StatusCodes.OK,
				capabilities,
				body: { uploads: [] }
			});
		}
	);

	it('keeps legacy decision shapes without the capability, attaching facts with it', async () => {
		await useTestServer('reported-decisions');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const committed = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('a'),
			name: 'committed'
		});
		const fresh = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('b'),
			name: 'fresh'
		});

		await pushPath(token, committed);

		const legacy = await negotiateUploads(token, [committed, fresh]);
		// The legacy already-present decision still extended the deadline; only
		// the reported fact is capability-gated.
		const afterLegacy = await graceDeadlineRows(defaultCache());
		const capable = await negotiateUploads(
			token,
			[committed, fresh],
			defaultCache(),
			shouldReportGrace
		);

		expect({
			legacyFacts: legacy.uploads.map((decision) => 'grace' in decision),
			afterLegacy,
			capableFacts: capable.uploads.map((decision) => decision.grace)
		}).toStrictEqual({
			legacyFacts: [false, false],
			afterLegacy: [
				{ storePathHash: committed.storePathHash, retainUntil: dayAfterStart }
			],
			capableFacts: [
				{ retainUntil: dayAfterStart },
				{ graceSeconds: dayGraceSeconds }
			]
		});
	});

	it('includes the deadline on a settled frame only for a capable upload', async () => {
		await useTestServer('reported-settled');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const nar = await verifiableNar('reported-settled');
		const seed = uploadMetadata({
			storePathHash: repeated('a'),
			name: 'seed',
			references: [],
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});

		await pushPath(token, seed, { cache: defaultCache(), nar });

		const settledFrameFor = async (
			storePathHash: string,
			shouldAcceptGraceFacts = false
		): Promise<Record<string, unknown>> => {
			const metadata = uploadMetadata({
				storePathHash,
				name: `reuse-${storePathHash.slice(0, 4)}`,
				references: [],
				narHash: nar.narHash,
				narSize: nar.narSize,
				fileHash: nar.fileHash,
				fileSize: nar.narBytes.byteLength
			});
			const response = await negotiateUploads(
				token,
				[metadata],
				defaultCache(),
				shouldAcceptGraceFacts
			);
			const decision = response.uploads[0];

			if (decision?.action !== 'commit') {
				throw new Error('the reuse path must plan a commit');
			}

			const conversation = await openCommitSession(token);

			conversation.send({ op: 'commit', uploadId: decision.uploadId });
			const frame = await conversation.nextFrame();
			conversation.socket.close();

			return frame;
		};

		const capable = await settledFrameFor(repeated('b'), shouldReportGrace);
		const legacy = await settledFrameFor(repeated('c'));

		expect({
			capableEv: capable.ev,
			capableGrace: capable.grace,
			legacyEv: legacy.ev,
			legacyHasGrace: 'grace' in legacy
		}).toStrictEqual({
			capableEv: 'settled',
			capableGrace: { retainUntil: dayAfterStart },
			legacyEv: 'settled',
			legacyHasGrace: false
		});
	});

	it('reports the captured grace when deferred and the deadline on the verdict', async () => {
		await useTestServer('reported-deferred');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const nar = await verifiableNar('reported-deferred');
		const metadata = uploadMetadata({
			storePathHash: repeated('d'),
			name: 'deferred',
			references: [],
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});
		const decision = await negotiateUploads(
			token,
			[metadata],
			defaultCache(),
			shouldReportGrace
		);
		const upload = decision.uploads[0];

		if (upload?.action !== 'upload') {
			throw new Error('the fresh path must plan an upload');
		}

		await putNarBytes(upload.r2Key, nar);

		const conversation = await openCommitSession(token);

		conversation.send({ op: 'commit', uploadId: upload.uploadId });
		const deferred = await conversation.nextFrame();
		await verifyCurrentTenant();
		const verdict = await conversation.nextFrame();
		conversation.socket.close();

		if (deferred.ev !== 'deferred' || verdict.ev !== 'verdict') {
			throw new Error('unexpected frame order');
		}

		expect({
			deferredGrace: deferred.grace,
			verdictStatus: verdict.status,
			verdictGrace: verdict.grace
		}).toStrictEqual({
			deferredGrace: { graceSeconds: dayGraceSeconds },
			verdictStatus: 'servable',
			verdictGrace: { retainUntil: dayAfterStart }
		});
	});

	it('cannot shorten an already-present deadline on a retried negotiation', async () => {
		await useTestServer('reported-retry');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('f'),
			name: 'retried'
		});

		await pushPath(token, path);

		const factOf = async (): Promise<unknown> => {
			const response = await negotiateUploads(
				await issueServerSignedToken(adminGrants()),
				[path],
				defaultCache(),
				shouldReportGrace
			);

			return response.uploads[0]?.grace;
		};

		const first = await factOf();

		vi.setSystemTime(new Date('2026-01-01T01:30:00.000Z'));
		const later = await factOf();

		vi.setSystemTime(new Date('2026-01-01T00:30:00.000Z'));
		const retried = await factOf();

		expect({ first, later, retried }).toStrictEqual({
			first: { retainUntil: dayAfterStart },
			later: { retainUntil: '2026-01-02T02:00:00.000Z' },
			retried: { retainUntil: '2026-01-02T02:00:00.000Z' }
		});
	});

	// Apply grace for all already-present paths in one transaction so the
	// negotiation does not open one transaction per path.
	it('applies grace to several already-present paths in one transaction', async () => {
		await useTestServer('reported-skip-batch');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const paths = [repeated('y'), repeated('z'), repeated('v')].map(
			(storePathHash, index) =>
				uploadMetadata({
					fileSize: narBytes.byteLength,
					storePathHash,
					name: `present-${String(index)}`
				})
		);

		for (const path of paths) {
			await pushPath(token, path);
		}

		await runInDurableObject(currentServer(), (instance) => {
			vi.spyOn(instance.context.db, 'transaction');
		});

		const response = await negotiateUploads(
			token,
			paths,
			defaultCache(),
			shouldReportGrace
		);

		const transactionCount = await runInDurableObject(
			currentServer(),
			(instance) => {
				const transactions = vi.spyOn(instance.context.db, 'transaction');
				const calls = transactions.mock.calls.length;

				transactions.mockRestore();

				return calls;
			}
		);

		expect({ transactionCount, decisions: response.uploads }).toStrictEqual({
			transactionCount: 1,
			decisions: paths.map((path) => ({
				action: 'skip',
				storePathHash: path.storePathHash,
				narHash: path.narHash,
				grace: { retainUntil: dayAfterStart }
			}))
		});
	});

	// Shared-object checks run after the skippable-row snapshot. Recheck the row
	// before returning skip, or a legacy client could omit bytes for a generation
	// that is no longer committed.
	it('plans a path whose row moves during negotiation instead of skipping it', async () => {
		await useTestServer('reported-skip-moved');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('3'),
			name: 'moved'
		});

		await pushPath(token, path);

		// Mutate when the first shared-object query starts, after the row snapshot
		// and before the batched grace application.
		const hash = storePathHashSchema.parse(path.storePathHash);
		const response = await runInDurableObject(
			currentServer(),
			(instance, state) => {
				const cache = resolvedCache(instance.context);
				let hasMoved = false;
				const context = new ServerContext(state, {
					...instance.context.env,
					CUPBOARD_DB: prepareTappingD1(
						instance.context.env.CUPBOARD_DB,
						(query) =>
							query.includes('blob_ref_storage') ||
							query.includes('blob_state'),
						() => {
							if (hasMoved) {
								return;
							}

							hasMoved = true;
							instance.context.db
								.update(schema.narInfos)
								.set({ generation: sql`${schema.narInfos.generation} + 1` })
								.where(
									and(
										eq(schema.narInfos.cacheId, cache.id),
										eq(schema.narInfos.storePathHash, hash)
									)
								)
								.run();
						}
					)
				});

				return uploadsServiceFor(context).negotiate(
					defaultCache(),
					{
						pushId: testPushId,
						paths: [uploadPathNegotiation(path)]
					},
					requestOriginSchema.parse('https://cupboard.example'),
					undefined,
					shouldReportGrace,
					adminGrants()
				);
			}
		);

		expect(
			response.uploads.map((decision) => ({
				action: decision.action,
				grace: 'grace' in decision ? decision.grace : undefined
			}))
		).toStrictEqual([
			{ action: 'upload', grace: { graceSeconds: dayGraceSeconds } }
		]);
	});

	// A reconnect can replace the pending row's session while the commit awaits
	// shared-object work. The eventual verdict must include the stored deadline
	// for the replacement session.
	it('sends the stored deadline on a reattached session verdict frame', async () => {
		await useTestServer('reported-reattach-verdict');
		await clearBlobStorage();
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		// Seed a canonical blob so the contested upload takes the reuse path.
		const seed = await verifiableNar('reattach-seed');
		const seeded = uploadMetadata({
			storePathHash: repeated('4'),
			name: 'seeded',
			references: [],
			narHash: seed.narHash,
			narSize: seed.narSize,
			fileHash: seed.fileHash,
			fileSize: seed.narBytes.byteLength
		});

		await pushPath(token, seeded, { cache: defaultCache(), nar: seed });

		const contested = uploadMetadata({
			storePathHash: repeated('5'),
			name: 'contested',
			references: [],
			narHash: seed.narHash,
			narSize: seed.narSize,
			fileHash: seed.fileHash,
			fileSize: seed.narBytes.byteLength
		});
		const reuse = singleDecision(
			await negotiateUploads(
				token,
				[contested],
				defaultCache(),
				shouldReportGrace
			)
		);

		if (reuse.action !== 'commit') {
			throw new Error('the contested upload must plan a blob reuse');
		}

		// Park a second session on a deferred upload so its durable session ID is
		// available for the interleave below.
		const parked = await verifiableNar('reattach-parked');
		const parkedPath = uploadMetadata({
			storePathHash: repeated('7'),
			name: 'parked',
			references: [],
			narHash: parked.narHash,
			narSize: parked.narSize,
			fileHash: parked.fileHash,
			fileSize: parked.narBytes.byteLength
		});
		const parkedUpload = plannedUploadDecision(
			await negotiateUploads(
				token,
				[parkedPath],
				defaultCache(),
				shouldReportGrace
			)
		);

		await putNarBytes(parkedUpload.r2Key, parked);

		const conversation = await openCommitSession(token);

		conversation.send({ op: 'commit', uploadId: parkedUpload.uploadId });

		const parkedFrame = await conversation.nextFrame();

		if (parkedFrame.ev !== 'deferred') {
			throw new Error('the parked upload must defer to the verify pass');
		}

		const parkedSessionId = await runInDurableObject(
			currentServer(),
			(instance) =>
				instance.context.db
					.select({ sessionId: schema.pendingUploads.sessionId })
					.from(schema.pendingUploads)
					.where(eq(schema.pendingUploads.id, parkedUpload.uploadId))
					.get()?.sessionId ?? undefined
		);

		if (parkedSessionId === undefined) {
			throw new Error('the parked commit must record its session');
		}

		// Replace the contested row's session when the charge query starts. This
		// occurs after the commit captured its original caller and before it sends
		// the verdict.
		const outcome = await runInDurableObject(
			currentServer(),
			async (instance, state) => {
				const cache = resolvedCache(instance.context);
				let hasAttached = false;
				const context = new ServerContext(state, {
					...instance.context.env,
					CUPBOARD_DB: prepareTappingD1(
						instance.context.env.CUPBOARD_DB,
						(query) => query.startsWith('insert into "blob_ref_storage"'),
						() => {
							if (hasAttached) {
								return;
							}

							hasAttached = true;
							instance.context.db
								.update(schema.pendingUploads)
								.set({ sessionId: parkedSessionId })
								.where(eq(schema.pendingUploads.id, reuse.uploadId))
								.run();
						}
					)
				});

				const settled = await drivenDirectly(pipelineFor(context)).commit(
					rootLogger(),
					cache,
					reuse.uploadId,
					new ReuseAuthority({
						destination: cache.scope,
						grants: adminGrants(),
						views: []
					})
				);

				return { settled, hasAttached };
			}
		);

		if (!outcome.hasAttached) {
			throw new Error('the reattach tap never fired');
		}

		// Ignore the parked upload's verdict if it arrives first.
		let frame = await conversation.nextFrame();

		while (!('uploadId' in frame) || frame.uploadId !== reuse.uploadId) {
			frame = await conversation.nextFrame();
		}

		conversation.socket.close();

		expect({ settled: outcome.settled, frame }).toStrictEqual({
			settled: {
				kind: 'settled',
				response: {
					storePathHash: contested.storePathHash,
					narHash: contested.narHash,
					status: 'committed'
				},
				grace: { retainUntil: dayAfterStart }
			},
			frame: {
				ev: 'verdict',
				uploadId: reuse.uploadId,
				status: 'servable',
				grace: { retainUntil: dayAfterStart }
			}
		});
	});

	// Verification can clear the pending row before a reconnect resends its
	// entry. For an entry marked `retention`, read the deadline stored by the
	// original commit because the captured grace decision is no longer present.
	it('attaches the durable deadline when a retention-marked commit-batch entry resolves a cleared row', async () => {
		await useTestServer('reported-reconnect-grace');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const metadata = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('g'),
			name: 'reconnect-grace'
		});
		const upload = plannedUploadDecision(
			await negotiateUploads(
				token,
				[metadata],
				defaultCache(),
				shouldReportGrace
			)
		);
		await putNarBytes(upload.r2Key);

		const committed = await commitUpload(token, upload.uploadId);
		expect(committed.status).toBe('committed');

		const session = await openCommitSession(token);
		session.send({
			op: 'commit-batch',
			commits: [
				{
					uploadId: upload.uploadId,
					storePathHash: metadata.storePathHash,
					narHash: metadata.narHash,
					retention: true
				}
			]
		});
		const frame = await session.nextFrame();
		session.socket.close();

		expect(frame).toStrictEqual({
			ev: 'settled',
			uploadId: upload.uploadId,
			response: {
				storePathHash: metadata.storePathHash,
				narHash: metadata.narHash,
				status: 'already-present'
			},
			grace: { retainUntil: dayAfterStart }
		});
	});

	it('reports an empty fact when a retention-marked reconnect resolves a cleared row with no stored deadline', async () => {
		await useTestServer('reported-reconnect-no-grace');
		const { token } = await bootstrap();

		const metadata = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('h'),
			name: 'reconnect-no-grace'
		});
		const upload = plannedUploadDecision(
			await negotiateUploads(
				token,
				[metadata],
				defaultCache(),
				shouldReportGrace
			)
		);
		await putNarBytes(upload.r2Key);

		const committed = await commitUpload(token, upload.uploadId);
		expect(committed.status).toBe('committed');

		const session = await openCommitSession(token);
		session.send({
			op: 'commit-batch',
			commits: [
				{
					uploadId: upload.uploadId,
					storePathHash: metadata.storePathHash,
					narHash: metadata.narHash,
					retention: true
				}
			]
		});
		const frame = await session.nextFrame();
		session.socket.close();

		expect(frame).toStrictEqual({
			ev: 'settled',
			uploadId: upload.uploadId,
			response: {
				storePathHash: metadata.storePathHash,
				narHash: metadata.narHash,
				status: 'already-present'
			},
			grace: {}
		});
	});

	// A missing pending row does not prove that this session negotiated the
	// upload. Report the stored deadline without extending it, or a commit-only
	// token could refresh any committed path by inventing an upload ID.
	it('reports the stored fact without extending when a retention-marked entry resolves a row another push committed', async () => {
		await useTestServer('reported-reconnect-reports');
		const { token } = await bootstrap();

		const metadata = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('j'),
			name: 'reconnect-reports'
		});

		// Publish before configuring grace so any deadline would prove that this
		// reconnect extended retention.
		await pushPath(token, metadata);
		await setDefaultCacheGrace(dayGraceSeconds);

		const session = await openCommitSession(token);
		session.send({
			op: 'commit-batch',
			commits: [
				{
					uploadId: 'reaped-upload',
					storePathHash: metadata.storePathHash,
					narHash: metadata.narHash,
					retention: true
				}
			]
		});
		const frame = await session.nextFrame();
		session.socket.close();

		expect({
			frame,
			deadlines: await graceDeadlineRows(defaultCache())
		}).toStrictEqual({
			frame: {
				ev: 'settled',
				uploadId: 'reaped-upload',
				response: {
					storePathHash: metadata.storePathHash,
					narHash: metadata.narHash,
					status: 'already-present'
				},
				grace: {}
			},
			deadlines: []
		});
	});

	// Only the `retention` marker opts into the grace field. Preserve the legacy
	// frame shape when an older client resends an unmarked entry.
	it('keeps the legacy shape for a capable reconnect entry with no retention marker', async () => {
		await useTestServer('reported-reconnect-unmarked');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const metadata = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('i'),
			name: 'reconnect-unmarked'
		});
		const upload = plannedUploadDecision(
			await negotiateUploads(
				token,
				[metadata],
				defaultCache(),
				shouldReportGrace
			)
		);
		await putNarBytes(upload.r2Key);

		const committed = await commitUpload(token, upload.uploadId);
		expect(committed.status).toBe('committed');

		const session = await openCommitSession(token);
		session.send({
			op: 'commit-batch',
			commits: [
				{
					uploadId: upload.uploadId,
					storePathHash: metadata.storePathHash,
					narHash: metadata.narHash
				}
			]
		});
		const frame = await session.nextFrame();
		session.socket.close();

		expect(frame).toStrictEqual({
			ev: 'settled',
			uploadId: upload.uploadId,
			response: {
				storePathHash: metadata.storePathHash,
				narHash: metadata.narHash,
				status: 'already-present'
			}
		});
	});

	it('attaches the durable deadline when a retention-marked subscribe-identity entry resolves a cleared row', async () => {
		await useTestServer('reported-reconnect-identity-grace');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const metadata = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('j'),
			name: 'reconnect-identity-grace'
		});
		const upload = plannedUploadDecision(
			await negotiateUploads(
				token,
				[metadata],
				defaultCache(),
				shouldReportGrace
			)
		);
		await putNarBytes(upload.r2Key);

		const committed = await commitUpload(token, upload.uploadId);
		expect(committed.status).toBe('committed');

		const session = await openCommitSession(token);
		session.send({
			op: 'subscribe-identity',
			entries: [
				{
					uploadId: upload.uploadId,
					storePathHash: metadata.storePathHash,
					narHash: metadata.narHash,
					retention: true
				}
			]
		});
		const frame = await session.nextFrame();
		session.socket.close();

		expect(frame).toStrictEqual({
			ev: 'settled',
			uploadId: upload.uploadId,
			response: {
				storePathHash: metadata.storePathHash,
				narHash: metadata.narHash,
				status: 'already-present'
			},
			grace: { retainUntil: dayAfterStart }
		});
	});
});

function confirmOnlyGrants(
	cache: CacheScope = defaultCache()
): AuthorizationDetails {
	return authorizationDetailsSchema.parse([
		{
			type: 'cupboard_cache',
			actions: ['upload:confirm'],
			cache
		}
	]);
}

async function confirmPaths(
	token: string,
	storePathHashes: readonly string[]
): Promise<{
	readonly status: number;
	readonly body: UploadConfirmResponseInput;
}> {
	const response = await authorisedFetch('/uploads/confirm', token, {
		body: JSON.stringify({ storePathHashes }),
		headers: { 'content-type': 'application/json' },
		method: 'POST'
	});

	return {
		status: response.status,
		body: uploadConfirmResponseSchema.parse(await response.json())
	};
}

function confirmRequest(
	token: string,
	storePathHashes: readonly string[]
): Request {
	return new Request(new URL('/uploads/confirm', currentOrigin()), {
		method: 'POST',
		headers: {
			authorization: `Bearer ${token}`,
			'content-type': 'application/json'
		},
		body: JSON.stringify({ storePathHashes })
	});
}

// Publishes `count` paths, each with its own NAR.
async function pushOwnNarPaths(
	token: string,
	count: number
): Promise<UploadPathMetadata[]> {
	const paths: UploadPathMetadata[] = [];
	for (let index = 0; index < count; index += 1) {
		const nar = await verifiableNar(`repair-${String(index)}`);
		const path = uploadMetadata({
			fileSize: nar.narBytes.byteLength,
			fileHash: nar.fileHash,
			narHash: nar.narHash,
			narSize: nar.narSize,
			storePathHash: syntheticStorePathHash(index),
			name: `repair-${String(index)}`
		});
		await pushPath(token, path, { cache: defaultCache(), nar });
		paths.push(path);
	}
	return paths;
}

// Moves a committed path's row and its D1 edge to the next generation, as a
// recommit of the same NAR does.
async function recommit(
	context: ServerContext,
	storePathHash: StorePathHash
): Promise<void> {
	const cache = resolvedCache(context);
	const tenant = context.requireTenant();
	context.db
		.update(schema.narInfos)
		.set({ generation: sql`${schema.narInfos.generation} + 1` })
		.where(
			and(
				eq(schema.narInfos.cacheId, cache.id),
				eq(schema.narInfos.storePathHash, storePathHash)
			)
		)
		.run();
	await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
		.update(d1Schema.blobReference)
		.set({ generation: sql`${d1Schema.blobReference.generation} + 1` })
		.where(
			and(
				eq(d1Schema.blobReference.tenant, tenant),
				eq(d1Schema.blobReference.storePathHash, storePathHash)
			)
		)
		.run();
}

class ForcedRollbackError extends Error {}

class GroupFailedError extends Error {}

describe('grace transition atomicity', () => {
	beforeEach(resetTestServer);

	it('writes the marker and the deadline together through one transaction handle', async () => {
		await useTestServer('grace-atomic-commit');
		const hash = storePathHashSchema.parse(repeated('k'));

		await runInDurableObject(currentServer(), (instance) => {
			const retention = new RetentionService(instance.context);
			const cache = resolvedCache(instance.context);

			instance.context.db.transaction((tx) => {
				retention.markCacheGraceManaged(cache, tx);
				retention.extendGraceDeadlines(cache, [hash], liveDeadline, tx);
			});
		});

		expect({
			graceManaged: await hasGraceManagedMarker(defaultCache()),
			deadlines: await graceDeadlineRows(defaultCache())
		}).toStrictEqual({
			graceManaged: true,
			deadlines: [{ storePathHash: hash, retainUntil: liveDeadline }]
		});
	});

	it('rolls back the marker together with the deadline when the transaction fails', async () => {
		await useTestServer('grace-atomic-rollback');
		const hash = storePathHashSchema.parse(repeated('l'));

		await runInDurableObject(currentServer(), (instance) => {
			const retention = new RetentionService(instance.context);
			const cache = resolvedCache(instance.context);

			expect(() => {
				instance.context.db.transaction((tx) => {
					retention.markCacheGraceManaged(cache, tx);
					retention.extendGraceDeadlines(cache, [hash], liveDeadline, tx);
					throw new ForcedRollbackError();
				});
			}).toThrow(ForcedRollbackError);
		});

		expect({
			graceManaged: await hasGraceManagedMarker(defaultCache()),
			deadlines: await graceDeadlineRows(defaultCache())
		}).toStrictEqual({ graceManaged: false, deadlines: [] });
	});

	it('rolls back a root deletion together with the grace transition it releases', async () => {
		await useTestServer('grace-atomic-root-delete');
		await setDefaultCacheGrace(3600);

		const cacheScope = defaultCache();
		const name = rootNameSchema.parse('channel');
		const hash = storePathHashSchema.parse(repeated('m'));
		const storePath = storePathSchema.parse(`/nix/store/${repeated('m')}-x`);
		const nowIso = isoTimestampSchema.parse('2026-01-01T00:00:00.000Z');

		await runInDurableObject(currentServer(), (instance) => {
			const retention = new RetentionService(instance.context);
			const cache = resolvedCache(instance.context, cacheScope);

			instance.context.db
				.insert(schema.retentionRoots)
				.values({
					cacheId: cache.id,
					name,
					createdAt: nowIso,
					updatedAt: nowIso
				})
				.run();
			instance.context.db
				.insert(schema.retentionRootTargets)
				.values({
					cacheId: cache.id,
					rootName: name,
					storePathHash: hash,
					storePath
				})
				.run();

			expect(() => {
				instance.context.db.transaction((tx) => {
					tx.delete(schema.retentionRootTargets)
						.where(
							and(
								eq(schema.retentionRootTargets.cacheId, cache.id),
								eq(schema.retentionRootTargets.rootName, name)
							)
						)
						.run();
					tx.delete(schema.retentionRoots)
						.where(
							and(
								eq(schema.retentionRoots.cacheId, cache.id),
								eq(schema.retentionRoots.name, name)
							)
						)
						.run();
					retention.applyGraceTransition(cache, [hash], nowIso, tx);
					throw new ForcedRollbackError();
				});
			}).toThrow(ForcedRollbackError);
		});

		const survivors = await runInDurableObject(currentServer(), (instance) => {
			const cacheId = resolvedCache(instance.context, cacheScope).id;

			return {
				root: instance.context.db
					.select({ name: schema.retentionRoots.name })
					.from(schema.retentionRoots)
					.where(eq(schema.retentionRoots.cacheId, cacheId))
					.all(),
				targets: instance.context.db
					.select({ storePathHash: schema.retentionRootTargets.storePathHash })
					.from(schema.retentionRootTargets)
					.where(eq(schema.retentionRootTargets.cacheId, cacheId))
					.all()
			};
		});

		expect({
			survivors,
			graceManaged: await hasGraceManagedMarker(cacheScope),
			deadlines: await graceDeadlineRows(cacheScope)
		}).toStrictEqual({
			survivors: {
				root: [{ name }],
				targets: [{ storePathHash: hash }]
			},
			graceManaged: false,
			deadlines: []
		});
	});
});

describe('confirming an unretained publication', () => {
	beforeEach(resetTestServer);

	// The shared clock starts at 2026-01-01T00:00:00Z, so a 24-hour grace from a
	// confirmation processed immediately lands on the next midnight.
	const dayGraceSeconds = graceSecondsSchema.parse(86_400);
	const dayAfterStart = '2026-01-02T00:00:00.000Z';

	it('extends a confirmed path to now+grace and reports the deadline', async () => {
		await useTestServer('confirm-extends');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('a'),
			name: 'confirmed'
		});

		await pushPath(token, path);

		const confirmed = await confirmPaths(token, [path.storePathHash]);

		expect(confirmed).toStrictEqual({
			status: StatusCodes.OK,
			body: {
				paths: [
					{
						storePathHash: path.storePathHash,
						confirmed: true,
						grace: { retainUntil: dayAfterStart }
					}
				]
			}
		});
	});

	// Publishing at midnight sets a deadline of 01:00, so only a rounded
	// confirmation can report 02:00.
	it.each([
		{
			now: '2026-01-01T00:00:00.001Z',
			retainUntil: '2026-01-01T02:00:00.000Z'
		},
		{
			now: '2026-01-01T00:20:00.000Z',
			retainUntil: '2026-01-01T02:00:00.000Z'
		},
		{ now: '2026-01-01T00:59:59.999Z', retainUntil: '2026-01-01T02:00:00.000Z' }
	])(
		'rounds the deadline of a confirmation at $now up to $retainUntil',
		async ({ now, retainUntil }) => {
			await useTestServer('confirm-rounds');
			const { token } = await bootstrap();
			await setDefaultCacheGrace(3600);
			const path = uploadMetadata({
				fileSize: narBytes.byteLength,
				storePathHash: repeated('r'),
				name: 'rounded'
			});
			await pushPath(token, path);
			vi.setSystemTime(new Date(now));

			const confirmed = await confirmPaths(
				await issueServerSignedToken(adminGrants()),
				[path.storePathHash]
			);

			expect(confirmed).toStrictEqual({
				status: StatusCodes.OK,
				body: {
					paths: [
						{
							storePathHash: path.storePathHash,
							confirmed: true,
							grace: { retainUntil }
						}
					]
				}
			});
		}
	);

	it('refuses a committed path whose canonical backing is gone', async () => {
		await useTestServer('confirm-lost-backing');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('b'),
			name: 'lost-backing'
		});

		await pushPath(token, path);

		// A dropped blob_state row is the shape of a reaped canonical NAR; a path
		// that can no longer be substituted must not be confirmed as kept. The
		// publication itself already granted a deadline legitimately; the clock
		// advances so a wrongful extension by the confirm would be visible.
		const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
		await database
			.delete(d1Schema.blobState)
			.where(eq(d1Schema.blobState.narHash, path.narHash));
		vi.setSystemTime(new Date('2026-01-01T00:05:00.000Z'));

		const confirmed = await confirmPaths(token, [path.storePathHash]);

		expect({
			confirmed,
			deadlines: await graceDeadlineRows(defaultCache())
		}).toStrictEqual({
			confirmed: {
				status: StatusCodes.OK,
				body: {
					paths: [{ storePathHash: path.storePathHash, confirmed: false }]
				}
			},
			deadlines: [
				{ storePathHash: path.storePathHash, retainUntil: dayAfterStart }
			]
		});
	});

	it('refuses a committed path whose canonical R2 object is gone', async () => {
		await useTestServer('confirm-lost-r2-backing');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('c'),
			name: 'lost-r2-backing'
		});

		await pushPath(token, path);
		await env.BLOBS.delete(await currentNarObjectKey(path.narHash));
		vi.setSystemTime(new Date('2026-01-01T00:05:00.000Z'));

		const confirmed = await confirmPaths(token, [path.storePathHash]);

		expect({
			confirmed,
			deadlines: await graceDeadlineRows(defaultCache())
		}).toStrictEqual({
			confirmed: {
				status: StatusCodes.OK,
				body: {
					paths: [{ storePathHash: path.storePathHash, confirmed: false }]
				}
			},
			deadlines: [
				{ storePathHash: path.storePathHash, retainUntil: dayAfterStart }
			]
		});
	});

	it('heals a missing tenant narinfo object before confirming', async () => {
		await useTestServer('confirm-heals-narinfo');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('d'),
			name: 'healed-narinfo'
		});

		await pushPath(token, path);
		const key = narInfoObjectKey(
			fixtureTenant,
			path.storePathHash,
			defaultCache()
		);
		await env.BLOBS.delete(key);

		const confirmed = await confirmPaths(token, [path.storePathHash]);
		const restored = await env.BLOBS.head(key);
		const narUrl = await currentNarObjectKey(path.narHash);

		expect({ confirmed, metadata: restored?.customMetadata }).toStrictEqual({
			confirmed: {
				status: StatusCodes.OK,
				body: {
					paths: [
						{
							storePathHash: path.storePathHash,
							confirmed: true,
							grace: { retainUntil: dayAfterStart }
						}
					]
				}
			},
			metadata: {
				generation: '0',
				narHash: path.narHash,
				narUrl,
				signatureGeneration: '1'
			}
		});
	});

	it('is idempotent and cannot shorten an already-extended deadline on retry', async () => {
		await useTestServer('confirm-retry');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('f'),
			name: 'retried'
		});

		await pushPath(token, path);

		const graceOf = async (): Promise<unknown> => {
			const confirmed = await confirmPaths(
				await issueServerSignedToken(adminGrants()),
				[path.storePathHash]
			);

			return confirmed.body.paths[0]?.grace;
		};

		const first = await graceOf();

		vi.setSystemTime(new Date('2026-01-01T01:30:00.000Z'));
		const later = await graceOf();

		vi.setSystemTime(new Date('2026-01-01T00:30:00.000Z'));
		const retried = await graceOf();

		expect({ first, later, retried }).toStrictEqual({
			first: { retainUntil: dayAfterStart },
			later: { retainUntil: '2026-01-02T02:00:00.000Z' },
			retried: { retainUntil: '2026-01-02T02:00:00.000Z' }
		});
	});

	it('marks the cache grace-managed and reports a configured zero grace', async () => {
		await useTestServer('confirm-zero');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(0);

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('g'),
			name: 'zero'
		});

		await pushPath(token, path);

		const confirmed = await confirmPaths(token, [path.storePathHash]);

		expect({
			paths: confirmed.body.paths,
			graceManaged: await hasGraceManagedMarker(defaultCache()),
			deadlines: await graceDeadlineRows(defaultCache())
		}).toStrictEqual({
			paths: [
				{
					storePathHash: path.storePathHash,
					confirmed: true,
					grace: { graceSeconds: 0 }
				}
			],
			graceManaged: true,
			deadlines: []
		});
	});

	it('leaves the cache unmanaged when it has no configured grace', async () => {
		await useTestServer('confirm-no-grace');
		const { token } = await bootstrap();

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('h'),
			name: 'unmanaged'
		});

		await pushPath(token, path);

		const confirmed = await confirmPaths(token, [path.storePathHash]);

		expect({
			paths: confirmed.body.paths,
			graceManaged: await hasGraceManagedMarker(defaultCache())
		}).toStrictEqual({
			paths: [
				{ storePathHash: path.storePathHash, confirmed: true, grace: {} }
			],
			graceManaged: false
		});
	});

	it('returns false for an uncommitted or reserved path without extending grace', async () => {
		await useTestServer('confirm-uncommitted');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const untouched = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('i'),
			name: 'untouched'
		});
		const reserved = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('j'),
			name: 'reserved'
		});

		// Negotiated but never committed: a pending_upload row exists, but no
		// narinfo row does.
		await negotiateUploads(token, [reserved]);

		const confirmed = await confirmPaths(token, [
			untouched.storePathHash,
			reserved.storePathHash
		]);

		expect({
			paths: confirmed.body.paths,
			graceManaged: await hasGraceManagedMarker(defaultCache()),
			deadlines: await graceDeadlineRows(defaultCache())
		}).toStrictEqual({
			paths: [
				{ storePathHash: untouched.storePathHash, confirmed: false },
				{ storePathHash: reserved.storePathHash, confirmed: false }
			],
			graceManaged: false,
			deadlines: []
		});
	});

	// The narinfo row can change while the committed and backed checks await
	// shared state. Recheck its identity before granting a deadline to the
	// current generation.
	it('confirms false when the row moves during the shared-fact checks', async () => {
		await useTestServer('confirm-moved-row');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('n'),
			name: 'moved'
		});

		await pushPath(token, path);

		// The publication itself granted today's deadline legitimately; the
		// clock advances so a wrongful extension by the confirm would show.
		vi.setSystemTime(new Date('2026-01-01T00:05:00.000Z'));

		// The blob_ref_storage edge read is the first shared-fact query the confirm
		// issues, so a recommit fired on its preparation lands after the
		// snapshot and before the grace application.
		const hash = storePathHashSchema.parse(path.storePathHash);
		const response = await runInDurableObject(
			currentServer(),
			(instance, state) => {
				const cache = resolvedCache(instance.context);
				const moveRow = (): void => {
					instance.context.db
						.update(schema.narInfos)
						.set({ generation: sql`${schema.narInfos.generation} + 1` })
						.where(
							and(
								eq(schema.narInfos.cacheId, cache.id),
								eq(schema.narInfos.storePathHash, hash)
							)
						)
						.run();
				};
				const context = new ServerContext(state, {
					...instance.context.env,
					CUPBOARD_DB: flakyD1(instance.context.env.CUPBOARD_DB, {
						failures: 0,
						matches: (query) => query.includes('blob_ref_storage'),
						onMatch: moveRow
					})
				});

				return uploadsServiceFor(context).confirmPaths(defaultCache(), [hash]);
			}
		);

		expect({
			paths: response.paths,
			deadlines: await graceDeadlineRows(defaultCache())
		}).toStrictEqual({
			paths: [{ storePathHash: path.storePathHash, confirmed: false }],
			deadlines: [
				{ storePathHash: path.storePathHash, retainUntil: dayAfterStart }
			]
		});
	});

	it('confirms false when demotion removes the path during the probe', async () => {
		await useTestServer('confirm-demoted');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('q'),
			name: 'demoted'
		});

		await pushPath(token, path);
		vi.setSystemTime(new Date('2026-01-01T00:05:00.000Z'));

		const response = await runInDurableObject(currentServer(), (instance) =>
			uploadsServiceFor(
				instance.context,
				demotedAfterPrefixProbe(instance.context, path)
			).confirmPaths(defaultCache(), [
				storePathHashSchema.parse(path.storePathHash)
			])
		);

		expect({
			paths: response.paths,
			deadlines: await graceDeadlineRows(defaultCache())
		}).toStrictEqual({
			paths: [{ storePathHash: path.storePathHash, confirmed: false }],
			deadlines: [
				{ storePathHash: path.storePathHash, retainUntil: dayAfterStart }
			]
		});
	});

	// Deduplicate the work but preserve one result for every requested entry.
	it('returns duplicate entries from one batched application', async () => {
		await useTestServer('confirm-duplicates');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('p'),
			name: 'duplicated'
		});

		await pushPath(token, path);

		const hash = storePathHashSchema.parse(path.storePathHash);
		const result = await runInDurableObject(
			currentServer(),
			async (instance) => {
				const transactions = vi.spyOn(instance.context.db, 'transaction');
				const uploads = uploadsServiceFor(instance.context);
				const response = await uploads.confirmPaths(defaultCache(), [
					hash,
					hash,
					hash
				]);
				const transactionCount = transactions.mock.calls.length;

				transactions.mockRestore();

				return { response, transactionCount };
			}
		);

		const confirmedEntry = {
			storePathHash: path.storePathHash,
			confirmed: true,
			grace: { retainUntil: dayAfterStart }
		};

		expect({
			...result,
			deadlines: await graceDeadlineRows(defaultCache())
		}).toStrictEqual({
			response: { paths: [confirmedEntry, confirmedEntry, confirmedEntry] },
			transactionCount: 1,
			deadlines: [
				{ storePathHash: path.storePathHash, retainUntil: dayAfterStart }
			]
		});
	});

	// The identity checks bind the whole request as one list, so a request at the
	// protocol limit is one transaction.
	it('applies a batch at the request bound in one transaction', async () => {
		await useTestServer('confirm-at-bound');
		await bootstrap();

		const narHash = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('a'),
			name: 'template'
		}).narHash;
		const hashes = Array.from({ length: uploadConfirmMaxPaths }, (_, index) =>
			storePathHashSchema.parse(String(index).padStart(32, '0'))
		);

		const result = await runInDurableObject(currentServer(), (instance) => {
			const cache = resolvedCache(instance.context);
			// Each row binds thirteen values, so seven rows fit the 100-parameter limit.
			const seedChunk = 7;

			for (let start = 0; start < hashes.length; start += seedChunk) {
				instance.context.db
					.insert(schema.narInfos)
					.values(
						hashes.slice(start, start + seedChunk).map((storePathHash) => ({
							cacheId: cache.id,
							storePathHash,
							storePath: storePathSchema.parse(
								`/nix/store/${storePathHash}-seeded`
							),
							narHash,
							narSize: narBytes.byteLength,
							referencesJson: '[]',
							generation: narInfoGenerationSchema.parse(1),
							createdAt: isoTimestampSchema.parse('2026-01-01T00:00:00.000Z')
						}))
					)
					.run();
			}

			const transactions = vi.spyOn(instance.context.db, 'transaction');
			const facts = confirmGraceBatch(
				instance.context,
				new RetentionService(instance.context),
				cache,
				hashes.map((storePathHash) => ({
					storePathHash,
					generation: narInfoGenerationSchema.parse(1),
					narHash
				})),
				{ reportsGrace: true, graceSeconds: graceSecondsSchema.parse(86_400) }
			);
			const transactionCount = transactions.mock.calls.length;

			transactions.mockRestore();

			return { matched: facts.size, transactionCount };
		});

		const deadlines = await graceDeadlineRows(defaultCache());

		expect({
			...result,
			deadlines: deadlines.length
		}).toStrictEqual({
			matched: uploadConfirmMaxPaths,
			transactionCount: 1,
			deadlines: uploadConfirmMaxPaths
		});
	});

	it.each([
		{
			plan: 'Free',
			subrequests: workersInvocationAllowances.free.subrequests,
			advertised: '425'
		},
		{
			plan: 'Paid',
			subrequests: workersInvocationAllowances.paid.subrequests,
			advertised: '1000'
		}
	])(
		'advertises $advertised paths for one request on the $plan plan',
		async ({ subrequests, advertised }) => {
			await useTestServer('confirm-advertises');
			const { token } = await bootstrap();

			const answer = await runInDurableObject(
				currentServer(),
				async (instance) => {
					const request = confirmRequest(token, [repeated('a')]);
					const response = await withDeployedSubrequestAllowance(
						instance.context,
						subrequests,
						() => instance.fetch(request)
					);
					await response.body?.cancel();

					return {
						status: response.status,
						advertised: response.headers.get(uploadRequestMaxPathsHeader)
					};
				}
			);

			expect(answer).toStrictEqual({ status: StatusCodes.OK, advertised });
		}
	);

	// The test Worker has the Free plan's allowance. Each request after the first
	// sends the hashes that the previous answers did not cover.
	it('confirms a full page on the Free plan in requests that fit the slice', async () => {
		await useTestServer('confirm-free-page');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);
		const first = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('a'),
			name: 'first'
		});
		const last = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('z'),
			name: 'last'
		});
		await pushPath(token, first);
		await pushPath(token, last);
		const served = new Set([first.storePathHash, last.storePathHash]);
		const hashes = [
			first.storePathHash,
			...Array.from({ length: uploadConfirmMaxPaths - 2 }, (_, index) =>
				syntheticStorePathHash(index)
			),
			last.storePathHash
		];

		const requests: unknown[] = [];
		const answered: UploadConfirmResponseInput['paths'] = [];
		for (
			let attempt = 0;
			attempt < 4 && answered.length < hashes.length;
			attempt += 1
		) {
			const response = await authorisedFetch('/uploads/confirm', token, {
				body: JSON.stringify({
					storePathHashes: hashes.slice(answered.length)
				}),
				headers: { 'content-type': 'application/json' },
				method: 'POST'
			});
			const body = uploadConfirmResponseSchema.safeParse(await response.json());
			requests.push({
				status: response.status,
				advertised: response.headers.get(uploadRequestMaxPathsHeader),
				answered: body.data?.paths.length
			});
			if (!body.success) {
				break;
			}
			answered.push(...body.data.paths);
		}

		expect({ requests, answered }).toStrictEqual({
			requests: [425, 425, 150].map((count) => ({
				status: StatusCodes.OK,
				advertised: '425',
				answered: count
			})),
			answered: hashes.map((storePathHash) =>
				served.has(storePathHash)
					? {
							storePathHash,
							confirmed: true,
							grace: { retainUntil: dayAfterStart }
						}
					: { storePathHash, confirmed: false }
			)
		});
	});

	// Each path has its own NAR and a lost narinfo object, so each needs a
	// repair. The confirmation probes paths in groups that the remaining calls
	// can afford at ten calls a path, two heads and a worst-case repair, after
	// the group's two D1 calls. Three of the 49 calls are set aside for the
	// blob-state read and maintenance, so the groups have four paths, then one,
	// then one. A repair actually makes four calls, so each path costs six.
	it('answers the paths that the slice can probe and repair in the worst case', async () => {
		await useTestServer('confirm-repair-budget');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);
		const paths = await pushOwnNarPaths(token, 10);

		const result = await runInDurableObject(
			currentServer(),
			async (instance) => {
				const narInfoObjects = new NarInfoObjectsService(instance.context);
				const cache = resolvedCache(instance.context);
				for (const path of paths) {
					await env.BLOBS.delete(
						narInfoObjects.objectKey(cache, path.storePathHash)
					);
				}
				const response = await withSubrequestSlice(
					() =>
						uploadsServiceFor(instance.context).confirmPaths(
							defaultCache(),
							paths.map((path) => storePathHashSchema.parse(path.storePathHash))
						),
					{ subrequests: 49, reserve: 0 }
				);
				const objects = await Promise.all(
					paths.map(
						async (path) =>
							(await env.BLOBS.head(
								narInfoObjects.objectKey(cache, path.storePathHash)
							)) !== null
					)
				);

				return { response, objects };
			}
		);

		const repaired = 6;
		expect(result).toStrictEqual({
			response: {
				paths: paths.slice(0, repaired).map((path) => ({
					storePathHash: path.storePathHash,
					confirmed: true,
					grace: { retainUntil: dayAfterStart }
				}))
			},
			objects: paths.map((_path, index) => index < repaired)
		});
	});

	// The paths share one NAR, and every narinfo object is lost, so each path
	// costs about five calls: a head and a repair of four calls. The 200 paths
	// cost about 1,000 calls. The Free plan's 900 usable calls therefore need
	// two requests, and the Paid plan's 9,900 need one.
	it.each([
		{
			plan: 'Free',
			subrequests: workersInvocationAllowances.free.subrequests,
			answers: [174, 26]
		},
		{
			plan: 'Paid',
			subrequests: workersInvocationAllowances.paid.subrequests,
			answers: [200]
		}
	])(
		'confirms a page that needs a repair for every path in requests that cover its cost on the $plan plan',
		async ({ plan, subrequests, answers }) => {
			await useTestServer(`confirm-repair-page-${plan.toLowerCase()}`);
			const { token } = await bootstrap();
			await setDefaultCacheGrace(dayGraceSeconds);
			const paths = Array.from({ length: 200 }, (_, index) =>
				uploadMetadata({
					fileSize: narBytes.byteLength,
					storePathHash: syntheticStorePathHash(index),
					name: `repair-${String(index)}`
				})
			);
			await pushSharedNarPaths(token, paths);
			const hashes = paths.map((path) =>
				storePathHashSchema.parse(path.storePathHash)
			);

			const result = await runInDurableObject(
				currentServer(),
				async (instance) => {
					const narInfoObjects = new NarInfoObjectsService(instance.context);
					const cache = resolvedCache(instance.context);
					const keys = hashes.map((hash) =>
						narInfoObjects.objectKey(cache, hash)
					);
					await env.BLOBS.delete(keys);
					const answered: number[] = [];
					const confirmed: UploadConfirmResponseInput['paths'] = [];
					for (
						let attempt = 0;
						attempt < 10 && confirmed.length < hashes.length;
						attempt += 1
					) {
						const request = confirmRequest(
							token,
							hashes.slice(confirmed.length)
						);
						const response = await withDeployedSubrequestAllowance(
							instance.context,
							subrequests,
							() => instance.fetch(request)
						);
						const body = uploadConfirmResponseSchema.parse(
							await response.json()
						);
						answered.push(body.paths.length);
						confirmed.push(...body.paths);
					}

					return { answered, confirmed };
				}
			);

			expect(result).toStrictEqual({
				answered: answers,
				confirmed: hashes.map((storePathHash) => ({
					storePathHash,
					confirmed: true,
					grace: { retainUntil: dayAfterStart }
				}))
			});
		}
	);

	// A slice of 80 calls checks the ten paths in two groups, seven and then
	// three. The eighth path is recommitted just after the probe first reads D1
	// edges, so its row and edge both move to a later generation before the
	// second group checks it.
	// Paths with their own NARs and current narinfo objects cost two heads each,
	// and each group of the probe makes two D1 calls. An allowance of 200 calls
	// leaves 100 after the reserve.
	it('answers as many committed paths with their own NARs as it advertises', async () => {
		await useTestServer('confirm-own-nar-page');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);
		const paths = await pushOwnNarPaths(token, 50);
		const hashes = paths.map((path) =>
			storePathHashSchema.parse(path.storePathHash)
		);

		const result = await runInDurableObject(
			currentServer(),
			async (instance) => {
				const requests: unknown[] = [];
				const confirmed: UploadConfirmResponseInput['paths'] = [];
				for (
					let attempt = 0;
					attempt < 5 && confirmed.length < hashes.length;
					attempt += 1
				) {
					const request = confirmRequest(token, hashes.slice(confirmed.length));
					const response = await withDeployedSubrequestAllowance(
						instance.context,
						200,
						() => instance.fetch(request)
					);
					const body = uploadConfirmResponseSchema.parse(await response.json());
					requests.push({
						answered: body.paths.length,
						advertised: response.headers.get(uploadRequestMaxPathsHeader)
					});
					confirmed.push(...body.paths);
				}

				return { requests, confirmed };
			}
		);

		expect(result).toStrictEqual({
			requests: [
				{ answered: 34, advertised: '34' },
				{ answered: 16, advertised: '34' }
			],
			confirmed: hashes.map((storePathHash) => ({
				storePathHash,
				confirmed: true,
				grace: { retainUntil: dayAfterStart }
			}))
		});
	});

	// A slice of 49 calls repairs the first four paths in the first group. The
	// second group then fails.
	it('queues the purges of earlier groups when a later group fails', async () => {
		await useTestServer('confirm-purge-before-failure');
		const { token } = await bootstrap();
		const paths = await pushOwnNarPaths(token, 10);
		const hashes = paths.map((path) =>
			storePathHashSchema.parse(path.storePathHash)
		);

		const result = await runInDurableObject(
			currentServer(),
			async (instance) => {
				const narInfoObjects = new NarInfoObjectsService(instance.context);
				const cache = resolvedCache(instance.context);
				const keys = hashes.map((hash) =>
					narInfoObjects.objectKey(cache, hash)
				);
				await env.BLOBS.delete(keys);
				const purge = vi.spyOn(
					NarInfoObjectsService.prototype,
					'purgeReplacedNarUrls'
				);
				const edges = vi.spyOn(
					NarInfoObjectsService.prototype,
					'committedReferenceEdges'
				);
				edges.mockImplementationOnce(async function (
					this: NarInfoObjectsService,
					...arguments_
				) {
					edges.mockRestore();
					const firstGroup = await this.committedReferenceEdges(...arguments_);
					vi.spyOn(
						NarInfoObjectsService.prototype,
						'committedReferenceEdges'
					).mockRejectedValueOnce(new GroupFailedError());
					return firstGroup;
				});

				let failure: unknown;
				try {
					await withSubrequestSlice(
						() =>
							uploadsServiceFor(instance.context).confirmPaths(
								defaultCache(),
								hashes
							),
						{ subrequests: 49, reserve: 0 }
					);
				} catch (error) {
					failure = error;
				}

				return {
					failed: failure instanceof GroupFailedError,
					purged: purge.mock.calls.map(([, storePathHashes]) => storePathHashes)
				};
			}
		);

		expect(result).toStrictEqual({
			failed: true,
			purged: [hashes.slice(0, 4)]
		});
	});

	it('confirms a path that is recommitted between two groups of the probe', async () => {
		await useTestServer('confirm-recommit-between-groups');
		const { token } = await bootstrap();
		await setDefaultCacheGrace(dayGraceSeconds);
		const paths = await pushOwnNarPaths(token, 10);
		const recommitted = storePathHashSchema.parse(paths[7]?.storePathHash);

		const response = await runInDurableObject(
			currentServer(),
			async (instance) => {
				const spy = vi.spyOn(
					NarInfoObjectsService.prototype,
					'committedReferenceEdges'
				);
				spy.mockImplementationOnce(async function (
					this: NarInfoObjectsService,
					...arguments_
				) {
					spy.mockRestore();
					const edges = await this.committedReferenceEdges(...arguments_);
					await recommit(instance.context, recommitted);
					return edges;
				});

				return withSubrequestSlice(
					() =>
						uploadsServiceFor(instance.context).confirmPaths(
							defaultCache(),
							paths.map((path) => storePathHashSchema.parse(path.storePathHash))
						),
					{ subrequests: 80, reserve: 0 }
				);
			}
		);

		expect(response).toStrictEqual({
			paths: paths.map((path) => ({
				storePathHash: path.storePathHash,
				confirmed: true,
				grace: { retainUntil: dayAfterStart }
			}))
		});
	});

	it('answers a refusal for too few remaining calls with a retryable 503', async () => {
		await useTestServer('confirm-exhausted-http');
		const { token } = await bootstrap();

		const answer = await runInDurableObject(
			currentServer(),
			async (instance) => {
				const request = confirmRequest(token, [repeated('a')]);
				// The slice keeps 100 calls in reserve, so 14 remain for the request.
				const response = await withDeployedSubrequestAllowance(
					instance.context,
					114,
					() => instance.fetch(request)
				);
				const body = z
					.object({ code: z.string() })
					.parse(await response.json());

				return {
					status: response.status,
					retryAfter: response.headers.get('retry-after'),
					code: body.code
				};
			}
		);

		expect(answer).toStrictEqual({
			status: StatusCodes.SERVICE_UNAVAILABLE,
			retryAfter: '1',
			code: 'SERVICE_UNAVAILABLE'
		});
	});

	it('refuses a confirmation when the remaining calls cannot evaluate one path', async () => {
		await useTestServer('confirm-exhausted');
		await bootstrap();

		const refused = await runInDurableObject(
			currentServer(),
			async (instance) => {
				try {
					await withSubrequestSlice(
						() =>
							uploadsServiceFor(instance.context).confirmPaths(defaultCache(), [
								storePathHashSchema.parse(repeated('a'))
							]),
						{ subrequests: 14, reserve: 0 }
					);
					return 'answered';
				} catch (error) {
					if (!(error instanceof UploadConfirmSubrequestsExhaustedError)) {
						throw error;
					}
					return {
						name: error.name,
						status: error.status,
						retryAfterSeconds: error.retryAfterSeconds,
						available: error.available
					};
				}
			}
		);

		expect(refused).toStrictEqual({
			name: 'UploadConfirmSubrequestsExhaustedError',
			status: StatusCodes.SERVICE_UNAVAILABLE,
			retryAfterSeconds: 1,
			available: 14
		});
	});

	it('refuses negotiate and commit to a confirm-only grant, and confirm to a commit-only grant', async () => {
		await useTestServer('confirm-authz');
		const { token } = await bootstrap();

		const path = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: repeated('k'),
			name: 'authz'
		});

		await pushPath(token, path);

		const confirmOnlyToken = await issueServerSignedToken(confirmOnlyGrants());
		const commitToken = await issueServerSignedToken(cacheWriteGrants());

		const negotiateResponse = await authorisedFetch(
			'/uploads',
			confirmOnlyToken,
			{
				body: JSON.stringify({
					pushId: testPushId,
					paths: [uploadPathNegotiation(path)]
				}),
				headers: { 'content-type': 'application/json' },
				method: 'POST'
			}
		);
		const commitResponse = await authorisedFetch('/commit', confirmOnlyToken, {
			headers: { upgrade: 'websocket' }
		});
		// upload:commit is runtime authority over upload-specific state only; the
		// implication to upload:confirm (a refresh reaching any already-committed
		// path in the cache) is issuance-only, so a presented commit-only token
		// must not reach confirm.
		const confirmByCommitTokenResponse = await authorisedFetch(
			'/uploads/confirm',
			commitToken,
			{
				body: JSON.stringify({ storePathHashes: [path.storePathHash] }),
				headers: { 'content-type': 'application/json' },
				method: 'POST'
			}
		);

		expect({
			negotiateStatus: negotiateResponse.status,
			commitStatus: commitResponse.status,
			confirmByCommitTokenStatus: confirmByCommitTokenResponse.status
		}).toStrictEqual({
			negotiateStatus: StatusCodes.FORBIDDEN,
			commitStatus: StatusCodes.FORBIDDEN,
			confirmByCommitTokenStatus: StatusCodes.FORBIDDEN
		});
	});
});

describe('repeating an unchanged retention write', () => {
	beforeEach(resetTestServer);

	it.each([
		{ write: 'grace', retention: undefined, rowsRead: 11 },
		{ write: 'root', retention: { kind: 'inherit' }, rowsRead: 7 },
		{
			write: 'root',
			retention: { kind: 'duration', seconds: 3600 },
			rowsRead: 5
		}
	])(
		'writes no rows when a $write write changes nothing (root retention $retention.kind)',
		async ({ write, retention, rowsRead }) => {
			await useTestServer(`unchanged-${write}-${retention?.kind ?? 'none'}`);
			const { token } = await bootstrap();
			await setDefaultCacheGrace(86_400);
			const path = uploadMetadata({
				fileSize: narBytes.byteLength,
				storePathHash: repeated('w'),
				name: 'unchanged'
			});
			await pushPath(token, path);

			const cost = await runInDurableObject(
				currentServer(),
				async (instance) => {
					const { context } = instance;
					const cache = resolvedCache(context);
					const retentionService = new RetentionService(context);
					const narInfoObjects = new NarInfoObjectsService(context);
					const roots = new RootsService(
						context,
						new CacheRegistrationService(context),
						retentionService,
						narInfoObjects
					);
					const rows = narInfoObjects.narInfoRowsFor(cache, [
						path.storePathHash
					]);
					const repeat = (): void => {
						if (retention === undefined) {
							confirmGraceBatch(context, retentionService, cache, rows, {
								reportsGrace: true,
								graceSeconds: graceSecondsSchema.parse(86_400)
							});
							return;
						}
						roots.bindRunRoot(
							cache,
							rootNameSchema.parse('run'),
							rootRetentionRequestSchema.parse(retention)
						);
					};
					repeat();
					let measured: OperationCostRecord | undefined;
					await withOperationCost(
						'repeat',
						() => {
							repeat();
							return Promise.resolve();
						},
						(recorded) => {
							measured = recorded;
						}
					);
					return measured;
				}
			);

			expect(cost).toStrictEqual({ ...noCost, rowsRead });
		}
	);
});

async function bindRunRootAt(time: string) {
	vi.setSystemTime(new Date(`2026-01-01T${time}Z`));
	return runInDurableObject(currentServer(), async (instance) => {
		const { context } = instance;
		const retention = new RetentionService(context);
		const roots = new RootsService(
			context,
			new CacheRegistrationService(context),
			retention,
			new NarInfoObjectsService(context)
		);
		let cost: OperationCostRecord | undefined;
		await withOperationCost(
			'bind',
			() => {
				roots.bindRunRoot(
					resolvedCache(context),
					rootNameSchema.parse('run'),
					rootRetentionRequestSchema.parse({
						kind: 'duration',
						seconds: 3600
					})
				);
				return Promise.resolve();
			},
			(recorded) => {
				cost = recorded;
			}
		);
		const root = context.db
			.select({ expiresAt: schema.retentionRoots.expiresAt })
			.from(schema.retentionRoots)
			.get();
		return { cost, expiresAt: root?.expiresAt };
	});
}

describe('binding a run root with a duration', () => {
	beforeEach(resetTestServer);

	it('rounds the expiry up to a whole hour and writes nothing again in that hour', async () => {
		await useTestServer('run-root-rounded');
		await bootstrap();
		const first = await bindRunRootAt('00:20:00.000');
		const repeat = await bindRunRootAt('00:40:00.000');
		const later = await bindRunRootAt('01:00:00.001');

		expect({ first, repeat, later }).toStrictEqual({
			first: {
				cost: { ...noCost, rowsRead: 6, rowsWritten: 7 },
				expiresAt: '2026-01-01T02:00:00.000Z'
			},
			repeat: {
				cost: { ...noCost, rowsRead: 6 },
				expiresAt: '2026-01-01T02:00:00.000Z'
			},
			later: {
				cost: { ...noCost, rowsRead: 6, rowsWritten: 5 },
				expiresAt: '2026-01-01T03:00:00.000Z'
			}
		});
	});
});
