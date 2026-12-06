import { rootLogger } from '@cupboard/logger';
import { atWarningOrAbove, startCapture } from '@cupboard/logger/testing';
import {
	cacheGenerationSchema,
	type CacheScope,
	graceSecondsSchema,
	narInfoGenerationSchema,
	rootNameSchema,
	type StorePathHash,
	storePathHashSchema
} from '@cupboard/nix-store/scalars';
import { workersInvocationAllowances } from '@cupboard/protocol/platform';
import { publicationStagingKey } from '@cupboard/protocol/publication';
import { isoTimestamp } from '@cupboard/protocol/scalars';
import {
	acceptCapabilitiesHeader,
	commitBatchMaxEntries,
	commitCapabilitiesValueWithCredit,
	type CommitSessionFrame,
	type CommitSessionRequestInput,
	publicationCapability,
	type PublicationEntry,
	publicationRefusalReasonsCapability,
	pushCredentialSchema,
	type PushId,
	refusalRetryAfterCapability,
	uploadCapabilitiesHeader,
	type UploadId,
	type UploadPathNegotiation,
	uploadPlanMaxPaths,
	uploadPlanResponseSchema,
	uploadRequestLimitErrorCode,
	uploadRequestMaxPathsHeader
} from '@cupboard/protocol/upload';
import { sessionIdSchema, uploadIdSchema } from '@cupboard/protocol/upload';
import { CountingSemaphore } from '@cupboard/shared/concurrency';
import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { eq, is, isNotNull, sql } from 'drizzle-orm';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { SQLiteSelectBase } from 'drizzle-orm/sqlite-core';
import { StatusCodes } from 'http-status-codes';
import { decodeJwt } from 'jose';
import {
	beforeEach,
	describe,
	expect,
	it,
	type MockInstance,
	onTestFinished,
	vi
} from 'vitest';
import { z } from 'zod';

import {
	deliverAlarms,
	ignoreAlarmDeliveries
} from '../alarm-fence.test-support.ts';
import { PushCredentialIssuer } from '../blob/push-credential.ts';
import { resumeTenant } from '../control/tenant-registry.ts';
import * as d1Schema from '../db/d1-schema.ts';
import { D1StatementFault } from '../db/d1-statement-fault.test-support.ts';
import { rootIncarnationSchema } from '../db/root-incarnation.ts';
import * as schema from '../db/schema.ts';
import {
	d1AccountThrottleMessage,
	d1QueueOverloadMessage
} from '../db/transient.test-support.ts';
import {
	CommitSessionGrantsUnavailableError,
	ObjectIncarnationReservationContendedError,
	PublicationExpiryPendingError,
	PublicationPushExpiredError,
	PublicationRecoveryExpiredError,
	PublicationResendRequiredError,
	PublicationStagingDeletePendingError,
	PublicationStateChangedError,
	SharedFactsUnavailableError,
	SubrequestTimeoutError
} from '../errors.ts';
import { narObjectKey, r2ObjectKeySchema } from '../http/http.ts';
import { defaultCommitEntryCreditBudget } from '../policy/commit-credit.ts';
import { fixtureTenant } from '../routing/tenant-routing.test-support.ts';
import {
	asOneInvocation,
	authorisedFetch,
	closeSessionAndWait,
	collectVerificationPasses,
	type CommitConversation,
	commitCreditAccept,
	commitPath,
	commitUpload,
	CommitVerdictError,
	currentNarObjectKey,
	currentServer,
	defaultCache,
	deletePath,
	deployedSubrequestAllowance,
	garbageCollectionOf,
	initialise,
	namedCache,
	nixSha256Hash,
	openCommitSession,
	putNarBytes,
	recordClaimedVerification,
	removeRoot,
	resetTestServer,
	resolvedCache,
	restartTestServers,
	seedBlobStates,
	suspendTenant,
	syntheticNarHash,
	syntheticStorePathHash,
	testPushId,
	testPushIdFor,
	uploadMetadata,
	uploadPathNegotiation,
	uploadStateOf,
	verifiableNar,
	verificationOf,
	verifyCurrentTenant,
	withoutAlarmArming
} from '../test-support.ts';
import { CupboardServer as TestCupboardServer } from '../test-worker.ts';

import { AttestationsService } from './attestations-service.ts';
import {
	CommitPipelineService,
	verifyBackstopDelayMs,
	verifyBackstopKey
} from './commit-pipeline-service.ts';
import { CommitReuseGrantsService } from './commit-reuse-grants-service.ts';
import { DeletionQueueService } from './deletion-queue-service.ts';
import { NarInfoObjectsService } from './narinfo-objects-service.ts';
import {
	publicationFailureJson,
	PublicationStore
} from './publication-store.ts';
import { ReconcileQueueService } from './reconcile-queue-service.ts';
import { ReservationCharges } from './reservation-charges.ts';
import { type CupboardServer } from './server.ts';
import { UploadStateService } from './upload-state-service.ts';
import { UploadsService } from './uploads-service.ts';
import { VerificationService } from './verification-service.ts';
import { WorkSequenceService } from './work-sequence-service.ts';

it.each(
	[false, true].flatMap((accepted) =>
		['/uploads/credential', '/cache/new-cache/uploads/credential'].map(
			(path) => ({ accepted, path })
		)
	)
)(
	'selects publication credential scope over HTTP at $path with accepted=$accepted',
	async ({ accepted, path }) => {
		await resetTestServer();
		const token = await initialise();
		const before = await snapshot();
		const response = await authorisedFetch(path, token, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				...(accepted && { [acceptCapabilitiesHeader]: publicationCapability })
			},
			body: '{}'
		});
		const credential = pushCredentialSchema.parse(await response.json());
		const claims = decodeJwt(
			new TextDecoder()
				.decode(Uint8Array.fromBase64(credential.sessionToken))
				.slice('jwt/'.length)
		);
		expect({
			status: response.status,
			capability: response.headers.get(uploadCapabilitiesHeader) ?? undefined,
			paths: claims.paths,
			state: await snapshot()
		}).toStrictEqual({
			status: 200,
			capability: accepted ? publicationCapability : undefined,
			paths: {
				prefixPaths: [
					`staging/${credential.pushId}/`,
					...(accepted
						? [`staging-v2/${fixtureTenant}/${credential.pushId}/`]
						: [])
				],
				objectPaths: []
			},
			state: before
		});
	}
);

const stringMatcher: unknown = expect.any(String);
const grantsFailureMatcher: unknown = expect.any(
	CommitSessionGrantsUnavailableError
);
const publicationSession = `${publicationCapability},${publicationRefusalReasonsCapability}`;

const planCostSchema = z.object({
	route: z.string(),
	d1Calls: z.number(),
	r2Head: z.number()
});

const planRefusalSchema = z.object({
	defined: z.boolean(),
	code: z.string(),
	status: z.number(),
	data: z.object({ maxPaths: z.number() })
});

async function snapshot() {
	return runInDurableObject(currentServer(), (instance) =>
		Promise.resolve({
			caches: instance.context.db.select().from(schema.cacheIdentities).all(),
			pending: instance.context.db.select().from(schema.pendingUploads).all(),
			operations: instance.context.db
				.select()
				.from(schema.publicationOperations)
				.all(),
			roots: instance.context.db.select().from(schema.retentionRoots).all()
		})
	);
}

it('prunes terminal records only after their cleanup margin and retains active records', async () => {
	await resetTestServer();
	await initialise();
	const rows = await runInDurableObject(currentServer(), (instance) => {
		const now = new Date().toISOString();
		const cache = instance.context.db
			.select()
			.from(schema.cacheIdentities)
			.get();
		if (cache === undefined) {
			throw new Error('Expected the default cache');
		}
		const records = [
			{ character: 'a', state: 'accepted', pruneAfter: now },
			{ character: 'b', state: 'servable', pruneAfter: now },
			{ character: 'c', state: 'failed', pruneAfter: now },
			{ character: 'd', state: 'expired', pruneAfter: now },
			{
				character: 'e',
				state: 'expired',
				pruneAfter: new Date(Date.now() + 1).toISOString()
			}
		] as const;
		for (const record of records) {
			instance.context.db
				.insert(schema.publicationOperations)
				.values({
					id: uploadIdSchema.parse(record.character.repeat(64)),
					cacheId: cache.id,
					cacheGeneration: cache.generation,
					pushId: testPushId,
					canonicalJson: '[]',
					acceptedAt: now,
					pushExpiresAt: now,
					recoveryDeadline: now,
					pruneAfter: record.pruneAfter,
					graceDecisionJson: '{"reportsGrace":true}',
					state: record.state
				})
				.run();
		}
		new PublicationStore(instance.context).prune(now);
		return Promise.resolve(
			instance.context.db
				.select({
					id: schema.publicationOperations.id,
					state: schema.publicationOperations.state
				})
				.from(schema.publicationOperations)
				.orderBy(schema.publicationOperations.id)
				.all()
		);
	});
	expect(rows).toStrictEqual([
		{ id: 'a'.repeat(64), state: 'accepted' },
		{ id: 'e'.repeat(64), state: 'expired' }
	]);
});

describe('publication planning', () => {
	beforeEach(resetTestServer);
	it.each(['/uploads/plan', '/cache/new-cache/uploads/plan'])(
		'does not persist publication state for %s',
		async (path) => {
			const token = await initialise();
			const before = await snapshot();
			const metadata = uploadPathNegotiation(uploadMetadata({ fileSize: 1 }));
			const response = await authorisedFetch(path, token, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					pushId: testPushId,
					paths: [metadata],
					attachRoot: { name: 'run', retention: { kind: 'inherit' } }
				})
			});
			expect(response.status, await response.clone().text()).toBe(200);
			const result = uploadPlanResponseSchema.parse(await response.json());
			expect(result.uploads.map((entry) => entry.action)).toStrictEqual([
				'upload'
			]);
			expect(await snapshot()).toStrictEqual(before);
		}
	);

	it('plans a full page of committed paths with distinct NARs under the Free slice', async () => {
		const token = await initialise();
		const paths = Array.from({ length: uploadPlanMaxPaths }, (_unused, index) =>
			uploadPathNegotiation(
				uploadMetadata({
					fileSize: 1,
					storePathHash: syntheticStorePathHash(index + 1),
					narHash: syntheticNarHash(index + 1),
					name: `full-${String(index)}`
				})
			)
		);
		await runInDurableObject(currentServer(), (instance) => {
			const cacheId = resolvedCache(instance.context).id;
			for (const path of paths) {
				instance.context.db
					.insert(schema.narInfos)
					.values({
						cacheId,
						storePathHash: path.storePathHash,
						storePath: path.storePath,
						narHash: path.narHash,
						narSize: path.narSize,
						referencesJson: '[]',
						createdAt: isoTimestamp(new Date())
					})
					.run();
			}
		});
		const d1 = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
		for (const path of paths) {
			await d1
				.insert(d1Schema.blobReference)
				.values({
					tenant: fixtureTenant,
					cacheKind: 'default',
					storePathHash: path.storePathHash,
					generation: narInfoGenerationSchema.parse(0),
					narHash: path.narHash,
					cacheGeneration: cacheGenerationSchema.parse(1)
				})
				.run();
		}
		await seedBlobStates(paths.map((path) => path.narHash));
		const allowance = await deployedSubrequestAllowance();
		const capture = startCapture();
		let response: Response;
		try {
			response = await authorisedFetch('/uploads/plan', token, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ pushId: testPushId, paths })
			});
		} finally {
			capture.stop();
		}
		const costs = capture.logs
			.filter((entry) => entry.message === 'request finished')
			.map((entry) => planCostSchema.parse(entry.properties));
		const planned = uploadPlanResponseSchema.parse(await response.json());

		expect({
			allowance,
			status: response.status,
			r2Heads: costs.map((cost) => cost.r2Head),
			actions: planned.uploads.map((decision) => decision.action)
		}).toStrictEqual({
			allowance: workersInvocationAllowances.free.subrequests,
			status: StatusCodes.OK,
			r2Heads: [uploadPlanMaxPaths],
			// The canonical NAR objects are absent, so every path needs an upload.
			actions: paths.map(() => 'upload')
		});
	});

	it('refuses a plan with more paths than one page before reading storage', async () => {
		const token = await initialise();
		const before = await snapshot();
		const metadata = uploadPathNegotiation(uploadMetadata({ fileSize: 1 }));
		const capture = startCapture();
		let response: Response;
		try {
			response = await authorisedFetch('/uploads/plan', token, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					pushId: testPushId,
					paths: Array.from({ length: uploadPlanMaxPaths + 1 }, () => metadata)
				})
			});
		} finally {
			capture.stop();
		}
		const costs = capture.logs
			.filter((entry) => entry.message === 'request finished')
			.map((entry) => planCostSchema.parse(entry.properties));
		expect({
			status: response.status,
			limit: response.headers.get(uploadRequestMaxPathsHeader),
			body: planRefusalSchema.parse(await response.json()),
			costs,
			state: await snapshot()
		}).toStrictEqual({
			status: StatusCodes.REQUEST_TOO_LONG,
			limit: String(uploadPlanMaxPaths),
			body: {
				defined: true,
				code: uploadRequestLimitErrorCode,
				status: StatusCodes.REQUEST_TOO_LONG,
				data: { maxPaths: uploadPlanMaxPaths }
			},
			costs: [{ route: '/uploads/plan', d1Calls: 0, r2Head: 0 }],
			state: before
		});
	});
});

it('accepts one durable operation when a complete publication is replayed', async () => {
	await resetTestServer();
	const token = await initialise();
	const metadata = uploadPathNegotiation(uploadMetadata({ fileSize: 1 }));
	const response = await authorisedFetch('/cache/lazy/uploads/plan', token, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ pushId: testPushId, paths: [metadata] })
	});
	const planned = uploadPlanResponseSchema.parse(await response.json());
	const first = planned.uploads[0];
	if (first === undefined) {
		throw new Error('Expected a planned entry');
	}
	const conversation = await openCommitSession(
		token,
		namedCache('lazy'),
		publicationSession
	);
	try {
		const request = {
			op: 'publish-batch' as const,
			pushId: testPushId,
			entries: [
				{
					operationId: first.operationId,
					cacheGeneration: planned.cacheGeneration,
					metadata
				}
			]
		};
		conversation.send(request);
		expect(await conversation.nextFrame()).toStrictEqual({
			ev: 'publication-accepted',
			uploadId: first.operationId
		});
		expect(await conversation.nextFrame()).toStrictEqual({
			ev: 'upload-required',
			uploadId: first.operationId
		});
		const accepted = await snapshot();
		conversation.send(request);
		expect(await conversation.nextFrame()).toStrictEqual({
			ev: 'publication-accepted',
			uploadId: first.operationId
		});
		expect(await conversation.nextFrame()).toStrictEqual({
			ev: 'upload-required',
			uploadId: first.operationId
		});
		expect(await snapshot()).toStrictEqual(accepted);
	} finally {
		conversation.socket.close();
	}
});

it('admits concurrent commits into the same lazily created generation', async () => {
	await resetTestServer();
	const token = await initialise();
	const metadata = uploadPathNegotiation(uploadMetadata({ fileSize: 1 }));
	const response = await authorisedFetch(
		'/cache/concurrent/uploads/plan',
		token,
		{
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ pushId: testPushId, paths: [metadata] })
		}
	);
	const plan = uploadPlanResponseSchema.parse(await response.json());
	const first = plan.uploads[0];
	if (first === undefined) {
		throw new Error('Expected a planned entry');
	}
	const request = {
		op: 'publish-batch' as const,
		pushId: testPushId,
		entries: [
			{
				operationId: first.operationId,
				cacheGeneration: plan.cacheGeneration,
				metadata
			}
		]
	};
	const conversations = await Promise.all(
		[0, 1].map(() =>
			openCommitSession(token, namedCache('concurrent'), publicationSession)
		)
	);
	try {
		for (const conversation of conversations) {
			conversation.send(request);
		}
		await Promise.all(
			conversations.map(async (conversation) => {
				expect(await conversation.nextFrame()).toStrictEqual({
					ev: 'publication-accepted',
					uploadId: first.operationId
				});
				expect(await conversation.nextFrame()).toStrictEqual({
					ev: 'upload-required',
					uploadId: first.operationId
				});
			})
		);
		const after = await snapshot();
		expect({
			operations: after.operations.map((row) => row.id),
			pending: after.pending.map((row) => row.id),
			caches: after.caches
				.filter((row) => row.name === 'concurrent')
				.map((row) => row.generation)
		}).toStrictEqual({
			operations: [first.operationId],
			pending: [first.operationId],
			caches: [plan.cacheGeneration]
		});
	} finally {
		for (const conversation of conversations) {
			conversation.socket.close();
		}
	}
});

it('refuses a plan after its cache is deleted and reports the next generation', async () => {
	await resetTestServer();
	const token = await initialise();
	const created = await authorisedFetch('/caches/recreated', token, {
		method: 'PUT',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ access: 'public', priority: 50 })
	});
	expect(created.status).toBe(200);
	const metadata = uploadPathNegotiation(uploadMetadata({ fileSize: 1 }));
	const body = JSON.stringify({ pushId: testPushId, paths: [metadata] });
	const response = await authorisedFetch(
		'/cache/recreated/uploads/plan',
		token,
		{ method: 'POST', headers: { 'content-type': 'application/json' }, body }
	);
	const plan = uploadPlanResponseSchema.parse(await response.json());
	const first = plan.uploads[0];
	if (first === undefined) {
		throw new Error('Expected a planned entry');
	}
	const removed = await authorisedFetch('/caches/recreated?force=true', token, {
		method: 'DELETE'
	});
	expect(removed.status).toBe(200);
	const conversation = await openCommitSession(
		token,
		namedCache('recreated'),
		publicationSession
	);
	try {
		conversation.send({
			op: 'publish-batch',
			pushId: testPushId,
			entries: [
				{
					operationId: first.operationId,
					cacheGeneration: plan.cacheGeneration,
					metadata
				}
			]
		});
		expect(refusalFacts(await conversation.nextFrame())).toStrictEqual({
			ev: 'publication-refused',
			uploadId: first.operationId,
			reason: 'generation-conflict',
			status: StatusCodes.CONFLICT,
			hasMessage: true
		});
		const replanned = await authorisedFetch(
			'/cache/recreated/uploads/plan',
			token,
			{ method: 'POST', headers: { 'content-type': 'application/json' }, body }
		);
		const next = uploadPlanResponseSchema.parse(await replanned.json());
		expect(next.cacheGeneration).toBe(plan.cacheGeneration + 1);
		const after = await snapshot();
		expect(after.operations).toStrictEqual([]);
	} finally {
		conversation.socket.close();
	}
});

it('replays a completed publication after pending cleanup and recovery expiry', async () => {
	await resetTestServer();
	const token = await initialise();
	const nar = await verifiableNar('publication-replay');
	const metadata = uploadMetadata({
		fileSize: nar.narBytes.byteLength,
		fileHash: nar.fileHash,
		narHash: nar.narHash,
		narSize: nar.narSize
	});
	await commitPath(token, metadata, nar);
	const response = await authorisedFetch('/uploads/plan', token, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			pushId: testPushId,
			paths: [uploadPathNegotiation(metadata)]
		})
	});
	const planned = uploadPlanResponseSchema.parse(await response.json());
	const first = planned.uploads[0];
	if (first === undefined) {
		throw new Error('Expected a planned entry');
	}
	expect(first.action).toBe('skip');
	const conversation = await openCommitSession(
		token,
		undefined,
		publicationSession
	);
	const request = {
		op: 'publish-batch' as const,
		pushId: testPushId,
		entries: [
			{
				operationId: first.operationId,
				cacheGeneration: planned.cacheGeneration,
				metadata: uploadPathNegotiation(metadata)
			}
		]
	};
	try {
		conversation.send(request);
		expect(await conversation.nextFrame()).toStrictEqual({
			ev: 'publication-accepted',
			uploadId: first.operationId
		});
		const outcome = await conversation.nextFrame();
		expect(outcome).toStrictEqual({
			ev: 'settled',
			uploadId: first.operationId,
			response: {
				status: 'already-present',
				storePathHash: metadata.storePathHash,
				narHash: metadata.narHash
			},
			grace: {}
		});
		await runInDurableObject(currentServer(), (instance) => {
			instance.context.db
				.update(schema.publicationOperations)
				.set({ recoveryDeadline: new Date(Date.now()).toISOString() })
				.where(eq(schema.publicationOperations.id, first.operationId))
				.run();
			return Promise.resolve();
		});
		const before = await snapshot();
		conversation.send(request);
		expect(await conversation.nextFrame()).toStrictEqual(outcome);
		expect(await snapshot()).toStrictEqual(before);
	} finally {
		conversation.socket.close();
	}
});

it.each(['skip', 'commit'] as const)(
	'requires bytes when the blob behind an advisory %s disappears',
	async (action) => {
		await resetTestServer();
		const token = await initialise();
		const nar = await verifiableNar(`publication-stale-${action}`);
		const metadata = uploadMetadata({
			fileSize: nar.narBytes.byteLength,
			fileHash: nar.fileHash,
			narHash: nar.narHash,
			narSize: nar.narSize
		});
		await commitPath(token, metadata, nar);
		const scope = action === 'skip' ? undefined : namedCache('reuse');
		const response = await authorisedFetch(
			action === 'skip' ? '/uploads/plan' : '/cache/reuse/uploads/plan',
			token,
			{
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					pushId: testPushId,
					paths: [uploadPathNegotiation(metadata)]
				})
			}
		);
		const plan = uploadPlanResponseSchema.parse(await response.json());
		const first = plan.uploads[0];
		if (first === undefined) {
			throw new Error('Expected a planned entry');
		}
		expect(first.action).toBe(action);
		await env.BLOBS.delete(await currentNarObjectKey(nar.narHash));
		const conversation = await openCommitSession(
			token,
			scope,
			publicationSession
		);
		try {
			conversation.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [
					{
						operationId: first.operationId,
						cacheGeneration: plan.cacheGeneration,
						metadata: uploadPathNegotiation(metadata)
					}
				]
			});
			expect(await conversation.nextFrame()).toStrictEqual({
				ev: 'publication-accepted',
				uploadId: first.operationId
			});
			expect(await conversation.nextFrame()).toStrictEqual({
				ev: 'upload-required',
				uploadId: first.operationId
			});
			const after = await snapshot();
			expect(
				after.operations.map((operation) => ({
					id: operation.id,
					state: operation.state
				}))
			).toStrictEqual([{ id: first.operationId, state: 'accepted' }]);
		} finally {
			conversation.socket.close();
		}
	}
);

it.each(
	['/uploads/plan', '/cache/empty/uploads/plan'].flatMap((path) =>
		[false, true].map((hasRoot) => ({ path, hasRoot }))
	)
)(
	'keeps an empty plan read-only at $path with root=$hasRoot',
	async ({ path, hasRoot }) => {
		await resetTestServer();
		const token = await initialise();
		if (path === '/uploads/plan') {
			const response = await authorisedFetch('/roots/run', token, {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					targets: [],
					retention: { kind: 'duration', seconds: 3600 }
				})
			});
			expect(response.status).toBe(200);
		}
		const before = await snapshot();
		const response = await authorisedFetch(path, token, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				pushId: testPushId,
				paths: [],
				...(hasRoot && {
					attachRoot: {
						name: 'run',
						retention: { kind: 'duration', seconds: 7200 }
					}
				})
			})
		});
		const planned = uploadPlanResponseSchema.parse(await response.json());
		expect({
			status: response.status,
			planned,
			state: await snapshot()
		}).toStrictEqual({
			status: 200,
			planned: {
				cacheGeneration: 1,
				pushExpiresAt: '2106-02-07T06:28:15.000Z',
				uploads: []
			},
			state: before
		});
	}
);

it('recovers a newly uploaded publication after disconnect and rejects changed inputs', async () => {
	vi.setSystemTime(vi.getRealSystemTime());
	await resetTestServer();
	const token = await initialise();
	const nar = await verifiableNar('publication-staged');
	const metadata = uploadMetadata({
		fileSize: nar.narBytes.byteLength,
		fileHash: nar.fileHash,
		narHash: nar.narHash,
		narSize: nar.narSize
	});
	const path = uploadPathNegotiation(metadata);
	const response = await authorisedFetch('/uploads/plan', token, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ pushId: testPushId, paths: [path] })
	});
	const planned = uploadPlanResponseSchema.parse(await response.json());
	const first = planned.uploads[0];
	if (first === undefined) {
		throw new Error('Expected a planned entry');
	}
	const entry = {
		operationId: first.operationId,
		cacheGeneration: planned.cacheGeneration,
		metadata: path,
		blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
	};
	await putNarBytes(first.r2Key, nar);
	const conversation = await openCommitSession(
		token,
		undefined,
		publicationSession
	);
	try {
		conversation.send({
			op: 'publish-batch',
			pushId: testPushId,
			entries: [entry]
		});
		expect(await conversation.nextFrame()).toStrictEqual({
			ev: 'publication-accepted',
			uploadId: first.operationId
		});
		expect(await conversation.nextFrame()).toStrictEqual({
			ev: 'deferred',
			uploadId: first.operationId,
			storePathHash: metadata.storePathHash,
			narHash: metadata.narHash,
			grace: {}
		});
	} finally {
		conversation.socket.close();
	}
	await commitUpload(token, first.operationId);
	const completed = await snapshot();
	expect(
		completed.operations.map((operation) => ({
			id: operation.id,
			state: operation.state
		}))
	).toStrictEqual([{ id: first.operationId, state: 'servable' }]);
	const reconnected = await openCommitSession(
		token,
		undefined,
		publicationSession
	);
	try {
		reconnected.send({
			op: 'subscribe-publication',
			pushId: testPushId,
			entries: [entry]
		});
		expect(await reconnected.nextFrame()).toStrictEqual({
			ev: 'settled',
			uploadId: first.operationId,
			response: {
				status: 'already-present',
				storePathHash: metadata.storePathHash,
				narHash: metadata.narHash
			},
			grace: {}
		});
		reconnected.send({
			op: 'publish-batch',
			pushId: testPushId,
			entries: [
				{ ...entry, blob: { ...entry.blob, fileSize: entry.blob.fileSize + 1 } }
			]
		});
		expect(refusalFacts(await reconnected.nextFrame())).toStrictEqual({
			ev: 'publication-refused',
			uploadId: first.operationId,
			reason: 'declaration-changed',
			status: StatusCodes.CONFLICT,
			hasMessage: true
		});
		reconnected.send({
			op: 'publish-batch',
			pushId: testPushId,
			entries: [{ ...entry, metadata: { ...path, narSize: path.narSize + 1 } }]
		});
		expect(refusalFacts(await reconnected.nextFrame())).toStrictEqual({
			ev: 'publication-refused',
			uploadId: first.operationId,
			reason: 'parameters-changed',
			status: 409,
			hasMessage: true
		});
		expect(await snapshot()).toStrictEqual(completed);
	} finally {
		reconnected.socket.close();
	}
});

it.each([-1, 0])(
	'refuses recovery at deadline offset %i, stops claims and cleans unfinished ownership',
	async (offset) => {
		await resetTestServer();
		ignoreAlarmsUntilTestFinishes();
		const token = await initialise();
		const metadata = uploadPathNegotiation(uploadMetadata({ fileSize: 1 }));
		const response = await authorisedFetch('/uploads/plan', token, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ pushId: testPushId, paths: [metadata] })
		});
		const plan = uploadPlanResponseSchema.parse(await response.json());
		const first = plan.uploads[0];
		if (first === undefined) {
			throw new Error('Expected a planned entry');
		}
		const entry = {
			operationId: first.operationId,
			cacheGeneration: plan.cacheGeneration,
			metadata
		};
		const conversation = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		try {
			conversation.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [entry]
			});
			expect(await conversation.nextFrame()).toStrictEqual({
				ev: 'publication-accepted',
				uploadId: first.operationId
			});
			expect(await conversation.nextFrame()).toStrictEqual({
				ev: 'upload-required',
				uploadId: first.operationId
			});
			await runInDurableObject(currentServer(), (instance) => {
				instance.context.db
					.update(schema.pendingUploads)
					.set({ verdict: 'pending' })
					.where(eq(schema.pendingUploads.id, first.operationId))
					.run();
				return Promise.resolve();
			});
			const active = await currentServer().claimVerificationBatch(
				10,
				1_000_000
			);
			expect(
				active.claims.map((claim) => ({
					id: claim.uploadId,
					deadline: claim.recoveryDeadline
				}))
			).toStrictEqual([
				{
					id: first.operationId,
					deadline: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
				}
			]);
			await runInDurableObject(currentServer(), (instance) => {
				const deadline = new Date(Date.now() + offset).toISOString();
				instance.context.db
					.update(schema.publicationOperations)
					.set({ recoveryDeadline: deadline })
					.where(eq(schema.publicationOperations.id, first.operationId))
					.run();
				instance.context.db
					.update(schema.pendingUploads)
					.set({ recoveryDeadline: deadline, verdict: 'pending' })
					.where(eq(schema.pendingUploads.id, first.operationId))
					.run();
				return Promise.resolve();
			});
			expect(
				await currentServer().reserveCanonicalWrite(
					active.owner,
					first.operationId
				)
			).toStrictEqual({ kind: 'revoked' });
			expect(
				await currentServer().recordVerifications(active.owner, [
					{ uploadId: first.operationId, verdict: { kind: 'missing' } }
				])
			).toBe(0);
			conversation.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [entry]
			});
			expect(refusalFacts(await conversation.nextFrame())).toStrictEqual({
				ev: 'publication-refused',
				uploadId: first.operationId,
				reason: 'recovery-expired',
				status: 503,
				hasMessage: true
			});
			const claims = await currentServer().claimVerificationBatch(
				10,
				1_000_000
			);
			expect(claims.claims).toStrictEqual([]);
			await currentServer().runVerification();
			const after = await snapshot();
			expect({
				pending: after.pending,
				operations: after.operations.map((operation) => ({
					id: operation.id,
					state: operation.state
				}))
			}).toStrictEqual({
				pending: [],
				operations: [{ id: first.operationId, state: 'expired' }]
			});
		} finally {
			conversation.socket.close();
		}
	}
);

async function plannedEntries(
	token: string,
	planPath: string,
	paths: readonly UploadPathNegotiation[],
	attachRoot?: PublicationEntry['attachRoot'],
	pushId = testPushId
): Promise<PublicationEntry[]> {
	const response = await authorisedFetch(planPath, token, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ pushId, paths, attachRoot })
	});
	const plan = uploadPlanResponseSchema.parse(await response.json());
	return paths.map((metadata, index) => {
		const planned = plan.uploads[index];
		if (planned === undefined) {
			throw new Error('Expected a planned entry for every path');
		}
		return {
			operationId: planned.operationId,
			cacheGeneration: plan.cacheGeneration,
			metadata,
			...(attachRoot !== undefined && { attachRoot })
		};
	});
}

function distinctPath(character: string): UploadPathNegotiation {
	return uploadPathNegotiation(
		uploadMetadata({
			fileSize: 1,
			name: `publication-${character}`,
			storePathHash: character.repeat(32),
			narHash: nixSha256Hash(character)
		})
	);
}

/**
A point where code inside the Durable Object stops until the test releases it.
A promise continues in the I/O context that resolves it, and the test cannot
use the object's I/O context. The test therefore waits inside the object
through `runInDurableObject`, whose result returns in the test's context.
*/
class DurableObjectPause {
	private isReached = false;
	private isReleased = false;
	private onReached: (() => void) | undefined;
	private onReleased: (() => void) | undefined;

	// Called inside the Durable Object.
	async stop(): Promise<void> {
		this.isReached = true;
		this.onReached?.();
		if (this.isReleased) {
			return;
		}
		const { promise, resolve } = Promise.withResolvers<undefined>();
		this.onReleased = () => {
			resolve(undefined);
		};
		await promise;
	}

	reached(): Promise<void> {
		return runInDurableObject(currentServer(), async () => {
			if (this.isReached) {
				return;
			}
			const { promise, resolve } = Promise.withResolvers<undefined>();
			this.onReached = () => {
				resolve(undefined);
			};
			await promise;
		});
	}

	release(): Promise<void> {
		this.isReleased = true;
		return runInDurableObject(currentServer(), () => {
			this.onReleased?.();
			return Promise.resolve();
		});
	}
}

/**
Records, for each call that `around` wraps, whether a critical section was
running, and stops the first call made outside one until the test releases
it. A call made inside a critical section is not stopped, because the test
could not reach the object while the input gate is closed.
*/
class GateProbe {
	private running = 0;
	private passed = 0;
	private isStopped = false;
	readonly #skipped: number;
	readonly calls: boolean[] = [];
	readonly pause = new DurableObjectPause();

	// The probe lets `skipped` calls made outside a critical section run before
	// it stops one.
	constructor(skipped = 0) {
		this.#skipped = skipped;
	}

	// Called inside the Durable Object.
	watch(context: CupboardServer['context']) {
		const enter = context.criticalSection.bind(context);
		return vi.spyOn(context, 'criticalSection').mockImplementation((run) =>
			enter(async () => {
				this.running += 1;
				try {
					return await run();
				} finally {
					this.running -= 1;
				}
			})
		);
	}

	// Called inside the Durable Object.
	async around<T>(call: () => Promise<T>): Promise<T> {
		const isInGate = this.running > 0;
		this.calls.push(isInGate);
		if (isInGate || this.isStopped) {
			return call();
		}
		if (this.passed < this.#skipped) {
			this.passed += 1;
			return call();
		}
		this.isStopped = true;
		await this.pause.stop();
		return call();
	}

	// Resolves with `stopped` when the probe stops a call, and with `finished`
	// when `work` ends first.
	async first(work: Promise<unknown>): Promise<'stopped' | 'finished'> {
		const stopped = async () => {
			await this.pause.reached();
			return 'stopped' as const;
		};
		const finished = async () => {
			await work;
			return 'finished' as const;
		};
		return Promise.race([stopped(), finished()]);
	}
}

// Passes every D1 read of one reference edge through `probe`. The commit
// pipeline reads the edge with this statement to decide whether a commit of a
// reservation was charged. Called inside the Durable Object.
function probeEdgeReads(
	probe: GateProbe,
	context: CupboardServer['context']
): MockInstance {
	const database = context.env.CUPBOARD_DB;
	const prepare = database.prepare.bind(database);
	return vi.spyOn(database, 'prepare').mockImplementation((query) => {
		const statement = prepare(query);
		if (!query.startsWith('select "nar_hash" from "blob_ref_storage"')) {
			return statement;
		}
		const bind = statement.bind.bind(statement);
		return Object.assign(statement, {
			bind: (...values: unknown[]) => {
				const bound = bind(...values);
				const raw = bound.raw.bind(bound);
				return Object.assign(bound, {
					raw: () => probe.around(() => raw())
				});
			}
		});
	});
}

// Every alarm expires up to 25 accepted publications whose recovery deadline has
// passed, unless expiry is waiting to retry, and then runs at most one due
// maintenance pass. Those passes include the verdict drain, which processes
// exhausted uploads, and garbage collection, which removes due replacement
// cleanups. A test needs this when it makes such work due and expects its own
// pass or request to do it. Any await between making the work due and that
// call's decision lets an alarm in: a round trip to the object, or a D1 read,
// R2 read or queue send inside the call. The alarm's pass then takes the work
// first.
//
// Call this after `resetTestServer` and before the test creates any upload or
// publication. Configuring a new object arms no alarm, so no alarm handler can
// be running yet.
function ignoreAlarmsUntilTestFinishes(): void {
	const id = currentServer().id;
	ignoreAlarmDeliveries(id);
	onTestFinished(() => {
		deliverAlarms(id);
	});
}

// Spies on both ways into publication expiry. A replay expires one operation
// through `expireOperation`, and the alarm and claiming passes start an expiry
// run through `expirePublications`. When a request expires an operation and no
// run started, the request did the expiry.
//
// The spies are on the prototype, so they also record calls from other
// objects in the isolate, whose alarms still run. `calls` counts only the
// calls made by the current object's verification service.
class ExpiryWatch {
	private readonly operations = vi.spyOn(
		VerificationService.prototype,
		'expireOperation'
	);
	private readonly runs = vi.spyOn(
		VerificationService.prototype,
		'expirePublications'
	);

	calls() {
		return runInDurableObject(currentServer(), (instance) => {
			const service = verificationOf(instance);
			const { calls, contexts } = this.operations.mock;
			return Promise.resolve({
				operations: calls
					.filter((_, index) => contexts[index] === service)
					.map(([, id]) => id),
				runs: this.runs.mock.contexts.filter((context) => context === service)
					.length
			});
		});
	}

	restore(): void {
		this.operations.mockRestore();
		this.runs.mockRestore();
	}
}

function refusalFacts(frame: CommitSessionFrame) {
	if (frame.ev !== 'publication-refused') {
		return frame;
	}
	const { message, ...facts } = frame;
	return { ...facts, hasMessage: message.length > 0 };
}

class GrantStorageFault extends Error {}

// The v0.0.47 to v0.0.49 releases accept these capabilities.
const releasedPublication = `${commitCreditAccept},${publicationCapability}`;
const creditedPublication = `${releasedPublication},${publicationRefusalReasonsCapability}`;
const openingGrant = Math.floor(defaultCommitEntryCreditBudget / 2);

describe('publication commit credit', () => {
	beforeEach(resetTestServer);

	it('replays accepted publications on subscribe without charging credit or starting commits', async () => {
		const token = await initialise();
		const [uncommitted, committed] = await plannedEntries(
			token,
			'/uploads/plan',
			[distinctPath('1'), distinctPath('2')]
		);
		if (uncommitted === undefined || committed === undefined) {
			throw new Error('Expected two planned entries');
		}
		const session = await openCommitSession(
			token,
			defaultCache(),
			creditedPublication
		);
		let frames: unknown[];
		let before: Awaited<ReturnType<typeof snapshot>>;
		try {
			for (const entry of [uncommitted, committed]) {
				session.send({
					op: 'publish-batch',
					pushId: testPushId,
					entries: [entry]
				});
				expect([
					await session.nextFrame(),
					await session.nextFrame()
				]).toStrictEqual([
					{ ev: 'publication-accepted', uploadId: entry.operationId },
					{ ev: 'upload-required', uploadId: entry.operationId }
				]);
			}
			await runInDurableObject(currentServer(), (instance) => {
				instance.context.db
					.update(schema.pendingUploads)
					.set({ verdict: 'pending' })
					.where(eq(schema.pendingUploads.id, committed.operationId))
					.run();
				return Promise.resolve();
			});
			before = await snapshot();
			session.send({
				op: 'subscribe-publication',
				pushId: testPushId,
				entries: [uncommitted, committed]
			});
			frames = [
				refusalFacts(await session.nextFrame()),
				refusalFacts(await session.nextFrame())
			];
		} finally {
			await closeSessionAndWait(session.socket);
		}
		const after = await snapshot();
		const next = await openCommitSession(
			token,
			defaultCache(),
			creditedPublication
		);
		await closeSessionAndWait(next.socket);
		expect({
			frames,
			pending: after.pending.map((row) => ({
				id: row.id,
				verdict: row.verdict
			})),
			operations: after.operations,
			capabilities: next.capabilities
		}).toStrictEqual({
			frames: [
				{
					ev: 'publication-refused',
					uploadId: uncommitted.operationId,
					reason: 'resend',
					status: StatusCodes.SERVICE_UNAVAILABLE,
					hasMessage: true
				},
				{
					ev: 'deferred',
					uploadId: committed.operationId,
					storePathHash: committed.metadata.storePathHash,
					narHash: committed.metadata.narHash,
					grace: {}
				}
			],
			pending: before.pending.map((row) => ({
				id: row.id,
				verdict: row.verdict
			})),
			operations: before.operations,
			capabilities: commitCapabilitiesValueWithCredit(openingGrant)
		});
	});

	it("admits a released client's subscription to an operation whose commit has not started", async () => {
		vi.setSystemTime(vi.getRealSystemTime());
		const token = await initialise();
		const nar = await verifiableNar('publication-released-subscription');
		const [planned] = await plannedEntries(token, '/uploads/plan', [
			uploadPathNegotiation(
				uploadMetadata({
					fileSize: nar.narBytes.byteLength,
					fileHash: nar.fileHash,
					narHash: nar.narHash,
					narSize: nar.narSize
				})
			)
		]);
		if (planned === undefined) {
			throw new Error('Expected a planned entry');
		}
		const entry = {
			...planned,
			blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
		};
		const first = await openCommitSession(
			token,
			defaultCache(),
			releasedPublication
		);
		try {
			first.send({ op: 'publish-batch', pushId: testPushId, entries: [entry] });
			expect([await first.nextFrame(), await first.nextFrame()]).toStrictEqual([
				{ ev: 'publication-accepted', uploadId: entry.operationId },
				{ ev: 'upload-required', uploadId: entry.operationId }
			]);
		} finally {
			await closeSessionAndWait(first.socket);
		}
		// The bytes arrive, and the connection drops before the client sends the
		// entry again.
		await putNarBytes(
			publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
			nar
		);
		const admission = new DurableObjectPause();
		const admit = vi
			.spyOn(UploadsService.prototype, 'admitPublication')
			.mockImplementationOnce(async function (
				this: UploadsService,
				...arguments_
			) {
				admit.mockRestore();
				await admission.stop();
				return this.admitPublication(...arguments_);
			});
		const reconnected = await openCommitSession(
			token,
			defaultCache(),
			releasedPublication
		);
		try {
			reconnected.send({
				op: 'subscribe-publication',
				pushId: testPushId,
				entries: [entry]
			});
			const firstFrame = reconnected.nextFrame();
			const answered = async () => refusalFacts(await firstFrame);
			const isAdmitted = async () => {
				await admission.reached();
				return true;
			};
			expect(await Promise.race([isAdmitted(), answered()])).toBe(true);
			// Admission takes one entry of the tenant's credit while it runs.
			const during = await openCommitSession(
				token,
				defaultCache(),
				creditedPublication
			);
			await closeSessionAndWait(during.socket);
			await admission.release();
			expect([await firstFrame, await reconnected.nextFrame()]).toStrictEqual([
				{ ev: 'publication-accepted', uploadId: entry.operationId },
				{
					ev: 'deferred',
					uploadId: entry.operationId,
					storePathHash: entry.metadata.storePathHash,
					narHash: entry.metadata.narHash,
					grace: {}
				}
			]);
			await recordClaimedVerification(entry.operationId, {
				ok: true,
				fileHash: nar.fileHash,
				fileSize: nar.narBytes.byteLength
			});
			const verdict = await reconnected.nextFrame();
			const after = await openCommitSession(
				token,
				defaultCache(),
				creditedPublication
			);
			await closeSessionAndWait(after.socket);
			const { operations } = await snapshot();
			expect({
				verdict,
				during: during.capabilities,
				after: after.capabilities,
				states: operations.map((operation) => operation.state)
			}).toStrictEqual({
				verdict: {
					ev: 'verdict',
					uploadId: entry.operationId,
					status: 'servable',
					grace: {}
				},
				during: commitCapabilitiesValueWithCredit(
					Math.floor((defaultCommitEntryCreditBudget - openingGrant - 1) / 2)
				),
				after: commitCapabilitiesValueWithCredit(
					Math.floor((defaultCommitEntryCreditBudget - openingGrant) / 2)
				),
				states: ['servable']
			});
		} finally {
			admit.mockRestore();
			await admission.release();
			await closeSessionAndWait(reconnected.socket);
		}
	});

	it("admits the entries of a released client's subscription concurrently", async () => {
		vi.setSystemTime(vi.getRealSystemTime());
		const token = await initialise();
		const entries = await plannedEntries(token, '/uploads/plan', [
			distinctPath('m'),
			distinctPath('n')
		]);
		const first = await openCommitSession(
			token,
			defaultCache(),
			releasedPublication
		);
		try {
			first.send({ op: 'publish-batch', pushId: testPushId, entries });
			for (let frame = 0; frame < 2 * entries.length; frame += 1) {
				await first.nextFrame();
			}
		} finally {
			await closeSessionAndWait(first.socket);
		}
		// The client reconnects before it uploads any bytes.
		const acquire = vi.spyOn(CountingSemaphore.prototype, 'acquire');
		const acquiredAtAdmission: number[] = [];
		const admission = vi
			.spyOn(UploadsService.prototype, 'admitPublication')
			.mockImplementation(function (this: UploadsService, ...arguments_) {
				acquiredAtAdmission.push(acquire.mock.calls.length);
				admission.mockRestore();
				return this.admitPublication(...arguments_);
			});
		const reconnected = await openCommitSession(
			token,
			defaultCache(),
			releasedPublication
		);
		try {
			reconnected.send({
				op: 'subscribe-publication',
				pushId: testPushId,
				entries
			});
			const frames: CommitSessionFrame[] = [];
			for (let frame = 0; frame < 2 * entries.length; frame += 1) {
				frames.push(await reconnected.nextFrame());
			}
			expect({
				acquiredAtAdmission,
				frames: entries.map((entry) =>
					frames.filter(
						(frame) =>
							'uploadId' in frame && frame.uploadId === entry.operationId
					)
				)
			}).toStrictEqual({
				acquiredAtAdmission: [entries.length],
				frames: entries.map((entry) => [
					{ ev: 'publication-accepted', uploadId: entry.operationId },
					{ ev: 'upload-required', uploadId: entry.operationId }
				])
			});
		} finally {
			admission.mockRestore();
			acquire.mockRestore();
			await closeSessionAndWait(reconnected.socket);
		}
	});

	it("admits a released client's subscription when the tenant has no unallocated credit", async () => {
		const token = await initialise();
		const [entry] = await plannedEntries(token, '/uploads/plan', [
			distinctPath('r')
		]);
		if (entry === undefined) {
			throw new Error('Expected a planned entry');
		}
		const first = await openCommitSession(
			token,
			defaultCache(),
			releasedPublication
		);
		try {
			first.send({ op: 'publish-batch', pushId: testPushId, entries: [entry] });
			await first.nextFrame();
			await first.nextFrame();
		} finally {
			await closeSessionAndWait(first.socket);
		}
		const before = await snapshot();
		// Another session has the tenant's whole credit budget.
		const holder = await openCommitSession(
			token,
			defaultCache(),
			creditedPublication
		);
		holder.send({
			op: 'request-credit',
			entries: defaultCommitEntryCreditBudget
		});
		const grants = [];
		for (
			let remaining = defaultCommitEntryCreditBudget;
			remaining > 0;
			remaining -= commitBatchMaxEntries
		) {
			grants.push(await holder.nextFrame());
		}
		const reconnected = await openCommitSession(
			token,
			defaultCache(),
			releasedPublication
		);
		try {
			reconnected.send({
				op: 'subscribe-publication',
				pushId: testPushId,
				entries: [entry]
			});
			const answer = [
				refusalFacts(await reconnected.nextFrame()),
				refusalFacts(await reconnected.nextFrame())
			];
			expect({ grants, answer, state: await snapshot() }).toStrictEqual({
				grants: [
					{ ev: 'credit', grant: commitBatchMaxEntries },
					{ ev: 'credit', grant: commitBatchMaxEntries }
				],
				answer: [
					{ ev: 'publication-accepted', uploadId: entry.operationId },
					{ ev: 'upload-required', uploadId: entry.operationId }
				],
				state: before
			});
		} finally {
			await closeSessionAndWait(reconnected.socket);
			await closeSessionAndWait(holder.socket);
		}
	});

	it.each(
		(['publish-batch', 'subscribe-publication'] as const).flatMap((op) => [
			{
				op,
				capabilities: releasedPublication,
				declaration: 'invalid-publication',
				parameters: 'invalid-publication'
			},
			{
				op,
				capabilities: creditedPublication,
				declaration: 'declaration-changed',
				parameters: 'parameters-changed'
			}
		])
	)(
		'refuses changed publication inputs in $op with $declaration and $parameters for a session that accepts $capabilities',
		async ({ op, capabilities, declaration, parameters }) => {
			vi.setSystemTime(vi.getRealSystemTime());
			const token = await initialise();
			const { entry, pushId } = await completedPublication(
				token,
				'publication-changed-inputs'
			);
			const { blob } = entry;
			const session = await openCommitSession(
				token,
				defaultCache(),
				capabilities
			);
			const answers = [];
			try {
				for (const changed of [
					{ ...entry, blob: { ...blob, fileSize: blob.fileSize + 1 } },
					{
						...entry,
						metadata: {
							...entry.metadata,
							narSize: entry.metadata.narSize + 1
						}
					}
				]) {
					session.send({ op, pushId, entries: [changed] });
					answers.push(refusalFacts(await session.nextFrame()));
				}
			} finally {
				await closeSessionAndWait(session.socket);
			}
			expect(answers).toStrictEqual(
				[declaration, parameters].map((reason) => ({
					ev: 'publication-refused',
					uploadId: entry.operationId,
					reason,
					status: StatusCodes.CONFLICT,
					hasMessage: true
				}))
			);
		}
	);

	it.each([
		{ capabilities: releasedPublication, isReleased: true },
		{ capabilities: creditedPublication, isReleased: false }
	])(
		'answers a subscription to a completed operation whose path is gone for a session that accepts $capabilities',
		async ({ capabilities, isReleased }) => {
			vi.setSystemTime(vi.getRealSystemTime());
			const token = await initialise();
			const { entry, pushId } = await completedPublication(
				token,
				'publication-subscribed-path-gone'
			);
			await deletePath(token, entry.metadata.storePathHash);
			const session = await openCommitSession(
				token,
				defaultCache(),
				capabilities
			);
			const capture = startCapture();
			const answers = [];
			try {
				session.send({ op: 'subscribe-publication', pushId, entries: [entry] });
				answers.push(refusalFacts(await session.nextFrame()));
				if (isReleased) {
					answers.push(refusalFacts(await session.nextFrame()));
				}
			} finally {
				await closeSessionAndWait(session.socket);
				capture.stop();
			}
			// A released session never receives `resend`. The server repairs the
			// operation, which needs the bytes again. The resend request is a normal
			// step of a reconnect, so the server logs no warning.
			expect({ answers, logged: atWarningOrAbove(capture.logs) }).toStrictEqual(
				{
					answers: isReleased
						? [
								{ ev: 'publication-accepted', uploadId: entry.operationId },
								{ ev: 'upload-required', uploadId: entry.operationId }
							]
						: [
								{
									ev: 'publication-refused',
									uploadId: entry.operationId,
									reason: 'resend',
									status: StatusCodes.SERVICE_UNAVAILABLE,
									hasMessage: true
								}
							],
					logged: []
				}
			);
		}
	);

	it.each(['commit', 'commit-batch'] as const)(
		"answers each entry of a %s message whose cache does not exist, and leaves the session's credit equal to the client's count",
		async (op) => {
			const token = await initialise();
			const commits = (op === 'commit' ? ['1'] : ['1', '2', '3']).map(
				(character) => ({
					uploadId: uploadIdSchema.parse(`missing-${character}`),
					storePathHash: distinctPath(character).storePathHash,
					narHash: nixSha256Hash(character)
				})
			);
			const [first] = commits;
			if (first === undefined) {
				throw new Error('Expected a commit');
			}
			const session = await openCommitSession(
				token,
				namedCache('absent'),
				creditedPublication
			);
			const answers: unknown[] = [];
			let capabilities: string | null;
			try {
				session.send(
					op === 'commit' ? { op, uploadId: first.uploadId } : { op, commits }
				);
				for (const _commit of commits) {
					const answer = await session.nextFrame();
					answers.push(
						answer.ev === 'error'
							? {
									ev: answer.ev,
									uploadId: answer.uploadId,
									status: answer.status
								}
							: answer
					);
				}
				// The client spent credit on the message. Another session opens while
				// this session still has unspent credit.
				const next = await openCommitSession(
					token,
					defaultCache(),
					creditedPublication
				);
				capabilities = next.capabilities;
				await closeSessionAndWait(next.socket);
			} finally {
				await closeSessionAndWait(session.socket);
			}
			expect({ answers, capabilities }).toStrictEqual({
				answers: commits.map(({ uploadId }) => ({
					ev: 'error',
					uploadId,
					status: StatusCodes.NOT_FOUND
				})),
				capabilities: commitCapabilitiesValueWithCredit(
					Math.floor(
						(defaultCommitEntryCreditBudget - (openingGrant - commits.length)) /
							2
					)
				)
			});
		}
	);

	it.each(['publish-batch', 'subscribe-publication'] as const)(
		"refuses every entry of a %s message whose grants cannot be read, and leaves the session's credit equal to the client's count",
		async (op) => {
			const token = await initialise();
			const entries = await plannedEntries(token, '/uploads/plan', [
				distinctPath('1'),
				distinctPath('2')
			]);
			const session = await openCommitSession(
				token,
				defaultCache(),
				creditedPublication
			);
			const read = vi
				.spyOn(CommitReuseGrantsService.prototype, 'read')
				.mockRejectedValueOnce(new GrantStorageFault());
			const capture = startCapture();
			const refused: unknown[] = [];
			const resent: unknown[] = [];
			let capabilities: string | null;
			try {
				session.send({ op, pushId: testPushId, entries });
				for (const _entry of entries) {
					refused.push(refusalFacts(await session.nextFrame()));
				}
				// The client spent credit on a publish-batch message. Another session
				// opens while this session still has unspent credit.
				const next = await openCommitSession(
					token,
					defaultCache(),
					creditedPublication
				);
				capabilities = next.capabilities;
				await closeSessionAndWait(next.socket);
				session.send({ op, pushId: testPushId, entries });
				const answers =
					op === 'publish-batch' ? [...entries, ...entries] : entries;
				for (const _answer of answers) {
					resent.push(refusalFacts(await session.nextFrame()));
				}
			} finally {
				await closeSessionAndWait(session.socket);
				read.mockRestore();
				capture.stop();
			}
			const spent = op === 'publish-batch' ? entries.length : 0;
			expect({
				refused,
				capabilities,
				resent,
				logged: atWarningOrAbove(capture.logs)
			}).toStrictEqual({
				refused: entries.map((entry) => ({
					ev: 'publication-refused',
					uploadId: entry.operationId,
					reason: 'temporary-failure',
					status: StatusCodes.SERVICE_UNAVAILABLE,
					hasMessage: true
				})),
				capabilities: commitCapabilitiesValueWithCredit(
					Math.floor(
						(defaultCommitEntryCreditBudget - (openingGrant - spent)) / 2
					)
				),
				resent:
					op === 'publish-batch'
						? entries.flatMap((entry) => [
								{ ev: 'publication-accepted', uploadId: entry.operationId },
								{ ev: 'upload-required', uploadId: entry.operationId }
							])
						: entries.map((entry) => ({
								ev: 'publication-refused',
								uploadId: entry.operationId,
								reason: 'invalid-publication',
								status: StatusCodes.NOT_FOUND,
								hasMessage: true
							})),
				// One record for the whole message, not one for each entry.
				logged: [
					{
						level: 'error',
						category: ['cupboard'],
						message: 'commit session grants could not be read',
						properties: {
							sessionId: stringMatcher,
							op,
							error: grantsFailureMatcher
						}
					}
				]
			});
		}
	);

	it('returns commit credit and answers a single commit whose grants cannot be read', async () => {
		const token = await initialise();
		const uploadId = uploadIdSchema.parse('missing-1');
		const session = await openCommitSession(
			token,
			defaultCache(),
			creditedPublication
		);
		const read = vi
			.spyOn(CommitReuseGrantsService.prototype, 'read')
			.mockRejectedValueOnce(new GrantStorageFault());
		let frame: unknown;
		try {
			session.send({ op: 'commit', uploadId });
			const answer = await session.nextFrame();
			frame =
				answer.ev === 'error'
					? { ev: answer.ev, uploadId: answer.uploadId, status: answer.status }
					: answer;
		} finally {
			await closeSessionAndWait(session.socket);
			read.mockRestore();
		}
		const next = await openCommitSession(
			token,
			defaultCache(),
			creditedPublication
		);
		await closeSessionAndWait(next.socket);
		expect({ frame, capabilities: next.capabilities }).toStrictEqual({
			frame: { ev: 'error', uploadId, status: StatusCodes.SERVICE_UNAVAILABLE },
			capabilities: commitCapabilitiesValueWithCredit(openingGrant)
		});
	});

	it('returns commit credit and answers every entry of a commit batch whose grants cannot be read', async () => {
		const token = await initialise();
		const commits = ['1', '2', '3'].map((character) => ({
			uploadId: uploadIdSchema.parse(`missing-${character}`),
			storePathHash: distinctPath(character).storePathHash,
			narHash: nixSha256Hash(character)
		}));
		const session = await openCommitSession(
			token,
			defaultCache(),
			creditedPublication
		);
		const read = vi
			.spyOn(CommitReuseGrantsService.prototype, 'read')
			.mockRejectedValueOnce(new GrantStorageFault());
		let frames: unknown[];
		try {
			session.send({ op: 'commit-batch', commits });
			frames = [];
			for (const _commit of commits) {
				const frame = await session.nextFrame();
				frames.push(
					frame.ev === 'error'
						? { ev: frame.ev, uploadId: frame.uploadId, status: frame.status }
						: frame
				);
			}
		} finally {
			await closeSessionAndWait(session.socket);
			read.mockRestore();
		}
		const next = await openCommitSession(
			token,
			defaultCache(),
			creditedPublication
		);
		await closeSessionAndWait(next.socket);
		expect({ frames, capabilities: next.capabilities }).toStrictEqual({
			frames: commits.map((commit) => ({
				ev: 'error',
				uploadId: commit.uploadId,
				status: StatusCodes.SERVICE_UNAVAILABLE
			})),
			capabilities: commitCapabilitiesValueWithCredit(openingGrant)
		});
	});
});

describe('publication subscriptions', () => {
	beforeEach(resetTestServer);

	it('asks for a resend when a completed publication is no longer served, and repairs it from the resend', async () => {
		vi.setSystemTime(vi.getRealSystemTime());
		const token = await initialise();
		const nar = await verifiableNar('publication-subscribe-repair');
		const path = uploadPathNegotiation(
			uploadMetadata({
				fileSize: nar.narBytes.byteLength,
				fileHash: nar.fileHash,
				narHash: nar.narHash,
				narSize: nar.narSize
			})
		);
		const [planned] = await plannedEntries(token, '/uploads/plan', [path]);
		if (planned === undefined) {
			throw new Error('Expected a planned entry');
		}
		const entry = {
			...planned,
			blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
		};
		await putNarBytes(
			publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
			nar
		);
		const first = await openCommitSession(token, undefined, publicationSession);
		try {
			first.send({ op: 'publish-batch', pushId: testPushId, entries: [entry] });
			await first.nextFrame();
			await first.nextFrame();
		} finally {
			await closeSessionAndWait(first.socket);
		}
		await commitUpload(token, entry.operationId);
		await deletePath(token, path.storePathHash);
		const reconnected = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		try {
			reconnected.send({
				op: 'subscribe-publication',
				pushId: testPushId,
				entries: [entry]
			});
			const subscribed = refusalFacts(await reconnected.nextFrame());
			reconnected.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [entry]
			});
			const resent = [
				await reconnected.nextFrame(),
				await reconnected.nextFrame()
			];
			expect({ subscribed, resent }).toStrictEqual({
				subscribed: {
					ev: 'publication-refused',
					uploadId: entry.operationId,
					reason: 'resend',
					status: StatusCodes.SERVICE_UNAVAILABLE,
					hasMessage: true
				},
				resent: [
					{ ev: 'publication-accepted', uploadId: entry.operationId },
					{ ev: 'upload-required', uploadId: entry.operationId }
				]
			});
		} finally {
			await closeSessionAndWait(reconnected.socket);
		}
	});

	// Each step wraps one servability check of the replay, in order. A `hidden`
	// step removes the canonical NAR before its check, so the check finds the
	// path unservable and the replay goes on. The NAR stays missing until the
	// next step, so the replay cannot reuse it. A `demoted` step restores the
	// NAR, finds the path served, and then deletes the NAR and lets demotion
	// delete the narinfo object before the replay uses the result.
	it.each<{
		readonly check: string;
		readonly steps: readonly ('hidden' | 'demoted')[];
	}>([
		{ check: 'the first check', steps: ['demoted'] },
		{ check: 'the repair check', steps: ['hidden', 'demoted'] },
		{
			check: 'the check after the gate',
			steps: ['hidden', 'hidden', 'demoted']
		}
	])(
		'asks for a resend when demotion removes a completed publication after $check',
		async ({ steps }) => {
			vi.setSystemTime(vi.getRealSystemTime());
			const token = await initialise();
			const nar = await verifiableNar('publication-replay-demoted');
			const path = uploadPathNegotiation(
				uploadMetadata({
					fileSize: nar.narBytes.byteLength,
					fileHash: nar.fileHash,
					narHash: nar.narHash,
					narSize: nar.narSize
				})
			);
			const [planned] = await plannedEntries(token, '/uploads/plan', [path]);
			if (planned === undefined) {
				throw new Error('Expected a planned entry');
			}
			const entry = {
				...planned,
				blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
			};
			await putNarBytes(
				publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
				nar
			);
			const first = await openCommitSession(
				token,
				undefined,
				publicationSession
			);
			try {
				first.send({
					op: 'publish-batch',
					pushId: testPushId,
					entries: [entry]
				});
				await first.nextFrame();
				await first.nextFrame();
			} finally {
				await closeSessionAndWait(first.socket);
			}
			await commitUpload(token, entry.operationId);
			const narKey = await currentNarObjectKey(path.narHash);
			const storePathHash = storePathHashSchema.parse(path.storePathHash);

			const original = await env.BLOBS.get(narKey);
			if (original === null) {
				throw new Error('Expected the canonical NAR');
			}
			const narObject = {
				bytes: await original.arrayBuffer(),
				options: {
					httpMetadata: original.httpMetadata,
					customMetadata: original.customMetadata
				}
			};
			const checks = vi.spyOn(
				NarInfoObjectsService.prototype,
				'servableStorePathHashes'
			);
			for (const step of steps) {
				checks.mockImplementationOnce(async function (
					this: NarInfoObjectsService,
					cache,
					hashes
				) {
					// Calling the spied method here would run the next step, so check
					// through the method that it wraps.
					const check = async (): Promise<ReadonlySet<StorePathHash>> => {
						const versions = await this.servableNarInfoVersions(cache, hashes);
						return new Set(versions.keys());
					};
					if (step === 'hidden') {
						await env.BLOBS.delete(narKey);
						return check();
					}
					await env.BLOBS.put(narKey, narObject.bytes, narObject.options);
					const served = await check();
					await env.BLOBS.delete(narKey);
					await this.demoteUnbacked(cache, storePathHash, path.narHash);
					return served;
				});
			}
			// A commit that admission starts without bytes also ends in
			// `upload-required`, so record what admission decided.
			const admitted: string[] = [];
			const admissions = vi
				.spyOn(UploadsService.prototype, 'admitPublication')
				.mockImplementationOnce(async function (
					this: UploadsService,
					...admissionArguments
				) {
					const admission = await this.admitPublication(...admissionArguments);
					admitted.push(admission.kind);
					return admission;
				});
			const replay = await openCommitSession(
				token,
				undefined,
				publicationSession
			);
			try {
				replay.send({
					op: 'publish-batch',
					pushId: testPushId,
					entries: [entry]
				});
				// A replay that is answered as served sends only its `settled` frame.
				expect(await replay.nextFrame()).toStrictEqual({
					ev: 'publication-accepted',
					uploadId: entry.operationId
				});
				expect(await replay.nextFrame()).toStrictEqual({
					ev: 'upload-required',
					uploadId: entry.operationId
				});
				expect(admitted).toStrictEqual(['needs-upload']);
			} finally {
				checks.mockRestore();
				admissions.mockRestore();
				await closeSessionAndWait(replay.socket);
			}
		}
	);

	it('refuses a subscription with push-expired when an expired push has no operation record', async () => {
		const token = await initialise();
		const expiresAt = Math.floor(Date.now() / 1000) + 60;
		const pushId = await testPushIdFor(fixtureTenant, 4, expiresAt);
		const metadata = distinctPath('1');
		const response = await authorisedFetch('/uploads/plan', token, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ pushId, paths: [metadata] })
		});
		const plan = uploadPlanResponseSchema.parse(await response.json());
		const planned = plan.uploads[0];
		if (planned === undefined) {
			throw new Error('Expected a planned entry');
		}
		const entry = {
			operationId: planned.operationId,
			cacheGeneration: plan.cacheGeneration,
			metadata
		};
		vi.setSystemTime(new Date((expiresAt + 1) * 1000));
		const session = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		try {
			session.send({ op: 'subscribe-publication', pushId, entries: [entry] });
			expect(refusalFacts(await session.nextFrame())).toStrictEqual({
				ev: 'publication-refused',
				uploadId: entry.operationId,
				reason: 'push-expired',
				status: StatusCodes.SERVICE_UNAVAILABLE,
				hasMessage: true
			});
		} finally {
			await closeSessionAndWait(session.socket);
		}
	});

	it('refuses a subscription whose parameters differ from the accepted operation', async () => {
		const token = await initialise();
		const [entry] = await plannedEntries(token, '/uploads/plan', [
			distinctPath('1')
		]);
		if (entry === undefined) {
			throw new Error('Expected a planned entry');
		}
		const session = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		try {
			session.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [entry]
			});
			await session.nextFrame();
			await session.nextFrame();
			session.send({
				op: 'subscribe-publication',
				pushId: testPushId,
				entries: [
					{
						...entry,
						metadata: { ...entry.metadata, narSize: entry.metadata.narSize + 1 }
					}
				]
			});
			expect(refusalFacts(await session.nextFrame())).toStrictEqual({
				ev: 'publication-refused',
				uploadId: entry.operationId,
				reason: 'parameters-changed',
				status: StatusCodes.CONFLICT,
				hasMessage: true
			});
		} finally {
			await closeSessionAndWait(session.socket);
		}
	});

	it.each(
		(['publish-batch', 'subscribe-publication'] as const).flatMap((op) =>
			(
				[
					{
						name: 'the D1 queue overload',
						error: new Error(d1QueueOverloadMessage),
						reason: 'temporary-failure',
						logging: 'overload'
					},
					{
						name: 'the D1 account throttle',
						error: new Error(d1AccountThrottleMessage),
						reason: 'temporary-failure',
						logging: 'overload'
					},
					{
						// A typed error keeps its own refusal, and the overload log record
						// is not written. The refusal has its own warning.
						name: 'a typed error that has the D1 account throttle as its cause',
						error: new SharedFactsUnavailableError(
							new Error(d1AccountThrottleMessage)
						),
						reason: 'temporary-failure',
						logging: 'fault'
					},
					// These refusals are normal steps of the protocol, so none is logged.
					{
						name: 'a resend request',
						error: new PublicationResendRequiredError(),
						reason: 'resend',
						logging: 'none'
					},
					{
						name: 'an expired push lease',
						error: new PublicationPushExpiredError(),
						reason: 'push-expired',
						logging: 'none'
					},
					{
						name: 'an expired recovery deadline',
						error: new PublicationRecoveryExpiredError(),
						reason: 'recovery-expired',
						logging: 'none'
					},
					{
						name: 'a changed publication state',
						error: new PublicationStateChangedError(),
						reason: 'temporary-failure',
						logging: 'none'
					},
					{
						name: 'a contended object incarnation',
						error: new ObjectIncarnationReservationContendedError(),
						reason: 'temporary-failure',
						logging: 'none'
					},
					{
						name: 'a pending delete of staged bytes',
						error: new PublicationStagingDeletePendingError(),
						reason: 'temporary-failure',
						logging: 'none'
					},
					// `expireOperation` logs a failed expiry at error level before it
					// throws, so the refusal adds no second record.
					{
						name: 'a pending expiry',
						error: new PublicationExpiryPendingError(),
						reason: 'temporary-failure',
						logging: 'none'
					}
				] as const
			).map((rejection) => ({ op, ...rejection }))
		)
	)(
		'refuses a $op entry with $reason when a D1-backed read is rejected with $name',
		async ({ op, error, reason, logging }) => {
			vi.setSystemTime(vi.getRealSystemTime());
			const token = await initialise();
			const nar = await verifiableNar(`publication-overload-${op}`);
			const path = uploadPathNegotiation(
				uploadMetadata({
					fileSize: nar.narBytes.byteLength,
					fileHash: nar.fileHash,
					narHash: nar.narHash,
					narSize: nar.narSize
				})
			);
			const [planned] = await plannedEntries(token, '/uploads/plan', [path]);
			if (planned === undefined) {
				throw new Error('Expected a planned entry');
			}
			const entry = {
				...planned,
				blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
			};
			await putNarBytes(
				publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
				nar
			);
			const first = await openCommitSession(
				token,
				undefined,
				publicationSession
			);
			try {
				first.send({
					op: 'publish-batch',
					pushId: testPushId,
					entries: [entry]
				});
				await first.nextFrame();
				await first.nextFrame();
			} finally {
				await closeSessionAndWait(first.socket);
			}
			await commitUpload(token, entry.operationId);
			// Both messages read the completed path's availability from D1 and R2.
			const capture = startCapture();
			const fault = vi
				.spyOn(NarInfoObjectsService.prototype, 'servableNarInfoVersions')
				.mockRejectedValueOnce(error);
			const session = await openCommitSession(
				token,
				undefined,
				publicationSession
			);
			try {
				session.send({ op, pushId: testPushId, entries: [entry] });
				expect({
					frame: refusalFacts(await session.nextFrame()),
					reads: fault.mock.calls.length,
					logged: atWarningOrAbove(capture.logs)
				}).toStrictEqual({
					frame: {
						ev: 'publication-refused',
						uploadId: entry.operationId,
						reason,
						status: StatusCodes.SERVICE_UNAVAILABLE,
						hasMessage: true
					},
					reads: 1,
					logged: {
						overload: [
							{
								level: 'warning',
								category: ['cupboard'],
								message: 'request refused: database overloaded',
								properties: {
									operationId: entry.operationId,
									operation: op === 'publish-batch' ? 'publish' : 'subscribe',
									sessionId: stringMatcher,
									error
								}
							},
							{
								level: 'warning',
								category: ['cupboard'],
								message: 'publication refused',
								properties: {
									status: StatusCodes.SERVICE_UNAVAILABLE,
									operationId: entry.operationId,
									operation: op === 'publish-batch' ? 'publish' : 'subscribe',
									sessionId: stringMatcher,
									storePathHash: entry.metadata.storePathHash,
									errorName: 'DatabaseOverloadedError',
									errorStatus: StatusCodes.SERVICE_UNAVAILABLE
								}
							}
						],
						fault: [
							{
								level: 'warning',
								category: ['cupboard'],
								message: 'publication refused',
								properties: {
									status: StatusCodes.SERVICE_UNAVAILABLE,
									operationId: entry.operationId,
									operation: op === 'publish-batch' ? 'publish' : 'subscribe',
									sessionId: stringMatcher,
									storePathHash: entry.metadata.storePathHash,
									errorName: 'SharedFactsUnavailableError',
									errorStatus: StatusCodes.SERVICE_UNAVAILABLE
								}
							}
						],
						none: []
					}[logging]
				});
			} finally {
				capture.stop();
				fault.mockRestore();
				await closeSessionAndWait(session.socket);
			}
		}
	);

	it.each([
		{ client: 'an earlier client', accepted: publicationSession },
		{
			client: 'a client that accepts retry delays',
			accepted: `${publicationSession},${refusalRetryAfterCapability}`,
			retryAfterSeconds: 5
		}
	])(
		'refuses an entry as retryable for $client when a D1 query in its admission times out',
		async ({ accepted, retryAfterSeconds }) => {
			const token = await initialise();
			const [entry] = await plannedEntries(token, '/uploads/plan', [
				distinctPath('9')
			]);
			if (entry === undefined) {
				throw new Error('Expected a planned entry');
			}
			// The timeout happens inside the binding, so Drizzle wraps it.
			const fault = new D1StatementFault(
				env.CUPBOARD_DB,
				/from "blob_state" where "blob_state"\."nar_hash" in/,
				new SubrequestTimeoutError('d1.raw')
			);
			const capture = startCapture();
			const session = await openCommitSession(token, undefined, accepted);
			let frame;
			try {
				session.send({
					op: 'publish-batch',
					pushId: testPushId,
					entries: [entry]
				});
				frame = refusalFacts(await session.nextFrame());
			} finally {
				capture.stop();
				fault.restore();
				await closeSessionAndWait(session.socket);
			}
			expect({
				frame,
				failures: fault.failures,
				logged: atWarningOrAbove(capture.logs)
			}).toStrictEqual({
				frame: {
					ev: 'publication-refused',
					uploadId: entry.operationId,
					reason: 'temporary-failure',
					status: StatusCodes.SERVICE_UNAVAILABLE,
					...(retryAfterSeconds !== undefined && { retryAfterSeconds }),
					hasMessage: true
				},
				failures: 1,
				logged: [
					{
						level: 'warning',
						category: ['cupboard'],
						message: 'publication refused',
						properties: {
							status: StatusCodes.SERVICE_UNAVAILABLE,
							operationId: entry.operationId,
							operation: 'publish',
							sessionId: stringMatcher,
							storePathHash: entry.metadata.storePathHash,
							errorName: 'SubrequestTimeoutError',
							errorStatus: StatusCodes.SERVICE_UNAVAILABLE
						}
					}
				]
			});
		}
	);

	it('sends the verdict of a failed verification to a subscription', async () => {
		const token = await initialise();
		const [entry] = await plannedEntries(token, '/uploads/plan', [
			distinctPath('1')
		]);
		if (entry === undefined) {
			throw new Error('Expected a planned entry');
		}
		const session = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		try {
			session.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [entry]
			});
			await session.nextFrame();
			await session.nextFrame();
			await runInDurableObject(currentServer(), (instance) => {
				instance.context.db
					.update(schema.pendingUploads)
					.set({ verdict: 'pending' })
					.where(eq(schema.pendingUploads.id, entry.operationId))
					.run();
				return uploadStateOf(instance).markUploadTerminal(
					entry.operationId,
					'mismatch',
					rootLogger()
				);
			});
			session.send({
				op: 'subscribe-publication',
				pushId: testPushId,
				entries: [entry]
			});
			expect(await session.nextFrame()).toStrictEqual({
				ev: 'verdict',
				uploadId: entry.operationId,
				status: 'mismatch',
				grace: {}
			});
		} finally {
			await closeSessionAndWait(session.socket);
		}
	});

	it('sends the absent verdict to a subscription whose cache was deleted', async () => {
		const token = await initialise();
		const created = await authorisedFetch('/caches/removed', token, {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ access: 'public', priority: 50 })
		});
		expect(created.status).toBe(StatusCodes.OK);
		const [entry] = await plannedEntries(token, '/cache/removed/uploads/plan', [
			distinctPath('1')
		]);
		if (entry === undefined) {
			throw new Error('Expected a planned entry');
		}
		const first = await openCommitSession(
			token,
			namedCache('removed'),
			publicationSession
		);
		try {
			first.send({ op: 'publish-batch', pushId: testPushId, entries: [entry] });
			await first.nextFrame();
			await first.nextFrame();
		} finally {
			await closeSessionAndWait(first.socket);
		}
		const removed = await authorisedFetch('/caches/removed?force=true', token, {
			method: 'DELETE'
		});
		expect(removed.status).toBe(StatusCodes.OK);
		const session = await openCommitSession(
			token,
			namedCache('removed'),
			publicationSession
		);
		try {
			session.send({
				op: 'subscribe-publication',
				pushId: testPushId,
				entries: [entry]
			});
			expect(await session.nextFrame()).toStrictEqual({
				ev: 'verdict',
				uploadId: entry.operationId,
				status: 'absent',
				grace: {}
			});
		} finally {
			await closeSessionAndWait(session.socket);
		}
	});

	it('takes the commit entry semaphore for each subscribed entry', async () => {
		const token = await initialise();
		const entries = await plannedEntries(token, '/uploads/plan', [
			distinctPath('1'),
			distinctPath('2')
		]);
		const [published] = entries;
		if (published === undefined) {
			throw new Error('Expected a planned entry');
		}
		const session = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		const acquire = vi.spyOn(CountingSemaphore.prototype, 'acquire');
		let semaphores: unknown[];
		try {
			// A publish-batch entry takes the commit entry semaphore.
			session.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [published]
			});
			await session.nextFrame();
			await session.nextFrame();
			session.send({
				op: 'subscribe-publication',
				pushId: testPushId,
				entries
			});
			await session.nextFrame();
			await session.nextFrame();
			semaphores = [...acquire.mock.contexts];
		} finally {
			acquire.mockRestore();
			await closeSessionAndWait(session.socket);
		}
		const [commitEntries, ...subscribed] = semaphores;
		expect({
			subscribed: subscribed.length,
			isCommitEntrySemaphore: subscribed.every(
				(semaphore) => semaphore === commitEntries
			)
		}).toStrictEqual({
			subscribed: entries.length,
			isCommitEntrySemaphore: true
		});
	});

	it('sends the verdict that verification records while a subscription computes its identity', async () => {
		const token = await initialise();
		const [entry] = await plannedEntries(token, '/uploads/plan', [
			distinctPath('1')
		]);
		if (entry === undefined) {
			throw new Error('Expected a planned entry');
		}
		const session = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		const digest = crypto.subtle.digest.bind(crypto.subtle);
		try {
			session.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [entry]
			});
			await session.nextFrame();
			await session.nextFrame();
			const failVerification = await runInDurableObject(
				currentServer(),
				(instance) => {
					instance.context.db
						.update(schema.pendingUploads)
						.set({ verdict: 'pending' })
						.where(eq(schema.pendingUploads.id, entry.operationId))
						.run();
					return Promise.resolve(async () => {
						await uploadStateOf(instance).markUploadTerminal(
							entry.operationId,
							'mismatch',
							rootLogger()
						);
					});
				}
			);
			// Verification records the verdict while the identity hash runs.
			vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(
				async (algorithm, data) => {
					await failVerification();
					return digest(algorithm, data);
				}
			);
			session.send({
				op: 'subscribe-publication',
				pushId: testPushId,
				entries: [entry]
			});
			expect(await session.nextFrame()).toStrictEqual({
				ev: 'verdict',
				uploadId: entry.operationId,
				status: 'mismatch',
				grace: {}
			});
		} finally {
			vi.restoreAllMocks();
			await closeSessionAndWait(session.socket);
		}
	});

	it('refuses a subscription with a changed compressed declaration', async () => {
		const token = await initialise();
		const [planned] = await plannedEntries(token, '/uploads/plan', [
			distinctPath('1')
		]);
		if (planned === undefined) {
			throw new Error('Expected a planned entry');
		}
		const entry = {
			...planned,
			blob: { fileHash: nixSha256Hash('3'), fileSize: 10 }
		};
		const session = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		try {
			session.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [entry]
			});
			await session.nextFrame();
			await session.nextFrame();
			session.send({
				op: 'subscribe-publication',
				pushId: testPushId,
				entries: [{ ...entry, blob: { ...entry.blob, fileSize: 11 } }]
			});
			expect(refusalFacts(await session.nextFrame())).toStrictEqual({
				ev: 'publication-refused',
				uploadId: entry.operationId,
				reason: 'declaration-changed',
				status: StatusCodes.CONFLICT,
				hasMessage: true
			});
		} finally {
			await closeSessionAndWait(session.socket);
		}
	});

	it.each([
		{ subject: 'an operation that was never accepted', cacheName: undefined },
		{ subject: 'a cache that does not exist', cacheName: 'absent' }
	])('refuses a subscription to $subject', async ({ cacheName }) => {
		const token = await initialise();
		const [entry] = await plannedEntries(
			token,
			cacheName === undefined
				? '/uploads/plan'
				: `/cache/${cacheName}/uploads/plan`,
			[distinctPath('1')]
		);
		if (entry === undefined) {
			throw new Error('Expected a planned entry');
		}
		const session = await openCommitSession(
			token,
			cacheName === undefined ? undefined : namedCache(cacheName),
			publicationSession
		);
		try {
			session.send({
				op: 'subscribe-publication',
				pushId: testPushId,
				entries: [entry]
			});
			expect(refusalFacts(await session.nextFrame())).toStrictEqual({
				ev: 'publication-refused',
				uploadId: entry.operationId,
				reason: 'invalid-publication',
				status: StatusCodes.NOT_FOUND,
				hasMessage: true
			});
		} finally {
			await closeSessionAndWait(session.socket);
		}
	});
});

class CommitStoppedFault extends Error {}

// Commits a path with a new NAR and plans a second path with the same NAR, which
// the cache can reuse. The seeding commit's backstop deadline is removed, as if
// it had run out, so a test sees only the deadlines that the code under test
// stores.
async function reusablePublication(token: string, label: string) {
	const nar = await verifiableNar(label);
	const fields = {
		fileSize: nar.narBytes.byteLength,
		fileHash: nar.fileHash,
		narHash: nar.narHash,
		narSize: nar.narSize
	};
	await commitPath(
		token,
		uploadMetadata({ ...fields, storePathHash: '2'.repeat(32) }),
		nar
	);
	const [planned] = await plannedEntries(token, '/uploads/plan', [
		uploadPathNegotiation(uploadMetadata(fields))
	]);
	if (planned === undefined) {
		throw new Error('Expected a planned entry');
	}
	await runInDurableObject(currentServer(), (_instance, state) =>
		state.storage.delete(verifyBackstopKey)
	);
	return {
		...planned,
		blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
	};
}

function identityOf(entry: PublicationEntry) {
	return {
		uploadId: entry.operationId,
		storePathHash: entry.metadata.storePathHash,
		narHash: entry.metadata.narHash
	};
}

function deferredFrame(entry: PublicationEntry) {
	return { ev: 'deferred', ...identityOf(entry), grace: {} };
}

// Publishes a reusable path, and makes the commit fail after it publishes the
// narinfo object. The operation stays accepted and its pending row stays
// `committing`.
async function stoppedReuseCommit(token: string, label: string) {
	const entry = await reusablePublication(token, label);
	const inheritance = await runInDurableObject(currentServer(), () =>
		Promise.resolve(
			vi
				.spyOn(AttestationsService.prototype, 'queueInheritance')
				.mockRejectedValueOnce(new CommitStoppedFault())
		)
	);
	let frames;
	try {
		frames = await admit(token, testPushId, entry);
	} finally {
		inheritance.mockRestore();
	}
	return { entry, frames };
}

describe('publication commits that stop after they start', () => {
	beforeEach(async () => {
		// The charge compares the recovery deadline with D1's clock.
		vi.setSystemTime(vi.getRealSystemTime());
		await resetTestServer();
	});

	it.each([
		{ when: 'a queue pass runs', isQueuePassRun: true },
		{ when: 'the queue message is lost', isQueuePassRun: false }
	])(
		'leaves the row of a running commit to that commit when $when',
		async ({ isQueuePassRun }) => {
			ignoreAlarmsUntilTestFinishes();
			const token = await initialise();
			const running = await pausedReuseCommit(
				token,
				`publication-running-${String(isQueuePassRun)}`
			);
			const { entry } = running;
			const sent = await collectVerificationPasses();
			let frames;
			let during;
			try {
				// A deferral of another upload requests verification and arms the
				// backstop while the commit runs.
				await currentServer().requestVerificationPass();
				if (isQueuePassRun) {
					await verifyCurrentTenant();
					await currentServer().runVerification();
				}
				vi.setSystemTime(Date.now() + verifyBackstopDelayMs);
				await runAlarmPasses();
				during = {
					row: await claimState(entry.operationId),
					backstop: await backstopDeadline()
				};
				await running.pause.release();
				frames = [running.accepted, await running.session.nextFrame()];
			} finally {
				await closeSessionAndWait(running.session.socket);
			}
			const after = await snapshot();
			expect({
				during,
				sent,
				frames,
				pending: after.pending,
				operations: after.operations.map(({ id, state }) => ({ id, state }))
			}).toStrictEqual({
				during: {
					row: { verdict: 'committing', isClaimed: false },
					backstop: undefined
				},
				sent: [{ kind: 'tenant-verify', tenant: fixtureTenant }],
				frames: [
					{ ev: 'publication-accepted', uploadId: entry.operationId },
					{
						ev: 'settled',
						uploadId: entry.operationId,
						response: {
							storePathHash: entry.metadata.storePathHash,
							narHash: entry.metadata.narHash,
							status: 'committed'
						},
						grace: {}
					}
				],
				pending: [],
				operations: [{ id: entry.operationId, state: 'servable' }]
			});
		}
	);

	it('lets verification claim a deferred upload while the commit sends its request', async () => {
		ignoreAlarmsUntilTestFinishes();
		const token = await initialise();
		const nar = await verifiableNar('publication-handoff');
		const [planned] = await plannedEntries(token, '/uploads/plan', [
			uploadPathNegotiation(
				uploadMetadata({
					fileSize: nar.narBytes.byteLength,
					fileHash: nar.fileHash,
					narHash: nar.narHash,
					narSize: nar.narSize
				})
			)
		]);
		if (planned === undefined) {
			throw new Error('Expected a planned entry');
		}
		const entry = {
			...planned,
			blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
		};
		await putNarBytes(
			publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
			nar
		);
		const pause = new DurableObjectPause();
		const sent: unknown[] = [];
		const metrics = { backlogCount: 0, backlogBytes: 0 };
		await runInDurableObject(currentServer(), (instance) => {
			instance.context.env = {
				...instance.context.env,
				MAINTENANCE_QUEUE: {
					send: async (message: unknown) => {
						sent.push(message);
						await pause.stop();
						return { metadata: { metrics } };
					},
					sendBatch: () => Promise.resolve({ metadata: { metrics } }),
					metrics: () => Promise.resolve(metrics)
				}
			};
			return Promise.resolve();
		});
		const session = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		let frames;
		let claimed;
		try {
			session.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [entry]
			});
			const accepted = await session.nextFrame();
			await pause.reached();
			// The queue delivers the message before the commit's send returns.
			claimed = await currentServer().claimVerificationBatch(
				10,
				Number.MAX_SAFE_INTEGER
			);
			await pause.release();
			frames = [accepted, await session.nextFrame()];
		} finally {
			await closeSessionAndWait(session.socket);
		}
		expect({
			frames,
			sent,
			claimed: claimed.claims.map((claim) => claim.uploadId)
		}).toStrictEqual({
			frames: [
				{ ev: 'publication-accepted', uploadId: entry.operationId },
				{
					ev: 'deferred',
					uploadId: entry.operationId,
					storePathHash: entry.metadata.storePathHash,
					narHash: entry.metadata.narHash,
					grace: {}
				}
			],
			sent: [{ kind: 'tenant-verify', tenant: fixtureTenant }],
			claimed: [entry.operationId]
		});
	});

	it('arms the backstop when a commit fails and leaves its upload waiting', async () => {
		const token = await initialise();
		const failedAt = Date.now();
		const { entry, frames } = await stoppedReuseCommit(
			token,
			'publication-failed-backstop'
		);
		expect({
			frames,
			row: await claimState(entry.operationId),
			backstop: await backstopDeadline()
		}).toStrictEqual({
			frames: [
				{ ev: 'publication-accepted', uploadId: entry.operationId },
				{
					ev: 'error',
					uploadId: entry.operationId,
					status: StatusCodes.INTERNAL_SERVER_ERROR,
					message: 'internal error'
				}
			],
			row: { verdict: 'committing', isClaimed: false },
			backstop: failedAt + verifyBackstopDelayMs
		});
	});

	it('leaves a running commit out of the recovery check at start-up', async () => {
		ignoreAlarmsUntilTestFinishes();
		const token = await initialise();
		const pipelines = await pipelinesOfNextCommit();
		const running = await pausedReuseCommit(token, 'publication-running-start');
		let backstop;
		try {
			// The WebSocket handlers do not await initialisation, so the start-up
			// check can run while a commit runs.
			await runInDurableObject(currentServer(), () =>
				onlyPipeline(pipelines).armRecoveryBackstop()
			);
			backstop = await backstopDeadline();
			await running.pause.release();
			await running.session.nextFrame();
		} finally {
			await closeSessionAndWait(running.session.socket);
		}
		expect(backstop).toBeUndefined();
	});

	it('arms no recovery backstop for an upload that verification cannot claim', async () => {
		const token = await initialise();
		const pipelines = await pipelinesOfNextCommit();
		const { entry } = await stoppedReuseCommit(
			token,
			'publication-exhausted-start'
		);
		await runInDurableObject(currentServer(), async (instance, state) => {
			await state.storage.delete(verifyBackstopKey);
			instance.context.db
				.update(schema.pendingUploads)
				.set({ settleExhaustion: 'attempt-limit' })
				.where(eq(schema.pendingUploads.id, entry.operationId))
				.run();
			await onlyPipeline(pipelines).armRecoveryBackstop();
		});
		expect(await backstopDeadline()).toBeUndefined();
	});

	it('completes a commit that a reset stopped when the object starts again', async () => {
		ignoreAlarmsUntilTestFinishes();
		const token = await initialise();
		const stopped = await pausedReuseCommit(token, 'publication-reset-start');
		const { entry } = stopped;
		await resetObject(stopped.session);
		const sent = await collectVerificationPasses();
		// The next alarm starts the new instance.
		await runAlarmPasses();
		const after = await snapshot();
		expect({
			sent,
			pending: after.pending,
			operations: after.operations.map(({ id, state }) => ({ id, state }))
		}).toStrictEqual({
			sent: [{ kind: 'tenant-verify', tenant: fixtureTenant }],
			pending: [],
			operations: [{ id: entry.operationId, state: 'servable' }]
		});
	});

	it.each([
		{
			op: 'subscribe-publication',
			request: (entry: PublicationEntry): CommitSessionRequestInput => ({
				op: 'subscribe-publication',
				pushId: testPushId,
				entries: [entry]
			}),
			resumed: (entry: PublicationEntry) => [deferredFrame(entry)]
		},
		{
			op: 'publish-batch',
			request: (entry: PublicationEntry): CommitSessionRequestInput => ({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [entry]
			}),
			resumed: (entry: PublicationEntry) => [
				{ ev: 'publication-accepted', uploadId: entry.operationId },
				deferredFrame(entry)
			]
		},
		{
			op: 'subscribe',
			request: (entry: PublicationEntry): CommitSessionRequestInput => ({
				op: 'subscribe',
				uploadIds: [entry.operationId]
			}),
			resumed: (entry: PublicationEntry) => [deferredFrame(entry)]
		},
		{
			op: 'subscribe-identity',
			request: (entry: PublicationEntry): CommitSessionRequestInput => ({
				op: 'subscribe-identity',
				entries: [identityOf(entry)]
			}),
			resumed: (entry: PublicationEntry) => [deferredFrame(entry)]
		}
	])(
		'requests verification and completes the operation when $op resumes it',
		async ({ op, request, resumed }) => {
			const token = await initialise();
			const { entry, frames: stopped } = await stoppedReuseCommit(
				token,
				`publication-stopped-${op}`
			);
			const sent = await collectVerificationPasses();
			const session = await openCommitSession(
				token,
				undefined,
				publicationSession
			);
			const frames: unknown[] = [];
			try {
				session.send(request(entry));
				while (frames.length < resumed(entry).length) {
					frames.push(await session.nextFrame());
				}
				// Run the queue pass for the message that the resumption sent.
				await verifyCurrentTenant();
				frames.push(await session.nextFrame());
			} finally {
				await closeSessionAndWait(session.socket);
			}
			const after = await snapshot();
			expect({
				stopped,
				frames,
				sent,
				pending: after.pending,
				operations: after.operations.map(({ id, state }) => ({ id, state }))
			}).toStrictEqual({
				stopped: [
					{ ev: 'publication-accepted', uploadId: entry.operationId },
					{
						ev: 'error',
						uploadId: entry.operationId,
						status: StatusCodes.INTERNAL_SERVER_ERROR,
						message: 'internal error'
					}
				],
				frames: [
					...resumed(entry),
					{
						ev: 'verdict',
						uploadId: entry.operationId,
						status: 'servable',
						grace: {}
					}
				],
				sent: [{ kind: 'tenant-verify', tenant: fixtureTenant }],
				pending: [],
				operations: [{ id: entry.operationId, state: 'servable' }]
			});
		}
	);

	it.each([
		{
			op: 'subscribe',
			request: (entry: PublicationEntry): CommitSessionRequestInput => ({
				op: 'subscribe',
				uploadIds: [entry.operationId]
			})
		},
		{
			op: 'subscribe-identity',
			request: (entry: PublicationEntry): CommitSessionRequestInput => ({
				op: 'subscribe-identity',
				entries: [identityOf(entry)]
			})
		}
	])(
		'requests no verification when $op resumes an upload that needs its bytes',
		async ({ request }) => {
			const token = await initialise();
			const [entry] = await plannedEntries(token, '/uploads/plan', [
				distinctPath('n')
			]);
			if (entry === undefined) {
				throw new Error('Expected a planned entry');
			}
			const admitted = await admit(token, testPushId, entry);
			const sent = await collectVerificationPasses();
			const session = await openCommitSession(
				token,
				undefined,
				publicationSession
			);
			let frame;
			try {
				session.send(request(entry));
				frame = await session.nextFrame();
			} finally {
				await closeSessionAndWait(session.socket);
			}
			expect({ admitted, frame, sent }).toStrictEqual({
				admitted: [
					{ ev: 'publication-accepted', uploadId: entry.operationId },
					{ ev: 'upload-required', uploadId: entry.operationId }
				],
				frame: deferredFrame(entry),
				sent: []
			});
		}
	);

	it.each(['subscribe-publication', 'publish-batch'] as const)(
		'completes a commit that a reset stopped when %s resumes it',
		async (op) => {
			ignoreAlarmsUntilTestFinishes();
			const token = await initialise();
			const stopped = await pausedReuseCommit(token, `publication-reset-${op}`);
			const { entry } = stopped;
			await resetObject(stopped.session);
			const sent = await collectVerificationPasses();
			const session = await openCommitSession(
				token,
				undefined,
				publicationSession
			);
			const frames: unknown[] = [];
			try {
				session.send({ op, pushId: testPushId, entries: [entry] });
				frames.push(refusalFacts(await session.nextFrame()));
				if (op === 'publish-batch') {
					frames.push(refusalFacts(await session.nextFrame()));
				}
				await verifyCurrentTenant();
				frames.push(await session.nextFrame());
			} finally {
				await closeSessionAndWait(session.socket);
			}
			const after = await snapshot();
			expect({
				frames,
				sent,
				pending: after.pending,
				operations: after.operations.map(({ id, state }) => ({ id, state }))
			}).toStrictEqual({
				frames: [
					...(op === 'publish-batch'
						? [{ ev: 'publication-accepted', uploadId: entry.operationId }]
						: []),
					{
						ev: 'deferred',
						uploadId: entry.operationId,
						storePathHash: entry.metadata.storePathHash,
						narHash: entry.metadata.narHash,
						grace: {}
					},
					{
						ev: 'verdict',
						uploadId: entry.operationId,
						status: 'servable',
						grace: {}
					}
				],
				sent: [{ kind: 'tenant-verify', tenant: fixtureTenant }],
				pending: [],
				operations: [{ id: entry.operationId, state: 'servable' }]
			});
		}
	);
});

// Publishes a reusable path. The commit publishes the narinfo object and then
// waits before it queues attestation inheritance, until the test releases
// `pause`.
async function pausedReuseCommit(token: string, label: string) {
	const entry = await reusablePublication(token, label);
	const pause = new DurableObjectPause();
	await runInDurableObject(currentServer(), () => {
		const spy = vi.spyOn(AttestationsService.prototype, 'queueInheritance');
		spy.mockImplementationOnce(async function (
			this: AttestationsService,
			...arguments_
		) {
			spy.mockRestore();
			await pause.stop();
			return this.queueInheritance(...arguments_);
		});
		return Promise.resolve();
	});
	const session = await openCommitSession(token, undefined, publicationSession);
	session.send({ op: 'publish-batch', pushId: testPushId, entries: [entry] });
	const accepted = await session.nextFrame();
	await pause.reached();
	return { entry, session, pause, accepted };
}

// Resets the object, as the runtime does when it moves the object to another
// machine. The commit that was running in it stops without finishing.
async function resetObject(session: CommitConversation) {
	await restartTestServers();
	await closeSessionAndWait(session.socket);
}

// Reads the verdict and claim fields of the pending row.
async function claimState(uploadId: UploadId) {
	const row = await runInDurableObject(currentServer(), (instance) =>
		Promise.resolve(
			instance.context.db
				.select({
					verdict: schema.pendingUploads.verdict,
					claimOwner: schema.pendingUploads.claimOwner,
					claimedAt: schema.pendingUploads.claimedAt
				})
				.from(schema.pendingUploads)
				.where(eq(schema.pendingUploads.id, uploadId))
				.get()
		)
	);
	return (
		row && {
			verdict: row.verdict,
			isClaimed: row.claimOwner !== null || row.claimedAt !== null
		}
	);
}

function runAlarmPass() {
	return runInDurableObject(currentServer(), (instance) => {
		if (!(instance instanceof TestCupboardServer)) {
			throw new TypeError('The object must run the test worker class.');
		}
		return instance.runAlarmPass();
	});
}

// Each alarm runs at most one due maintenance pass. Run alarms, as workerd
// would deliver them, until no alarm is due. The date is fixed, so a pass that
// waits for time to pass stays due; the attempt bound covers every pass with
// room to spare.
async function runAlarmPasses() {
	for (let attempt = 0; attempt < 30; attempt += 1) {
		await runAlarmPass();
		const alarm = await runInDurableObject(
			currentServer(),
			(_instance, state) => state.storage.getAlarm()
		);
		if (alarm === null || alarm > Date.now()) {
			return;
		}
	}
}

function backstopDeadline() {
	return runInDurableObject(currentServer(), (_instance, state) =>
		state.storage.get<number>(verifyBackstopKey)
	);
}

// Collects the object's own commit pipeline when the next commit starts.
async function pipelinesOfNextCommit(): Promise<CommitPipelineService[]> {
	const pipelines: CommitPipelineService[] = [];
	await runInDurableObject(currentServer(), () => {
		const spy = vi.spyOn(CommitPipelineService.prototype, 'commit');
		spy.mockImplementationOnce(function (
			this: CommitPipelineService,
			...arguments_
		) {
			spy.mockRestore();
			pipelines.push(this);
			return this.commit(...arguments_);
		});
		return Promise.resolve();
	});
	return pipelines;
}

function onlyPipeline(
	pipelines: readonly CommitPipelineService[]
): CommitPipelineService {
	const [pipeline] = pipelines;
	if (pipeline === undefined) {
		throw new Error('Expected a commit to start');
	}
	return pipeline;
}

// With `isConfirmationPending`, verification has committed the generation, but
// the operation is still accepted and its pending row remains, as when the
// recovery deadline passes before anything confirms the operation.
async function completedPublication(
	token: string,
	label: string,
	options: {
		readonly cacheName?: string;
		readonly pushId?: PushId;
		readonly isConfirmationPending?: boolean;
	} = {}
) {
	const nar = await verifiableNar(label);
	const path = uploadPathNegotiation(
		uploadMetadata({
			fileSize: nar.narBytes.byteLength,
			fileHash: nar.fileHash,
			narHash: nar.narHash,
			narSize: nar.narSize
		})
	);
	const pushId = options.pushId ?? testPushId;
	const cache =
		options.cacheName === undefined ? undefined : namedCache(options.cacheName);
	const [planned] = await plannedEntries(
		token,
		options.cacheName === undefined
			? '/uploads/plan'
			: `/cache/${options.cacheName}/uploads/plan`,
		[path],
		undefined,
		pushId
	);
	if (planned === undefined) {
		throw new Error('Expected a planned entry');
	}
	const entry = {
		...planned,
		blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
	};
	await putNarBytes(
		publicationStagingKey(fixtureTenant, pushId, entry.operationId),
		nar
	);
	const session = await openCommitSession(token, cache, publicationSession);
	try {
		session.send({ op: 'publish-batch', pushId, entries: [entry] });
		await session.nextFrame();
		await session.nextFrame();
	} finally {
		await closeSessionAndWait(session.socket);
	}
	const pending =
		options.isConfirmationPending === true
			? await runInDurableObject(currentServer(), (instance) =>
					Promise.resolve(
						instance.context.db
							.select()
							.from(schema.pendingUploads)
							.where(eq(schema.pendingUploads.id, entry.operationId))
							.get()
					)
				)
			: undefined;
	await commitUpload(token, entry.operationId, { cache });
	if (pending !== undefined) {
		await runInDurableObject(currentServer(), (instance) => {
			instance.context.db
				.insert(schema.pendingUploads)
				.values({ ...pending, verdict: 'committing' })
				.run();
			instance.context.db
				.update(schema.publicationOperations)
				.set({ state: 'accepted' })
				.where(eq(schema.publicationOperations.id, entry.operationId))
				.run();
			return Promise.resolve();
		});
	}
	return { entry, path, pushId, cache };
}

async function subscribe(
	token: string,
	cache: CacheScope | undefined,
	pushId: PushId,
	entry: PublicationEntry,
	op: 'subscribe-publication' | 'publish-batch' = 'subscribe-publication'
) {
	const session = await openCommitSession(token, cache, publicationSession);
	try {
		session.send({ op, pushId, entries: [entry] });
		const answer = refusalFacts(await session.nextFrame());
		await expectNoFurtherFrame(session, pushId, entry);
		return answer;
	} finally {
		await closeSessionAndWait(session.socket);
	}
}

// Sends the entry in `publish-batch` and returns every frame for it. An
// accepted entry receives a second frame: the request for its bytes or the
// answer of its commit.
async function admit(token: string, pushId: PushId, entry: PublicationEntry) {
	const session = await openCommitSession(token, undefined, publicationSession);
	try {
		session.send({ op: 'publish-batch', pushId, entries: [entry] });
		const first = refusalFacts(await session.nextFrame());
		const frames =
			first.ev === 'publication-accepted'
				? [first, refusalFacts(await session.nextFrame())]
				: [first];
		await expectNoFurtherFrame(session, pushId, entry);
		return frames;
	} finally {
		await closeSessionAndWait(session.socket);
	}
}

// Subscribes to an operation whose identity does not match its entry, and
// fails when any frame arrives before the refusal of that subscription.
async function expectNoFurtherFrame(
	session: CommitConversation,
	pushId: PushId,
	entry: PublicationEntry
) {
	const sentinel = uploadIdSchema.parse('f'.repeat(64));
	session.send({
		op: 'subscribe-publication',
		pushId,
		entries: [{ ...entry, operationId: sentinel }]
	});
	expect(refusalFacts(await session.nextFrame())).toStrictEqual({
		ev: 'publication-refused',
		uploadId: sentinel,
		reason: 'parameters-changed',
		status: StatusCodes.CONFLICT,
		hasMessage: true
	});
}

// Commits an entry's uploaded bytes and runs verification. Returns the commit's
// status, or the verdict that failed the commit.
async function commitOutcome(token: string, uploadId: UploadId) {
	try {
		const response = await commitUpload(token, uploadId);
		return response.status;
	} catch (error) {
		if (error instanceof CommitVerdictError) {
			return error.verdict;
		}
		throw error;
	}
}

// Commits a path with the NAR `lost`, deletes that NAR, and stages a commit of
// the path with another NAR for verification. The commit waits for
// verification, so the caller decides when verification runs.
async function lostPathUpload(token: string, label: string) {
	const lost = await verifiableNar(`${label}-lost`);
	await commitPath(
		token,
		uploadMetadata({
			fileSize: lost.narBytes.byteLength,
			fileHash: lost.fileHash,
			narHash: lost.narHash,
			narSize: lost.narSize
		}),
		lost
	);
	const canonical = await currentNarObjectKey(lost.narHash);
	const stored = await env.BLOBS.get(canonical);
	if (stored === null) {
		throw new Error('Expected the canonical NAR');
	}
	const lostBytes = await stored.arrayBuffer();
	await env.BLOBS.delete(canonical);
	const nar = await verifiableNar(`${label}-replacement`);
	const metadata = uploadMetadata({
		fileSize: nar.narBytes.byteLength,
		fileHash: nar.fileHash,
		narHash: nar.narHash,
		narSize: nar.narSize
	});
	const [planned] = await plannedEntries(token, '/uploads/plan', [
		uploadPathNegotiation(metadata)
	]);
	if (planned === undefined) {
		throw new Error('Expected a planned entry');
	}
	const entry = {
		...planned,
		blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
	};
	await admit(token, testPushId, entry);
	await putNarBytes(
		publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
		nar
	);
	const committed = await commitUpload(token, entry.operationId, {
		cache: defaultCache(),
		wait: false
	});
	return { lost, canonical, lostBytes, nar, metadata, entry, committed };
}

// The start of the first statement of a charge batch.
const chargeGateQuery =
	'select "tenant"."status", "tenant_usage"."tenant" from "tenant"';

// The path's local row, its D1 reference edges and the generations of its
// queued replacement cleanups, in generation order.
async function pathRowAndEdges(storePathHash: StorePathHash) {
	const edges = await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
		.select({
			generation: d1Schema.blobReference.generation,
			narHash: d1Schema.blobReference.narHash
		})
		.from(d1Schema.blobReference)
		.where(eq(d1Schema.blobReference.storePathHash, storePathHash))
		.orderBy(d1Schema.blobReference.generation)
		.all();
	const local = await runInDurableObject(currentServer(), (instance) => {
		const { db } = instance.context;
		const cleanups = schema.replacementChargeCleanups;
		return Promise.resolve({
			row: db
				.select({
					generation: schema.narInfos.generation,
					narHash: schema.narInfos.narHash
				})
				.from(schema.narInfos)
				.where(eq(schema.narInfos.storePathHash, storePathHash))
				.get(),
			cleanups: db
				.select({ generation: cleanups.generation })
				.from(cleanups)
				.where(eq(cleanups.storePathHash, storePathHash))
				.orderBy(cleanups.generation)
				.all()
				.map((cleanup) => cleanup.generation)
		});
	});
	return { row: local.row, edges, cleanups: local.cleanups };
}

describe('publication subscriptions to terminal operations', () => {
	// Most of these tests make an accepted publication overdue and expect a
	// replay or their own expiry run to expire it.
	beforeEach(async () => {
		vi.setSystemTime(vi.getRealSystemTime());
		await resetTestServer();
		ignoreAlarmsUntilTestFinishes();
	});

	it('refuses with generation-conflict a subscription to a completed operation whose cache was deleted', async () => {
		const token = await initialise();
		const created = await authorisedFetch('/caches/gone', token, {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ access: 'public', priority: 50 })
		});
		expect(created.status).toBe(StatusCodes.OK);
		const { entry, pushId, cache } = await completedPublication(
			token,
			'publication-gone-cache',
			{ cacheName: 'gone' }
		);
		const removed = await authorisedFetch('/caches/gone?force=true', token, {
			method: 'DELETE'
		});
		expect(removed.status).toBe(StatusCodes.OK);
		expect(await subscribe(token, cache, pushId, entry)).toStrictEqual({
			ev: 'publication-refused',
			uploadId: entry.operationId,
			reason: 'generation-conflict',
			status: StatusCodes.CONFLICT,
			hasMessage: true
		});
	});

	it('refuses an expired operation with recovery-expired and logs no warning', async () => {
		const token = await initialise();
		const [entry] = await plannedEntries(token, '/uploads/plan', [
			distinctPath('1')
		]);
		if (entry === undefined) {
			throw new Error('Expected a planned entry');
		}
		expect(await admit(token, testPushId, entry)).toStrictEqual([
			{ ev: 'publication-accepted', uploadId: entry.operationId },
			{ ev: 'upload-required', uploadId: entry.operationId }
		]);
		await runInDurableObject(currentServer(), (instance) => {
			instance.context.db
				.update(schema.publicationOperations)
				.set({ state: 'expired' })
				.where(eq(schema.publicationOperations.id, entry.operationId))
				.run();
			return Promise.resolve();
		});
		const capture = startCapture();
		try {
			const frame = await subscribe(token, undefined, testPushId, entry);

			expect({ frame, logged: atWarningOrAbove(capture.logs) }).toStrictEqual({
				frame: {
					ev: 'publication-refused',
					uploadId: entry.operationId,
					reason: 'recovery-expired',
					status: StatusCodes.SERVICE_UNAVAILABLE,
					hasMessage: true
				},
				logged: []
			});
		} finally {
			capture.stop();
		}
	});

	it.each([
		{ op: 'subscribe-publication', when: 'before expiry runs' },
		{ op: 'publish-batch', when: 'before expiry runs' },
		{
			op: 'subscribe-publication',
			when: 'while expiry waits for its retry time'
		}
	] as const)(
		'answers $op for a committed generation after the recovery deadline $when',
		async ({ op, when }) => {
			const token = await initialise();
			const { entry, path, pushId } = await completedPublication(
				token,
				`publication-late-${op}-${when}`,
				{ isConfirmationPending: true }
			);
			await runInDurableObject(currentServer(), async (instance, state) => {
				instance.context.db
					.update(schema.publicationOperations)
					.set({ recoveryDeadline: new Date(Date.now() - 1).toISOString() })
					.where(eq(schema.publicationOperations.id, entry.operationId))
					.run();
				if (when !== 'before expiry runs') {
					await state.storage.put(
						'maintenance:publication-expiry-retry-at',
						Date.now() + 10 * 60 * 1000
					);
				}
			});
			const watch = new ExpiryWatch();
			let answer;
			let expiry;
			try {
				answer = await subscribe(token, undefined, pushId, entry, op);
				expiry = await watch.calls();
			} finally {
				watch.restore();
			}
			const { operations } = await snapshot();
			expect({
				answer,
				expiry,
				states: operations.map((operation) => operation.state)
			}).toStrictEqual({
				answer: {
					ev: 'settled',
					uploadId: entry.operationId,
					response: {
						storePathHash: path.storePathHash,
						narHash: path.narHash,
						status: 'already-present'
					},
					grace: {}
				},
				expiry: { operations: [entry.operationId], runs: 0 },
				states: ['servable']
			});
		}
	);

	it('reads whether an expiring generation is committed outside the input gate', async () => {
		const token = await initialise();
		const { entry, path, pushId } = await completedPublication(
			token,
			'publication-expiry-committed-outside-gate',
			{ isConfirmationPending: true }
		);
		const probe = new GateProbe();
		const spies = await runInDurableObject(currentServer(), (instance) => {
			instance.context.db
				.update(schema.publicationOperations)
				.set({ recoveryDeadline: new Date(Date.now() - 1).toISOString() })
				.where(eq(schema.publicationOperations.id, entry.operationId))
				.run();
			const isGenerationCharged = vi
				.spyOn(CommitPipelineService.prototype, 'isGenerationCharged')
				.mockImplementationOnce(function (
					this: CommitPipelineService,
					...arguments_
				) {
					isGenerationCharged.mockRestore();
					return probe.around(() => this.isGenerationCharged(...arguments_));
				});
			return Promise.resolve([
				probe.watch(instance.context),
				isGenerationCharged
			]);
		});
		const session = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		const watch = new ExpiryWatch();
		try {
			session.send({ op: 'subscribe-publication', pushId, entries: [entry] });
			const first = session.nextFrame();
			const stopped = await probe.first(first);
			// Another request reaches the object while the read waits.
			const during = await snapshot();
			await probe.pause.release();
			const answer = refusalFacts(await first);
			const after = await snapshot();
			expect({
				stopped,
				calls: probe.calls,
				during: during.operations.map((operation) => operation.state),
				answer,
				expiry: await watch.calls(),
				after: after.operations.map((operation) => operation.state)
			}).toStrictEqual({
				stopped: 'stopped',
				calls: [false],
				during: ['accepted'],
				answer: {
					ev: 'settled',
					uploadId: entry.operationId,
					response: {
						storePathHash: path.storePathHash,
						narHash: path.narHash,
						status: 'already-present'
					},
					grace: {}
				},
				expiry: { operations: [entry.operationId], runs: 0 },
				after: ['servable']
			});
		} finally {
			watch.restore();
			await probe.pause.release();
			for (const spy of spies) {
				spy.mockRestore();
			}
			await closeSessionAndWait(session.socket);
		}
	});

	it("deletes an expired operation's staged object outside the input gate", async () => {
		const token = await initialise();
		const [entry] = await plannedEntries(token, '/uploads/plan', [
			distinctPath('k')
		]);
		if (entry === undefined) {
			throw new Error('Expected a planned entry');
		}
		expect(await admit(token, testPushId, entry)).toStrictEqual([
			{ ev: 'publication-accepted', uploadId: entry.operationId },
			{ ev: 'upload-required', uploadId: entry.operationId }
		]);
		const staged = r2ObjectKeySchema.parse(
			publicationStagingKey(fixtureTenant, testPushId, entry.operationId)
		);
		await env.BLOBS.put(staged, new Uint8Array([1, 2, 3]));
		const probe = new GateProbe();
		const spies = await runInDurableObject(currentServer(), (instance) => {
			const deadline = new Date(Date.now() - 1).toISOString();
			instance.context.db
				.update(schema.publicationOperations)
				.set({ recoveryDeadline: deadline })
				.where(eq(schema.publicationOperations.id, entry.operationId))
				.run();
			instance.context.db
				.update(schema.pendingUploads)
				.set({ recoveryDeadline: deadline })
				.where(eq(schema.pendingUploads.id, entry.operationId))
				.run();
			const blobs = instance.context.env.BLOBS;
			const originalDelete = blobs.delete.bind(blobs);
			const deletion = vi
				.spyOn(blobs, 'delete')
				.mockImplementation((keys) =>
					keys === staged
						? probe.around(() => originalDelete(keys))
						: originalDelete(keys)
				);
			return Promise.resolve([probe.watch(instance.context), deletion]);
		});
		const session = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		const watch = new ExpiryWatch();
		try {
			session.send({
				op: 'subscribe-publication',
				pushId: testPushId,
				entries: [entry]
			});
			const first = session.nextFrame();
			const stopped = await probe.first(first);
			// Another request reaches the object while the delete waits.
			const during = await snapshot();
			await probe.pause.release();
			const answer = refusalFacts(await first);
			const after = await snapshot();
			expect({
				stopped,
				calls: probe.calls,
				during: {
					states: during.operations.map((operation) => operation.state),
					pending: during.pending.length
				},
				answer,
				expiry: await watch.calls(),
				after: {
					states: after.operations.map((operation) => operation.state),
					isStaged: (await env.BLOBS.head(staged)) !== null
				}
			}).toStrictEqual({
				stopped: 'stopped',
				calls: [false],
				during: { states: ['expired'], pending: 0 },
				answer: {
					ev: 'publication-refused',
					uploadId: entry.operationId,
					reason: 'recovery-expired',
					status: StatusCodes.SERVICE_UNAVAILABLE,
					hasMessage: true
				},
				expiry: { operations: [entry.operationId], runs: 0 },
				after: { states: ['expired'], isStaged: false }
			});
		} finally {
			watch.restore();
			await probe.pause.release();
			for (const spy of spies) {
				spy.mockRestore();
			}
			await closeSessionAndWait(session.socket);
		}
	});

	it('completes an expiring operation whose generation is committed but whose narinfo object is missing', async () => {
		const token = await initialise();
		const { entry, path, pushId } = await completedPublication(
			token,
			'publication-expiry-committed-unpublished',
			{ isConfirmationPending: true }
		);
		// The Durable Object stopped after the commit's D1 charge and before it
		// published the narinfo object.
		await runInDurableObject(currentServer(), async (instance) => {
			const cache = instance.context.cacheRepository.require(defaultCache());
			await env.BLOBS.delete(
				new NarInfoObjectsService(instance.context).objectKey(
					cache,
					path.storePathHash
				)
			);
			instance.context.db
				.update(schema.publicationOperations)
				.set({ recoveryDeadline: new Date(Date.now() - 1).toISOString() })
				.where(eq(schema.publicationOperations.id, entry.operationId))
				.run();
		});
		const watch = new ExpiryWatch();
		let answer;
		let expiry;
		try {
			answer = await subscribe(token, undefined, pushId, entry);
			expiry = await watch.calls();
		} finally {
			watch.restore();
		}
		const after = await snapshot();
		expect({
			answer,
			expiry,
			states: after.operations.map((operation) => operation.state),
			pending: after.pending.length
		}).toStrictEqual({
			answer: {
				ev: 'settled',
				uploadId: entry.operationId,
				response: {
					storePathHash: path.storePathHash,
					narHash: path.narHash,
					status: 'already-present'
				},
				grace: {}
			},
			expiry: { operations: [entry.operationId], runs: 0 },
			states: ['servable'],
			pending: 0
		});
	});

	it('expires an operation whose committed path has lost its NAR and keeps the path', async () => {
		const token = await initialise();
		const { entry, path } = await completedPublication(
			token,
			'publication-expiry-nar-missing',
			{ isConfirmationPending: true }
		);
		await env.BLOBS.delete(await currentNarObjectKey(path.narHash));
		const enqueued: unknown[] = [];
		const expired = await runInDurableObject(
			currentServer(),
			async (instance) => {
				instance.context.db
					.update(schema.publicationOperations)
					.set({ recoveryDeadline: new Date(Date.now() - 1).toISOString() })
					.where(eq(schema.publicationOperations.id, entry.operationId))
					.run();
				const reconcile = vi
					.spyOn(ReconcileQueueService.prototype, 'enqueue')
					.mockImplementation((_origin, targets) => {
						enqueued.push(...targets);
						return Promise.resolve();
					});
				try {
					await asOneInvocation(() =>
						verificationOf(instance).expirePublications(rootLogger())
					);
				} finally {
					reconcile.mockRestore();
				}
				return {
					state: new PublicationStore(instance.context).get(entry.operationId)
						?.state,
					narInfos: instance.context.db
						.select({
							storePathHash: schema.narInfos.storePathHash,
							generation: schema.narInfos.generation
						})
						.from(schema.narInfos)
						.all()
				};
			}
		);
		expect({ expired, enqueued }).toStrictEqual({
			expired: {
				state: 'expired',
				narInfos: [{ storePathHash: path.storePathHash, generation: 0 }]
			},
			enqueued: []
		});
	});

	it('expires an operation whose path demotion removes after expiry checks it', async () => {
		const token = await initialise();
		const { entry, path } = await completedPublication(
			token,
			'publication-expiry-demoted',
			{ isConfirmationPending: true }
		);
		const narObjectKey = await currentNarObjectKey(path.narHash);
		const demotion = vi
			.spyOn(NarInfoObjectsService.prototype, 'servableNarInfoVersions')
			.mockImplementationOnce(async function (
				this: NarInfoObjectsService,
				cache,
				hashes,
				options
			) {
				// Vitest removes a once implementation before calling it, so this call
				// runs the real probe.
				const versions = await this.servableNarInfoVersions(
					cache,
					hashes,
					options
				);
				await env.BLOBS.delete(narObjectKey);
				await this.demoteUnbacked(cache, path.storePathHash, path.narHash);
				return versions;
			});
		const expired = await runInDurableObject(
			currentServer(),
			async (instance) => {
				instance.context.db
					.update(schema.publicationOperations)
					.set({ recoveryDeadline: new Date(Date.now() - 1).toISOString() })
					.where(eq(schema.publicationOperations.id, entry.operationId))
					.run();
				try {
					await asOneInvocation(() =>
						verificationOf(instance).expirePublications(rootLogger())
					);
				} finally {
					demotion.mockRestore();
				}
				const cache = instance.context.cacheRepository.require(defaultCache());
				return {
					state: new PublicationStore(instance.context).get(entry.operationId)
						?.state,
					narInfos: instance.context.db
						.select({
							storePathHash: schema.narInfos.storePathHash,
							generation: schema.narInfos.generation
						})
						.from(schema.narInfos)
						.all(),
					isNarInfoObjectPresent:
						(await env.BLOBS.head(
							new NarInfoObjectsService(instance.context).objectKey(
								cache,
								path.storePathHash
							)
						)) !== null
				};
			}
		);
		expect(expired).toStrictEqual({
			state: 'expired',
			narInfos: [{ storePathHash: path.storePathHash, generation: 0 }],
			isNarInfoObjectPresent: false
		});
	});

	it('completes an expiring operation whose narinfo object is being published', async () => {
		const token = await initialise();
		const nar = await verifiableNar('publication-expiry-publishing');
		const [planned] = await plannedEntries(token, '/uploads/plan', [
			uploadPathNegotiation(
				uploadMetadata({
					fileSize: nar.narBytes.byteLength,
					fileHash: nar.fileHash,
					narHash: nar.narHash,
					narSize: nar.narSize
				})
			)
		]);
		if (planned === undefined) {
			throw new Error('Expected a planned entry');
		}
		const blob = { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength };
		const entry = { ...planned, blob };
		await putNarBytes(
			publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
			nar
		);
		await admit(token, testPushId, entry);
		const claim = await currentServer().claimVerificationBatch(
			10,
			Number.MAX_SAFE_INTEGER
		);
		// Verification has charged the commit and stops before it publishes the
		// narinfo object. The recovery deadline then passes and expiry runs.
		const publication = new DurableObjectPause();
		const isPublished = vi
			.spyOn(NarInfoObjectsService.prototype, 'publishNarInfoObjectWhile')
			.mockImplementationOnce(async function (
				this: NarInfoObjectsService,
				...arguments_
			) {
				isPublished.mockRestore();
				await publication.stop();
				return this.publishNarInfoObjectWhile(...arguments_);
			});
		try {
			const recorded = currentServer().recordVerifications(claim.owner, [
				{
					uploadId: entry.operationId,
					verdict: { kind: 'verified', verification: { ok: true, ...blob } }
				}
			]);
			await publication.reached();
			const inherited = await runInDurableObject(
				currentServer(),
				async (instance) => {
					const deadline = new Date(Date.now() - 1).toISOString();
					instance.context.db
						.update(schema.publicationOperations)
						.set({ recoveryDeadline: deadline })
						.where(eq(schema.publicationOperations.id, entry.operationId))
						.run();
					instance.context.db
						.update(schema.pendingUploads)
						.set({ recoveryDeadline: deadline })
						.where(eq(schema.pendingUploads.id, entry.operationId))
						.run();
					const inheritance = vi.spyOn(
						AttestationsService.prototype,
						'queueInheritance'
					);
					try {
						await asOneInvocation(() =>
							verificationOf(instance).expirePublications(rootLogger())
						);
						return {
							calls: inheritance.mock.calls.map(
								([, storePathHash, generation, narHash, uploadId]) => ({
									storePathHash,
									generation,
									narHash,
									uploadId
								})
							),
							generation: instance.context.db
								.select({ generation: schema.narInfos.generation })
								.from(schema.narInfos)
								.get()?.generation
						};
					} finally {
						inheritance.mockRestore();
					}
				}
			);
			const expired = await snapshot();
			await publication.release();
			await recorded;
			expect({
				expired: {
					states: expired.operations.map((operation) => operation.state),
					pending: expired.pending.length,
					inherited: inherited.calls
				},
				answer: await subscribe(token, undefined, testPushId, entry)
			}).toStrictEqual({
				expired: {
					states: ['servable'],
					pending: 0,
					inherited: [
						{
							storePathHash: entry.metadata.storePathHash,
							generation: inherited.generation,
							narHash: entry.metadata.narHash,
							uploadId: entry.operationId
						}
					]
				},
				answer: {
					ev: 'settled',
					uploadId: entry.operationId,
					response: {
						storePathHash: entry.metadata.storePathHash,
						narHash: entry.metadata.narHash,
						status: 'already-present'
					},
					grace: {}
				}
			});
		} finally {
			isPublished.mockRestore();
			await publication.release();
		}
	});

	it('reads an expiring operation again when another commit of its reservation is charged before the gate', async () => {
		const token = await initialise();
		const nar = await verifiableNar('publication-expiry-shared-charge');
		const path = uploadPathNegotiation(
			uploadMetadata({
				fileSize: nar.narBytes.byteLength,
				fileHash: nar.fileHash,
				narHash: nar.narHash,
				narSize: nar.narSize
			})
		);
		const [expiring] = await plannedEntries(token, '/uploads/plan', [path]);
		const [sharing] = await plannedEntries(token, '/uploads/plan', [path], {
			name: rootNameSchema.parse('run'),
			retention: { kind: 'inherit' }
		});
		if (expiring === undefined || sharing === undefined) {
			throw new Error('Expected two planned entries');
		}
		const blob = { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength };
		// Both operations start their commits, which share one reservation.
		for (const entry of [expiring, sharing]) {
			await putNarBytes(
				publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
				nar
			);
			await admit(token, testPushId, { ...entry, blob });
		}
		const claim = await currentServer().claimVerificationBatch(
			10,
			Number.MAX_SAFE_INTEGER
		);
		// Expiry reads the generation as uncharged and stops before its gate.
		// The other operation's verification then charges the generation and
		// stops before it publishes the narinfo object, so its commit still
		// shares the reservation at expiry's gate.
		const read = new DurableObjectPause();
		const isCharged = vi
			.spyOn(CommitPipelineService.prototype, 'isGenerationCharged')
			.mockImplementationOnce(async function (
				this: CommitPipelineService,
				...arguments_
			) {
				isCharged.mockRestore();
				const wasCharged = await this.isGenerationCharged(...arguments_);
				await read.stop();
				return wasCharged;
			});
		const publication = new DurableObjectPause();
		const isPublished = vi
			.spyOn(NarInfoObjectsService.prototype, 'publishNarInfoObjectWhile')
			.mockImplementationOnce(async function (
				this: NarInfoObjectsService,
				...arguments_
			) {
				isPublished.mockRestore();
				await publication.stop();
				return this.publishNarInfoObjectWhile(...arguments_);
			});
		try {
			const expiry = runInDurableObject(currentServer(), async (instance) => {
				const deadline = new Date(Date.now() - 1).toISOString();
				instance.context.db
					.update(schema.publicationOperations)
					.set({ recoveryDeadline: deadline })
					.where(eq(schema.publicationOperations.id, expiring.operationId))
					.run();
				instance.context.db
					.update(schema.pendingUploads)
					.set({ recoveryDeadline: deadline })
					.where(eq(schema.pendingUploads.id, expiring.operationId))
					.run();
				await asOneInvocation(() =>
					verificationOf(instance).expirePublications(rootLogger())
				);
			});
			await read.reached();
			const recorded = currentServer().recordVerifications(claim.owner, [
				{
					uploadId: sharing.operationId,
					verdict: { kind: 'verified', verification: { ok: true, ...blob } }
				}
			]);
			await publication.reached();
			await read.release();
			await expiry;
			const expired = await snapshot();
			await publication.release();
			await recorded;
			expect(
				Object.fromEntries(
					expired.operations.map((operation) => [operation.id, operation.state])
				)
			).toStrictEqual({
				[expiring.operationId]: 'servable',
				[sharing.operationId]: 'accepted'
			});
		} finally {
			isCharged.mockRestore();
			isPublished.mockRestore();
			await read.release();
			await publication.release();
		}
	});

	it.each([
		{ pass: 'a replay', isRun: false },
		{ pass: 'the expiry run', isRun: true }
	])(
		'expires the operation and sends its verdict when the cleanup after the gate of $pass fails',
		async ({ isRun }) => {
			const token = await initialise();
			const nar = await verifiableNar(
				`publication-expiry-verdict-failure-${String(isRun)}`
			);
			const [planned] = await plannedEntries(token, '/uploads/plan', [
				uploadPathNegotiation(
					uploadMetadata({
						fileSize: nar.narBytes.byteLength,
						fileHash: nar.fileHash,
						narHash: nar.narHash,
						narSize: nar.narSize
					})
				)
			]);
			if (planned === undefined) {
				throw new Error('Expected a planned entry');
			}
			const entry = {
				...planned,
				blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
			};
			await putNarBytes(
				publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
				nar
			);
			const session = await openCommitSession(
				token,
				undefined,
				publicationSession
			);
			try {
				session.send({
					op: 'publish-batch',
					pushId: testPushId,
					entries: [entry]
				});
				await session.nextFrame();
				await session.nextFrame();
				const expiry = await runInDurableObject(
					currentServer(),
					async (instance, state) => {
						const deadline = new Date(Date.now() - 1).toISOString();
						instance.context.db
							.update(schema.publicationOperations)
							.set({ recoveryDeadline: deadline })
							.where(eq(schema.publicationOperations.id, entry.operationId))
							.run();
						instance.context.db
							.update(schema.pendingUploads)
							.set({ recoveryDeadline: deadline })
							.where(eq(schema.pendingUploads.id, entry.operationId))
							.run();
						// The D1 write that concludes the upload fails after the gate.
						const conclusion = vi
							.spyOn(UploadStateService.prototype, 'concludeClearedUpload')
							.mockRejectedValueOnce(new PublicationExpiryFault());
						try {
							await asOneInvocation(() =>
								isRun
									? verificationOf(instance).expirePublications(rootLogger())
									: verificationOf(instance).expireOperation(
											rootLogger(),
											entry.operationId
										)
							);
						} finally {
							conclusion.mockRestore();
						}
						return {
							state: new PublicationStore(instance.context).get(
								entry.operationId
							)?.state,
							retryAt: await state.storage.get(
								'maintenance:publication-expiry-retry-at'
							),
							cursor: await state.storage.get(
								'maintenance:publication-expiry-cursor'
							)
						};
					}
				);
				// The next frame is the verdict. Without it, the answer to this
				// subscription would come first.
				session.send({
					op: 'subscribe-publication',
					pushId: testPushId,
					entries: [entry]
				});
				expect({
					expiry,
					frame: refusalFacts(await session.nextFrame())
				}).toStrictEqual({
					expiry: { state: 'expired', retryAt: undefined, cursor: undefined },
					frame: {
						ev: 'verdict',
						uploadId: entry.operationId,
						status: 'absent',
						grace: {}
					}
				});
			} finally {
				await closeSessionAndWait(session.socket);
			}
		}
	);

	it('publishes the narinfo object of an expiring operation again after the publish fails', async () => {
		const token = await initialise();
		const nar = await verifiableNar('publication-expiry-publish-failure');
		const [planned] = await plannedEntries(token, '/uploads/plan', [
			uploadPathNegotiation(
				uploadMetadata({
					fileSize: nar.narBytes.byteLength,
					fileHash: nar.fileHash,
					narHash: nar.narHash,
					narSize: nar.narSize
				})
			)
		]);
		if (planned === undefined) {
			throw new Error('Expected a planned entry');
		}
		const blob = { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength };
		const entry = { ...planned, blob };
		await putNarBytes(
			publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
			nar
		);
		const expiryRun = (instance: CupboardServer) =>
			asOneInvocation(async () => {
				await verificationOf(instance).expirePublications(rootLogger());
				const cache = instance.context.cacheRepository.require(defaultCache());
				const object = await env.BLOBS.head(
					new NarInfoObjectsService(instance.context).objectKey(
						cache,
						entry.metadata.storePathHash
					)
				);
				return {
					state: new PublicationStore(instance.context).get(entry.operationId)
						?.state,
					pending: instance.context.db
						.select({ id: schema.pendingUploads.id })
						.from(schema.pendingUploads)
						.all().length,
					isPublished: object !== null
				};
			});
		const session = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		try {
			session.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [entry]
			});
			const admitted = [
				refusalFacts(await session.nextFrame()),
				refusalFacts(await session.nextFrame())
			];
			const claim = await currentServer().claimVerificationBatch(
				10,
				Number.MAX_SAFE_INTEGER
			);
			// Verification charges the commit and stops before it publishes the
			// narinfo object. The recovery deadline then passes.
			const publication = new DurableObjectPause();
			const isPublished = vi
				.spyOn(NarInfoObjectsService.prototype, 'publishNarInfoObjectWhile')
				.mockImplementationOnce(async function (
					this: NarInfoObjectsService,
					...arguments_
				) {
					isPublished.mockRestore();
					await publication.stop();
					return this.publishNarInfoObjectWhile(...arguments_);
				});
			try {
				const recorded = currentServer().recordVerifications(claim.owner, [
					{
						uploadId: entry.operationId,
						verdict: { kind: 'verified', verification: { ok: true, ...blob } }
					}
				]);
				await publication.reached();
				const failed = await runInDurableObject(
					currentServer(),
					async (instance) => {
						const deadline = new Date(Date.now() - 1).toISOString();
						instance.context.db
							.update(schema.publicationOperations)
							.set({ recoveryDeadline: deadline })
							.where(eq(schema.publicationOperations.id, entry.operationId))
							.run();
						instance.context.db
							.update(schema.pendingUploads)
							.set({ recoveryDeadline: deadline })
							.where(eq(schema.pendingUploads.id, entry.operationId))
							.run();
						const put = vi
							.spyOn(NarInfoObjectsService.prototype, 'putNarInfoObject')
							.mockRejectedValueOnce(new PublicationExpiryFault());
						try {
							return await expiryRun(instance);
						} finally {
							put.mockRestore();
						}
					}
				);
				// The retry time passes, and the next expiry run publishes the
				// object.
				const retried = await runInDurableObject(
					currentServer(),
					async (instance, state) => {
						await state.storage.delete(
							'maintenance:publication-expiry-retry-at'
						);
						return expiryRun(instance);
					}
				);
				const frame = refusalFacts(await session.nextFrame());
				await publication.release();
				await recorded;
				expect({ admitted, failed, retried, frame }).toStrictEqual({
					admitted: [
						{ ev: 'publication-accepted', uploadId: entry.operationId },
						{
							ev: 'deferred',
							uploadId: entry.operationId,
							storePathHash: entry.metadata.storePathHash,
							narHash: entry.metadata.narHash,
							grace: {}
						}
					],
					failed: { state: 'accepted', pending: 1, isPublished: false },
					retried: { state: 'servable', pending: 0, isPublished: true },
					frame: {
						ev: 'verdict',
						uploadId: entry.operationId,
						status: 'servable',
						grace: {}
					}
				});
			} finally {
				isPublished.mockRestore();
				await publication.release();
			}
		} finally {
			await closeSessionAndWait(session.socket);
		}
	});

	it('completes an expiring operation whose charged generation another started commit shares', async () => {
		const token = await initialise();
		const nar = await verifiableNar('publication-expiry-shared-charged');
		const path = uploadPathNegotiation(
			uploadMetadata({
				fileSize: nar.narBytes.byteLength,
				fileHash: nar.fileHash,
				narHash: nar.narHash,
				narSize: nar.narSize
			})
		);
		const [expiring] = await plannedEntries(token, '/uploads/plan', [path]);
		const [live] = await plannedEntries(token, '/uploads/plan', [path], {
			name: rootNameSchema.parse('run'),
			retention: { kind: 'inherit' }
		});
		if (expiring === undefined || live === undefined) {
			throw new Error('Expected two planned entries');
		}
		const blob = { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength };
		// Both operations start their commits, which share one reservation.
		for (const entry of [expiring, live]) {
			await putNarBytes(
				publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
				nar
			);
			await admit(token, testPushId, { ...entry, blob });
		}
		const claim = await currentServer().claimVerificationBatch(
			10,
			Number.MAX_SAFE_INTEGER
		);
		// The expiring operation's verification charges the commit and stops
		// before it publishes the narinfo object.
		const publication = new DurableObjectPause();
		const isPublished = vi
			.spyOn(NarInfoObjectsService.prototype, 'publishNarInfoObjectWhile')
			.mockImplementationOnce(async function (
				this: NarInfoObjectsService,
				...arguments_
			) {
				isPublished.mockRestore();
				await publication.stop();
				return this.publishNarInfoObjectWhile(...arguments_);
			});
		try {
			const recorded = currentServer().recordVerifications(claim.owner, [
				{
					uploadId: expiring.operationId,
					verdict: { kind: 'verified', verification: { ok: true, ...blob } }
				}
			]);
			await publication.reached();
			const outcome = await runInDurableObject(
				currentServer(),
				async (instance) => {
					const deadline = new Date(Date.now() - 1).toISOString();
					instance.context.db
						.update(schema.publicationOperations)
						.set({ recoveryDeadline: deadline })
						.where(eq(schema.publicationOperations.id, expiring.operationId))
						.run();
					instance.context.db
						.update(schema.pendingUploads)
						.set({ recoveryDeadline: deadline })
						.where(eq(schema.pendingUploads.id, expiring.operationId))
						.run();
					await asOneInvocation(() =>
						verificationOf(instance).expirePublications(rootLogger())
					);
					const cache =
						instance.context.cacheRepository.require(defaultCache());
					const store = new PublicationStore(instance.context);
					const object = await env.BLOBS.head(
						new NarInfoObjectsService(instance.context).objectKey(
							cache,
							path.storePathHash
						)
					);
					return {
						expiring: store.get(expiring.operationId)?.state,
						live: store.get(live.operationId)?.state,
						narInfos: instance.context.db
							.select({ storePathHash: schema.narInfos.storePathHash })
							.from(schema.narInfos)
							.all(),
						isPublished: object !== null
					};
				}
			);
			await publication.release();
			await recorded;
			expect(outcome).toStrictEqual({
				expiring: 'servable',
				live: 'accepted',
				narInfos: [{ storePathHash: path.storePathHash }],
				isPublished: true
			});
		} finally {
			isPublished.mockRestore();
			await publication.release();
		}
	});

	it('refuses with parameters-changed a subscription with no record whose identity does not match', async () => {
		const token = await initialise();
		const [entry] = await plannedEntries(token, '/uploads/plan', [
			distinctPath('1')
		]);
		if (entry === undefined) {
			throw new Error('Expected a planned entry');
		}
		expect(
			await subscribe(token, undefined, testPushId, {
				...entry,
				metadata: { ...entry.metadata, narSize: entry.metadata.narSize + 1 }
			})
		).toStrictEqual({
			ev: 'publication-refused',
			uploadId: entry.operationId,
			reason: 'parameters-changed',
			status: StatusCodes.CONFLICT,
			hasMessage: true
		});
	});

	it('answers a subscription from the state after a repair during the reads for a served path', async () => {
		const token = await initialise();
		const { entry, pushId } = await completedPublication(
			token,
			'publication-replay-repaired'
		);
		// A repair accepts the operation again while the replay reads the
		// narinfo for its served path, and the path is deleted.
		const read = await runInDurableObject(currentServer(), (instance) => {
			const { db } = instance.context;
			const cache = db.select().from(schema.cacheIdentities).get();
			if (cache === undefined) {
				throw new Error('Expected the default cache');
			}
			const staged = r2ObjectKeySchema.parse(
				publicationStagingKey(fixtureTenant, pushId, entry.operationId)
			);
			const createdAt = isoTimestamp(new Date());
			const expiresAt = isoTimestamp(new Date(Date.now() + 60_000));
			const spy = vi.spyOn(
				NarInfoObjectsService.prototype,
				'committedNarInfoRow'
			);
			spy.mockImplementationOnce(() => {
				db.update(schema.publicationOperations)
					.set({ state: 'accepted' })
					.where(eq(schema.publicationOperations.id, entry.operationId))
					.run();
				db.insert(schema.pendingUploads)
					.values({
						id: entry.operationId,
						cacheId: cache.id,
						narHash: entry.metadata.narHash,
						r2Key: staged,
						metadataJson: JSON.stringify(entry.metadata),
						createdAt,
						expiresAt
					})
					.run();
				return Promise.resolve(undefined);
			});
			return Promise.resolve(spy);
		});
		try {
			expect(await subscribe(token, undefined, pushId, entry)).toStrictEqual({
				ev: 'publication-refused',
				uploadId: entry.operationId,
				reason: 'resend',
				status: StatusCodes.SERVICE_UNAVAILABLE,
				hasMessage: true
			});
		} finally {
			read.mockRestore();
		}
	});

	it('asks a subscription to resend when its completed path is deleted after the replay proves it served', async () => {
		const token = await initialise();
		const { entry, pushId } = await completedPublication(
			token,
			'publication-replay-deleted-late'
		);
		const committed = await runInDurableObject(currentServer(), (instance) => {
			const { db } = instance.context;
			const spy = vi.spyOn(
				NarInfoObjectsService.prototype,
				'committedNarInfoRow'
			);
			spy.mockImplementationOnce(function (
				this: NarInfoObjectsService,
				...arguments_
			) {
				spy.mockRestore();
				// The path is deleted after the replay proves it served.
				db.delete(schema.narInfos)
					.where(
						eq(schema.narInfos.storePathHash, entry.metadata.storePathHash)
					)
					.run();
				return this.committedNarInfoRow(...arguments_);
			});
			return Promise.resolve(spy);
		});
		try {
			expect(await subscribe(token, undefined, pushId, entry)).toStrictEqual({
				ev: 'publication-refused',
				uploadId: entry.operationId,
				reason: 'resend',
				status: StatusCodes.SERVICE_UNAVAILABLE,
				hasMessage: true
			});
		} finally {
			committed.mockRestore();
		}
	});

	it('sends a settled frame when a completed path is recommitted with its NAR during the replay', async () => {
		const token = await initialise();
		const { entry, path, pushId } = await completedPublication(
			token,
			'publication-replay-recommitted'
		);
		const committed = await runInDurableObject(currentServer(), () => {
			const spy = vi.spyOn(
				NarInfoObjectsService.prototype,
				'committedNarInfoRow'
			);
			spy.mockImplementationOnce(async function (
				this: NarInfoObjectsService,
				...arguments_
			) {
				spy.mockRestore();
				const row = await this.committedNarInfoRow(...arguments_);
				// A recommit of the same NAR gives the path a later generation
				// after the replay proved the earlier one.
				return row === undefined
					? undefined
					: {
							...row,
							generation: narInfoGenerationSchema.parse(row.generation + 1)
						};
			});
			return Promise.resolve(spy);
		});
		try {
			expect(await subscribe(token, undefined, pushId, entry)).toStrictEqual({
				ev: 'settled',
				uploadId: entry.operationId,
				response: {
					storePathHash: path.storePathHash,
					narHash: path.narHash,
					status: 'already-present'
				},
				grace: {}
			});
		} finally {
			committed.mockRestore();
		}
	});

	it('refuses a replay as retryable when its path is recommitted during every read', async () => {
		const token = await initialise();
		const { entry, pushId } = await completedPublication(
			token,
			'publication-replay-always-recommitted'
		);
		const servable = await runInDurableObject(currentServer(), (instance) => {
			const { db } = instance.context;
			const spy = vi.spyOn(
				NarInfoObjectsService.prototype,
				'servableNarInfoVersions'
			);
			// Another push recommits the path during every read of it. The replay
			// discards a read when the path changes, so the read finds nothing.
			spy.mockImplementation(() => {
				db.update(schema.narInfos)
					.set({ generation: sql`${schema.narInfos.generation} + 1` })
					.where(
						eq(schema.narInfos.storePathHash, entry.metadata.storePathHash)
					)
					.run();
				return Promise.resolve(new Map());
			});
			return Promise.resolve(spy);
		});
		try {
			const answer = await subscribe(token, undefined, pushId, entry);
			expect({ answer, reads: servable.mock.calls.length }).toStrictEqual({
				answer: {
					ev: 'publication-refused',
					uploadId: entry.operationId,
					reason: 'temporary-failure',
					status: StatusCodes.SERVICE_UNAVAILABLE,
					hasMessage: true
				},
				reads: 3
			});
		} finally {
			servable.mockRestore();
		}
	});

	it('refuses a replay as retryable when R2 fails transiently during its reads', async () => {
		const token = await initialise();
		const { entry, pushId } = await completedPublication(
			token,
			'publication-replay-transient-r2'
		);
		const head = await runInDurableObject(currentServer(), (instance) => {
			const blobs = instance.context.env.BLOBS;
			return Promise.resolve(
				vi
					.spyOn(blobs, 'head')
					.mockRejectedValue(
						new Error(
							'head: We encountered an internal error. Please try again. (10001)'
						)
					)
			);
		});
		try {
			expect(await subscribe(token, undefined, pushId, entry)).toStrictEqual({
				ev: 'publication-refused',
				uploadId: entry.operationId,
				reason: 'temporary-failure',
				status: StatusCodes.SERVICE_UNAVAILABLE,
				hasMessage: true
			});
		} finally {
			head.mockRestore();
		}
	});

	it('refuses a pruned operation with generation-conflict when the cache is recreated during the replay', async () => {
		const token = await initialise();
		const expiresAt = Math.floor(Date.now() / 1000) + 60;
		const { entry, pushId } = await completedPublication(
			token,
			'publication-pruned-recreated',
			{ pushId: await testPushIdFor(fixtureTenant, 10, expiresAt) }
		);
		const versions = await runInDurableObject(currentServer(), (instance) => {
			const { db } = instance.context;
			db.delete(schema.publicationOperations)
				.where(eq(schema.publicationOperations.id, entry.operationId))
				.run();
			const spy = vi.spyOn(
				NarInfoObjectsService.prototype,
				'servableNarInfoVersions'
			);
			spy.mockImplementationOnce(async function (
				this: NarInfoObjectsService,
				...arguments_
			) {
				spy.mockRestore();
				const proven = await this.servableNarInfoVersions(...arguments_);
				// The cache is recreated while the replay reads the path.
				db.update(schema.cacheIdentities)
					.set({
						generation: cacheGenerationSchema.parse(entry.cacheGeneration + 1)
					})
					.run();
				return proven;
			});
			return Promise.resolve(spy);
		});
		vi.setSystemTime(new Date((expiresAt + 1) * 1000));
		try {
			expect(await subscribe(token, undefined, pushId, entry)).toStrictEqual({
				ev: 'publication-refused',
				uploadId: entry.operationId,
				reason: 'generation-conflict',
				status: StatusCodes.CONFLICT,
				hasMessage: true
			});
		} finally {
			versions.mockRestore();
		}
	});

	it('answers absent when a completed path has a committed replacement whose NAR is not served', async () => {
		const token = await initialise();
		const { entry, pushId } = await completedPublication(
			token,
			'publication-replay-replacement'
		);
		const spies = await runInDurableObject(currentServer(), () => {
			// The path was recommitted with another NAR, and that NAR's canonical
			// object is missing, so no NAR is served for the path.
			const versions = vi
				.spyOn(NarInfoObjectsService.prototype, 'servableNarInfoVersions')
				.mockResolvedValueOnce(new Map());
			const committed = vi.spyOn(
				NarInfoObjectsService.prototype,
				'committedNarInfoRow'
			);
			committed.mockImplementationOnce(async function (
				this: NarInfoObjectsService,
				...arguments_
			) {
				committed.mockRestore();
				const row = await this.committedNarInfoRow(...arguments_);
				return row === undefined
					? undefined
					: { ...row, narHash: nixSha256Hash('9') };
			});
			return Promise.resolve([versions, committed]);
		});
		try {
			expect(await subscribe(token, undefined, pushId, entry)).toStrictEqual({
				ev: 'verdict',
				uploadId: entry.operationId,
				status: 'absent'
			});
		} finally {
			for (const spy of spies) {
				spy.mockRestore();
			}
		}
	});

	it('admits a publish-batch replay of a completed operation whose path is gone', async () => {
		const token = await initialise();
		const { entry, pushId } = await completedPublication(
			token,
			'publication-replay-admits'
		);
		await deletePath(token, entry.metadata.storePathHash);
		// The operation is accepted past its deadline when the entry arrives,
		// and the replay's expiry pass completes it.
		const expiry = await runInDurableObject(currentServer(), (instance) => {
			const { db } = instance.context;
			db.update(schema.publicationOperations)
				.set({ state: 'accepted', recoveryDeadline: new Date(0).toISOString() })
				.where(eq(schema.publicationOperations.id, entry.operationId))
				.run();
			const deadline = new Date(Date.now() + 60_000).toISOString();
			return Promise.resolve(
				vi
					.spyOn(VerificationService.prototype, 'expireOperation')
					.mockImplementation((_logger, id) => {
						if (id === entry.operationId) {
							db.update(schema.publicationOperations)
								.set({ state: 'servable', recoveryDeadline: deadline })
								.where(eq(schema.publicationOperations.id, id))
								.run();
						}
						return Promise.resolve();
					})
			);
		});
		const session = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		try {
			session.send({ op: 'publish-batch', pushId, entries: [entry] });
			expect([
				refusalFacts(await session.nextFrame()),
				refusalFacts(await session.nextFrame())
			]).toStrictEqual([
				{ ev: 'publication-accepted', uploadId: entry.operationId },
				{ ev: 'upload-required', uploadId: entry.operationId }
			]);
		} finally {
			expiry.mockRestore();
			await closeSessionAndWait(session.socket);
		}
	});

	it.each([
		{ name: 'fails', isWaiting: false },
		{ name: 'fails while it waits for its retry time', isWaiting: true }
	])(
		'refuses a subscription as a retryable failure when expiry $name',
		async ({ name, isWaiting }) => {
			const token = await initialise();
			const { entry, pushId } = await completedPublication(
				token,
				`publication-expiry-${name}`,
				{ isConfirmationPending: true }
			);
			const isGenerationCharged = await runInDurableObject(
				currentServer(),
				async (instance, state) => {
					instance.context.db
						.update(schema.publicationOperations)
						.set({ recoveryDeadline: new Date(0).toISOString() })
						.where(eq(schema.publicationOperations.id, entry.operationId))
						.run();
					if (isWaiting) {
						await state.storage.put(
							'maintenance:publication-expiry-retry-at',
							Date.now() + 10 * 60 * 1000
						);
					}
					return vi
						.spyOn(CommitPipelineService.prototype, 'isGenerationCharged')
						.mockRejectedValue(new PublicationExpiryFault());
				}
			);
			try {
				const answer = await subscribe(token, undefined, pushId, entry);
				const { operations } = await snapshot();
				expect({
					answer,
					states: operations.map((operation) => operation.state)
				}).toStrictEqual({
					answer: {
						ev: 'publication-refused',
						uploadId: entry.operationId,
						reason: 'temporary-failure',
						status: StatusCodes.SERVICE_UNAVAILABLE,
						hasMessage: true
					},
					states: ['accepted']
				});
			} finally {
				isGenerationCharged.mockRestore();
			}
		}
	);

	it('refuses a pruned operation with generation-conflict when the cache generation changed', async () => {
		const token = await initialise();
		const expiresAt = Math.floor(Date.now() / 1000) + 60;
		const { entry, pushId } = await completedPublication(
			token,
			'publication-pruned-generation',
			{ pushId: await testPushIdFor(fixtureTenant, 9, expiresAt) }
		);
		await runInDurableObject(currentServer(), (instance) => {
			const { db } = instance.context;
			db.delete(schema.publicationOperations)
				.where(eq(schema.publicationOperations.id, entry.operationId))
				.run();
			db.update(schema.cacheIdentities)
				.set({
					generation: cacheGenerationSchema.parse(entry.cacheGeneration + 1)
				})
				.run();
			return Promise.resolve();
		});
		vi.setSystemTime(new Date((expiresAt + 1) * 1000));
		expect(await subscribe(token, undefined, pushId, entry)).toStrictEqual({
			ev: 'publication-refused',
			uploadId: entry.operationId,
			reason: 'generation-conflict',
			status: StatusCodes.CONFLICT,
			hasMessage: true
		});
	});

	it('answers a pruned operation with its served path after the push expires', async () => {
		const token = await initialise();
		const expiresAt = Math.floor(Date.now() / 1000) + 60;
		const { entry, path, pushId } = await completedPublication(
			token,
			'publication-pruned-served',
			{ pushId: await testPushIdFor(fixtureTenant, 5, expiresAt) }
		);
		await runInDurableObject(currentServer(), (instance) => {
			instance.context.db
				.delete(schema.publicationOperations)
				.where(eq(schema.publicationOperations.id, entry.operationId))
				.run();
			return Promise.resolve();
		});
		vi.setSystemTime(new Date((expiresAt + 1) * 1000));
		expect(await subscribe(token, undefined, pushId, entry)).toStrictEqual({
			ev: 'settled',
			uploadId: entry.operationId,
			response: {
				storePathHash: path.storePathHash,
				narHash: path.narHash,
				status: 'already-present'
			},
			grace: {}
		});
	});

	// A root of an earlier version of cupboard has no incarnation. The target
	// row of a released incarnation remains until the release pass drains it.
	it.each([
		{
			name: 'without an incarnation includes',
			incarnation: undefined,
			target: 'live',
			isRemoved: false,
			isServed: true
		},
		{
			name: 'without an incarnation does not include',
			incarnation: undefined,
			target: 'none',
			isRemoved: false,
			isServed: false
		},
		{
			name: 'with an incarnation includes',
			incarnation: 7,
			target: 'live',
			isRemoved: false,
			isServed: true
		},
		{
			name: 'with an incarnation released an earlier incarnation that included',
			incarnation: 7,
			target: 'earlier',
			isRemoved: false,
			isServed: false
		},
		{
			name: 'without an incarnation was removed before the release pass drained',
			incarnation: undefined,
			target: 'live',
			isRemoved: true,
			isServed: false
		}
	] as const)(
		'answers an entry with no record whose run root $name its served path after the push expires',
		async ({ incarnation, target, isRemoved, isServed }) => {
			const token = await initialise();
			const { path } = await completedPublication(
				token,
				'publication-unrecorded-root'
			);
			const expiresAt = Math.floor(Date.now() / 1000) + 60;
			const pushId = await testPushIdFor(fixtureTenant, 9, expiresAt);
			const root = rootNameSchema.parse('run');
			// Another push published the path. This push's entry for it never
			// reached the server, so its run root has the path only when another
			// operation attached it.
			const [entry] = await plannedEntries(
				token,
				'/uploads/plan',
				[path],
				{ name: root, retention: { kind: 'inherit' } },
				pushId
			);
			if (entry === undefined) {
				throw new Error('Expected a planned entry');
			}
			const rootIncarnation =
				incarnation === undefined
					? undefined
					: rootIncarnationSchema.parse(incarnation);
			const targetIncarnation =
				target === 'earlier' ? rootIncarnationSchema.parse(5) : rootIncarnation;
			await runInDurableObject(currentServer(), (instance) => {
				const cache = instance.context.cacheRepository.require(defaultCache());
				instance.context.db
					.insert(schema.retentionRoots)
					.values({
						cacheId: cache.id,
						name: root,
						incarnation: rootIncarnation,
						createdAt: isoTimestamp(new Date()),
						updatedAt: isoTimestamp(new Date())
					})
					.run();
				if (target !== 'none') {
					instance.context.db
						.insert(schema.retentionRootTargets)
						.values({
							cacheId: cache.id,
							rootName: root,
							storePathHash: path.storePathHash,
							storePath: path.storePath,
							incarnation: targetIncarnation
						})
						.run();
				}
				return Promise.resolve();
			});
			if (isRemoved) {
				// Without the alarm, the release pass does not drain the rows.
				await withoutAlarmArming(() => removeRoot(token, root));
			}
			vi.setSystemTime(new Date((expiresAt + 1) * 1000));
			expect(await subscribe(token, undefined, pushId, entry)).toStrictEqual(
				isServed
					? {
							ev: 'settled',
							uploadId: entry.operationId,
							response: {
								storePathHash: path.storePathHash,
								narHash: path.narHash,
								status: 'already-present'
							},
							grace: {}
						}
					: {
							ev: 'publication-refused',
							uploadId: entry.operationId,
							reason: 'push-expired',
							status: StatusCodes.SERVICE_UNAVAILABLE,
							hasMessage: true
						}
			);
		}
	);
});

describe('publication admission of an operation that changes state', () => {
	beforeEach(async () => {
		vi.setSystemTime(vi.getRealSystemTime());
		await resetTestServer();
	});

	it.each([
		{
			name: 'fails',
			change: {
				state: 'failed' as const,
				resultJson: publicationFailureJson('mismatch')
			},
			answer: (entry: PublicationEntry) => ({
				ev: 'verdict',
				uploadId: entry.operationId,
				status: 'mismatch',
				grace: {}
			})
		},
		{
			name: 'passes its recovery deadline with its generation committed',
			change: { recoveryDeadline: new Date(0).toISOString() },
			answer: (entry: PublicationEntry, path: UploadPathNegotiation) => ({
				ev: 'settled',
				uploadId: entry.operationId,
				response: {
					storePathHash: path.storePathHash,
					narHash: path.narHash,
					status: 'already-present'
				},
				grace: {}
			})
		}
	])(
		'answers from the current state when an operation $name during admission',
		async ({ name, change, answer }) => {
			ignoreAlarmsUntilTestFinishes();
			const token = await initialise();
			const { entry, path, pushId } = await completedPublication(
				token,
				`publication-admission-${name}`,
				{ isConfirmationPending: true }
			);
			const live = await runInDurableObject(currentServer(), (instance) => {
				const { db } = instance.context;
				const spy = vi.spyOn(PublicationStore.prototype, 'assertLive');
				spy.mockImplementationOnce(function (this: PublicationStore, id, now) {
					db.update(schema.publicationOperations)
						.set(change)
						.where(eq(schema.publicationOperations.id, id))
						.run();
					spy.mockRestore();
					this.assertLive(id, now);
				});
				return Promise.resolve(spy);
			});
			try {
				expect(
					await subscribe(token, undefined, pushId, entry, 'publish-batch')
				).toStrictEqual(answer(entry, path));
			} finally {
				live.mockRestore();
			}
		}
	);

	it('sends the settled frame when an operation completes during admission and then passes its recovery deadline', async () => {
		const token = await initialise();
		const { entry, path, pushId } = await completedPublication(
			token,
			'publication-admission-completed-late'
		);
		const live = await runInDurableObject(currentServer(), (instance) => {
			const { db } = instance.context;
			db.update(schema.publicationOperations)
				.set({ state: 'accepted' })
				.where(eq(schema.publicationOperations.id, entry.operationId))
				.run();
			const spy = vi.spyOn(PublicationStore.prototype, 'assertLive');
			spy.mockImplementationOnce(function (this: PublicationStore, id, now) {
				db.update(schema.publicationOperations)
					.set({
						state: 'servable',
						recoveryDeadline: new Date(0).toISOString()
					})
					.where(eq(schema.publicationOperations.id, id))
					.run();
				spy.mockRestore();
				this.assertLive(id, now);
			});
			return Promise.resolve(spy);
		});
		const session = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		try {
			session.send({ op: 'publish-batch', pushId, entries: [entry] });
			expect([refusalFacts(await session.nextFrame())]).toStrictEqual([
				{
					ev: 'settled',
					uploadId: entry.operationId,
					response: {
						storePathHash: path.storePathHash,
						narHash: path.narHash,
						status: 'already-present'
					},
					grace: {}
				}
			]);
		} finally {
			live.mockRestore();
			await closeSessionAndWait(session.socket);
		}
	});

	it('answers a commit from the current state when its recovery deadline passes after admission', async () => {
		ignoreAlarmsUntilTestFinishes();
		const token = await initialise();
		const { entry, path, pushId } = await completedPublication(
			token,
			'publication-commit-late',
			{ isConfirmationPending: true }
		);
		const commit = await runInDurableObject(currentServer(), (instance) => {
			const { db } = instance.context;
			const spy = vi.spyOn(CommitPipelineService.prototype, 'commit');
			spy.mockImplementationOnce(function (
				this: CommitPipelineService,
				...arguments_
			) {
				db.update(schema.publicationOperations)
					.set({ recoveryDeadline: new Date(0).toISOString() })
					.where(eq(schema.publicationOperations.id, entry.operationId))
					.run();
				spy.mockRestore();
				return this.commit(...arguments_);
			});
			return Promise.resolve(spy);
		});
		const session = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		try {
			session.send({ op: 'publish-batch', pushId, entries: [entry] });
			// The expiry pass that the replay runs also notifies the session that
			// started the commit.
			expect([
				refusalFacts(await session.nextFrame()),
				refusalFacts(await session.nextFrame()),
				refusalFacts(await session.nextFrame())
			]).toStrictEqual([
				{ ev: 'publication-accepted', uploadId: entry.operationId },
				{
					ev: 'verdict',
					uploadId: entry.operationId,
					status: 'servable',
					grace: {}
				},
				{
					ev: 'settled',
					uploadId: entry.operationId,
					response: {
						storePathHash: path.storePathHash,
						narHash: path.narHash,
						status: 'already-present'
					},
					grace: {}
				}
			]);
		} finally {
			commit.mockRestore();
			await closeSessionAndWait(session.socket);
		}
	});

	it('answers a commit from the current state when its pending row is cleared but its operation remains accepted', async () => {
		const token = await initialise();
		const [entry] = await plannedEntries(token, '/uploads/plan', [
			distinctPath('9')
		]);
		if (entry === undefined) {
			throw new Error('Expected a planned entry');
		}
		await putNarBytes(
			publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
			await verifiableNar('publication-commit-cleared')
		);
		const commit = await runInDurableObject(currentServer(), (instance) => {
			const { db } = instance.context;
			const spy = vi.spyOn(CommitPipelineService.prototype, 'commit');
			spy.mockImplementationOnce(function (
				this: CommitPipelineService,
				...arguments_
			) {
				db.delete(schema.pendingUploads)
					.where(eq(schema.pendingUploads.id, entry.operationId))
					.run();
				spy.mockRestore();
				return this.commit(...arguments_);
			});
			return Promise.resolve(spy);
		});
		const session = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		try {
			session.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [entry]
			});
			expect([
				refusalFacts(await session.nextFrame()),
				refusalFacts(await session.nextFrame())
			]).toStrictEqual([
				{ ev: 'publication-accepted', uploadId: entry.operationId },
				{
					ev: 'publication-refused',
					uploadId: entry.operationId,
					reason: 'temporary-failure',
					status: StatusCodes.SERVICE_UNAVAILABLE,
					hasMessage: true
				}
			]);
		} finally {
			commit.mockRestore();
			await closeSessionAndWait(session.socket);
		}
	});

	it('answers a commit from the current state when verification completes its operation after admission and its path is gone', async () => {
		const token = await initialise();
		const [entry] = await plannedEntries(token, '/uploads/plan', [
			distinctPath('a')
		]);
		if (entry === undefined) {
			throw new Error('Expected a planned entry');
		}
		await putNarBytes(
			publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
			await verifiableNar('publication-commit-completed')
		);
		const commit = await runInDurableObject(currentServer(), (instance) => {
			const { db } = instance.context;
			const spy = vi.spyOn(CommitPipelineService.prototype, 'commit');
			spy.mockImplementationOnce(function (
				this: CommitPipelineService,
				...arguments_
			) {
				db.delete(schema.pendingUploads)
					.where(eq(schema.pendingUploads.id, entry.operationId))
					.run();
				db.update(schema.publicationOperations)
					.set({ state: 'servable' })
					.where(eq(schema.publicationOperations.id, entry.operationId))
					.run();
				spy.mockRestore();
				return this.commit(...arguments_);
			});
			return Promise.resolve(spy);
		});
		const session = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		try {
			session.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [entry]
			});
			expect([
				refusalFacts(await session.nextFrame()),
				refusalFacts(await session.nextFrame())
			]).toStrictEqual([
				{ ev: 'publication-accepted', uploadId: entry.operationId },
				{
					ev: 'publication-refused',
					uploadId: entry.operationId,
					reason: 'temporary-failure',
					status: StatusCodes.SERVICE_UNAVAILABLE,
					hasMessage: true
				}
			]);
		} finally {
			commit.mockRestore();
			await closeSessionAndWait(session.socket);
		}
	});

	it('admits again a replay whose path another operation publishes during the staged object check', async () => {
		const token = await initialise();
		const expiresAt = Math.floor(Date.now() / 1000) + 60;
		const pushId = await testPushIdFor(fixtureTenant, 11, expiresAt);
		const nar = await verifiableNar('publication-admission-path-published');
		const path = uploadPathNegotiation(
			uploadMetadata({
				fileSize: nar.narBytes.byteLength,
				fileHash: nar.fileHash,
				narHash: nar.narHash,
				narSize: nar.narSize
			})
		);
		const [waiting] = await plannedEntries(
			token,
			'/uploads/plan',
			[path],
			undefined,
			pushId
		);
		const [publishing] = await plannedEntries(token, '/uploads/plan', [path], {
			name: rootNameSchema.parse('run'),
			retention: { kind: 'inherit' }
		});
		if (waiting === undefined || publishing === undefined) {
			throw new Error('Expected two planned entries');
		}
		// The waiting operation is accepted, and its bytes never arrive. The
		// publishing operation starts its commit with the same path and NAR.
		expect(await admit(token, pushId, waiting)).toStrictEqual([
			{ ev: 'publication-accepted', uploadId: waiting.operationId },
			{ ev: 'upload-required', uploadId: waiting.operationId }
		]);
		await putNarBytes(
			publicationStagingKey(fixtureTenant, testPushId, publishing.operationId),
			nar
		);
		const first = await openCommitSession(token, undefined, publicationSession);
		try {
			first.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [
					{
						...publishing,
						blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
					}
				]
			});
			await first.nextFrame();
			await first.nextFrame();
		} finally {
			await closeSessionAndWait(first.socket);
		}
		const staged = publicationStagingKey(
			fixtureTenant,
			pushId,
			waiting.operationId
		);
		const replay = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		const pause = new DurableObjectPause();
		let isPaused = false;
		const head = await runInDurableObject(currentServer(), (instance) => {
			const blobs = instance.context.env.BLOBS;
			const originalHead = blobs.head.bind(blobs);
			return Promise.resolve(
				vi.spyOn(blobs, 'head').mockImplementation(async (key) => {
					if (key !== staged || isPaused) {
						return originalHead(key);
					}
					isPaused = true;
					await pause.stop();
					return originalHead(key);
				})
			);
		});
		try {
			vi.setSystemTime(new Date((expiresAt + 1) * 1000));
			replay.send({ op: 'publish-batch', pushId, entries: [waiting] });
			await pause.reached();
			// Verification completes the publishing operation while the waiting
			// operation's admission checks its staged object.
			await commitUpload(token, publishing.operationId);
			await pause.release();
			expect([
				refusalFacts(await replay.nextFrame()),
				refusalFacts(await replay.nextFrame())
			]).toStrictEqual([
				{ ev: 'publication-accepted', uploadId: waiting.operationId },
				{
					ev: 'settled',
					uploadId: waiting.operationId,
					response: {
						storePathHash: path.storePathHash,
						narHash: path.narHash,
						status: 'already-present'
					},
					grace: {}
				}
			]);
		} finally {
			await pause.release();
			head.mockRestore();
			await closeSessionAndWait(replay.socket);
		}
	});

	it('commits again from the canonical NAR an entry whose served path is deleted during admission', async () => {
		const token = await initialise();
		const nar = await verifiableNar('publication-admission-path-deleted');
		const metadata = uploadMetadata({
			fileSize: nar.narBytes.byteLength,
			fileHash: nar.fileHash,
			narHash: nar.narHash,
			narSize: nar.narSize
		});
		await commitPath(token, metadata, nar);
		const [entry] = await plannedEntries(token, '/uploads/plan', [
			uploadPathNegotiation(metadata)
		]);
		if (entry === undefined) {
			throw new Error('Expected a planned entry');
		}
		const reuse = await runInDurableObject(currentServer(), (instance) => {
			const { db } = instance.context;
			const spy = vi.spyOn(UploadStateService.prototype, 'peekReusableBlobs');
			spy.mockImplementationOnce(function (
				this: UploadStateService,
				...arguments_
			) {
				spy.mockRestore();
				// The path is deleted after the availability check found it served.
				db.delete(schema.narInfos)
					.where(
						eq(schema.narInfos.storePathHash, entry.metadata.storePathHash)
					)
					.run();
				return this.peekReusableBlobs(...arguments_);
			});
			return Promise.resolve(spy);
		});
		const session = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		try {
			// Admission runs again and reads the path again.
			session.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [entry]
			});
			expect([
				refusalFacts(await session.nextFrame()),
				refusalFacts(await session.nextFrame())
			]).toStrictEqual([
				{ ev: 'publication-accepted', uploadId: entry.operationId },
				{
					ev: 'settled',
					uploadId: entry.operationId,
					response: {
						storePathHash: metadata.storePathHash,
						narHash: metadata.narHash,
						status: 'committed'
					},
					grace: {}
				}
			]);
		} finally {
			reuse.mockRestore();
			await closeSessionAndWait(session.socket);
		}
	});

	it('refuses as retryable an entry whose path changes during every admission', async () => {
		const token = await initialise();
		const [entry] = await plannedEntries(token, '/uploads/plan', [
			distinctPath('g')
		]);
		if (entry === undefined) {
			throw new Error('Expected a planned entry');
		}
		const staged = publicationStagingKey(
			fixtureTenant,
			testPushId,
			entry.operationId
		);
		const head = await runInDurableObject(currentServer(), (instance) => {
			const { db } = instance.context;
			const cache = db.select().from(schema.cacheIdentities).get();
			if (cache === undefined) {
				throw new Error('Expected the default cache');
			}
			const blobs = instance.context.env.BLOBS;
			const originalHead = blobs.head.bind(blobs);
			// Another push commits or deletes the path during each admission's
			// staged object check.
			return Promise.resolve(
				vi.spyOn(blobs, 'head').mockImplementation(async (key) => {
					const object = await originalHead(key);
					if (key !== staged) {
						return object;
					}
					const rows = db
						.delete(schema.narInfos)
						.where(
							eq(schema.narInfos.storePathHash, entry.metadata.storePathHash)
						)
						.returning()
						.all();
					if (rows.length === 0) {
						db.insert(schema.narInfos)
							.values({
								cacheId: cache.id,
								storePathHash: entry.metadata.storePathHash,
								storePath: entry.metadata.storePath,
								narHash: entry.metadata.narHash,
								narSize: entry.metadata.narSize,
								referencesJson: '[]',
								createdAt: isoTimestamp(new Date())
							})
							.run();
					}
					return object;
				})
			);
		});
		try {
			const answer = await subscribe(
				token,
				undefined,
				testPushId,
				entry,
				'publish-batch'
			);
			expect({
				answer,
				admissions: head.mock.calls.filter(([key]) => key === staged).length
			}).toStrictEqual({
				answer: {
					ev: 'publication-refused',
					uploadId: entry.operationId,
					reason: 'temporary-failure',
					status: StatusCodes.SERVICE_UNAVAILABLE,
					hasMessage: true
				},
				admissions: 3
			});
		} finally {
			head.mockRestore();
		}
	});

	it('admits an entry while other operations of its path are admitted during every admission', async () => {
		const token = await initialise();
		const [entry] = await plannedEntries(token, '/uploads/plan', [
			distinctPath('h')
		]);
		if (entry === undefined) {
			throw new Error('Expected a planned entry');
		}
		const staged = publicationStagingKey(
			fixtureTenant,
			testPushId,
			entry.operationId
		);
		const head = await runInDurableObject(currentServer(), (instance) => {
			const { db } = instance.context;
			const cache = db.select().from(schema.cacheIdentities).get();
			if (cache === undefined) {
				throw new Error('Expected the default cache');
			}
			const blobs = instance.context.env.BLOBS;
			const originalHead = blobs.head.bind(blobs);
			// Other pushes record operations for the path, and their verdicts
			// change, during each admission's staged object check.
			return Promise.resolve(
				vi.spyOn(blobs, 'head').mockImplementation(async (key) => {
					const object = await originalHead(key);
					if (key !== staged) {
						return object;
					}
					const now = isoTimestamp(new Date());
					db.update(schema.pendingUploads)
						.set({ verdict: 'pending' })
						.where(isNotNull(schema.pendingUploads.attachRootName))
						.run();
					db.insert(schema.pendingUploads)
						.values({
							id: uploadIdSchema.parse(crypto.randomUUID()),
							cacheId: cache.id,
							narHash: entry.metadata.narHash,
							r2Key: r2ObjectKeySchema.parse(`staging/${crypto.randomUUID()}`),
							metadataJson: JSON.stringify(entry.metadata),
							createdAt: now,
							expiresAt: now,
							attachRootName: rootNameSchema.parse('other')
						})
						.run();
					return object;
				})
			);
		});
		const session = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		try {
			session.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [entry]
			});
			// A refusal is the only frame for the entry.
			const first = refusalFacts(await session.nextFrame());
			const answer =
				first.ev === 'publication-accepted'
					? [first, refusalFacts(await session.nextFrame())]
					: [first];
			expect({
				answer,
				admissions: head.mock.calls.filter(([key]) => key === staged).length
			}).toStrictEqual({
				answer: [
					{ ev: 'publication-accepted', uploadId: entry.operationId },
					{ ev: 'upload-required', uploadId: entry.operationId }
				],
				admissions: 1
			});
		} finally {
			head.mockRestore();
			await closeSessionAndWait(session.socket);
		}
	});

	it('reads the availability of a completed operation outside the input gate when it repairs it', async () => {
		const token = await initialise();
		const { entry, pushId } = await completedPublication(
			token,
			'publication-repair-outside-gate'
		);
		await deletePath(token, entry.metadata.storePathHash);
		// Each availability check reads the path's narinfo object. The first
		// check runs before admission enters a gate, so the probe stops the
		// second.
		const probe = new GateProbe(1);
		const spies = await runInDurableObject(currentServer(), (instance) => {
			const cache = instance.context.cacheRepository.require(defaultCache());
			const object = new NarInfoObjectsService(instance.context).objectKey(
				cache,
				entry.metadata.storePathHash
			);
			const blobs = instance.context.env.BLOBS;
			const originalHead = blobs.head.bind(blobs);
			const head = vi
				.spyOn(blobs, 'head')
				.mockImplementation((key) =>
					key === object
						? probe.around(() => originalHead(key))
						: originalHead(key)
				);
			return Promise.resolve([probe.watch(instance.context), head]);
		});
		const session = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		try {
			session.send({ op: 'publish-batch', pushId, entries: [entry] });
			const first = session.nextFrame();
			const stopped = await probe.first(first);
			// Another request reaches the object while the check waits.
			const during = await snapshot();
			await probe.pause.release();
			expect({
				stopped,
				during: during.operations.map((operation) => operation.state),
				answer: [
					refusalFacts(await first),
					refusalFacts(await session.nextFrame())
				],
				calls: probe.calls
			}).toStrictEqual({
				stopped: 'stopped',
				during: ['servable'],
				answer: [
					{ ev: 'publication-accepted', uploadId: entry.operationId },
					{ ev: 'upload-required', uploadId: entry.operationId }
				],
				calls: [false, false, false]
			});
		} finally {
			await probe.pause.release();
			for (const spy of spies) {
				spy.mockRestore();
			}
			await closeSessionAndWait(session.socket);
		}
	});

	it("keeps a reservation that another upload commits while admission reads the path's availability", async () => {
		const token = await initialise();
		const nar = await verifiableNar('publication-reconcile-committing');
		const path = uploadPathNegotiation(
			uploadMetadata({
				fileSize: nar.narBytes.byteLength,
				fileHash: nar.fileHash,
				narHash: nar.narHash,
				narSize: nar.narSize
			})
		);
		const blob = { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength };
		const [publishing] = await plannedEntries(token, '/uploads/plan', [path], {
			name: rootNameSchema.parse('run'),
			retention: { kind: 'inherit' }
		});
		const [admitted] = await plannedEntries(token, '/uploads/plan', [path]);
		if (publishing === undefined || admitted === undefined) {
			throw new Error('Expected two planned entries');
		}
		await runInDurableObject(currentServer(), (instance) => {
			const cache = instance.context.cacheRepository.require(defaultCache());
			instance.context.db
				.update(schema.cacheIdentities)
				.set({ graceSeconds: graceSecondsSchema.parse(3600) })
				.where(eq(schema.cacheIdentities.id, cache.id))
				.run();
			return Promise.resolve();
		});
		// The publishing operation reserves the path and waits for verification.
		await putNarBytes(
			publicationStagingKey(fixtureTenant, testPushId, publishing.operationId),
			nar
		);
		expect(
			await admit(token, testPushId, { ...publishing, blob })
		).toStrictEqual([
			{ ev: 'publication-accepted', uploadId: publishing.operationId },
			{
				ev: 'deferred',
				uploadId: publishing.operationId,
				storePathHash: path.storePathHash,
				narHash: path.narHash,
				grace: { graceSeconds: 3600 }
			}
		]);
		const claim = await currentServer().claimVerificationBatch(
			10,
			Number.MAX_SAFE_INTEGER
		);
		// Admission stops before it reads whether the path's row is committed.
		const pause = new DurableObjectPause();
		const isCommitted = vi
			.spyOn(NarInfoObjectsService.prototype, 'hasCommittedReference')
			.mockImplementationOnce(async function (
				this: NarInfoObjectsService,
				...arguments_
			) {
				isCommitted.mockRestore();
				await pause.stop();
				return this.hasCommittedReference(...arguments_);
			});
		const published = () =>
			runInDurableObject(currentServer(), async (instance) => {
				const cache = instance.context.cacheRepository.require(defaultCache());
				const object = new NarInfoObjectsService(instance.context).objectKey(
					cache,
					path.storePathHash
				);
				return {
					narInfos: instance.context.db
						.select({
							storePathHash: schema.narInfos.storePathHash,
							generation: schema.narInfos.generation
						})
						.from(schema.narInfos)
						.all(),
					grace: instance.context.db
						.select({
							storePathHash: schema.retentionGrace.storePathHash,
							retainUntil: schema.retentionGrace.retainUntil
						})
						.from(schema.retentionGrace)
						.all(),
					isObjectPresent:
						(await instance.context.env.BLOBS.head(object)) !== null,
					state: new PublicationStore(instance.context).get(
						publishing.operationId
					)?.state
				};
			});
		const session = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		try {
			session.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [admitted]
			});
			await pause.reached();
			// The publishing operation's verification commits its reservation.
			await currentServer().recordVerifications(claim.owner, [
				{
					uploadId: publishing.operationId,
					verdict: { kind: 'verified', verification: { ok: true, ...blob } }
				}
			]);
			const committed = await published();
			await pause.release();
			const first = refusalFacts(await session.nextFrame());
			const answer =
				first.ev === 'publication-accepted'
					? [first, refusalFacts(await session.nextFrame())]
					: [first];
			const retainUntil = committed.grace[0]?.retainUntil;
			expect({ committed, after: await published(), answer }).toStrictEqual({
				committed: {
					narInfos: [{ storePathHash: path.storePathHash, generation: 0 }],
					grace: [{ storePathHash: path.storePathHash, retainUntil }],
					isObjectPresent: true,
					state: 'servable'
				},
				after: committed,
				answer: [
					{ ev: 'publication-accepted', uploadId: admitted.operationId },
					{
						ev: 'settled',
						uploadId: admitted.operationId,
						response: {
							storePathHash: path.storePathHash,
							narHash: path.narHash,
							status: 'already-present'
						},
						grace: { retainUntil }
					}
				]
			});
		} finally {
			await pause.release();
			isCommitted.mockRestore();
			await closeSessionAndWait(session.socket);
		}
	});

	it('keeps a committed path whose NAR is restored while admission reads its availability', async () => {
		const token = await initialise();
		const nar = await verifiableNar('publication-restored-during-admission');
		const metadata = uploadMetadata({
			fileSize: nar.narBytes.byteLength,
			fileHash: nar.fileHash,
			narHash: nar.narHash,
			narSize: nar.narSize
		});
		await commitPath(token, metadata, nar);
		const [entry] = await plannedEntries(token, '/uploads/plan', [
			uploadPathNegotiation(metadata)
		]);
		if (entry === undefined) {
			throw new Error('Expected a planned entry');
		}
		const canonical = await currentNarObjectKey(nar.narHash);
		const stored = await env.BLOBS.get(canonical);
		if (stored === null) {
			throw new Error('Expected the canonical NAR');
		}
		const bytes = await stored.arrayBuffer();
		await env.BLOBS.delete(canonical);
		// Admission reads the path's availability twice before its last gate.
		// The second read finds the NAR missing, and another upload restores
		// the NAR before the gate.
		const enqueued: unknown[] = [];
		const spies = await runInDurableObject(currentServer(), () => {
			// Each read restores the spy and calls the real method, so the next
			// read is spied again.
			const spyOnRead = (read: number): MockInstance => {
				const spy = vi
					.spyOn(NarInfoObjectsService.prototype, 'servableStorePathHashes')
					.mockImplementationOnce(async function (
						this: NarInfoObjectsService,
						...arguments_
					) {
						spy.mockRestore();
						const result = await this.servableStorePathHashes(...arguments_);
						if (read === 2) {
							await env.BLOBS.put(canonical, bytes);
						} else {
							spyOnRead(read + 1);
						}
						return result;
					});
				return spy;
			};
			const available = spyOnRead(1);
			const reconcile = vi
				.spyOn(ReconcileQueueService.prototype, 'enqueue')
				.mockImplementation((_origin, targets) => {
					enqueued.push(...targets);
					return Promise.resolve();
				});
			return Promise.resolve([available, reconcile]);
		});
		let answer;
		try {
			answer = await admit(token, testPushId, entry);
		} finally {
			for (const spy of spies) {
				spy.mockRestore();
			}
		}
		const kept = await runInDurableObject(currentServer(), (instance) =>
			Promise.resolve(
				instance.context.db
					.select({ storePathHash: schema.narInfos.storePathHash })
					.from(schema.narInfos)
					.all()
			)
		);
		// The client sends the entry again before it uploads the bytes.
		const resent = await admit(token, testPushId, entry);
		expect({ answer, kept, enqueued, resent }).toStrictEqual({
			answer: [
				{ ev: 'publication-accepted', uploadId: entry.operationId },
				{ ev: 'upload-required', uploadId: entry.operationId }
			],
			kept: [{ storePathHash: metadata.storePathHash }],
			enqueued: [],
			resent: [
				{ ev: 'publication-accepted', uploadId: entry.operationId },
				{
					ev: 'settled',
					uploadId: entry.operationId,
					response: {
						storePathHash: metadata.storePathHash,
						narHash: metadata.narHash,
						status: 'already-present'
					},
					grace: {}
				}
			]
		});
	});

	it('reads whether a path without its NAR is committed outside the input gate', async () => {
		const token = await initialise();
		const nar = await verifiableNar('publication-reconcile-outside-gate');
		const metadata = uploadMetadata({
			fileSize: nar.narBytes.byteLength,
			fileHash: nar.fileHash,
			narHash: nar.narHash,
			narSize: nar.narSize
		});
		await commitPath(token, metadata, nar);
		const [entry] = await plannedEntries(token, '/uploads/plan', [
			uploadPathNegotiation(metadata)
		]);
		if (entry === undefined) {
			throw new Error('Expected a planned entry');
		}
		await env.BLOBS.delete(await currentNarObjectKey(nar.narHash));
		const probe = new GateProbe();
		const enqueued: unknown[] = [];
		const spies = await runInDurableObject(currentServer(), (instance) => {
			const reconcile = vi
				.spyOn(ReconcileQueueService.prototype, 'enqueue')
				.mockImplementation((_origin, targets) => {
					enqueued.push(...targets);
					return Promise.resolve();
				});
			const isCommitted = vi
				.spyOn(NarInfoObjectsService.prototype, 'hasCommittedReference')
				.mockImplementationOnce(function (
					this: NarInfoObjectsService,
					...arguments_
				) {
					isCommitted.mockRestore();
					return probe.around(() => this.hasCommittedReference(...arguments_));
				});
			return Promise.resolve([
				probe.watch(instance.context),
				isCommitted,
				reconcile
			]);
		});
		const session = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		try {
			session.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [entry]
			});
			const first = session.nextFrame();
			const stopped = await probe.first(first);
			// Another request reaches the object while the read waits.
			const during = await snapshot();
			await probe.pause.release();
			expect({
				stopped,
				calls: probe.calls,
				during: during.operations.map((operation) => operation.state),
				answer: [
					refusalFacts(await first),
					refusalFacts(await session.nextFrame())
				],
				narInfos: await runInDurableObject(currentServer(), (instance) =>
					Promise.resolve(
						instance.context.db
							.select({ storePathHash: schema.narInfos.storePathHash })
							.from(schema.narInfos)
							.all()
					)
				),
				enqueued
			}).toStrictEqual({
				stopped: 'stopped',
				calls: [false],
				during: ['accepted'],
				answer: [
					{ ev: 'publication-accepted', uploadId: entry.operationId },
					{ ev: 'upload-required', uploadId: entry.operationId }
				],
				narInfos: [{ storePathHash: metadata.storePathHash }],
				enqueued: []
			});
		} finally {
			await probe.pause.release();
			for (const spy of spies) {
				spy.mockRestore();
			}
			await closeSessionAndWait(session.socket);
		}
	});

	it('finishes a committed upload whose pending row remains with its D1 calls outside the input gate', async () => {
		const token = await initialise();
		await completedPublication(token, 'publication-finalise-outside-gate', {
			isConfirmationPending: true
		});
		const probe = new GateProbe();
		const spies = await runInDurableObject(currentServer(), (instance) => {
			const verdict = vi
				.spyOn(CommitPipelineService.prototype, 'publicationStatus')
				.mockImplementation(function (
					this: CommitPipelineService,
					...arguments_
				) {
					verdict.mockRestore();
					return probe.around(() => this.publicationStatus(...arguments_));
				});
			const conclusion = vi
				.spyOn(UploadStateService.prototype, 'concludeClearedUpload')
				.mockImplementation(function (this: UploadStateService, ...arguments_) {
					conclusion.mockRestore();
					return probe.around(() => this.concludeClearedUpload(...arguments_));
				});
			return Promise.resolve([
				probe.watch(instance.context),
				verdict,
				conclusion
			]);
		});
		try {
			const pass = verifyCurrentTenant();
			const first = await probe.first(pass);
			// Another request reaches the object while the read waits.
			const during = await snapshot();
			await probe.pause.release();
			await pass;
			const after = await snapshot();
			expect({
				first,
				calls: probe.calls,
				during: during.operations.map((operation) => operation.state),
				after: {
					states: after.operations.map((operation) => operation.state),
					pending: after.pending.length
				}
			}).toStrictEqual({
				first: 'stopped',
				calls: [false, false],
				during: ['accepted'],
				after: { states: ['servable'], pending: 0 }
			});
		} finally {
			await probe.pause.release();
			for (const spy of spies) {
				spy.mockRestore();
			}
		}
	});

	it.each([
		{ upload: 'the same NAR', isSameNar: true },
		{ upload: 'a different NAR', isSameNar: false }
	])(
		'publishes a committed path whose NAR is missing from an upload of $upload',
		async ({ isSameNar }) => {
			const token = await initialise();
			const lost = await verifiableNar('publication-lost-nar');
			const lostMetadata = uploadMetadata({
				fileSize: lost.narBytes.byteLength,
				fileHash: lost.fileHash,
				narHash: lost.narHash,
				narSize: lost.narSize
			});
			await commitPath(token, lostMetadata, lost);
			await env.BLOBS.delete(await currentNarObjectKey(lost.narHash));
			const nar = isSameNar
				? lost
				: await verifiableNar('publication-replacing-nar');
			const metadata = uploadMetadata({
				fileSize: nar.narBytes.byteLength,
				fileHash: nar.fileHash,
				narHash: nar.narHash,
				narSize: nar.narSize
			});
			const [planned] = await plannedEntries(token, '/uploads/plan', [
				uploadPathNegotiation(metadata)
			]);
			if (planned === undefined) {
				throw new Error('Expected a planned entry');
			}
			const entry = {
				...planned,
				blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
			};
			const path = () =>
				runInDurableObject(currentServer(), async (instance) => {
					const cache =
						instance.context.cacheRepository.require(defaultCache());
					const served = await new NarInfoObjectsService(
						instance.context
					).servableNarInfoVersions(cache, [metadata.storePathHash]);
					return {
						rows: instance.context.db
							.select({
								generation: schema.narInfos.generation,
								narHash: schema.narInfos.narHash
							})
							.from(schema.narInfos)
							.all(),
						served: served.get(metadata.storePathHash)
					};
				});
			const enqueued: unknown[] = [];
			const reconcile = await runInDurableObject(currentServer(), () =>
				Promise.resolve(
					vi
						.spyOn(ReconcileQueueService.prototype, 'enqueue')
						.mockImplementation((_origin, targets) => {
							enqueued.push(...targets);
							return Promise.resolve();
						})
				)
			);
			try {
				const answer = await admit(token, testPushId, entry);
				const admitted = await path();
				await putNarBytes(
					publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
					nar
				);
				const verdict = await commitOutcome(token, entry.operationId);
				const published = await path();
				const resent = await admit(token, testPushId, entry);
				const generation = narInfoGenerationSchema.parse(isSameNar ? 0 : 1);
				expect({
					answer,
					admitted,
					verdict,
					published,
					resent,
					enqueued
				}).toStrictEqual({
					answer: [
						{ ev: 'publication-accepted', uploadId: entry.operationId },
						{ ev: 'upload-required', uploadId: entry.operationId }
					],
					admitted: {
						rows: [{ generation: 0, narHash: lost.narHash }],
						served: undefined
					},
					// The same NAR restores the generation that another upload
					// published, so this upload's verdict is `absent`. The entry is
					// answered with `settled` when the client sends it again.
					verdict: isSameNar ? 'absent' : 'committed',
					published: {
						rows: [{ generation, narHash: nar.narHash }],
						served: { generation, narHash: nar.narHash }
					},
					resent: [
						...(isSameNar
							? [{ ev: 'publication-accepted', uploadId: entry.operationId }]
							: []),
						{
							ev: 'settled',
							uploadId: entry.operationId,
							response: {
								storePathHash: metadata.storePathHash,
								narHash: nar.narHash,
								status: 'already-present'
							},
							grace: {}
						}
					],
					enqueued: []
				});
			} finally {
				reconcile.mockRestore();
			}
		}
	);

	it.each([
		{ claim: 'no claim', isClaimed: false },
		{ claim: 'a verification claim', isClaimed: true }
	])(
		'leaves a replayed reuse commit whose canonical NAR is gone and that has $claim to verification',
		async ({ isClaimed }) => {
			const token = await initialise();
			const nar = await verifiableNar(
				`publication-gone-reuse-${String(isClaimed)}`
			);
			const fields = {
				fileSize: nar.narBytes.byteLength,
				fileHash: nar.fileHash,
				narHash: nar.narHash,
				narSize: nar.narSize
			};
			await commitPath(
				token,
				uploadMetadata({ ...fields, storePathHash: '2'.repeat(32) }),
				nar
			);
			const metadata = uploadMetadata(fields);
			const [entry] = await plannedEntries(token, '/uploads/plan', [
				uploadPathNegotiation(metadata)
			]);
			if (entry === undefined) {
				throw new Error('Expected a planned entry');
			}
			// The reuse commit starts and reserves the path's row, and its charge
			// is deferred to verification.
			const materialise = await runInDurableObject(currentServer(), () =>
				Promise.resolve(
					vi
						.spyOn(CommitPipelineService.prototype, 'materialiseBatched')
						.mockResolvedValueOnce({ kind: 'deferred' })
				)
			);
			let started;
			try {
				started = await admit(token, testPushId, entry);
			} finally {
				materialise.mockRestore();
			}
			if (isClaimed) {
				// A verification pass claims the upload before it reads the NAR.
				await runInDurableObject(currentServer(), (instance) => {
					instance.context.db
						.update(schema.pendingUploads)
						.set({
							claimOwner: 'verification-pass',
							claimedAt: isoTimestamp(new Date())
						})
						.run();
					return Promise.resolve();
				});
			}
			const state = () =>
				runInDurableObject(currentServer(), (instance) =>
					Promise.resolve({
						narInfos: instance.context.db
							.select({ storePathHash: schema.narInfos.storePathHash })
							.from(schema.narInfos)
							.where(eq(schema.narInfos.storePathHash, metadata.storePathHash))
							.all(),
						pending: instance.context.db
							.select({
								r2Key: schema.pendingUploads.r2Key,
								verdict: schema.pendingUploads.verdict,
								claimOwner: schema.pendingUploads.claimOwner
							})
							.from(schema.pendingUploads)
							.all()
							.map(({ claimOwner, verdict, ...row }) => ({
								...row,
								verdict: verdict ?? 'none',
								isClaimed: claimOwner !== null
							}))
					})
				);
			const before = await state();
			await env.BLOBS.delete(await currentNarObjectKey(nar.narHash));
			// The R2 delete of the reserved row's narinfo object stalls.
			const probe = new GateProbe();
			const stall = await runInDurableObject(currentServer(), (instance) => {
				const spy = vi
					.spyOn(NarInfoObjectsService.prototype, 'deleteNarInfoObject')
					.mockImplementation(function (
						this: NarInfoObjectsService,
						...arguments_
					) {
						spy.mockRestore();
						return probe.around(() => this.deleteNarInfoObject(...arguments_));
					});
				const gate = probe.watch(instance.context);
				return Promise.resolve(() => {
					spy.mockRestore();
					gate.mockRestore();
				});
			});
			let admission;
			try {
				const answering = admit(token, testPushId, entry);
				const first = await probe.first(answering);
				await probe.pause.release();
				admission = { first, deletes: probe.calls, answer: await answering };
			} finally {
				await probe.pause.release();
				stall();
			}
			const after = await state();
			const deferred = {
				ev: 'deferred',
				uploadId: entry.operationId,
				storePathHash: metadata.storePathHash,
				narHash: metadata.narHash,
				grace: {}
			};
			// A verification pass reclaims the reservation and clears the row. A
			// pass that does not own the claim leaves a claimed row to its owner.
			await verifyCurrentTenant();
			const verified = await state();
			const resent = await admit(token, testPushId, entry);
			expect({ started, admission, after, verified, resent }).toStrictEqual({
				started: [
					{ ev: 'publication-accepted', uploadId: entry.operationId },
					deferred
				],
				admission: {
					first: 'finished',
					deletes: [],
					answer: [
						{ ev: 'publication-accepted', uploadId: entry.operationId },
						deferred
					]
				},
				after: before,
				verified: isClaimed ? before : { narInfos: [], pending: [] },
				resent: [
					{ ev: 'publication-accepted', uploadId: entry.operationId },
					isClaimed
						? deferred
						: { ev: 'upload-required', uploadId: entry.operationId }
				]
			});
		}
	);

	it('admits again a replayed reuse entry whose canonical NAR is gone when its pending row changes before the gate', async () => {
		const token = await initialise();
		const nar = await verifiableNar('publication-gone-reuse-changed');
		const fields = {
			fileSize: nar.narBytes.byteLength,
			fileHash: nar.fileHash,
			narHash: nar.narHash,
			narSize: nar.narSize
		};
		await commitPath(
			token,
			uploadMetadata({ ...fields, storePathHash: '2'.repeat(32) }),
			nar
		);
		const metadata = uploadMetadata(fields);
		const [entry] = await plannedEntries(token, '/uploads/plan', [
			uploadPathNegotiation(metadata)
		]);
		if (entry === undefined) {
			throw new Error('Expected a planned entry');
		}
		const materialise = await runInDurableObject(currentServer(), () =>
			Promise.resolve(
				vi
					.spyOn(CommitPipelineService.prototype, 'materialiseBatched')
					.mockResolvedValueOnce({ kind: 'deferred' })
			)
		);
		try {
			await admit(token, testPushId, entry);
		} finally {
			materialise.mockRestore();
		}
		// The reuse row's commit has not started and reserved nothing, as after a
		// crash before the commit starts.
		await runInDurableObject(currentServer(), (instance) => {
			const { db } = instance.context;
			db.update(schema.pendingUploads)
				.set({ verdict: sql`null`, commitStartedSequence: sql`null` })
				.where(eq(schema.pendingUploads.id, entry.operationId))
				.run();
			db.delete(schema.narInfos)
				.where(eq(schema.narInfos.storePathHash, metadata.storePathHash))
				.run();
			return Promise.resolve();
		});
		await env.BLOBS.delete(await currentNarObjectKey(nar.narHash));
		// A renewal of the upload changes its pending row while admission waits
		// for the gate.
		const renewed = isoTimestamp(new Date(Date.now() + 60 * 60 * 1000));
		const renewal = await runInDurableObject(currentServer(), (instance) => {
			const { context } = instance;
			const enter = context.criticalSection.bind(context);
			return Promise.resolve(
				vi.spyOn(context, 'criticalSection').mockImplementationOnce((run) => {
					context.db
						.update(schema.pendingUploads)
						.set({ expiresAt: renewed })
						.where(eq(schema.pendingUploads.id, entry.operationId))
						.run();
					return enter(run);
				})
			);
		});
		let answer;
		try {
			answer = await admit(token, testPushId, entry);
		} finally {
			renewal.mockRestore();
		}
		expect(answer).toStrictEqual([
			{ ev: 'publication-accepted', uploadId: entry.operationId },
			{ ev: 'upload-required', uploadId: entry.operationId }
		]);
	});

	it('replaces a committed path whose NAR is missing with a NAR that the cache can reuse', async () => {
		const token = await initialise();
		const lost = await verifiableNar('publication-lost-nar-reuse');
		await commitPath(
			token,
			uploadMetadata({
				fileSize: lost.narBytes.byteLength,
				fileHash: lost.fileHash,
				narHash: lost.narHash,
				narSize: lost.narSize
			}),
			lost
		);
		await env.BLOBS.delete(await currentNarObjectKey(lost.narHash));
		const nar = await verifiableNar('publication-reused-nar');
		const fields = {
			fileSize: nar.narBytes.byteLength,
			fileHash: nar.fileHash,
			narHash: nar.narHash,
			narSize: nar.narSize
		};
		await commitPath(
			token,
			uploadMetadata({ ...fields, storePathHash: '2'.repeat(32) }),
			nar
		);
		const metadata = uploadMetadata(fields);
		const [entry] = await plannedEntries(token, '/uploads/plan', [
			uploadPathNegotiation(metadata)
		]);
		if (entry === undefined) {
			throw new Error('Expected a planned entry');
		}
		const answer = await admit(token, testPushId, entry);
		await verifyCurrentTenant();
		const published = await runInDurableObject(
			currentServer(),
			async (instance) => {
				const cache = instance.context.cacheRepository.require(defaultCache());
				const served = await new NarInfoObjectsService(
					instance.context
				).servableNarInfoVersions(cache, [metadata.storePathHash]);
				return {
					row: instance.context.db
						.select({
							generation: schema.narInfos.generation,
							narHash: schema.narInfos.narHash
						})
						.from(schema.narInfos)
						.where(eq(schema.narInfos.storePathHash, metadata.storePathHash))
						.get(),
					served: served.get(metadata.storePathHash),
					state: new PublicationStore(instance.context).get(entry.operationId)
						?.state
				};
			}
		);
		const generation = narInfoGenerationSchema.parse(1);
		expect({ answer, published }).toStrictEqual({
			answer: [
				{ ev: 'publication-accepted', uploadId: entry.operationId },
				{
					ev: 'deferred',
					uploadId: entry.operationId,
					storePathHash: metadata.storePathHash,
					narHash: nar.narHash,
					grace: {}
				}
			],
			published: {
				row: { generation, narHash: nar.narHash },
				served: { generation, narHash: nar.narHash },
				state: 'servable'
			}
		});
	});

	it('keeps a committed path that another upload restores when the upload of another NAR cannot commit', async () => {
		const token = await initialise();
		const { lost, canonical, lostBytes, nar, metadata, entry, committed } =
			await lostPathUpload(token, 'publication-restored-before-replacement');
		// The tenant's quota then has no room for the other NAR, so its charge is
		// refused.
		const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
		await database
			.update(d1Schema.tenantUsage)
			.set({ quotaBytes: sql`${d1Schema.tenantUsage.bytes}` })
			.where(eq(d1Schema.tenantUsage.tenant, fixtureTenant))
			.run();
		// Verification reads the lost NAR as missing, and another upload restores
		// the NAR right after that read.
		const head = await runInDurableObject(currentServer(), (instance) => {
			const blobs = instance.context.env.BLOBS;
			const originalHead = blobs.head.bind(blobs);
			let isRestored = false;
			return Promise.resolve(
				vi.spyOn(blobs, 'head').mockImplementation(async (key) => {
					const object = await originalHead(key);
					if (key === canonical && object === null && !isRestored) {
						isRestored = true;
						await env.BLOBS.put(canonical, lostBytes);
					}
					return object;
				})
			);
		});
		try {
			await verifyCurrentTenant();
		} finally {
			head.mockRestore();
		}
		const after = await runInDurableObject(
			currentServer(),
			async (instance) => {
				const cache = instance.context.cacheRepository.require(defaultCache());
				const served = await new NarInfoObjectsService(
					instance.context
				).servableNarInfoVersions(cache, [metadata.storePathHash]);
				return {
					rows: instance.context.db
						.select({
							generation: schema.narInfos.generation,
							narHash: schema.narInfos.narHash
						})
						.from(schema.narInfos)
						.all(),
					served: served.get(metadata.storePathHash),
					state: new PublicationStore(instance.context).get(entry.operationId)
						?.state
				};
			}
		);
		const generation = narInfoGenerationSchema.parse(0);
		expect({ committed, after }).toStrictEqual({
			committed: {
				storePathHash: metadata.storePathHash,
				narHash: nar.narHash,
				status: 'pending'
			},
			after: {
				rows: [{ generation, narHash: lost.narHash }],
				served: { generation, narHash: lost.narHash },
				state: 'failed'
			}
		});
	});

	it.each([
		{ fault: 'a reset after the charge', isTimeout: false },
		{
			fault: 'a charge that reaches D1 after its wait timed out',
			isTimeout: true
		}
	])(
		'removes the edge of a replacement that $fault leaves once the charge deadline passes',
		async ({ isTimeout }) => {
			ignoreAlarmsUntilTestFinishes();
			const token = await initialise();
			const { lost, nar, metadata } = await lostPathUpload(
				token,
				'publication-orphaned-replacement'
			);
			// The charge reaches D1, and the replacement of the lost row does not
			// happen: the object resets before it, or the flush stops waiting for
			// the batched charge and for its retry of each charge.
			const restore = await runInDurableObject(currentServer(), (instance) => {
				if (!isTimeout) {
					const isRowRemoved = vi
						.spyOn(DeletionQueueService.prototype, 'removeNarInfoRow')
						.mockImplementationOnce(() => {
							throw new Error('reset');
						});
					return Promise.resolve(() => {
						isRowRemoved.mockRestore();
					});
				}
				const { d1 } = instance.context;
				const batch = d1.batch.bind(d1);
				let timeouts = 2;
				const charge = vi
					.spyOn(d1, 'batch')
					.mockImplementation(async (statements) => {
						const [first] = statements;
						if (
							timeouts === 0 ||
							!is(first, SQLiteSelectBase) ||
							!first.toSQL().sql.startsWith(chargeGateQuery)
						) {
							return batch(statements);
						}
						timeouts -= 1;
						await batch(statements);
						throw new SubrequestTimeoutError(
							'd1.batch',
							Promise.resolve(undefined)
						);
					});
				return Promise.resolve(() => {
					charge.mockRestore();
				});
			});
			const start = Date.now();
			let orphaned;
			try {
				await verifyCurrentTenant();
				orphaned = await pathRowAndEdges(metadata.storePathHash);
			} finally {
				restore();
			}
			// Expiry ends the upload after its recovery deadline. Collection runs
			// before the cleanup is due, and again after it.
			const collectAt = async (minutesAfterDeadline: number) => {
				vi.setSystemTime(
					new Date(
						start + 24 * 60 * 60 * 1000 + minutesAfterDeadline * 60 * 1000
					)
				);
				await runInDurableObject(currentServer(), async (instance) => {
					await asOneInvocation(() =>
						verificationOf(instance).expirePublications(rootLogger())
					);
					await asOneInvocation(() =>
						garbageCollectionOf(instance).collectExpiredRowsWithoutScan(
							rootLogger()
						)
					);
				});
				return pathRowAndEdges(metadata.storePathHash);
			};
			const watch = new ExpiryWatch();
			let beforeDue;
			let collected;
			let expiry;
			try {
				beforeDue = await collectAt(5);
				collected = await collectAt(11);
				expiry = await watch.calls();
			} finally {
				watch.restore();
			}
			const lostRow = {
				generation: narInfoGenerationSchema.parse(0),
				narHash: lost.narHash
			};
			const planned = {
				generation: narInfoGenerationSchema.parse(1),
				narHash: nar.narHash
			};
			const kept = {
				row: lostRow,
				edges: [lostRow, planned],
				cleanups: [planned.generation]
			};
			expect({ orphaned, beforeDue, collected, expiry }).toStrictEqual({
				orphaned: kept,
				beforeDue: kept,
				collected: { row: lostRow, edges: [lostRow], cleanups: [] },
				expiry: { operations: [], runs: 2 }
			});
		}
	);

	it.each([
		{ completion: 'before its charge deadline', isLate: false },
		{ completion: 'after its charge deadline passes', isLate: true }
	])(
		'keeps the edge of a replacement whose charge completes $completion',
		async ({ isLate }) => {
			ignoreAlarmsUntilTestFinishes();
			const token = await initialise();
			const { lost, nar, metadata, committed } = await lostPathUpload(
				token,
				'publication-committed-replacement'
			);
			const afterDue = Date.now() + 24 * 60 * 60 * 1000 + 11 * 60 * 1000;
			// The charge reaches D1 before its deadline. In the late case, the
			// flush resumes only after the cleanup of the planned generation is
			// due.
			const charge = await runInDurableObject(currentServer(), (instance) => {
				const { d1 } = instance.context;
				const batch = d1.batch.bind(d1);
				return Promise.resolve(
					vi.spyOn(d1, 'batch').mockImplementation(async (statements) => {
						const result = await batch(statements);
						const [first] = statements;
						if (
							isLate &&
							is(first, SQLiteSelectBase) &&
							first.toSQL().sql.startsWith(chargeGateQuery)
						) {
							vi.setSystemTime(new Date(afterDue));
						}
						return result;
					})
				);
			});
			let replaced;
			try {
				await verifyCurrentTenant();
				replaced = await pathRowAndEdges(metadata.storePathHash);
			} finally {
				charge.mockRestore();
			}
			vi.setSystemTime(new Date(afterDue));
			await runInDurableObject(currentServer(), async (instance) => {
				await asOneInvocation(() =>
					garbageCollectionOf(instance).collectExpiredRowsWithoutScan(
						rootLogger()
					)
				);
			});
			const collected = await pathRowAndEdges(metadata.storePathHash);
			const lostRow = {
				generation: narInfoGenerationSchema.parse(0),
				narHash: lost.narHash
			};
			const row = {
				generation: narInfoGenerationSchema.parse(1),
				narHash: nar.narHash
			};
			expect({ committed, replaced, collected }).toStrictEqual({
				committed: {
					storePathHash: metadata.storePathHash,
					narHash: nar.narHash,
					status: 'pending'
				},
				replaced: { row, edges: [lostRow, row], cleanups: [] },
				collected: { row, edges: [row], cleanups: [] }
			});
		}
	);

	// A committed row whose references cannot be read is not the same version as
	// the upload, so verification replaces it when its NAR is missing.
	it('replaces a committed path whose references cannot be read and whose NAR is missing', async () => {
		const token = await initialise();
		const { lost, nar, metadata } = await lostPathUpload(
			token,
			'publication-unreadable-references'
		);
		await runInDurableObject(currentServer(), (instance) => {
			instance.context.db
				.update(schema.narInfos)
				.set({ referencesJson: '{"not":"a list"}' })
				.where(eq(schema.narInfos.storePathHash, metadata.storePathHash))
				.run();
		});

		await verifyCurrentTenant();
		const replaced = await pathRowAndEdges(metadata.storePathHash);

		const lostRow = {
			generation: narInfoGenerationSchema.parse(0),
			narHash: lost.narHash
		};
		const row = {
			generation: narInfoGenerationSchema.parse(1),
			narHash: nar.narHash
		};
		expect(replaced).toStrictEqual({
			row,
			edges: [lostRow, row],
			cleanups: []
		});
	});

	it('keeps the cleanup of a replacement whose lost row changes after the charge', async () => {
		const token = await initialise();
		const { lost, nar, metadata } = await lostPathUpload(
			token,
			'publication-changed-before-replacement'
		);
		const changed = narInfoGenerationSchema.parse(7);
		// Another commit changes the lost row while the charge waits for D1.
		const charge = await runInDurableObject(currentServer(), (instance) => {
			const { db, d1 } = instance.context;
			const batch = d1.batch.bind(d1);
			const spy = vi
				.spyOn(d1, 'batch')
				.mockImplementation(async (statements) => {
					const result = await batch(statements);
					const [first] = statements;
					if (
						is(first, SQLiteSelectBase) &&
						first.toSQL().sql.startsWith(chargeGateQuery)
					) {
						spy.mockRestore();
						db.update(schema.narInfos)
							.set({ generation: changed })
							.where(eq(schema.narInfos.storePathHash, metadata.storePathHash))
							.run();
					}
					return result;
				});
			return Promise.resolve(spy);
		});
		let afterCharge;
		try {
			await verifyCurrentTenant();
			afterCharge = await pathRowAndEdges(metadata.storePathHash);
		} finally {
			charge.mockRestore();
		}
		const planned = {
			generation: narInfoGenerationSchema.parse(1),
			narHash: nar.narHash
		};
		// The planned generation's edge stays until its cleanup is due.
		expect(afterCharge).toStrictEqual({
			row: { generation: changed, narHash: lost.narHash },
			edges: [
				{ generation: narInfoGenerationSchema.parse(0), narHash: lost.narHash },
				planned
			],
			cleanups: [planned.generation]
		});
	});

	it('answers a publish-batch entry as a subscription does when its push expires during admission', async () => {
		const token = await initialise();
		const expiresAt = Math.floor(Date.now() / 1000) + 60;
		const pushId = await testPushIdFor(fixtureTenant, 8, expiresAt);
		const { entry, path } = await completedPublication(
			token,
			'publication-push-expires',
			{ pushId }
		);
		const isPushIdVerified = await runInDurableObject(
			currentServer(),
			(instance) => {
				instance.context.db
					.delete(schema.publicationOperations)
					.where(eq(schema.publicationOperations.id, entry.operationId))
					.run();
				const isVerified = vi.spyOn(PushCredentialIssuer.prototype, 'verify');
				isVerified.mockImplementationOnce(function (
					this: PushCredentialIssuer,
					...arguments_
				) {
					vi.setSystemTime(new Date((expiresAt + 1) * 1000));
					isVerified.mockRestore();
					return this.verify(...arguments_);
				});
				return Promise.resolve(isVerified);
			}
		);
		try {
			expect(
				await subscribe(token, undefined, pushId, entry, 'publish-batch')
			).toStrictEqual({
				ev: 'settled',
				uploadId: entry.operationId,
				response: {
					storePathHash: path.storePathHash,
					narHash: path.narHash,
					status: 'already-present'
				},
				grace: {}
			});
		} finally {
			isPushIdVerified.mockRestore();
		}
	});

	it.each([
		{ name: 'served', isServed: true },
		{ name: 'not served', isServed: false }
	])(
		'answers a publish-batch entry with no record and an expired push as a subscription does when the path is $name',
		async ({ name, isServed }) => {
			const token = await initialise();
			const expiresAt = Math.floor(Date.now() / 1000) + 60;
			const pushId = await testPushIdFor(fixtureTenant, 7, expiresAt);
			const completed = isServed
				? await completedPublication(token, `publication-pruned-${name}`, {
						pushId
					})
				: undefined;
			const planned = await plannedEntries(
				token,
				'/uploads/plan',
				[distinctPath('1')],
				undefined,
				pushId
			);
			const entry = completed?.entry ?? planned[0];
			if (entry === undefined) {
				throw new Error('Expected a planned entry');
			}
			await runInDurableObject(currentServer(), (instance) => {
				instance.context.db
					.delete(schema.publicationOperations)
					.where(eq(schema.publicationOperations.id, entry.operationId))
					.run();
				return Promise.resolve();
			});
			vi.setSystemTime(new Date((expiresAt + 1) * 1000));
			expect(
				await subscribe(token, undefined, pushId, entry, 'publish-batch')
			).toStrictEqual(
				isServed
					? {
							ev: 'settled',
							uploadId: entry.operationId,
							response: {
								storePathHash: entry.metadata.storePathHash,
								narHash: entry.metadata.narHash,
								status: 'already-present'
							},
							grace: {}
						}
					: {
							ev: 'publication-refused',
							uploadId: entry.operationId,
							reason: 'push-expired',
							status: StatusCodes.SERVICE_UNAVAILABLE,
							hasMessage: true
						}
			);
		}
	);

	it('refuses a repair as a retryable failure when the delete of its staged object outlasts the wait', async () => {
		const token = await initialise();
		const { entry, pushId } = await completedPublication(
			token,
			'publication-repair-deleting'
		);
		await deletePath(token, entry.metadata.storePathHash);
		const staged = r2ObjectKeySchema.parse(
			publicationStagingKey(fixtureTenant, pushId, entry.operationId)
		);
		const ending = () =>
			runInDurableObject(currentServer(), (instance) => {
				instance.context.stagingDeletes.end(staged);
				return Promise.resolve();
			});
		// The wait for the delete reaches its bound. `staging-deletes.test.ts`
		// tests the bound itself.
		const wait = await runInDurableObject(currentServer(), (instance) => {
			instance.context.stagingDeletes.begin(staged);
			return Promise.resolve(
				vi
					.spyOn(instance.context.stagingDeletes, 'finished')
					.mockRejectedValueOnce(
						new SubrequestTimeoutError('r2.staging-delete-wait')
					)
			);
		});
		try {
			const refused = await subscribe(
				token,
				undefined,
				pushId,
				entry,
				'publish-batch'
			);
			const during = await snapshot();
			const waits = wait.mock.calls.map(([key]) => key);
			await ending();
			// Once the delete finishes, the same repair is accepted.
			const accepted = await admit(token, pushId, entry);
			expect({
				refused,
				waits,
				states: during.operations.map((operation) => operation.state),
				pending: during.pending.length,
				accepted
			}).toStrictEqual({
				refused: {
					ev: 'publication-refused',
					uploadId: entry.operationId,
					reason: 'temporary-failure',
					status: StatusCodes.SERVICE_UNAVAILABLE,
					hasMessage: true
				},
				waits: [staged],
				states: ['servable'],
				pending: 0,
				accepted: [
					{ ev: 'publication-accepted', uploadId: entry.operationId },
					{ ev: 'upload-required', uploadId: entry.operationId }
				]
			});
		} finally {
			wait.mockRestore();
			await ending();
		}
	});

	it('waits for a staging delete that outlived its timeout and then accepts the repair', async () => {
		const token = await initialise();
		const [entry] = await plannedEntries(token, '/uploads/plan', [
			distinctPath('d')
		]);
		if (entry === undefined) {
			throw new Error('Expected a planned entry');
		}
		// The first admission accepts the operation, and its bytes never arrive.
		expect(await admit(token, testPushId, entry)).toStrictEqual([
			{ ev: 'publication-accepted', uploadId: entry.operationId },
			{ ev: 'upload-required', uploadId: entry.operationId }
		]);
		const staged = r2ObjectKeySchema.parse(
			publicationStagingKey(fixtureTenant, testPushId, entry.operationId)
		);
		const { promise: abandoned, resolve: finish } =
			Promise.withResolvers<undefined>();
		// Verification completes the operation, and the R2 delete of its staged
		// object outlives the bounded wait.
		const cleared = await runInDurableObject(
			currentServer(),
			async (instance) => {
				const blobs = instance.context.env.BLOBS;
				const originalDelete = blobs.delete.bind(blobs);
				const deletion = vi
					.spyOn(blobs, 'delete')
					.mockImplementation((keys) =>
						keys === staged
							? Promise.reject(
									new SubrequestTimeoutError('r2.delete', abandoned)
								)
							: originalDelete(keys)
					);
				try {
					await new UploadStateService(
						instance.context
					).clearPendingUploadAndStaging(
						entry.operationId,
						staged,
						entry.metadata.narHash,
						{ logger: rootLogger(), outcome: 'servable' }
					);
					return 'resolved';
				} catch (error) {
					return error instanceof SubrequestTimeoutError
						? 'timed out'
						: 'other';
				} finally {
					deletion.mockRestore();
				}
			}
		);
		const isTrackedBefore = await runInDurableObject(
			currentServer(),
			(instance) => Promise.resolve(instance.context.stagingDeletes.has(staged))
		);
		// Admission starts to wait for the abandoned delete. The test finishes
		// the delete after it has seen the wait.
		const waiting = new DurableObjectPause();
		const wait = await runInDurableObject(currentServer(), (instance) => {
			const deletes = instance.context.stagingDeletes;
			const finished = deletes.finished.bind(deletes);
			return Promise.resolve(
				vi.spyOn(deletes, 'finished').mockImplementationOnce((key) => {
					const done = finished(key);
					void waiting.stop();
					return done;
				})
			);
		});
		const session = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		try {
			session.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [entry]
			});
			const first = session.nextFrame();
			await waiting.reached();
			// Admission has not accepted the repair while it waits.
			const during = await snapshot();
			finish(undefined);
			const answer = [
				refusalFacts(await first),
				refusalFacts(await session.nextFrame())
			];
			const after = await snapshot();
			const states = (state: typeof after) => ({
				operations: state.operations.map((operation) => operation.state),
				pending: state.pending.length
			});
			expect({
				cleared,
				isTrackedBefore,
				during: states(during),
				answer,
				after: states(after)
			}).toStrictEqual({
				cleared: 'timed out',
				isTrackedBefore: true,
				during: { operations: ['servable'], pending: 0 },
				answer: [
					{ ev: 'publication-accepted', uploadId: entry.operationId },
					{ ev: 'upload-required', uploadId: entry.operationId }
				],
				after: { operations: ['accepted'], pending: 1 }
			});
		} finally {
			wait.mockRestore();
			finish(undefined);
			await waiting.release();
			await closeSessionAndWait(session.socket);
		}
	});

	it('refuses an entry as a retryable failure when a delete of its staged object starts after the wait', async () => {
		const token = await initialise();
		const [entry] = await plannedEntries(token, '/uploads/plan', [
			distinctPath('g')
		]);
		if (entry === undefined) {
			throw new Error('Expected a planned entry');
		}
		const staged = r2ObjectKeySchema.parse(
			publicationStagingKey(fixtureTenant, testPushId, entry.operationId)
		);
		// The wait finds no delete, and a delete of the key starts before the gate.
		const wait = await runInDurableObject(currentServer(), (instance) => {
			const deletes = instance.context.stagingDeletes;
			const finished = deletes.finished.bind(deletes);
			return Promise.resolve(
				vi.spyOn(deletes, 'finished').mockImplementationOnce(async (key) => {
					await finished(key);
					deletes.begin(key);
				})
			);
		});
		try {
			const answer = await admit(token, testPushId, entry);
			const { operations, pending } = await snapshot();
			expect({ answer, operations, pending }).toStrictEqual({
				answer: [
					{
						ev: 'publication-refused',
						uploadId: entry.operationId,
						reason: 'temporary-failure',
						status: StatusCodes.SERVICE_UNAVAILABLE,
						hasMessage: true
					}
				],
				operations: [],
				pending: []
			});
		} finally {
			wait.mockRestore();
			await runInDurableObject(currentServer(), (instance) => {
				instance.context.stagingDeletes.end(staged);
				return Promise.resolve();
			});
		}
	});

	it('answers from the current state when a repair accepts a completed operation during the availability check', async () => {
		const token = await initialise();
		const { entry, pushId } = await completedPublication(
			token,
			'publication-repair-during-check'
		);
		const availability = await runInDurableObject(
			currentServer(),
			(instance) => {
				const { db } = instance.context;
				const cache = db.select().from(schema.cacheIdentities).get();
				if (cache === undefined) {
					throw new Error('Expected the default cache');
				}
				const staged = r2ObjectKeySchema.parse(
					publicationStagingKey(fixtureTenant, pushId, entry.operationId)
				);
				const createdAt = isoTimestamp(new Date());
				const expiresAt = isoTimestamp(new Date(Date.now() + 60_000));
				let isRepaired = false;
				const spy = vi.spyOn(
					NarInfoObjectsService.prototype,
					'servableStorePathHashes'
				);
				spy.mockImplementation(function (
					this: NarInfoObjectsService,
					...arguments_
				) {
					const [, hashes] = arguments_;
					if (!isRepaired && hashes.includes(entry.metadata.storePathHash)) {
						isRepaired = true;
						db.update(schema.publicationOperations)
							.set({ state: 'accepted' })
							.where(eq(schema.publicationOperations.id, entry.operationId))
							.run();
						db.insert(schema.pendingUploads)
							.values({
								id: entry.operationId,
								cacheId: cache.id,
								narHash: entry.metadata.narHash,
								r2Key: staged,
								metadataJson: JSON.stringify(entry.metadata),
								createdAt,
								expiresAt
							})
							.run();
					}
					spy.mockRestore();
					const served = this.servableStorePathHashes(...arguments_);
					return served;
				});
				return Promise.resolve(spy);
			}
		);
		try {
			expect(
				await subscribe(token, undefined, pushId, entry, 'publish-batch')
			).toStrictEqual({
				ev: 'publication-refused',
				uploadId: entry.operationId,
				reason: 'temporary-failure',
				status: StatusCodes.SERVICE_UNAVAILABLE,
				hasMessage: true
			});
		} finally {
			availability.mockRestore();
		}
	});

	it.each([
		{
			name: 'a mismatch',
			change: (database: CupboardServer['context']['db'], id: UploadId) => {
				database
					.update(schema.pendingUploads)
					.set({ verdict: 'mismatch' })
					.where(eq(schema.pendingUploads.id, id))
					.run();
				database
					.update(schema.publicationOperations)
					.set({
						state: 'failed',
						resultJson: publicationFailureJson('mismatch')
					})
					.where(eq(schema.publicationOperations.id, id))
					.run();
			},
			answer: (id: UploadId) => ({
				ev: 'verdict',
				uploadId: id,
				status: 'mismatch',
				grace: {}
			})
		},
		{
			name: 'an expiry',
			change: (database: CupboardServer['context']['db'], id: UploadId) => {
				database
					.delete(schema.pendingUploads)
					.where(eq(schema.pendingUploads.id, id))
					.run();
				database
					.update(schema.publicationOperations)
					.set({ state: 'expired' })
					.where(eq(schema.publicationOperations.id, id))
					.run();
			},
			answer: (id: UploadId) => ({
				ev: 'publication-refused',
				uploadId: id,
				reason: 'recovery-expired',
				status: StatusCodes.SERVICE_UNAVAILABLE,
				hasMessage: true
			})
		}
	])(
		'answers from the state when $name is recorded during the staged object check',
		async ({ change, answer }) => {
			const token = await initialise();
			const [entry] = await plannedEntries(token, '/uploads/plan', [
				distinctPath('1')
			]);
			if (entry === undefined) {
				throw new Error('Expected a planned entry');
			}
			expect(await admit(token, testPushId, entry)).toStrictEqual([
				{ ev: 'publication-accepted', uploadId: entry.operationId },
				{ ev: 'upload-required', uploadId: entry.operationId }
			]);
			const staged = publicationStagingKey(
				fixtureTenant,
				testPushId,
				entry.operationId
			);
			const head = await runInDurableObject(currentServer(), (instance) => {
				const { db } = instance.context;
				const blobs = instance.context.env.BLOBS;
				const originalHead = blobs.head.bind(blobs);
				return Promise.resolve(
					vi.spyOn(blobs, 'head').mockImplementation((key) => {
						if (key === staged) {
							change(db, entry.operationId);
						}
						return originalHead(key);
					})
				);
			});
			try {
				expect(
					await subscribe(token, undefined, testPushId, entry, 'publish-batch')
				).toStrictEqual(answer(entry.operationId));
			} finally {
				head.mockRestore();
			}
		}
	);

	it('answers a replay that verification completes during the staged object check', async () => {
		const token = await initialise();
		const expiresAt = Math.floor(Date.now() / 1000) + 60;
		const pushId = await testPushIdFor(fixtureTenant, 6, expiresAt);
		const nar = await verifiableNar('publication-admission-staged-race');
		const path = uploadPathNegotiation(
			uploadMetadata({
				fileSize: nar.narBytes.byteLength,
				fileHash: nar.fileHash,
				narHash: nar.narHash,
				narSize: nar.narSize
			})
		);
		const [planned] = await plannedEntries(
			token,
			'/uploads/plan',
			[path],
			undefined,
			pushId
		);
		if (planned === undefined) {
			throw new Error('Expected a planned entry');
		}
		const entry = {
			...planned,
			blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
		};
		const staged = publicationStagingKey(
			fixtureTenant,
			pushId,
			entry.operationId
		);
		await putNarBytes(staged, nar);
		expect(await admit(token, pushId, entry)).toStrictEqual([
			{ ev: 'publication-accepted', uploadId: entry.operationId },
			{
				ev: 'deferred',
				uploadId: entry.operationId,
				storePathHash: path.storePathHash,
				narHash: path.narHash,
				grace: {}
			}
		]);
		const replay = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		// Admission reads the staged object through the Durable Object's binding.
		const pause = new DurableObjectPause();
		let isPaused = false;
		const head = await runInDurableObject(currentServer(), (instance) => {
			const blobs = instance.context.env.BLOBS;
			const originalHead = blobs.head.bind(blobs);
			return Promise.resolve(
				vi.spyOn(blobs, 'head').mockImplementation(async (key) => {
					if (key !== staged || isPaused) {
						return originalHead(key);
					}
					isPaused = true;
					await pause.stop();
					return originalHead(key);
				})
			);
		});
		try {
			vi.setSystemTime(new Date((expiresAt + 1) * 1000));
			replay.send({ op: 'publish-batch', pushId, entries: [entry] });
			await pause.reached();
			await commitUpload(token, entry.operationId);
			await pause.release();
			expect([refusalFacts(await replay.nextFrame())]).toStrictEqual([
				{
					ev: 'settled',
					uploadId: entry.operationId,
					response: {
						storePathHash: path.storePathHash,
						narHash: path.narHash,
						status: 'already-present'
					},
					grace: {}
				}
			]);
		} finally {
			await pause.release();
			head.mockRestore();
			await closeSessionAndWait(replay.socket);
		}
	});
});

it('requires bytes on a replay when a reusable NAR appears after a staged acceptance', async () => {
	await resetTestServer();
	const token = await initialise();
	const nar = await verifiableNar('publication-late-reuse');
	const narFields = {
		fileSize: nar.narBytes.byteLength,
		fileHash: nar.fileHash,
		narHash: nar.narHash,
		narSize: nar.narSize
	};
	const [entry] = await plannedEntries(token, '/uploads/plan', [
		uploadPathNegotiation(uploadMetadata(narFields))
	]);
	if (entry === undefined) {
		throw new Error('Expected a planned entry');
	}
	const session = await openCommitSession(token, undefined, publicationSession);
	try {
		const request = {
			op: 'publish-batch' as const,
			pushId: testPushId,
			entries: [entry]
		};
		session.send(request);
		const accepted = [await session.nextFrame(), await session.nextFrame()];
		await commitPath(
			token,
			uploadMetadata({
				...narFields,
				name: 'late-reuse',
				storePathHash: '2'.repeat(32)
			}),
			nar
		);
		session.send(request);
		const replayed = [await session.nextFrame(), await session.nextFrame()];
		const expected = [
			{ ev: 'publication-accepted', uploadId: entry.operationId },
			{ ev: 'upload-required', uploadId: entry.operationId }
		];
		expect({ accepted, replayed }).toStrictEqual({
			accepted: expected,
			replayed: expected
		});
	} finally {
		session.socket.close();
	}
});

it("keeps another operation's reservation when an upload of the same path fails verification", async () => {
	await resetTestServer();
	const token = await initialise();
	const nar = await verifiableNar('publication-shared-mismatch');
	const path = uploadPathNegotiation(
		uploadMetadata({
			fileSize: nar.narBytes.byteLength,
			fileHash: nar.fileHash,
			narHash: nar.narHash,
			narSize: nar.narSize
		})
	);
	const [mismatched] = await plannedEntries(token, '/uploads/plan', [path]);
	const [live] = await plannedEntries(token, '/uploads/plan', [path], {
		name: rootNameSchema.parse('run'),
		retention: { kind: 'inherit' }
	});
	if (mismatched === undefined || live === undefined) {
		throw new Error('Expected two planned entries');
	}
	const session = await openCommitSession(token, undefined, publicationSession);
	try {
		// Both operations start their commits, which share one reservation.
		for (const entry of [mismatched, live]) {
			await putNarBytes(
				publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
				nar
			);
			session.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [
					{
						...entry,
						blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
					}
				]
			});
			await session.nextFrame();
			await session.nextFrame();
		}
	} finally {
		session.socket.close();
	}
	const claim = await currentServer().claimVerificationBatch(
		10,
		Number.MAX_SAFE_INTEGER
	);
	await currentServer().recordVerifications(claim.owner, [
		{
			uploadId: mismatched.operationId,
			verdict: {
				kind: 'verified',
				verification: {
					ok: false,
					reason: 'nar-hash-mismatch',
					actualNarHash: nixSha256Hash('9')
				}
			}
		}
	]);
	const outcome = await runInDurableObject(currentServer(), (instance) => {
		const store = new PublicationStore(instance.context);
		return Promise.resolve({
			claimed: claim.claims
				.map((claimed) => claimed.uploadId)
				.toSorted((left, right) => left.localeCompare(right)),
			narInfos: instance.context.db
				.select({ storePathHash: schema.narInfos.storePathHash })
				.from(schema.narInfos)
				.all(),
			mismatched: store.get(mismatched.operationId)?.state,
			live: store.get(live.operationId)?.state
		});
	});
	expect(outcome).toStrictEqual({
		claimed: [mismatched.operationId, live.operationId].toSorted(
			(left, right) => left.localeCompare(right)
		),
		narInfos: [{ storePathHash: path.storePathHash }],
		mismatched: 'failed',
		live: 'accepted'
	});
});

it("keeps another operation's reservation when an exhausted upload of the same path fails", async () => {
	await resetTestServer();
	ignoreAlarmsUntilTestFinishes();
	const token = await initialise();
	const nar = await verifiableNar('publication-shared-exhausted');
	const path = uploadPathNegotiation(
		uploadMetadata({
			fileSize: nar.narBytes.byteLength,
			fileHash: nar.fileHash,
			narHash: nar.narHash,
			narSize: nar.narSize
		})
	);
	const [exhausted] = await plannedEntries(token, '/uploads/plan', [path]);
	const [live] = await plannedEntries(token, '/uploads/plan', [path], {
		name: rootNameSchema.parse('run'),
		retention: { kind: 'inherit' }
	});
	if (exhausted === undefined || live === undefined) {
		throw new Error('Expected two planned entries');
	}
	const session = await openCommitSession(token, undefined, publicationSession);
	try {
		// Both operations start their commits, which share one reservation.
		for (const entry of [exhausted, live]) {
			await putNarBytes(
				publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
				nar
			);
			session.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [
					{
						...entry,
						blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
					}
				]
			});
			await session.nextFrame();
			await session.nextFrame();
		}
	} finally {
		session.socket.close();
	}
	const outcome = await runInDurableObject(
		currentServer(),
		async (instance) => {
			const { db } = instance.context;
			db.update(schema.pendingUploads)
				.set({ verdict: 'pending', settleExhaustion: 'attempt-limit' })
				.where(eq(schema.pendingUploads.id, exhausted.operationId))
				.run();
			const completed = await asOneInvocation(() =>
				verificationOf(instance).processExhaustedUploads(rootLogger())
			);
			const store = new PublicationStore(instance.context);
			return {
				completed,
				narInfos: db
					.select({ storePathHash: schema.narInfos.storePathHash })
					.from(schema.narInfos)
					.all(),
				exhausted: store.get(exhausted.operationId)?.state,
				live: store.get(live.operationId)?.state
			};
		}
	);
	expect(outcome).toStrictEqual({
		completed: 1,
		narInfos: [{ storePathHash: path.storePathHash }],
		exhausted: 'failed',
		live: 'accepted'
	});
});

it('attaches the run root of an exhausted upload whose shared generation is charged before its narinfo object is published', async () => {
	vi.setSystemTime(vi.getRealSystemTime());
	await resetTestServer();
	ignoreAlarmsUntilTestFinishes();
	const token = await initialise();
	const nar = await verifiableNar('publication-shared-exhausted-charged');
	const path = uploadPathNegotiation(
		uploadMetadata({
			fileSize: nar.narBytes.byteLength,
			fileHash: nar.fileHash,
			narHash: nar.narHash,
			narSize: nar.narSize
		})
	);
	const exhaustedRoot = rootNameSchema.parse('exhausted');
	const [exhausted] = await plannedEntries(token, '/uploads/plan', [path], {
		name: exhaustedRoot,
		retention: { kind: 'inherit' }
	});
	const [live] = await plannedEntries(token, '/uploads/plan', [path], {
		name: rootNameSchema.parse('run'),
		retention: { kind: 'inherit' }
	});
	if (exhausted === undefined || live === undefined) {
		throw new Error('Expected two planned entries');
	}
	const blob = { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength };
	// Both operations start their commits, which share one reservation.
	for (const entry of [live, exhausted]) {
		await putNarBytes(
			publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
			nar
		);
		await admit(token, testPushId, { ...entry, blob });
	}
	const claim = await currentServer().claimVerificationBatch(
		10,
		Number.MAX_SAFE_INTEGER
	);
	// The live operation's verification charges the commit and stops before it
	// publishes the narinfo object.
	const publication = new DurableObjectPause();
	const isPublished = vi
		.spyOn(NarInfoObjectsService.prototype, 'publishNarInfoObjectWhile')
		.mockImplementationOnce(async function (
			this: NarInfoObjectsService,
			...arguments_
		) {
			isPublished.mockRestore();
			await publication.stop();
			return this.publishNarInfoObjectWhile(...arguments_);
		});
	try {
		const recorded = currentServer().recordVerifications(claim.owner, [
			{
				uploadId: live.operationId,
				verdict: { kind: 'verified', verification: { ok: true, ...blob } }
			}
		]);
		await publication.reached();
		const outcome = await runInDurableObject(
			currentServer(),
			async (instance) => {
				const { db } = instance.context;
				// The other operation's upload is exhausted, and its claim lease
				// ends.
				db.update(schema.pendingUploads)
					.set({
						verdict: 'pending',
						settleExhaustion: 'attempt-limit',
						claimOwner: sql`null`,
						claimedAt: sql`null`
					})
					.where(eq(schema.pendingUploads.id, exhausted.operationId))
					.run();
				const completed = await asOneInvocation(() =>
					verificationOf(instance).processExhaustedUploads(rootLogger())
				);
				return {
					completed,
					exhausted: new PublicationStore(instance.context).get(
						exhausted.operationId
					)?.state,
					targets: db
						.select({
							rootName: schema.retentionRootTargets.rootName,
							storePathHash: schema.retentionRootTargets.storePathHash
						})
						.from(schema.retentionRootTargets)
						.all()
				};
			}
		);
		await publication.release();
		await recorded;
		expect(outcome).toStrictEqual({
			completed: 1,
			exhausted: 'accepted',
			targets: [
				{ rootName: exhaustedRoot, storePathHash: path.storePathHash },
				{ rootName: 'run', storePathHash: path.storePathHash }
			]
		});
	} finally {
		isPublished.mockRestore();
		await publication.release();
	}
});

it("keeps another operation's reservation when an upload of the same path verifies while the tenant is suspended", async () => {
	await resetTestServer();
	const token = await initialise();
	const nar = await verifiableNar('publication-shared-suspended');
	const path = uploadPathNegotiation(
		uploadMetadata({
			fileSize: nar.narBytes.byteLength,
			fileHash: nar.fileHash,
			narHash: nar.narHash,
			narSize: nar.narSize
		})
	);
	const [stopped] = await plannedEntries(token, '/uploads/plan', [path]);
	const [live] = await plannedEntries(token, '/uploads/plan', [path], {
		name: rootNameSchema.parse('run'),
		retention: { kind: 'inherit' }
	});
	if (stopped === undefined || live === undefined) {
		throw new Error('Expected two planned entries');
	}
	const session = await openCommitSession(token, undefined, publicationSession);
	try {
		// Both operations start their commits, which share one reservation.
		for (const entry of [stopped, live]) {
			await putNarBytes(
				publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
				nar
			);
			session.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [
					{
						...entry,
						blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
					}
				]
			});
			await session.nextFrame();
			await session.nextFrame();
		}
	} finally {
		session.socket.close();
	}
	const claim = await currentServer().claimVerificationBatch(
		10,
		Number.MAX_SAFE_INTEGER
	);
	// The tenant is suspended after the verification pass reads it as active
	// and before the commit is charged. A suspended tenant can be resumed, and
	// the live operation can then commit on the reservation.
	const materialised: unknown[] = [];
	const materialise = vi
		.spyOn(CommitPipelineService.prototype, 'materialiseBatched')
		.mockImplementationOnce(async function (
			this: CommitPipelineService,
			...arguments_
		) {
			materialise.mockRestore();
			await suspendTenant(fixtureTenant);
			const result = await this.materialiseBatched(...arguments_);
			materialised.push(result);
			return result;
		});
	try {
		await currentServer().recordVerifications(claim.owner, [
			{
				uploadId: stopped.operationId,
				verdict: {
					kind: 'verified',
					verification: {
						ok: true,
						fileHash: nar.fileHash,
						fileSize: nar.narBytes.byteLength
					}
				}
			}
		]);
	} finally {
		materialise.mockRestore();
	}
	const outcome = await runInDurableObject(currentServer(), (instance) => {
		const store = new PublicationStore(instance.context);
		return Promise.resolve({
			claimed: claim.claims
				.map((claimed) => claimed.uploadId)
				.toSorted((left, right) => left.localeCompare(right)),
			narInfos: instance.context.db
				.select({ storePathHash: schema.narInfos.storePathHash })
				.from(schema.narInfos)
				.all(),
			stopped: store.get(stopped.operationId)?.state,
			live: store.get(live.operationId)?.state
		});
	});
	expect({ ...outcome, materialised }).toStrictEqual({
		claimed: [stopped.operationId, live.operationId].toSorted((left, right) =>
			left.localeCompare(right)
		),
		narInfos: [{ storePathHash: path.storePathHash }],
		stopped: 'accepted',
		live: 'accepted',
		materialised: [{ kind: 'tenant-inactive', tenantStatus: 'suspended' }]
	});
});

it("keeps another operation's reservation when a reuse commit of the same path finds the tenant suspended", async () => {
	await resetTestServer();
	const token = await initialise();
	const nar = await verifiableNar('publication-shared-session-suspended');
	const narFields = {
		fileSize: nar.narBytes.byteLength,
		fileHash: nar.fileHash,
		narHash: nar.narHash,
		narSize: nar.narSize
	};
	const path = uploadPathNegotiation(uploadMetadata(narFields));
	const [reusing] = await plannedEntries(token, '/uploads/plan', [path]);
	const [live] = await plannedEntries(token, '/uploads/plan', [path], {
		name: rootNameSchema.parse('run'),
		retention: { kind: 'inherit' }
	});
	if (reusing === undefined || live === undefined) {
		throw new Error('Expected two planned entries');
	}
	const blob = { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength };
	const session = await openCommitSession(token, undefined, publicationSession);
	try {
		session.send({ op: 'publish-batch', pushId: testPushId, entries: [live] });
		expect([
			await session.nextFrame(),
			await session.nextFrame()
		]).toStrictEqual([
			{ ev: 'publication-accepted', uploadId: live.operationId },
			{ ev: 'upload-required', uploadId: live.operationId }
		]);
		// Another path makes the NAR reusable, and the live operation's bytes
		// arrive.
		await commitPath(
			token,
			uploadMetadata({
				...narFields,
				name: 'shared-session-suspended',
				storePathHash: '3'.repeat(32)
			}),
			nar
		);
		await putNarBytes(
			publicationStagingKey(fixtureTenant, testPushId, live.operationId),
			nar
		);
		// After the reuse commit reserves the row, the live operation starts its
		// commit, which shares the reservation. The tenant is then suspended
		// before the reuse commit is charged.
		const materialised: unknown[] = [];
		const materialise = await runInDurableObject(
			currentServer(),
			(instance) => {
				const { db } = instance.context;
				const spy = vi
					.spyOn(CommitPipelineService.prototype, 'materialiseBatched')
					.mockImplementationOnce(async function (
						this: CommitPipelineService,
						...arguments_
					) {
						spy.mockRestore();
						db.update(schema.pendingUploads)
							.set({ verdict: 'pending' })
							.where(eq(schema.pendingUploads.id, live.operationId))
							.run();
						await suspendTenant(fixtureTenant);
						const result = await this.materialiseBatched(...arguments_);
						materialised.push(result);
						return result;
					});
				return Promise.resolve(spy);
			}
		);
		try {
			session.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [{ ...reusing, blob }]
			});
			const answer = [];
			for (const frame of [
				await session.nextFrame(),
				await session.nextFrame()
			]) {
				if (frame.ev !== 'error') {
					answer.push(frame);
					continue;
				}
				const { message, ...facts } = frame;
				answer.push({ ...facts, hasMessage: message.length > 0 });
			}
			// An operator resumes the tenant, and the live operation's commit can
			// then use the reservation.
			await resumeTenant(
				drizzleD1(env.CUPBOARD_DB, { schema: d1Schema }),
				fixtureTenant
			);
			const resumed = await runInDurableObject(currentServer(), (instance) => {
				const store = new PublicationStore(instance.context);
				return Promise.resolve({
					narInfos: instance.context.db
						.select({ storePathHash: schema.narInfos.storePathHash })
						.from(schema.narInfos)
						.where(eq(schema.narInfos.storePathHash, path.storePathHash))
						.all(),
					reusing: store.get(reusing.operationId)?.state,
					live: store.get(live.operationId)?.state
				});
			});
			expect({ answer, materialised, resumed }).toStrictEqual({
				answer: [
					{ ev: 'publication-accepted', uploadId: reusing.operationId },
					{
						ev: 'error',
						uploadId: reusing.operationId,
						status: StatusCodes.FORBIDDEN,
						hasMessage: true
					}
				],
				materialised: [{ kind: 'tenant-inactive', tenantStatus: 'suspended' }],
				resumed: {
					narInfos: [{ storePathHash: path.storePathHash }],
					reusing: 'accepted',
					live: 'accepted'
				}
			});
		} finally {
			materialise.mockRestore();
		}
	} finally {
		await closeSessionAndWait(session.socket);
	}
});

it.each(
	(['blob-gone', 'tenant-inactive'] as const).flatMap((failure) =>
		(['charge', 'overflow'] as const).map((race) => ({ failure, race }))
	)
)(
	'keeps a reuse commit whose release read is stale after $failure because of a $race',
	async ({ failure, race }) => {
		vi.setSystemTime(vi.getRealSystemTime());
		await resetTestServer();
		const token = await initialise();
		const nar = await verifiableNar(
			`publication-stale-release-${failure}-${race}`
		);
		const narFields = {
			fileSize: nar.narBytes.byteLength,
			fileHash: nar.fileHash,
			narHash: nar.narHash,
			narSize: nar.narSize
		};
		const path = uploadPathNegotiation(uploadMetadata(narFields));
		const [reusing] = await plannedEntries(token, '/uploads/plan', [path], {
			name: rootNameSchema.parse('run'),
			retention: { kind: 'inherit' }
		});
		const [live] = await plannedEntries(token, '/uploads/plan', [path]);
		if (reusing === undefined || live === undefined) {
			throw new Error('Expected two planned entries');
		}
		const blob = { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength };
		if (race === 'charge') {
			expect(await admit(token, testPushId, live)).toStrictEqual([
				{ ev: 'publication-accepted', uploadId: live.operationId },
				{ ev: 'upload-required', uploadId: live.operationId }
			]);
			await putNarBytes(
				publicationStagingKey(fixtureTenant, testPushId, live.operationId),
				nar
			);
		}
		// Another path makes the NAR reusable.
		await commitPath(
			token,
			uploadMetadata({ ...narFields, storePathHash: '3'.repeat(32) }),
			nar
		);
		// The reuse commit reserves the row and fails. For a charge, the live
		// operation's commit then shares the reservation. The read of the
		// reservation stops until the test releases it.
		const read = new DurableObjectPause();
		let recordCharge:
			| ((reservation: Parameters<ReservationCharges['record']>[0]) => void)
			| undefined;
		const spies = await runInDurableObject(currentServer(), (instance) => {
			const { db } = instance.context;
			const materialise = vi
				.spyOn(CommitPipelineService.prototype, 'materialiseBatched')
				.mockImplementationOnce(() => {
					materialise.mockRestore();
					if (race === 'charge') {
						db.update(schema.pendingUploads)
							.set({ verdict: 'pending' })
							.where(eq(schema.pendingUploads.id, live.operationId))
							.run();
					}
					return Promise.resolve(
						failure === 'blob-gone'
							? { kind: 'blob-gone' as const }
							: {
									kind: 'tenant-inactive' as const,
									tenantStatus: 'suspended' as const
								}
					);
				});
			const mark = vi
				.spyOn(ReservationCharges.prototype, 'mark')
				.mockImplementationOnce(function (this: ReservationCharges) {
					mark.mockRestore();
					recordCharge = (reservation) => {
						this.record(reservation);
					};
					return this.mark();
				});
			const isCharged = vi
				.spyOn(CommitPipelineService.prototype, 'isGenerationCharged')
				.mockImplementationOnce(async function (
					this: CommitPipelineService,
					...arguments_
				) {
					isCharged.mockRestore();
					const wasCharged = await this.isGenerationCharged(...arguments_);
					await read.stop();
					return wasCharged;
				});
			return Promise.resolve([materialise, mark, isCharged]);
		});
		const session = await openCommitSession(
			token,
			undefined,
			publicationSession
		);
		try {
			session.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [{ ...reusing, blob }]
			});
			const accepted = refusalFacts(await session.nextFrame());
			await read.reached();
			if (race === 'charge') {
				// Another pass has claimed the reuse commit, and the live operation's
				// verification charges the shared generation.
				await runInDurableObject(currentServer(), (instance) => {
					instance.context.db
						.update(schema.pendingUploads)
						.set({
							claimOwner: 'other-pass',
							claimedAt: isoTimestamp(new Date())
						})
						.where(eq(schema.pendingUploads.id, reusing.operationId))
						.run();
					return Promise.resolve();
				});
				await recordClaimedVerification(live.operationId, {
					ok: true,
					...blob
				});
			} else {
				// Unrelated charges push the reservation out of the charge history.
				await runInDurableObject(currentServer(), (instance) => {
					const cache =
						instance.context.cacheRepository.require(defaultCache());
					for (let index = 0; index <= 1024; index += 1) {
						recordCharge?.({
							cacheId: cache.id,
							storePathHash: storePathHashSchema.parse(
								String(index).padStart(32, '0')
							),
							generation: narInfoGenerationSchema.parse(0)
						});
					}
					return Promise.resolve();
				});
			}
			await read.release();
			const answer = refusalFacts(await session.nextFrame());
			const owners = await runInDurableObject(currentServer(), (instance) =>
				Promise.resolve({
					narInfos: instance.context.db
						.select({ storePathHash: schema.narInfos.storePathHash })
						.from(schema.narInfos)
						.where(eq(schema.narInfos.storePathHash, path.storePathHash))
						.all(),
					pending: instance.context.db
						.select({
							id: schema.pendingUploads.id,
							verdict: schema.pendingUploads.verdict
						})
						.from(schema.pendingUploads)
						.where(eq(schema.pendingUploads.id, reusing.operationId))
						.all()
				})
			);
			await verifyCurrentTenant();
			const after = await runInDurableObject(currentServer(), (instance) => {
				const store = new PublicationStore(instance.context);
				return Promise.resolve({
					targets: instance.context.db
						.select({
							rootName: schema.retentionRootTargets.rootName,
							storePathHash: schema.retentionRootTargets.storePathHash
						})
						.from(schema.retentionRootTargets)
						.all(),
					pending: instance.context.db
						.select({ id: schema.pendingUploads.id })
						.from(schema.pendingUploads)
						.all(),
					reusing: store.get(reusing.operationId)?.state
				});
			});
			expect({ accepted, answer, owners, after }).toStrictEqual({
				accepted: { ev: 'publication-accepted', uploadId: reusing.operationId },
				answer: {
					ev: 'deferred',
					uploadId: reusing.operationId,
					storePathHash: path.storePathHash,
					narHash: path.narHash,
					grace: {}
				},
				owners: {
					narInfos: [{ storePathHash: path.storePathHash }],
					pending: [{ id: reusing.operationId, verdict: 'pending' }]
				},
				// The reuse commit applies its run root to the generation that
				// another upload charged, or to its own.
				after: {
					targets: [{ rootName: 'run', storePathHash: path.storePathHash }],
					pending: [],
					reusing: race === 'charge' ? 'accepted' : 'servable'
				}
			});
		} finally {
			for (const spy of spies) {
				spy.mockRestore();
			}
			await read.release();
			await closeSessionAndWait(session.socket);
		}
	}
);

it("keeps another operation's reservation when a reuse commit of the same path is over quota", async () => {
	await resetTestServer();
	const token = await initialise();
	const nar = await verifiableNar('publication-shared-reuse-over-quota');
	const narFields = {
		fileSize: nar.narBytes.byteLength,
		fileHash: nar.fileHash,
		narHash: nar.narHash,
		narSize: nar.narSize
	};
	const path = uploadPathNegotiation(uploadMetadata(narFields));
	const [reusing] = await plannedEntries(token, '/uploads/plan', [path]);
	const [live] = await plannedEntries(token, '/uploads/plan', [path], {
		name: rootNameSchema.parse('run'),
		retention: { kind: 'inherit' }
	});
	if (reusing === undefined || live === undefined) {
		throw new Error('Expected two planned entries');
	}
	const blob = { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength };
	const session = await openCommitSession(token, undefined, publicationSession);
	try {
		session.send({ op: 'publish-batch', pushId: testPushId, entries: [live] });
		await session.nextFrame();
		await session.nextFrame();
		// Another path makes the NAR reusable, and the live operation's bytes
		// arrive.
		await commitPath(
			token,
			uploadMetadata({
				...narFields,
				name: 'shared-reuse-over-quota',
				storePathHash: '3'.repeat(32)
			}),
			nar
		);
		await putNarBytes(
			publicationStagingKey(fixtureTenant, testPushId, live.operationId),
			nar
		);
		// After the reuse commit reserves the row, the live operation starts its
		// commit, which shares the reservation. The reuse commit's charge then
		// exceeds the quota.
		const materialise = await runInDurableObject(
			currentServer(),
			(instance) => {
				const { db } = instance.context;
				const spy = vi
					.spyOn(CommitPipelineService.prototype, 'materialiseBatched')
					.mockImplementationOnce(() => {
						spy.mockRestore();
						db.update(schema.pendingUploads)
							.set({ verdict: 'pending' })
							.where(eq(schema.pendingUploads.id, live.operationId))
							.run();
						return Promise.resolve({ kind: 'over-quota' as const });
					});
				return Promise.resolve(spy);
			}
		);
		try {
			session.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [{ ...reusing, blob }]
			});
			const answer = [];
			for (const frame of [
				await session.nextFrame(),
				await session.nextFrame()
			]) {
				if (frame.ev !== 'error') {
					answer.push(frame);
					continue;
				}
				const { message, ...facts } = frame;
				answer.push({ ...facts, hasMessage: message.length > 0 });
			}
			const after = await runInDurableObject(currentServer(), (instance) => {
				const store = new PublicationStore(instance.context);
				return Promise.resolve({
					narInfos: instance.context.db
						.select({ storePathHash: schema.narInfos.storePathHash })
						.from(schema.narInfos)
						.where(eq(schema.narInfos.storePathHash, path.storePathHash))
						.all(),
					live: store.get(live.operationId)?.state
				});
			});
			expect({ answer, after }).toStrictEqual({
				answer: [
					{ ev: 'publication-accepted', uploadId: reusing.operationId },
					{
						ev: 'error',
						uploadId: reusing.operationId,
						status: StatusCodes.INSUFFICIENT_STORAGE,
						hasMessage: true
					}
				],
				after: {
					narInfos: [{ storePathHash: path.storePathHash }],
					live: 'accepted'
				}
			});
		} finally {
			materialise.mockRestore();
		}
	} finally {
		await closeSessionAndWait(session.socket);
	}
});

it("keeps another operation's run root target when an upload of the same path finds its staged object missing", async () => {
	vi.setSystemTime(vi.getRealSystemTime());
	await resetTestServer();
	const token = await initialise();
	const nar = await verifiableNar('publication-shared-missing-object');
	const path = uploadPathNegotiation(
		uploadMetadata({
			fileSize: nar.narBytes.byteLength,
			fileHash: nar.fileHash,
			narHash: nar.narHash,
			narSize: nar.narSize
		})
	);
	const [live] = await plannedEntries(token, '/uploads/plan', [path], {
		name: rootNameSchema.parse('run'),
		retention: { kind: 'inherit' }
	});
	const [missing] = await plannedEntries(token, '/uploads/plan', [path]);
	if (missing === undefined || live === undefined) {
		throw new Error('Expected two planned entries');
	}
	const blob = { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength };
	// Both operations start their commits, which share one reservation.
	for (const entry of [live, missing]) {
		await putNarBytes(
			publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
			nar
		);
		await admit(token, testPushId, { ...entry, blob });
	}
	const claim = await currentServer().claimVerificationBatch(
		10,
		Number.MAX_SAFE_INTEGER
	);
	// The live operation's commit completes and attaches the path to its run
	// root. The other operation's staged object is then missing.
	await currentServer().recordVerifications(claim.owner, [
		{
			uploadId: live.operationId,
			verdict: { kind: 'verified', verification: { ok: true, ...blob } }
		}
	]);
	await currentServer().recordVerifications(claim.owner, [
		{ uploadId: missing.operationId, verdict: { kind: 'missing' } }
	]);
	const after = await runInDurableObject(currentServer(), (instance) => {
		const store = new PublicationStore(instance.context);
		return Promise.resolve({
			targets: instance.context.db
				.select({
					rootName: schema.retentionRootTargets.rootName,
					storePathHash: schema.retentionRootTargets.storePathHash
				})
				.from(schema.retentionRootTargets)
				.all(),
			narInfos: instance.context.db
				.select({ storePathHash: schema.narInfos.storePathHash })
				.from(schema.narInfos)
				.all(),
			live: store.get(live.operationId)?.state,
			missing: store.get(missing.operationId)?.state
		});
	});
	expect(after).toStrictEqual({
		targets: [{ rootName: 'run', storePathHash: path.storePathHash }],
		narInfos: [{ storePathHash: path.storePathHash }],
		live: 'servable',
		missing: 'accepted'
	});
});

it('records the charge of a timed-out batch again when the batch finishes', async () => {
	await resetTestServer();
	const token = await initialise();
	const nar = await verifiableNar('publication-abandoned-charge');
	const metadata = uploadMetadata({
		fileSize: nar.narBytes.byteLength,
		fileHash: nar.fileHash,
		narHash: nar.narHash,
		narSize: nar.narSize
	});
	// The first charge batch reaches D1, and its bounded wait times out
	// before it settles.
	let settle: (() => Promise<void>) | undefined;
	const spies = await runInDurableObject(currentServer(), (instance) => {
		// The promise belongs to the Durable Object's context, where it settles.
		const { promise: abandoned, resolve } = Promise.withResolvers<undefined>();
		settle = async () => {
			resolve(undefined);
			await abandoned;
		};
		const { d1 } = instance.context;
		const batch = d1.batch.bind(d1);
		const charge = vi
			.spyOn(d1, 'batch')
			.mockImplementation(async (statements) => {
				const [first] = statements;
				if (
					!is(first, SQLiteSelectBase) ||
					!first.toSQL().sql.startsWith(chargeGateQuery)
				) {
					return batch(statements);
				}
				charge.mockRestore();
				await batch(statements);
				throw new SubrequestTimeoutError('d1.batch', abandoned);
			});
		return Promise.resolve(charge);
	});
	const record = vi.spyOn(ReservationCharges.prototype, 'record');
	const recorded = () =>
		record.mock.calls.filter(
			([reservation]) => reservation.storePathHash === metadata.storePathHash
		).length;
	try {
		await commitPath(token, metadata, nar);
		const beforeFinishing = recorded();
		await runInDurableObject(currentServer(), () => settle?.());
		expect({ beforeFinishing, afterFinishing: recorded() }).toStrictEqual({
			beforeFinishing: 2,
			afterFinishing: 3
		});
	} finally {
		spies.mockRestore();
		record.mockRestore();
	}
});

it('reads whether a reservation is committed outside the input gate when an upload finds its staged object missing', async () => {
	vi.setSystemTime(vi.getRealSystemTime());
	await resetTestServer();
	const token = await initialise();
	const nar = await verifiableNar('publication-missing-object-gate');
	const path = uploadPathNegotiation(
		uploadMetadata({
			fileSize: nar.narBytes.byteLength,
			fileHash: nar.fileHash,
			narHash: nar.narHash,
			narSize: nar.narSize
		})
	);
	const [missing] = await plannedEntries(token, '/uploads/plan', [path]);
	if (missing === undefined) {
		throw new Error('Expected a planned entry');
	}
	await putNarBytes(
		publicationStagingKey(fixtureTenant, testPushId, missing.operationId),
		nar
	);
	// The commit starts and reserves the path's row. No other commit shares
	// the reservation.
	await admit(token, testPushId, {
		...missing,
		blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
	});
	const claim = await currentServer().claimVerificationBatch(
		10,
		Number.MAX_SAFE_INTEGER
	);
	const probe = new GateProbe();
	const spies = await runInDurableObject(currentServer(), (instance) =>
		Promise.resolve([
			probe.watch(instance.context),
			probeEdgeReads(probe, instance.context)
		])
	);
	try {
		const recorded = currentServer().recordVerifications(claim.owner, [
			{ uploadId: missing.operationId, verdict: { kind: 'missing' } }
		]);
		const stopped = await probe.first(recorded);
		// Another request reaches the object while the read waits.
		const during = await snapshot();
		await probe.pause.release();
		await recorded;
		const after = await runInDurableObject(currentServer(), (instance) =>
			Promise.resolve({
				narInfos: instance.context.db
					.select({ storePathHash: schema.narInfos.storePathHash })
					.from(schema.narInfos)
					.all(),
				state: new PublicationStore(instance.context).get(missing.operationId)
					?.state
			})
		);
		expect({
			stopped,
			calls: probe.calls,
			during: during.operations.map((operation) => operation.state),
			after
		}).toStrictEqual({
			stopped: 'stopped',
			calls: [false],
			during: ['accepted'],
			after: { narInfos: [], state: 'failed' }
		});
	} finally {
		await probe.pause.release();
		for (const spy of spies) {
			spy.mockRestore();
		}
	}
});

it('reclaims a shared reservation when both of its uploads are exhausted at the same time', async () => {
	vi.setSystemTime(vi.getRealSystemTime());
	await resetTestServer();
	ignoreAlarmsUntilTestFinishes();
	const token = await initialise();
	const rounds = [];
	for (const round of ['1', '2', '3']) {
		const nar = await verifiableNar(`publication-shared-exhausted-${round}`);
		const path = uploadPathNegotiation(
			uploadMetadata({
				fileSize: nar.narBytes.byteLength,
				fileHash: nar.fileHash,
				narHash: nar.narHash,
				narSize: nar.narSize,
				storePathHash: round.repeat(32)
			})
		);
		const [first] = await plannedEntries(token, '/uploads/plan', [path]);
		const [second] = await plannedEntries(token, '/uploads/plan', [path], {
			name: rootNameSchema.parse('run'),
			retention: { kind: 'inherit' }
		});
		if (first === undefined || second === undefined) {
			throw new Error('Expected two planned entries');
		}
		const blob = { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength };
		// Both operations start their commits, which share one reservation.
		for (const entry of [first, second]) {
			await putNarBytes(
				publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
				nar
			);
			await admit(token, testPushId, { ...entry, blob });
		}
		// The first upload's pass decides inside its gate and stops before it
		// clears its pending row. A second pass then fails the other upload.
		const cleanup = new DurableObjectPause();
		const spy = await runInDurableObject(currentServer(), (instance) => {
			instance.context.db
				.update(schema.pendingUploads)
				.set({ verdict: 'pending', settleExhaustion: 'attempt-limit' })
				.run();
			const refresh = vi
				.spyOn(UploadStateService.prototype, 'clearDeliveredNarRefresh')
				.mockImplementationOnce(async function (
					this: UploadStateService,
					...arguments_
				) {
					refresh.mockRestore();
					await cleanup.stop();
					return this.clearDeliveredNarRefresh(...arguments_);
				});
			return Promise.resolve(refresh);
		});
		try {
			const firstPass = runInDurableObject(currentServer(), (instance) =>
				asOneInvocation(() =>
					verificationOf(instance).processExhaustedUploads(rootLogger())
				)
			);
			await cleanup.reached();
			const secondCompleted = await runInDurableObject(
				currentServer(),
				(instance) =>
					asOneInvocation(() =>
						verificationOf(instance).processExhaustedUploads(rootLogger())
					)
			);
			await cleanup.release();
			const completed = [await firstPass, secondCompleted];
			rounds.push(
				await runInDurableObject(currentServer(), (instance) => {
					const store = new PublicationStore(instance.context);
					return Promise.resolve({
						completed,
						narInfos: instance.context.db
							.select({ storePathHash: schema.narInfos.storePathHash })
							.from(schema.narInfos)
							.where(eq(schema.narInfos.storePathHash, path.storePathHash))
							.all(),
						pending: instance.context.db
							.select({ id: schema.pendingUploads.id })
							.from(schema.pendingUploads)
							.all(),
						states: [first, second].map(
							(entry) => store.get(entry.operationId)?.state
						)
					});
				})
			);
		} finally {
			spy.mockRestore();
			await cleanup.release();
		}
	}
	const concluded = {
		completed: [1, 1],
		narInfos: [],
		pending: [],
		states: ['failed', 'failed']
	};
	expect(rounds).toStrictEqual([concluded, concluded, concluded]);
});

it.each([
	{ change: 'a verification pass claims it', isNewCommit: false },
	{ change: 'its commit starts again', isNewCommit: true }
])(
	'counts a released commit as started again when $change',
	async ({ isNewCommit }) => {
		await resetTestServer();
		const token = await initialise();
		const nar = await verifiableNar(
			`publication-released-${String(isNewCommit)}`
		);
		const path = uploadPathNegotiation(
			uploadMetadata({
				fileSize: nar.narBytes.byteLength,
				fileHash: nar.fileHash,
				narHash: nar.narHash,
				narSize: nar.narSize
			})
		);
		const [live] = await plannedEntries(token, '/uploads/plan', [path]);
		const [failed] = await plannedEntries(token, '/uploads/plan', [path], {
			name: rootNameSchema.parse('run'),
			retention: { kind: 'inherit' }
		});
		if (live === undefined || failed === undefined) {
			throw new Error('Expected two planned entries');
		}
		const blob = { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength };
		// Both operations start their commits, which share one reservation.
		for (const entry of [live, failed]) {
			await putNarBytes(
				publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
				nar
			);
			await admit(token, testPushId, { ...entry, blob });
		}
		const isShared = () =>
			runInDurableObject(currentServer(), (instance) => {
				const cache = instance.context.cacheRepository.require(defaultCache());
				return Promise.resolve(
					uploadStateOf(instance).hasOtherStartedCommit(
						live.operationId,
						cache,
						path
					)
				);
			});
		const isSharedWhenStarted = await isShared();
		await runInDurableObject(currentServer(), (instance) => {
			uploadStateOf(instance).releaseStartedCommit(failed.operationId);
			return Promise.resolve();
		});
		const isSharedWhenReleased = await isShared();
		if (isNewCommit) {
			await runInDurableObject(currentServer(), (instance) => {
				uploadStateOf(instance).markUploadCommitting(failed.operationId);
				return Promise.resolve();
			});
		} else {
			await currentServer().claimVerificationBatch(10, Number.MAX_SAFE_INTEGER);
		}
		expect({
			isSharedWhenStarted,
			isSharedWhenReleased,
			isSharedAfterChange: await isShared()
		}).toStrictEqual({
			isSharedWhenStarted: true,
			isSharedWhenReleased: false,
			isSharedAfterChange: true
		});
	}
);

it('decides whether another operation committed a shared reservation outside the input gate', async () => {
	await resetTestServer();
	ignoreAlarmsUntilTestFinishes();
	const token = await initialise();
	const nar = await verifiableNar('publication-shared-exhausted-gate');
	const path = uploadPathNegotiation(
		uploadMetadata({
			fileSize: nar.narBytes.byteLength,
			fileHash: nar.fileHash,
			narHash: nar.narHash,
			narSize: nar.narSize
		})
	);
	const [exhausted] = await plannedEntries(token, '/uploads/plan', [path]);
	const [live] = await plannedEntries(token, '/uploads/plan', [path], {
		name: rootNameSchema.parse('run'),
		retention: { kind: 'inherit' }
	});
	if (exhausted === undefined || live === undefined) {
		throw new Error('Expected two planned entries');
	}
	const session = await openCommitSession(token, undefined, publicationSession);
	try {
		// Both operations start their commits, which share one reservation.
		for (const entry of [exhausted, live]) {
			await putNarBytes(
				publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
				nar
			);
			session.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [
					{
						...entry,
						blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
					}
				]
			});
			await session.nextFrame();
			await session.nextFrame();
		}
	} finally {
		session.socket.close();
	}
	const probe = new GateProbe();
	const spies = await runInDurableObject(currentServer(), (instance) => {
		instance.context.db
			.update(schema.pendingUploads)
			.set({ verdict: 'pending', settleExhaustion: 'attempt-limit' })
			.where(eq(schema.pendingUploads.id, exhausted.operationId))
			.run();
		const isGenerationCharged = vi
			.spyOn(CommitPipelineService.prototype, 'isGenerationCharged')
			.mockImplementation(function (
				this: CommitPipelineService,
				...arguments_
			) {
				isGenerationCharged.mockRestore();
				return probe.around(() => this.isGenerationCharged(...arguments_));
			});
		return Promise.resolve([
			probe.watch(instance.context),
			isGenerationCharged
		]);
	});
	try {
		const pass = runInDurableObject(currentServer(), (instance) =>
			asOneInvocation(() =>
				verificationOf(instance).processExhaustedUploads(rootLogger())
			)
		);
		const first = await probe.first(pass);
		// Another request reaches the object while the read waits.
		const during = await snapshot();
		await probe.pause.release();
		const completed = await pass;
		const outcome = await runInDurableObject(currentServer(), (instance) => {
			const store = new PublicationStore(instance.context);
			return Promise.resolve({
				narInfos: instance.context.db
					.select({ storePathHash: schema.narInfos.storePathHash })
					.from(schema.narInfos)
					.all(),
				exhausted: store.get(exhausted.operationId)?.state,
				live: store.get(live.operationId)?.state
			});
		});
		expect({
			first,
			calls: probe.calls,
			during: during.operations.map((operation) => operation.state),
			completed,
			outcome
		}).toStrictEqual({
			first: 'stopped',
			calls: [false],
			during: ['accepted', 'accepted'],
			completed: 1,
			outcome: {
				narInfos: [{ storePathHash: path.storePathHash }],
				exhausted: 'failed',
				live: 'accepted'
			}
		});
	} finally {
		await probe.pause.release();
		for (const spy of spies) {
			spy.mockRestore();
		}
	}
});

it('reads the verdict of an exhausted upload whose reservation another operation committed outside the input gate', async () => {
	vi.setSystemTime(vi.getRealSystemTime());
	await resetTestServer();
	ignoreAlarmsUntilTestFinishes();
	const token = await initialise();
	const nar = await verifiableNar('publication-exhausted-verdict-gate');
	const path = uploadPathNegotiation(
		uploadMetadata({
			fileSize: nar.narBytes.byteLength,
			fileHash: nar.fileHash,
			narHash: nar.narHash,
			narSize: nar.narSize
		})
	);
	const [exhausted] = await plannedEntries(token, '/uploads/plan', [path]);
	const [committed] = await plannedEntries(token, '/uploads/plan', [path], {
		name: rootNameSchema.parse('run'),
		retention: { kind: 'inherit' }
	});
	if (exhausted === undefined || committed === undefined) {
		throw new Error('Expected two planned entries');
	}
	const blob = { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength };
	// Both operations start their commits, which share one reservation, and
	// the second operation's commit completes.
	for (const entry of [exhausted, committed]) {
		await putNarBytes(
			publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
			nar
		);
		await admit(token, testPushId, { ...entry, blob });
	}
	const claim = await currentServer().claimVerificationBatch(
		10,
		Number.MAX_SAFE_INTEGER
	);
	await currentServer().recordVerifications(claim.owner, [
		{
			uploadId: committed.operationId,
			verdict: { kind: 'verified', verification: { ok: true, ...blob } }
		}
	]);
	const probe = new GateProbe();
	const spies = await runInDurableObject(currentServer(), (instance) => {
		instance.context.db
			.update(schema.pendingUploads)
			.set({
				verdict: 'pending',
				settleExhaustion: 'attempt-limit',
				claimOwner: sql`null`,
				claimedAt: sql`null`
			})
			.where(eq(schema.pendingUploads.id, exhausted.operationId))
			.run();
		const publicationStatus = vi
			.spyOn(CommitPipelineService.prototype, 'publicationStatus')
			.mockImplementation(function (
				this: CommitPipelineService,
				...arguments_
			) {
				publicationStatus.mockRestore();
				return probe.around(() => this.publicationStatus(...arguments_));
			});
		return Promise.resolve([probe.watch(instance.context), publicationStatus]);
	});
	try {
		const pass = runInDurableObject(currentServer(), (instance) =>
			asOneInvocation(() =>
				verificationOf(instance).processExhaustedUploads(rootLogger())
			)
		);
		const first = await probe.first(pass);
		// Another request reaches the object while the read waits.
		const during = await snapshot();
		await probe.pause.release();
		const completed = await pass;
		const outcome = await runInDurableObject(currentServer(), (instance) => {
			const store = new PublicationStore(instance.context);
			return Promise.resolve({
				narInfos: instance.context.db
					.select({ storePathHash: schema.narInfos.storePathHash })
					.from(schema.narInfos)
					.all(),
				exhausted: store.get(exhausted.operationId)?.state,
				committed: store.get(committed.operationId)?.state
			});
		});
		expect({
			first,
			calls: probe.calls,
			during: Object.fromEntries(
				during.operations.map((operation) => [operation.id, operation.state])
			),
			completed,
			outcome
		}).toStrictEqual({
			first: 'stopped',
			calls: [false],
			during: {
				[exhausted.operationId]: 'accepted',
				[committed.operationId]: 'servable'
			},
			completed: 1,
			outcome: {
				narInfos: [{ storePathHash: path.storePathHash }],
				exhausted: 'accepted',
				committed: 'servable'
			}
		});
	} finally {
		await probe.pause.release();
		for (const spy of spies) {
			spy.mockRestore();
		}
	}
});

it('keeps an exhausted publication accepted when another upload of its path and NAR committed the shared reservation', async () => {
	vi.setSystemTime(vi.getRealSystemTime());
	await resetTestServer();
	ignoreAlarmsUntilTestFinishes();
	const token = await initialise();
	const nar = await verifiableNar('publication-exhausted-shared-commit');
	const path = uploadPathNegotiation(
		uploadMetadata({
			fileSize: nar.narBytes.byteLength,
			fileHash: nar.fileHash,
			narHash: nar.narHash,
			narSize: nar.narSize
		})
	);
	const [exhausted] = await plannedEntries(token, '/uploads/plan', [path]);
	const [committed] = await plannedEntries(token, '/uploads/plan', [path], {
		name: rootNameSchema.parse('run'),
		retention: { kind: 'inherit' }
	});
	if (exhausted === undefined || committed === undefined) {
		throw new Error('Expected two planned entries');
	}
	const blob = { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength };
	// Both operations start their commits, which share one reservation, and
	// the second operation's commit completes.
	for (const entry of [exhausted, committed]) {
		await putNarBytes(
			publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
			nar
		);
		await admit(token, testPushId, { ...entry, blob });
	}
	const claim = await currentServer().claimVerificationBatch(
		10,
		Number.MAX_SAFE_INTEGER
	);
	await currentServer().recordVerifications(claim.owner, [
		{
			uploadId: committed.operationId,
			verdict: { kind: 'verified', verification: { ok: true, ...blob } }
		}
	]);
	await runInDurableObject(currentServer(), (instance) => {
		instance.context.db
			.update(schema.pendingUploads)
			.set({
				verdict: 'pending',
				settleExhaustion: 'attempt-limit',
				claimOwner: sql`null`,
				claimedAt: sql`null`
			})
			.where(eq(schema.pendingUploads.id, exhausted.operationId))
			.run();
		return Promise.resolve();
	});
	// A session waits for the exhausted operation's verdict.
	const session = await openCommitSession(token, undefined, publicationSession);
	let subscribed;
	let verdict;
	let state;
	try {
		session.send({
			op: 'subscribe-publication',
			pushId: testPushId,
			entries: [{ ...exhausted, blob }]
		});
		subscribed = refusalFacts(await session.nextFrame());
		state = await runInDurableObject(currentServer(), async (instance) => {
			const completed = await asOneInvocation(() =>
				verificationOf(instance).processExhaustedUploads(rootLogger())
			);
			const store = new PublicationStore(instance.context);
			return {
				completed,
				exhausted: store.get(exhausted.operationId)?.state,
				pending: instance.context.db
					.select({ id: schema.pendingUploads.id })
					.from(schema.pendingUploads)
					.all()
			};
		});
		verdict = refusalFacts(await session.nextFrame());
	} finally {
		await closeSessionAndWait(session.socket);
	}
	const resend = await admit(token, testPushId, { ...exhausted, blob });
	expect({ subscribed, verdict, state, resend }).toStrictEqual({
		subscribed: {
			ev: 'deferred',
			uploadId: exhausted.operationId,
			storePathHash: path.storePathHash,
			narHash: nar.narHash,
			grace: {}
		},
		verdict: {
			ev: 'verdict',
			uploadId: exhausted.operationId,
			status: 'absent',
			grace: {}
		},
		state: { completed: 1, exhausted: 'accepted', pending: [] },
		resend: [
			{ ev: 'publication-accepted', uploadId: exhausted.operationId },
			{
				ev: 'settled',
				uploadId: exhausted.operationId,
				response: {
					storePathHash: path.storePathHash,
					narHash: nar.narHash,
					status: 'already-present'
				},
				grace: {}
			}
		]
	});
});

it("keeps a newer publication's run root target when a failed upload of the same path cleans up", async () => {
	await resetTestServer();
	const token = await initialise();
	const nar = await verifiableNar('publication-prune-newer-root');
	const path = uploadPathNegotiation(
		uploadMetadata({
			fileSize: nar.narBytes.byteLength,
			fileHash: nar.fileHash,
			narHash: nar.narHash,
			narSize: nar.narSize
		})
	);
	const [failing] = await plannedEntries(token, '/uploads/plan', [path]);
	if (failing === undefined) {
		throw new Error('Expected a planned entry');
	}
	await putNarBytes(
		publicationStagingKey(fixtureTenant, testPushId, failing.operationId),
		nar
	);
	const session = await openCommitSession(token, undefined, publicationSession);
	try {
		session.send({
			op: 'publish-batch',
			pushId: testPushId,
			entries: [
				{
					...failing,
					blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
				}
			]
		});
		await session.nextFrame();
		await session.nextFrame();
	} finally {
		await closeSessionAndWait(session.socket);
	}
	const claim = await currentServer().claimVerificationBatch(
		10,
		Number.MAX_SAFE_INTEGER
	);
	// The failing upload's cleanup stops after the gate that reclaims its
	// reservation.
	const cleanup = new DurableObjectPause();
	const isMarkedTerminal = vi
		.spyOn(UploadStateService.prototype, 'markUploadTerminal')
		.mockImplementationOnce(async function (
			this: UploadStateService,
			...arguments_
		) {
			isMarkedTerminal.mockRestore();
			await cleanup.stop();
			return this.markUploadTerminal(...arguments_);
		});
	try {
		const failed = currentServer().recordVerifications(claim.owner, [
			{
				uploadId: failing.operationId,
				verdict: {
					kind: 'verified',
					verification: {
						ok: false,
						reason: 'nar-hash-mismatch',
						actualNarHash: nixSha256Hash('8')
					}
				}
			}
		]);
		await cleanup.reached();
		// A newer publication of the path attaches it to its run root meanwhile.
		await runInDurableObject(currentServer(), (instance) => {
			const cache = instance.context.cacheRepository.require(defaultCache());
			instance.context.db
				.insert(schema.retentionRootTargets)
				.values({
					cacheId: cache.id,
					rootName: rootNameSchema.parse('run'),
					storePathHash: path.storePathHash,
					storePath: path.storePath
				})
				.run();
			return Promise.resolve();
		});
		await cleanup.release();
		await failed;
	} finally {
		isMarkedTerminal.mockRestore();
		await cleanup.release();
	}
	const after = await runInDurableObject(currentServer(), (instance) =>
		Promise.resolve({
			targets: instance.context.db
				.select({
					rootName: schema.retentionRootTargets.rootName,
					storePathHash: schema.retentionRootTargets.storePathHash
				})
				.from(schema.retentionRootTargets)
				.all(),
			narInfos: instance.context.db
				.select({ storePathHash: schema.narInfos.storePathHash })
				.from(schema.narInfos)
				.all(),
			failing: new PublicationStore(instance.context).get(failing.operationId)
				?.state
		})
	);
	expect(after).toStrictEqual({
		targets: [{ rootName: 'run', storePathHash: path.storePathHash }],
		narInfos: [],
		failing: 'failed'
	});
});

it('sends the verdict to the session that subscribes after verification reads the pending row', async () => {
	vi.setSystemTime(vi.getRealSystemTime());
	await resetTestServer();
	const token = await initialise();
	const nar = await verifiableNar('publication-verdict-reconnect');
	const [planned] = await plannedEntries(token, '/uploads/plan', [
		uploadPathNegotiation(
			uploadMetadata({
				fileSize: nar.narBytes.byteLength,
				fileHash: nar.fileHash,
				narHash: nar.narHash,
				narSize: nar.narSize
			})
		)
	]);
	if (planned === undefined) {
		throw new Error('Expected a planned entry');
	}
	const blob = { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength };
	const entry = { ...planned, blob };
	await putNarBytes(
		publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
		nar
	);
	const first = await openCommitSession(token, undefined, publicationSession);
	try {
		first.send({ op: 'publish-batch', pushId: testPushId, entries: [entry] });
		await first.nextFrame();
		await first.nextFrame();
	} finally {
		await closeSessionAndWait(first.socket);
	}
	const claim = await currentServer().claimVerificationBatch(
		10,
		Number.MAX_SAFE_INTEGER
	);
	// Verification has read the pending row and stops before it publishes
	// the narinfo object.
	const publication = new DurableObjectPause();
	const isPublished = vi
		.spyOn(NarInfoObjectsService.prototype, 'publishNarInfoObjectWhile')
		.mockImplementationOnce(async function (
			this: NarInfoObjectsService,
			...arguments_
		) {
			isPublished.mockRestore();
			await publication.stop();
			return this.publishNarInfoObjectWhile(...arguments_);
		});
	const reconnected = await openCommitSession(
		token,
		undefined,
		publicationSession
	);
	try {
		const recorded = currentServer().recordVerifications(claim.owner, [
			{
				uploadId: entry.operationId,
				verdict: { kind: 'verified', verification: { ok: true, ...blob } }
			}
		]);
		await publication.reached();
		reconnected.send({
			op: 'subscribe-publication',
			pushId: testPushId,
			entries: [entry]
		});
		const deferred = await reconnected.nextFrame();
		await publication.release();
		await recorded;
		// The next frame on the reconnected session is the verdict. Without it,
		// the answer to this second subscription would come first.
		reconnected.send({
			op: 'subscribe-publication',
			pushId: testPushId,
			entries: [entry]
		});
		expect([deferred, await reconnected.nextFrame()]).toStrictEqual([
			{
				ev: 'deferred',
				uploadId: entry.operationId,
				storePathHash: entry.metadata.storePathHash,
				narHash: entry.metadata.narHash,
				grace: {}
			},
			{
				ev: 'verdict',
				uploadId: entry.operationId,
				status: 'servable',
				grace: {}
			}
		]);
	} finally {
		isPublished.mockRestore();
		await publication.release();
		await closeSessionAndWait(reconnected.socket);
	}
});

it('sends a cleared upload verdict to the session of the deleted row when a repair accepts the operation again', async () => {
	vi.setSystemTime(vi.getRealSystemTime());
	await resetTestServer();
	const token = await initialise();
	const nar = await verifiableNar('publication-verdict-repair');
	const [planned] = await plannedEntries(token, '/uploads/plan', [
		uploadPathNegotiation(
			uploadMetadata({
				fileSize: nar.narBytes.byteLength,
				fileHash: nar.fileHash,
				narHash: nar.narHash,
				narSize: nar.narSize
			})
		)
	]);
	if (planned === undefined) {
		throw new Error('Expected a planned entry');
	}
	const blob = { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength };
	const entry = { ...planned, blob };
	await putNarBytes(
		publicationStagingKey(fixtureTenant, testPushId, entry.operationId),
		nar
	);
	const original = await openCommitSession(
		token,
		undefined,
		publicationSession
	);
	const repair = await openCommitSession(token, undefined, publicationSession);
	try {
		original.send({
			op: 'publish-batch',
			pushId: testPushId,
			entries: [entry]
		});
		await original.nextFrame();
		await original.nextFrame();
		const claim = await currentServer().claimVerificationBatch(
			10,
			Number.MAX_SAFE_INTEGER
		);
		// Verification deletes the pending row and concludes the upload in D1.
		// During that await, a repair accepts the operation again from another
		// session. The repair's pending row has the same ID and a new accepted
		// sequence.
		const conclusion = await runInDurableObject(currentServer(), (instance) => {
			const { ctx, db } = instance.context;
			const repairSession = ctx
				.getWebSockets()
				.flatMap((socket) => ctx.getTags(socket))
				.map((tag) => sessionIdSchema.parse(tag))
				.find(
					(tag) =>
						db
							.select({ id: schema.pendingUploads.id })
							.from(schema.pendingUploads)
							.where(eq(schema.pendingUploads.sessionId, tag))
							.get() === undefined
				);
			const spy = vi
				.spyOn(UploadStateService.prototype, 'clearPendingUpload')
				.mockImplementationOnce(async function (
					this: UploadStateService,
					...arguments_
				) {
					spy.mockRestore();
					const cleared = await this.clearPendingUpload(...arguments_);
					if (cleared !== undefined) {
						db.insert(schema.pendingUploads)
							.values({
								...cleared,
								acceptedSequence: new WorkSequenceService(db).allocate(),
								verdict: sql`null`,
								sessionId: repairSession
							})
							.run();
					}
					return cleared;
				});
			return Promise.resolve(spy);
		});
		try {
			await currentServer().recordVerifications(claim.owner, [
				{
					uploadId: entry.operationId,
					verdict: { kind: 'verified', verification: { ok: true, ...blob } }
				}
			]);
		} finally {
			conclusion.mockRestore();
		}
		// Each session's next frame answers this subscription, unless a verdict
		// was sent to it first.
		for (const session of [original, repair]) {
			session.send({
				op: 'subscribe-publication',
				pushId: testPushId,
				entries: [entry]
			});
		}
		expect({
			original: refusalFacts(await original.nextFrame()),
			repair: refusalFacts(await repair.nextFrame())
		}).toStrictEqual({
			original: {
				ev: 'verdict',
				uploadId: entry.operationId,
				status: 'servable',
				grace: {}
			},
			repair: {
				ev: 'settled',
				uploadId: entry.operationId,
				response: {
					storePathHash: entry.metadata.storePathHash,
					narHash: entry.metadata.narHash,
					status: 'already-present'
				},
				grace: {}
			}
		});
	} finally {
		await closeSessionAndWait(original.socket);
		await closeSessionAndWait(repair.socket);
	}
});

it('removes the retention targets of a reservation that a reuse commit reclaims when the tenant is suspended', async () => {
	await resetTestServer();
	const token = await initialise();
	const nar = await verifiableNar('publication-session-suspended-prune');
	const narFields = {
		fileSize: nar.narBytes.byteLength,
		fileHash: nar.fileHash,
		narHash: nar.narHash,
		narSize: nar.narSize
	};
	const path = uploadPathNegotiation(uploadMetadata(narFields));
	const [reusing] = await plannedEntries(token, '/uploads/plan', [path]);
	if (reusing === undefined) {
		throw new Error('Expected a planned entry');
	}
	// Another path makes the NAR reusable.
	await commitPath(
		token,
		uploadMetadata({
			...narFields,
			name: 'session-suspended-prune',
			storePathHash: '5'.repeat(32)
		}),
		nar
	);
	// A root includes the path. The tenant is suspended after the reuse commit
	// reserves the row and before it is charged.
	const materialise = await runInDurableObject(currentServer(), (instance) => {
		const cache = instance.context.cacheRepository.require(defaultCache());
		instance.context.db
			.insert(schema.retentionRoots)
			.values({
				cacheId: cache.id,
				name: rootNameSchema.parse('run'),
				createdAt: isoTimestamp(new Date()),
				updatedAt: isoTimestamp(new Date()),
				targetCount: 1
			})
			.run();
		instance.context.db
			.insert(schema.retentionRootTargets)
			.values({
				cacheId: cache.id,
				rootName: rootNameSchema.parse('run'),
				storePathHash: path.storePathHash,
				storePath: path.storePath
			})
			.run();
		const spy = vi
			.spyOn(CommitPipelineService.prototype, 'materialiseBatched')
			.mockImplementationOnce(async function (
				this: CommitPipelineService,
				...arguments_
			) {
				spy.mockRestore();
				await suspendTenant(fixtureTenant);
				return this.materialiseBatched(...arguments_);
			});
		return Promise.resolve(spy);
	});
	let answer: unknown[];
	try {
		const frames = await admit(token, testPushId, {
			...reusing,
			blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
		});
		answer = frames.map((frame) => {
			if (frame.ev !== 'error') {
				return frame;
			}
			const { message, ...facts } = frame;
			return { ...facts, hasMessage: message.length > 0 };
		});
	} finally {
		materialise.mockRestore();
	}
	const after = await runInDurableObject(currentServer(), (instance) =>
		Promise.resolve({
			narInfos: instance.context.db
				.select({ storePathHash: schema.narInfos.storePathHash })
				.from(schema.narInfos)
				.where(eq(schema.narInfos.storePathHash, path.storePathHash))
				.all(),
			targets: instance.context.db
				.select({ storePathHash: schema.retentionRootTargets.storePathHash })
				.from(schema.retentionRootTargets)
				.where(
					eq(schema.retentionRootTargets.storePathHash, path.storePathHash)
				)
				.all(),
			roots: instance.context.db
				.select({
					name: schema.retentionRoots.name,
					targetCount: schema.retentionRoots.targetCount
				})
				.from(schema.retentionRoots)
				.all()
		})
	);
	expect({ answer, after }).toStrictEqual({
		answer: [
			{ ev: 'publication-accepted', uploadId: reusing.operationId },
			{
				ev: 'error',
				uploadId: reusing.operationId,
				status: StatusCodes.FORBIDDEN,
				hasMessage: true
			}
		],
		after: {
			narInfos: [],
			targets: [],
			roots: [{ name: 'run', targetCount: 0 }]
		}
	});
});

it("keeps another operation's reservation when an operation without bytes expires", async () => {
	await resetTestServer();
	ignoreAlarmsUntilTestFinishes();
	const token = await initialise();
	const nar = await verifiableNar('publication-shared-path');
	const path = uploadPathNegotiation(
		uploadMetadata({
			fileSize: nar.narBytes.byteLength,
			fileHash: nar.fileHash,
			narHash: nar.narHash,
			narSize: nar.narSize
		})
	);
	const [expiring] = await plannedEntries(token, '/uploads/plan', [path]);
	const [live] = await plannedEntries(token, '/uploads/plan', [path], {
		name: rootNameSchema.parse('run'),
		retention: { kind: 'inherit' }
	});
	if (expiring === undefined || live === undefined) {
		throw new Error('Expected two planned entries');
	}
	await putNarBytes(
		publicationStagingKey(fixtureTenant, testPushId, live.operationId),
		nar
	);
	const session = await openCommitSession(token, undefined, publicationSession);
	try {
		session.send({
			op: 'publish-batch',
			pushId: testPushId,
			entries: [expiring]
		});
		expect([
			await session.nextFrame(),
			await session.nextFrame()
		]).toStrictEqual([
			{ ev: 'publication-accepted', uploadId: expiring.operationId },
			{ ev: 'upload-required', uploadId: expiring.operationId }
		]);
		session.send({
			op: 'publish-batch',
			pushId: testPushId,
			entries: [
				{
					...live,
					blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
				}
			]
		});
		expect([
			await session.nextFrame(),
			await session.nextFrame()
		]).toStrictEqual([
			{ ev: 'publication-accepted', uploadId: live.operationId },
			{
				ev: 'deferred',
				uploadId: live.operationId,
				storePathHash: path.storePathHash,
				narHash: path.narHash,
				grace: {}
			}
		]);
	} finally {
		session.socket.close();
	}
	const reservation = () =>
		runInDurableObject(currentServer(), (instance) =>
			Promise.resolve({
				narInfos: instance.context.db
					.select({
						storePathHash: schema.narInfos.storePathHash,
						generation: schema.narInfos.generation
					})
					.from(schema.narInfos)
					.all(),
				targets: instance.context.db
					.select({
						rootName: schema.retentionRootTargets.rootName,
						storePathHash: schema.retentionRootTargets.storePathHash
					})
					.from(schema.retentionRootTargets)
					.all()
			})
		);
	// A root can include the path while the live operation's bytes are being
	// verified.
	await runInDurableObject(currentServer(), (instance) => {
		const cache = instance.context.cacheRepository.require(defaultCache());
		instance.context.db
			.insert(schema.retentionRootTargets)
			.values({
				cacheId: cache.id,
				rootName: rootNameSchema.parse('run'),
				storePathHash: path.storePathHash,
				storePath: path.storePath
			})
			.onConflictDoNothing()
			.run();
		return Promise.resolve();
	});
	const reserved = await reservation();
	await runInDurableObject(currentServer(), (instance) => {
		const deadline = new Date(Date.now() - 1).toISOString();
		instance.context.db
			.update(schema.publicationOperations)
			.set({ recoveryDeadline: deadline })
			.where(eq(schema.publicationOperations.id, expiring.operationId))
			.run();
		instance.context.db
			.update(schema.pendingUploads)
			.set({ recoveryDeadline: deadline })
			.where(eq(schema.pendingUploads.id, expiring.operationId))
			.run();
		return Promise.resolve();
	});
	await currentServer().runVerification();
	const after = await snapshot();
	expect({
		reservation: await reservation(),
		pending: after.pending.map((row) => row.id),
		operations: after.operations
			.map((operation) => ({ id: operation.id, state: operation.state }))
			.toSorted((left, right) => left.id.localeCompare(right.id))
	}).toStrictEqual({
		reservation: reserved,
		pending: [live.operationId],
		operations: [
			{ id: expiring.operationId, state: 'expired' },
			{ id: live.operationId, state: 'accepted' }
		].toSorted((left, right) => left.id.localeCompare(right.id))
	});
});

it('reclaims an expiring reservation when another upload for the path has a different NAR', async () => {
	await resetTestServer();
	ignoreAlarmsUntilTestFinishes();
	const token = await initialise();
	const nars = [
		await verifiableNar('publication-reserved-x'),
		await verifiableNar('publication-reserved-y')
	];
	const paths = nars.map((nar) =>
		uploadPathNegotiation(
			uploadMetadata({
				fileSize: nar.narBytes.byteLength,
				fileHash: nar.fileHash,
				narHash: nar.narHash,
				narSize: nar.narSize
			})
		)
	);
	const entries = [];
	for (const [index, path] of paths.entries()) {
		const nar = nars[index];
		const [planned] = await plannedEntries(token, '/uploads/plan', [path]);
		if (nar === undefined || planned === undefined) {
			throw new Error('Expected a planned entry for each NAR');
		}
		await putNarBytes(
			publicationStagingKey(fixtureTenant, testPushId, planned.operationId),
			nar
		);
		entries.push({
			...planned,
			blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
		});
	}
	const [expiring, other] = entries;
	if (expiring === undefined || other === undefined) {
		throw new Error('Expected two entries');
	}
	const session = await openCommitSession(token, undefined, publicationSession);
	try {
		for (const entry of entries) {
			session.send({
				op: 'publish-batch',
				pushId: testPushId,
				entries: [entry]
			});
			await session.nextFrame();
			await session.nextFrame();
		}
	} finally {
		await closeSessionAndWait(session.socket);
	}
	const outcome = await runInDurableObject(
		currentServer(),
		async (instance) => {
			const reserved = instance.context.db
				.select({ narHash: schema.narInfos.narHash })
				.from(schema.narInfos)
				.all();
			const deadline = new Date(Date.now() - 1).toISOString();
			instance.context.db
				.update(schema.publicationOperations)
				.set({ recoveryDeadline: deadline })
				.where(eq(schema.publicationOperations.id, expiring.operationId))
				.run();
			instance.context.db
				.update(schema.pendingUploads)
				.set({ recoveryDeadline: deadline })
				.where(eq(schema.pendingUploads.id, expiring.operationId))
				.run();
			await asOneInvocation(() =>
				verificationOf(instance).expirePublications(rootLogger())
			);
			return {
				reserved,
				after: instance.context.db
					.select({ narHash: schema.narInfos.narHash })
					.from(schema.narInfos)
					.all(),
				pending: instance.context.db
					.select({
						id: schema.pendingUploads.id,
						verdict: schema.pendingUploads.verdict
					})
					.from(schema.pendingUploads)
					.all()
			};
		}
	);
	expect(outcome).toStrictEqual({
		reserved: [{ narHash: expiring.metadata.narHash }],
		after: [],
		pending: [{ id: other.operationId, verdict: 'pending' }]
	});
});

function insertServable(
	instance: CupboardServer,
	count: number,
	pruneAfter: string
): void {
	const cache = instance.context.db.select().from(schema.cacheIdentities).get();
	if (cache === undefined) {
		throw new Error('Expected the default cache');
	}
	const now = new Date().toISOString();
	for (let index = 0; index < count; index += 1) {
		instance.context.db
			.insert(schema.publicationOperations)
			.values({
				id: uploadIdSchema.parse(index.toString(16).padStart(64, '0')),
				cacheId: cache.id,
				cacheGeneration: cache.generation,
				pushId: testPushId,
				canonicalJson: '[]',
				acceptedAt: now,
				pushExpiresAt: now,
				recoveryDeadline: now,
				pruneAfter,
				graceDecisionJson: '{"reportsGrace":true}',
				state: 'servable'
			})
			.run();
	}
}

// A pending row whose metadata does not parse makes its operation's expiry
// throw.
function insertExpiringOperation(
	instance: CupboardServer,
	idPrefix: string,
	recoveryDeadline: Date,
	hasBrokenUpload: boolean
): UploadId {
	const cache = instance.context.db.select().from(schema.cacheIdentities).get();
	if (cache === undefined) {
		throw new Error('Expected the default cache');
	}
	const id = uploadIdSchema.parse(idPrefix.padEnd(64, idPrefix.slice(-1)));
	const deadline = isoTimestamp(recoveryDeadline);
	const pruneAfter = isoTimestamp(new Date(Date.now() + 60 * 60 * 1000));
	instance.context.db
		.insert(schema.publicationOperations)
		.values({
			id,
			cacheId: cache.id,
			cacheGeneration: cache.generation,
			pushId: testPushId,
			canonicalJson: '[]',
			acceptedAt: deadline,
			pushExpiresAt: deadline,
			recoveryDeadline: deadline,
			pruneAfter,
			graceDecisionJson: '{"reportsGrace":true}'
		})
		.run();
	if (hasBrokenUpload) {
		instance.context.db
			.insert(schema.pendingUploads)
			.values({
				id,
				cacheId: cache.id,
				narHash: nixSha256Hash('1'),
				r2Key: r2ObjectKeySchema.parse(`staging/broken/${id}`),
				metadataJson: '{}',
				createdAt: deadline,
				expiresAt: deadline,
				recoveryDeadline: deadline,
				verdict: 'pending'
			})
			.run();
	}
	return id;
}

// Returns the rows that two expiry runs read when `backlog` failing operations
// share one recovery deadline. The first run reads the first page, and the
// second run reads the page after the position that the first run stores.
async function expiryRunRowsRead(backlog: number): Promise<{
	readonly first: number;
	readonly next: number;
}> {
	vi.setSystemTime(vi.getRealSystemTime());
	await resetTestServer();
	ignoreAlarmsUntilTestFinishes();
	await initialise();
	return runInDurableObject(currentServer(), async (instance) => {
		const deadline = new Date(Date.now() - 1000);
		for (let index = 0; index < backlog; index += 1) {
			insertExpiringOperation(
				instance,
				index.toString(16).padStart(3, '0'),
				deadline,
				true
			);
		}
		const { dbCost } = instance.context;
		const run = async () => {
			dbCost.recordOutstanding();
			const before = dbCost.rowsRead;
			await asOneInvocation(() =>
				verificationOf(instance).expirePublications(rootLogger())
			);
			dbCost.recordOutstanding();
			return dbCost.rowsRead - before;
		};
		const first = await run();
		// A run that only failed waits ten minutes before the next one.
		vi.setSystemTime(new Date(Date.now() + 10 * 60 * 1000));
		const next = await run();
		return { first, next };
	});
}

describe('publication expiry failures', () => {
	// Durable Object alarms use the real clock, so these tests run on it. Each
	// test makes accepted publications overdue and runs expiry itself.
	beforeEach(async () => {
		vi.setSystemTime(vi.getRealSystemTime());
		await resetTestServer();
		ignoreAlarmsUntilTestFinishes();
	});

	it('expires the other operations and prunes when one operation fails', async () => {
		await initialise();
		const outcome = await runInDurableObject(
			currentServer(),
			async (instance) => {
				const broken = insertExpiringOperation(
					instance,
					'b',
					new Date(Date.now() - 2000),
					true
				);
				const expiring = insertExpiringOperation(
					instance,
					'c',
					new Date(Date.now() - 1000),
					false
				);
				insertServable(instance, 1, new Date().toISOString());
				await asOneInvocation(() =>
					verificationOf(instance).expirePublications(rootLogger())
				);
				return {
					operations: instance.context.db
						.select({
							id: schema.publicationOperations.id,
							state: schema.publicationOperations.state
						})
						.from(schema.publicationOperations)
						.orderBy(schema.publicationOperations.id)
						.all(),
					expected: [
						{ id: broken, state: 'accepted' },
						{ id: expiring, state: 'expired' }
					]
				};
			}
		);
		expect(outcome.operations).toStrictEqual(outcome.expected);
	});

	it('reaches an expirable operation behind a full page of failing operations', async () => {
		await initialise();
		const state = await runInDurableObject(
			currentServer(),
			async (instance) => {
				for (let index = 0; index < 26; index += 1) {
					insertExpiringOperation(
						instance,
						index.toString(16).padStart(2, '0'),
						new Date(Date.now() - 100_000 + index),
						true
					);
				}
				const expiring = insertExpiringOperation(
					instance,
					'ff',
					new Date(Date.now() - 1000),
					false
				);
				for (let run = 0; run < 2; run += 1) {
					await asOneInvocation(() =>
						verificationOf(instance).expirePublications(rootLogger())
					);
					// A run that only failed waits ten minutes before the next one.
					vi.setSystemTime(new Date(Date.now() + 10 * 60 * 1000));
				}
				return instance.context.db
					.select({ state: schema.publicationOperations.state })
					.from(schema.publicationOperations)
					.where(eq(schema.publicationOperations.id, expiring))
					.get();
			}
		);
		expect(state).toStrictEqual({ state: 'expired' });
	});

	it('reads the same rows for a page of due operations whatever the number that share its deadline', async () => {
		const small = await expiryRunRowsRead(100);
		const large = await expiryRunRowsRead(1000);
		expect(large).toStrictEqual(small);
	});

	it('skips expiry until the retry time after a run that expired no operation and had a failure', async () => {
		await initialise();
		const states = await runInDurableObject(
			currentServer(),
			async (instance) => {
				insertExpiringOperation(
					instance,
					'b',
					new Date(Date.now() - 2000),
					true
				);
				const verification = verificationOf(instance);
				await asOneInvocation(() =>
					verification.expirePublications(rootLogger())
				);
				const expiring = insertExpiringOperation(
					instance,
					'c',
					new Date(Date.now() - 1000),
					false
				);
				const state = () =>
					instance.context.db
						.select({ state: schema.publicationOperations.state })
						.from(schema.publicationOperations)
						.where(eq(schema.publicationOperations.id, expiring))
						.get()?.state;
				await asOneInvocation(() =>
					verification.expirePublications(rootLogger())
				);
				const beforeRetry = state();
				vi.setSystemTime(new Date(Date.now() + 10 * 60 * 1000));
				await asOneInvocation(() =>
					verification.expirePublications(rootLogger())
				);
				return { beforeRetry, afterRetry: state() };
			}
		);
		expect(states).toStrictEqual({
			beforeRetry: 'accepted',
			afterRetry: 'expired'
		});
	});

	it('ends expiry at once when the pass is aborted', async () => {
		await initialise();
		const outcome = await runInDurableObject(
			currentServer(),
			async (instance) => {
				const expiring = insertExpiringOperation(
					instance,
					'c',
					new Date(Date.now() - 1000),
					false
				);
				const controller = new AbortController();
				controller.abort(new ExpiryAbortReason());
				let failure: unknown;
				try {
					await asOneInvocation(() =>
						verificationOf(instance).expirePublications(
							rootLogger(),
							controller.signal
						)
					);
				} catch (error) {
					failure = error;
				}
				return {
					isAborted: failure instanceof ExpiryAbortReason,
					state: instance.context.db
						.select({ state: schema.publicationOperations.state })
						.from(schema.publicationOperations)
						.where(eq(schema.publicationOperations.id, expiring))
						.get()?.state
				};
			}
		);
		expect(outcome).toStrictEqual({ isAborted: true, state: 'accepted' });
	});

	it('ends expiry without throwing when it cannot arm its next alarm', async () => {
		await initialise();
		const outcome = await runInDurableObject(
			currentServer(),
			async (instance) => {
				const expiring = insertExpiringOperation(
					instance,
					'c',
					new Date(Date.now() - 1000),
					false
				);
				const arming = vi
					.spyOn(PublicationStore.prototype, 'armRecoveryAlarm')
					.mockRejectedValueOnce(new PublicationExpiryFault());
				let failure: unknown;
				try {
					await asOneInvocation(() =>
						verificationOf(instance).expirePublications(rootLogger())
					);
				} catch (error) {
					failure = error;
				}
				const arms = arming.mock.calls.length;
				arming.mockRestore();
				return {
					arms,
					isFault: failure instanceof PublicationExpiryFault,
					state: instance.context.db
						.select({ state: schema.publicationOperations.state })
						.from(schema.publicationOperations)
						.where(eq(schema.publicationOperations.id, expiring))
						.get()?.state
				};
			}
		);
		expect(outcome).toStrictEqual({
			arms: 1,
			isFault: false,
			state: 'expired'
		});
	});

	it('ends expiry without throwing when it cannot read its retry time', async () => {
		await initialise();
		const outcome = await runInDurableObject(
			currentServer(),
			async (instance, state) => {
				const expiring = insertExpiringOperation(
					instance,
					'c',
					new Date(Date.now() - 1000),
					false
				);
				const storageRead = vi
					.spyOn(state.storage, 'get')
					.mockRejectedValueOnce(new PublicationExpiryFault());
				let failure: unknown;
				try {
					await asOneInvocation(() =>
						verificationOf(instance).expirePublications(rootLogger())
					);
				} catch (error) {
					failure = error;
				}
				const reads = [...storageRead.mock.calls];
				storageRead.mockRestore();
				return {
					reads,
					isFault: failure instanceof PublicationExpiryFault,
					state: instance.context.db
						.select({ state: schema.publicationOperations.state })
						.from(schema.publicationOperations)
						.where(eq(schema.publicationOperations.id, expiring))
						.get()?.state
				};
			}
		);
		expect(outcome).toStrictEqual({
			reads: [['maintenance:publication-expiry-retry-at']],
			isFault: false,
			state: 'accepted'
		});
	});

	it('arms a delayed retry when every due operation fails', async () => {
		await initialise();
		const alarm = await runInDurableObject(
			currentServer(),
			async (instance, state) => {
				insertExpiringOperation(
					instance,
					'b',
					new Date(Date.now() - 1000),
					true
				);
				await state.storage.deleteAlarm();
				await asOneInvocation(() =>
					verificationOf(instance).expirePublications(rootLogger())
				);
				return state.storage.getAlarm();
			}
		);
		expect(alarm).toBe(Date.now() + 10 * 60 * 1000);
	});

	it('keeps the retry alarm when an earlier alarm runs expiry before the retry time', async () => {
		await initialise();
		const alarms = await runInDurableObject(
			currentServer(),
			async (instance, state) => {
				insertExpiringOperation(
					instance,
					'b',
					new Date(Date.now() - 1000),
					true
				);
				const verification = verificationOf(instance);
				await asOneInvocation(() =>
					verification.expirePublications(rootLogger())
				);
				const armed = await state.storage.getAlarm();
				// Delivering an earlier alarm clears the stored alarm.
				await state.storage.deleteAlarm();
				await asOneInvocation(() =>
					verification.expirePublications(rootLogger())
				);
				return { armed, rearmed: await state.storage.getAlarm() };
			}
		);
		expect(alarms).toStrictEqual({
			armed: Date.now() + 10 * 60 * 1000,
			rearmed: Date.now() + 10 * 60 * 1000
		});
	});
});

class PublicationExpiryFault extends Error {}

class ExpiryAbortReason extends Error {}

it.each([
	{
		pass: 'alarm',
		run: (instance: CupboardServer) => instance.alarm(),
		laterStep: () =>
			vi.spyOn(CommitReuseGrantsService.prototype, 'cleanupExpired')
	},
	{
		pass: 'verification pass',
		run: (instance: CupboardServer) => instance.runVerification(),
		laterStep: () =>
			vi.spyOn(VerificationService.prototype, 'processPendingWithoutDecode')
	}
])(
	'continues the $pass after publication expiry fails',
	async ({ run, laterStep }) => {
		await resetTestServer();
		await initialise();
		const prune = vi
			.spyOn(PublicationStore.prototype, 'prune')
			.mockImplementation(() => {
				throw new PublicationExpiryFault();
			});
		const later = laterStep();
		try {
			const outcome = await runInDurableObject(
				currentServer(),
				async (instance) => {
					try {
						await run(instance);
						return 'completed';
					} catch (error) {
						return error instanceof PublicationExpiryFault
							? 'expiry failed'
							: 'other failure';
					}
				}
			);
			expect({
				outcome,
				prunes: prune.mock.calls.length,
				laterSteps: later.mock.calls.length
			}).toStrictEqual({ outcome: 'completed', prunes: 1, laterSteps: 1 });
		} finally {
			prune.mockRestore();
			later.mockRestore();
		}
	}
);

it('leaves an exhausted publication accepted when cleanup loses its claim', async () => {
	await resetTestServer();
	ignoreAlarmsUntilTestFinishes();
	const token = await initialise();
	const [entry] = await plannedEntries(token, '/uploads/plan', [
		distinctPath('1')
	]);
	if (entry === undefined) {
		throw new Error('Expected a planned entry');
	}
	const session = await openCommitSession(token, undefined, publicationSession);
	try {
		session.send({ op: 'publish-batch', pushId: testPushId, entries: [entry] });
		expect([
			await session.nextFrame(),
			await session.nextFrame()
		]).toStrictEqual([
			{ ev: 'publication-accepted', uploadId: entry.operationId },
			{ ev: 'upload-required', uploadId: entry.operationId }
		]);
	} finally {
		session.socket.close();
	}
	const outcome = await runInDurableObject(
		currentServer(),
		async (instance) => {
			const entryRow = eq(schema.pendingUploads.id, entry.operationId);
			instance.context.db
				.update(schema.pendingUploads)
				.set({ verdict: 'pending', settleExhaustion: 'attempt-limit' })
				.where(entryRow)
				.run();
			const deletion = vi.spyOn(
				UploadStateService.prototype,
				'clearDeliveredNarRefresh'
			);
			deletion.mockImplementationOnce(function (this: UploadStateService, id) {
				instance.context.db
					.update(schema.pendingUploads)
					.set({ claimOwner: 'another-pass' })
					.where(entryRow)
					.run();
				deletion.mockRestore();
				return this.clearDeliveredNarRefresh(id);
			});
			try {
				const completed = await asOneInvocation(() =>
					verificationOf(instance).processExhaustedUploads(rootLogger())
				);
				return {
					completed,
					pending: instance.context.db
						.select({ owner: schema.pendingUploads.claimOwner })
						.from(schema.pendingUploads)
						.all(),
					operations: instance.context.db
						.select({ state: schema.publicationOperations.state })
						.from(schema.publicationOperations)
						.all()
				};
			} finally {
				deletion.mockRestore();
			}
		}
	);
	expect(outcome).toStrictEqual({
		completed: 0,
		pending: [{ owner: 'another-pass' }],
		operations: [{ state: 'accepted' }]
	});
});

it("deletes an exhausted upload's staged object only after its operation is terminal, and tracks the key until the delete finishes", async () => {
	await resetTestServer();
	ignoreAlarmsUntilTestFinishes();
	const token = await initialise();
	const [entry] = await plannedEntries(token, '/uploads/plan', [
		distinctPath('1')
	]);
	if (entry === undefined) {
		throw new Error('Expected a planned entry');
	}
	expect(await admit(token, testPushId, entry)).toStrictEqual([
		{ ev: 'publication-accepted', uploadId: entry.operationId },
		{ ev: 'upload-required', uploadId: entry.operationId }
	]);
	const staged = publicationStagingKey(
		fixtureTenant,
		testPushId,
		entry.operationId
	);
	const atDelete = await runInDurableObject(
		currentServer(),
		async (instance) => {
			const { db } = instance.context;
			db.update(schema.pendingUploads)
				.set({ verdict: 'pending', settleExhaustion: 'attempt-limit' })
				.where(eq(schema.pendingUploads.id, entry.operationId))
				.run();
			const observed: unknown[] = [];
			const isKeyTracked = () =>
				instance.context.stagingDeletes.has(r2ObjectKeySchema.parse(staged));
			const pendingUploadClear = vi.spyOn(
				UploadStateService.prototype,
				'clearPendingUpload'
			);
			pendingUploadClear.mockImplementationOnce(function (
				this: UploadStateService,
				...arguments_
			) {
				observed.push({ step: 'clear', isTracked: isKeyTracked() });
				pendingUploadClear.mockRestore();
				return this.clearPendingUpload(...arguments_);
			});
			const blobs = instance.context.env.BLOBS;
			const originalDelete = blobs.delete.bind(blobs);
			const deletion = vi.spyOn(blobs, 'delete').mockImplementation((keys) => {
				if (keys === staged) {
					observed.push({
						step: 'delete',
						isTracked: isKeyTracked(),
						states: db
							.select({ state: schema.publicationOperations.state })
							.from(schema.publicationOperations)
							.all(),
						pending: db.select().from(schema.pendingUploads).all().length
					});
				}
				return originalDelete(keys);
			});
			try {
				await asOneInvocation(() =>
					verificationOf(instance).processExhaustedUploads(rootLogger())
				);
			} finally {
				deletion.mockRestore();
			}
			return observed;
		}
	);
	expect({
		observed: atDelete,
		isTrackedAfter: await runInDurableObject(currentServer(), (instance) =>
			Promise.resolve(
				instance.context.stagingDeletes.has(r2ObjectKeySchema.parse(staged))
			)
		)
	}).toStrictEqual({
		observed: [
			{ step: 'clear', isTracked: true },
			{
				step: 'delete',
				isTracked: true,
				states: [{ state: 'failed' }],
				pending: 0
			}
		],
		isTrackedAfter: false
	});
});

function insertCommittedUploads(
	instance: CupboardServer,
	count: number,
	label: string,
	recoveryDeadline: Date,
	kind: 'fresh' | 'reuse' = 'fresh'
): void {
	const cache = instance.context.db.select().from(schema.cacheIdentities).get();
	if (cache === undefined) {
		throw new Error('Expected the default cache');
	}
	const now = isoTimestamp(new Date());
	const deadline = isoTimestamp(recoveryDeadline);
	for (let index = 0; index < count; index += 1) {
		const id = uploadIdSchema.parse(`${label}-${String(index)}`);
		instance.context.db
			.insert(schema.pendingUploads)
			.values({
				id,
				cacheId: cache.id,
				narHash: nixSha256Hash('1'),
				r2Key:
					kind === 'reuse'
						? narObjectKey(nixSha256Hash('1'))
						: r2ObjectKeySchema.parse(`staging/${label}/${id}`),
				metadataJson: JSON.stringify(distinctPath('1')),
				createdAt: now,
				expiresAt: deadline,
				recoveryDeadline: deadline,
				verdict: 'pending'
			})
			.run();
	}
}

async function repeatedClaimRowsRead(backlog: number): Promise<{
	readonly hasPending: boolean;
	readonly rowsRead: number;
}> {
	await resetTestServer();
	await initialise();
	return runInDurableObject(currentServer(), (instance) => {
		const day = 24 * 60 * 60 * 1000;
		insertCommittedUploads(
			instance,
			backlog,
			'expired',
			new Date(Date.now() - day)
		);
		insertCommittedUploads(instance, 1, 'live', new Date(Date.now() + day));
		const verification = verificationOf(instance);
		verification.hasPendingUploads();
		const { dbCost } = instance.context;
		dbCost.recordOutstanding();
		const before = dbCost.rowsRead;
		const hasPending = verification.hasPendingUploads();
		dbCost.recordOutstanding();
		return Promise.resolve({ hasPending, rowsRead: dbCost.rowsRead - before });
	});
}

it('reports expired uploads as work and reads the same rows whatever the expired backlog', async () => {
	const small = await repeatedClaimRowsRead(100);
	const large = await repeatedClaimRowsRead(1000);
	expect({
		hasPending: large.hasPending,
		rowsRead: large.rowsRead
	}).toStrictEqual({ hasPending: true, rowsRead: small.rowsRead });
});

async function sharedReservationRowsRead(siblings: number): Promise<{
	readonly isShared: boolean;
	readonly rowsRead: number;
}> {
	await resetTestServer();
	await initialise();
	return runInDurableObject(currentServer(), (instance) => {
		insertCommittedUploads(
			instance,
			siblings,
			'sibling',
			new Date(Date.now() + 24 * 60 * 60 * 1000)
		);
		const cache = instance.context.cacheRepository.require(defaultCache());
		const { dbCost } = instance.context;
		dbCost.recordOutstanding();
		const before = dbCost.rowsRead;
		const isShared = uploadStateOf(instance).hasOtherStartedCommit(
			uploadIdSchema.parse('failing'),
			cache,
			{
				storePathHash: distinctPath('1').storePathHash,
				narHash: nixSha256Hash('1')
			}
		);
		dbCost.recordOutstanding();
		return Promise.resolve({ isShared, rowsRead: dbCost.rowsRead - before });
	});
}

it('finds a shared reservation with the same rows read however many uploads share it', async () => {
	const small = await sharedReservationRowsRead(10);
	const large = await sharedReservationRowsRead(1000);
	expect(large).toStrictEqual({ isShared: true, rowsRead: small.rowsRead });
});

// Inserts `released` uploads of one path and NAR whose commits a failure
// released, then one started upload of them when `hasActive` is true, and
// returns the rows that the check for another started commit reads.
async function releasedSiblingRowsRead(
	released: number,
	hasActive: boolean
): Promise<{ readonly isShared: boolean; readonly rowsRead: number }> {
	await resetTestServer();
	await initialise();
	return runInDurableObject(currentServer(), (instance) => {
		const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
		insertCommittedUploads(instance, released, 'released', expiresAt);
		instance.context.db
			.update(schema.pendingUploads)
			.set({ commitReleased: true })
			.run();
		if (hasActive) {
			insertCommittedUploads(instance, 1, 'active', expiresAt);
		}
		const cache = instance.context.cacheRepository.require(defaultCache());
		const { dbCost } = instance.context;
		dbCost.recordOutstanding();
		const before = dbCost.rowsRead;
		const isShared = uploadStateOf(instance).hasOtherStartedCommit(
			uploadIdSchema.parse('failing'),
			cache,
			{
				storePathHash: distinctPath('1').storePathHash,
				narHash: nixSha256Hash('1')
			}
		);
		dbCost.recordOutstanding();
		return Promise.resolve({ isShared, rowsRead: dbCost.rowsRead - before });
	});
}

it.each([
	{ remaining: 'one started upload after them', hasActive: true },
	{ remaining: 'no started upload', hasActive: false }
])(
	'reads the same rows for a shared reservation whatever the number of released uploads, with $remaining',
	async ({ hasActive }) => {
		const few = await releasedSiblingRowsRead(10, hasActive);
		const many = await releasedSiblingRowsRead(10_000, hasActive);
		expect(many).toStrictEqual({ isShared: hasActive, rowsRead: few.rowsRead });
	}
);

it('refuses a repair of an operation that completes during admission when its push ID does not verify', async () => {
	vi.setSystemTime(vi.getRealSystemTime());
	await resetTestServer();
	const token = await initialise();
	const [entry] = await plannedEntries(token, '/uploads/plan', [
		distinctPath('r')
	]);
	if (entry === undefined) {
		throw new Error('Expected a planned entry');
	}
	expect(await admit(token, testPushId, entry)).toStrictEqual([
		{ ev: 'publication-accepted', uploadId: entry.operationId },
		{ ev: 'upload-required', uploadId: entry.operationId }
	]);
	// The push ID no longer verifies, although its expiry time has not passed.
	const isPushIdVerified = vi
		.spyOn(PushCredentialIssuer.prototype, 'verify')
		.mockResolvedValue(false);
	// Admission reads the operation as accepted. The operation then completes,
	// and its path is removed, before admission's gate.
	let completions = 0;
	const peek = await runInDurableObject(currentServer(), (instance) => {
		const { db } = instance.context;
		const spy = vi
			.spyOn(UploadStateService.prototype, 'peekReusableBlobs')
			.mockImplementationOnce(function (
				this: UploadStateService,
				...arguments_
			) {
				spy.mockRestore();
				completions += 1;
				db.update(schema.publicationOperations)
					.set({ state: 'servable' })
					.where(eq(schema.publicationOperations.id, entry.operationId))
					.run();
				db.delete(schema.pendingUploads)
					.where(eq(schema.pendingUploads.id, entry.operationId))
					.run();
				return this.peekReusableBlobs(...arguments_);
			});
		return Promise.resolve(spy);
	});
	try {
		const answer = await admit(token, testPushId, entry);
		const { operations, pending } = await snapshot();
		expect({
			completions,
			answer,
			states: operations.map((operation) => operation.state),
			pending
		}).toStrictEqual({
			completions: 1,
			answer: [
				{
					ev: 'publication-refused',
					uploadId: entry.operationId,
					reason: 'push-expired',
					status: StatusCodes.SERVICE_UNAVAILABLE,
					hasMessage: true
				}
			],
			states: ['servable'],
			pending: []
		});
	} finally {
		peek.mockRestore();
		isPushIdVerified.mockRestore();
	}
});

it('refuses a repair whose push expires before admission records it', async () => {
	vi.setSystemTime(vi.getRealSystemTime());
	await resetTestServer();
	const token = await initialise();
	const expiresAt = Math.floor(Date.now() / 1000) + 60;
	const pushId = await testPushIdFor(fixtureTenant, 3, expiresAt);
	const nar = await verifiableNar('publication-late-repair');
	const path = uploadPathNegotiation(
		uploadMetadata({
			fileSize: nar.narBytes.byteLength,
			fileHash: nar.fileHash,
			narHash: nar.narHash,
			narSize: nar.narSize
		})
	);
	const [entry] = await plannedEntries(
		token,
		'/uploads/plan',
		[path],
		undefined,
		pushId
	);
	if (entry === undefined) {
		throw new Error('Expected a planned entry');
	}
	await putNarBytes(
		publicationStagingKey(fixtureTenant, pushId, entry.operationId),
		nar
	);
	const request = {
		op: 'publish-batch' as const,
		pushId,
		entries: [
			{
				...entry,
				blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
			}
		]
	};
	const first = await openCommitSession(token, undefined, publicationSession);
	try {
		first.send(request);
		expect([await first.nextFrame(), await first.nextFrame()]).toStrictEqual([
			{ ev: 'publication-accepted', uploadId: entry.operationId },
			{
				ev: 'deferred',
				uploadId: entry.operationId,
				storePathHash: path.storePathHash,
				narHash: path.narHash,
				grace: {}
			}
		]);
	} finally {
		first.socket.close();
	}
	await commitUpload(token, entry.operationId);
	await deletePath(token, path.storePathHash);
	const replay = await openCommitSession(token, undefined, publicationSession);
	// Admission checks the push ID's expiry before its transaction. Let the push
	// expire between that check and the transaction, and record the push ID
	// checks that ran before the transaction.
	const isPushIdVerified = vi.spyOn(PushCredentialIssuer.prototype, 'verify');
	let checksBeforeTransaction = 0;
	const gate = await runInDurableObject(currentServer(), (instance) => {
		const { db } = instance.context;
		const transaction = db.transaction.bind(db);
		return Promise.resolve(
			vi.spyOn(db, 'transaction').mockImplementationOnce((run) => {
				checksBeforeTransaction = isPushIdVerified.mock.calls.length;
				vi.setSystemTime(new Date((expiresAt + 1) * 1000));
				return transaction(run);
			})
		);
	});
	try {
		replay.send(request);
		const refused = refusalFacts(await replay.nextFrame());
		const after = await snapshot();
		expect({
			pushIdChecks: isPushIdVerified.mock.settledResults
				.slice(0, checksBeforeTransaction)
				.map((result) => result.type === 'fulfilled' && result.value),
			transactions: gate.mock.calls.length,
			refused,
			pending: after.pending
		}).toStrictEqual({
			pushIdChecks: [true],
			transactions: 1,
			refused: {
				ev: 'publication-refused',
				uploadId: entry.operationId,
				reason: 'push-expired',
				status: StatusCodes.SERVICE_UNAVAILABLE,
				hasMessage: true
			},
			pending: []
		});
	} finally {
		gate.mockRestore();
		isPushIdVerified.mockRestore();
		replay.socket.close();
	}
});

it('claims a live upload behind more than one window of expired uploads that expiry cannot remove', async () => {
	await resetTestServer();
	ignoreAlarmsUntilTestFinishes();
	await initialise();
	await runInDurableObject(currentServer(), (instance) => {
		const day = 24 * 60 * 60 * 1000;
		for (let index = 0; index < 70; index += 1) {
			insertExpiringOperation(
				instance,
				index.toString(16).padStart(2, '0'),
				new Date(Date.now() - day),
				true
			);
		}
		insertCommittedUploads(instance, 1, 'live', new Date(Date.now() + day));
		return Promise.resolve();
	});
	const watch = new ExpiryWatch();
	const claimed: string[][] = [];
	let expiry;
	try {
		for (let pass = 0; pass < 2; pass += 1) {
			const batch = await currentServer().claimVerificationBatch(
				10,
				1_000_000_000
			);
			claimed.push(batch.claims.map((claim) => claim.uploadId));
		}
		expiry = await watch.calls();
	} finally {
		watch.restore();
	}
	expect({ claimed, expiry }).toStrictEqual({
		claimed: [[], ['live-0']],
		expiry: { operations: [], runs: 2 }
	});
});

it('requests another verification pass when a claim passes a window of expired uploads', async () => {
	vi.setSystemTime(vi.getRealSystemTime());
	await resetTestServer();
	ignoreAlarmsUntilTestFinishes();
	await initialise();
	await runInDurableObject(currentServer(), (instance) => {
		const day = 24 * 60 * 60 * 1000;
		for (let index = 0; index < 200; index += 1) {
			insertExpiringOperation(
				instance,
				index.toString(16).padStart(2, '0'),
				new Date(Date.now() - day),
				true
			);
		}
		insertCommittedUploads(instance, 1, 'live', new Date(Date.now() + day));
		return Promise.resolve();
	});
	const sent = await collectVerificationPasses();
	const live = uploadIdSchema.parse('live-0');
	const liveVerdict = () =>
		runInDurableObject(currentServer(), (instance) =>
			Promise.resolve(
				instance.context.db
					.select({ verdict: schema.pendingUploads.verdict })
					.from(schema.pendingUploads)
					.where(eq(schema.pendingUploads.id, live))
					.get()?.verdict
			)
		);
	// Each pass of the queue consumer claims once. A pass that only moves past
	// expired uploads must request the next pass, as the queue would deliver it.
	const passes: { readonly requested: number; readonly verdict: unknown }[] =
		[];
	let delivered = 0;
	for (let pass = 0; pass < 10; pass += 1) {
		await verifyCurrentTenant();
		passes.push({
			requested: sent.length - delivered,
			verdict: await liveVerdict()
		});
		delivered = sent.length;
		if (passes.at(-1)?.requested === 0) {
			break;
		}
	}
	expect({
		reachesLive: passes.at(-1)?.verdict,
		isChained: passes.slice(0, -1).every((pass) => pass.requested === 1)
	}).toStrictEqual({ reachesLive: 'mismatch', isChained: true });
});

it('releases the leases of a claim whose request for the next pass fails', async () => {
	await resetTestServer();
	await initialise();
	const outcome = await runInDurableObject(
		currentServer(),
		async (instance) => {
			const day = 24 * 60 * 60 * 1000;
			// The live uploads sort between two runs of expired uploads, so the
			// claim takes them from a full window and stores a position.
			for (let index = 0; index < 50; index += 1) {
				// Hexadecimal IDs sort before the live uploads, and IDs that start
				// with `m` sort after them.
				const prefix = index < 20 ? '' : 'm';
				insertExpiringOperation(
					instance,
					`${prefix}${index.toString(16).padStart(2, '0')}`,
					new Date(Date.now() - day),
					true
				);
			}
			insertCommittedUploads(instance, 5, 'live', new Date(Date.now() + day));
			const request = vi
				.spyOn(CommitPipelineService.prototype, 'requestVerification')
				.mockRejectedValueOnce(new PublicationExpiryFault());
			try {
				let failure: unknown;
				try {
					await asOneInvocation(() =>
						verificationOf(instance).claimPendingForVerify(10, 1_000_000_000)
					);
				} catch (error) {
					failure = error;
				}
				return {
					failed: failure instanceof PublicationExpiryFault,
					requested: request.mock.calls.length,
					leased: instance.context.db
						.select({ id: schema.pendingUploads.id })
						.from(schema.pendingUploads)
						.where(isNotNull(schema.pendingUploads.claimOwner))
						.all()
				};
			} finally {
				request.mockRestore();
			}
		}
	);
	expect(outcome).toStrictEqual({ failed: true, requested: 1, leased: [] });
});

it('stops requesting passes through expired uploads while expiry waits, until new work starts', async () => {
	vi.setSystemTime(vi.getRealSystemTime());
	await resetTestServer();
	ignoreAlarmsUntilTestFinishes();
	await initialise();
	const day = 24 * 60 * 60 * 1000;
	await runInDurableObject(currentServer(), (instance) => {
		for (let index = 0; index < 200; index += 1) {
			insertExpiringOperation(
				instance,
				index.toString(16).padStart(2, '0'),
				new Date(Date.now() - day),
				true
			);
		}
		insertCommittedUploads(instance, 1, 'live', new Date(Date.now() + day));
		return Promise.resolve();
	});
	const sent = await collectVerificationPasses();
	const verdict = (id: string) => {
		const uploadId = uploadIdSchema.parse(id);
		return runInDurableObject(currentServer(), (instance) =>
			Promise.resolve(
				instance.context.db
					.select({ verdict: schema.pendingUploads.verdict })
					.from(schema.pendingUploads)
					.where(eq(schema.pendingUploads.id, uploadId))
					.get()?.verdict
			)
		);
	};
	// Runs queue passes, as the queue would deliver them, until a pass
	// requests no other pass, and returns the number of passes.
	const scan = async () => {
		for (let pass = 1; pass <= 10; pass += 1) {
			const before = sent.length;
			await verifyCurrentTenant();
			if (sent.length === before) {
				return pass;
			}
		}
		return Infinity;
	};
	const first = {
		isChained: (await scan()) > 1,
		live: await verdict('live-0')
	};
	// Expiry is waiting for its retry time and nothing new has started, so a
	// later trigger makes one claim.
	const idle = await scan();
	// A new commit starts behind the expired uploads.
	await runInDurableObject(currentServer(), (instance) => {
		insertCommittedUploads(instance, 1, 'next', new Date(Date.now() + day));
		new WorkSequenceService(instance.context.db).allocate();
		return Promise.resolve();
	});
	const next = { isChained: (await scan()) > 1, next: await verdict('next-0') };
	// Another operation is accepted. The scan through the expired uploads
	// finds nothing, starts again after its first window, and stops there.
	await runInDurableObject(currentServer(), (instance) => {
		new WorkSequenceService(instance.context.db).allocate();
		return Promise.resolve();
	});
	const empty = await scan();
	expect({
		first,
		idle,
		next,
		isEmptyScanFinite: Number.isFinite(empty)
	}).toStrictEqual({
		first: { isChained: true, live: 'mismatch' },
		idle: 1,
		next: { isChained: true, next: 'mismatch' },
		isEmptyScanFinite: true
	});
});

it('claims every live upload behind a backlog of expired uploads after one empty claim', async () => {
	await resetTestServer();
	ignoreAlarmsUntilTestFinishes();
	await initialise();
	const outcome = await runInDurableObject(
		currentServer(),
		async (instance) => {
			const day = 24 * 60 * 60 * 1000;
			for (let index = 0; index < 70; index += 1) {
				insertExpiringOperation(
					instance,
					index.toString(16).padStart(2, '0'),
					new Date(Date.now() - day),
					true
				);
			}
			insertCommittedUploads(instance, 30, 'live', new Date(Date.now() + day));
			const verification = verificationOf(instance);
			const passes: string[][] = [];
			for (let pass = 0; pass < 5; pass += 1) {
				const batch = await asOneInvocation(() =>
					verification.claimPendingForVerify(10, 1_000_000_000)
				);
				passes.push(batch.claims.map((claim) => claim.uploadId));
			}
			return passes;
		}
	);
	const live = Array.from(
		{ length: 30 },
		(_, index) => `live-${String(index)}`
	).toSorted((left, right) => left.localeCompare(right));
	expect(outcome).toStrictEqual([
		[],
		live.slice(0, 10),
		live.slice(10, 20),
		live.slice(20, 30),
		[]
	]);
});

it('claims a fresh upload at once while the claim position is stored after it', async () => {
	await resetTestServer();
	ignoreAlarmsUntilTestFinishes();
	await initialise();
	const claimed = await runInDurableObject(
		currentServer(),
		async (instance) => {
			const day = 24 * 60 * 60 * 1000;
			for (let index = 0; index < 40; index += 1) {
				insertExpiringOperation(
					instance,
					index.toString(16).padStart(2, '0'),
					new Date(Date.now() - day),
					true
				);
			}
			insertCommittedUploads(instance, 30, 'live', new Date(Date.now() + day));
			const verification = verificationOf(instance);
			const first = await asOneInvocation(() =>
				verification.claimPendingForVerify(10, 1_000_000_000)
			);
			// The fresh upload sorts before the expired uploads and the stored
			// position.
			insertCommittedUploads(
				instance,
				1,
				'0-fresh',
				new Date(Date.now() + day)
			);
			const second = await asOneInvocation(() =>
				verification.claimPendingForVerify(10, 1_000_000_000)
			);
			return [first, second].map((batch) =>
				batch.claims.map((claim) => claim.uploadId)
			);
		}
	);
	const live = Array.from(
		{ length: 30 },
		(_, index) => `live-${String(index)}`
	).toSorted((left, right) => left.localeCompare(right));
	expect(claimed).toStrictEqual([
		live.slice(0, 7),
		['0-fresh-0', ...live.slice(7, 16)]
	]);
});

it('leases no rows when a claim is aborted while it stores its position', async () => {
	await resetTestServer();
	await initialise();
	const outcome = await runInDurableObject(
		currentServer(),
		async (instance, state) => {
			const day = 24 * 60 * 60 * 1000;
			for (let index = 0; index < 40; index += 1) {
				insertExpiringOperation(
					instance,
					index.toString(16).padStart(2, '0'),
					new Date(Date.now() - day),
					true
				);
			}
			insertCommittedUploads(instance, 30, 'live', new Date(Date.now() + day));
			const controller = new AbortController();
			// The claim's deadline passes while it stores its position.
			const put = vi.spyOn(state.storage, 'put').mockImplementation(() => {
				controller.abort(new Error('The claim deadline passed.'));
				return Promise.resolve();
			});
			let failure: unknown;
			try {
				await verificationOf(instance).claimPendingForVerify(
					10,
					1_000_000_000,
					controller.signal
				);
			} catch (error) {
				failure = error;
			} finally {
				put.mockRestore();
			}
			return {
				isAborted: failure !== undefined,
				leased: instance.context.db
					.select({ id: schema.pendingUploads.id })
					.from(schema.pendingUploads)
					.where(isNotNull(schema.pendingUploads.claimOwner))
					.all()
			};
		}
	);
	expect(outcome).toStrictEqual({ isAborted: true, leased: [] });
});

it('writes no storage when a decode-free pass claims no rows', async () => {
	await resetTestServer();
	await initialise();
	const writes = await runInDurableObject(
		currentServer(),
		async (instance, state) => {
			const put = vi.spyOn(state.storage, 'put');
			const remove = vi.spyOn(state.storage, 'delete');
			try {
				await asOneInvocation(() =>
					verificationOf(instance).processPendingWithoutDecode(rootLogger(), 10)
				);
				return {
					puts: put.mock.calls.length,
					deletes: remove.mock.calls.length
				};
			} finally {
				put.mockRestore();
				remove.mockRestore();
			}
		}
	);
	expect(writes).toStrictEqual({ puts: 0, deletes: 0 });
});

it('writes no storage when publication expiry finds nothing due', async () => {
	await resetTestServer();
	await initialise();
	const writes = await runInDurableObject(
		currentServer(),
		async (instance, state) => {
			const put = vi.spyOn(state.storage, 'put');
			const remove = vi.spyOn(state.storage, 'delete');
			try {
				await asOneInvocation(() =>
					verificationOf(instance).expirePublications(rootLogger())
				);
				return {
					puts: put.mock.calls.length,
					deletes: remove.mock.calls.length
				};
			} finally {
				put.mockRestore();
				remove.mockRestore();
			}
		}
	);
	expect(writes).toStrictEqual({ puts: 0, deletes: 0 });
});

it('claims a fresh upload behind more than one window of reuse uploads', async () => {
	await resetTestServer();
	await initialise();
	const claimed = await runInDurableObject(
		currentServer(),
		async (instance) => {
			const day = 24 * 60 * 60 * 1000;
			insertCommittedUploads(
				instance,
				70,
				'a-reuse',
				new Date(Date.now() + day),
				'reuse'
			);
			insertCommittedUploads(
				instance,
				1,
				'b-fresh',
				new Date(Date.now() + day)
			);
			const verification = verificationOf(instance);
			const passes: string[][] = [];
			for (let pass = 0; pass < 2; pass += 1) {
				const batch = await asOneInvocation(() =>
					verification.claimPendingForVerify(10, 1_000_000_000)
				);
				passes.push(batch.claims.map((claim) => claim.uploadId));
			}
			return passes;
		}
	);
	expect(claimed).toStrictEqual([[], ['b-fresh-0']]);
});

it('claims a live upload behind more than one window of expired uploads once claiming passes have run expiry', async () => {
	await resetTestServer();
	ignoreAlarmsUntilTestFinishes();
	await initialise();
	await runInDurableObject(currentServer(), (instance) => {
		const day = 24 * 60 * 60 * 1000;
		for (let index = 0; index < 70; index += 1) {
			insertExpiringOperation(
				instance,
				index.toString(16).padStart(2, '0'),
				new Date(Date.now() - day),
				false
			);
		}
		insertCommittedUploads(instance, 1, 'live', new Date(Date.now() + day));
		const cache = instance.context.db
			.select()
			.from(schema.cacheIdentities)
			.get();
		if (cache === undefined) {
			throw new Error('Expected the default cache');
		}
		const deadline = isoTimestamp(new Date(Date.now() - day));
		const operations = instance.context.db
			.select({ id: schema.publicationOperations.id })
			.from(schema.publicationOperations)
			.all();
		for (const operation of operations) {
			instance.context.db
				.insert(schema.pendingUploads)
				.values({
					id: operation.id,
					cacheId: cache.id,
					narHash: nixSha256Hash('1'),
					r2Key: r2ObjectKeySchema.parse(`staging/expired/${operation.id}`),
					metadataJson: JSON.stringify(distinctPath('1')),
					createdAt: deadline,
					expiresAt: deadline,
					recoveryDeadline: deadline,
					verdict: 'pending'
				})
				.run();
		}
		return Promise.resolve();
	});
	const watch = new ExpiryWatch();
	const passes: { claimed: string[]; accepted: number }[] = [];
	let expiry;
	try {
		for (let pass = 0; pass < 2; pass += 1) {
			const batch = await currentServer().claimVerificationBatch(
				10,
				1_000_000_000
			);
			const { operations } = await snapshot();
			passes.push({
				claimed: batch.claims.map((claim) => claim.uploadId),
				accepted: operations.filter(
					(operation) => operation.state === 'accepted'
				).length
			});
		}
		expiry = await watch.calls();
	} finally {
		watch.restore();
	}
	expect({ passes, expiry }).toStrictEqual({
		passes: [
			{ claimed: ['live-0'], accepted: 45 },
			{ claimed: [], accepted: 20 }
		],
		expiry: { operations: [], runs: 2 }
	});
});
