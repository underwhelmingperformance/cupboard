import { rootLogger } from '@cupboard/logger';
import {
	type CacheScope,
	type StorePathHash
} from '@cupboard/nix-store/scalars';
import { withoutTrailingSlashes } from '@cupboard/nix-store/url';
import {
	buildInputsCapability,
	buildInputsMaxLength,
	canStoreBuildInputs,
	hasStorableEdges
} from '@cupboard/protocol/build-inputs';
import { tenantContract } from '@cupboard/protocol/contract';
import {
	subrequestSafetyReserve,
	workersInvocationAllowances
} from '@cupboard/protocol/platform';
import { type BuildInputsDocument } from '@cupboard/protocol/publish-plan';
import {
	acceptCapabilitiesHeader,
	buildInputsUploadMaxPaths,
	confirmPresentCapability,
	publicationCapability,
	type PublicationEntry,
	type PushId,
	pushRootWritesCapability,
	type UploadActionDecision,
	uploadAttachRootSchema,
	uploadCapabilitiesHeader,
	uploadConfirmPresentMaxPaths,
	uploadConfirmPresentMaxPathsFor,
	type UploadConfirmPresentPath,
	type UploadDecision,
	uploadGraceFactsCapability,
	type UploadId,
	uploadNegotiateMaxPaths,
	type UploadPathNegotiationFields,
	uploadPathNegotiationSchema,
	uploadPlanMaxPaths,
	uploadRequestLimitErrorCode,
	uploadRequestMaxBodyBytes
} from '@cupboard/protocol/upload';
import { type RandomSource } from '@cupboard/shared/backoff';
import { bestEffort, discardResponseBody } from '@cupboard/shared/cleanup';
import { chunkByWeight } from '@cupboard/shared/collections';
import { keepAliveFetch } from '@cupboard/shared/keep-alive-fetch';
import {
	type DeadlineOptions,
	lookupInPages,
	lookupPage,
	requestWithDeadline
} from '@cupboard/shared/paging';
import { probeDeadlineMs } from '@cupboard/shared/timeout';
import { ORPCError } from '@orpc/client';
import { StatusCodes } from 'http-status-codes';

import { advertisedMaxPaths } from '../client/advertised-limit.ts';
import { callInCache } from '../client/cache-scoped.ts';
import type { CommitTarget } from '../client/client.ts';
import { CupboardClient } from '../client/client.ts';
import type { CommitSession } from '../client/commit-socket.ts';
import { type AccessCredential } from '../client/credentials.ts';
import { procedureDeadline, tenantRpc } from '../client/orpc.ts';
import { cacheRemovedErrorOf } from '../client/rpc-errors.ts';
import { UploadNegotiationMismatchError } from '../errors.ts';

import { credentialSession } from './credential-session.ts';
import { type PushClient } from './push.ts';
import { type BlobUploader, r2BlobUploader } from './r2-upload.ts';

const notFoundStatus: number = StatusCodes.NOT_FOUND;
// A missing canonical NAR also retires its old narinfo and reference. Leave
// nine D1/R2 calls per path for that cleanup and the R2 presence probe.
const negotiationSubrequestsPerPath = 9;
const negotiationPageSize = Math.floor(
	(workersInvocationAllowances.free.subrequests - subrequestSafetyReserve) /
		negotiationSubrequestsPerPath
);
// The server creates a pending upload with a fresh identifier for each path
// on a negotiation page, so a page whose deadline expires is not sent again,
// and the push fails. No retry can rescue a slow but healthy page, so its
// single attempt gets a longer deadline than a replay-safe request.
const negotiationPageDeadlineMs = 4 * probeDeadlineMs;
const confirmationConcurrency = 2;
const confirmationDefaultPageSize = uploadConfirmPresentMaxPathsFor(
	workersInvocationAllowances.free.subrequests - subrequestSafetyReserve
);

export interface PushClientOptions {
	readonly cache: CacheScope;
	readonly signal?: AbortSignal;
	readonly fetcher?: typeof fetch;
	/**
	The random source for the backoff before an admin request is sent again,
	after a transport failure, after its deadline expires or after its
	response body fails. The default is `Math.random`.
	*/
	readonly random?: RandomSource;
	/**
	The build inputs to send in the metadata of the paths that the push
	publishes. The client sends them only when the server echoes
	`build-inputs-v1` on the credential request.
	*/
	readonly buildInputs?: BuildInputsDocument;
	/**
	The clock, in milliseconds since the epoch, that decides when the push
	credential needs renewing. The default is `Date.now`.
	*/
	readonly now?: () => number;
}

