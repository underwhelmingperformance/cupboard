import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';

import {
	Nix,
	type NixStoreKind,
	NixStorePathNotFoundError,
	type NixValidPathInfo
} from '@cupboard/nix';
import {
	graceSecondsSchema,
	rootNameSchema,
	storeDirectorySchema,
	storePathHashSchema,
	storePathSchema,
	type StorePathString,
	ttlSecondsSchema
} from '@cupboard/nix-store/scalars';
import { StorePath } from '@cupboard/nix-store/store-path';
import type { AttestationNegotiateRequestInput } from '@cupboard/protocol/attestations';
import {
	autoBuildStore,
	type BuildReceiptV3,
	nixStoreUriSchema
} from '@cupboard/protocol/build';
import { pushSummaryResultKind } from '@cupboard/protocol/reports';
import {
	type RootBatchBody,
	rootBatchResponseSchema,
	type RootSetBodyInput,
	rootSetMaxTargets,
	type RootSetResponseInput
} from '@cupboard/protocol/retention';
import {
	uploadActionDecisionSchema,
	uploadConfirmPresentPathSchema,
	type UploadNegotiateRequestInput,
	uploadNegotiateResponseSchema,
	type UploadPathMetadataFields,
	type UploadPreviewRequestInput,
	type UploadPreviewResponse,
	uploadPreviewResponseSchema
} from '@cupboard/protocol/upload';
import {
	createReporter,
	formatBytes,
	formatDuration,
	type Reporter,
	type ResultPayload,
	type ResultRow,
	type WarnOptions
} from '@cupboard/reporter';
import { genericExitCode, transientExitCode } from '@cupboard/shared/errors';
import { ProbeTimeoutError } from '@cupboard/shared/timeout';
import { ORPCError } from '@orpc/client';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { CommitOptions, CommitTarget } from '../client/client.ts';
import type { CommitSession } from '../client/commit-socket.ts';
import { RootTargetLimitError } from '../client/root-batches.ts';
import { waitTimeoutSecondsSchema } from '../duration.ts';
import {
	AttestationDivergedPathError,
	AttestationSubjectNotPushedError,
	authExitCode,
	CacheRemovedError,
	CupboardHttpError,
	type FailedPushPath,
	type IncompletePushExitStatus,
	PublicationUploadRequiredError,
	type PushFailureStage,
	PushIncompleteError,
	PushNarMetadataMismatchError,
	QuotaExceededError,
	ReferenceUploadRequiredError,
	UploadGraceFactsUnsupportedError,
	UploadNegotiationMismatchError,
	UploadVerificationFailedError
} from '../errors.ts';
import { byteStream } from '../io/byte-stream.ts';
import type { NarUploadStream } from '../nix/blob.ts';
import { type NarDigest, NixSha256Hash } from '../nix/nar.ts';
import type { NarSource } from '../nix/nar-source.ts';
import { prepareStorePathNegotiation } from '../nix/nix-store.ts';

import { PublicationCollection } from './publication.ts';
import {
	type PushClient,
	type PushDependencies,
	RootTargetsUnavailableError,
	runPush
} from './push.ts';
import type { ReferenceMetadata } from './reference.ts';
import { ReferenceSnapshotDivergedError } from './reference-manifest.ts';

const rootName = (value: string) => rootNameSchema.parse(value);

function publication(
	targets: readonly string[],
	intermediatePaths?: readonly string[]
): PublicationCollection {
	return PublicationCollection.of({
		targets,
		...(intermediatePaths !== undefined && { intermediatePaths })
	});
}

const appPath = storePathSchema.parse(
	'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app'
);
const runtimePath = storePathSchema.parse(
	'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-runtime'
);
const appDigest = digest(1, 123);
const runtimeDigest = digest(2, 234);
const compressedNarBytes = Buffer.from('compressed nar');

// Reference metadata for `appPath`. Upload negotiation uses its path fields;
// publication provenance also uses the blob fields and source signatures.
const referenceSignature = 'cache.example.workers.dev-1:c2ln';

function referenceUploadFields(): UploadPathMetadataFields {
	return {
		storePathHash: StorePath.hash(appPath),
		storePath: appPath,
		narHash: appDigest.narHash.toString(),
		narSize: 123,
		references: [],
		fileHash: 'sha256:1123456789abcdfghijklmnpqrsvwxyz0123456789abcdfghijk',
		fileSize: 99,
		compression: 'zstd'
	};
}

function referenceMetadata(): ReferenceMetadata {
	return {
		upload: referenceUploadFields(),
		signatures: [referenceSignature]
	};
}

function referenceCollection(): PublicationCollection {
	return PublicationCollection.of({
		targets: [],
		references: [
			{
				storePath: appPath,
				kind: 'target',
				source: new URL('https://cache.example.workers.dev/t/acme'),
				metadata: referenceMetadata()
			}
		]
	});
}

function fallbackCommitResponse() {
	return {
		storePathHash: StorePath.hash(appPath),
		narHash: appDigest.narHash.value,
		status: 'committed' as const,
		settled: Promise.resolve()
	};
}

function publicationUpload() {
	return uploadActionDecisionSchema.parse({
		action: 'upload',
		storePathHash: StorePath.hash(appPath),
		narHash: appDigest.narHash.toString(),
		uploadId: 'publication-app',
		r2Key: 'staging-v2/acme/push/publication-app.nar.zst',
		expiresAt: '2099-01-01T00:00:00.000Z'
	});
}

function unexpectedPreviewCall(): Promise<UploadPreviewResponse> {
	return Promise.reject(
		new Error('preview should not be called during a mutating push')
	);
}

function unexpectedNegotiateCall(): Promise<never> {
	return Promise.reject(
		new Error('negotiate should not be called during a dry run')
	);
}

function unexpectedUploadNarCall(): Promise<never> {
	return Promise.reject(
		new Error('uploadNar should not be called during a dry run')
	);
}

function unexpectedCommitCall(): Promise<never> {
	return Promise.reject(
		new Error('commit should not be called during a dry run')
	);
}

function unexpectedSetRootCall(): Promise<never> {
	return Promise.reject(
		new Error('setRoot should not be called during a dry run')
	);
}

function unexpectedApplyRootsCall(): Promise<never> {
	return Promise.reject(new Error('applyRoots needs a roots file'));
}

