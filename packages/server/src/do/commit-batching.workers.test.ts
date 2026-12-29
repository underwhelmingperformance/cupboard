import { rootLogger } from '@cupboard/logger';
import { startCapture } from '@cupboard/logger/testing';
import { ttlSecondsSchema } from '@cupboard/nix-store/scalars';
import { byCodeUnit } from '@cupboard/nix-store/store-path';
import type { RootRetentionRequest } from '@cupboard/protocol/retention';
import { isoTimestamp } from '@cupboard/protocol/scalars';
import {
	type CommitSessionRequest,
	publicationCapability,
	uploadCommitDecisionSchema,
	uploadNegotiateResponseSchema,
	uploadPlanResponseSchema
} from '@cupboard/protocol/upload';
import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { and, eq } from 'drizzle-orm';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { StatusCodes } from 'http-status-codes';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';

import {
	deliverAlarms,
	ignoreAlarmDeliveries
} from '../alarm-fence.test-support.ts';
import * as d1Schema from '../db/d1-schema.ts';
import * as schema from '../db/schema.ts';
import { narInfos } from '../db/schema.ts';
import {
	authorisedFetch,
	closeSessionAndWait,
	commitPath,
	commitUpload,
	currentServer,
	defaultCache,
	drivenDirectly,
	expectSingleCommitDecision,
	expectSingleUploadDecision,
	initialise,
	narObjectVersionChanges,
	negotiateUploads,
	openCommitSession,
	provisionFixtureTenant,
	putNarBytes,
	resetTestServer,
	resolvedCache,
	syntheticStorePathHash,
	testPushId,
	uploadMetadata,
	uploadPathNegotiation,
	useTestServer,
	verifiableNar
} from '../test-support.ts';

import { AttestationCasService } from './attestation-cas-service.ts';
import { AttestationsService } from './attestations-service.ts';
import { CacheRegistrationService } from './cache-registration-service.ts';
import { CommitPipelineService } from './commit-pipeline-service.ts';
import { type ServerContext } from './context.ts';
import { NarInfoObjectsService } from './narinfo-objects-service.ts';
import { RetentionService } from './retention-service.ts';
import { SigningKeysService } from './signing-keys-service.ts';
import {
	subrequestsAvailable,
	subrequestSliceReserve,
	withSubrequestSlice
} from './subrequest-slice.ts';
import { UploadStateService } from './upload-state-service.ts';