const utf8 = new TextEncoder();

function jsonBytes(value: unknown): number {
	return utf8.encode(JSON.stringify(value)).length;
}

// Splits paths into groups whose request bodies stay within
// `uploadRequestMaxBodyBytes`. Each path costs its JSON and a separating comma.
function requestBodyGroups<Path>(
	paths: readonly Path[],
	envelope: object
): Path[][] {
	return chunkByWeight(
		paths,
		{
			maxItems: Math.max(1, paths.length),
			maxWeight:
				uploadRequestMaxBodyBytes - jsonBytes({ ...envelope, paths: [] })
		},
		(path) => jsonBytes(path) + 1
	);
}

/**
Creates a push client for one tenant and cache. Administrative calls use the
contract client, blob uploads use renewable R2 credentials, and commits use
the WebSocket client.
*/
export function pushClientFor(
	url: URL,
	credential: AccessCredential,
	options: PushClientOptions
): PushClient {
	const cache = options.cache;
	const baseFetcher = options.fetcher ?? keepAliveFetch;
	const buildInputs =
		options.buildInputs === undefined
			? undefined
			: {
					version: options.buildInputs.buildInputsVersion,
					paths: new Map(Object.entries(options.buildInputs.paths))
				};
	let hasCredentialBuildInputs = false;
	let pageSize = negotiationPageSize;
	let planPageSize: number = uploadPlanMaxPaths;
	// Each attempt gets its own client, so a concurrent call or an attempt that
	// missed its deadline cannot overwrite the capabilities of the answer that
	// is used.
	const acknowledged = async <Result>(
		signal: AbortSignal,
		call: (rpc: ReturnType<typeof tenantRpc>) => Promise<Result>,
		shouldSendBuildInputs: boolean
	): Promise<{
		readonly result: Result;
		readonly hasUploadGraceFacts: boolean;
	}> => {
		let hasUploadGraceFacts = false;
		let advertisedPageSize: number | undefined;
		const fetcher: typeof fetch = async (input, init) => {
			const request = new Request(input, init);
			const headers = new Headers(request.headers);
			headers.set(
				acceptCapabilitiesHeader,
				shouldSendBuildInputs
					? `${uploadGraceFactsCapability},${buildInputsCapability}`
					: uploadGraceFactsCapability
			);
			const response = await baseFetcher(new Request(request, { headers }));
			hasUploadGraceFacts =
				response.headers
					.get(uploadCapabilitiesHeader)
					?.split(',')
					.some(
						(capability) => capability.trim() === uploadGraceFactsCapability
					) ?? false;

			if (response.ok) {
				advertisedPageSize =
					advertisedMaxPaths(
						response,
						shouldSendBuildInputs
							? buildInputsUploadMaxPaths
							: uploadNegotiateMaxPaths
					) ?? advertisedPageSize;
			}

			return response;
		};
		const result = await call(
			tenantRpc(url, {
				credential,
				signal: options.signal,
				fetcher,
				random: options.random
			})
		);

		// An attempt can answer after its deadline has aborted its signal.
		// Discard that answer.
		signal.throwIfAborted();
		pageSize = advertisedPageSize ?? pageSize;

		return { result, hasUploadGraceFacts };
	};
	let hasCredentialPublication = false;
	let hasCredentialConfirmation = false;
	let hasCredentialRootWrites = false;
	let isConfirmationUnavailable = false;
	let confirmationPageSize = confirmationDefaultPageSize;
	let protocolSelection: Promise<'publication' | 'legacy'> | undefined;
	const entries = new Map<
		UploadId,
		{
			readonly pushId: Awaited<ReturnType<typeof session.pushId>>;
			readonly entry: PublicationEntry;
			readonly upload: UploadActionDecision;
		}
	>();
	const skips = new Map<StorePathHash, UploadActionDecision>();
	// A call decides once whether it sends build inputs, and then uses the
	// client that accepts them for every page, so a renewal during the call
	// cannot leave a page with build inputs and without the capability.
	const capabilityFetcher =
		(shouldSendBuildInputs: boolean): typeof fetch =>
		async (input, init) => {
			const request = new Request(input, init);
			const headers = new Headers(request.headers);
			const isCredentialRequest = request.url.endsWith('/uploads/credential');
			const canAcceptBuildInputs =
				buildInputs !== undefined &&
				(isCredentialRequest || shouldSendBuildInputs);
			headers.set(
				acceptCapabilitiesHeader,
				[
					publicationCapability,
					confirmPresentCapability,
					pushRootWritesCapability,
					...(canAcceptBuildInputs ? [buildInputsCapability] : [])
				].join(',')
			);
			const response = await baseFetcher(new Request(request, { headers }));
			if (isCredentialRequest && response.ok) {
				const echoed = new Set(
					response.headers
						.get(uploadCapabilitiesHeader)
						?.split(',')
						.map((value) => value.trim())
				);
				hasCredentialPublication = echoed.has(publicationCapability);
				hasCredentialConfirmation = echoed.has(confirmPresentCapability);
				hasCredentialRootWrites = echoed.has(pushRootWritesCapability);
				hasCredentialBuildInputs =
					buildInputs !== undefined && echoed.has(buildInputsCapability);
			}
			if (request.url.endsWith('/uploads/plan') && response.ok) {
				planPageSize =
					advertisedMaxPaths(response, uploadNegotiateMaxPaths) ?? planPageSize;
			}
			if (request.url.endsWith('/uploads/confirm-present')) {
				confirmationPageSize =
					advertisedMaxPaths(response, uploadConfirmPresentMaxPaths) ??
					confirmationPageSize;
			}
			return response;
		};
	const rpcOptions = {
		credential,
		signal: options.signal,
		random: options.random
	};
	const rpc = tenantRpc(url, {
		...rpcOptions,
		fetcher: capabilityFetcher(false)
	});
	const buildInputsRpc = tenantRpc(url, {
		...rpcOptions,
		fetcher: capabilityFetcher(true)
	});
	const raw = new CupboardClient(new URL(url), {
		fetcher: baseFetcher,
		cache: cache,
		signal: options.signal
	});

	const session = credentialSession(
		(pushId) => callInCache(rpc.uploads.credential, cache, { pushId }),
		options.now === undefined ? {} : { now: options.now }
	);

	let uploader: Promise<BlobUploader> | undefined;
	const buildUploader = async (): Promise<BlobUploader> => {
		const push = await session.provider();

		return r2BlobUploader({
			endpoint: push.endpoint,
			bucket: push.bucket,
			provider: session.provider,
			...(options.signal !== undefined && { signal: options.signal })
		});
	};
	const blobUploader = (): Promise<BlobUploader> =>
		(uploader ??= buildUploader());

	const negotiationDeadline = procedureDeadline(
		'uploads.negotiate',
		tenantContract.uploads.negotiate.inDefaultCache,
		{
			signal: options.signal,
			deadlineMs: negotiationPageDeadlineMs,
			random: options.random
		}
	);
	const previewDeadline = procedureDeadline(
		'uploads.preview',
		tenantContract.uploads.preview.inDefaultCache,
		{ signal: options.signal, random: options.random }
	);
	// Sends the paths in pages of at most `requestSize()` paths, which a
	// response can change. A request without paths still reaches the server for
	// capability and lifecycle information. A call that accepts
	// `build-inputs-v1` must also fit each page in the body limit with
	// `envelope`, the other fields of the request.
	const decisionPages = async <Path, Decision>(
		paths: readonly Path[],
		deadline: DeadlineOptions,
		send: (paths: Path[], signal: AbortSignal) => Promise<Decision[]>,
		envelope: object,
		requestSize: () => number,
		shouldSendBuildInputs: boolean
	): Promise<Decision[]> => {
		if (paths.length === 0) {
			return requestWithDeadline((signal) => send([], signal), deadline);
		}

		const groups = shouldSendBuildInputs
			? requestBodyGroups(paths, envelope)
			: [paths];
		const decisions: Decision[] = [];

		for (const group of groups) {
			decisions.push(
				...(await lookupPage(group, {
					deadline,
					requestSize,
					request: (page, signal) => send([...page], signal)
				}))
			);
		}

		return decisions;
	};
	const withBuildInputs = (
		paths: readonly UploadPathNegotiationFields[],
		shouldSendBuildInputs: boolean
	): UploadPathNegotiationFields[] => {
		if (buildInputs === undefined || !shouldSendBuildInputs) {
			return [...paths];
		}

		return paths.map((path) => {
			const listed = buildInputs.paths.get(path.storePath);

			if (listed === undefined) {
				return path;
			}

			if (
				listed.length > buildInputsMaxLength ||
				!canStoreBuildInputs(listed) ||
				!hasStorableEdges({ references: path.references, buildInputs: listed })
			) {
				rootLogger().warn(
					'publishing a path without its build inputs, which are more than its narinfo row can store',
					{ storePath: path.storePath, buildInputs: listed.length }
				);

				return path;
			}

			return {
				...path,
				buildInputs: listed,
				buildInputsVersion: buildInputs.version
			};
		});
	};

	const publicationTarget = (target: CommitTarget): CommitTarget => {
		const publication = entries.get(target.uploadId);
		return publication === undefined
			? target
			: {
					...target,
					publication: { pushId: publication.pushId, entry: publication.entry }
				};
	};
	const wrapSession = (commitSession: CommitSession): CommitSession => ({
		...commitSession,
		commit: (target) => commitSession.commit(publicationTarget(target))
	});

	const selectPublicationProtocol = async (): Promise<
		'publication' | 'legacy'
	> => {
		await session.provider();
		const protocol = hasCredentialPublication ? 'publication' : 'legacy';
		rootLogger().debug('publication protocol selected', {
			protocol,
			hasCredentialCapability: hasCredentialPublication
		});
		return protocol;
	};
	const publicationProtocol = (): Promise<'publication' | 'legacy'> =>
		(protocolSelection ??= selectPublicationProtocol());

	const planDeadline = procedureDeadline(
		'uploads.plan',
		tenantContract.uploads.plan.inDefaultCache,
		{ signal: options.signal, random: options.random }
	);
	const plan = async (body: Parameters<PushClient['negotiate']>[0]) => {
		const pushId = await session.pushId();
		const shouldSendBuildInputs = hasCredentialBuildInputs;
		const planRpc = shouldSendBuildInputs ? buildInputsRpc : rpc;
		const envelope = {
			pushId,
			...(body.attachRoot !== undefined && { attachRoot: body.attachRoot })
		};
		const uploads = await decisionPages(
			withBuildInputs(body.paths, shouldSendBuildInputs),
			planDeadline,
			async (paths, signal) => {
				const result = await callInCache(
					planRpc.uploads.plan,
					cache,
					{ ...envelope, paths },
					{ signal }
				);
				return result.uploads.map((decision, index): UploadDecision => {
					const requested = paths[index];
					const metadata =
						requested === undefined
							? undefined
							: uploadPathNegotiationSchema.parse(requested);
					if (metadata === undefined) {
						throw new Error('The publication plan omitted path metadata.');
					}
					const entry: PublicationEntry = {
						operationId: decision.operationId,
						cacheGeneration: result.cacheGeneration,
						metadata,
						...(body.attachRoot !== undefined && {
							attachRoot: uploadAttachRootSchema.parse(body.attachRoot)
						})
					};
					const upload: UploadActionDecision = {
						action: 'upload',
						storePathHash: metadata.storePathHash,
						narHash: metadata.narHash,
						uploadId: decision.operationId,
						r2Key: decision.r2Key,
						expiresAt: result.pushExpiresAt
					};
					entries.set(entry.operationId, { pushId, entry, upload });
					if (decision.action === 'skip') {
						const skip: UploadDecision = {
							action: 'skip',
							storePathHash: decision.storePathHash,
							narHash: decision.narHash
						};
						skips.set(skip.storePathHash, upload);
						return skip;
					}
					return decision.action === 'upload'
						? upload
						: {
								action: 'commit',
								storePathHash: decision.storePathHash,
								narHash: decision.narHash,
								uploadId: decision.operationId
							};
				});
			},
			envelope,
			() => planPageSize,
			shouldSendBuildInputs
		);
		return { uploads, hasUploadGraceFacts: true };
	};

	const confirmationDeadline = procedureDeadline(
		'uploads.confirmPresent',
		tenantContract.uploads.confirmPresent.inDefaultCache,
		{ signal: options.signal, random: options.random }
	);
	const confirmEntries = async (
		planned: readonly PublicationEntry[]
	): Promise<UploadConfirmPresentPath[]> => {
		const [first] = planned;
		if (first === undefined) {
			return [];
		}
		return lookupInPages(planned, {
			pageSize: confirmationPageSize,
			requestSize: () => confirmationPageSize,
			concurrency: confirmationConcurrency,
			deadline: confirmationDeadline,
			isPageTooLarge: (error) =>
				error instanceof ORPCError &&
				error.code === uploadRequestLimitErrorCode,
			request: async (page, signal) => {
				const { paths } = await callInCache(
					rpc.uploads.confirmPresent,
					cache,
					{
						cacheGeneration: first.cacheGeneration,
						paths: page.map(({ metadata }) => ({
							storePathHash: metadata.storePathHash,
							storePath: metadata.storePath,
							narHash: metadata.narHash
						})),
						...(first.attachRoot !== undefined && {
							attachRoot: first.attachRoot
						})
					},
					{ signal }
				);
				signal.throwIfAborted();
				const mismatch = page.find(
					({ metadata }, index) =>
						paths[index]?.storePathHash !== metadata.storePathHash
				);
				if (mismatch !== undefined || paths.length !== page.length) {
					const { metadata } = mismatch ?? first;
					throw new UploadNegotiationMismatchError(
						'unexpected',
						metadata.storePathHash,
						metadata.narHash
					);
				}
				return paths;
			}
		});
	};
	const confirmPresent: PushClient['confirmPresent'] = async (planned) => {
		const protocol = await publicationProtocol();
		if (
			isConfirmationUnavailable ||
			!hasCredentialConfirmation ||
			protocol !== 'publication'
		) {
			return;
		}
		const groups = Map.groupBy(
			planned.map((decision) => {
				const upload = skips.get(decision.storePathHash);
				const publication =
					upload === undefined ? undefined : entries.get(upload.uploadId);
				if (publication === undefined) {
					throw new UploadNegotiationMismatchError(
						'unexpected',
						decision.storePathHash,
						decision.narHash
					);
				}
				return publication.entry;
			}),
			(entry) => JSON.stringify([entry.cacheGeneration, entry.attachRoot])
		);
		try {
			const confirmed = new Map<StorePathHash, UploadConfirmPresentPath>();
			for (const group of groups.values()) {
				const answered = await confirmEntries(group);
				for (const path of answered) {
					confirmed.set(path.storePathHash, path);
				}
			}
			return planned.map(
				(decision) =>
					confirmed.get(decision.storePathHash) ?? {
						storePathHash: decision.storePathHash,
						status: 'missing'
					}
			);
		} catch (error) {
			if (!(error instanceof ORPCError) || error.code !== 'NOT_FOUND') {
				throw cacheRemovedErrorOf(error) ?? error;
			}
			isConfirmationUnavailable = true;
			return;
		}
	};

	const negotiateInCache: PushClient['negotiate'] = async (body) => {
		if ((await publicationProtocol()) === 'publication') {
			return plan(body);
		}
		const pushId = await session.pushId();
		const shouldSendBuildInputs = hasCredentialBuildInputs;
		const envelope = {
			pushId,
			...(body.attachRoot !== undefined && { attachRoot: body.attachRoot })
		};
		let hasGraceFactsForEveryPage = true;

		const uploads = await decisionPages(
			withBuildInputs(body.paths, shouldSendBuildInputs),
			negotiationDeadline,
			async (paths, signal) => {
				const page = await acknowledged(
					signal,
					(rpc) =>
						callInCache(
							rpc.uploads.negotiate,
							cache,
							{ ...envelope, paths },
							{ signal }
						),
					shouldSendBuildInputs
				);
				hasGraceFactsForEveryPage &&= page.hasUploadGraceFacts;

				return page.result.uploads;
			},
			envelope,
			() => pageSize,
			shouldSendBuildInputs
		);

		return { uploads, hasUploadGraceFacts: hasGraceFactsForEveryPage };
	};

	const inPush = async <Result>(
		call: () => Promise<Result>
	): Promise<Result> => {
		try {
			return await call();
		} catch (error) {
			throw cacheRemovedErrorOf(error) ?? error;
		}
	};
	// A root write includes the push ID only after the server issued one, so a
	// push that negotiated nothing does not request a credential for its roots.
	const pushBinding = (): { readonly pushId?: PushId } => {
		const pushId = session.issuedPushId();

		return pushId !== undefined && hasCredentialRootWrites ? { pushId } : {};
	};

	return {
		confirmPresent,
		publicationFor: (decision) =>
			decision.action === 'skip'
				? skips.get(decision.storePathHash)
				: entries.get(decision.uploadId)?.upload,
		negotiate: (body) => inPush(() => negotiateInCache(body)),
		// Never touches the credential session: a dry run requests no upload
		// credential, so preview must not negotiate a pushId to get one.
		// Preview never sends build inputs, so it keeps the earlier limits.
		preview: async (body) => {
			let hasGraceFactsForEveryPage = true;

			const uploads = await decisionPages(
				body.paths,
				previewDeadline,
				async (paths, signal) => {
					const page = await acknowledged(
						signal,
						(rpc) =>
							callInCache(rpc.uploads.preview, cache, { paths }, { signal }),
						false
					);
					hasGraceFactsForEveryPage &&= page.hasUploadGraceFacts;

					return page.result.uploads;
				},
				{},
				() => pageSize,
				false
			);

			return { uploads, hasUploadGraceFacts: hasGraceFactsForEveryPage };
		},
		probeUploadGraceFacts: async (kind) => {
			if (kind === 'preview') {
				const probe = await requestWithDeadline(
					(signal) =>
						acknowledged(
							signal,
							(rpc) =>
								callInCache(
									rpc.uploads.preview,
									cache,
									{ paths: [] },
									{ signal }
								),
							false
						),
					previewDeadline
				);

				return probe.hasUploadGraceFacts;
			}

			if ((await publicationProtocol()) === 'publication') {
				return true;
			}
			const pushId = await session.pushId();
			const probe = await requestWithDeadline(
				(signal) =>
					acknowledged(
						signal,
						(rpc) =>
							callInCache(
								rpc.uploads.negotiate,
								cache,
								{ pushId, paths: [] },
								{ signal }
							),
						hasCredentialBuildInputs
					),
				negotiationDeadline
			);

			return probe.hasUploadGraceFacts;
		},
		// Every server version implements nix-cache-info. A private default cache
		// returns 401, so only a routing 404 means that the tenant does not exist.
		tenantServes: async () => {
			const target = new URL(url);
			target.pathname = `${withoutTrailingSlashes(target.pathname)}/nix-cache-info`;
			const response = await baseFetcher(target, {
				signal: options.signal
			});
			await discardResponseBody(response);

			return response.status !== notFoundStatus;
		},
		uploadNar: async (r2Key, body) => {
			const uploader = await blobUploader();

			await uploader.uploadBytes(r2Key, body);
		},
		uploadCompressedNar: async (r2Key, source, narSize, observer) => {
			const uploader = await blobUploader();

			return uploader.uploadNar(r2Key, source, narSize, observer);
		},
		commit: (target, commitOptions) =>
			raw.commit(credential, publicationTarget(target), commitOptions),
		openCommitSession: (commitOptions) => {
			let connection: Promise<CommitSession> | undefined;
			let isClosed = false;
			const open = async (): Promise<CommitSession> =>
				wrapSession(
					await raw.openCommitSession(credential, {
						...commitOptions,
						pushId: () => session.pushId()
					})
				);
			const get = (): Promise<CommitSession> => {
				if (isClosed) {
					throw new Error('The commit session is closed.');
				}
				connection ??= open();
				return connection;
			};
			return Promise.resolve({
				commit: async (target) => {
					const opened = await get();
					return opened.commit(target);
				},
				renewUploads: async (ids) => {
					const opened = await get();
					await opened.renewUploads?.(ids);
				},
				close: () => {
					isClosed = true;
					void bestEffort(async () => {
						const opened = await connection;
						opened?.close();
					});
				}
			});
		},
		negotiateAttestations: (body) =>
			inPush(async () =>
				callInCache(rpc.attestations.negotiate, cache, {
					pushId: await session.pushId(),
					...body
				})
			),
		attachAttestation: (uploadId) =>
			inPush(() =>
				callInCache(rpc.attestations.attach, cache, { id: uploadId })
			),
		negotiateAttestationBundles: (body) =>
			inPush(async () =>
				callInCache(rpc.attestations.negotiateBundles, cache, {
					pushId: await session.pushId(),
					...body
				})
			),
		attachAttestationPaths: (uploadId, body) =>
			inPush(() =>
				callInCache(rpc.attestations.attachPaths, cache, {
					id: uploadId,
					storePathHashes: [...body.storePathHashes]
				})
			),
		setRoot: (name, body) =>
			inPush(() =>
				callInCache(rpc.roots.set, cache, { name, ...body, ...pushBinding() })
			),
		applyRoots: (body) =>
			inPush(() =>
				callInCache(rpc.roots.batch, cache, { ...body, ...pushBinding() })
			)
	};
}