describe('runPush', () => {
	it.each(['upload-required', 'diverged'] as const)(
		'refuses a captured reference publication when commit returns %s',
		async (response) => {
			const payloads: ResultPayload[] = [];
			const other = digest(9, 999).narHash.value;
			const upload = publicationUpload();
			const nar = vi.fn(() => new FakeNarArchive(appDigest));
			const expected =
				response === 'upload-required'
					? new ReferenceUploadRequiredError(appPath)
					: new ReferenceSnapshotDivergedError(
							appPath,
							appDigest.narHash.value,
							other
						);
			const collection = PublicationCollection.of({
				targets: [],
				references: [
					{
						storePath: appPath,
						kind: 'target',
						source: new URL('https://cache.example.workers.dev/t/acme'),
						metadata: referenceMetadata()
					}
				]
			});
			await expect(
				runPush(collection, reporter([], [], payloads), {
					command: 'cupboard push',
					credential: 'cupboard-login',
					retain: false,
					attest: false,
					client: {
						...skipClient([], []),
						publicationFor: () => upload,
						commit: () =>
							response === 'upload-required'
								? Promise.reject(
										new PublicationUploadRequiredError(upload.uploadId)
									)
								: Promise.resolve({
										...fallbackCommitResponse(),
										narHash: other,
										status: 'already-present'
									})
					},
					createNarArchive: nar
				})
			).rejects.toBeInstanceOf(PushIncompleteError);
			expect({
				narReads: nar.mock.calls,
				summary: payloads.at(-1)?.data
			}).toStrictEqual({
				narReads: [],
				summary: {
					uploadedPaths: 0,
					uploadedBytes: 0,
					reusedBlobs: 0,
					skipped: 0,
					paths: [],
					failures: [
						{
							storePathHash: StorePath.hash(appPath),
							storePath: appPath,
							stage: 'commit',
							reason: expected.message
						}
					]
				}
			});
		}
	);
	it('fails one captured reference path when its confirmation diverges, as a commit does', async () => {
		const other = digest(9, 999).narHash.value;
		const committing: PushClient = {
			...skipClient([], []),
			publicationFor: () => publicationUpload(),
			commit: () =>
				Promise.resolve({
					...fallbackCommitResponse(),
					narHash: other,
					status: 'already-present'
				})
		};
		const confirming: PushClient = {
			...committing,
			commit: () => Promise.reject(new Error('No commit expected')),
			confirmPresent: (skips) =>
				Promise.resolve(
					skips.map((skip) =>
						uploadConfirmPresentPathSchema.parse({
							storePathHash: skip.storePathHash,
							status: 'diverged',
							generation: 0,
							narHash: other,
							grace: {}
						})
					)
				)
		};
		const publish = async (client: PushClient) => {
			const payloads: ResultPayload[] = [];
			let isRefused = false;
			try {
				await runPush(referenceCollection(), reporter([], [], payloads), {
					command: 'cupboard push',
					credential: 'cupboard-login',
					retain: false,
					attest: false,
					client
				});
			} catch (error) {
				isRefused = error instanceof PushIncompleteError;
			}
			return { isRefused, summary: payloads.at(-1)?.data };
		};

		const today = await publish(committing);
		const confirmed = await publish(confirming);

		expect({ today, confirmed }).toStrictEqual({
			today: { isRefused: true, summary: today.summary },
			confirmed: today
		});
	});
	it.each([false, true])(
		'rechecks publication divergence before attestations when divergence clears=%s',
		async (clears) => {
			const other = digest(9, 999).narHash;
			const initial = clears ? other : appDigest.narHash;
			const committed = clears ? appDigest.narHash : other;
			const negotiations: Omit<AttestationNegotiateRequestInput, 'pushId'>[] =
				[];
			const bundle = sigstoreBundleBytes(
				bundleSubject(appPath, appDigest.narHash)
			);
			const result = runPush(publication([appPath]), reporter([]), {
				command: 'cupboard push',
				credential: 'cupboard-login',
				retain: false,
				nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) }),
				attestations: [{ path: 'app.sigstore.json' }],
				readAttestationBundle: () => Promise.resolve(bundle),
				client: {
					...divergentSkipClient(initial.toString(), [], []),
					publicationFor: () => publicationUpload(),
					commit: () =>
						Promise.resolve({
							...fallbackCommitResponse(),
							narHash: committed.value,
							status: 'already-present'
						}),
					attachAttestation: () =>
						Promise.reject(new Error('No bundle upload expected')),
					negotiateAttestations: (body) => {
						negotiations.push(body);
						return Promise.resolve({
							bundles: body.bundles.map((pair) => ({ ...pair, action: 'skip' }))
						});
					}
				}
			});
			if (clears) {
				await result;
			} else {
				await expect(result).rejects.toBeInstanceOf(
					AttestationDivergedPathError
				);
			}
			expect(
				negotiations.map((body) =>
					body.bundles.map((pair) => pair.storePathHash)
				)
			).toStrictEqual(clears ? [[StorePath.hash(appPath)]] : []);
		}
	);
	it.each(['already-present', 'committed'] as const)(
		'reports a committed skip exactly once with status %s',
		async (status) => {
			const payloads: ResultPayload[] = [];
			const commit = vi.fn<PushClient['commit']>(() =>
				Promise.resolve({ ...fallbackCommitResponse(), status })
			);
			const receipt = await runPush(
				publication([appPath]),
				reporter([], [], payloads),
				{
					command: 'cupboard push',
					credential: 'cupboard-login',
					retain: false,
					attest: false,
					buildStore: autoBuildStore,
					nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) }),
					client: {
						...skipClient([], []),
						publicationFor: () => publicationUpload(),
						commit
					}
				}
			);
			expect({
				summary: payloads.at(-1)?.data,
				receipt,
				commits: commit.mock.calls.map(([target]) => ({
					uploadId: target.uploadId,
					storePathHash: target.storePathHash,
					narHash: target.narHash
				}))
			}).toStrictEqual({
				summary: {
					uploadedPaths: 0,
					reusedBlobs: 0,
					skipped: 1,
					uploadedBytes: 0,
					failures: [],
					paths: [
						{
							storePathHash: StorePath.hash(appPath),
							storePath: appPath,
							outcome: status
						}
					]
				},
				receipt: {
					version: 3,
					paths: [appPath],
					uploaded: status === 'committed' ? [appPath] : [],
					subjects: [
						{
							origin: 'store-held',
							storePath: appPath,
							narHash: appDigest.narHash.digestHex(),
							buildStore: 'auto'
						}
					]
				},
				commits: [
					{
						uploadId: publicationUpload().uploadId,
						storePathHash: StorePath.hash(appPath),
						narHash: appDigest.narHash.value
					}
				]
			});
		}
	);

	it.each([
		{ answer: 'confirmed', cacheNarHash: appDigest.narHash, refuses: false },
		{
			answer: 'diverged',
			cacheNarHash: digest(9, 999).narHash,
			refuses: false
		},
		{ answer: 'diverged', cacheNarHash: digest(9, 999).narHash, refuses: true },
		{ answer: 'missing', cacheNarHash: appDigest.narHash, refuses: false },
		{ answer: 'unsupported', cacheNarHash: appDigest.narHash, refuses: false }
	])(
		'reports a planned skip that is $answer as its commit would (refusing divergence: $refuses)',
		async ({ answer, cacheNarHash, refuses }) => {
			const grace = { retainUntil: '2026-01-01T02:00:00.000Z' };
			const committing: PushClient = {
				...skipClient([], []),
				publicationFor: () => publicationUpload(),
				commit: () =>
					Promise.resolve(
						answer === 'missing' || answer === 'unsupported'
							? fallbackCommitResponse()
							: {
									...fallbackCommitResponse(),
									narHash: cacheNarHash.value,
									status: 'already-present',
									grace
								}
					)
			};
			const confirmations: unknown[] = [];
			const confirming: PushClient = {
				...committing,
				confirmPresent: (skips) => {
					confirmations.push(skips);
					if (answer === 'unsupported') {
						return Promise.resolve(undefined);
					}
					return Promise.resolve(
						skips.map((skip) =>
							uploadConfirmPresentPathSchema.parse(
								answer === 'missing'
									? { storePathHash: skip.storePathHash, status: answer }
									: {
											storePathHash: skip.storePathHash,
											status: answer,
											generation: 0,
											narHash: cacheNarHash.toString(),
											grace
										}
							)
						)
					);
				}
			};
			const publish = async (client: PushClient) => {
				const payloads: ResultPayload[] = [];
				const commit = vi.fn<PushClient['commit']>((target, options) =>
					client.commit(target, options)
				);
				let result: unknown;
				try {
					result = await runPush(
						publication([appPath]),
						reporter([], [], payloads),
						{
							command: 'cupboard push',
							credential: 'cupboard-login',
							retain: false,
							attest: false,
							buildStore: autoBuildStore,
							nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) }),
							refuseDivergence: () => refuses,
							client: { ...client, commit }
						}
					);
				} catch (error) {
					result = error instanceof PushIncompleteError ? error.push : error;
				}
				return {
					result,
					summary: payloads.at(-1)?.data,
					commits: commit.mock.calls.length
				};
			};

			const today = await publish(committing);
			const confirmed = await publish(confirming);

			expect({ ...confirmed, confirmations }).toStrictEqual({
				result: today.result,
				summary: today.summary,
				commits: answer === 'missing' || answer === 'unsupported' ? 1 : 0,
				confirmations: [
					[
						{
							action: 'skip',
							storePathHash: StorePath.hash(appPath),
							narHash: appDigest.narHash.toString()
						}
					]
				]
			});
		}
	);

	it.each([{ refuses: false }, { refuses: true }])(
		'reports a conceded verdict as a commit that finds another copy (refusing divergence: $refuses)',
		async ({ refuses }) => {
			const cacheNarHash = digest(9, 999).narHash;
			const grace = { retainUntil: '2026-01-01T02:00:00.000Z' };
			const presentClient: PushClient = {
				...skipClient([], []),
				publicationFor: () => publicationUpload(),
				commit: () =>
					Promise.resolve({
						...fallbackCommitResponse(),
						narHash: cacheNarHash.value,
						status: 'already-present',
						grace
					})
			};
			const concededClient: PushClient = {
				...presentClient,
				commit: () =>
					Promise.resolve({
						...fallbackCommitResponse(),
						status: 'pending',
						verdictGrace: () => grace,
						verdictNarHash: () => cacheNarHash.value
					})
			};
			const publish = async (client: PushClient) => {
				const payloads: ResultPayload[] = [];
				let result: unknown;
				try {
					result = await runPush(
						publication([appPath]),
						reporter([], [], payloads),
						{
							command: 'cupboard push',
							credential: 'cupboard-login',
							retain: false,
							attest: false,
							buildStore: autoBuildStore,
							nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) }),
							refuseDivergence: () => refuses,
							client
						}
					);
				} catch (error) {
					result = error instanceof PushIncompleteError ? error.push : error;
				}
				return { result, summary: payloads.at(-1)?.data };
			};

			expect(await publish(concededClient)).toStrictEqual(
				await publish(presentClient)
			);
		}
	);

	it.each([
		{
			name: 'a different',
			cacheNarHash: digest(9, 999).narHash,
			conceded: [appPath]
		},
		{ name: 'the same', cacheNarHash: appDigest.narHash, conceded: [] }
	])(
		"reports the paths that it publishes by keeping the cache's copy when the cache has $name copy",
		async ({ cacheNarHash, conceded }) => {
			const reported: string[] = [];
			const client: PushClient = {
				...skipClient([], []),
				publicationFor: () => publicationUpload(),
				commit: () =>
					Promise.resolve({
						...fallbackCommitResponse(),
						narHash: cacheNarHash.value,
						status: 'already-present',
						grace: { retainUntil: '2026-01-01T02:00:00.000Z' }
					})
			};

			await runPush(publication([appPath]), reporter([]), {
				command: 'cupboard push',
				credential: 'cupboard-login',
				retain: false,
				attest: false,
				buildStore: autoBuildStore,
				nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) }),
				onConceded: (storePath) => {
					reported.push(storePath);
				},
				client
			});

			expect(reported).toStrictEqual(conceded);
		}
	);

	it.each([
		{ action: 'skip', refusesRetry: false },
		{ action: 'commit', refusesRetry: false },
		{ action: 'skip', refusesRetry: true },
		{ action: 'commit', refusesRetry: true }
	] as const)(
		'recovers $action once when upload becomes necessary and retry refusal=$refusesRetry',
		async ({ action, refusesRetry }) => {
			const upload = publicationUpload();
			const events: string[] = [];
			let commitAttempts = 0;
			const commit = vi.fn<PushClient['commit']>((target) => {
				commitAttempts += 1;
				events.push(`commit:${target.uploadId}`);
				return commitAttempts === 1 || refusesRetry
					? Promise.reject(new PublicationUploadRequiredError(target.uploadId))
					: Promise.resolve(fallbackCommitResponse());
			});
			const push = runPush(publication([appPath]), reporter([]), {
				command: 'cupboard push',
				credential: 'cupboard-login',
				retain: false,
				attest: false,
				nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) }),
				client: {
					...skipClient([], []),
					negotiate: () =>
						Promise.resolve(
							uploadNegotiateResponseSchema.parse({
								uploads: [
									{
										action,
										storePathHash: upload.storePathHash,
										narHash: upload.narHash,
										...(action === 'commit' && { uploadId: upload.uploadId })
									}
								]
							})
						),
					publicationFor: () => upload,
					uploadNar: async (key, body) => {
						await collectReadableStream(body);
						events.push(`upload:${key}`);
					},
					commit
				},
				createNarArchive: () => new FakeNarArchive(appDigest),
				compressNar: (nar) => fakeNarUpload(nar, digestForNar(nar))
			});
			if (refusesRetry) {
				await expect(push).rejects.toBeInstanceOf(PushIncompleteError);
			} else {
				await push;
			}
			const identity = {
				uploadId: upload.uploadId,
				storePathHash: upload.storePathHash,
				narHash: upload.narHash
			};
			expect({
				events,
				commits: commit.mock.calls.map(([target]) => ({
					uploadId: target.uploadId,
					storePathHash: target.storePathHash,
					narHash: target.narHash,
					...(target.blob !== undefined && { blob: target.blob })
				}))
			}).toStrictEqual({
				events: [
					`commit:${upload.uploadId}`,
					`upload:${upload.r2Key}`,
					`commit:${upload.uploadId}`
				],
				commits: [
					identity,
					{
						...identity,
						blob: {
							fileHash: NixSha256Hash.fromDigest(
								createHash('sha256').update(compressedNarBytes).digest()
							).value,
							fileSize: compressedNarBytes.byteLength
						}
					}
				]
			});
		}
	);
	it('omits a planned skip from available paths when its publication commit fails', async () => {
		const payloads: ResultPayload[] = [];
		const failure = new Error('publication refused');
		const upload = uploadActionDecisionSchema.parse({
			action: 'upload',
			storePathHash: StorePath.hash(appPath),
			narHash: appDigest.narHash.toString(),
			uploadId: 'publication-app',
			r2Key: 'staging-v2/acme/push/publication-app.nar.zst',
			expiresAt: '2099-01-01T00:00:00.000Z'
		});
		const collection = publication([appPath]);
		const nix = nixStore({ [appPath]: pathInfo(appPath, appDigest, []) });
		await expect(
			runPush(collection, reporter([], [], payloads), {
				command: 'cupboard push',
				credential: 'cupboard-login',
				retain: false,
				attest: false,
				nix,
				client: {
					...skipClient([], []),
					publicationFor: () => upload,
					commit: () => Promise.reject(failure)
				}
			})
		).rejects.toBeInstanceOf(PushIncompleteError);
		expect(payloads.at(-1)?.data).toStrictEqual({
			uploadedPaths: 0,
			reusedBlobs: 0,
			skipped: 0,
			uploadedBytes: 0,
			failures: [
				{
					storePathHash: StorePath.hash(appPath),
					storePath: appPath,
					stage: 'commit',
					reason: 'publication refused'
				}
			],
			paths: []
		});
	});
	it('reports confirmed and uncertain attestation pairs before propagating publication attachment failures', async () => {
		const bundle = sigstoreBundleBytes(
			bundleSubject(appPath, appDigest.narHash)
		);
		const runtimeBundle = sigstoreBundleBytes(
			bundleSubject(runtimePath, runtimeDigest.narHash)
		);
		const failure = new ORPCError('INTERNAL_SERVER_ERROR', { status: 500 });
		const payloads: ResultPayload[] = [];
		const client: PushClient = {
			...skipClient([], []),
			negotiateAttestations: (body) =>
				Promise.resolve({
					bundles: body.bundles.map((pair) =>
						pair.storePathHash === StorePath.hash(appPath)
							? { ...pair, action: 'skip' }
							: {
									...pair,
									action: 'upload',
									uploadId: 'runtime',
									r2Key: 'staging/runtime',
									expiresAt: '2026-05-18T12:00:00.000Z'
								}
					)
				}),
			attachAttestation: () => Promise.reject(failure)
		};
		const pending = runPush(
			publication([appPath, runtimePath]),
			reporter([], [], payloads),
			{
				command: 'cupboard push',
				credential: 'cupboard-login',
				client,
				attestations: [{ path: 'app' }, { path: 'runtime' }],
				readAttestationBundle: (path) =>
					Promise.resolve(path === 'app' ? bundle : runtimeBundle),
				nix: nixStore({
					[appPath]: pathInfo(appPath, appDigest, []),
					[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
				})
			}
		);
		await expect(pending).rejects.toBe(failure);
		expect(payloads[0]?.rows.slice(-1)).toStrictEqual([
			{
				label: 'Next step',
				value:
					'After resolving the reported error, retry with the same bundle files. Existing attachments will be reused.'
			}
		]);
		expect(payloads.map(({ kind, data }) => ({ kind, data }))).toStrictEqual([
			{
				kind: 'attestation-attach-partial',
				data: {
					attached: 0,
					reused: 1,
					unservable: 0,
					unconfirmed: 1,
					unattempted: 0,
					uploadedBytes: runtimeBundle.byteLength,
					bundles: [
						{
							storePathHash: StorePath.hash(appPath),
							storePath: appPath,
							digest: sha256Hex(bundle),
							outcome: 'reused'
						},
						{
							storePathHash: StorePath.hash(runtimePath),
							storePath: runtimePath,
							digest: sha256Hex(runtimeBundle),
							outcome: 'unconfirmed'
						}
					]
				}
			}
		]);
	});
	it.each([
		{
			name: 'empty',
			targets: [appPath],
			response: () => [],
			expectedMismatch: 'missing'
		},
		{
			name: 'partial',
			targets: [appPath, runtimePath],
			response: (body: Omit<UploadNegotiateRequestInput, 'pushId'>) => [
				{
					action: 'skip' as const,
					storePathHash: body.paths[0]?.storePathHash,
					narHash: body.paths[0]?.narHash
				}
			],
			expectedMismatch: 'missing'
		},
		{
			name: 'duplicate',
			targets: [appPath],
			response: (body: Omit<UploadNegotiateRequestInput, 'pushId'>) => [
				{
					action: 'skip' as const,
					storePathHash: body.paths[0]?.storePathHash,
					narHash: body.paths[0]?.narHash
				},
				{
					action: 'skip' as const,
					storePathHash: body.paths[0]?.storePathHash,
					narHash: body.paths[0]?.narHash
				}
			],
			expectedMismatch: 'duplicate'
		},
		{
			name: 'unexpected',
			targets: [appPath],
			response: () => [
				{
					action: 'skip' as const,
					storePathHash: StorePath.hash(runtimePath),
					narHash: runtimeDigest.narHash.toString()
				}
			],
			expectedMismatch: 'unexpected'
		}
	])(
		'rejects an $name negotiation response before reporting publication success',
		async ({ targets, response, expectedMismatch }) => {
			const infos = {
				[appPath]: pathInfo(appPath, appDigest, []),
				[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
			};

			await expect(
				runPush(publication(targets), reporter([]), {
					command: 'cupboard push',
					credential: 'cupboard-login',
					retain: false,
					nix: nixStore(infos),
					client: {
						preview: unexpectedPreviewCall,
						negotiate: (body) =>
							Promise.resolve(
								uploadNegotiateResponseSchema.parse({
									uploads: response(body)
								})
							),
						uploadNar: unexpectedUploadNarCall,
						commit: unexpectedCommitCall,
						applyRoots: unexpectedApplyRootsCall,
						setRoot: unexpectedSetRootCall
					}
				})
			).rejects.toMatchObject({
				name: UploadNegotiationMismatchError.name,
				mismatch: expectedMismatch
			});
		}
	);

	it('rejects an incomplete preview response', async () => {
		const info = pathInfo(appPath, appDigest, []);

		await expect(
			runPush(publication([appPath]), reporter([]), {
				command: 'cupboard push',
				credential: 'cupboard-login',
				dryRun: true,
				retain: false,
				nix: nixStore({ [appPath]: info }),
				client: {
					preview: () => Promise.resolve({ uploads: [] }),
					negotiate: unexpectedNegotiateCall,
					uploadNar: unexpectedUploadNarCall,
					commit: unexpectedCommitCall,
					applyRoots: unexpectedApplyRootsCall,
					setRoot: unexpectedSetRootCall
				}
			})
		).rejects.toMatchObject({
			name: UploadNegotiationMismatchError.name,
			mismatch: 'missing'
		});
	});

	it('refuses an oversized named root before resolving or uploading paths', async () => {
		const paths = Array.from(
			{ length: rootSetMaxTargets + 1 },
			(_, index) =>
				`/nix/store/${String(index).padStart(32, '0')}-path-${String(index)}`
		);

		await expect(
			runPush(publication(paths), reporter([]), {
				command: 'cupboard push',
				credential: 'cupboard-login',
				root: rootName('main'),
				nix: nixStore({}),
				client: {
					preview: unexpectedPreviewCall,
					negotiate: unexpectedNegotiateCall,
					uploadNar: unexpectedUploadNarCall,
					commit: unexpectedCommitCall,
					applyRoots: unexpectedApplyRootsCall,
					setRoot: unexpectedSetRootCall
				}
			})
		).rejects.toStrictEqual(
			new RootTargetLimitError(rootSetMaxTargets + 1, rootSetMaxTargets)
		);
	});

	it('uploads missing blobs and commits uploaded metadata', async () => {
		const negotiations: Omit<UploadNegotiateRequestInput, 'pushId'>[] = [];
		const uploads: {
			r2Key: string;
			body: Uint8Array;
		}[] = [];
		const commits: string[] = [];
		const results: ResultRow[][] = [];

		await runPush(publication([appPath]), reporter(results), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			closure: true,
			client: {
				preview: unexpectedPreviewCall,
				negotiate(body) {
					negotiations.push(body);

					return Promise.resolve(
						uploadNegotiateResponseSchema.parse({
							uploads: [
								{
									action: 'upload',
									storePathHash: StorePath.hash(appPath),
									narHash: appDigest.narHash.toString(),
									uploadId: 'upload-app',
									r2Key: `nar/${appDigest.narHash.toString()}.nar.zst`,
									expiresAt: '2026-05-18T12:00:00.000Z'
								},
								{
									action: 'skip',
									storePathHash: StorePath.hash(runtimePath),
									narHash: runtimeDigest.narHash.toString()
								}
							]
						})
					);
				},
				async uploadNar(r2Key, body) {
					uploads.push({ r2Key, body: await collectReadableStream(body) });
				},
				commit(target) {
					commits.push(target.uploadId);

					return Promise.resolve({
						storePathHash: StorePath.hash(appPath),
						narHash: appDigest.narHash.value,
						status: 'committed',
						settled: Promise.resolve()
					});
				},
				applyRoots: unexpectedApplyRootsCall,
				setRoot: (name, body) => Promise.resolve(rootSummary({ name, ...body }))
			} satisfies PushClient,
			nix: nixStore({
				[appPath]: pathInfo(appPath, appDigest, [runtimePath]),
				[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
			}),
			createNarArchive: (storePath) =>
				new FakeNarArchive(storePath === appPath ? appDigest : runtimeDigest),
			compressNar: (nar) => fakeNarUpload(nar, digestForNar(nar))
		});

		expect(negotiations).toStrictEqual([
			{
				paths: [
					{
						storePathHash: StorePath.hash(appPath),
						storePath: appPath,
						narHash: appDigest.narHash.toString(),
						narSize: 123,
						references: [StorePath.basename(runtimePath)],
						deriver: undefined,
						ca: undefined
					},
					{
						storePathHash: StorePath.hash(runtimePath),
						storePath: runtimePath,
						narHash: runtimeDigest.narHash.toString(),
						narSize: 234,
						references: [],
						deriver: undefined,
						ca: undefined
					}
				]
			}
		]);
		expect(uploads).toStrictEqual([
			{
				r2Key: `nar/${appDigest.narHash.toString()}.nar.zst`,
				body: compressedNarBytes
			}
		]);
		expect(commits).toStrictEqual(['upload-app']);
		expect(results).toStrictEqual([
			[
				{ label: 'Uploaded paths', value: '1' },
				{ label: 'Available paths', value: '2' },
				{ label: 'Reused stored content', value: '0' },
				{ label: 'Already available', value: '1' },
				{ label: 'Bytes uploaded', value: '14 B' },
				{ label: 'Pinned paths', value: '1' },
				{ label: 'Pin expiry', value: 'permanent' }
			]
		]);
	});

	it('cancels the NAR body when its upload fails', async () => {
		const payloads: ResultPayload[] = [];
		const failure = new Error('upload refused');
		const cancellations: unknown[] = [];
		let rejection: unknown;

		try {
			await runPush(publication([appPath]), reporter([], [], payloads), {
				command: 'cupboard push',
				credential: 'cupboard-login',
				client: {
					preview: unexpectedPreviewCall,
					negotiate: () =>
						Promise.resolve(
							uploadNegotiateResponseSchema.parse({
								uploads: [
									{
										action: 'upload',
										storePathHash: StorePath.hash(appPath),
										narHash: appDigest.narHash.toString(),
										uploadId: 'upload-app',
										r2Key: `nar/${appDigest.narHash.toString()}.nar.zst`,
										expiresAt: '2026-05-18T12:00:00.000Z'
									}
								]
							})
						),
					uploadNar: () => Promise.reject(failure),
					commit: unexpectedCommitCall,
					applyRoots: unexpectedApplyRootsCall,
					setRoot: unexpectedSetRootCall
				} satisfies PushClient,
				nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) }),
				createNarArchive: () => new FakeNarArchive(appDigest),
				compressNar: () => ({
					body: new ReadableStream<Uint8Array>({
						cancel: (reason) => {
							cancellations.push(reason);
						}
					}),
					digest: () => appDigest
				})
			});
		} catch (error) {
			rejection = error;
		}

		expect(rejection).toBeInstanceOf(PushIncompleteError);
		expect(cancellations).toStrictEqual([failure]);
		expect(payloads.map(({ kind, data }) => ({ kind, data }))).toStrictEqual([
			{
				kind: 'push-summary',
				data: {
					uploadedPaths: 0,
					reusedBlobs: 0,
					skipped: 0,
					uploadedBytes: 0,
					failures: [
						{
							storePathHash: StorePath.hash(appPath),
							storePath: appPath,
							stage: 'upload',
							reason: 'upload refused'
						}
					],
					paths: []
				}
			}
		]);
	});

	it('includes the run root in the negotiation request', async () => {
		const negotiations: Omit<UploadNegotiateRequestInput, 'pushId'>[] = [];

		await runPush(publication([appPath]), reporter([]), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			runRoot: {
				name: rootName('ci/run-1'),
				retention: {
					kind: 'duration',
					seconds: ttlSecondsSchema.parse(3600)
				}
			},
			client: {
				preview: unexpectedPreviewCall,
				negotiate(body) {
					negotiations.push(body);

					return Promise.resolve(
						uploadNegotiateResponseSchema.parse({
							uploads: [
								{
									action: 'skip',
									storePathHash: StorePath.hash(appPath),
									narHash: appDigest.narHash.toString()
								}
							]
						})
					);
				},
				uploadNar: unexpectedUploadNarCall,
				commit: unexpectedCommitCall,
				applyRoots: unexpectedApplyRootsCall,
				setRoot: (name, body) => Promise.resolve(rootSummary({ name, ...body }))
			} satisfies PushClient,
			nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
		});

		expect(negotiations).toStrictEqual([
			{
				attachRoot: {
					name: 'ci/run-1',
					retention: { kind: 'duration', seconds: 3600 }
				},
				paths: [
					{
						storePathHash: StorePath.hash(appPath),
						storePath: appPath,
						narHash: appDigest.narHash.toString(),
						narSize: 123,
						references: [],
						deriver: undefined,
						ca: undefined
					}
				]
			}
		]);
	});

	it('uploads NARs in parallel up to the limit', async () => {
		const limit = 2;
		const paths = ['1', '2', '3', '4'].map((n) =>
			storePathSchema.parse(
				`/nix/store/${n}123456789abcdfghijklmnpqrsvwxyz-p${n}`
			)
		);
		const digests = new Map(
			paths.map((path, index) => [path, digest(10 + index, 100 + index)])
		);
		const closure = Object.fromEntries(
			paths.map((path) => [
				path,
				pathInfo(path, knownDigest(digests, path), [])
			])
		);

		let running = 0;
		let peak = 0;
		const { promise: gate, resolve: release }: PromiseWithResolvers<void> =
			Promise.withResolvers();
		const uploadedKeys: string[] = [];

		await runPush(publication(paths), reporter([]), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			uploadConcurrency: limit,
			client: {
				preview: unexpectedPreviewCall,
				negotiate: (body) =>
					Promise.resolve(
						uploadNegotiateResponseSchema.parse({
							uploads: body.paths.map((path) => ({
								action: 'upload',
								storePathHash: path.storePathHash,
								narHash: path.narHash,
								uploadId: `upload-${path.storePathHash}`,
								r2Key: `nar/${path.narHash}.nar.zst`,
								expiresAt: '2026-05-18T12:00:00.000Z'
							}))
						})
					),
				async uploadNar(r2Key, body) {
					running += 1;
					peak = Math.max(peak, running);

					// Release the gate after the expected batch starts. The recorded peak
					// then measures the upload concurrency.
					if (running >= limit) {
						release();
					}

					await gate;
					running -= 1;

					await collectReadableStream(body);
					uploadedKeys.push(r2Key);
				},
				commit: () => Promise.resolve(fallbackCommitResponse()),
				applyRoots: unexpectedApplyRootsCall,
				setRoot: (name, body) => Promise.resolve(rootSummary({ name, ...body }))
			} satisfies PushClient,
			nix: nixStore(closure),
			createNarArchive: (storePath) =>
				new FakeNarArchive(knownDigest(digests, storePath)),
			compressNar: (nar) => fakeNarUpload(nar, digestForNar(nar))
		});

		expect({ peak, uploaded: uploadedKeys.length }).toStrictEqual({
			peak: limit,
			uploaded: paths.length
		});
	});

	it('commits each upload before starting the next with one upload worker', async () => {
		const events: string[] = [];
		const name = (storePathHash: string): string =>
			storePathHash === StorePath.hash(appPath) ? 'app' : 'runtime';

		await runPush(publication([appPath, runtimePath]), reporter([]), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			uploadConcurrency: 1,
			client: {
				preview: unexpectedPreviewCall,
				negotiate(body) {
					events.push(
						`negotiate ${body.paths.map((path) => name(path.storePathHash)).join(',')}`
					);

					return Promise.resolve(
						uploadNegotiateResponseSchema.parse({
							uploads: body.paths.map((path) => ({
								action: 'upload',
								storePathHash: path.storePathHash,
								narHash: path.narHash,
								uploadId: `upload-${name(path.storePathHash)}`,
								r2Key: `nar/${name(path.storePathHash)}.nar.zst`,
								expiresAt: '2026-05-18T12:00:00.000Z'
							}))
						})
					);
				},
				async uploadNar(r2Key, body) {
					await collectReadableStream(body);
					events.push(`upload ${r2Key}`);
				},
				commit(target) {
					events.push(`commit ${target.uploadId}`);

					return Promise.resolve({
						storePathHash: target.storePathHash,
						narHash: target.narHash,
						status: 'committed',
						settled: Promise.resolve()
					});
				},
				applyRoots: unexpectedApplyRootsCall,
				setRoot: (rootName, body) =>
					Promise.resolve(rootSummary({ name: rootName, ...body }))
			} satisfies PushClient,
			nix: nixStore({
				[appPath]: pathInfo(appPath, appDigest, []),
				[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
			}),
			createNarArchive: (storePath) =>
				new FakeNarArchive(storePath === appPath ? appDigest : runtimeDigest),
			compressNar: (nar) => fakeNarUpload(nar, digestForNar(nar))
		});

		expect(events).toStrictEqual([
			'negotiate app',
			'upload nar/app.nar.zst',
			'commit upload-app',
			'negotiate runtime',
			'upload nar/runtime.nar.zst',
			'commit upload-runtime'
		]);
	});

	it('renews an upload while its bytes are sent and stops when the upload ends', async () => {
		vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });

		try {
			const transfer = Promise.withResolvers<undefined>();
			const renewals: string[][] = [];
			const session: CommitSession = {
				commit: (target) =>
					Promise.resolve({
						storePathHash: target.storePathHash,
						narHash: target.narHash,
						status: 'committed',
						settled: Promise.resolve()
					}),
				renewUploads: (uploadIds) => {
					renewals.push([...uploadIds]);

					return Promise.resolve();
				},
				close() {
					return;
				}
			};
			const pushed = runPush(publication([appPath]), reporter([]), {
				command: 'cupboard push',
				credential: 'cupboard-login',
				client: {
					preview: unexpectedPreviewCall,
					negotiate: (body) =>
						Promise.resolve(
							uploadNegotiateResponseSchema.parse({
								uploads: body.paths.map((path) => ({
									action: 'upload',
									storePathHash: path.storePathHash,
									narHash: path.narHash,
									uploadId: 'upload-app',
									r2Key: 'nar/app.nar.zst',
									expiresAt: '2026-05-18T12:00:00.000Z'
								}))
							})
						),
					async uploadNar(_r2Key, body) {
						await transfer.promise;
						await collectReadableStream(body);
					},
					commit: unexpectedCommitCall,
					openCommitSession: () => Promise.resolve(session),
					applyRoots: unexpectedApplyRootsCall,
					setRoot: (rootName, body) =>
						Promise.resolve(rootSummary({ name: rootName, ...body }))
				} satisfies PushClient,
				nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) }),
				createNarArchive: () => new FakeNarArchive(appDigest),
				compressNar: (nar) => fakeNarUpload(nar, appDigest)
			});

			await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
			const whileSending = [...renewals];

			transfer.resolve(undefined);
			await pushed;
			await vi.advanceTimersByTimeAsync(10 * 60 * 1000);

			expect({ whileSending, afterwards: renewals }).toStrictEqual({
				whileSending: [['upload-app'], ['upload-app']],
				afterwards: [['upload-app'], ['upload-app']]
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it('reports upload timing, aggregate throughput and submission progress', async () => {
		const facts = new Map<string, string | number>();
		const progressTimes = [1000];
		const baseReporter = reporter([]);
		const progress: Reporter['progress'] = (label, options, body) =>
			baseReporter.progress(label, options, (bar) =>
				body({
					...bar,
					fact(label, value, display) {
						facts.set(display?.humanLabel ?? label, value);
						bar.fact(label, value, display);
					}
				})
			);
		const times = [1000, 4000];
		const infos: { message: string; level?: string }[] = [];

		await runPush(
			publication([appPath]),
			{
				...baseReporter,
				progress,
				info: (message, presentation) => {
					infos.push({
						message,
						...(presentation?.level !== undefined && {
							level: presentation.level
						})
					});
				}
			},
			{
				command: 'cupboard push',
				now: () => progressTimes.shift() ?? 4000,
				credential: 'cupboard-login',
				uploadClock: {
					now: () => times.shift() ?? 0,
					schedule: scheduleNothing
				},
				client: {
					preview: unexpectedPreviewCall,
					negotiate: (body) =>
						Promise.resolve(
							uploadNegotiateResponseSchema.parse({
								uploads: body.paths.map((path) => ({
									action: 'upload',
									storePathHash: path.storePathHash,
									narHash: path.narHash,
									uploadId: 'upload-app',
									r2Key: 'nar/app.nar.zst',
									expiresAt: '2026-05-18T12:00:00.000Z'
								}))
							})
						),
					async uploadNar(_r2Key, body) {
						await collectReadableStream(body);
					},
					commit: () => Promise.resolve(fallbackCommitResponse()),
					applyRoots: unexpectedApplyRootsCall,
					setRoot: (rootName, body) =>
						Promise.resolve(rootSummary({ name: rootName, ...body }))
				} satisfies PushClient,
				nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) }),
				createNarArchive: () => new FakeNarArchive(appDigest),
				compressNar: (nar) => fakeNarUpload(nar, appDigest)
			}
		);

		expect(Object.fromEntries(facts)).toStrictEqual({
			uploaded: '1',
			'newly available': '1',
			'already available': '0',
			duration: '3.0s',
			throughput: `${formatBytes(compressedNarBytes.byteLength / 3)}/s`
		});
		expect(infos).toStrictEqual([
			{
				message: `${StorePath.basename(appPath)}: uploaded in ${formatDuration(3000)}`,
				level: 'debug'
			}
		]);
	});

	it("reports each NAR's compression at debug level and the totals in the summary", async () => {
		const infos: { message: string; level?: string }[] = [];
		const payloads: ResultPayload[] = [];
		const compression = {
			narBytes: 64_000_000,
			compressedBytes: 8_000_000,
			frames: 4,
			compressionMs: 500
		};

		await runPush(
			publication([appPath]),
			{
				...reporter([], [], payloads),
				info: (message, presentation) => {
					infos.push({
						message,
						...(presentation?.level !== undefined && {
							level: presentation.level
						})
					});
				}
			},
			{
				command: 'cupboard push',
				credential: 'cupboard-login',
				uploadClock: { now: () => 0, schedule: scheduleNothing },
				peakRss: () => 300_000_000,
				client: {
					preview: unexpectedPreviewCall,
					negotiate: (body) =>
						Promise.resolve(
							uploadNegotiateResponseSchema.parse({
								uploads: body.paths.map((path) => ({
									action: 'upload',
									storePathHash: path.storePathHash,
									narHash: path.narHash,
									uploadId: 'upload-app',
									r2Key: 'nar/app.nar.zst',
									expiresAt: '2026-05-18T12:00:00.000Z'
								}))
							})
						),
					async uploadNar(_r2Key, body) {
						await collectReadableStream(body);
					},
					commit: () => Promise.resolve(fallbackCommitResponse()),
					applyRoots: unexpectedApplyRootsCall,
					setRoot: (rootName, body) =>
						Promise.resolve(rootSummary({ name: rootName, ...body }))
				} satisfies PushClient,
				nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) }),
				createNarArchive: () => new FakeNarArchive(appDigest),
				compressNar: (nar) => ({
					...fakeNarUpload(nar, appDigest),
					compression: () => compression
				})
			}
		);

		const summary = payloads.find(
			(payload) => payload.kind === pushSummaryResultKind
		);

		expect({
			infos,
			compression: z.object({ compression: z.unknown() }).parse(summary?.data)
				.compression,
			rows: summary?.rows.filter((row) =>
				[
					'NAR bytes compressed',
					'Compressed bytes',
					'Compression rate per upload worker',
					'Peak memory'
				].includes(row.label)
			)
		}).toStrictEqual({
			infos: [
				{
					message: `${StorePath.basename(appPath)}: compressed ${formatBytes(64_000_000)} of NAR to ${formatBytes(8_000_000)} in 4 frames; the upload waited ${formatDuration(500)} for the NAR to be read and compressed`,
					level: 'debug'
				},
				{
					message: `${StorePath.basename(appPath)}: uploaded in ${formatDuration(0)}`,
					level: 'debug'
				}
			],
			compression: { ...compression, peakRssBytes: 300_000_000 },
			rows: [
				{ label: 'NAR bytes compressed', value: formatBytes(64_000_000) },
				{ label: 'Compressed bytes', value: formatBytes(8_000_000) },
				{
					label: 'Compression rate per upload worker',
					value: `${formatBytes(128_000_000)}/s`
				},
				{ label: 'Peak memory', value: formatBytes(300_000_000) }
			]
		});
	});

	it('uploads through a client that compresses the NAR itself and reports how the parts were sent', async () => {
		const payloads: ResultPayload[] = [];
		const warnings: { label: string; value?: string }[] = [];
		const infos: { message: string; level?: string }[] = [];
		const uploads: { r2Key: string; narSize: number; firstBytes: number[] }[] =
			[];
		const name = StorePath.basename(appPath);
		const blob = {
			fileHash: appDigest.narHash.toString(),
			fileSize: 16_777_216
		};
		const commits: CommitTarget[] = [];

		await runPush(
			publication([appPath]),
			{
				...reporter([], warnings, payloads),
				info: (message, presentation) => {
					infos.push({
						message,
						...(presentation?.level !== undefined && {
							level: presentation.level
						})
					});
				}
			},
			{
				command: 'cupboard push',
				credential: 'cupboard-login',
				uploadClock: { now: () => 0, schedule: scheduleNothing },
				peakRss: () => 300_000_000,
				client: {
					preview: unexpectedPreviewCall,
					negotiate: (body) =>
						Promise.resolve(
							uploadNegotiateResponseSchema.parse({
								uploads: body.paths.map((path) => ({
									action: 'upload',
									storePathHash: path.storePathHash,
									narHash: path.narHash,
									uploadId: 'upload-app',
									r2Key: 'nar/app.nar.zst',
									expiresAt: '2026-05-18T12:00:00.000Z'
								}))
							})
						),
					uploadNar: unexpectedUploadNarCall,
					async uploadCompressedNar(r2Key, source, narSize, observer) {
						const [first] = await Array.fromAsync(source.open(0));
						uploads.push({ r2Key, narSize, firstBytes: [...(first ?? [])] });
						observer.onBytes?.(16_777_216);
						observer.onPart?.({
							partNumber: 2,
							mode: 'streamed',
							bytes: 8_388_608,
							attempts: 2,
							durationMs: 1500,
							outcome: 'sent'
						});
						observer.onRecompression?.({
							partNumber: 2,
							reason: 'ECONNRESET',
							narBytes: 20_000_000,
							compressedBytes: 4_000_000,
							durationMs: 250
						});

						return {
							digest: appDigest,
							blob,
							compression: {
								narBytes: 64_000_000,
								compressedBytes: 16_777_216,
								frames: 4,
								compressionMs: 500
							},
							transfer: {
								isSingleRequest: false,
								bufferedParts: 1,
								streamedParts: 1,
								retries: 1,
								recompressions: 1,
								resentBytes: 4_000_000,
								paddingBytes: 0
							}
						};
					},
					commit: (target) => {
						commits.push(target);
						return Promise.resolve(fallbackCommitResponse());
					},
					applyRoots: unexpectedApplyRootsCall,
					setRoot: (rootName, body) =>
						Promise.resolve(rootSummary({ name: rootName, ...body }))
				} satisfies PushClient,
				nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) }),
				createNarArchive: () => new FakeNarArchive(appDigest),
				compressNar: () => {
					throw new Error('unexpected compression outside the client');
				}
			}
		);

		const summary = payloads.find(
			(payload) => payload.kind === pushSummaryResultKind
		);
		const data = z
			.object({ uploadedBytes: z.number(), transfer: z.unknown() })
			.parse(summary?.data);

		expect({
			commits,
			uploads,
			partInfo: infos.filter((info) => info.message.includes('part')),
			warnings,
			uploadedBytes: data.uploadedBytes,
			transfer: data.transfer,
			rows: summary?.rows.filter((row) =>
				[
					'Single-request uploads',
					'Parts sent',
					'Buffered parts',
					'Streamed parts',
					'Requests sent again',
					'Parts recompressed',
					'Bytes sent again',
					'Padding bytes'
				].includes(row.label)
			)
		}).toStrictEqual({
			commits: [
				{
					uploadId: 'upload-app',
					storePathHash: StorePath.hash(appPath),
					narHash: appDigest.narHash.toString(),
					retention: true,
					blob
				}
			],
			uploads: [
				{
					r2Key: 'nar/app.nar.zst',
					narSize: appDigest.narSize,
					firstBytes: [...appDigest.narHash.digestBytes()]
				}
			],
			partInfo: [
				{
					message: `${name}: sent part 2 (streamed, ${formatBytes(8_388_608)}) in ${formatDuration(1500)} after 2 attempts`,
					level: 'debug'
				}
			],
			warnings: [
				{
					label: name,
					value: `part 2 failed (ECONNRESET), so ${formatBytes(20_000_000)} of NAR were recompressed from the store in ${formatDuration(250)} to send ${formatBytes(4_000_000)} again`
				}
			],
			uploadedBytes: 16_777_216,
			transfer: {
				singleRequestUploads: 0,
				partsSent: 2,
				bufferedParts: 1,
				streamedParts: 1,
				retries: 1,
				recompressions: 1,
				resentBytes: 4_000_000,
				paddingBytes: 0
			},
			rows: [
				{ label: 'Single-request uploads', value: '0' },
				{ label: 'Parts sent', value: '2' },
				{ label: 'Buffered parts', value: '1' },
				{ label: 'Streamed parts', value: '1' },
				{ label: 'Requests sent again', value: '1' },
				{ label: 'Parts recompressed', value: '1' },
				{ label: 'Bytes sent again', value: formatBytes(4_000_000) }
			]
		});
	});

	it('marks each commit for retention from its own negotiation', async () => {
		const commits: { uploadId: string; retention?: true }[] = [];
		let negotiations = 0;

		await runPush(publication([appPath, runtimePath]), reporter([]), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			uploadConcurrency: 1,
			client: {
				preview: unexpectedPreviewCall,
				negotiate(body) {
					negotiations += 1;

					return Promise.resolve({
						...uploadNegotiateResponseSchema.parse({
							uploads: body.paths.map((path) => ({
								action: 'commit',
								storePathHash: path.storePathHash,
								narHash: path.narHash,
								uploadId: `reuse-${path.storePathHash}`
							}))
						}),
						hasUploadGraceFacts: negotiations === 1
					});
				},
				uploadNar: unexpectedUploadNarCall,
				commit(target) {
					commits.push({
						uploadId: target.uploadId,
						...(target.retention === true && { retention: true as const })
					});

					return Promise.resolve({
						storePathHash: target.storePathHash,
						narHash: target.narHash,
						status: 'committed',
						settled: Promise.resolve()
					});
				},
				applyRoots: unexpectedApplyRootsCall,
				setRoot: (rootName, body) =>
					Promise.resolve(rootSummary({ name: rootName, ...body }))
			} satisfies PushClient,
			nix: nixStore({
				[appPath]: pathInfo(appPath, appDigest, []),
				[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
			})
		});

		expect(commits).toStrictEqual([
			{ uploadId: `reuse-${StorePath.hash(appPath)}`, retention: true },
			{ uploadId: `reuse-${StorePath.hash(runtimePath)}` }
		]);
	});

	it('keeps the acknowledgement of each negotiation when a re-drive and a new group interleave', async () => {
		const paths = ['1', '2', '3'].map((n) =>
			storePathSchema.parse(
				`/nix/store/${n}123456789abcdfghijklmnpqrsvwxyz-p${n}`
			)
		);
		const first = storePathHashSchema.parse('1123456789abcdfghijklmnpqrsvwxyz');
		const second = storePathHashSchema.parse(
			'2123456789abcdfghijklmnpqrsvwxyz'
		);
		const third = storePathHashSchema.parse('3123456789abcdfghijklmnpqrsvwxyz');
		const digests = new Map(
			paths.map((path, index) => [path, digest(20 + index, 200 + index)])
		);
		// The re-drive's negotiation does not acknowledge grace facts; every
		// other negotiation does. Each response arrives and is then read in two
		// steps, so the test can interleave the two negotiations.
		const newGate = () => ({
			reached: Promise.withResolvers<undefined>(),
			arrived: Promise.withResolvers<undefined>(),
			awaitingRead: Promise.withResolvers<undefined>(),
			read: Promise.withResolvers<undefined>()
		});
		const gates = { group: newGate(), redrive: newGate() };
		let negotiations = 0;
		const commits: { uploadId: string; retention?: true }[] = [];
		const store = Object.fromEntries(
			paths.map((path) => [
				path,
				pathInfo(path, knownDigest(digests, path), [])
			])
		);

		const pushed = runPush(publication(paths), reporter([]), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			uploadConcurrency: 2,
			client: {
				preview: unexpectedPreviewCall,
				async negotiate(body) {
					negotiations += 1;
					const isRedrive =
						negotiations > 1 && body.paths[0]?.storePathHash === first;
					const name = isRedrive ? 'redrive' : `group-${String(negotiations)}`;
					const hasGraceFacts = !isRedrive;
					const uploads = uploadNegotiateResponseSchema.parse({
						uploads: body.paths.map((path) => ({
							action: 'commit',
							storePathHash: path.storePathHash,
							narHash: path.narHash,
							uploadId: `${name}-${path.storePathHash}`
						}))
					}).uploads;

					if (negotiations > 1) {
						const gate = isRedrive ? gates.redrive : gates.group;
						gate.reached.resolve(undefined);
						await gate.arrived.promise;
						gate.awaitingRead.resolve(undefined);
						await gate.read.promise;
					}

					return { uploads, hasUploadGraceFacts: hasGraceFacts };
				},
				uploadNar: unexpectedUploadNarCall,
				commit(target) {
					commits.push({
						uploadId: target.uploadId,
						...(target.retention === true && { retention: true as const })
					});

					if (target.uploadId === `group-1-${first}`) {
						return Promise.reject(
							new CupboardHttpError('POST', '/commit', 404, '')
						);
					}

					return Promise.resolve({
						storePathHash: target.storePathHash,
						narHash: target.narHash,
						status: 'committed',
						settled: Promise.resolve()
					});
				},
				applyRoots: unexpectedApplyRootsCall,
				setRoot: (rootName, body) =>
					Promise.resolve(rootSummary({ name: rootName, ...body }))
			} satisfies PushClient,
			nix: nixStore(store)
		});

		await Promise.all([
			gates.group.reached.promise,
			gates.redrive.reached.promise
		]);
		gates.group.arrived.resolve(undefined);
		await gates.group.awaitingRead.promise;
		gates.redrive.arrived.resolve(undefined);
		await gates.redrive.awaitingRead.promise;
		gates.group.read.resolve(undefined);
		gates.redrive.read.resolve(undefined);
		await pushed;

		expect(
			commits.toSorted((left, right) =>
				left.uploadId.localeCompare(right.uploadId)
			)
		).toStrictEqual([
			{ uploadId: `group-1-${first}`, retention: true },
			{ uploadId: `group-1-${second}`, retention: true },
			{ uploadId: `group-3-${third}`, retention: true },
			{ uploadId: `redrive-${first}` }
		]);
	});

	it('negotiates reference entries in their own group before local paths', async () => {
		const negotiated: string[][] = [];

		await runPush(
			PublicationCollection.of({
				targets: [runtimePath],
				referencePaths: [appPath]
			}),
			reporter([]),
			{
				command: 'cupboard push',
				credential: 'cupboard-login',
				referenceSource: {
					url: new URL('https://cache.example.workers.dev/t/acme')
				},
				fetchReferenceMetadata: () => Promise.resolve(referenceMetadata()),
				client: {
					preview: unexpectedPreviewCall,
					negotiate(body) {
						negotiated.push(body.paths.map((path) => path.storePath));

						return Promise.resolve(
							uploadNegotiateResponseSchema.parse({
								uploads: body.paths.map((path) => ({
									action: 'skip',
									storePathHash: path.storePathHash,
									narHash: path.narHash
								}))
							})
						);
					},
					uploadNar: unexpectedUploadNarCall,
					commit: unexpectedCommitCall,
					applyRoots: unexpectedApplyRootsCall,
					setRoot: (rootName, body) =>
						Promise.resolve(rootSummary({ name: rootName, ...body }))
				} satisfies PushClient,
				nix: nixStore({
					[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
				})
			}
		);

		expect(negotiated).toStrictEqual([[appPath], [runtimePath]]);
	});

	it('re-negotiates and re-uploads when a commit slot expired', async () => {
		let negotiations = 0;
		const uploadedKeys: string[] = [];
		const replacementBytes = Buffer.from('replacement compressed nar');
		const commitAttempts: CommitTarget[] = [];
		const payloads: ResultPayload[] = [];
		const r2Key = `nar/${appDigest.narHash.toString()}.nar.zst`;

		await runPush(publication([appPath]), reporter([], [], payloads), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: {
				preview: unexpectedPreviewCall,
				negotiate() {
					negotiations += 1;
					const uploadId = negotiations === 1 ? 'commit-stale' : 'commit-fresh';

					return Promise.resolve(
						uploadNegotiateResponseSchema.parse({
							uploads: [
								{
									action: 'upload',
									storePathHash: StorePath.hash(appPath),
									narHash: appDigest.narHash.toString(),
									uploadId,
									r2Key,
									expiresAt: '2026-05-18T12:00:00.000Z'
								}
							]
						})
					);
				},
				async uploadNar(key, body) {
					await collectReadableStream(body);
					uploadedKeys.push(key);
				},
				commit(target) {
					commitAttempts.push(target);

					if (target.uploadId === 'commit-stale') {
						// Simulate expiry of the pending row and its staged bytes during a
						// long upload phase.
						return Promise.reject(
							new CupboardHttpError('POST', '/commit', 404, 'Upload expired')
						);
					}

					return Promise.resolve(fallbackCommitResponse());
				},
				applyRoots: unexpectedApplyRootsCall,
				setRoot: (name, body) => Promise.resolve(rootSummary({ name, ...body }))
			} satisfies PushClient,
			nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) }),
			createNarArchive: () => new FakeNarArchive(appDigest),
			compressNar: (nar) =>
				fakeNarUpload(
					nar,
					digestForNar(nar),
					negotiations === 1 ? compressedNarBytes : replacementBytes
				)
		});

		expect({
			negotiations,
			uploadedKeys,
			commitAttempts,
			summary: payloads.at(-1)?.data
		}).toStrictEqual({
			negotiations: 2,
			uploadedKeys: [r2Key, r2Key],
			commitAttempts: [
				{ uploadId: 'commit-stale', bytes: compressedNarBytes },
				{ uploadId: 'commit-fresh', bytes: replacementBytes }
			].map(({ uploadId, bytes }) => ({
				uploadId,
				storePathHash: StorePath.hash(appPath),
				narHash: appDigest.narHash.toString(),
				retention: true,
				blob: {
					fileHash: NixSha256Hash.fromDigest(
						createHash('sha256').update(bytes).digest()
					).toString(),
					fileSize: bytes.byteLength
				}
			})),
			summary: {
				uploadedPaths: 1,
				reusedBlobs: 0,
				skipped: 0,
				uploadedBytes:
					compressedNarBytes.byteLength + replacementBytes.byteLength,
				failures: [],
				roots: [
					rootSummary({
						name: `pin:${StorePath.hash(appPath)}`,
						targets: [appPath]
					})
				],
				paths: [
					{
						storePathHash: StorePath.hash(appPath),
						storePath: appPath,
						outcome: 'committed'
					}
				]
			}
		});
	});

	it('re-negotiates and uploads when a reuse commit finds its blob gone', async () => {
		let negotiations = 0;
		const uploadedKeys: string[] = [];
		const rows: ResultRow[][] = [];
		const commitAttempts: string[] = [];
		const r2Key = `nar/${appDigest.narHash.toString()}.nar.zst`;

		await runPush(publication([appPath]), reporter(rows), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: {
				preview: unexpectedPreviewCall,
				negotiate() {
					negotiations += 1;

					// The first negotiation reuses a shared blob. Simulate collection
					// before commit so the replacement negotiation requests an upload.
					if (negotiations === 1) {
						return Promise.resolve(
							uploadNegotiateResponseSchema.parse({
								uploads: [
									{
										action: 'commit',
										storePathHash: StorePath.hash(appPath),
										narHash: appDigest.narHash.toString(),
										uploadId: 'reuse-gone'
									}
								]
							})
						);
					}

					return Promise.resolve(
						uploadNegotiateResponseSchema.parse({
							uploads: [
								{
									action: 'upload',
									storePathHash: StorePath.hash(appPath),
									narHash: appDigest.narHash.toString(),
									uploadId: 'upload-fresh',
									r2Key,
									expiresAt: '2026-05-18T12:00:00.000Z'
								}
							]
						})
					);
				},
				async uploadNar(key, body) {
					await collectReadableStream(body);
					uploadedKeys.push(key);
				},
				commit(target) {
					commitAttempts.push(target.uploadId);

					if (target.uploadId === 'reuse-gone') {
						return Promise.reject(
							new CupboardHttpError(
								'POST',
								'/commit',
								404,
								'Uploaded object not found'
							)
						);
					}

					return Promise.resolve(fallbackCommitResponse());
				},
				applyRoots: unexpectedApplyRootsCall,
				setRoot: (name, body) => Promise.resolve(rootSummary({ name, ...body }))
			} satisfies PushClient,
			nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) }),
			createNarArchive: () => new FakeNarArchive(appDigest),
			compressNar: (nar) => fakeNarUpload(nar, digestForNar(nar))
		});

		expect({
			negotiations,
			uploadedKeys,
			commitAttempts,
			rows
		}).toStrictEqual({
			negotiations: 2,
			uploadedKeys: [r2Key],
			commitAttempts: ['reuse-gone', 'upload-fresh'],
			rows: [
				[
					{ label: 'Uploaded paths', value: '1' },
					{ label: 'Available paths', value: '1' },
					{ label: 'Reused stored content', value: '0' },
					{ label: 'Already available', value: '0' },
					{ label: 'Bytes uploaded', value: '14 B' },
					{ label: 'Pinned paths', value: '1' },
					{ label: 'Pin expiry', value: 'permanent' }
				]
			]
		});
	});

	it('stops without uploading or committing when the confirmation reports that the cache was removed', async () => {
		const removal = new CacheRemovedError('builds');
		const uploads: string[] = [];
		const commits: string[] = [];

		const push = runPush(publication([appPath]), reporter([]), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			closure: true,
			retain: false,
			attest: false,
			client: {
				...skipClient([], []),
				negotiate: () =>
					Promise.resolve(
						uploadNegotiateResponseSchema.parse({
							uploads: [
								{
									action: 'upload',
									storePathHash: StorePath.hash(appPath),
									narHash: appDigest.narHash.toString(),
									uploadId: 'upload-app',
									r2Key: 'staging/upload-app',
									expiresAt: '2099-01-01T00:00:00.000Z'
								},
								{
									action: 'skip',
									storePathHash: StorePath.hash(runtimePath),
									narHash: runtimeDigest.narHash.toString()
								}
							]
						})
					),
				confirmPresent: () => Promise.reject(removal),
				async uploadNar(r2Key, body) {
					await collectReadableStream(body);
					uploads.push(r2Key);
				},
				commit(target) {
					commits.push(target.uploadId);
					return Promise.resolve({
						storePathHash: target.storePathHash,
						narHash: target.narHash,
						status: 'committed',
						settled: Promise.resolve()
					});
				}
			},
			nix: nixStore({
				[appPath]: pathInfo(appPath, appDigest, [runtimePath]),
				[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
			}),
			createNarArchive: (storePath) =>
				new FakeNarArchive(storePath === appPath ? appDigest : runtimeDigest),
			compressNar: (nar) => fakeNarUpload(nar, digestForNar(nar))
		});

		await expect(push).rejects.toBe(removal);
		expect({ uploads, commits }).toStrictEqual({ uploads: [], commits: [] });
	});

	it.each([
		{
			failure: 'a 503',
			error: () => new ORPCError('SERVICE_UNAVAILABLE', { status: 503 })
		},
		{
			failure: 'an exhausted deadline',
			error: () => new ProbeTimeoutError('the uploads.confirmPresent procedure')
		}
	])(
		'publishes uploads and commits skips when confirmation fails with $failure',
		async ({ error }) => {
			const uploads: string[] = [];
			const commits: string[] = [];
			const skipPublication = uploadActionDecisionSchema.parse({
				action: 'upload',
				storePathHash: StorePath.hash(runtimePath),
				narHash: runtimeDigest.narHash.toString(),
				uploadId: 'publication-runtime',
				r2Key: 'staging-v2/acme/push/publication-runtime.nar.zst',
				expiresAt: '2099-01-01T00:00:00.000Z'
			});

			await runPush(publication([appPath]), reporter([]), {
				command: 'cupboard push',
				credential: 'cupboard-login',
				closure: true,
				retain: false,
				attest: false,
				client: {
					...skipClient([], []),
					negotiate: () =>
						Promise.resolve(
							uploadNegotiateResponseSchema.parse({
								uploads: [
									{
										action: 'upload',
										storePathHash: StorePath.hash(appPath),
										narHash: appDigest.narHash.toString(),
										uploadId: 'upload-app',
										r2Key: 'staging/upload-app',
										expiresAt: '2099-01-01T00:00:00.000Z'
									},
									{
										action: 'skip',
										storePathHash: StorePath.hash(runtimePath),
										narHash: runtimeDigest.narHash.toString()
									}
								]
							})
						),
					publicationFor: (decision) =>
						decision.action === 'skip' ? skipPublication : undefined,
					confirmPresent: () => Promise.reject(error()),
					async uploadNar(r2Key, body) {
						await collectReadableStream(body);
						uploads.push(r2Key);
					},
					commit(target) {
						commits.push(target.uploadId);
						return Promise.resolve({
							storePathHash: target.storePathHash,
							narHash: target.narHash,
							status: 'committed',
							settled: Promise.resolve()
						});
					}
				},
				nix: nixStore({
					[appPath]: pathInfo(appPath, appDigest, [runtimePath]),
					[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
				}),
				createNarArchive: (storePath) =>
					new FakeNarArchive(storePath === appPath ? appDigest : runtimeDigest),
				compressNar: (nar) => fakeNarUpload(nar, digestForNar(nar))
			});

			expect({
				uploads,
				commits: commits.toSorted((left, right) => left.localeCompare(right))
			}).toStrictEqual({
				uploads: ['staging/upload-app'],
				commits: ['publication-runtime', 'upload-app']
			});
		}
	);

	it('confirms a path that a re-negotiation reports as served', async () => {
		let negotiations = 0;
		const commitAttempts: string[] = [];
		const confirmations: unknown[] = [];
		const payloads: ResultPayload[] = [];
		const grace = { retainUntil: '2026-01-01T02:00:00.000Z' };

		await runPush(publication([appPath]), reporter([], [], payloads), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			retain: false,
			attest: false,
			client: {
				...skipClient([], []),
				negotiate(body) {
					negotiations += 1;

					return Promise.resolve(
						uploadNegotiateResponseSchema.parse({
							uploads: body.paths.map((path) => ({
								action: negotiations === 1 ? 'commit' : 'skip',
								storePathHash: path.storePathHash,
								narHash: path.narHash,
								...(negotiations === 1 && { uploadId: 'reuse-gone' })
							}))
						})
					);
				},
				confirmPresent(skips) {
					confirmations.push(skips);

					return Promise.resolve(
						skips.map((skip) =>
							uploadConfirmPresentPathSchema.parse({
								storePathHash: skip.storePathHash,
								status: 'confirmed',
								generation: 0,
								narHash: skip.narHash,
								grace
							})
						)
					);
				},
				commit(target) {
					commitAttempts.push(target.uploadId);

					return Promise.reject(
						new CupboardHttpError(
							'POST',
							'/commit',
							404,
							'Uploaded object not found'
						)
					);
				}
			},
			nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
		});

		const skip = {
			action: 'skip',
			storePathHash: StorePath.hash(appPath),
			narHash: appDigest.narHash.toString()
		};
		expect({
			negotiations,
			commitAttempts,
			confirmations,
			summary: payloads.at(-1)?.data
		}).toStrictEqual({
			negotiations: 2,
			commitAttempts: ['reuse-gone'],
			confirmations: [[skip]],
			summary: {
				uploadedPaths: 0,
				reusedBlobs: 0,
				skipped: 1,
				uploadedBytes: 0,
				failures: [],
				paths: [
					{
						storePathHash: StorePath.hash(appPath),
						storePath: appPath,
						outcome: 'already-present',
						grace
					}
				]
			}
		});
	});

	it('re-negotiates when deferred verification reports the path absent', async () => {
		let negotiations = 0;
		const uploadedKeys: string[] = [];
		const commitAttempts: string[] = [];
		const payloads: ResultPayload[] = [];
		const r2Key = `nar/${appDigest.narHash.toString()}.nar.zst`;

		await runPush(publication([appPath]), reporter([], [], payloads), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: {
				preview: unexpectedPreviewCall,
				negotiate() {
					negotiations += 1;

					// The first negotiation reuses a shared blob. Simulate collection
					// before deferred verification so the replacement negotiation
					// requests an upload.
					if (negotiations === 1) {
						return Promise.resolve(
							uploadNegotiateResponseSchema.parse({
								uploads: [
									{
										action: 'commit',
										storePathHash: StorePath.hash(appPath),
										narHash: appDigest.narHash.toString(),
										uploadId: 'reuse-absent'
									}
								]
							})
						);
					}

					return Promise.resolve(
						uploadNegotiateResponseSchema.parse({
							uploads: [
								{
									action: 'upload',
									storePathHash: StorePath.hash(appPath),
									narHash: appDigest.narHash.toString(),
									uploadId: 'upload-fresh',
									r2Key,
									expiresAt: '2026-05-18T12:00:00.000Z'
								}
							]
						})
					);
				},
				async uploadNar(key, body) {
					await collectReadableStream(body);
					uploadedKeys.push(key);
				},
				commit(target) {
					commitAttempts.push(target.uploadId);

					if (target.uploadId === 'reuse-absent') {
						return Promise.reject(
							new UploadVerificationFailedError('reuse-absent', 'absent')
						);
					}

					return Promise.resolve(fallbackCommitResponse());
				},
				applyRoots: unexpectedApplyRootsCall,
				setRoot: (name, body) => Promise.resolve(rootSummary({ name, ...body }))
			} satisfies PushClient,
			nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) }),
			createNarArchive: () => new FakeNarArchive(appDigest),
			compressNar: (nar) => fakeNarUpload(nar, digestForNar(nar))
		});

		// The replacement negotiation requested an upload. The summary must count
		// that final action rather than the original reuse.
		expect({
			negotiations,
			uploadedKeys,
			commitAttempts,
			summary: payloads.at(-1)?.data
		}).toStrictEqual({
			negotiations: 2,
			uploadedKeys: [r2Key],
			commitAttempts: ['reuse-absent', 'upload-fresh'],
			summary: {
				uploadedPaths: 1,
				reusedBlobs: 0,
				skipped: 0,
				uploadedBytes: 14,
				failures: [],
				roots: [
					rootSummary({
						name: `pin:${StorePath.hash(appPath)}`,
						targets: [appPath]
					})
				],
				paths: [
					{
						storePathHash: StorePath.hash(appPath),
						storePath: appPath,
						outcome: 'committed'
					}
				]
			}
		});
	});

	// The server refuses every later request of a push whose cache was removed.
	// In the wait case, the removal arrives before the push records retention.
	it.each([
		{
			phase: 'commit',
			isParked: false,
			expectedEvents: ['negotiate app', 'upload app', 'commit upload-app']
		},
		{
			phase: 'wait',
			isParked: true,
			expectedEvents: [
				'negotiate app',
				'upload app',
				'commit upload-app',
				'negotiate runtime',
				'upload runtime',
				'commit upload-runtime'
			]
		}
	])(
		'stops without negotiating again or writing roots when the cache is removed in the $phase phase',
		async ({ isParked, expectedEvents }) => {
			const events: string[] = [];
			const name = (storePathHash: string): string =>
				storePathHash === StorePath.hash(appPath) ? 'app' : 'runtime';
			const removal = new CacheRemovedError('builds');
			// Attach an assertion at once so the rejection stays handled until the
			// wait phase awaits it.
			const removedVerdict = Promise.reject(removal);
			const removedObserved = expect(removedVerdict).rejects.toBe(removal);

			const push = runPush(publication([appPath, runtimePath]), reporter([]), {
				command: 'cupboard push',
				credential: 'cupboard-login',
				uploadConcurrency: 1,
				client: {
					preview: unexpectedPreviewCall,
					negotiate(body) {
						events.push(
							`negotiate ${body.paths.map((path) => name(path.storePathHash)).join(',')}`
						);

						return Promise.resolve(
							uploadNegotiateResponseSchema.parse({
								uploads: body.paths.map((path) => ({
									action: 'upload',
									storePathHash: path.storePathHash,
									narHash: path.narHash,
									uploadId: `upload-${name(path.storePathHash)}`,
									r2Key: `nar/${name(path.storePathHash)}.nar.zst`,
									expiresAt: '2026-05-18T12:00:00.000Z'
								}))
							})
						);
					},
					async uploadNar(r2Key, body) {
						await collectReadableStream(body);
						events.push(
							`upload ${r2Key === 'nar/app.nar.zst' ? 'app' : 'runtime'}`
						);
					},
					commit(target) {
						events.push(`commit ${target.uploadId}`);
						if (target.uploadId === 'upload-runtime') {
							return Promise.resolve({
								storePathHash: target.storePathHash,
								narHash: target.narHash,
								status: 'committed',
								settled: Promise.resolve()
							});
						}

						if (!isParked) {
							return Promise.reject(removal);
						}

						return Promise.resolve({
							...fallbackCommitResponse(),
							status: 'pending',
							settled: removedVerdict
						});
					},
					applyRoots: unexpectedApplyRootsCall,
					setRoot: (rootName, body) => {
						events.push(`set root ${rootName}`);

						return Promise.resolve(rootSummary({ name: rootName, ...body }));
					}
				} satisfies PushClient,
				nix: nixStore({
					[appPath]: pathInfo(appPath, appDigest, []),
					[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
				}),
				createNarArchive: (storePath) =>
					new FakeNarArchive(storePath === appPath ? appDigest : runtimeDigest),
				compressNar: (nar) => fakeNarUpload(nar, digestForNar(nar))
			});

			await expect(push).rejects.toBe(removal);
			await removedObserved;
			expect(events).toStrictEqual(expectedEvents);
		}
	);

	it('stops when the server refuses the negotiation that follows an absent verdict', async () => {
		const events: string[] = [];
		const removal = new CacheRemovedError('builds');
		let negotiations = 0;

		const push = runPush(publication([appPath]), reporter([]), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: {
				preview: unexpectedPreviewCall,
				negotiate() {
					negotiations += 1;
					events.push(`negotiate ${String(negotiations)}`);
					if (negotiations > 1) {
						return Promise.reject(removal);
					}

					return Promise.resolve(
						uploadNegotiateResponseSchema.parse({
							uploads: [
								{
									action: 'commit',
									storePathHash: StorePath.hash(appPath),
									narHash: appDigest.narHash.toString(),
									uploadId: 'upload-lost'
								}
							]
						})
					);
				},
				uploadNar: unexpectedUploadNarCall,
				commit(target) {
					events.push(`commit ${target.uploadId}`);

					return Promise.resolve({
						...fallbackCommitResponse(),
						status: 'pending',
						settled: Promise.reject(
							new UploadVerificationFailedError(target.uploadId, 'absent')
						)
					});
				},
				applyRoots: unexpectedApplyRootsCall,
				setRoot: (rootName, body) => {
					events.push(`set root ${rootName}`);

					return Promise.resolve(rootSummary({ name: rootName, ...body }));
				}
			} satisfies PushClient,
			nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) }),
			createNarArchive: () => new FakeNarArchive(appDigest),
			compressNar: (nar) => fakeNarUpload(nar, digestForNar(nar))
		});

		await expect(push).rejects.toBe(removal);
		expect(events).toStrictEqual([
			'negotiate 1',
			'commit upload-lost',
			`set root pin:${StorePath.hash(appPath)}`,
			'negotiate 2'
		]);
	});

	it.each(['matching', 'different'] as const)(
		're-negotiates in the wait phase when deferred verification reports the path absent and the cache serves a %s copy',
		async (copy) => {
			const winner = copy === 'matching' ? appDigest : digest(9, 999);
			let negotiations = 0;
			const uploadedKeys: string[] = [];
			const commitAttempts: string[] = [];
			const payloads: ResultPayload[] = [];
			const r2Key = `nar/${appDigest.narHash.toString()}.nar.zst`;

			// The acknowledgement succeeds before `settled` rejects with `absent`, so
			// only the wait phase can recover the path. Attach an assertion immediately
			// to keep the rejection handled until that phase awaits it.
			const absentVerdict = Promise.reject(
				new UploadVerificationFailedError('upload-defer', 'absent')
			);
			const absentObserved = expect(absentVerdict).rejects.toBeInstanceOf(
				UploadVerificationFailedError
			);

			const receipt = await runPush(
				publication([appPath]),
				reporter([], [], payloads),
				{
					command: 'cupboard push',
					credential: 'cupboard-login',
					buildStore: 'auto',
					client: {
						preview: unexpectedPreviewCall,
						negotiate() {
							negotiations += 1;

							// The replacement negotiation finds the path already in the cache,
							// so recovery requires no upload.
							if (negotiations === 1) {
								return Promise.resolve(
									uploadNegotiateResponseSchema.parse({
										uploads: [
											{
												action: 'upload',
												storePathHash: StorePath.hash(appPath),
												narHash: appDigest.narHash.toString(),
												uploadId: 'upload-defer',
												r2Key,
												expiresAt: '2026-05-18T12:00:00.000Z'
											}
										]
									})
								);
							}

							return Promise.resolve(
								uploadNegotiateResponseSchema.parse({
									uploads: [
										{
											action: 'skip',
											storePathHash: StorePath.hash(appPath),
											narHash: winner.narHash.toString()
										}
									]
								})
							);
						},
						async uploadNar(key, body) {
							await collectReadableStream(body);
							uploadedKeys.push(key);
						},
						commit(target) {
							commitAttempts.push(target.uploadId);

							return Promise.resolve({
								storePathHash: StorePath.hash(appPath),
								narHash: appDigest.narHash.value,
								status: 'pending' as const,
								settled: absentVerdict
							});
						},
						applyRoots: unexpectedApplyRootsCall,
						setRoot: (name, body) =>
							Promise.resolve(rootSummary({ name, ...body }))
					} satisfies PushClient,
					nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) }),
					createNarArchive: () => new FakeNarArchive(appDigest),
					compressNar: (nar) => fakeNarUpload(nar, digestForNar(nar))
				}
			);

			// The replacement negotiation found the path in the cache, so the push
			// succeeds without a verification failure.
			expect({
				negotiations,
				uploadedKeys,
				commitAttempts,
				receipt,
				divergence: payloads
					.filter((payload) => payload.kind === 'divergence-summary')
					.map((payload) => payload.data),
				summary: payloads.find((payload) => payload.kind === 'push-summary')
					?.data
			}).toStrictEqual({
				negotiations: 2,
				uploadedKeys: [r2Key],
				commitAttempts: ['upload-defer'],
				receipt: {
					version: 3,
					paths: [appPath],
					subjects:
						copy === 'matching'
							? [
									{
										origin: 'store-held',
										storePath: appPath,
										narHash: appDigest.narHash.digestHex(),
										buildStore: 'auto'
									}
								]
							: [],
					uploaded: []
				},
				divergence:
					copy === 'matching'
						? []
						: [
								{
									diverged: [
										{
											storePath: appPath,
											localNarHash: appDigest.narHash.toString(),
											cacheNarHash: winner.narHash.toString()
										}
									]
								}
							],
				summary: {
					uploadedPaths: 1,
					reusedBlobs: 0,
					skipped: 1,
					uploadedBytes: 14,
					failures: [],
					roots: [
						rootSummary({
							name: `pin:${StorePath.hash(appPath)}`,
							targets: [appPath]
						})
					],
					paths: [
						{
							storePathHash: StorePath.hash(appPath),
							storePath: appPath,
							outcome: 'already-present'
						}
					]
				}
			});
			await absentObserved;
		}
	);

	it('with --dry-run, previews without negotiating, uploading or committing', async () => {
		const results: ResultRow[][] = [];
		const clientCalls: unknown[] = [];
		const previews: UploadPreviewRequestInput[] = [];

		await runPush(publication([appPath]), reporter(results), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			closure: true,
			dryRun: true,
			client: {
				negotiate: unexpectedNegotiateCall,
				preview(body) {
					previews.push(body);

					return Promise.resolve(
						uploadPreviewResponseSchema.parse({
							uploads: [
								{
									action: 'upload',
									storePathHash: StorePath.hash(appPath),
									narHash: appDigest.narHash.toString()
								},
								{
									action: 'skip',
									storePathHash: StorePath.hash(runtimePath),
									narHash: runtimeDigest.narHash.toString()
								}
							]
						})
					);
				},
				uploadNar: () => {
					clientCalls.push({ method: 'uploadNar' });

					return Promise.resolve();
				},
				commit: () => {
					clientCalls.push({ method: 'commit' });

					return Promise.resolve(fallbackCommitResponse());
				},
				applyRoots: unexpectedApplyRootsCall,
				setRoot: () => {
					clientCalls.push({ method: 'setRoot' });

					return Promise.resolve(rootSummary({ name: '', targets: [] }));
				}
			} satisfies PushClient,
			nix: nixStore({
				[appPath]: pathInfo(appPath, appDigest, [runtimePath]),
				[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
			})
		});

		expect({ clientCalls, previews, results }).toStrictEqual({
			clientCalls: [],
			previews: [
				{
					paths: [
						{
							storePathHash: StorePath.hash(appPath),
							storePath: appPath,
							narHash: appDigest.narHash.toString(),
							narSize: 123,
							references: [StorePath.basename(runtimePath)],
							deriver: undefined,
							ca: undefined
						},
						{
							storePathHash: StorePath.hash(runtimePath),
							storePath: runtimePath,
							narHash: runtimeDigest.narHash.toString(),
							narSize: 234,
							references: [],
							deriver: undefined,
							ca: undefined
						}
					]
				}
			],
			results: [
				[
					{ label: 'Would upload', value: '1' },
					{ label: 'Reused stored content', value: '0' },
					{ label: 'Already available', value: '1' },
					{ label: 'Would pin paths', value: '1' },
					{ label: 'Pin expiry', value: 'inherits cache retention' }
				]
			]
		});
	});

	it('with --no-wait, records retention over pending paths without waiting', async () => {
		const results: ResultRow[][] = [];
		const warnings: { label: string; value?: string }[] = [];
		const clientCalls: unknown[] = [];

		await runPush(publication([appPath]), reporter(results, warnings), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			wait: false,
			client: {
				preview: unexpectedPreviewCall,
				negotiate(body) {
					clientCalls.push({
						method: 'negotiate',
						paths: body.paths.map((path) => path.storePath)
					});

					return Promise.resolve(
						uploadNegotiateResponseSchema.parse({
							uploads: [
								{
									action: 'upload',
									storePathHash: StorePath.hash(appPath),
									narHash: appDigest.narHash.toString(),
									uploadId: 'upload-app',
									r2Key: `nar/${appDigest.narHash.toString()}.nar.zst`,
									expiresAt: '2026-05-18T12:00:00.000Z'
								}
							]
						})
					);
				},
				async uploadNar(_r2Key, body) {
					clientCalls.push({ method: 'uploadNar' });
					await collectReadableStream(body);
				},
				commit() {
					clientCalls.push({ method: 'commit' });

					return Promise.resolve({
						storePathHash: StorePath.hash(appPath),
						narHash: appDigest.narHash.value,
						status: 'pending',
						settled: Promise.resolve()
					});
				},
				applyRoots: unexpectedApplyRootsCall,
				setRoot() {
					clientCalls.push({ method: 'setRoot' });

					return Promise.resolve(rootSummary({ name: '', targets: [] }));
				}
			} satisfies PushClient,
			nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) }),
			createNarArchive: () => new FakeNarArchive(appDigest),
			compressNar: (nar) => fakeNarUpload(nar, digestForNar(nar))
		});

		expect({ clientCalls, results, warnings }).toStrictEqual({
			clientCalls: [
				{ method: 'negotiate', paths: [appPath] },
				{ method: 'uploadNar' },
				{ method: 'commit' },
				{ method: 'setRoot' }
			],
			results: [
				[
					{ label: 'Uploaded paths', value: '1' },
					{ label: 'Available paths', value: '0' },
					{ label: 'Waiting for verification', value: '1' },
					{ label: 'Reused stored content', value: '0' },
					{ label: 'Already available', value: '0' },
					{ label: 'Bytes uploaded', value: '14 B' },
					{ label: 'Pinned paths', value: '1' },
					{ label: 'Pin expiry', value: 'permanent' },
					{
						label: StorePath.basename(appPath),
						value:
							'accepted; verification pending; retention grace not reported'
					}
				]
			],
			warnings: []
		});
	});

	it('reports reused blobs separately from freshly uploaded paths', async () => {
		const results: ResultRow[][] = [];
		const clientCalls: unknown[] = [];

		await runPush(publication([appPath]), reporter(results), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: {
				preview: unexpectedPreviewCall,
				negotiate(body) {
					clientCalls.push({
						method: 'negotiate',
						paths: body.paths.map((path) => path.storePath)
					});

					return Promise.resolve(
						uploadNegotiateResponseSchema.parse({
							uploads: [
								{
									action: 'commit',
									storePathHash: StorePath.hash(appPath),
									narHash: appDigest.narHash.toString(),
									uploadId: 'reuse-app'
								}
							]
						})
					);
				},
				uploadNar() {
					clientCalls.push({ method: 'uploadNar' });

					return Promise.resolve();
				},
				commit(target) {
					clientCalls.push({ method: 'commit', uploadId: target.uploadId });

					return Promise.resolve({
						storePathHash: StorePath.hash(appPath),
						narHash: appDigest.narHash.value,
						status: 'committed',
						settled: Promise.resolve()
					});
				},
				applyRoots: unexpectedApplyRootsCall,
				setRoot(name, body) {
					clientCalls.push({ method: 'setRoot', fields: { name, ...body } });

					return Promise.resolve(rootSummary({ name, ...body }));
				}
			} satisfies PushClient,
			nix: nixStore({
				[appPath]: pathInfo(appPath, appDigest, [])
			}),
			createNarArchive: () => new FakeNarArchive(appDigest),
			compressNar(nar) {
				clientCalls.push({ method: 'compressNar' });

				return fakeNarUpload(nar, appDigest);
			}
		});

		expect({ clientCalls, results }).toStrictEqual({
			clientCalls: [
				{ method: 'negotiate', paths: [appPath] },
				{ method: 'commit', uploadId: 'reuse-app' },
				{
					method: 'setRoot',
					fields: {
						name: `pin:${StorePath.hash(appPath)}`,
						retention: { kind: 'inherit' },
						targets: [appPath]
					}
				}
			],
			results: [
				[
					{ label: 'Uploaded paths', value: '0' },
					{ label: 'Available paths', value: '1' },
					{ label: 'Reused stored content', value: '1' },
					{ label: 'Already available', value: '0' },
					{ label: 'Bytes uploaded', value: '0 B' },
					{ label: 'Pinned paths', value: '1' },
					{ label: 'Pin expiry', value: 'permanent' }
				]
			]
		});
	});

	it('attaches attestation bundles to the matching pushed closure path', async () => {
		const roots: SetRootCall[] = [];
		const negotiations: Omit<AttestationNegotiateRequestInput, 'pushId'>[] = [];
		const uploaded: {
			readonly r2Key: string;
			readonly body: Uint8Array;
		}[] = [];
		const attached: string[] = [];
		const readBundles: string[] = [];
		const clientCalls: unknown[] = [];
		const results: ResultRow[][] = [];
		const bundle = sigstoreBundleBytes(
			bundleSubject(appPath, appDigest.narHash)
		);
		const bundleDigest = sha256Hex(bundle);

		await runPush(publication([appPath]), reporter(results), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: {
				...skipClient(roots, clientCalls),
				negotiateAttestations(body) {
					negotiations.push(body);

					return Promise.resolve({
						bundles: [
							{
								action: 'upload',
								storePathHash: StorePath.hash(appPath),
								digest: bundleDigest,
								uploadId: 'attestation-app',
								r2Key: 'staging/attestations/attestation-app',
								expiresAt: '2026-05-18T12:00:00.000Z'
							}
						]
					});
				},
				async uploadNar(r2Key, body) {
					uploaded.push({ r2Key, body: await collectReadableStream(body) });
				},
				attachAttestation(uploadId) {
					attached.push(uploadId);

					return Promise.resolve({
						storePathHash: StorePath.hash(appPath),
						digest: bundleDigest,
						predicateType: 'https://slsa.dev/provenance/v1',
						status: 'attached'
					});
				}
			} satisfies PushClient,
			attestations: [{ path: 'app.sigstore.json' }],
			readAttestationBundle(path) {
				readBundles.push(path);

				return Promise.resolve(bundle);
			},
			nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
		});

		expect(negotiations).toStrictEqual([
			{
				bundles: [
					{
						storePathHash: StorePath.hash(appPath),
						digest: bundleDigest
					}
				]
			}
		]);
		expect(readBundles).toStrictEqual(['app.sigstore.json']);
		expect({ clientCalls, roots }).toStrictEqual({
			clientCalls: [
				{ method: 'negotiate', paths: [appPath] },
				{
					method: 'setRoot',
					fields: {
						name: `pin:${StorePath.hash(appPath)}`,
						retention: { kind: 'inherit' },
						targets: [appPath]
					}
				}
			],
			roots: [
				{
					fields: {
						name: `pin:${StorePath.hash(appPath)}`,
						retention: { kind: 'inherit' },
						targets: [appPath]
					}
				}
			]
		});
		expect(uploaded).toStrictEqual([
			{
				r2Key: 'staging/attestations/attestation-app',
				body: Buffer.from(bundle)
			}
		]);
		expect(attached).toStrictEqual(['attestation-app']);
		expect(results).toStrictEqual([
			[
				{ label: 'Uploaded paths', value: '0' },
				{ label: 'Available paths', value: '1' },
				{ label: 'Reused stored content', value: '0' },
				{ label: 'Already available', value: '1' },
				{ label: 'Bytes uploaded', value: '0 B' },
				{
					label: 'Attestations',
					value: '1 attached, 0 already attached, 0 awaiting verification'
				},
				{
					label: 'Attestation upload',
					value: formatBytes(bundle.byteLength)
				},
				{ label: 'Pinned paths', value: '1' },
				{ label: 'Pin expiry', value: 'permanent' }
			]
		]);
	});

	it('attaches a deferred path’s attestation only after committing and waiting', async () => {
		// The server accepts an attestation only after verification has materialised
		// the narinfo row. Assert that attachment follows both the root update and
		// the wait.
		const events: string[] = [];
		const appHash = StorePath.hash(appPath);
		const bundle = sigstoreBundleBytes(
			bundleSubject(appPath, appDigest.narHash)
		);
		const bundleDigest = sha256Hex(bundle);

		await runPush(publication([appPath]), reporter([]), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: {
				preview: unexpectedPreviewCall,
				...deferredUpload([]),
				commit() {
					return Promise.resolve({
						storePathHash: appHash,
						narHash: appDigest.narHash.value,
						status: 'pending' as const,
						settled: Promise.resolve()
					});
				},
				applyRoots: unexpectedApplyRootsCall,
				setRoot: (name, body) => {
					events.push('setRoot');

					return Promise.resolve(rootSummary({ name, ...body }));
				},
				negotiateAttestations() {
					return Promise.resolve({
						bundles: [
							{
								action: 'upload',
								storePathHash: appHash,
								digest: bundleDigest,
								uploadId: 'attestation-app',
								r2Key: 'staging/attestations/attestation-app',
								expiresAt: '2026-05-18T12:00:00.000Z'
							}
						]
					});
				},
				attachAttestation(uploadId) {
					events.push(`attach:${uploadId}`);

					return Promise.resolve({
						storePathHash: appHash,
						digest: bundleDigest,
						predicateType: 'https://slsa.dev/provenance/v1',
						status: 'attached'
					});
				}
			} satisfies PushClient,
			attestations: [{ path: 'app.sigstore.json' }],
			readAttestationBundle: () => Promise.resolve(bundle),
			nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) }),
			createNarArchive: () => new FakeNarArchive(appDigest),
			compressNar: (nar) => fakeNarUpload(nar, digestForNar(nar))
		});

		expect(events).toStrictEqual(['setRoot', 'attach:attestation-app']);
	});

	it('attaches a multi-subject bundle to every matching closure path', async () => {
		const roots: SetRootCall[] = [];
		const negotiations: unknown[] = [];
		const uploaded: {
			readonly r2Key: string;
			readonly body: Uint8Array;
		}[] = [];
		const attached: unknown[] = [];
		const clientCalls: unknown[] = [];
		const results: ResultRow[][] = [];
		const bundle = sigstoreBundleBytes(
			bundleSubject(appPath, appDigest.narHash),
			bundleSubject(runtimePath, runtimeDigest.narHash)
		);
		const bundleDigest = sha256Hex(bundle);

		await runPush(publication([appPath]), reporter(results), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			closure: true,
			client: {
				...skipClient(roots, clientCalls),
				negotiateAttestations() {
					throw new Error('Expected bundle negotiation');
				},
				attachAttestation() {
					throw new Error('Expected paged attachment');
				},
				negotiateAttestationBundles(body) {
					negotiations.push(body);
					return Promise.resolve({
						bundles: [
							{
								action: 'upload',
								digest: bundleDigest,
								uploadId: 'attestation-build',
								r2Key: 'staging/attestations/attestation-build',
								expiresAt: '2099-01-01T00:00:00.000Z'
							}
						]
					});
				},
				async uploadNar(r2Key, body) {
					uploaded.push({ r2Key, body: await collectReadableStream(body) });
				},
				attachAttestationPaths(uploadId, body) {
					attached.push({ uploadId, ...body });
					return Promise.resolve({
						expiresAt: '2099-01-01T00:00:00.000Z',
						paths: body.storePathHashes.map((storePathHash) => ({
							storePathHash,
							digest: bundleDigest,
							predicateType: 'https://slsa.dev/provenance/v1',
							status: 'attached'
						}))
					});
				}
			} satisfies PushClient,
			attestations: [{ path: 'build.sigstore.json' }],
			readAttestationBundle: () => Promise.resolve(bundle),
			nix: nixStore({
				[appPath]: pathInfo(appPath, appDigest, [runtimePath]),
				[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
			})
		});

		expect({ negotiations, attached, uploaded }).toStrictEqual({
			negotiations: [{ bundles: [{ digest: bundleDigest }] }],
			attached: [
				{
					uploadId: 'attestation-build',
					storePathHashes: [
						StorePath.hash(appPath),
						StorePath.hash(runtimePath)
					]
				}
			],
			uploaded: [
				{
					r2Key: 'staging/attestations/attestation-build',
					body: Buffer.from(bundle)
				}
			]
		});
		expect(results).toStrictEqual([
			[
				{ label: 'Uploaded paths', value: '0' },
				{ label: 'Available paths', value: '2' },
				{ label: 'Reused stored content', value: '0' },
				{ label: 'Already available', value: '2' },
				{ label: 'Bytes uploaded', value: '0 B' },
				{
					label: 'Attestations',
					value: '2 attached, 0 already attached, 0 awaiting verification'
				},
				{
					label: 'Attestation upload',
					value: formatBytes(bundle.byteLength)
				},
				{ label: 'Pinned paths', value: '1' },
				{ label: 'Pin expiry', value: 'permanent' }
			]
		]);
	});

	it('skips attestation work when attachment is disabled', async () => {
		const roots: SetRootCall[] = [];
		const results: ResultRow[][] = [];
		const clientCalls: unknown[] = [];

		await runPush(publication([appPath]), reporter(results), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: skipClient(roots, clientCalls),
			attest: false,
			attestations: [{ path: 'app.sigstore.json' }],
			nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
		});

		expect({ clientCalls, results }).toStrictEqual({
			clientCalls: [
				{ method: 'negotiate', paths: [appPath] },
				{
					method: 'setRoot',
					fields: {
						name: `pin:${StorePath.hash(appPath)}`,
						retention: { kind: 'inherit' },
						targets: [appPath]
					}
				}
			],
			results: [
				[
					{ label: 'Uploaded paths', value: '0' },
					{ label: 'Available paths', value: '1' },
					{ label: 'Reused stored content', value: '0' },
					{ label: 'Already available', value: '1' },
					{ label: 'Bytes uploaded', value: '0 B' },
					{ label: 'Pinned paths', value: '1' },
					{ label: 'Pin expiry', value: 'permanent' }
				]
			]
		});
	});

	it('rejects an attestation bundle whose subject is outside the closure', async () => {
		const otherDigest = digest(9, 999);
		const bundle = sigstoreBundleBytes({
			name: 'outside-closure',
			digest: narDigestHex(otherDigest.narHash)
		});
		const clientCalls: unknown[] = [];
		const readBundles: string[] = [];

		const outcome = await (async () => {
			try {
				await runPush(publication([appPath]), reporter([]), {
					command: 'cupboard push',
					credential: 'cupboard-login',
					client: skipClient([], clientCalls),
					attestations: [{ path: 'other.sigstore.json' }],
					readAttestationBundle(path) {
						readBundles.push(path);

						return Promise.resolve(bundle);
					},
					nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
				});
				return { pushed: true };
			} catch (error_: unknown) {
				const error = z
					.instanceof(AttestationSubjectNotPushedError)
					.parse(error_);

				return {
					error: {
						name: error.name,
						path: error.path,
						subjectDigests: error.subjectDigests
					}
				};
			}
		})();

		// The pushed path is valid and retained; attestations attach after the wait,
		// so a bad bundle rejects only after retention is recorded.
		expect({ outcome, clientCalls, readBundles }).toStrictEqual({
			outcome: {
				error: {
					name: AttestationSubjectNotPushedError.name,
					path: 'other.sigstore.json',
					subjectDigests: [narDigestHex(otherDigest.narHash)]
				}
			},
			clientCalls: [
				{ method: 'negotiate', paths: [appPath] },
				{
					method: 'setRoot',
					fields: {
						name: `pin:${StorePath.hash(appPath)}`,
						retention: { kind: 'inherit' },
						targets: [appPath]
					}
				}
			],
			readBundles: ['other.sigstore.json']
		});
	});

	it.each(['summary', 'details', 'debug'] as const)(
		'describes different cached contents in %s presentation',
		async (presentation) => {
			const cacheDigest = digest(9, 999);
			const warnings: { label: string; value?: string }[] = [];
			const results: ResultRow[][] = [];
			const clientCalls: unknown[] = [];
			const humanWarnings: string[] = [];
			const payloads: ResultPayload[] = [];
			const baseReporter = reporter(results, warnings, payloads);
			const output: Reporter = {
				...baseReporter,
				presentation,
				warn(label, options) {
					baseReporter.warn(label, options);
					humanWarnings.push(options?.humanMessage ?? '');
				}
			};

			await runPush(publication([appPath]), output, {
				command: 'cupboard push',
				credential: 'cupboard-login',
				client: divergentSkipClient(
					cacheDigest.narHash.toString(),
					[],
					clientCalls
				),
				nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
			});

			const checksums = `${StorePath.basename(appPath)} (local ${appDigest.narHash.toString()}, cache ${cacheDigest.narHash.toString()})`;

			expect({
				clientCalls,
				warnings,
				humanWarnings,
				divergence: payloads
					.filter((payload) => payload.kind === 'divergence-summary')
					.map((payload) => payload.data)
			}).toStrictEqual({
				clientCalls: [
					{ method: 'negotiate', paths: [appPath] },
					{
						method: 'setRoot',
						fields: {
							name: `pin:${StorePath.hash(appPath)}`,
							retention: { kind: 'inherit' },
							targets: [appPath]
						}
					}
				],
				humanWarnings: [
					presentation === 'debug'
						? `The cache already serves different contents for these paths and keeps its own copies: ${checksums}. Check the builds for reproducibility.`
						: `The cache already serves different contents for these paths and keeps its own copies: ${StorePath.basename(appPath)}. Check the builds for reproducibility. Use --debug to compare the checksums.`
				],
				warnings: [{ label: 'diverged', value: checksums }],
				divergence: [
					{
						diverged: [
							{
								storePath: appPath,
								localNarHash: appDigest.narHash.toString(),
								cacheNarHash: cacheDigest.narHash.toString()
							}
						]
					}
				]
			});
		}
	);

	it.each(['skip', 'commit'] as const)(
		'refuses a path whose cached contents differ after its %s as a verification failure',
		async (decision) => {
			const other = digest(9, 999).narHash;
			let error: unknown;

			try {
				await runPush(publication([appPath]), reporter([]), {
					command: 'cupboard build-push',
					credential: 'cupboard-login',
					retain: false,
					nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) }),
					refuseDivergence: () => true,
					client:
						decision === 'skip'
							? divergentSkipClient(other.toString(), [], [])
							: {
									...divergentSkipClient(appDigest.narHash.toString(), [], []),
									publicationFor: () => publicationUpload(),
									commit: () =>
										Promise.resolve({
											...fallbackCommitResponse(),
											narHash: other.value,
											status: 'already-present'
										})
								}
				});
			} catch (error_) {
				error = error_;
			}

			expect(
				error instanceof PushIncompleteError ? error.push.failures : error
			).toStrictEqual([
				{
					path: StorePath.basename(appPath),
					stage: 'verify',
					verdict: 'failed'
				}
			]);
		}
	);

	it('rejects attaching an attestation for a path whose cached NAR differs', async () => {
		const cacheDigest = digest(9, 999);
		const bundle = sigstoreBundleBytes(
			bundleSubject(appPath, appDigest.narHash)
		);
		const clientCalls: unknown[] = [];
		const attestationNegotiations: unknown[] = [];

		const outcome = await (async () => {
			try {
				await runPush(publication([appPath]), reporter([]), {
					command: 'cupboard push',
					credential: 'cupboard-login',
					client: {
						...divergentSkipClient(
							cacheDigest.narHash.toString(),
							[],
							clientCalls
						),
						negotiateAttestations(body) {
							attestationNegotiations.push(body);

							return Promise.resolve({ bundles: [] });
						}
					},
					attestations: [{ path: 'app.sigstore.json' }],
					readAttestationBundle: () => Promise.resolve(bundle),
					nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
				});
				return { pushed: true };
			} catch (error_: unknown) {
				const error = z.instanceof(AttestationDivergedPathError).parse(error_);

				return {
					error: {
						name: error.name,
						storePath: error.storePath,
						localNarHash: error.localNarHash,
						cacheNarHash: error.cacheNarHash
					}
				};
			}
		})();

		// The bundle describes the local bytes, which the cache does not hold, so
		// the attach can never succeed: fail before any attestation negotiation.
		expect({ outcome, attestationNegotiations }).toStrictEqual({
			outcome: {
				error: {
					name: AttestationDivergedPathError.name,
					storePath: appPath,
					localNarHash: appDigest.narHash.toString(),
					cacheNarHash: cacheDigest.narHash.toString()
				}
			},
			attestationNegotiations: []
		});
	});

	it('compresses and hashes uploaded NARs in a single pass', async () => {
		const archives: FakeNarArchive[] = [];

		await runPush(publication([appPath]), reporter([]), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: {
				preview: unexpectedPreviewCall,
				negotiate: () =>
					Promise.resolve(
						uploadNegotiateResponseSchema.parse({
							uploads: [
								{
									action: 'upload',
									storePathHash: StorePath.hash(appPath),
									narHash: appDigest.narHash.toString(),
									uploadId: 'upload-app',
									r2Key: `nar/${appDigest.narHash.toString()}.nar.zst`,
									expiresAt: '2026-05-18T12:00:00.000Z'
								}
							]
						})
					),
				uploadNar: async (_r2Key, body) => {
					await collectReadableStream(body);
				},
				commit: () =>
					Promise.resolve({
						storePathHash: StorePath.hash(appPath),
						narHash: appDigest.narHash.value,
						status: 'committed',
						settled: Promise.resolve()
					}),
				applyRoots: unexpectedApplyRootsCall,
				setRoot: (name, body) => Promise.resolve(rootSummary({ name, ...body }))
			} satisfies PushClient,
			nix: nixStore({
				[appPath]: pathInfo(appPath, appDigest, [])
			}),
			createNarArchive: () => {
				const archive = new FakeNarArchive(appDigest);
				archives.push(archive);

				return archive;
			},
			compressNar: (nar) => fakeNarUpload(nar, appDigest)
		});

		expect(archives.map((archive) => archive.iterations)).toStrictEqual([1]);
	});

	it('records mismatched computed NAR metadata as a push failure', async () => {
		const clientCalls: unknown[] = [];
		const warnings: { label: string; value?: string }[] = [];
		const expectedPathInfo = pathInfo(appPath, appDigest, []);
		const actualDigest = digest(8, 999);
		const mismatch = new PushNarMetadataMismatchError(
			appPath,
			expectedPathInfo.narHash.toString(),
			actualDigest.narHash.toString(),
			expectedPathInfo.narSize,
			actualDigest.narSize
		);

		const options = {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: {
				preview: unexpectedPreviewCall,
				negotiate(body) {
					clientCalls.push({
						method: 'negotiate',
						paths: body.paths.map((path) => path.storePath)
					});

					return Promise.resolve(
						uploadNegotiateResponseSchema.parse({
							uploads: [
								{
									action: 'upload',
									storePathHash: StorePath.hash(appPath),
									narHash: appDigest.narHash.toString(),
									uploadId: 'upload-app',
									r2Key: `nar/${appDigest.narHash.toString()}.nar.zst`,
									expiresAt: '2026-05-18T12:00:00.000Z'
								}
							]
						})
					);
				},
				async uploadNar(_r2Key, body) {
					clientCalls.push({ method: 'uploadNar' });
					await collectReadableStream(body);
				},
				commit() {
					clientCalls.push({ method: 'commit' });

					return Promise.resolve(fallbackCommitResponse());
				},
				applyRoots: unexpectedApplyRootsCall,
				setRoot() {
					clientCalls.push({ method: 'setRoot' });

					return Promise.resolve(rootSummary({ name: '', targets: [] }));
				}
			} satisfies PushClient,
			nix: nixStore({
				[appPath]: expectedPathInfo
			}),
			createNarArchive: () => new FakeNarArchive(actualDigest),
			compressNar: (nar) => fakeNarUpload(nar, actualDigest)
		} satisfies PushDependencies;
		const outcome = await (async () => {
			try {
				await runPush(publication([appPath]), reporter([], warnings), options);
				return { pushed: true };
			} catch (error_: unknown) {
				expect(error_).toBeInstanceOf(PushIncompleteError);

				if (error_ instanceof PushIncompleteError) {
					return {
						error: {
							name: error_.name,
							failedPaths: error_.failedPaths
						}
					};
				}

				return { pushed: true };
			}
		})();

		expect({ outcome, clientCalls, warnings }).toStrictEqual({
			outcome: {
				error: {
					name: PushIncompleteError.name,
					failedPaths: [StorePath.basename(appPath)]
				}
			},
			clientCalls: [
				{ method: 'negotiate', paths: [appPath] },
				{ method: 'uploadNar' }
			],
			warnings: [
				{
					label: 'upload failed',
					value: `${StorePath.basename(appPath)}: ${mismatch.message}`
				},
				{
					label: 'incomplete',
					value:
						'1 path(s) could not be published, so retention was not recorded.'
				}
			]
		});
	});

	it.each([
		{
			name: 'a 503 upload response',
			failures: { app: { stage: 'upload', error: http(503) } },
			failed: [failedPath('app', 'upload')],
			expected: transientExitCode
		},
		{
			name: 'a rate-limited admin response',
			failures: {
				app: {
					stage: 'upload',
					error: new ORPCError('TOO_MANY_REQUESTS', { status: 429 })
				}
			},
			failed: [failedPath('app', 'upload')],
			expected: transientExitCode
		},
		{
			name: 'a quota refusal from the admin API',
			failures: {
				app: {
					stage: 'upload',
					error: new ORPCError('INSUFFICIENT_STORAGE', { status: 507 })
				}
			},
			failed: [failedPath('app', 'upload')],
			expected: genericExitCode
		},
		{
			name: 'a rejected session',
			failures: { app: { stage: 'upload', error: http(401) } },
			failed: [failedPath('app', 'upload')],
			expected: authExitCode
		},
		{
			name: 'an unclassified upload failure',
			failures: { app: { stage: 'upload', error: new Error('lost') } },
			failed: [failedPath('app', 'upload')],
			expected: genericExitCode
		},
		{
			name: 'a target missing from the local store',
			failures: { runtime: { stage: 'resolve' } },
			failed: [failedPath('runtime', 'resolve')],
			expected: genericExitCode
		},
		{
			name: 'a 503 commit',
			failures: { app: { stage: 'commit', error: http(503) } },
			failed: [failedPath('app', 'commit')],
			expected: transientExitCode
		},
		{
			name: 'a 507 commit',
			failures: {
				app: { stage: 'commit', error: new QuotaExceededError('over quota') }
			},
			failed: [failedPath('app', 'commit')],
			expected: genericExitCode
		},
		{
			name: 'a 503 deferred verification',
			failures: { app: { stage: 'verify', error: http(503) } },
			failed: [unverifiedPath('app', 'pending')],
			expected: transientExitCode
		},
		{
			name: 'an upload that the server rejected during verification',
			failures: {
				app: {
					stage: 'verify',
					error: new UploadVerificationFailedError('upload-app', 'mismatch')
				}
			},
			failed: [unverifiedPath('app', 'failed')],
			expected: genericExitCode
		},
		{
			name: 'a transient upload failure and a rejected commit',
			failures: {
				app: { stage: 'upload', error: http(503) },
				runtime: { stage: 'commit', error: http(401) }
			},
			failed: [failedPath('app', 'upload'), failedPath('runtime', 'commit')],
			expected: authExitCode
		},
		{
			name: 'a transient upload failure and a quota refusal',
			failures: {
				runtime: { stage: 'upload', error: http(503) },
				app: { stage: 'commit', error: new QuotaExceededError('over quota') }
			},
			failed: [failedPath('app', 'commit'), failedPath('runtime', 'upload')],
			expected: transientExitCode
		}
	] satisfies readonly {
		name: string;
		failures: PathFailures;
		failed: readonly FailedPushPath[];
		expected: IncompletePushExitStatus;
	}[])(
		'gives PushIncompleteError exit status $expected when $name leaves a push incomplete',
		async ({ failures, failed, expected }) => {
			expect(await incompletePush(failures)).toStrictEqual(
				new PushIncompleteError({
					failures: failed,
					exitStatus: expected,
					command: 'cupboard push',
					credential: 'cupboard-login',
					recordsRetention: true
				})
			);
		}
	);

	it('omits retry advice from the incomplete warning', async () => {
		const warnings: { label: string; value?: string }[] = [];

		const outcome = await incompletePush(
			{
				app: { stage: 'upload', error: http(503) },
				runtime: { stage: 'verify', error: http(401) }
			},
			warnings
		);

		expect({
			incomplete: warnings.filter((warning) => warning.label === 'incomplete'),
			outcome
		}).toStrictEqual({
			incomplete: [
				{
					label: 'incomplete',
					value:
						'1 path(s) could not be published, so retention was not recorded.'
				}
			],
			outcome: new PushIncompleteError({
				failures: [
					failedPath('app', 'upload'),
					unverifiedPath('runtime', 'pending')
				],
				exitStatus: authExitCode,
				command: 'cupboard push',
				credential: 'cupboard-login',
				recordsRetention: true
			})
		});
	});

	it('leaves retention out of the warning and the error when the push has none to record', async () => {
		const warnings: { label: string; value?: string }[] = [];

		const outcome = await incompletePush(
			{ app: { stage: 'upload', error: http(503) } },
			warnings,
			false
		);

		expect({
			incomplete: warnings.filter((warning) => warning.label === 'incomplete'),
			outcome
		}).toStrictEqual({
			incomplete: [
				{ label: 'incomplete', value: '1 path(s) could not be published.' }
			],
			outcome: new PushIncompleteError({
				failures: [failedPath('app', 'upload')],
				exitStatus: transientExitCode,
				command: 'cupboard push',
				credential: 'cupboard-login',
				recordsRetention: false
			})
		});
	});

	it('does not report the per-path failure as the cause of an incomplete push', async () => {
		const events: string[] = [];
		const stream = new Writable({
			write(chunk: Buffer, _encoding, callback) {
				events.push(chunk.toString());
				callback();
			}
		});
		const failure = await incompletePush({
			app: { stage: 'upload', error: http(503) }
		});

		const anyMessage: unknown = expect.any(String);

		createReporter({ stream, out: stream }).error(failure);

		expect(events.map((event): unknown => JSON.parse(event))).toStrictEqual([
			{ event: 'error', name: 'PushIncompleteError', message: anyMessage }
		]);
	});

	it('sets a named retention root to the pushed paths with --root', async () => {
		const roots: SetRootCall[] = [];
		const clientCalls: unknown[] = [];
		const results: ResultRow[][] = [];

		await runPush(publication([appPath]), reporter(results), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: skipClient(roots, clientCalls),
			root: rootName('main'),
			nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
		});

		expect({ clientCalls, roots, results }).toStrictEqual({
			clientCalls: [
				{ method: 'negotiate', paths: [appPath] },
				{
					method: 'setRoot',
					fields: {
						name: 'main',
						retention: { kind: 'inherit' },
						targets: [appPath]
					}
				}
			],
			roots: [
				{
					fields: {
						name: 'main',
						retention: { kind: 'inherit' },
						targets: [appPath]
					}
				}
			],
			results: [
				[
					{ label: 'Uploaded paths', value: '0' },
					{ label: 'Available paths', value: '1' },
					{ label: 'Reused stored content', value: '0' },
					{ label: 'Already available', value: '1' },
					{ label: 'Bytes uploaded', value: '0 B' },
					{ label: 'Root', value: 'main' },
					{ label: 'Root expiry', value: 'permanent' }
				]
			]
		});
	});

	it('replaces a named root with an empty target list', async () => {
		const roots: SetRootCall[] = [];
		const clientCalls: unknown[] = [];

		await runPush(publication([]), reporter([]), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: skipClient(roots, clientCalls),
			root: rootName('main')
		});

		expect({ clientCalls, roots }).toStrictEqual({
			clientCalls: [
				{
					method: 'setRoot',
					fields: { name: 'main', retention: { kind: 'inherit' }, targets: [] }
				}
			],
			roots: [
				{
					fields: { name: 'main', retention: { kind: 'inherit' }, targets: [] }
				}
			]
		});
	});

	it('sets the roots of a roots file through one batched request', async () => {
		const clientCalls: unknown[] = [];
		const results: ResultRow[][] = [];
		const batches: RootBatchBody[] = [];

		await runPush(publication([appPath, runtimePath]), reporter(results), {
			command: 'cupboard push',
			credential: 'github-oidc',
			client: {
				...skipClient([], clientCalls),
				applyRoots(body) {
					batches.push(body);

					return Promise.resolve(
						rootBatchResponseSchema.parse({
							roots: body.roots.map((entry) => ({
								name: entry.name,
								status: 'retained' as const,
								root: rootSummary(entry)
							}))
						})
					);
				}
			},
			roots: [
				{
					action: 'set',
					name: rootName('github:acme/app/main/app'),
					targets: [appPath]
				},
				{
					action: 'set',
					name: rootName('github:acme/app/main/upstream'),
					targets: []
				},
				{ action: 'unchanged', name: rootName('github:acme/app/main/tool') }
			],
			retention: { kind: 'permanent' },
			nix: nixStore({
				[appPath]: pathInfo(appPath, appDigest, []),
				[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
			})
		});

		expect({ clientCalls, batches, results }).toStrictEqual({
			clientCalls: [{ method: 'negotiate', paths: [appPath, runtimePath] }],
			batches: [
				{
					roots: [
						{
							action: 'set',
							name: 'github:acme/app/main/app',
							targets: [appPath],
							retention: { kind: 'permanent' }
						},
						{
							action: 'set',
							name: 'github:acme/app/main/upstream',
							targets: [],
							retention: { kind: 'permanent' }
						}
					]
				}
			],
			results: [
				[
					{ label: 'Uploaded paths', value: '0' },
					{ label: 'Available paths', value: '2' },
					{ label: 'Reused stored content', value: '0' },
					{ label: 'Already available', value: '2' },
					{ label: 'Bytes uploaded', value: '0 B' },
					{ label: 'Roots', value: '2' },
					{ label: 'Unchanged roots', value: '1' },
					{
						label: StorePath.basename(appPath),
						value: 'available; root github:acme/app/main/app, permanent'
					},
					{
						label: StorePath.basename(runtimePath),
						value: 'available; retention grace not reported'
					}
				]
			]
		});
	});

	it('sets each root of a roots file separately when the server has no batched root update', async () => {
		const roots: SetRootCall[] = [];
		const clientCalls: unknown[] = [];
		const results: ResultRow[][] = [];

		await runPush(publication([appPath]), reporter(results), {
			command: 'cupboard push',
			credential: 'github-oidc',
			client: {
				...skipClient(roots, clientCalls),
				applyRoots: () =>
					Promise.reject(
						new ORPCError('NOT_FOUND', {
							status: 404,
							data: { status: 404, headers: {}, body: 'Not found\n' }
						})
					)
			},
			roots: [
				{
					action: 'set',
					name: rootName('github:acme/app/main/app'),
					targets: [appPath]
				},
				{
					action: 'set',
					name: rootName('github:acme/app/main/upstream'),
					targets: []
				}
			],
			retention: { kind: 'permanent' },
			nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
		});

		expect({ roots, results }).toStrictEqual({
			roots: [
				{
					fields: {
						name: 'github:acme/app/main/app',
						targets: [appPath],
						retention: { kind: 'permanent' }
					}
				},
				{
					fields: {
						name: 'github:acme/app/main/upstream',
						targets: [],
						retention: { kind: 'permanent' }
					}
				}
			],
			results: [
				[
					{ label: 'Uploaded paths', value: '0' },
					{ label: 'Available paths', value: '1' },
					{ label: 'Reused stored content', value: '0' },
					{ label: 'Already available', value: '1' },
					{ label: 'Bytes uploaded', value: '0 B' },
					{ label: 'Roots', value: '2' }
				]
			]
		});
	});

	it('warns about the targets that no root of a roots file retains', async () => {
		const warns: { label: string; value?: string }[] = [];

		await runPush(publication([appPath, runtimePath]), reporter([], warns), {
			command: 'cupboard push',
			credential: 'github-oidc',
			client: {
				...skipClient([], []),
				applyRoots: (body) =>
					Promise.resolve(
						rootBatchResponseSchema.parse({
							roots: body.roots.map((entry) => ({
								name: entry.name,
								status: 'retained',
								root: rootSummary(entry)
							}))
						})
					)
			},
			roots: [
				{
					action: 'set',
					name: rootName('github:acme/app/main/app'),
					targets: [appPath]
				},
				{ action: 'unchanged', name: rootName('github:acme/app/main/runtime') }
			],
			nix: nixStore({
				[appPath]: pathInfo(appPath, appDigest, []),
				[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
			})
		});

		expect(warns).toStrictEqual([
			{
				label: 'unretained',
				value:
					'the cache did not report retention grace; this push sets no retention root for these paths, so unless an existing root keeps them, the next collection can remove them'
			}
		]);
	});

	it('passes a typed 409 from a separate root update through unchanged', async () => {
		const refusal = new ORPCError('CACHE_RETENTION_MIGRATION_PENDING', {
			status: 409,
			defined: true
		});
		let failure: unknown;

		try {
			await runPush(publication([]), reporter([]), {
				command: 'cupboard push',
				credential: 'github-oidc',
				client: {
					...skipClient([], []),
					applyRoots: () =>
						Promise.reject(
							new ORPCError('NOT_FOUND', {
								status: 404,
								data: { status: 404, headers: {}, body: 'Not found\n' }
							})
						),
					setRoot: () => Promise.reject(refusal)
				},
				roots: [
					{
						action: 'set',
						name: rootName('github:acme/app/main/app'),
						targets: [appPath]
					}
				]
			});
		} catch (error) {
			failure = error;
		}

		expect(failure).toBe(refusal);
	});

	it('previews the targets that no root of a roots file retains', async () => {
		const results: ResultRow[][] = [];
		const warns: { label: string; value?: string }[] = [];

		await runPush(
			publication([appPath, runtimePath]),
			reporter(results, warns),
			{
				command: 'cupboard push',
				credential: 'github-oidc',
				dryRun: true,
				client: {
					...skipClient([], []),
					preview: (body) =>
						Promise.resolve(
							uploadPreviewResponseSchema.parse({
								uploads: body.paths.map((path) => ({
									action: 'skip',
									storePathHash: path.storePathHash,
									narHash: path.narHash
								}))
							})
						)
				},
				roots: [
					{
						action: 'set',
						name: rootName('github:acme/app/main/app'),
						targets: [appPath]
					},
					{
						action: 'unchanged',
						name: rootName('github:acme/app/main/runtime')
					}
				],
				retention: {
					kind: 'duration',
					seconds: ttlSecondsSchema.parse(604_800)
				},
				nix: nixStore({
					[appPath]: pathInfo(appPath, appDigest, []),
					[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
				})
			}
		);

		expect({ results, warns }).toStrictEqual({
			results: [
				[
					{ label: 'Would upload', value: '0' },
					{ label: 'Reused stored content', value: '0' },
					{ label: 'Already available', value: '2' },
					{ label: 'Would set roots', value: '1' },
					{ label: 'Root expiry', value: 'expires after 604,800s' },
					{
						label: StorePath.basename(appPath),
						value: 'retention grace not reported'
					},
					{
						label: StorePath.basename(runtimePath),
						value: 'retention grace not reported'
					}
				]
			],
			warns: [
				{
					label: 'unretained',
					value:
						'the cache did not report retention grace; this push sets no retention root for these paths, so unless an existing root keeps them, the next collection can remove them'
				}
			]
		});
	});

	it('lists every target of a preview, even after the first 20 paths', async () => {
		const results: ResultRow[][] = [];
		const appTargets = Array.from({ length: 21 }, (_, index) =>
			storePathSchema.parse(
				`/nix/store/${String(index).padStart(32, '0')}-path-${String(index)}`
			)
		);
		const store = nixStore({
			[runtimePath]: pathInfo(runtimePath, runtimeDigest, []),
			...Object.fromEntries(
				appTargets.map((storePath) => [
					storePath,
					pathInfo(storePath, appDigest, [])
				])
			)
		});

		await runPush(
			publication([...appTargets, runtimePath]),
			reporter(results, []),
			{
				command: 'cupboard push',
				credential: 'github-oidc',
				dryRun: true,
				client: {
					...skipClient([], []),
					preview: (body) =>
						Promise.resolve(
							uploadPreviewResponseSchema.parse({
								uploads: body.paths.map((path) => ({
									action: 'skip',
									storePathHash: path.storePathHash,
									narHash: path.narHash
								}))
							})
						)
				},
				roots: [
					{
						action: 'set',
						name: rootName('github:acme/app/main/app'),
						targets: appTargets
					},
					{
						action: 'unchanged',
						name: rootName('github:acme/app/main/runtime')
					}
				],
				nix: store
			}
		);

		expect(results.at(-1)?.slice(5)).toStrictEqual(
			[...appTargets, runtimePath].map((storePath) => ({
				label: StorePath.basename(storePath),
				value: 'retention grace not reported'
			}))
		);
	});

	it('reports the roots that the cache set before failing for a root that it refused', async () => {
		const results: ResultRow[][] = [];
		let failure: unknown;

		try {
			await runPush(publication([]), reporter(results), {
				command: 'cupboard push',
				credential: 'github-oidc',
				client: {
					...skipClient([], []),
					applyRoots: (body) =>
						Promise.resolve(
							rootBatchResponseSchema.parse({
								roots: body.roots.map((entry) =>
									entry.targets.includes(runtimePath)
										? {
												name: entry.name,
												status: 'targets-unavailable',
												unavailable: [runtimePath]
											}
										: {
												name: entry.name,
												status: 'retained',
												root: rootSummary(entry)
											}
								)
							})
						)
				},
				roots: [
					{
						action: 'set',
						name: rootName('github:acme/app/main/app'),
						targets: [appPath]
					},
					{
						action: 'set',
						name: rootName('github:acme/app/main/runtime'),
						targets: [runtimePath]
					}
				]
			});
		} catch (error) {
			failure = error;
		}

		expect(failure).toBeInstanceOf(RootTargetsUnavailableError);
		expect({
			refused:
				failure instanceof RootTargetsUnavailableError
					? failure.refused
					: undefined,
			results
		}).toStrictEqual({
			refused: [
				{
					root: 'github:acme/app/main/runtime',
					unavailable: [runtimePath]
				}
			],
			results: [
				[
					{ label: 'Uploaded paths', value: '0' },
					{ label: 'Available paths', value: '0' },
					{ label: 'Reused stored content', value: '0' },
					{ label: 'Already available', value: '0' },
					{ label: 'Bytes uploaded', value: '0 B' },
					{ label: 'Roots', value: '1' },
					{ label: 'Refused roots', value: '1' }
				]
			]
		});
	});

	it('resolves metadata for exactly the publication entries by default', async () => {
		const roots: SetRootCall[] = [];
		const clientCalls: unknown[] = [];
		const nixCalls: NixCall[] = [];

		await runPush(publication([appPath]), reporter([]), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: skipClient(roots, clientCalls),
			root: rootName('main'),
			nix: nixStore(
				{
					[appPath]: pathInfo(appPath, appDigest, [runtimePath]),
					[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
				},
				{ calls: nixCalls }
			)
		});

		expect({ nixCalls, clientCalls, roots }).toStrictEqual({
			nixCalls: [{ method: 'queryValidPathsInfo', paths: [appPath] }],
			clientCalls: [
				{ method: 'negotiate', paths: [appPath] },
				{
					method: 'setRoot',
					fields: {
						name: 'main',
						retention: { kind: 'inherit' },
						targets: [appPath]
					}
				}
			],
			roots: [
				{
					fields: {
						name: 'main',
						retention: { kind: 'inherit' },
						targets: [appPath]
					}
				}
			]
		});
	});

	it.each([
		{
			name: 'a local entry',
			paths: [appPath],
			expected: {
				opened: 1,
				nixCalls: [{ method: 'queryValidPathsInfo', paths: [appPath] }]
			}
		},
		{
			name: 'no local entry',
			paths: [],
			expected: { opened: 0, nixCalls: [] }
		}
	])(
		'calls openStore only when the publication has a local entry ($name)',
		async ({ paths, expected }) => {
			const nixCalls: NixCall[] = [];
			let opened = 0;

			await runPush(publication(paths), reporter([]), {
				command: 'cupboard push',
				credential: 'cupboard-login',
				client: skipClient([], []),
				root: rootName('main'),
				openStore: () => {
					opened += 1;

					return nixStore(
						{ [appPath]: pathInfo(appPath, appDigest, []) },
						{ calls: nixCalls }
					);
				}
			});

			expect({ opened, nixCalls }).toStrictEqual(expected);
		}
	);

	it('publishes the complete realised closure with --closure', async () => {
		const roots: SetRootCall[] = [];
		const clientCalls: unknown[] = [];
		const nixCalls: NixCall[] = [];

		await runPush(publication([appPath]), reporter([]), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			closure: true,
			client: skipClient(roots, clientCalls),
			root: rootName('main'),
			nix: nixStore(
				{
					[appPath]: pathInfo(appPath, appDigest, [runtimePath]),
					[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
				},
				{ calls: nixCalls }
			)
		});

		expect({ nixCalls, clientCalls, roots }).toStrictEqual({
			nixCalls: [{ method: 'resolveClosure', paths: [appPath] }],
			clientCalls: [
				{ method: 'negotiate', paths: [appPath, runtimePath] },
				{
					method: 'setRoot',
					fields: {
						name: 'main',
						retention: { kind: 'inherit' },
						targets: [appPath]
					}
				}
			],
			roots: [
				{
					fields: {
						name: 'main',
						retention: { kind: 'inherit' },
						targets: [appPath]
					}
				}
			]
		});
	});

	it('publishes declared intermediates without adding them to the root', async () => {
		const roots: SetRootCall[] = [];
		const clientCalls: unknown[] = [];
		const results: ResultRow[][] = [];

		await runPush(publication([appPath], [runtimePath]), reporter(results), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: skipClient(roots, clientCalls),
			root: rootName('main'),
			nix: nixStore({
				[appPath]: pathInfo(appPath, appDigest, []),
				[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
			})
		});

		expect({ clientCalls, roots, results }).toStrictEqual({
			clientCalls: [
				{ method: 'negotiate', paths: [appPath, runtimePath] },
				{
					method: 'setRoot',
					fields: {
						name: 'main',
						retention: { kind: 'inherit' },
						targets: [appPath]
					}
				}
			],
			roots: [
				{
					fields: {
						name: 'main',
						retention: { kind: 'inherit' },
						targets: [appPath]
					}
				}
			],
			results: [
				[
					{ label: 'Uploaded paths', value: '0' },
					{ label: 'Available paths', value: '2' },
					{ label: 'Reused stored content', value: '0' },
					{ label: 'Already available', value: '2' },
					{ label: 'Bytes uploaded', value: '0 B' },
					{ label: 'Root', value: 'main' },
					{ label: 'Root expiry', value: 'permanent' }
				]
			]
		});
	});

	it('pins only the declared targets when no root is given', async () => {
		const roots: SetRootCall[] = [];
		const clientCalls: unknown[] = [];

		await runPush(publication([appPath], [runtimePath]), reporter([]), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: skipClient(roots, clientCalls),
			nix: nixStore({
				[appPath]: pathInfo(appPath, appDigest, []),
				[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
			})
		});

		expect({ clientCalls, roots }).toStrictEqual({
			clientCalls: [
				{ method: 'negotiate', paths: [appPath, runtimePath] },
				{
					method: 'setRoot',
					fields: {
						name: `pin:${StorePath.hash(appPath)}`,
						retention: { kind: 'inherit' },
						targets: [appPath]
					}
				}
			],
			roots: [
				{
					fields: {
						name: `pin:${StorePath.hash(appPath)}`,
						retention: { kind: 'inherit' },
						targets: [appPath]
					}
				}
			]
		});
	});

	it.each(['target', 'intermediate'] as const)(
		'publishes a reference %s without the store or a NAR read',
		async (kind) => {
			const nixCalls: NixCall[] = [];
			const roots: SetRootCall[] = [];
			const negotiations: Omit<UploadNegotiateRequestInput, 'pushId'>[] = [];
			const commits: string[] = [];
			const fetched: string[] = [];
			let narReads = 0;

			await runPush(
				PublicationCollection.of({
					targets: [],
					...(kind === 'target'
						? { referencePaths: [appPath] }
						: {
								references: [
									{
										storePath: appPath,
										kind: 'intermediate' as const,
										source: new URL('https://cache.example.workers.dev/t/acme'),
										metadata: referenceMetadata()
									}
								]
							})
				}),
				reporter([]),
				{
					command: 'cupboard push',
					credential: 'cupboard-login',
					referenceSource: {
						url: new URL('https://cache.example.workers.dev/t/acme')
					},
					fetchReferenceMetadata: (source, storePathHash) => {
						fetched.push(`${source.url.href} ${storePathHash}`);

						return Promise.resolve(referenceMetadata());
					},
					client: {
						preview: unexpectedPreviewCall,
						negotiate(body) {
							negotiations.push(body);

							return Promise.resolve(
								uploadNegotiateResponseSchema.parse({
									uploads: [
										{
											action: 'commit',
											storePathHash: StorePath.hash(appPath),
											narHash: appDigest.narHash.toString(),
											uploadId: 'reuse-app'
										}
									]
								})
							);
						},
						uploadNar: unexpectedUploadNarCall,
						commit(target) {
							commits.push(target.uploadId);

							return Promise.resolve(fallbackCommitResponse());
						},
						applyRoots: unexpectedApplyRootsCall,
						setRoot(name, body) {
							roots.push({ fields: { name, ...body } });

							return Promise.resolve(rootSummary({ name, ...body }));
						}
					} satisfies PushClient,
					createNarArchive: () => {
						narReads += 1;

						return new FakeNarArchive(appDigest);
					},
					nix: nixStore({}, { calls: nixCalls })
				}
			);

			expect({
				nixCalls,
				fetched,
				negotiations,
				commits,
				narReads,
				roots
			}).toStrictEqual({
				nixCalls: [],
				fetched:
					kind === 'target'
						? [
								`https://cache.example.workers.dev/t/acme ${StorePath.hash(appPath)}`
							]
						: [],
				negotiations: [
					{
						paths: [
							{
								storePathHash: StorePath.hash(appPath),
								storePath: appPath,
								narHash: appDigest.narHash.toString(),
								narSize: 123,
								references: []
							}
						]
					}
				],
				commits: ['reuse-app'],
				narReads: 0,
				roots:
					kind === 'target'
						? [
								{
									fields: {
										name: `pin:${StorePath.hash(appPath)}`,
										retention: { kind: 'inherit' },
										targets: [appPath]
									}
								}
							]
						: []
			});
		}
	);

	it.each([false, true])(
		'rejects a changed cached NAR before retaining a metadata snapshot (dry run: %s)',
		async (dryRun) => {
			const cacheHash = digest(9, 999).narHash.toString();
			const clientCalls: unknown[] = [];
			const roots: SetRootCall[] = [];
			const warnings: { label: string; value?: string }[] = [];
			const client: PushClient = {
				...divergentSkipClient(cacheHash, roots, clientCalls),
				preview(body) {
					clientCalls.push({
						method: 'preview',
						paths: body.paths.map((path) => path.storePath)
					});
					return Promise.resolve(
						uploadPreviewResponseSchema.parse({
							uploads: body.paths.map((path) => ({
								action: 'skip',
								storePathHash: path.storePathHash,
								narHash: cacheHash
							}))
						})
					);
				}
			};
			let outcome: unknown;
			try {
				await runPush(
					PublicationCollection.of({
						targets: [],
						references: [
							{
								storePath: appPath,
								kind: 'target',
								source: new URL('https://cache.example.workers.dev/t/acme'),
								metadata: referenceMetadata()
							}
						]
					}),
					reporter([], warnings),
					{
						command: 'cupboard push',
						credential: 'cupboard-login',
						client,
						dryRun
					}
				);
				outcome = { pushed: true };
			} catch (error) {
				outcome = z
					.object({
						name: z.string(),
						storePath: z.string(),
						expectedNarHash: z.string(),
						cacheNarHash: z.string()
					})
					.parse(error);
			}
			expect({ outcome, clientCalls, roots, warnings }).toStrictEqual({
				outcome: {
					name: 'ReferenceSnapshotDivergedError',
					storePath: appPath,
					expectedNarHash: appDigest.narHash.toString(),
					cacheNarHash: cacheHash
				},
				clientCalls: [
					{ method: dryRun ? 'preview' : 'negotiate', paths: [appPath] }
				],
				roots: [],
				warnings: []
			});
		}
	);

	it.each(['reference', 'reconciled'] as const)(
		'uses mixed-source metadata snapshots in a %s receipt without refetching',
		async (receiptKind) => {
			const firstSource = 'https://cache.example.workers.dev/t/acme';
			const secondSource = `${firstSource}/reuse/release`;
			const clientCalls: unknown[] = [];
			const roots: SetRootCall[] = [];
			const fetched: string[] = [];
			let storeOpens = 0;
			const receipt = await runPush(
				PublicationCollection.of({
					targets: [],
					references: [
						{
							storePath: appPath,
							kind: 'target',
							source: new URL(firstSource),
							metadata: referenceMetadata()
						},
						{
							storePath: runtimePath,
							kind: 'intermediate',
							source: new URL(secondSource),
							metadata: {
								...referenceMetadata(),
								upload: {
									...referenceUploadFields(),
									storePath: runtimePath,
									storePathHash: StorePath.hash(runtimePath),
									narHash: runtimeDigest.narHash.toString()
								}
							}
						}
					]
				}),
				reporter([]),
				{
					command: 'cupboard push',
					credential: 'cupboard-login',
					retain: false,
					...(receiptKind === 'reference'
						? { referenceReceipt: true }
						: { buildStore: 'auto' }),
					client: skipClient(roots, clientCalls),
					openStore: () => {
						storeOpens += 1;
						return nixStore({});
					},
					fetchReferenceMetadata: (source) => {
						fetched.push(source.url.href);
						return Promise.reject(
							new Error('snapshot paths must not be fetched')
						);
					}
				}
			);
			expect({
				receipt,
				fetched,
				storeOpens,
				roots,
				clientCalls
			}).toStrictEqual({
				receipt: {
					version: 3,
					paths: [appPath, runtimePath],
					uploaded: [],
					subjects: [
						{
							storePath: appPath,
							origin: 'republished',
							narHash: appDigest.narHash.digestHex(),
							signatures: [referenceSignature],
							metadataSource: firstSource
						},
						{
							storePath: runtimePath,
							origin: 'republished',
							narHash: runtimeDigest.narHash.digestHex(),
							signatures: [referenceSignature],
							metadataSource: secondSource
						}
					]
				},
				fetched: [],
				storeOpens: 0,
				roots: [],
				clientCalls: [{ method: 'negotiate', paths: [appPath, runtimePath] }]
			});
		}
	);

	it('reports a typed per-path failure when a reference entry requires an upload', async () => {
		const payloads: ResultPayload[] = [];
		const uploadDemand = new ReferenceUploadRequiredError(appPath);
		let narReads = 0;

		let error: unknown;
		try {
			await runPush(
				PublicationCollection.of({ targets: [], referencePaths: [appPath] }),
				reporter([], [], payloads),
				{
					command: 'cupboard push',
					credential: 'cupboard-login',
					referenceSource: {
						url: new URL('https://cache.example.workers.dev/t/acme')
					},
					fetchReferenceMetadata: () => Promise.resolve(referenceMetadata()),
					client: {
						preview: unexpectedPreviewCall,
						negotiate: () =>
							Promise.resolve(
								uploadNegotiateResponseSchema.parse({
									uploads: [
										{
											action: 'upload',
											storePathHash: StorePath.hash(appPath),
											narHash: appDigest.narHash.toString(),
											uploadId: 'upload-app',
											r2Key: `nar/${appDigest.narHash.toString()}.nar.zst`,
											expiresAt: '2026-05-18T12:00:00.000Z'
										}
									]
								})
							),
						uploadNar: unexpectedUploadNarCall,
						commit: unexpectedCommitCall,
						applyRoots: unexpectedApplyRootsCall,
						setRoot: unexpectedSetRootCall
					} satisfies PushClient,
					createNarArchive: () => {
						narReads += 1;

						return new FakeNarArchive(appDigest);
					},
					nix: nixStore({})
				}
			);
		} catch (error_: unknown) {
			error = error_;
		}

		expect(error).toBeInstanceOf(PushIncompleteError);

		const summary = payloads.find(
			(payload) => payload.kind === pushSummaryResultKind
		);

		expect({ narReads, data: summary?.data }).toStrictEqual({
			narReads: 0,
			data: {
				uploadedPaths: 0,
				reusedBlobs: 0,
				skipped: 0,
				uploadedBytes: 0,
				failures: [
					{
						storePathHash: StorePath.hash(appPath),
						storePath: appPath,
						stage: 'upload',
						reason: uploadDemand.message
					}
				],
				paths: []
			}
		});
	});

	it.each([
		{
			name: 'records an intermediate vanished at resolution as collected',
			input: { targets: [appPath], intermediatePaths: [runtimePath] },
			expected: {
				errorClass: undefined,
				clientCalls: [
					{ method: 'negotiate', paths: [appPath] },
					{
						method: 'setRoot',
						fields: {
							name: 'main',
							retention: { kind: 'inherit' },
							targets: [appPath]
						}
					}
				],
				data: {
					uploadedPaths: 0,
					reusedBlobs: 0,
					skipped: 1,
					uploadedBytes: 0,
					failures: [],
					roots: [rootSummary({ name: rootName('main'), targets: [appPath] })],
					paths: [
						{
							storePathHash: StorePath.hash(appPath),
							storePath: appPath,
							outcome: 'already-present'
						},
						{
							storePathHash: StorePath.hash(runtimePath),
							storePath: runtimePath,
							outcome: 'collected'
						}
					]
				}
			}
		},
		{
			name: 'fails the run for a target vanished at resolution',
			input: { targets: [appPath, runtimePath] },
			expected: {
				errorClass: PushIncompleteError,
				clientCalls: [{ method: 'negotiate', paths: [appPath] }],
				data: {
					uploadedPaths: 0,
					reusedBlobs: 0,
					skipped: 1,
					uploadedBytes: 0,
					failures: [
						{
							storePathHash: StorePath.hash(runtimePath),
							storePath: runtimePath,
							stage: 'resolve',
							reason: new NixStorePathNotFoundError(runtimePath).message
						}
					],
					paths: [
						{
							storePathHash: StorePath.hash(appPath),
							storePath: appPath,
							outcome: 'already-present'
						}
					]
				}
			}
		}
	])('$name', async ({ input, expected }) => {
		const clientCalls: unknown[] = [];
		const payloads: ResultPayload[] = [];

		let error: unknown;
		try {
			await runPush(
				PublicationCollection.of(input),
				reporter([], [], payloads),
				{
					command: 'cupboard push',
					credential: 'cupboard-login',
					client: skipClient([], clientCalls),
					root: rootName('main'),
					nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
				}
			);
		} catch (error_: unknown) {
			error = error_;
		}

		const summary = payloads.find(
			(payload) => payload.kind === pushSummaryResultKind
		);

		expect({
			errorClass: error?.constructor,
			clientCalls,
			data: summary?.data
		}).toStrictEqual({
			errorClass: expected.errorClass,
			clientCalls: expected.clientCalls,
			data: expected.data
		});
	});

	it.each([
		{
			name: 'records an intermediate vanished at its NAR read as collected',
			input: { targets: [appPath], intermediatePaths: [runtimePath] },
			expected: {
				errorClass: undefined,
				roots: [
					{
						fields: {
							name: 'main',
							retention: { kind: 'inherit' },
							targets: [appPath]
						}
					}
				],
				data: {
					uploadedPaths: 0,
					reusedBlobs: 0,
					skipped: 1,
					uploadedBytes: 0,
					failures: [],
					roots: [rootSummary({ name: rootName('main'), targets: [appPath] })],
					paths: [
						{
							storePathHash: StorePath.hash(appPath),
							storePath: appPath,
							outcome: 'already-present'
						},
						{
							storePathHash: StorePath.hash(runtimePath),
							storePath: runtimePath,
							outcome: 'collected'
						}
					]
				}
			}
		},
		{
			name: 'fails the run for a target vanished at its NAR read',
			input: { targets: [appPath, runtimePath] },
			expected: {
				errorClass: PushIncompleteError,
				roots: [],
				data: {
					uploadedPaths: 0,
					reusedBlobs: 0,
					skipped: 1,
					uploadedBytes: 0,
					failures: [
						{
							storePathHash: StorePath.hash(runtimePath),
							storePath: runtimePath,
							stage: 'upload',
							reason: new NixStorePathNotFoundError(runtimePath).message
						}
					],
					paths: [
						{
							storePathHash: StorePath.hash(appPath),
							storePath: appPath,
							outcome: 'already-present'
						}
					]
				}
			}
		}
	])('$name', async ({ input, expected }) => {
		const roots: SetRootCall[] = [];
		const payloads: ResultPayload[] = [];
		const vanished = new NixStorePathNotFoundError(runtimePath);

		let error: unknown;
		try {
			await runPush(
				PublicationCollection.of(input),
				reporter([], [], payloads),
				{
					command: 'cupboard push',
					credential: 'cupboard-login',
					client: {
						preview: unexpectedPreviewCall,
						negotiate: (body) =>
							Promise.resolve(
								uploadNegotiateResponseSchema.parse({
									uploads: body.paths.map((path) =>
										path.storePath === runtimePath
											? {
													action: 'upload',
													storePathHash: path.storePathHash,
													narHash: path.narHash,
													uploadId: 'upload-runtime',
													r2Key: `nar/${runtimeDigest.narHash.toString()}.nar.zst`,
													expiresAt: '2026-05-18T12:00:00.000Z'
												}
											: {
													action: 'skip',
													storePathHash: path.storePathHash,
													narHash: path.narHash
												}
									)
								})
							),
						uploadNar: unexpectedUploadNarCall,
						commit: unexpectedCommitCall,
						applyRoots: unexpectedApplyRootsCall,
						setRoot(name, body) {
							roots.push({ fields: { name, ...body } });

							return Promise.resolve(rootSummary({ name, ...body }));
						}
					} satisfies PushClient,
					root: rootName('main'),
					createNarArchive: (storePath) => {
						if (storePath === runtimePath) {
							throw vanished;
						}

						return new FakeNarArchive(appDigest);
					},
					compressNar: (nar) => fakeNarUpload(nar, digestForNar(nar)),
					nix: nixStore({
						[appPath]: pathInfo(appPath, appDigest, []),
						[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
					})
				}
			);
		} catch (error_: unknown) {
			error = error_;
		}

		const summary = payloads.find(
			(payload) => payload.kind === pushSummaryResultKind
		);

		expect({
			errorClass: error?.constructor,
			roots,
			data: summary?.data
		}).toStrictEqual({
			errorClass: expected.errorClass,
			roots: expected.roots,
			data: expected.data
		});
	});

	it('streams NAR bytes through an ssh-ng store client, never the filesystem reader', async () => {
		const narReads: string[] = [];
		const fsReads: string[] = [];
		const uploads: { readonly r2Key: string; readonly body: Uint8Array }[] = [];
		const commits: string[] = [];
		const r2Key = `nar/${appDigest.narHash.toString()}.nar.zst`;

		await runPush(publication([appPath]), reporter([]), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: {
				preview: unexpectedPreviewCall,
				negotiate: (body) =>
					Promise.resolve(
						uploadNegotiateResponseSchema.parse({
							uploads: body.paths.map((path) => ({
								action: 'upload',
								storePathHash: path.storePathHash,
								narHash: path.narHash,
								uploadId: 'upload-app',
								r2Key,
								expiresAt: '2026-05-18T12:00:00.000Z'
							}))
						})
					),
				async uploadNar(key, body) {
					uploads.push({ r2Key: key, body: await collectReadableStream(body) });
				},
				commit(target) {
					commits.push(target.uploadId);

					return Promise.resolve(fallbackCommitResponse());
				},
				applyRoots: unexpectedApplyRootsCall,
				setRoot: (name, body) => Promise.resolve(rootSummary({ name, ...body }))
			} satisfies PushClient,
			root: rootName('main'),
			nix: nixStore(
				{ [appPath]: pathInfo(appPath, appDigest, []) },
				{
					calls: [],
					storeKind: 'ssh-ng',
					narFromPath: (storePath) => {
						narReads.push(storePath);

						return narBytes();
					}
				}
			),
			createNarArchive: (storePath) => {
				fsReads.push(storePath);

				return new FakeNarArchive(appDigest);
			},
			compressNar: (nar) => fakeNarUpload(nar, appDigest)
		});

		expect({
			narReads,
			fsReads,
			commits,
			uploads: uploads.map((upload) => ({
				r2Key: upload.r2Key,
				body: Buffer.from(upload.body).toString()
			}))
		}).toStrictEqual({
			narReads: [appPath],
			fsReads: [],
			commits: ['upload-app'],
			uploads: [{ r2Key, body: compressedNarBytes.toString() }]
		});
	});

	it.each(['local-filesystem', 'daemon'] as const)(
		'reads NAR bytes from the filesystem for a %s store',
		async (storeKind) => {
			const narReads: string[] = [];
			const fsReads: string[] = [];
			const commits: string[] = [];

			await runPush(publication([appPath]), reporter([]), {
				command: 'cupboard push',
				credential: 'cupboard-login',
				client: {
					preview: unexpectedPreviewCall,
					negotiate: (body) =>
						Promise.resolve(
							uploadNegotiateResponseSchema.parse({
								uploads: body.paths.map((path) => ({
									action: 'upload',
									storePathHash: path.storePathHash,
									narHash: path.narHash,
									uploadId: 'upload-app',
									r2Key: `nar/${appDigest.narHash.toString()}.nar.zst`,
									expiresAt: '2026-05-18T12:00:00.000Z'
								}))
							})
						),
					uploadNar: () => Promise.resolve(),
					commit(target) {
						commits.push(target.uploadId);

						return Promise.resolve(fallbackCommitResponse());
					},
					applyRoots: unexpectedApplyRootsCall,
					setRoot: (name, body) =>
						Promise.resolve(rootSummary({ name, ...body }))
				} satisfies PushClient,
				root: rootName('main'),
				nix: nixStore(
					{ [appPath]: pathInfo(appPath, appDigest, []) },
					{
						calls: [],
						storeKind,
						narFromPath: (storePath) => {
							narReads.push(storePath);

							return narBytes();
						}
					}
				),
				createNarArchive: (storePath) => {
					fsReads.push(storePath);

					return new FakeNarArchive(appDigest);
				},
				compressNar: (nar) => fakeNarUpload(nar, digestForNar(nar))
			});

			expect({ narReads, fsReads, commits }).toStrictEqual({
				narReads: [],
				fsReads: [appPath],
				commits: ['upload-app']
			});
		}
	);

	it('still verifies streamed NAR metadata for an ssh-ng store', async () => {
		const payloads: ResultPayload[] = [];
		const mismatch = new PushNarMetadataMismatchError(
			appPath,
			appDigest.narHash.toString(),
			runtimeDigest.narHash.toString(),
			appDigest.narSize,
			runtimeDigest.narSize
		);

		let error: unknown;
		try {
			await runPush(publication([appPath]), reporter([], [], payloads), {
				command: 'cupboard push',
				credential: 'cupboard-login',
				client: {
					preview: unexpectedPreviewCall,
					negotiate: (body) =>
						Promise.resolve(
							uploadNegotiateResponseSchema.parse({
								uploads: body.paths.map((path) => ({
									action: 'upload',
									storePathHash: path.storePathHash,
									narHash: path.narHash,
									uploadId: 'upload-app',
									r2Key: `nar/${appDigest.narHash.toString()}.nar.zst`,
									expiresAt: '2026-05-18T12:00:00.000Z'
								}))
							})
						),
					uploadNar: () => Promise.resolve(),
					commit: unexpectedCommitCall,
					applyRoots: unexpectedApplyRootsCall,
					setRoot: unexpectedSetRootCall
				} satisfies PushClient,
				root: rootName('main'),
				nix: nixStore(
					{ [appPath]: pathInfo(appPath, appDigest, []) },
					{ calls: [], storeKind: 'ssh-ng', narFromPath: () => narBytes() }
				),
				// The streamed bytes digest to the runtime NAR, so verification
				// must refuse the upload.
				compressNar: (nar) => fakeNarUpload(nar, runtimeDigest)
			});
		} catch (error_: unknown) {
			error = error_;
		}

		expect(error).toBeInstanceOf(PushIncompleteError);

		const summary = payloads.find(
			(payload) => payload.kind === pushSummaryResultKind
		);

		expect(summary?.data).toStrictEqual({
			uploadedPaths: 0,
			reusedBlobs: 0,
			skipped: 0,
			uploadedBytes: 0,
			failures: [
				{
					storePathHash: StorePath.hash(appPath),
					storePath: appPath,
					stage: 'upload',
					reason: mismatch.message
				}
			],
			paths: []
		});
	});

	it('sets an expiring retention root with --root and --ttl', async () => {
		const roots: SetRootCall[] = [];
		const clientCalls: unknown[] = [];
		const results: ResultRow[][] = [];

		await runPush(publication([appPath]), reporter(results), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: skipClient(roots, clientCalls),
			root: rootName('main'),
			retention: {
				kind: 'duration',
				seconds: ttlSecondsSchema.parse(1_209_600)
			},
			nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
		});

		expect({ clientCalls, roots, results }).toStrictEqual({
			clientCalls: [
				{ method: 'negotiate', paths: [appPath] },
				{
					method: 'setRoot',
					fields: {
						name: 'main',
						targets: [appPath],
						retention: { kind: 'duration', seconds: 1_209_600 }
					}
				}
			],
			roots: [
				{
					fields: {
						name: 'main',
						targets: [appPath],
						retention: { kind: 'duration', seconds: 1_209_600 }
					}
				}
			],
			results: [
				[
					{ label: 'Uploaded paths', value: '0' },
					{ label: 'Available paths', value: '1' },
					{ label: 'Reused stored content', value: '0' },
					{ label: 'Already available', value: '1' },
					{ label: 'Bytes uploaded', value: '0 B' },
					{ label: 'Root', value: 'main' },
					{
						label: 'Root expiry',
						value: 'expires 2026-01-15 00:00 UTC'
					}
				]
			]
		});
	});

	it('pins each pushed path when no root is given', async () => {
		const roots: SetRootCall[] = [];
		const clientCalls: unknown[] = [];
		const results: ResultRow[][] = [];

		await runPush(publication([appPath, runtimePath]), reporter(results), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: skipClient(roots, clientCalls),
			nix: nixStore({
				[appPath]: pathInfo(appPath, appDigest, []),
				[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
			})
		});

		expect({ clientCalls, roots, results }).toStrictEqual({
			clientCalls: [
				{ method: 'negotiate', paths: [appPath, runtimePath] },
				{
					method: 'setRoot',
					fields: {
						name: `pin:${StorePath.hash(appPath)}`,
						retention: { kind: 'inherit' },
						targets: [appPath]
					}
				},
				{
					method: 'setRoot',
					fields: {
						name: `pin:${StorePath.hash(runtimePath)}`,
						retention: { kind: 'inherit' },
						targets: [runtimePath]
					}
				}
			],
			roots: [
				{
					fields: {
						name: `pin:${StorePath.hash(appPath)}`,
						retention: { kind: 'inherit' },
						targets: [appPath]
					}
				},
				{
					fields: {
						name: `pin:${StorePath.hash(runtimePath)}`,
						retention: { kind: 'inherit' },
						targets: [runtimePath]
					}
				}
			],
			results: [
				[
					{ label: 'Uploaded paths', value: '0' },
					{ label: 'Available paths', value: '2' },
					{ label: 'Reused stored content', value: '0' },
					{ label: 'Already available', value: '2' },
					{ label: 'Bytes uploaded', value: '0 B' },
					{ label: 'Pinned paths', value: '2' },
					{ label: 'Pin expiry', value: 'permanent' }
				]
			]
		});
	});

	it('applies --ttl to implicit pins when no root is given', async () => {
		const roots: SetRootCall[] = [];
		const clientCalls: unknown[] = [];
		const results: ResultRow[][] = [];

		await runPush(publication([appPath]), reporter(results), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: skipClient(roots, clientCalls),
			retention: {
				kind: 'duration',
				seconds: ttlSecondsSchema.parse(604_800)
			},
			nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
		});

		expect({ clientCalls, roots, results }).toStrictEqual({
			clientCalls: [
				{ method: 'negotiate', paths: [appPath] },
				{
					method: 'setRoot',
					fields: {
						name: `pin:${StorePath.hash(appPath)}`,
						targets: [appPath],
						retention: { kind: 'duration', seconds: 604_800 }
					}
				}
			],
			roots: [
				{
					fields: {
						name: `pin:${StorePath.hash(appPath)}`,
						targets: [appPath],
						retention: { kind: 'duration', seconds: 604_800 }
					}
				}
			],
			results: [
				[
					{ label: 'Uploaded paths', value: '0' },
					{ label: 'Available paths', value: '1' },
					{ label: 'Reused stored content', value: '0' },
					{ label: 'Already available', value: '1' },
					{ label: 'Bytes uploaded', value: '0 B' },
					{ label: 'Pinned paths', value: '1' },
					{ label: 'Pin expiry', value: 'expires 2026-01-15 00:00 UTC' }
				]
			]
		});
	});

	it('with --no-retain, records no root or pin and reports the unretained row', async () => {
		const roots: SetRootCall[] = [];
		const clientCalls: unknown[] = [];
		const results: ResultRow[][] = [];
		const warns: { label: string; value?: string }[] = [];

		await runPush(publication([appPath]), reporter(results, warns), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: skipClient(roots, clientCalls),
			retain: false,
			nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
		});

		// Without a root, grace is the only protection from collection. Show the
		// per-path absence and warn even when the cache has no configured grace.
		expect({ clientCalls, roots, results, warns }).toStrictEqual({
			clientCalls: [{ method: 'negotiate', paths: [appPath] }],
			roots: [],
			results: [
				[
					{ label: 'Uploaded paths', value: '0' },
					{ label: 'Available paths', value: '1' },
					{ label: 'Reused stored content', value: '0' },
					{ label: 'Already available', value: '1' },
					{ label: 'Bytes uploaded', value: '0 B' },
					{ label: 'Retention', value: 'none (--no-retain)' },
					{
						label: StorePath.basename(appPath),
						value: 'available; retention grace not reported'
					}
				]
			],
			warns: [
				{
					label: 'unretained',
					value:
						'the cache did not report retention grace; these paths have no retention root and no reported grace deadline, so the next collection can remove them'
				}
			]
		});
	});

	it('lists all explicit target outputs without truncating', async () => {
		const storePaths = Array.from({ length: 22 }, (_, index) =>
			storePathSchema.parse(
				`/nix/store/${String(index).padStart(32, '0')}-path-${String(index)}`
			)
		);
		const results: ResultRow[][] = [];
		const store = nixStore(
			Object.fromEntries(
				storePaths.map((storePath) => [
					storePath,
					pathInfo(storePath, appDigest, [])
				])
			)
		);

		await runPush(publication(storePaths), reporter(results, []), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: skipClient([], []),
			retain: false,
			nix: store
		});

		expect(results).toStrictEqual([
			[
				{ label: 'Uploaded paths', value: '0' },
				{ label: 'Available paths', value: '22' },
				{ label: 'Reused stored content', value: '0' },
				{ label: 'Already available', value: '22' },
				{ label: 'Bytes uploaded', value: '0 B' },
				{ label: 'Retention', value: 'none (--no-retain)' },
				...storePaths.map((storePath) => ({
					label: StorePath.basename(storePath),
					value: 'available; retention grace not reported'
				}))
			]
		]);
	});

	it('caps intermediate paths and identifies the artifact with the complete result', async () => {
		const storePaths = Array.from({ length: 24 }, (_, index) =>
			storePathSchema.parse(
				`/nix/store/${String(index).padStart(32, '0')}-path-${String(index)}`
			)
		);
		const target = storePaths.at(-1);
		if (target === undefined) {
			throw new Error('The fixture must include a target');
		}
		const payloads: ResultPayload[] = [];

		const infos = Object.fromEntries(
			storePaths.map((storePath) => [
				storePath,
				pathInfo(storePath, appDigest, [])
			])
		);

		await runPush(
			PublicationCollection.of({
				targets: [target],
				intermediatePaths: storePaths.slice(0, -1)
			}),
			reporter([], [], payloads),
			{
				command: 'cupboard push',
				credential: 'cupboard-login',
				retain: false,
				resultArtifact: 'cupboard-publication-linux',
				client: skipClient([], []),
				nix: nixStore(infos)
			}
		);

		const result = payloads.at(-1);
		expect(result?.rows.slice(6)).toStrictEqual([
			...[target, ...storePaths.slice(0, 20)].map((storePath) => ({
				label: StorePath.basename(storePath),
				value: 'available; retention grace not reported'
			})),
			{
				label: '…',
				value:
					'3 more path(s); the full list is in artifact cupboard-publication-linux'
			}
		]);
	});

	it.each([
		{ name: 'a named root', options: { root: rootName('main') } },
		{ name: 'implicit pins', options: {} },
		{
			name: '--no-retain',
			options: { retain: false }
		}
	])(
		'keeps the retention choice out of the negotiate body for $name',
		async ({ options }) => {
			const bodies: Omit<UploadNegotiateRequestInput, 'pushId'>[] = [];

			await runPush(publication([appPath]), reporter([]), {
				command: 'cupboard push',
				credential: 'cupboard-login',
				...options,
				client: {
					...skipClient([], []),
					negotiate(body) {
						bodies.push(body);

						return Promise.resolve(
							uploadNegotiateResponseSchema.parse({
								uploads: body.paths.map((path) => ({
									action: 'skip',
									storePathHash: path.storePathHash,
									narHash: path.narHash
								}))
							})
						);
					}
				},
				nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
			});

			expect(bodies).toStrictEqual([
				{
					paths: [prepareStorePathNegotiation(pathInfo(appPath, appDigest, []))]
				}
			]);
		}
	);

	it('with --no-retain --dry-run, reports the unretained row without a plan RPC', async () => {
		const results: ResultRow[][] = [];
		const previews: UploadPreviewRequestInput[] = [];

		await runPush(publication([appPath]), reporter(results), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			dryRun: true,
			retain: false,
			client: {
				negotiate: unexpectedNegotiateCall,
				preview(body) {
					previews.push(body);

					return Promise.resolve(
						uploadPreviewResponseSchema.parse({
							uploads: [
								{
									action: 'skip',
									storePathHash: StorePath.hash(appPath),
									narHash: appDigest.narHash.toString()
								}
							]
						})
					);
				},
				uploadNar: unexpectedUploadNarCall,
				commit: unexpectedCommitCall,
				applyRoots: unexpectedApplyRootsCall,
				setRoot: unexpectedSetRootCall
			} satisfies PushClient,
			nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
		});

		expect({ previews, results }).toStrictEqual({
			previews: [
				{
					paths: [
						{
							storePathHash: StorePath.hash(appPath),
							storePath: appPath,
							narHash: appDigest.narHash.toString(),
							narSize: 123,
							references: [],
							deriver: undefined,
							ca: undefined
						}
					]
				}
			],
			results: [
				[
					{ label: 'Would upload', value: '0' },
					{ label: 'Reused stored content', value: '0' },
					{ label: 'Already available', value: '1' },
					{ label: 'Retention', value: 'none (--no-retain)' },
					{
						label: StorePath.basename(appPath),
						value: 'retention grace not reported'
					}
				]
			]
		});
	});

	it.each([
		{ name: 'the default wait', wait: undefined },
		{ name: '--no-wait', wait: false }
	])(
		'composes --no-retain with $name: no root is set either way',
		async ({ wait }) => {
			const events: string[] = [];

			const results: ResultRow[][] = [];

			await runPush(publication([appPath]), reporter(results), {
				command: 'cupboard push',
				credential: 'cupboard-login',
				...(wait !== undefined && { wait }),
				retain: false,
				client: {
					preview: unexpectedPreviewCall,
					...deferredUpload(events),
					applyRoots: unexpectedApplyRootsCall,
					setRoot(name, body) {
						events.push('setRoot');

						return Promise.resolve(rootSummary({ name, ...body }));
					}
				} satisfies PushClient,
				...deferredDependencies()
			});

			expect({ events, results }).toStrictEqual({
				events: ['negotiate', 'uploadNar', 'commit'],
				results: [
					[
						{ label: 'Uploaded paths', value: '1' },
						{ label: 'Available paths', value: wait === false ? '0' : '1' },
						...(wait === false
							? [{ label: 'Waiting for verification', value: '1' }]
							: []),
						{ label: 'Reused stored content', value: '0' },
						{ label: 'Already available', value: '0' },
						{ label: 'Bytes uploaded', value: '14 B' },
						{ label: 'Retention', value: 'none (--no-retain)' },
						{
							label: StorePath.basename(appPath),
							value:
								wait === false
									? 'accepted; verification pending; retention grace not reported'
									: 'available; retention grace not reported'
						}
					]
				]
			});
		}
	);

	it('derives a stable pin name when the same path is pushed again', async () => {
		const roots: SetRootCall[] = [];
		const clientCalls: unknown[] = [];
		const dependencies: PushDependencies = {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: skipClient(roots, clientCalls),
			nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
		};

		await runPush(publication([appPath]), reporter([]), dependencies);
		await runPush(publication([appPath]), reporter([]), dependencies);

		expect({ clientCalls, roots }).toStrictEqual({
			clientCalls: [
				{ method: 'negotiate', paths: [appPath] },
				{
					method: 'setRoot',
					fields: {
						name: `pin:${StorePath.hash(appPath)}`,
						retention: { kind: 'inherit' },
						targets: [appPath]
					}
				},
				{ method: 'negotiate', paths: [appPath] },
				{
					method: 'setRoot',
					fields: {
						name: `pin:${StorePath.hash(appPath)}`,
						retention: { kind: 'inherit' },
						targets: [appPath]
					}
				}
			],
			roots: [
				{
					fields: {
						name: `pin:${StorePath.hash(appPath)}`,
						retention: { kind: 'inherit' },
						targets: [appPath]
					}
				},
				{
					fields: {
						name: `pin:${StorePath.hash(appPath)}`,
						retention: { kind: 'inherit' },
						targets: [appPath]
					}
				}
			]
		});
	});

	it('records retention only after committing the uploads', async () => {
		const events: string[] = [];

		await runPush(publication([appPath]), reporter([]), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: {
				preview: unexpectedPreviewCall,
				negotiate() {
					events.push('negotiate');

					return Promise.resolve(
						uploadNegotiateResponseSchema.parse({
							uploads: [
								{
									action: 'upload',
									storePathHash: StorePath.hash(appPath),
									narHash: appDigest.narHash.toString(),
									uploadId: 'upload-app',
									r2Key: `nar/${appDigest.narHash.toString()}.nar.zst`,
									expiresAt: '2026-05-18T12:00:00.000Z'
								}
							]
						})
					);
				},
				async uploadNar(_r2Key, body) {
					events.push('uploadNar');
					await collectReadableStream(body);
				},
				commit() {
					events.push('commit');

					return Promise.resolve({
						storePathHash: StorePath.hash(appPath),
						narHash: appDigest.narHash.value,
						status: 'committed',
						settled: Promise.resolve()
					});
				},
				applyRoots: unexpectedApplyRootsCall,
				setRoot(name, body) {
					events.push('setRoot');

					return Promise.resolve(rootSummary({ name, ...body }));
				}
			} satisfies PushClient,
			nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) }),
			createNarArchive: () => new FakeNarArchive(appDigest),
			compressNar: (nar) => fakeNarUpload(nar, appDigest)
		});

		expect(events).toStrictEqual([
			'negotiate',
			'uploadNar',
			'commit',
			'setRoot'
		]);
	});

	it('reports an expiry range when expiring pins differ', async () => {
		const expiries = ['2026-01-15T00:00:00.000Z', '2026-01-16T00:00:00.000Z'];
		let call = 0;
		const results: ResultRow[][] = [];
		const clientCalls: unknown[] = [];

		const client: PushClient = {
			preview: unexpectedPreviewCall,
			negotiate(body) {
				clientCalls.push({
					method: 'negotiate',
					paths: body.paths.map((path) => path.storePath)
				});

				return Promise.resolve(
					uploadNegotiateResponseSchema.parse({
						uploads: body.paths.map((path) => ({
							action: 'skip',
							storePathHash: path.storePathHash,
							narHash: path.narHash
						}))
					})
				);
			},
			uploadNar() {
				clientCalls.push({ method: 'uploadNar' });

				return Promise.resolve();
			},
			commit() {
				clientCalls.push({ method: 'commit' });

				return Promise.resolve(fallbackCommitResponse());
			},
			applyRoots: unexpectedApplyRootsCall,
			setRoot(name, body) {
				const expiresAt = expiries.at(call) ?? expiries.at(-1);
				call += 1;
				clientCalls.push({ method: 'setRoot', fields: { name, ...body } });

				return Promise.resolve(rootSummary({ name, ...body }, expiresAt));
			}
		};

		await runPush(publication([appPath, runtimePath]), reporter(results), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client,
			retention: {
				kind: 'duration',
				seconds: ttlSecondsSchema.parse(604_800)
			},
			nix: nixStore({
				[appPath]: pathInfo(appPath, appDigest, []),
				[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
			})
		});

		expect({ clientCalls, results }).toStrictEqual({
			clientCalls: [
				{ method: 'negotiate', paths: [appPath, runtimePath] },
				{
					method: 'setRoot',
					fields: {
						name: `pin:${StorePath.hash(appPath)}`,
						targets: [appPath],
						retention: { kind: 'duration', seconds: 604_800 }
					}
				},
				{
					method: 'setRoot',
					fields: {
						name: `pin:${StorePath.hash(runtimePath)}`,
						targets: [runtimePath],
						retention: { kind: 'duration', seconds: 604_800 }
					}
				}
			],
			results: [
				[
					{ label: 'Uploaded paths', value: '0' },
					{ label: 'Available paths', value: '2' },
					{ label: 'Reused stored content', value: '0' },
					{ label: 'Already available', value: '2' },
					{ label: 'Bytes uploaded', value: '0 B' },
					{ label: 'Pinned paths', value: '2' },
					{
						label: 'Pin expiry',
						value: 'expires 2026-01-15 00:00 UTC to 2026-01-16 00:00 UTC'
					}
				]
			]
		});
	});

	it('forwards wait settings and records retention after commit', async () => {
		const events: string[] = [];
		const commitOptions: CommitOptions[] = [];

		await runPush(publication([appPath]), reporter([]), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			wait: true,
			waitTimeoutSeconds: waitTimeoutSecondsSchema.parse(30),
			client: {
				preview: unexpectedPreviewCall,
				...deferredUpload(events),
				commit(_uploadId, options) {
					events.push('commit');
					commitOptions.push(options);

					return Promise.resolve({
						storePathHash: StorePath.hash(appPath),
						narHash: appDigest.narHash.value,
						status: 'committed',
						settled: Promise.resolve()
					});
				},
				applyRoots: unexpectedApplyRootsCall,
				setRoot(name, body) {
					events.push('setRoot');

					return Promise.resolve(rootSummary({ name, ...body }));
				}
			} satisfies PushClient,
			...deferredDependencies()
		});

		expect({
			events,
			commitOptions: commitOptions.map((options) => ({
				timeoutSeconds: options.timeoutSeconds,
				reportsWaiting: typeof options.onWaiting === 'function'
			}))
		}).toStrictEqual({
			events: ['negotiate', 'uploadNar', 'commit', 'setRoot'],
			commitOptions: [{ timeoutSeconds: 30, reportsWaiting: true }]
		});
	});

	it('records a failed commit, warns with its reason, and fails incomplete', async () => {
		const warnings: { label: string; value?: string }[] = [];
		const events: string[] = [];

		const options = {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: {
				preview: unexpectedPreviewCall,
				...deferredUpload(events),
				commit() {
					events.push('commit');

					return Promise.reject(
						new UploadVerificationFailedError('upload-app', 'mismatch')
					);
				},
				applyRoots: unexpectedApplyRootsCall,
				setRoot(name, body) {
					events.push('setRoot');

					return Promise.resolve(rootSummary({ name, ...body }));
				}
			} satisfies PushClient,
			...deferredDependencies()
		} satisfies PushDependencies;
		const outcome = await (async () => {
			try {
				await runPush(publication([appPath]), reporter([], warnings), options);
				return { pushed: true };
			} catch (error_: unknown) {
				expect(error_).toBeInstanceOf(PushIncompleteError);

				if (error_ instanceof PushIncompleteError) {
					return {
						error: {
							name: error_.name,
							failedPaths: error_.failedPaths
						}
					};
				}

				return { pushed: true };
			}
		})();

		expect({ outcome, events }).toStrictEqual({
			outcome: {
				error: {
					name: PushIncompleteError.name,
					failedPaths: [StorePath.basename(appPath)]
				}
			},
			events: ['negotiate', 'uploadNar', 'commit']
		});

		expect(warnings).toStrictEqual([
			{
				label: 'commit failed',
				value: `${StorePath.basename(appPath)}: An uploaded NAR did not match the hash it declared. Re-run cupboard push to retry.`
			},
			{
				label: 'incomplete',
				value:
					'1 path(s) could not be published, so retention was not recorded.'
			}
		]);
	});

	it('records retention, then fails a deferred upload whose verdict fails', async () => {
		const warnings: { label: string; value?: string }[] = [];
		const events: string[] = [];

		// The acknowledgement succeeds before the deferred verdict rejects. Attach
		// an assertion immediately so the rejection remains handled until the wait
		// phase awaits it.
		const failedVerdict = Promise.reject(
			new UploadVerificationFailedError('upload-app', 'mismatch')
		);
		const verdictFailed = expect(failedVerdict).rejects.toBeInstanceOf(
			UploadVerificationFailedError
		);

		const options = {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: {
				preview: unexpectedPreviewCall,
				...deferredUpload(events),
				commit() {
					events.push('commit');

					return Promise.resolve({
						storePathHash: StorePath.hash(appPath),
						narHash: appDigest.narHash.value,
						status: 'pending' as const,
						settled: failedVerdict
					});
				},
				applyRoots: unexpectedApplyRootsCall,
				setRoot(name, body) {
					events.push('setRoot');

					return Promise.resolve(rootSummary({ name, ...body }));
				}
			} satisfies PushClient,
			...deferredDependencies()
		} satisfies PushDependencies;

		const outcome = await (async () => {
			try {
				await runPush(publication([appPath]), reporter([], warnings), options);
				return { pushed: true };
			} catch (error_: unknown) {
				expect(error_).toBeInstanceOf(PushIncompleteError);

				if (error_ instanceof PushIncompleteError) {
					return {
						error: { name: error_.name, failedPaths: error_.failedPaths }
					};
				}

				return { pushed: true };
			}
		})();

		// Retention is recorded before the wait, so the failed verdict does not undo
		// it (the server prunes the failed target); the push still fails loudly.
		expect({ outcome, events }).toStrictEqual({
			outcome: {
				error: {
					name: PushIncompleteError.name,
					failedPaths: [StorePath.basename(appPath)]
				}
			},
			events: ['negotiate', 'uploadNar', 'commit', 'setRoot']
		});

		expect(warnings).toStrictEqual([
			{
				label: 'verification failed',
				value: `${StorePath.basename(appPath)}: An uploaded NAR did not match the hash it declared. Re-run cupboard push to retry.`
			}
		]);
		await verdictFailed;
	});

	it('uploads what it can, skips retention, and fails when an upload fails', async () => {
		const uploaded: string[] = [];
		const committed: string[] = [];
		const roots: RootSetBodyInput[] = [];
		const results: ResultRow[][] = [];
		const payloads: ResultPayload[] = [];

		const options = {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: {
				preview: unexpectedPreviewCall,
				negotiate: () =>
					Promise.resolve(
						uploadNegotiateResponseSchema.parse({
							uploads: [
								{
									action: 'upload',
									storePathHash: StorePath.hash(appPath),
									narHash: appDigest.narHash.toString(),
									uploadId: 'upload-app',
									r2Key: `nar/${appDigest.narHash.toString()}.nar.zst`,
									expiresAt: '2026-05-18T12:00:00.000Z'
								},
								{
									action: 'upload',
									storePathHash: StorePath.hash(runtimePath),
									narHash: runtimeDigest.narHash.toString(),
									uploadId: 'upload-runtime',
									r2Key: `nar/${runtimeDigest.narHash.toString()}.nar.zst`,
									expiresAt: '2026-05-18T12:00:00.000Z'
								}
							]
						})
					),
				async uploadNar(r2Key, body) {
					await collectReadableStream(body);

					if (r2Key.includes(runtimeDigest.narHash.toString())) {
						throw new Error('boom');
					}

					uploaded.push(r2Key);
				},
				commit(target) {
					committed.push(target.uploadId);

					return Promise.resolve({
						storePathHash: StorePath.hash(appPath),
						narHash: appDigest.narHash.value,
						status: 'committed',
						settled: Promise.resolve()
					});
				},
				applyRoots: unexpectedApplyRootsCall,
				setRoot(_name, body) {
					roots.push(body);

					return Promise.resolve(rootSummary({ name: '', ...body }));
				}
			} satisfies PushClient,
			nix: nixStore({
				[appPath]: pathInfo(appPath, appDigest, []),
				[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
			}),
			createNarArchive: (storePath) =>
				new FakeNarArchive(storePath === appPath ? appDigest : runtimeDigest),
			compressNar: (nar) => fakeNarUpload(nar, digestForNar(nar))
		} satisfies PushDependencies;
		const outcome = await (async () => {
			try {
				await runPush(
					publication([appPath, runtimePath]),
					reporter(results, [], payloads),
					options
				);
				return { pushed: true };
			} catch (error_: unknown) {
				expect(error_).toBeInstanceOf(PushIncompleteError);

				if (error_ instanceof PushIncompleteError) {
					return {
						error: {
							name: error_.name,
							failedPaths: error_.failedPaths
						}
					};
				}

				return { pushed: true };
			}
		})();

		expect({
			outcome,
			uploaded,
			committed,
			roots,
			report: { rows: results, data: payloads.at(-1)?.data }
		}).toStrictEqual({
			outcome: {
				error: {
					name: PushIncompleteError.name,
					failedPaths: [StorePath.basename(runtimePath)]
				}
			},
			uploaded: [`nar/${appDigest.narHash.toString()}.nar.zst`],
			committed: ['upload-app'],
			roots: [],
			report: {
				rows: [
					[
						{ label: 'Uploaded paths', value: '1' },
						{ label: 'Available paths', value: '1' },
						{ label: 'Reused stored content', value: '0' },
						{ label: 'Already available', value: '0' },
						{ label: 'Bytes uploaded', value: '28 B' },
						{ label: 'Failed', value: '1' }
					]
				],
				data: {
					uploadedPaths: 1,
					reusedBlobs: 0,
					skipped: 0,
					uploadedBytes: 28,
					failures: [
						{
							storePathHash: StorePath.hash(runtimePath),
							storePath: runtimePath,
							stage: 'upload',
							reason: 'boom'
						}
					],
					paths: [
						{
							storePathHash: StorePath.hash(appPath),
							storePath: appPath,
							outcome: 'committed'
						}
					]
				}
			}
		});
	});

	it('reports the actual root expiry for retained targets and their closure', async () => {
		const payloads: ResultPayload[] = [];
		const root = rootName('main');
		const retained = rootSummary(
			{ name: root, targets: [appPath] },
			'2026-02-15T00:00:00.000Z'
		);

		await runPush(publication([appPath]), reporter([], [], payloads), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			root,
			closure: true,
			client: {
				...skipClient([], []),
				negotiate: (body) =>
					Promise.resolve(
						uploadNegotiateResponseSchema.parse({
							uploads: body.paths.map((path) => ({
								action: 'skip',
								storePathHash: path.storePathHash,
								narHash: path.narHash,
								grace: { retainUntil: '2026-02-01T00:00:00.000Z' }
							}))
						})
					),
				applyRoots: unexpectedApplyRootsCall,
				setRoot: () => Promise.resolve(retained)
			},
			nix: nixStore({
				[appPath]: pathInfo(appPath, appDigest, [runtimePath]),
				[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
			})
		});

		const result = payloads.at(-1);
		const data = z
			.object({ roots: z.array(z.unknown()).optional() })
			.parse(result?.data);

		expect({
			roots: data.roots,
			paths: result?.rows.filter((row) =>
				new Set<string>([
					StorePath.basename(appPath),
					StorePath.basename(runtimePath)
				]).has(row.label)
			)
		}).toStrictEqual({
			roots: [retained],
			paths: [
				{
					label: StorePath.basename(appPath),
					value: 'available; root main, expires 2026-02-15 00:00 UTC'
				},
				{
					label: StorePath.basename(runtimePath),
					value: 'available; root main, expires 2026-02-15 00:00 UTC'
				}
			]
		});
	});

	it('lists target outputs before intermediate paths', async () => {
		const results: ResultRow[][] = [];

		await runPush(
			PublicationCollection.of({
				targets: [runtimePath],
				intermediatePaths: [appPath]
			}),
			reporter(results, []),
			{
				command: 'cupboard push',
				credential: 'cupboard-login',
				retain: false,
				client: skipClient([], []),
				nix: Object.assign(nixStore({}), {
					queryValidPathsInfo: () =>
						Promise.resolve([
							pathInfo(appPath, appDigest, []),
							pathInfo(runtimePath, runtimeDigest, [])
						])
				})
			}
		);

		expect(
			results
				.at(-1)
				?.filter((row) =>
					new Set<string>([
						StorePath.basename(appPath),
						StorePath.basename(runtimePath)
					]).has(row.label)
				)
		).toStrictEqual([
			{
				label: StorePath.basename(runtimePath),
				value: 'available; retention grace not reported'
			},
			{
				label: StorePath.basename(appPath),
				value: 'available; retention grace not reported'
			}
		]);
	});

	it('reports a kept-until fact and an unmatched path together, in rows and JSON data', async () => {
		const results: ResultRow[][] = [];
		const payloads: ResultPayload[] = [];

		await runPush(
			publication([appPath, runtimePath]),
			reporter(results, [], payloads),
			{
				command: 'cupboard push',
				credential: 'cupboard-login',
				client: {
					preview: unexpectedPreviewCall,
					negotiate: (body) =>
						Promise.resolve(
							uploadNegotiateResponseSchema.parse({
								uploads: body.paths.map((path) =>
									path.storePathHash === StorePath.hash(appPath)
										? {
												action: 'skip',
												storePathHash: path.storePathHash,
												narHash: path.narHash,
												grace: { retainUntil: '2026-02-01T00:00:00.000Z' }
											}
										: {
												action: 'upload',
												storePathHash: path.storePathHash,
												narHash: path.narHash,
												uploadId: `upload-${path.storePathHash}`,
												r2Key: `nar/${path.narHash}.nar.zst`,
												expiresAt: '2026-05-18T12:00:00.000Z'
											}
								)
							})
						),
					async uploadNar(_r2Key, body) {
						await collectReadableStream(body);
					},
					commit: () =>
						Promise.resolve({
							storePathHash: StorePath.hash(runtimePath),
							narHash: runtimeDigest.narHash.value,
							status: 'committed',
							settled: Promise.resolve()
						}),
					applyRoots: unexpectedApplyRootsCall,
					setRoot: (name, body) =>
						Promise.resolve(rootSummary({ name, ...body }))
				} satisfies PushClient,
				nix: nixStore({
					[appPath]: pathInfo(appPath, appDigest, []),
					[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
				}),
				createNarArchive: () => new FakeNarArchive(runtimeDigest),
				compressNar: (nar) => fakeNarUpload(nar, digestForNar(nar))
			}
		);

		const appHash = StorePath.hash(appPath);
		const runtimeHash = StorePath.hash(runtimePath);

		expect({ results, data: payloads.at(-1)?.data }).toStrictEqual({
			results: [
				[
					{ label: 'Uploaded paths', value: '1' },
					{ label: 'Available paths', value: '2' },
					{ label: 'Reused stored content', value: '0' },
					{ label: 'Already available', value: '1' },
					{ label: 'Bytes uploaded', value: '14 B' },
					{ label: 'Pinned paths', value: '2' },
					{ label: 'Pin expiry', value: 'permanent' },
					{
						label: StorePath.basename(appPath),
						value: `available; root pin:${StorePath.hash(appPath)}, permanent`
					},
					{
						label: StorePath.basename(runtimePath),
						value: `available; root pin:${StorePath.hash(runtimePath)}, permanent`
					}
				]
			],
			data: {
				uploadedPaths: 1,
				reusedBlobs: 0,
				skipped: 1,
				uploadedBytes: 14,
				failures: [],
				roots: [
					rootSummary({
						name: `pin:${StorePath.hash(appPath)}`,
						targets: [appPath]
					}),
					rootSummary({
						name: `pin:${StorePath.hash(runtimePath)}`,
						targets: [runtimePath]
					})
				],
				paths: [
					{
						storePathHash: appHash,
						storePath: appPath,
						outcome: 'already-present',
						grace: { retainUntil: '2026-02-01T00:00:00.000Z' }
					},
					{
						storePathHash: runtimeHash,
						storePath: runtimePath,
						outcome: 'committed'
					}
				]
			}
		});
	});

	it('reports a pending grace fact when --no-wait leaves a deferred upload unresolved', async () => {
		const results: ResultRow[][] = [];
		const payloads: ResultPayload[] = [];

		await runPush(publication([appPath]), reporter(results, [], payloads), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			wait: false,
			client: {
				preview: unexpectedPreviewCall,
				negotiate: () =>
					Promise.resolve(
						uploadNegotiateResponseSchema.parse({
							uploads: [
								{
									action: 'upload',
									storePathHash: StorePath.hash(appPath),
									narHash: appDigest.narHash.toString(),
									uploadId: 'upload-app',
									r2Key: `nar/${appDigest.narHash.toString()}.nar.zst`,
									expiresAt: '2026-05-18T12:00:00.000Z'
								}
							]
						})
					),
				async uploadNar(_r2Key, body) {
					await collectReadableStream(body);
				},
				commit: () =>
					Promise.resolve({
						storePathHash: StorePath.hash(appPath),
						narHash: appDigest.narHash.value,
						status: 'pending',
						settled: Promise.resolve(),
						grace: { graceSeconds: graceSecondsSchema.parse(900) }
					}),
				applyRoots: unexpectedApplyRootsCall,
				setRoot: (name, body) => Promise.resolve(rootSummary({ name, ...body }))
			} satisfies PushClient,
			nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) }),
			createNarArchive: () => new FakeNarArchive(appDigest),
			compressNar: (nar) => fakeNarUpload(nar, digestForNar(nar))
		});

		const appHash = StorePath.hash(appPath);

		expect({ results, data: payloads.at(-1)?.data }).toStrictEqual({
			results: [
				[
					{ label: 'Uploaded paths', value: '1' },
					{ label: 'Available paths', value: '0' },
					{ label: 'Waiting for verification', value: '1' },
					{ label: 'Reused stored content', value: '0' },
					{ label: 'Already available', value: '0' },
					{ label: 'Bytes uploaded', value: '14 B' },
					{ label: 'Pinned paths', value: '1' },
					{ label: 'Pin expiry', value: 'permanent' },
					{
						label: StorePath.basename(appPath),
						value: `accepted; verification pending; root pin:${StorePath.hash(appPath)}, permanent`
					}
				]
			],
			data: {
				uploadedPaths: 1,
				reusedBlobs: 0,
				skipped: 0,
				uploadedBytes: 14,
				failures: [],
				roots: [
					rootSummary({
						name: `pin:${StorePath.hash(appPath)}`,
						targets: [appPath]
					})
				],
				paths: [
					{
						storePathHash: appHash,
						storePath: appPath,
						outcome: 'pending',
						grace: { graceSeconds: 900 }
					}
				]
			}
		});
	});

	it('falls back to legacy reporting for a retained push when the server does not acknowledge grace facts', async () => {
		const probes: string[] = [];
		const bodies: UploadNegotiateRequestInput[] = [];
		const commitTargets: CommitTarget[] = [];

		await runPush(publication([appPath]), reporter([]), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			client: {
				...skipClient([], []),
				probeUploadGraceFacts(kind) {
					probes.push(kind);

					return Promise.resolve(false);
				},
				negotiate(body) {
					bodies.push({ pushId: 'push-1', ...body });

					return Promise.resolve({
						...uploadNegotiateResponseSchema.parse({
							uploads: [
								{
									action: 'commit',
									storePathHash: StorePath.hash(appPath),
									narHash: appDigest.narHash.toString(),
									uploadId: 'reuse-app'
								}
							]
						}),
						hasUploadGraceFacts: false
					});
				},
				commit(target) {
					commitTargets.push(target);

					return Promise.resolve(fallbackCommitResponse());
				}
			},
			nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
		});

		expect({ probes, bodies, commitTargets }).toStrictEqual({
			probes: [],
			bodies: [
				{
					pushId: 'push-1',
					paths: [prepareStorePathNegotiation(pathInfo(appPath, appDigest, []))]
				}
			],
			commitTargets: [
				{
					uploadId: 'reuse-app',
					storePathHash: StorePath.hash(appPath),
					narHash: appDigest.narHash.toString()
				}
			]
		});
	});

	it('refuses an unretained push before negotiating real paths when grace facts are unsupported', async () => {
		const probes: string[] = [];

		const pushed = runPush(publication([appPath]), reporter([]), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			retain: false,
			client: {
				...skipClient([], []),
				probeUploadGraceFacts(kind) {
					probes.push(kind);

					return Promise.resolve(false);
				},
				negotiate: unexpectedNegotiateCall
			},
			nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
		});

		await expect(pushed).rejects.toBeInstanceOf(
			UploadGraceFactsUnsupportedError
		);

		expect(probes).toStrictEqual(['negotiate']);
	});

	it('refuses an unretained dry run before previewing real paths when grace facts are unsupported', async () => {
		const probes: string[] = [];

		const previewed = runPush(publication([appPath]), reporter([]), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			dryRun: true,
			retain: false,
			client: {
				...skipClient([], []),
				probeUploadGraceFacts(kind) {
					probes.push(kind);

					return Promise.resolve(false);
				},
				preview: unexpectedPreviewCall
			},
			nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
		});

		await expect(previewed).rejects.toBeInstanceOf(
			UploadGraceFactsUnsupportedError
		);

		expect(probes).toStrictEqual(['preview']);
	});

	// A contract-defined NOT_FOUND is the preview procedure itself refusing,
	// not a missing route, so it is no evidence the server predates preview.
	it('surfaces a contract-defined preview NOT_FOUND unchanged', async () => {
		const outcome = await (async () => {
			try {
				await runPush(publication([appPath]), reporter([]), {
					command: 'cupboard push',
					credential: 'cupboard-login',
					dryRun: true,
					client: {
						negotiate: unexpectedNegotiateCall,
						preview: () =>
							Promise.reject(new ORPCError('NOT_FOUND', { defined: true })),
						uploadNar: unexpectedUploadNarCall,
						commit: unexpectedCommitCall,
						applyRoots: unexpectedApplyRootsCall,
						setRoot: unexpectedSetRootCall
					} satisfies PushClient,
					nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
				});

				return { pushed: true };
			} catch (error_: unknown) {
				return {
					isOrpcError: error_ instanceof ORPCError,
					isWrapped: error_ instanceof UploadGraceFactsUnsupportedError
				};
			}
		})();

		expect(outcome).toStrictEqual({ isOrpcError: true, isWrapped: false });
	});

	it('wraps a 404 from preview as UploadGraceFactsUnsupportedError when the empty-closure probe 404s too', async () => {
		const previewBodies: UploadPreviewRequestInput[] = [];

		const outcome = await (async () => {
			try {
				await runPush(publication([appPath]), reporter([]), {
					command: 'cupboard push',
					credential: 'cupboard-login',
					dryRun: true,
					client: {
						negotiate: unexpectedNegotiateCall,
						preview(body) {
							previewBodies.push(body);

							return Promise.reject(new ORPCError('NOT_FOUND'));
						},
						uploadNar: unexpectedUploadNarCall,
						commit: unexpectedCommitCall,
						applyRoots: unexpectedApplyRootsCall,
						setRoot: unexpectedSetRootCall
					} satisfies PushClient,
					nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
				});

				return { pushed: true };
			} catch (error_: unknown) {
				const error = z
					.instanceof(UploadGraceFactsUnsupportedError)
					.parse(error_);

				return {
					error: {
						name: error.name,
						causeIsOrpcError: error.cause instanceof ORPCError
					}
				};
			}
		})();

		expect({
			outcome,
			probePaths: previewBodies.map((body) => body.paths.length)
		}).toStrictEqual({
			outcome: {
				error: {
					name: UploadGraceFactsUnsupportedError.name,
					causeIsOrpcError: true
				}
			},
			probePaths: [1, 0]
		});
	});

	it('propagates the original preview 404 when the empty-closure probe answers', async () => {
		const previewBodies: UploadPreviewRequestInput[] = [];

		const outcome = await (async () => {
			try {
				await runPush(publication([appPath]), reporter([]), {
					command: 'cupboard push',
					credential: 'cupboard-login',
					dryRun: true,
					client: {
						negotiate: unexpectedNegotiateCall,
						preview(body) {
							previewBodies.push(body);

							if (body.paths.length === 0) {
								return Promise.resolve({ uploads: [] });
							}

							return Promise.reject(new ORPCError('NOT_FOUND'));
						},
						uploadNar: unexpectedUploadNarCall,
						commit: unexpectedCommitCall,
						applyRoots: unexpectedApplyRootsCall,
						setRoot: unexpectedSetRootCall
					} satisfies PushClient,
					nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
				});

				return { pushed: true };
			} catch (error_: unknown) {
				return {
					isOrpcError: error_ instanceof ORPCError,
					isWrapped: error_ instanceof UploadGraceFactsUnsupportedError
				};
			}
		})();

		expect({
			outcome,
			probePaths: previewBodies.map((body) => body.paths.length)
		}).toStrictEqual({
			outcome: { isOrpcError: true, isWrapped: false },
			probePaths: [1, 0]
		});
	});

	// An unknown tenant returns a routing-level 404 for both preview requests.
	// Diagnose an old server only after another route confirms the tenant.
	it.each([
		['does not answer', (): Promise<boolean> => Promise.resolve(false)],
		['probe fails', (): Promise<boolean> => Promise.reject(new Error('down'))]
	])(
		'propagates the original preview 404 when the tenant %s',
		async (_case, tenantServes) => {
			const outcome = await (async () => {
				try {
					await runPush(publication([appPath]), reporter([]), {
						command: 'cupboard push',
						credential: 'cupboard-login',
						dryRun: true,
						client: {
							negotiate: unexpectedNegotiateCall,
							preview: () => Promise.reject(new ORPCError('NOT_FOUND')),
							tenantServes,
							uploadNar: unexpectedUploadNarCall,
							commit: unexpectedCommitCall,
							applyRoots: unexpectedApplyRootsCall,
							setRoot: unexpectedSetRootCall
						} satisfies PushClient,
						nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
					});

					return { pushed: true };
				} catch (error_: unknown) {
					return {
						isOrpcError: error_ instanceof ORPCError,
						isWrapped: error_ instanceof UploadGraceFactsUnsupportedError
					};
				}
			})();

			expect(outcome).toStrictEqual({ isOrpcError: true, isWrapped: false });
		}
	);

	it('diagnoses server-too-old when the tenant answers but preview is missing', async () => {
		const outcome = await (async () => {
			try {
				await runPush(publication([appPath]), reporter([]), {
					command: 'cupboard push',
					credential: 'cupboard-login',
					dryRun: true,
					client: {
						negotiate: unexpectedNegotiateCall,
						preview: () => Promise.reject(new ORPCError('NOT_FOUND')),
						tenantServes: () => Promise.resolve(true),
						uploadNar: unexpectedUploadNarCall,
						commit: unexpectedCommitCall,
						applyRoots: unexpectedApplyRootsCall,
						setRoot: unexpectedSetRootCall
					} satisfies PushClient,
					nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
				});

				return { pushed: true };
			} catch (error_: unknown) {
				return {
					isWrapped: error_ instanceof UploadGraceFactsUnsupportedError
				};
			}
		})();

		expect(outcome).toStrictEqual({ isWrapped: true });
	});

	it('with --dry-run --no-retain, reports the grace a skip would extend without the unretained warning', async () => {
		const results: ResultRow[][] = [];
		const warns: { label: string; value?: string }[] = [];

		await runPush(publication([appPath]), reporter(results, warns), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			dryRun: true,
			retain: false,
			client: {
				negotiate: unexpectedNegotiateCall,
				preview: () =>
					Promise.resolve(
						uploadPreviewResponseSchema.parse({
							uploads: [
								{
									action: 'skip' as const,
									storePathHash: StorePath.hash(appPath),
									narHash: appDigest.narHash.toString(),
									grace: { graceSeconds: 86_400 }
								}
							]
						})
					),
				uploadNar: unexpectedUploadNarCall,
				commit: unexpectedCommitCall,
				applyRoots: unexpectedApplyRootsCall,
				setRoot: unexpectedSetRootCall
			} satisfies PushClient,
			nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
		});

		expect({ warns, pathRows: results[0]?.slice(-1) }).toStrictEqual({
			warns: [],
			pathRows: [
				{
					label: StorePath.basename(appPath),
					value: 'would refresh the retention grace period (86,400s)'
				}
			]
		});
	});

	it.each(['summary', 'details', 'debug'] as const)(
		'with --dry-run --no-retain, describes zero grace in %s presentation',
		async (presentation) => {
			const results: ResultRow[][] = [];
			const warns: { label: string; value?: string }[] = [];

			await runPush(
				publication([appPath]),
				{ ...reporter(results, warns), presentation },
				{
					command: 'cupboard push',
					credential: 'cupboard-login',
					dryRun: true,
					retain: false,
					client: {
						negotiate: unexpectedNegotiateCall,
						preview: () =>
							Promise.resolve(
								uploadPreviewResponseSchema.parse({
									uploads: [
										{
											action: 'skip' as const,
											storePathHash: StorePath.hash(appPath),
											narHash: appDigest.narHash.toString(),
											grace: { graceSeconds: 0 }
										}
									]
								})
							),
						uploadNar: unexpectedUploadNarCall,
						commit: unexpectedCommitCall,
						applyRoots: unexpectedApplyRootsCall,
						setRoot: unexpectedSetRootCall
					} satisfies PushClient,
					nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
				}
			);

			expect({ warns, pathRows: results[0]?.slice(-1) }).toStrictEqual({
				warns: [
					{
						label: 'unretained',
						value:
							'the cache has zero retention grace; these paths have no retention root or grace deadline, so the next collection can remove them'
					}
				],
				pathRows: [
					{
						label:
							presentation === 'summary'
								? StorePath.basename(appPath)
								: appPath,
						value:
							presentation === 'summary'
								? 'no retention grace period'
								: 'configured zero retention grace'
					}
				]
			});
		}
	);

	it.each([
		{
			grace: {},
			warning:
				'the cache has no retention grace; these paths have no retention root or grace deadline, so the next collection can remove them'
		},
		{
			grace: undefined,
			warning:
				'the cache did not report retention grace; these paths have no retention root and no reported grace deadline, so the next collection can remove them'
		}
	])(
		'with --dry-run --no-retain and grace $grace, warns: $warning',
		async ({ grace, warning }) => {
			const warns: { label: string; value?: string }[] = [];

			await runPush(publication([appPath]), reporter([], warns), {
				command: 'cupboard push',
				credential: 'cupboard-login',
				dryRun: true,
				retain: false,
				client: {
					negotiate: unexpectedNegotiateCall,
					preview: () =>
						Promise.resolve(
							uploadPreviewResponseSchema.parse({
								uploads: [
									{
										action: 'skip' as const,
										storePathHash: StorePath.hash(appPath),
										narHash: appDigest.narHash.toString(),
										...(grace !== undefined && { grace })
									}
								]
							})
						),
					uploadNar: unexpectedUploadNarCall,
					commit: unexpectedCommitCall,
					applyRoots: unexpectedApplyRootsCall,
					setRoot: unexpectedSetRootCall
				} satisfies PushClient,
				nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
			});

			expect(warns).toStrictEqual([{ label: 'unretained', value: warning }]);
		}
	);

	it('with --dry-run, warns when the cache holds a different NAR for a skipped path', async () => {
		const cacheDigest = digest(9, 999);
		const warns: { label: string; value?: string }[] = [];

		await runPush(publication([appPath]), reporter([], warns), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			dryRun: true,
			client: {
				negotiate: unexpectedNegotiateCall,
				preview: () =>
					Promise.resolve(
						uploadPreviewResponseSchema.parse({
							uploads: [
								{
									action: 'skip' as const,
									storePathHash: StorePath.hash(appPath),
									narHash: cacheDigest.narHash.toString()
								}
							]
						})
					),
				uploadNar: unexpectedUploadNarCall,
				commit: unexpectedCommitCall,
				applyRoots: unexpectedApplyRootsCall,
				setRoot: unexpectedSetRootCall
			} satisfies PushClient,
			nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) })
		});

		expect(warns).toStrictEqual([
			{
				label: 'diverged',
				value: `${StorePath.basename(appPath)} (local ${appDigest.narHash.toString()}, cache ${cacheDigest.narHash.toString()})`
			}
		]);
	});
});