function pipelineFor(context: ServerContext): CommitPipelineService {
	const narInfoObjects = new NarInfoObjectsService(context);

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

const commitCostSchema = z.object({
	method: z.literal('commit'),
	rowsWritten: z.number()
});

// Sends one request with one fresh path and returns the rows that its commit
// writes, with the pending row that the commit leaves for verification.
async function freshCommitCost(token: string, request: CommitSessionRequest) {
	const session = await openCommitSession(
		token,
		defaultCache(),
		publicationCapability
	);
	const capture = startCapture();

	try {
		session.send(request);
		const first = await session.nextFrame();
		const frame =
			first.ev === 'publication-accepted' ? await session.nextFrame() : first;

		return {
			answer: frame.ev,
			commits: capture.logs
				.filter((entry) => entry.message === 'method finished')
				.map((entry) => commitCostSchema.safeParse(entry.properties))
				.filter((cost) => cost.success)
				.map((cost) => cost.data.rowsWritten)
		};
	} finally {
		capture.stop();
		await closeSessionAndWait(session.socket);
	}
}

function pendingUpload() {
	return runInDurableObject(currentServer(), (instance) =>
		instance.context.db
			.select({
				verdict: schema.pendingUploads.verdict,
				acceptedExpiresAt: schema.pendingUploads.acceptedExpiresAt,
				expiresAt: schema.pendingUploads.expiresAt,
				declaredFileHash: schema.pendingUploads.declaredFileHash,
				declaredFileSize: schema.pendingUploads.declaredFileSize
			})
			.from(schema.pendingUploads)
			.get()
	);
}

describe('rows written by the commit of a fresh path', () => {
	beforeEach(async () => {
		await resetTestServer();
		const id = currentServer().id;
		ignoreAlarmDeliveries(id);
		onTestFinished(() => {
			deliverAlarms(id);
		});
	});

	it('records the declaration of a negotiated upload with its renewed expiry', async () => {
		const token = await initialise();
		const nar = await verifiableNar('declared-commit');
		const metadata = uploadMetadata({
			name: 'declared-commit',
			storePathHash: syntheticStorePathHash(1),
			narHash: nar.narHash,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength,
			narSize: nar.narSize
		});
		const { uploadId, r2Key } = expectSingleUploadDecision(
			await negotiateUploads(token, [metadata]),
			metadata
		);
		await putNarBytes(r2Key, nar);
		const negotiated = await pendingUpload();

		const cost = await freshCommitCost(token, {
			op: 'commit-batch',
			commits: [
				{
					uploadId,
					storePathHash: metadata.storePathHash,
					narHash: metadata.narHash,
					blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
				}
			]
		});
		const committed = await pendingUpload();
		const renewedExpiry = new Date(Date.now() + 15 * 60 * 1000);

		expect({ cost, committed }).toStrictEqual({
			cost: { answer: 'deferred', commits: [26] },
			committed: {
				verdict: 'committing',
				acceptedExpiresAt: negotiated?.expiresAt,
				expiresAt: isoTimestamp(renewedExpiry),
				declaredFileHash: nar.fileHash,
				declaredFileSize: nar.narBytes.byteLength
			}
		});
	});

	it('does not rewrite the expiry that admission gave a publication', async () => {
		const token = await initialise();
		const nar = await verifiableNar('published-commit');
		const metadata = uploadPathNegotiation(
			uploadMetadata({
				name: 'published-commit',
				storePathHash: syntheticStorePathHash(1),
				narHash: nar.narHash,
				fileHash: nar.fileHash,
				fileSize: nar.narBytes.byteLength,
				narSize: nar.narSize
			})
		);
		const response = await authorisedFetch('/uploads/plan', token, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ pushId: testPushId, paths: [metadata] })
		});
		const plan = uploadPlanResponseSchema.parse(await response.json());
		const [upload] = plan.uploads;
		if (upload === undefined) {
			throw new Error('Expected a planned upload.');
		}
		await putNarBytes(upload.r2Key, nar);

		const cost = await freshCommitCost(token, {
			op: 'publish-batch',
			pushId: testPushId,
			entries: [
				{
					operationId: upload.operationId,
					cacheGeneration: plan.cacheGeneration,
					metadata,
					blob: { fileHash: nar.fileHash, fileSize: nar.narBytes.byteLength }
				}
			]
		});
		const operation = await runInDurableObject(currentServer(), (instance) =>
			instance.context.db
				.select({ deadline: schema.publicationOperations.recoveryDeadline })
				.from(schema.publicationOperations)
				.get()
		);

		expect({ cost, committed: await pendingUpload() }).toStrictEqual({
			cost: { answer: 'deferred', commits: [23] },
			committed: {
				verdict: 'committing',
				acceptedExpiresAt: operation?.deadline,
				expiresAt: operation?.deadline,
				declaredFileHash: nar.fileHash,
				declaredFileSize: nar.narBytes.byteLength
			}
		});
	});
});

