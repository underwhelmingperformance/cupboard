import { rootLogger } from '@cupboard/logger';
import { storePathHashSchema } from '@cupboard/nix-store/scalars';
import { isoTimestamp } from '@cupboard/protocol/scalars';
import {
	concededVerdictCapability,
	type UploadId
} from '@cupboard/protocol/upload';
import { runInDurableObject } from 'cloudflare:test';
import { eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';

import * as schema from '../db/schema.ts';
import {
	clearSettleClock,
	setSettleClock
} from '../settle-clock.test-support.ts';
import {
	asOneInvocation,
	closeSessionAndWait,
	type CommitConversation,
	currentServer,
	defaultCache,
	expectSingleUploadDecision,
	initialise,
	negotiateUploads,
	openCommitSession,
	pendingUploadVerdict,
	putNarBytes,
	resetTestServer,
	uploadMetadata,
	verifiableNar,
	verificationOf,
	verifyCurrentTenant,
	withoutAlarmArming
} from '../test-support.ts';

const storePathHash = storePathHashSchema.parse('d'.repeat(32));

// Stages an upload of the path. With `stagedSeed`, the staged bytes are
// another NAR's, so the upload fails verification.
async function stagedUpload(token: string, seed: string, stagedSeed = seed) {
	const nar = await verifiableNar(seed);
	const metadata = uploadMetadata({
		name: 'divergent',
		storePathHash,
		narHash: nar.narHash,
		fileHash: nar.fileHash,
		fileSize: nar.narBytes.byteLength,
		narSize: nar.narSize
	});
	const decision = expectSingleUploadDecision(
		await negotiateUploads(token, [metadata]),
		metadata
	);
	await putNarBytes(
		decision.r2Key,
		stagedSeed === seed ? nar : await verifiableNar(stagedSeed)
	);

	return { uploadId: decision.uploadId, narHash: nar.narHash };
}

// The upload's verdict, and whether it keeps a recorded verdict and a claim.
async function pendingRowState(uploadId: UploadId) {
	return runInDurableObject(currentServer(), (instance) => {
		const row = instance.context.db
			.select()
			.from(schema.pendingUploads)
			.where(eq(schema.pendingUploads.id, uploadId))
			.get();

		return Promise.resolve(
			row === undefined
				? undefined
				: {
						verdict: row.verdict,
						hasRecordedVerdict: row.recordedVerdictJson !== null,
						hasClaim: row.claimOwner !== null
					}
		);
	});
}

// Opens one commit session for each upload and adds it to `sessions`, commits
// the uploads in order, and returns the event of each upload's first frame.
async function commitInOrder(
	token: string,
	uploads: readonly { readonly uploadId: UploadId }[],
	accepted: string | undefined,
	sessions: CommitConversation[]
): Promise<string[]> {
	for (const _upload of uploads) {
		sessions.push(await openCommitSession(token, defaultCache(), accepted));
	}

	const deferrals = [];
	for (const [index, upload] of uploads.entries()) {
		const session = sessions[index];
		if (session === undefined) {
			throw new Error('Expected a session for every upload');
		}
		session.send({ op: 'commit', uploadId: upload.uploadId });
		const deferral = await session.nextFrame();
		deferrals.push(deferral.ev);
	}

	return deferrals;
}

// A clock that the test moves by hand.
class SteppedClock {
	#nowMs: number;
	readonly now = (): number => this.#nowMs;

	constructor(nowMs: number) {
		this.#nowMs = nowMs;
	}

	advanceTo(nowMs: number): void {
		this.#nowMs = nowMs;
	}
}

// Gives the tenant object a clock for its verification retry schedule until
// the test finishes. The clock is kept by object ID, so it also applies to an
// instance that replaces an evicted object.
function useSettleClock(): SteppedClock {
	const { id } = currentServer();
	const clock = new SteppedClock(Date.now());
	setSettleClock(id, clock);
	onTestFinished(() => {
		clearSettleClock(id);
	});

	return clock;
}

// The retry time that the server recorded for each upload.
async function requestedRetryTimes(
	uploadIds: readonly UploadId[]
): Promise<string[]> {
	return runInDurableObject(currentServer(), (instance) =>
		Promise.resolve(
			uploadIds.map((uploadId) => {
				const retryAt = instance.context.db
					.select({ retryAt: schema.pendingUploads.settleRetryAfter })
					.from(schema.pendingUploads)
					.where(eq(schema.pendingUploads.id, uploadId))
					.get()?.retryAt;
				if (retryAt === undefined || retryAt === null) {
					throw new Error('Expected the upload to have a retry time');
				}

				return retryAt;
			})
		)
	);
}

// Moves the clock to the latest requested retry time and applies the recorded
// verdicts that are then due.
async function retryContendedUploads(
	clock: SteppedClock,
	requested: readonly string[]
): Promise<void> {
	clock.advanceTo(Math.max(...requested.map((retryAt) => Date.parse(retryAt))));
	await runInDurableObject(currentServer(), (instance) =>
		asOneInvocation(() =>
			verificationOf(instance).applyRecordedVerdicts(rootLogger())
		)
	);
}

// Keeps verification passes from claiming the upload until `at`.
async function holdVerificationUntil(
	uploadId: UploadId,
	at: Date | undefined
): Promise<void> {
	await runInDurableObject(currentServer(), (instance) => {
		instance.context.db
			.update(schema.pendingUploads)
			.set({
				settleRetryAfter: at === undefined ? sql`null` : isoTimestamp(at)
			})
			.where(eq(schema.pendingUploads.id, uploadId))
			.run();

		return Promise.resolve();
	});
}

async function servedNarHash() {
	return runInDurableObject(currentServer(), (instance) =>
		Promise.resolve(
			instance.context.db
				.select({ narHash: schema.narInfos.narHash })
				.from(schema.narInfos)
				.where(eq(schema.narInfos.storePathHash, storePathHash))
				.get()?.narHash
		)
	);
}

describe('concurrent uploads of one path with different NARs', () => {
	beforeEach(resetTestServer);

	it.each([
		{ client: 'a client that accepts conceded verdicts', isConceding: true },
		{ client: 'an earlier client', isConceding: false }
	])(
		'stores the first upload and gives the others its NAR hash for $client',
		({ isConceding }) =>
			withoutAlarmArming(async () => {
				const token = await initialise();
				const settleClock = useSettleClock();
				const clockStart = settleClock.now();
				const winner = await stagedUpload(token, 'divergent-winner');
				const losers = [
					await stagedUpload(token, 'divergent-second'),
					await stagedUpload(token, 'divergent-third')
				];
				const uploads = [winner, ...losers];
				const sessions: CommitConversation[] = [];

				try {
					const deferrals = await commitInOrder(
						token,
						uploads,
						isConceding ? concededVerdictCapability : undefined,
						sessions
					);
					const [winnerSession, ...loserSessions] = sessions;
					if (winnerSession === undefined) {
						throw new Error('Expected a session for every upload');
					}

					// The other uploads verify before the winner does.
					await holdVerificationUntil(
						winner.uploadId,
						new Date(clockStart + 60 * 60 * 1000)
					);
					await verifyCurrentTenant();
					const contended = await Promise.all(
						losers.map((loser) => pendingRowState(loser.uploadId))
					);

					await holdVerificationUntil(winner.uploadId, undefined);
					await verifyCurrentTenant();
					const winnerVerdict = await winnerSession.nextFrame();

					// The other uploads try again after their retry delay.
					const requested = await requestedRetryTimes(
						losers.map((loser) => loser.uploadId)
					);
					await retryContendedUploads(settleClock, requested);
					const loserVerdicts = await Promise.all(
						loserSessions.map((session) => session.nextFrame())
					);

					expect({
						deferrals,
						requested,
						contended,
						winnerVerdict,
						loserVerdicts,
						remaining: await Promise.all(
							uploads.map((upload) => pendingUploadVerdict(upload.uploadId))
						),
						served: await servedNarHash()
					}).toStrictEqual({
						deferrals: ['deferred', 'deferred', 'deferred'],
						requested: losers.map(() =>
							new Date(clockStart + 10 * 1000).toISOString()
						),
						// Each keeps its recorded verdict and its claim, so the retry
						// does not decode its NAR again.
						contended: losers.map(() => ({
							verdict: 'pending',
							hasRecordedVerdict: true,
							hasClaim: true
						})),
						winnerVerdict: {
							ev: 'verdict',
							uploadId: winner.uploadId,
							status: 'servable'
						},
						loserVerdicts: losers.map((loser) =>
							isConceding
								? {
										ev: 'verdict',
										uploadId: loser.uploadId,
										status: 'already-present',
										narHash: winner.narHash
									}
								: { ev: 'verdict', uploadId: loser.uploadId, status: 'absent' }
						),
						remaining: [undefined, undefined, undefined],
						served: winner.narHash
					});
				} finally {
					for (const session of sessions) {
						await closeSessionAndWait(session.socket);
					}
				}
			})
	);

	it('stores a waiting upload when the first upload fails verification', () =>
		withoutAlarmArming(async () => {
			const token = await initialise();
			const settleClock = useSettleClock();
			const clockStart = settleClock.now();
			const winner = await stagedUpload(
				token,
				'divergent-failing-winner',
				'divergent-other-bytes'
			);
			const loser = await stagedUpload(token, 'divergent-waiting');
			const sessions: CommitConversation[] = [];

			try {
				const deferrals = await commitInOrder(
					token,
					[winner, loser],
					concededVerdictCapability,
					sessions
				);
				const [winnerSession, loserSession] = sessions;
				if (winnerSession === undefined || loserSession === undefined) {
					throw new Error('Expected a session for every upload');
				}

				await holdVerificationUntil(
					winner.uploadId,
					new Date(clockStart + 60 * 60 * 1000)
				);
				await verifyCurrentTenant();
				const contended = await pendingRowState(loser.uploadId);

				await holdVerificationUntil(winner.uploadId, undefined);
				await verifyCurrentTenant();
				const winnerVerdict = await winnerSession.nextFrame();

				const requested = await requestedRetryTimes([loser.uploadId]);
				await retryContendedUploads(settleClock, requested);
				const loserVerdict = await loserSession.nextFrame();

				expect({
					deferrals,
					requested,
					contended,
					winnerVerdict,
					loserVerdict,
					served: await servedNarHash()
				}).toStrictEqual({
					deferrals: ['deferred', 'deferred'],
					requested: [new Date(clockStart + 10 * 1000).toISOString()],
					contended: {
						verdict: 'pending',
						hasRecordedVerdict: true,
						hasClaim: true
					},
					winnerVerdict: {
						ev: 'verdict',
						uploadId: winner.uploadId,
						status: 'mismatch'
					},
					loserVerdict: {
						ev: 'verdict',
						uploadId: loser.uploadId,
						status: 'servable'
					},
					served: loser.narHash
				});
			} finally {
				for (const session of sessions) {
					await closeSessionAndWait(session.socket);
				}
			}
		}));
});