function receiptPush(
	appInfo: NixValidPathInfo,
	dependencies: Pick<
		PushDependencies,
		'buildStore' | 'alreadyHeld' | 'claimable' | 'copiedFrom'
	>,
	action: 'upload' | 'commit' | 'skip' = 'upload',
	cacheNarHash?: NixSha256Hash
): Promise<BuildReceiptV3 | undefined> {
	return runPush(publication([appPath], [runtimePath]), reporter([]), {
		command: 'cupboard push',
		credential: 'cupboard-login',
		retain: false,
		client: {
			preview: unexpectedPreviewCall,
			negotiate: () =>
				Promise.resolve(
					uploadNegotiateResponseSchema.parse({
						uploads: [
							{
								action,
								storePathHash: StorePath.hash(appPath),
								narHash:
									action === 'skip' && cacheNarHash !== undefined
										? cacheNarHash.toString()
										: appDigest.narHash.toString(),
								...(action !== 'skip' && { uploadId: 'upload-app' }),
								...(action === 'upload' && {
									r2Key: `nar/${appDigest.narHash.toString()}.nar.zst`,
									expiresAt: '2026-05-18T12:00:00.000Z'
								})
							},
							{
								action: 'skip',
								storePathHash: StorePath.hash(runtimePath),
								narHash: runtimeDigest.narHash.toString()
							}
						]
					})
				),
			uploadNar: () => {
				if (action !== 'upload') {
					throw new Error('The push must not upload a NAR');
				}
				return Promise.resolve();
			},
			commit: () =>
				Promise.resolve(
					cacheNarHash === undefined
						? fallbackCommitResponse()
						: {
								...fallbackCommitResponse(),
								narHash: cacheNarHash.value,
								status: 'already-present' as const
							}
				),
			applyRoots: unexpectedApplyRootsCall,
			setRoot: unexpectedSetRootCall
		} satisfies PushClient,
		nix: nixStore({
			[appPath]: appInfo,
			[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
		}),
		createNarArchive: () => new FakeNarArchive(appDigest),
		compressNar: (nar) => fakeNarUpload(nar, digestForNar(nar)),
		...dependencies
	});
}

describe('the build receipt a push writes', () => {
	const appDrv = '/nix/store/8123456789abcdfghijklmnpqrsvwxyz-app.drv';
	const buildStore = 'ssh-ng://builder.example';
	const runtimeSubject = {
		origin: 'store-held',
		storePath: runtimePath,
		narHash: runtimeDigest.narHash.digestHex(),
		buildStore
	};

	it('does not infer a current-run build from store metadata', async () => {
		const receipt = await receiptPush(
			pathInfo(appPath, appDigest, [], appDrv),
			{ buildStore }
		);

		expect(receipt).toStrictEqual({
			version: 3,
			paths: [appPath, runtimePath],
			subjects: [
				{
					origin: 'store-held',
					storePath: appPath,
					narHash: appDigest.narHash.digestHex(),
					derivation: appDrv,
					buildStore
				},
				runtimeSubject
			],
			uploaded: [appPath]
		});
	});

	it.each([
		{ action: 'commit' as const, uploaded: [appPath] },
		{ action: 'skip' as const, uploaded: [] }
	])(
		'records publication outcomes for a $action decision',
		async ({ action, uploaded }) => {
			const receipt = await receiptPush(
				pathInfo(appPath, appDigest, [], appDrv),
				{ buildStore },
				action
			);

			expect(receipt).toStrictEqual({
				version: 3,
				paths: [appPath, runtimePath],
				subjects: [
					{
						origin: 'store-held',
						storePath: appPath,
						narHash: appDigest.narHash.digestHex(),
						derivation: appDrv,
						buildStore
					},
					runtimeSubject
				],
				uploaded
			});
		}
	);

	it.each(['skip', 'commit'] as const)(
		'lists a path that the cache serves with different contents without a subject after a %s decision',
		async (action) => {
			const receipt = await receiptPush(
				pathInfo(appPath, appDigest, [], appDrv),
				{ buildStore },
				action,
				digest(9, 999).narHash
			);

			expect(receipt).toStrictEqual({
				version: 3,
				paths: [appPath, runtimePath],
				subjects: [runtimeSubject],
				uploaded: []
			});
		}
	);

	it('does not infer execution from a delegated build request', async () => {
		const receipt = await receiptPush(
			{ ...pathInfo(appPath, appDigest, [], appDrv), ultimate: false },
			{ buildStore, claimable: [appPath], alreadyHeld: [] }
		);

		expect(receipt).toStrictEqual({
			version: 3,
			paths: [appPath, runtimePath],
			subjects: [
				{
					origin: 'copied',
					storePath: appPath,
					narHash: appDigest.narHash.digestHex(),
					derivation: appDrv,
					signatures: []
				},
				runtimeSubject
			],
			uploaded: [appPath]
		});
	});

	const substituterUri = nixStoreUriSchema.parse('https://cache.example.org');
	const substituted = {
		...pathInfo(appPath, appDigest, [], appDrv),
		ultimate: false,
		signatures: ['cache.example.org-1:c2ln'],
		ca: 'fixed:r:sha256:1111111111111111111111111111111111111111111111111111'
	};

	it.each([
		{
			case: 'a target with no deriver',
			appInfo: pathInfo(appPath, appDigest, []),
			dependencies: { buildStore },
			appSubject: {
				origin: 'store-held',
				storePath: appPath,
				narHash: appDigest.narHash.digestHex(),
				buildStore
			}
		},
		{
			case: 'a target the build store substituted',
			appInfo: substituted,
			dependencies: { buildStore },
			appSubject: {
				origin: 'copied',
				storePath: appPath,
				narHash: appDigest.narHash.digestHex(),
				derivation: appDrv,
				signatures: substituted.signatures,
				ca: substituted.ca
			}
		},
		{
			case: 'a substituted target this run watched being copied',
			appInfo: substituted,
			dependencies: {
				buildStore,
				copiedFrom: new Map([[appPath, [substituterUri]]])
			},
			appSubject: {
				origin: 'copied',
				storePath: appPath,
				narHash: appDigest.narHash.digestHex(),
				derivation: appDrv,
				signatures: substituted.signatures,
				ca: substituted.ca,
				copiedFrom: [substituterUri]
			}
		},
		{
			case: 'a substituted target with an empty delegated map',
			appInfo: { ...pathInfo(appPath, appDigest, [], appDrv), ultimate: false },
			dependencies: { buildStore, delegated: new Map<string, string>() },
			appSubject: {
				origin: 'copied',
				storePath: appPath,
				narHash: appDigest.narHash.digestHex(),
				derivation: appDrv,
				signatures: []
			}
		},
		{
			case: 'a path the build store already held',
			appInfo: pathInfo(appPath, appDigest, [], appDrv),
			dependencies: { buildStore, alreadyHeld: [appPath] },
			appSubject: {
				origin: 'store-held',
				storePath: appPath,
				narHash: appDigest.narHash.digestHex(),
				derivation: appDrv,
				buildStore
			}
		},
		{
			case: 'a path this run never resolved before it built',
			appInfo: pathInfo(appPath, appDigest, [], appDrv),
			dependencies: { buildStore, claimable: [runtimePath] },
			appSubject: {
				origin: 'store-held',
				storePath: appPath,
				narHash: appDigest.narHash.digestHex(),
				derivation: appDrv,
				buildStore
			}
		}
	])(
		'describes $case without claiming that this run built it',
		async ({ appInfo, dependencies, appSubject }) => {
			const receipt = await receiptPush(appInfo, dependencies);

			expect(receipt).toStrictEqual({
				version: 3,
				paths: [appPath, runtimePath],
				subjects: [appSubject, runtimeSubject],
				uploaded: [appPath]
			});
		}
	);

	it.each([
		{
			name: 'a build receipt',
			claims: { buildStore, claimable: [] },
			action: 'skip' as const,
			uploaded: []
		},
		{
			name: 'a reference receipt without a build store',
			claims: { referenceReceipt: true },
			action: 'skip' as const,
			uploaded: []
		},
		{
			name: 'a metadata-only reuse-view commit',
			claims: { buildStore, claimable: [] },
			action: 'commit' as const,
			uploaded: [appPath]
		}
	])(
		'records the source cache for $name',
		async ({ claims, action, uploaded }) => {
			const receipt = await runPush(
				PublicationCollection.of({ targets: [], referencePaths: [appPath] }),
				reporter([]),
				{
					command: 'cupboard push',
					credential: 'cupboard-login',
					retain: false,
					...claims,
					referenceSource: {
						url: new URL('https://cache.example.workers.dev/t/acme')
					},
					fetchReferenceMetadata: () => Promise.resolve(referenceMetadata()),
					client: {
						preview: unexpectedPreviewCall,
						negotiate: () =>
							Promise.resolve(
								uploadNegotiateResponseSchema.parse({
									uploads: [
										{
											action,
											storePathHash: StorePath.hash(appPath),
											narHash: appDigest.narHash.toString(),
											...(action === 'commit' && { uploadId: 'reuse-app' })
										}
									]
								})
							),
						uploadNar: unexpectedUploadNarCall,
						commit: () => Promise.resolve(fallbackCommitResponse()),
						applyRoots: unexpectedApplyRootsCall,
						setRoot: unexpectedSetRootCall
					} satisfies PushClient,
					createNarArchive: () => new FakeNarArchive(appDigest),
					compressNar: (nar) => fakeNarUpload(nar, appDigest)
				}
			);

			expect(receipt).toStrictEqual({
				version: 3,
				paths: [appPath],
				subjects: [
					{
						origin: 'republished',
						storePath: appPath,
						narHash: appDigest.narHash.digestHex(),
						signatures: [referenceSignature],
						metadataSource: 'https://cache.example.workers.dev/t/acme'
					}
				],
				uploaded
			});
		}
	);

	it.each([
		{ name: 'a build receipt', claims: { buildStore, claimable: [] } },
		{ name: 'a reference receipt', claims: { referenceReceipt: true } }
	])(
		'lists a reference path that the cache serves with different contents without a subject in $name',
		async ({ claims }) => {
			const receipt = await runPush(
				PublicationCollection.of({ targets: [], referencePaths: [appPath] }),
				reporter([]),
				{
					command: 'cupboard push',
					credential: 'cupboard-login',
					retain: false,
					...claims,
					referenceSource: {
						url: new URL('https://cache.example.workers.dev/t/acme')
					},
					fetchReferenceMetadata: () => Promise.resolve(referenceMetadata()),
					client: {
						preview: unexpectedPreviewCall,
						negotiate: () =>
							Promise.resolve(
								uploadNegotiateResponseSchema.parse({
									uploads: [
										{
											action: 'skip',
											storePathHash: StorePath.hash(appPath),
											narHash: digest(9, 999).narHash.toString()
										}
									]
								})
							),
						uploadNar: unexpectedUploadNarCall,
						commit: unexpectedCommitCall,
						applyRoots: unexpectedApplyRootsCall,
						setRoot: unexpectedSetRootCall
					} satisfies PushClient
				}
			);

			expect(receipt).toStrictEqual({
				version: 3,
				paths: [appPath],
				subjects: [],
				uploaded: []
			});
		}
	);

	it('excludes local paths from a mixed reference receipt', async () => {
		const receipt = await runPush(
			PublicationCollection.of({
				targets: [runtimePath],
				referencePaths: [appPath]
			}),
			reporter([]),
			{
				command: 'cupboard push',
				credential: 'cupboard-login',
				retain: false,
				referenceReceipt: true,
				referenceSource: {
					url: new URL('https://cache.example.workers.dev/t/acme')
				},
				fetchReferenceMetadata: () => Promise.resolve(referenceMetadata()),
				client: {
					preview: unexpectedPreviewCall,
					negotiate: (body) =>
						Promise.resolve(
							uploadNegotiateResponseSchema.parse({
								uploads: body.paths.map((path) => ({
									action: 'skip',
									storePathHash: path.storePathHash,
									narHash: path.narHash
								}))
							})
						),
					uploadNar: unexpectedUploadNarCall,
					commit: () => Promise.resolve(fallbackCommitResponse()),
					applyRoots: unexpectedApplyRootsCall,
					setRoot: unexpectedSetRootCall
				} satisfies PushClient,
				nix: nixStore({
					[runtimePath]: pathInfo(runtimePath, runtimeDigest, [])
				})
			}
		);

		expect(receipt).toStrictEqual({
			version: 3,
			paths: [appPath],
			subjects: [
				{
					origin: 'republished',
					storePath: appPath,
					narHash: appDigest.narHash.digestHex(),
					signatures: [referenceSignature],
					metadataSource: 'https://cache.example.workers.dev/t/acme'
				}
			],
			uploaded: []
		});
	});

	it('writes no receipt when no build store is specified', async () => {
		const receipt = await receiptPush(
			pathInfo(appPath, appDigest, [], appDrv),
			{}
		);

		expect(receipt).toBeUndefined();
	});
});

function deferredUpload(
	events: string[]
): Pick<PushClient, 'negotiate' | 'uploadNar' | 'commit'> {
	return {
		negotiate() {
			events.push('negotiate');

			return Promise.resolve(
				uploadNegotiateResponseSchema.parse({
					uploads: [
						{
							action: 'upload',
							storePathHash: StorePath.hash(appPath),
							narHash: appDigest.narHash.toString(),
							uploadId: 'upload-app',
							r2Key: `nar/${appDigest.narHash.toString()}.nar.zst`,
							expiresAt: '2026-05-18T12:00:00.000Z'
						}
					]
				})
			);
		},
		async uploadNar(_r2Key, body) {
			events.push('uploadNar');
			await collectReadableStream(body);
		},
		commit() {
			events.push('commit');

			return Promise.resolve({
				storePathHash: StorePath.hash(appPath),
				narHash: appDigest.narHash.value,
				status: 'pending' as const,
				settled: Promise.resolve()
			});
		}
	};
}

function deferredDependencies() {
	return {
		nix: nixStore({ [appPath]: pathInfo(appPath, appDigest, []) }),
		createNarArchive: () => new FakeNarArchive(appDigest),
		compressNar: (nar: NarSource) => fakeNarUpload(nar, appDigest)
	} satisfies Partial<PushDependencies>;
}

async function* narBytes(): AsyncIterable<Uint8Array> {
	await Promise.resolve();

	yield appDigest.narHash.digestBytes();
}

class FakeNarArchive implements NarSource {
	iterations = 0;

	constructor(readonly digestValue: NarDigest) {}

	async *open(offset: number): AsyncIterable<Uint8Array> {
		this.iterations += 1;
		await Promise.resolve();

		yield this.digestValue.narHash.digestBytes().subarray(offset);
	}
}

function fakeNarUpload(
	nar: NarSource,
	narDigest: NarDigest,
	body: Uint8Array = compressedNarBytes
): NarUploadStream {
	return {
		body: new ReadableStream<Uint8Array>({
			async start(controller) {
				await drain(nar);
				controller.enqueue(body);
				controller.close();
			}
		}),
		digest: () => narDigest
	};
}

async function drain(source: NarSource): Promise<void> {
	await collectReadableStream(byteStream(source.open(0)));
}

async function collectReadableStream(
	stream: ReadableStream<Uint8Array>
): Promise<Uint8Array> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];

	try {
		let isDone = false;

		while (!isDone) {
			const next = await reader.read();
			isDone = next.done;

			if (next.done) {
				continue;
			}

			chunks.push(next.value);
		}
	} finally {
		reader.releaseLock();
	}

	return Buffer.concat(chunks);
}