// `materialiseBatched` shares a flush among the requests already enqueued when
// its gate callback begins. A burst can therefore settle several paths in one
// critical section and one combined charge batch.
describe('commit batching', () => {
	beforeEach(resetTestServer);

	it('settles a synchronous burst in one combined charge batch', async () => {
		const token = await initialise();
		const nar = await verifiableNar('commit-batching');
		const paths = ['a', 'b', 'c', 'd', 'f', 'g'].map((letter, index) =>
			uploadMetadata({
				name: `batched-${String(index)}`,
				storePathHash: letter.repeat(32),
				narHash: nar.narHash,
				fileHash: nar.fileHash,
				fileSize: nar.narBytes.byteLength,
				narSize: nar.narSize
			})
		);

		const [uploadPath, ...reusePaths] = paths;

		if (uploadPath === undefined) {
			throw new Error('the burst needs at least one path');
		}

		await commitPath(token, uploadPath, nar);

		for (const metadata of reusePaths) {
			const decision = expectSingleCommitDecision(
				await negotiateUploads(token, [metadata]),
				metadata
			);
			await commitUpload(token, decision.uploadId);
		}

		// Replaying a committed row at its current generation is idempotent because
		// the conditional charge statements become no-ops. The test can therefore
		// exercise the shared flush with a known generation for every path.
		const batches = vi.spyOn(env.CUPBOARD_DB, 'batch');

		try {
			const outcomes = await runInDurableObject(
				currentServer(),
				async (instance) => {
					const pipeline = drivenDirectly(pipelineFor(instance.context));
					const cache = resolvedCache(instance.context);
					const [head, ...rest] = paths;

					if (head === undefined) {
						throw new Error('the burst needs at least one path');
					}

					const probe = await pipeline.probeMaterialisation(head);
					// The probe performs its own D1 batch. Clear that call so the assertion
					// counts only the charge batch from the shared flush.
					batches.mockClear();
					const rows = instance.context.db
						.select({
							storePathHash: schema.narInfos.storePathHash,
							generation: schema.narInfos.generation
						})
						.from(schema.narInfos)
						.all();
					const generations = new Map(
						rows.map((row) => [row.storePathHash, row.generation])
					);

					// Enqueue every request in the same turn so the first gate callback can
					// take the whole burst.
					return Promise.all(
						[head, ...rest].map((metadata) => {
							const generation = generations.get(metadata.storePathHash);

							if (generation === undefined) {
								throw new Error('the committed path has no narinfo row');
							}

							return pipeline.materialiseBatched(rootLogger(), {
								cache,
								metadata,
								generation,
								probe,
								mustOwnBlob: true,
								graceDecision: undefined,
								attachRootName: undefined
							});
						})
					);
				}
			);

			expect({
				kinds: outcomes.map((outcome) => outcome.kind),
				chargeBatches: batches.mock.calls.length
			}).toStrictEqual({
				kinds: paths.map(() => 'materialised'),
				chargeBatches: 1
			});
		} finally {
			batches.mockRestore();
		}
	});

	it('charges only the entries of a combined batch whose NAR object version remains', async () => {
		const token = await initialise();
		const reservedPaths: ReturnType<typeof uploadMetadata>[] = [];

		// Commit the fixtures one at a time. The burst below is the concurrency
		// under test.
		for (const [index, name] of ['kept', 'demoted'].entries()) {
			const nar = await verifiableNar(`combined-${name}`);
			const fields = {
				narHash: nar.narHash,
				fileHash: nar.fileHash,
				fileSize: nar.narBytes.byteLength,
				narSize: nar.narSize
			};
			await commitPath(
				token,
				uploadMetadata({
					...fields,
					name: `committed-${name}`,
					storePathHash: syntheticStorePathHash(index)
				}),
				nar
			);
			reservedPaths.push(
				uploadMetadata({
					...fields,
					name: `reserved-${name}`,
					storePathHash: syntheticStorePathHash(index + 2)
				})
			);
		}

		const [kept, demoted] = reservedPaths;

		if (kept === undefined || demoted === undefined) {
			throw new Error('the burst needs two paths');
		}

		const batches = vi.spyOn(env.CUPBOARD_DB, 'batch');

		try {
			const outcomes = await runInDurableObject(
				currentServer(),
				async (instance) => {
					const pipeline = drivenDirectly(pipelineFor(instance.context));
					const cache = resolvedCache(instance.context);
					const requests = await Promise.all(
						[kept, demoted].map(async (metadata) => {
							const reserved = await pipeline.reserveNarInfoRow(
								cache,
								metadata,
								0
							);

							if (
								reserved.kind === 'lost' ||
								reserved.kind === 'cache-removed'
							) {
								throw new Error('the path could not be reserved');
							}

							return {
								cache,
								metadata,
								generation: reserved.generation,
								probe: await pipeline.probeMaterialisation(metadata),
								mustOwnBlob: true,
								graceDecision: undefined,
								attachRootName: undefined
							};
						})
					);

					await narObjectVersionChanges.demoted(demoted.narHash);
					batches.mockClear();

					return Promise.all(
						requests.map((request) =>
							pipeline.materialiseBatched(rootLogger(), request)
						)
					);
				}
			);
			const references = await drizzleD1(env.CUPBOARD_DB, {
				schema: d1Schema
			})
				.select({ storePathHash: d1Schema.blobReference.storePathHash })
				.from(d1Schema.blobReference)
				.all();

			expect({
				kinds: outcomes.map((outcome) => outcome.kind),
				chargeBatches: batches.mock.calls.length,
				references: references
					.map((row) => row.storePathHash)
					.toSorted(byCodeUnit)
			}).toStrictEqual({
				kinds: ['materialised', 'deferred'],
				chargeBatches: 1,
				references: [
					syntheticStorePathHash(0),
					syntheticStorePathHash(1),
					syntheticStorePathHash(2)
				].toSorted(byCodeUnit)
			});
		} finally {
			batches.mockRestore();
		}
	});

	it('reads a set of probe facts in two concurrent batches, then probes from memory', async () => {
		const token = await initialise();

		const paths = await Promise.all(
			['a', 'b', 'c'].map(async (letter, index) => {
				const nar = await verifiableNar(`prefetch-${letter}`);
				const metadata = uploadMetadata({
					name: `prefetch-${String(index)}`,
					storePathHash: letter.repeat(32),
					narHash: nar.narHash,
					fileHash: nar.fileHash,
					fileSize: nar.narBytes.byteLength,
					narSize: nar.narSize
				});
				await commitPath(token, metadata, nar);

				return metadata;
			})
		);

		const narHashes = paths.map((metadata) => metadata.narHash);
		const [head] = paths;

		if (head === undefined) {
			throw new Error('the set needs at least one path');
		}

		const counts = await runInDurableObject(
			currentServer(),
			async (instance) => {
				const pipeline = drivenDirectly(pipelineFor(instance.context));
				const batches = vi.spyOn(env.CUPBOARD_DB, 'batch');

				try {
					const prefetched =
						await pipeline.prefetchMaterialisationFacts(narHashes);
					const prefetchBatches = batches.mock.calls.length;

					batches.mockClear();
					await pipeline.probeMaterialisation(
						head,
						prefetched.get(head.narHash)
					);

					return {
						prefetchBatches,
						probeBatches: batches.mock.calls.length,
						facts: prefetched.size
					};
				} finally {
					batches.mockRestore();
				}
			}
		);

		expect(counts).toStrictEqual({
			prefetchBatches: 2,
			probeBatches: 0,
			facts: 3
		});
	});

	it('makes three D1 batch calls for two reuse entries', async () => {
		const token = await initialise();
		const nar = await verifiableNar('socket-prefetch');
		const paths = ['a', 'b', 'c'].map((letter, index) =>
			uploadMetadata({
				name: `socket-prefetch-${String(index)}`,
				storePathHash: letter.repeat(32),
				narHash: nar.narHash,
				fileHash: nar.fileHash,
				fileSize: nar.narBytes.byteLength,
				narSize: nar.narSize
			})
		);
		const [first, ...rest] = paths;

		if (first === undefined) {
			throw new Error('the batch needs at least one path');
		}

		await commitPath(token, first, nar);

		const reuseEntries: {
			uploadId: string;
			metadata: (typeof rest)[number];
		}[] = [];

		for (const metadata of rest) {
			const decision = expectSingleCommitDecision(
				await negotiateUploads(token, [metadata]),
				metadata
			);
			reuseEntries.push({ uploadId: decision.uploadId, metadata });
		}

		// The handler performs two prefetch batches for the whole message and one
		// charge batch for the shared flush. Each entry must use the prefetched facts
		// instead of adding its own D1 probe.
		const batches = vi.spyOn(env.CUPBOARD_DB, 'batch');

		try {
			const session = await openCommitSession(token);
			session.send({
				op: 'commit-batch',
				commits: reuseEntries.map(({ uploadId, metadata }) => ({
					uploadId,
					storePathHash: metadata.storePathHash,
					narHash: metadata.narHash
				}))
			});

			for (const _ of reuseEntries) {
				await session.nextFrame();
			}

			session.socket.close();

			expect(batches.mock.calls.length).toBe(3);
		} finally {
			batches.mockRestore();
		}
	});

	it('settles both entries sharing one NAR when the quota allows one blob charge', async () => {
		const nar = await verifiableNar('shared-hash-quota');

		await provisionFixtureTenant({ quotaBytes: nar.narBytes.byteLength });
		const token = await initialise();

		const pathA = uploadMetadata({
			storePathHash: 'a'.repeat(32),
			name: 'shared-hash-a',
			narHash: nar.narHash,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength,
			narSize: nar.narSize
		});
		const pathB = uploadMetadata({
			storePathHash: 'b'.repeat(32),
			name: 'shared-hash-b',
			narHash: nar.narHash,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength,
			narSize: nar.narSize
		});
		const pathC = uploadMetadata({
			storePathHash: 'c'.repeat(32),
			name: 'shared-hash-c',
			narHash: nar.narHash,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength,
			narSize: nar.narSize
		});

		await commitPath(token, pathA, nar);

		const decisionB = expectSingleCommitDecision(
			await negotiateUploads(token, [pathB]),
			pathB
		);
		const decisionC = expectSingleCommitDecision(
			await negotiateUploads(token, [pathC]),
			pathC
		);

		const session = await openCommitSession(token);
		session.send({
			op: 'commit-batch',
			commits: [
				{
					uploadId: decisionB.uploadId,
					storePathHash: pathB.storePathHash,
					narHash: pathB.narHash
				},
				{
					uploadId: decisionC.uploadId,
					storePathHash: pathC.storePathHash,
					narHash: pathC.narHash
				}
			]
		});

		const frames = [await session.nextFrame(), await session.nextFrame()];
		session.socket.close();

		expect(
			frames.map((f) => f.ev).toSorted((a, b) => a.localeCompare(b))
		).toStrictEqual(['settled', 'settled']);
	});

	it('attaches every path of a batched session to the bound run root, across flushes', async () => {
		const token = await initialise();
		const nar = await verifiableNar('batch-attach');
		const attachRoot: {
			readonly name: string;
			readonly retention: RootRetentionRequest;
		} = {
			name: 'ci/run-1',
			retention: { kind: 'duration', seconds: ttlSecondsSchema.parse(3600) }
		};
		const paths = ['a', 'b', 'c', 'd'].map((letter, index) =>
			uploadMetadata({
				name: `batch-attach-${String(index)}`,
				storePathHash: letter.repeat(32),
				narHash: nar.narHash,
				fileHash: nar.fileHash,
				fileSize: nar.narBytes.byteLength,
				narSize: nar.narSize
			})
		);
		const [seed, ...attached] = paths;

		if (seed === undefined) {
			throw new Error('the batch needs a seed path');
		}

		await commitPath(token, seed, nar);

		const negotiated = await authorisedFetch('/uploads', token, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				pushId: testPushId,
				paths: attached.map((path) => uploadPathNegotiation(path)),
				attachRoot
			})
		});
		expect(negotiated.status).toBe(StatusCodes.OK);
		const decisions = uploadNegotiateResponseSchema
			.parse(await negotiated.json())
			.uploads.map((decision) => uploadCommitDecisionSchema.parse(decision));

		const session = await openCommitSession(token);
		const frames: string[] = [];

		for (const chunkOfDecisions of [
			decisions.slice(0, 2),
			decisions.slice(2)
		]) {
			session.send({
				op: 'commit-batch',
				commits: chunkOfDecisions.map((decision) => ({
					uploadId: decision.uploadId,
					storePathHash: decision.storePathHash,
					narHash: decision.narHash
				}))
			});

			const received = await Promise.all(
				chunkOfDecisions.map(() => session.nextFrame())
			);
			frames.push(...received.map((frame) => frame.ev));
		}

		session.socket.close();

		const targets = await runInDurableObject(currentServer(), (instance) =>
			instance.context.db
				.select({
					cacheId: schema.retentionRootTargets.cacheId,
					rootName: schema.retentionRootTargets.rootName,
					storePathHash: schema.retentionRootTargets.storePathHash,
					storePath: schema.retentionRootTargets.storePath
				})
				.from(schema.retentionRootTargets)
				.all()
				.map(({ cacheId, ...row }) => ({
					...row,
					cache: instance.context.cacheRepository.scopeForId(cacheId)
				}))
				.toSorted((left, right) =>
					left.storePathHash.localeCompare(right.storePathHash)
				)
		);

		expect({ frames, targets }).toStrictEqual({
			frames: ['settled', 'settled', 'settled'],
			targets: attached.map((path) => ({
				cache: defaultCache(),
				rootName: attachRoot.name,
				storePathHash: path.storePathHash,
				storePath: path.storePath
			}))
		});
	});
});

const pagedBurst = 14;

/**
Commits one path, then drives a burst of reuse commits for its NAR through
one `materialiseBatched` flush under a single invocation allowance.

Reports each request outcome, the tracked call count, and the tenant's final
reference edges, presence rows, and usage.
*/
async function drivePagedBurst(
	server: string,
	allowance: number
): Promise<{
	readonly kinds: readonly string[];
	readonly calls: number;
	readonly usable: number;
	readonly edges: number;
	readonly presence: number;
	readonly narinfoUsage: number | null | undefined;
}> {
	await useTestServer(server);

	const token = await initialise();
	const nar = await verifiableNar('paged-burst');
	const paths = Array.from({ length: pagedBurst }, (_, index) =>
		uploadMetadata({
			name: `paged-${String(index)}`,
			storePathHash: syntheticStorePathHash(index),
			narHash: nar.narHash,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength,
			narSize: nar.narSize
		})
	);
	const [committed, ...reused] = paths;

	if (committed === undefined) {
		throw new Error('the burst needs at least one path');
	}

	await commitPath(token, committed, nar);

	for (const metadata of reused) {
		const decision = expectSingleCommitDecision(
			await negotiateUploads(token, [metadata]),
			metadata
		);
		await commitUpload(token, decision.uploadId);
	}

	return runInDurableObject(currentServer(), async (instance, state) => {
		const local = drizzle(state.storage, { schema: { narInfos } });
		const generations = new Map(
			local
				.select({
					storePathHash: narInfos.storePathHash,
					generation: narInfos.generation
				})
				.from(narInfos)
				.all()
				.map(
					(row): readonly [typeof row.storePathHash, typeof row.generation] => [
						row.storePathHash,
						row.generation
					]
				)
		);
		const pipeline = pipelineFor(instance.context);
		// Use one allowance for the complete burst, as a dispatched method does.
		const measured = await withSubrequestSlice(
			async () => {
				const before = subrequestsAvailable();
				const probe = await pipeline.probeMaterialisation(committed);

				const outcomes = await Promise.all(
					paths.map((metadata) => {
						const generation = generations.get(metadata.storePathHash);

						if (generation === undefined) {
							throw new Error('the committed path has no narinfo row');
						}

						return pipeline.materialiseBatched(rootLogger(), {
							cache: resolvedCache(instance.context),
							metadata,
							generation,
							probe,
							mustOwnBlob: true,
							graceDecision: undefined,
							attachRootName: undefined
						});
					})
				);

				return {
					kinds: outcomes.map((outcome) => outcome.kind).toSorted(byCodeUnit),
					calls: before - subrequestsAvailable()
				};
			},
			{ subrequests: allowance }
		);

		const tenant = instance.context.requireTenant();
		const edges = await instance.context.d1
			.select({ narHash: d1Schema.blobReference.narHash })
			.from(d1Schema.blobReference)
			.where(eq(d1Schema.blobReference.tenant, tenant))
			.all();
		const presence = await instance.context.d1
			.select({ narHash: d1Schema.tenantBlob.narHash })
			.from(d1Schema.tenantBlob)
			.where(eq(d1Schema.tenantBlob.tenant, tenant))
			.all();
		const usage = await instance.context.d1
			.select({ narinfos: d1Schema.tenantUsage.narinfos })
			.from(d1Schema.tenantUsage)
			.where(eq(d1Schema.tenantUsage.tenant, tenant))
			.get();

		return {
			...measured,
			usable: allowance - subrequestSliceReserve,
			edges: edges.length,
			presence: presence.length,
			narinfoUsage: usage?.narinfos
		};
	});
}