type PushedPath = 'app' | 'runtime';

type PathFailure =
	| { readonly stage: 'resolve' }
	| {
			readonly stage: 'upload' | 'commit' | 'verify';
			readonly error: Error;
	  };

type PathFailures = Partial<Record<PushedPath, PathFailure>>;

const pushedPaths = { app: appPath, runtime: runtimePath };
const pushedDigests = { app: appDigest, runtime: runtimeDigest };

function failedPath(
	key: PushedPath,
	stage: Exclude<PushFailureStage, 'verify'>
): FailedPushPath {
	return { path: StorePath.basename(pushedPaths[key]), stage };
}

function unverifiedPath(
	key: PushedPath,
	verdict: 'failed' | 'pending'
): FailedPushPath {
	return {
		path: StorePath.basename(pushedPaths[key]),
		stage: 'verify',
		verdict
	};
}

function pathKey(value: string): PushedPath {
	return value.includes('runtime') ? 'runtime' : 'app';
}

/**
Pushes `appPath` and `runtimePath`, failing each path at the stage given in
`failures`, and returns the value that the push throws. A path that fails at
`resolve` is missing from the local store. The push's warnings are appended
to `warnings`.
*/
async function incompletePush(
	failures: PathFailures,
	warnings: { label: string; value?: string }[] = [],
	shouldRetain = true
): Promise<unknown> {
	const localPaths: Record<string, NixValidPathInfo> = {};

	for (const key of ['app', 'runtime'] as const) {
		if (failures[key]?.stage === 'resolve') {
			continue;
		}

		localPaths[pushedPaths[key]] = pathInfo(
			pushedPaths[key],
			pushedDigests[key],
			[]
		);
	}

	try {
		await runPush(publication([appPath, runtimePath]), reporter([], warnings), {
			command: 'cupboard push',
			credential: 'cupboard-login',
			retain: shouldRetain,
			client: {
				preview: unexpectedPreviewCall,
				negotiate: (body) =>
					Promise.resolve(
						uploadNegotiateResponseSchema.parse({
							uploads: body.paths.map((path) => {
								const key = pathKey(path.storePath);

								return {
									action: 'upload',
									storePathHash: path.storePathHash,
									narHash: path.narHash,
									uploadId: `upload-${key}`,
									r2Key: `nar/${key}.nar.zst`,
									expiresAt: '2026-05-18T12:00:00.000Z'
								};
							})
						})
					),
				async uploadNar(r2Key, body) {
					await collectReadableStream(body);
					const failure = failures[pathKey(r2Key)];

					if (failure?.stage === 'upload') {
						throw failure.error;
					}
				},
				commit(target) {
					const key = pathKey(target.uploadId);
					const failure = failures[key];

					if (failure?.stage === 'commit') {
						return Promise.reject(failure.error);
					}

					const isDeferred = failure?.stage === 'verify';

					return Promise.resolve({
						storePathHash: StorePath.hash(pushedPaths[key]),
						narHash: pushedDigests[key].narHash.value,
						status: isDeferred ? ('pending' as const) : ('committed' as const),
						settled: isDeferred
							? handledRejection(failure.error)
							: Promise.resolve()
					});
				},
				applyRoots: unexpectedApplyRootsCall,
				setRoot: (name, body) => Promise.resolve(rootSummary({ name, ...body }))
			} satisfies PushClient,
			nix: nixStore(localPaths),
			createNarArchive: (storePath) =>
				new FakeNarArchive(pushedDigests[pathKey(storePath)]),
			compressNar: (nar) => fakeNarUpload(nar, digestForNar(nar))
		});
	} catch (error) {
		return error;
	}

	throw new Error('expected the push to fail');
}

// The push awaits a deferred verdict only after committing every path, so mark
// the rejection handled now to keep it from being reported as unhandled.
function handledRejection(error: Error): Promise<void> {
	const verdict = Promise.reject(error);
	void Promise.allSettled([verdict]);

	return verdict;
}

function http(status: number): CupboardHttpError {
	return new CupboardHttpError('PUT', '/nar', status, '');
}

function digestForNar(nar: NarSource): NarDigest {
	if (!(nar instanceof FakeNarArchive)) {
		throw new TypeError('expected a FakeNarArchive');
	}

	return nar.digestValue;
}

function knownDigest(digests: Map<string, NarDigest>, path: string): NarDigest {
	const value = digests.get(path);

	if (value === undefined) {
		throw new Error(`no digest for ${path}`);
	}

	return value;
}

function digest(byte: number, narSize: number): NarDigest {
	return {
		narHash: NixSha256Hash.fromDigest(Buffer.alloc(32, byte)),
		narSize
	};
}

interface BundleSubject {
	readonly name: string;
	readonly digest: string;
}

function bundleSubject(
	storePath: StorePathString,
	narHash: NixSha256Hash
): BundleSubject {
	return {
		name: StorePath.basename(storePath),
		digest: narDigestHex(narHash)
	};
}

function sigstoreBundleBytes(
	...subjects: readonly BundleSubject[]
): Uint8Array {
	const statement = {
		_type: 'https://in-toto.io/Statement/v1',
		subject: subjects.map(({ name, digest }) => ({
			name,
			digest: { sha256: digest }
		})),
		predicateType: 'https://slsa.dev/provenance/v1',
		predicate: { buildDefinition: {}, runDetails: {} }
	};
	const bundle = {
		mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json',
		verificationMaterial: {
			publicKey: { hint: 'test-key' },
			tlogEntries: []
		},
		dsseEnvelope: {
			payload: Buffer.from(JSON.stringify(statement)).toString('base64'),
			payloadType: 'application/vnd.in-toto+json',
			signatures: [{ sig: Buffer.from('signature').toString('base64') }]
		}
	};

	const encoder = new TextEncoder();
	return encoder.encode(JSON.stringify(bundle));
}