// A row reserved before uploads deduplicated their references can list one
// twice. The same upload now arrives with the reference once, and the row is
// still the reservation of that upload.
describe('narinfo row reservation', () => {
	beforeEach(resetTestServer);

	it('recognises a reservation that repeats a reference as its own upload', async () => {
		const reference = `${'2'.repeat(32)}-dependency`;
		const metadata = uploadMetadata({ fileSize: 1, references: [reference] });

		const outcomes = await runInDurableObject(
			currentServer(),
			async (instance) => {
				const pipeline = drivenDirectly(pipelineFor(instance.context));
				const cache = resolvedCache(instance.context);
				const first = await pipeline.reserveNarInfoRow(cache, metadata, 0);

				instance.context.db
					.update(narInfos)
					.set({ referencesJson: JSON.stringify([reference, reference]) })
					.where(
						and(
							eq(narInfos.cacheId, cache.id),
							eq(narInfos.storePathHash, metadata.storePathHash)
						)
					)
					.run();

				const second = await pipeline.reserveNarInfoRow(cache, metadata, 0);

				return { first: first.kind, second: second.kind };
			}
		);

		expect(outcomes).toStrictEqual({ first: 'reserved', second: 'mine' });
	});

	// A row that cannot be parsed is not the reservation of this upload. The
	// reservation reports another version, so that verification can replace a
	// row whose NAR is missing.
	it('reports a row with unreadable references as another version', async () => {
		const metadata = uploadMetadata({
			fileSize: 1,
			references: [`${'2'.repeat(32)}-dependency`]
		});

		const outcomes = await runInDurableObject(
			currentServer(),
			async (instance) => {
				const pipeline = drivenDirectly(pipelineFor(instance.context));
				const cache = resolvedCache(instance.context);
				const first = await pipeline.reserveNarInfoRow(cache, metadata, 0);

				instance.context.db
					.update(narInfos)
					.set({ referencesJson: '{"not":"a list"}' })
					.where(
						and(
							eq(narInfos.cacheId, cache.id),
							eq(narInfos.storePathHash, metadata.storePathHash)
						)
					)
					.run();

				const second = await pipeline.reserveNarInfoRow(cache, metadata, 0);

				return { first: first.kind, second };
			}
		);

		expect(outcomes).toStrictEqual({
			first: 'reserved',
			second: { kind: 'lost', narHash: metadata.narHash }
		});
	});
});