function narDigestHex(hash: NixSha256Hash): string {
	return [...hash.digestBytes()]
		.map((byte) => byte.toString(16).padStart(2, '0'))
		.join('');
}

function sha256Hex(bytes: Uint8Array): string {
	return createHash('sha256').update(bytes).digest('hex');
}

function pathInfo(
	storePath: StorePathString,
	narDigest: NarDigest,
	references: readonly StorePathString[],
	deriver?: string
): NixValidPathInfo {
	return {
		storePath,
		narHash: narDigest.narHash,
		narSize: narDigest.narSize,
		references,
		signatures: [],
		ultimate: true,
		...(deriver !== undefined && { deriver })
	};
}

function knownPathInfo(
	paths: Record<string, NixValidPathInfo>,
	storePath: StorePathString
): NixValidPathInfo {
	return z
		.custom<NixValidPathInfo>((value) => value !== undefined)
		.parse(paths[storePath]);
}

interface NixCall {
	readonly method: 'resolveClosure' | 'queryValidPathsInfo';
	readonly paths: readonly string[];
}

function nixStore(
	paths: Record<string, NixValidPathInfo>,
	options: {
		readonly calls?: NixCall[];
		readonly storeKind?: NixStoreKind;
		readonly narFromPath?: (
			storePath: StorePathString
		) => AsyncIterable<Uint8Array>;
	} = {}
): Nix {
	const calls = options.calls ?? [];
	const store = {
		resolveClosure(storePaths: readonly StorePathString[]) {
			calls.push({ method: 'resolveClosure', paths: storePaths });

			const closure = new Set(storePaths);

			for (const storePath of storePaths) {
				const references = paths[storePath]?.references ?? [];
				for (const reference of references) {
					closure.add(reference);
				}
			}

			return Promise.resolve(
				[...closure].map((storePath) => knownPathInfo(paths, storePath))
			);
		},
		queryPathInfo: (storePath: StorePathString) =>
			Promise.resolve(knownPathInfo(paths, storePath)),
		queryPathsInfo: (storePaths: readonly StorePathString[]) =>
			Promise.resolve(
				storePaths.map((storePath) => knownPathInfo(paths, storePath))
			),
		queryValidPathsInfo: (storePaths: readonly StorePathString[]) => {
			calls.push({ method: 'queryValidPathsInfo', paths: storePaths });

			return Promise.resolve(
				storePaths
					.filter((storePath) => paths[storePath] !== undefined)
					.map((storePath) => knownPathInfo(paths, storePath))
			);
		},
		queryValidPaths: (storePaths: readonly StorePathString[]) =>
			Promise.resolve(
				storePaths.filter((storePath) => paths[storePath] !== undefined)
			),
		querySubstitutablePaths: () => Promise.resolve([]),
		querySubstitutablePathInfos: () => Promise.resolve([]),
		queryDerivationOutputPaths: () => Promise.resolve([]),
		queryMissing: () =>
			Promise.resolve({
				willBuild: [],
				willSubstitute: [],
				unknown: [],
				downloadSize: 0,
				narSize: 0
			}),
		readDerivation: (drvPath: StorePathString): Promise<string> => {
			throw new Error(`No derivation is modelled for ${drvPath}`);
		},
		narFromPath:
			options.narFromPath ??
			((storePath: StorePathString): AsyncIterable<Uint8Array> => {
				throw new Error(`No NAR stream is modelled for ${storePath}`);
			}),
		buildPathsWithResults: () => Promise.resolve([])
	};

	return Nix.forStore(store, {
		storeDirectory: storeDirectorySchema.parse('/nix/store'),
		realpath: (path) => path,
		...(options.storeKind !== undefined && { storeKind: options.storeKind })
	});
}

function rootSummary(
	fields: SetRootFields,
	expiresAtOverride?: string
): RootSetResponseInput {
	const base = {
		name: fields.name,
		expired: false,
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z',
		targets: fields.targets.map((storePath) => ({
			storePathHash: StorePath.hash(storePath),
			storePath,
			present: true
		}))
	};
	const expiresAt =
		expiresAtOverride ??
		(fields.retention?.kind === 'duration'
			? '2026-01-15T00:00:00.000Z'
			: undefined);

	if (expiresAt === undefined) {
		return base;
	}

	return { ...base, expiresAt };
}

type SetRootFields = RootSetBodyInput & { readonly name: string };

interface SetRootCall {
	readonly fields: SetRootFields;
}

function skipClient(roots: SetRootCall[], clientCalls: unknown[]): PushClient {
	return {
		preview: unexpectedPreviewCall,
		negotiate(body) {
			clientCalls.push({
				method: 'negotiate',
				paths: body.paths.map((path) => path.storePath)
			});

			return Promise.resolve(
				uploadNegotiateResponseSchema.parse({
					uploads: body.paths.map((path) => ({
						action: 'skip',
						storePathHash: path.storePathHash,
						narHash: path.narHash
					}))
				})
			);
		},
		uploadNar() {
			clientCalls.push({ method: 'uploadNar' });

			return Promise.resolve();
		},
		commit() {
			clientCalls.push({ method: 'commit' });

			return Promise.resolve(fallbackCommitResponse());
		},
		applyRoots: unexpectedApplyRootsCall,
		setRoot(name, body) {
			const fields = { name, ...body };
			clientCalls.push({ method: 'setRoot', fields });
			roots.push({ fields });

			return Promise.resolve(rootSummary(fields));
		}
	};
}