describe('materialise flush paging', () => {
	beforeEach(resetTestServer);

	it.each([
		{
			usable: 4,
			expected: {
				deferred: 14,
				materialised: 0,
				otherKinds: [],
				calls: 2,
				usable: 4,
				edges: 14,
				presence: 1,
				narinfoUsage: 14
			}
		},
		{
			usable: 900,
			expected: {
				deferred: 0,
				materialised: 14,
				otherKinds: [],
				calls: 4,
				usable: 900,
				edges: 14,
				presence: 1,
				narinfoUsage: 14
			}
		}
	])(
		'processes a burst with $usable available calls',
		async ({ usable, expected }) => {
			const driven = await drivePagedBurst(
				`flush-paging-${String(usable)}`,
				usable + subrequestSliceReserve
			);

			expect({
				deferred: driven.kinds.filter((kind) => kind === 'deferred').length,
				materialised: driven.kinds.filter((kind) => kind === 'materialised')
					.length,
				otherKinds: driven.kinds.filter(
					(kind) => kind !== 'deferred' && kind !== 'materialised'
				),
				calls: driven.calls,
				usable: driven.usable,
				edges: driven.edges,
				presence: driven.presence,
				narinfoUsage: driven.narinfoUsage
			}).toStrictEqual(expected);
		}
	);
});