function divergentSkipClient(
	cacheNarHash: string,
	roots: SetRootCall[],
	clientCalls: unknown[]
): PushClient {
	return {
		...skipClient(roots, clientCalls),
		negotiate(body) {
			clientCalls.push({
				method: 'negotiate',
				paths: body.paths.map((path) => path.storePath)
			});

			return Promise.resolve(
				uploadNegotiateResponseSchema.parse({
					uploads: body.paths.map((path) => ({
						action: 'skip' as const,
						storePathHash: path.storePathHash,
						narHash: cacheNarHash
					}))
				})
			);
		}
	};
}

function reporter(
	results: ResultRow[][],
	warnings: { label: string; value?: string }[] = [],
	payloads: ResultPayload[] = []
): Reporter {
	const recordWarn = (label: string, options?: WarnOptions): void => {
		warnings.push({ label, value: options?.value });
	};
	const recordResult = (payload: ResultPayload): void => {
		results.push([...payload.rows]);
		payloads.push(payload);
	};

	return {
		phase: (_label, body) =>
			Promise.resolve(
				body({
					fact() {
						return;
					},
					warn: recordWarn,
					result: recordResult
				})
			),
		progress: (_label, _options, body) =>
			Promise.resolve(
				body({
					advance() {
						return;
					},
					fact() {
						return;
					},
					warn: recordWarn
				})
			),
		steps: (_label, body) =>
			Promise.resolve(
				body({
					message() {
						return;
					},
					group: () => ({
						message() {
							return;
						},
						success() {
							return;
						},
						error() {
							return;
						}
					}),
					warn: recordWarn
				})
			),
		result: recordResult,
		data() {
			return;
		},
		error() {
			return;
		},
		warn: recordWarn,
		info() {
			return;
		},
		success() {
			return;
		},
		step() {
			return;
		}
	};
}

// The duration tests send no renewals.
function scheduleNothing(): () => void {
	return cancelNothing;
}

function cancelNothing(): void {
	return;
}
