import { readdir, readlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
	copySources,
	defaultNixConfigEnvironment,
	type DependencyGraph,
	dependencyGraph,
	discoverNixStoreConfig,
	firstBuildFailure,
	hasUnresolvedLocalBuild,
	localBuildGraph,
	type Nix,
	type NixValidPathInfo,
	type PublicationSelection,
	selectPublicationPaths,
	tenantDependencyReferences,
	tenantReferenceSources
} from '@cupboard/nix';
import {
	abortReason,
	type BuildAttempt,
	BuildEventListener,
	type ChildEnvironment,
	createRootLinkDirectory,
	createRuntimeDirectory,
	environmentWithPostBuildHook,
	type InvocationRuntimeOptions,
	parseBuildActivities,
	planInvocationDirectory,
	receiptSubjects,
	removeInvocationRuntimeDirectory,
	renderHookScript,
	type RootLinkDirectory,
	type VerifiedBuildOutput,
	waitForProtection
} from '@cupboard/nix/build-observation';
import {
	type Derivation,
	derivationPathOf
} from '@cupboard/nix-store/derivation';
import { NarInfo } from '@cupboard/nix-store/narinfo';
import {
	type RootName,
	type StoreDirectory,
	storePathSchema,
	type StorePathString
} from '@cupboard/nix-store/scalars';
import { byCodeUnit, StorePath } from '@cupboard/nix-store/store-path';
import {
	autoBuildStore,
	type BuildReceiptV3,
	buildReceiptV3Schema,
	type BuildSubjectV3Input,
	type InvocationId,
	type NixStoreUri,
	nixStoreUriSchema,
	type TargetFailureReason,
	type TerminalBuildFailureInput
} from '@cupboard/protocol/build';
import {
	type BuildSummaryInput,
	buildSummaryResultKind,
	buildSummarySchema,
	pushSummaryResultKind,
	pushSummarySchema
} from '@cupboard/protocol/reports';
import type { RootRetentionRequest } from '@cupboard/protocol/retention';
import type { UploadAttachRootInput } from '@cupboard/protocol/upload';
import {
	buildPushPhases,
	formatBytes,
	formatCount,
	formatDuration,
	formatTimestamp,
	type Reporter,
	type ResultPayload,
	type ResultRow,
	shouldShowDetails
} from '@cupboard/reporter';
import { withCleanups } from '@cupboard/shared/cleanup';
import { genericExitCode } from '@cupboard/shared/errors';
import { z } from 'zod';

import { isAbortError } from '../abort.ts';
import type { CommitOptions } from '../client/client.ts';
import type { CommitSession } from '../client/commit-socket.ts';
import type { WaitTimeoutSeconds } from '../duration.ts';
import {
	BuildCommandFailedError,
	BuildEventHandlingError,
	BuildObservationMissingError,
	BuildProvenanceIncompleteError,
	BuildPublicationFailedError,
	BuildRebuildRemoteDispatchError,
	CliAbortError,
	CliUsageError,
	type PushCredential,
	PushIncompleteError,
	type UntrustedDaemonError
} from '../errors.ts';
import { classifyPublicationFailures } from '../exit-code.ts';
import { formatHumanError } from '../human-errors.ts';
import type { NarSource } from '../nix/nar-source.ts';
import { storeRealisedOutputs } from '../nix/realised-outputs.ts';
import type { ConsumerSubstitutable } from '../nix/substitutable.ts';
import { warnUncheckedBuildInputs } from '../nix/unchecked-build-inputs.ts';
import { capacityWaitReporter } from '../push/capacity-wait.ts';
import {
	compressionRows,
	CompressionTotals,
	type PeakRssSampler,
	processPeakRss,
	reportNarCompression,
	transferRows,
	TransferTotals,
	uploadObserver
} from '../push/compression-report.ts';
import { reportDivergences } from '../push/divergence.ts';
import { PublicationCollection } from '../push/publication.ts';
import {
	type CompressNar,
	type PushClient,
	type PushStore,
	runPush
} from '../push/push.ts';
import { parseReferenceManifest } from '../push/reference-manifest.ts';
import {
	reportUploadDuration,
	type UploadReport
} from '../push/upload-transfer.ts';

import { type BatchStore, BuildOutputBatcher } from './batching.ts';
import { failedDerivations } from './build-failures.ts';
import { canRetryBuild } from './build-retry.ts';
import {
	BuildOutputDivergences,
	BuiltPaths,
	type DivergencePolicy
} from './divergence.ts';
import { buildPushModeDescription, selectBuildPushMode } from './mode.ts';
import type { BuildPushPreflight } from './preflight.ts';
import {
	reconcileBuild,
	type ReconcileFailure,
	type ReconcileOptions,
	type ReconcileResult,
	type ReconcileTarget
} from './reconcile.ts';
import { publishRequiredPaths } from './required-paths.ts';
import {
	type ChildCommand,
	type ChildExit,
	type SignalSource,
	type StartDelay,
	superviseAttemptedBuild,
	superviseBuild,
	type SupervisedAttempt
} from './supervisor.ts';
import { targetDerivations } from './target-derivations.ts';

export const hookScriptFileName = 'post-build-hook.sh';

export const defaultBuildAttempts = 5;

/**
A bounded attempt loop retries a failed build unless every builder failure is
one that Nix reports as permanent. {@link canRetryBuild} lists the failures
that are retried. Per-attempt activity logs associate each built path with the
attempt that produced it.
*/
export interface ConstructedBuild {
	/**
	Realise each required path from its candidate producers before targets.
	*/
	readonly dependencyBuilds?: readonly {
		readonly path: StorePathString;
		readonly installables: readonly string[];
	}[];
	readonly installables: readonly string[];
	/**
	Maximum build attempts; defaults to {@link defaultBuildAttempts}.
	*/
	readonly attempts?: number;
	/**
	Execute selected derivations even when their outputs are already valid.
	*/
	readonly rebuild?: boolean;
	/**
	Fail unless the receipt claims every selected final output.
	*/
	readonly requireProvenance?: boolean;
	readonly keepGoing?: boolean;
	readonly maxJobs?: number;
}

/**
A user command must inherit the configured Nix store. Cupboard cannot protect
or publish outputs from a store selected inside the command.
*/
export type BuildInvocation =
	| { readonly kind: 'command'; readonly command: ChildCommand }
	| { readonly kind: 'constructed'; readonly build: ConstructedBuild };

export interface BuildPushRunOptions {
	readonly context?: string;
	readonly invocation: BuildInvocation;
	readonly root?: RootName;
	readonly retention?: RootRetentionRequest;
	readonly runRoot?: UploadAttachRootInput;
	readonly closure?: boolean;
	readonly publicationScope?: 'outputs' | 'built' | 'closure';
	readonly referenceDependencies?: boolean;
	readonly substituter?: 'leave' | 'copy';
	readonly tenantUrl?: URL;
	readonly destinationUrl?: URL;
	readonly intermediatePaths?: readonly StorePathString[];
	readonly receiptFile?: string;
	readonly wait?: boolean;
	readonly waitTimeoutSeconds?: WaitTimeoutSeconds;
	readonly uploadConcurrency?: number;
	/**
	The `fail` policy applies only to paths that this run built. Defaults to
	`concede`.
	*/
	readonly divergencePolicy?: DivergencePolicy;
}

export type BuildPushStore = ReconcileOptions['store'] &
	PushStore &
	Pick<Nix, 'queryPathInfo' | 'queryValidPaths' | 'readDerivation'>;

export interface BuildPushDependencies {
	readonly selectPublicationPaths?: typeof selectPublicationPaths;
	readonly tenantDependencyReferences?: typeof tenantDependencyReferences;
	readonly referenceClient?: (sources: readonly URL[]) => Promise<PushClient>;
	readonly targetDerivations?: typeof targetDerivations;
	readonly signal?: AbortSignal;
	readonly client: PushClient;
	readonly credential: PushCredential;
	readonly store: BuildPushStore;
	/**
	Reports which paths the substituters selected by `consumerSubstituters`
	serve. A `built` publication leaves those paths there and publishes every
	other path that consumers need.
	*/
	readonly upstreamServed: ConsumerSubstitutable;
	readonly batchStore: BatchStore;
	readonly storeDirectory: StoreDirectory;
	readonly invocationId: InvocationId;
	readonly preflight: () => Promise<BuildPushPreflight>;
	readonly runtime?: Omit<InvocationRuntimeOptions, 'invocationId'>;
	readonly environment?: ChildEnvironment;
	readonly signalSource?: SignalSource;
	readonly createNarArchive?: (storePath: string) => NarSource;
	readonly compressNar?: CompressNar;
	/**
	Reads the process's peak RSS for the summary. Defaults to
	`processPeakRss`.
	*/
	readonly peakRss?: PeakRssSampler;
	readonly now?: () => number;
	readonly nextAttemptId?: () => string;
	readonly startDelay?: StartDelay;
	readonly removeRuntimeDirectory?: (directory: string) => Promise<void>;
	readonly settledTargets?: (
		targets: readonly StorePathString[]
	) => Promise<void> | void;
	/**
	Called when the build has finished and the out-links of its targets exist.
	*/
	readonly buildFinished?: () => void;
}

/**
Converts a child exit to the shell status used by retry systems: the child's
status, or 128 plus its terminating signal number.
*/
export function childExitCode(exit: ChildExit): number {
	if (exit.status !== undefined) {
		return exit.status;
	}

	if (exit.signal !== undefined) {
		return 128 + os.constants.signals[exit.signal];
	}

	return genericExitCode;
}

/**
A build child's exit, with the derivations whose builders failed during the
run.
*/
interface BuildExit extends ChildExit {
	readonly failedDerivations: readonly StorePathString[];
}

function buildExit(
	exit: ChildExit,
	attempts: readonly SupervisedAttempt[]
): BuildExit {
	return {
		...exit,
		failedDerivations: exit.status === 0 ? [] : failedDerivations(attempts)
	};
}

// Preserve the child's status or terminating signal in every build failure.
function childFailure(exit: BuildExit): BuildCommandFailedError {
	return new BuildCommandFailedError(
		exit.status,
		exit.signal,
		childExitCode(exit),
		exit.failedDerivations
	);
}

class BuiltPublicationObservationUnsupportedError extends CliUsageError {
	constructor() {
		super(
			'Publication scope built cannot observe all build intermediates without a supported post-build hook. Use a trusted local daemon or select outputs or closure.'
		);
		this.name = 'BuiltPublicationObservationUnsupportedError';
	}
}

class RequiredPathPublicationMissingError extends Error {
	constructor() {
		super('The publication of required paths did not return a receipt');
		this.name = 'RequiredPathPublicationMissingError';
	}
}

class PublicationScopeInvalidError extends CliUsageError {
	constructor() {
		super(
			'An explicit publication scope requires installable cohorts and cannot be combined with --closure or --intermediate-paths-file'
		);
		this.name = 'PublicationScopeInvalidError';
	}
}

/**
Runs one cohort using the publication mode supported by the selected Nix
store. A daemonless store streams after the hook registers GC roots. A trusted
daemon streams by using temporary roots on one connection. An untrusted daemon
publishes from the store after the build. The reporter records the mode
before the build starts.
*/
export async function runBuildPush(
	options: BuildPushRunOptions,
	reporter: Reporter,
	dependencies: BuildPushDependencies
): Promise<BuildReceiptV3> {
	if (
		options.publicationScope !== undefined &&
		(options.invocation.kind !== 'constructed' ||
			options.closure === true ||
			(options.intermediatePaths?.length ?? 0) > 0)
	) {
		throw new PublicationScopeInvalidError();
	}
	const context =
		options.context ??
		buildOutputContext(
			options.invocation,
			dependencies.environment ?? process.env
		);
	reporter =
		context === undefined
			? reporter
			: contextualBuildReporter(reporter, context);
	const mode = await selectBuildPushMode(dependencies.preflight);

	if (mode.kind === 'reconciled-local') {
		if (options.publicationScope === 'built') {
			throw new BuiltPublicationObservationUnsupportedError();
		}

		return runReconciledLocalBuildPush(
			options,
			reporter,
			dependencies,
			mode.reason
		);
	}

	reporter.info(buildPushModeDescription(mode), {
		humanMessage: shouldShowDetails(reporter)
			? buildPushModeDescription(mode)
			: 'Publishing outputs as the build finishes.'
	});

	return runStreamedBuildPush(options, reporter, dependencies, mode.preflight);
}

function alreadyProtectedBatchStore(
	store: Pick<Nix, 'queryPathInfo'>
): BatchStore {
	return {
		withProtectedPaths: (use) =>
			use({
				// The hook creates the GC root before sending the event.
				protectPath: () => Promise.resolve(),
				queryPathInfo: (storePath) => store.queryPathInfo(storePath)
			})
	};
}

const buildOutputContextSchema = z.strictObject({
	installables: z.array(z.string()),
	attr: z.string(),
	root: z.string()
});
const buildOutputContextsSchema = z.array(buildOutputContextSchema);

function buildOutputContext(
	invocation: BuildInvocation,
	environment: ChildEnvironment
): string | undefined {
	if (invocation.kind !== 'constructed') {
		return undefined;
	}
	const supplied = environment.CUPBOARD_BUILD_CONTEXTS;
	if (supplied === undefined) {
		return undefined;
	}
	try {
		const contexts = buildOutputContextsSchema.safeParse(
			JSON.parse(supplied)
		).data;
		const selected = contexts
			?.filter((context) =>
				context.installables.some((installable) =>
					invocation.build.installables.includes(installable)
				)
			)
			.map(({ attr, root }) => `${attr} (root ${root})`);
		return selected === undefined || selected.length === 0
			? undefined
			: [...new Set(selected)].join(', ');
	} catch {
		return undefined;
	}
}

function contextualBuildReporter(
	reporter: Reporter,
	context: string
): Reporter {
	return {
		...reporter,
		phase(label, body, presentation) {
			return reporter.phase(label, body, {
				...presentation,
				humanLabel: `${presentation?.humanLabel ?? label}: ${context}`
			});
		},
		result(payload) {
			// The divergence summary has no title or rows, so it has no heading
			// to name the context in.
			if (payload.title === undefined) {
				reporter.result(payload);
				return;
			}

			reporter.result({ ...payload, title: `${payload.title}: ${context}` });
		}
	};
}

async function runStreamedBuildPush(
	options: BuildPushRunOptions,
	reporter: Reporter,
	dependencies: BuildPushDependencies,
	preflight: BuildPushPreflight
): Promise<BuildReceiptV3> {
	if (preflight.outputProtection.kind === 'daemon-temporary-roots') {
		return dependencies.batchStore.withProtectedPaths((session) =>
			runProtectedStreamedBuildPush(
				options,
				reporter,
				dependencies,
				preflight,
				alreadyProtectedBatchStore(dependencies.store),
				async (storePaths, signal) => {
					for (const storePath of storePaths) {
						if (signal.aborted) {
							throw abortReason(signal);
						}

						await waitForProtection(session.protectPath(storePath), signal);
					}
				}
			)
		);
	}

	return runProtectedStreamedBuildPush(
		options,
		reporter,
		dependencies,
		preflight,
		alreadyProtectedBatchStore(dependencies.store),
		() => Promise.resolve()
	);
}

async function runProtectedStreamedBuildPush(
	options: BuildPushRunOptions,
	reporter: Reporter,
	dependencies: BuildPushDependencies,
	preflight: BuildPushPreflight,
	batchStore: BatchStore,
	protectEventPaths: (
		storePaths: readonly StorePathString[],
		signal: AbortSignal
	) => Promise<void>
): Promise<BuildReceiptV3> {
	const startedAt = (dependencies.now ?? Date.now)();
	const plan = preflight.runtimePlan;
	const targetLinkDirectory = `${plan.directory}-targets`;
	const childRuntimeDirectory = path.join(plan.directory, 'child');
	const rootLinkDirectory =
		preflight.outputProtection.kind === 'daemonless-gc-roots'
			? preflight.outputProtection.rootLinkDirectory
			: undefined;
	let roots: RootLinkDirectory | undefined;
	let batcher: BuildOutputBatcher;
	let listener: BuildEventListener;
	const builtPaths = new BuiltPaths();
	const divergences = new BuildOutputDivergences(
		options.divergencePolicy,
		(info) => builtPaths.has(info)
	);

	let maxQueueDepth = 0;
	const compression = new CompressionTotals();
	const transfer = new TransferTotals();
	const uploads = new BuildUploadTotals();
	const reportUpload = uploadReporter(reporter, compression, transfer, uploads);
	const hookScriptPath = path.join(plan.directory, hookScriptFileName);
	// Share one commit session between streaming and reconciliation so the server
	// applies one credit budget across the whole run.
	const commitOptions: CommitOptions = {
		...(options.waitTimeoutSeconds !== undefined && {
			timeoutSeconds: options.waitTimeoutSeconds
		}),
		onWaiting: capacityWaitReporter(reporter)
	};
	const removeRuntimeDirectory =
		dependencies.removeRuntimeDirectory ?? removeInvocationRuntimeDirectory;
	let session: CommitSession | undefined;

	try {
		await createRuntimeDirectory(plan.directory);
		session = await dependencies.client.openCommitSession?.(commitOptions);

		if (rootLinkDirectory !== undefined) {
			roots = await createRootLinkDirectory(
				rootLinkDirectory,
				path.join(plan.directory, 'root.sock')
			);
		}

		if (options.invocation.kind === 'constructed') {
			await createRuntimeDirectory(targetLinkDirectory);
		}
		await createRuntimeDirectory(childRuntimeDirectory);

		await writeFile(
			hookScriptPath,
			renderHookScript({
				invocationId: dependencies.invocationId,
				helperPath: preflight.helperPath,
				socketPath: plan.socketPath,
				...(rootLinkDirectory !== undefined && { rootLinkDirectory })
			}),
			{ mode: 0o700 }
		);

		batcher = new BuildOutputBatcher({
			store: batchStore,
			client: dependencies.client,
			...(options.runRoot !== undefined && { runRoot: options.runRoot }),
			commitOptions,
			...(session !== undefined && { session }),
			...(dependencies.createNarArchive !== undefined && {
				createNarArchive: dependencies.createNarArchive
			}),
			...(dependencies.compressNar !== undefined && {
				compressNar: dependencies.compressNar
			}),
			...(options.uploadConcurrency !== undefined && {
				uploadConcurrency: options.uploadConcurrency
			}),
			uploadReport: reportUpload,
			divergences
		});
		listener = await BuildEventListener.listen({
			socketPath: plan.socketPath,
			storeDirectory: dependencies.storeDirectory,
			onEvent: async (event, signal) => {
				builtPaths.addPaths(event.outputPaths);

				if (event.outputProtection === 'failed') {
					return;
				}

				await protectEventPaths(event.outputPaths, signal);

				if (options.publicationScope === undefined) {
					for (const outputPath of event.outputPaths) {
						batcher.enqueue(outputPath);
					}
				}

				maxQueueDepth = Math.max(maxQueueDepth, batcher.candidates.length);
			},
			onRejected: (error) => {
				const label =
					error instanceof BuildEventHandlingError
						? 'Could not protect completed outputs'
						: 'Could not read completed outputs from the build hook';
				const reason =
					error instanceof BuildEventHandlingError &&
					error.cause instanceof Error
						? error.cause.message
						: error.message;

				reporter.warn(label, {
					value: reason,
					humanMessage:
						error instanceof BuildEventHandlingError
							? `Completed outputs could not be kept in the local store: ${formatHumanError(error.cause, { debug: reporter.presentation === 'debug' })}`
							: `Could not identify completed outputs for publication: ${formatHumanError(error, { debug: reporter.presentation === 'debug' })}`
				});
			}
		});
	} catch (error) {
		return withCleanups(() => {
			throw error;
		}, [
			() => roots?.close() ?? Promise.resolve(),
			() => {
				session?.close();

				return Promise.resolve();
			},
			() => removeRuntimeDirectory(plan.directory),
			() => removeRuntimeDirectory(targetLinkDirectory)
		]);
	}

	return withCleanups(async () => {
		const environment = environmentWithPostBuildHook(
			dependencies.environment ?? process.env,
			hookScriptPath
		);
		const {
			exit: childExit,
			attempts,
			preExisting = [],
			terminalFailure: dependencyFailure
		} = await reporter.phase(buildPushPhases.build, () =>
			runInvocation(
				options.invocation,
				environment,
				childRuntimeDirectory,
				dependencies,
				targetLinkDirectory
			)
		);
		dependencies.buildFinished?.();
		const exit = buildExit(childExit, attempts);

		// Every helper has connected by the time the child exits, though its
		// message may still be undelivered. Quiescing the endpoint first makes
		// the accepted set complete, so every event the batcher uploads is
		// also reconciled, retained and receipted.
		await listener.drain();

		const accepted = listener.accepted;
		const eventPaths = orderedUnique(
			accepted.flatMap((event) => event.outputPaths)
		);
		const selectedTargetPaths =
			options.invocation.kind === 'constructed'
				? await outLinkTargets(targetLinkDirectory)
				: undefined;
		const subjects = await attributeSubjects(
			options.invocation,
			dependencies,
			attempts,
			options.invocation.kind === 'constructed' &&
				options.invocation.build.rebuild === true &&
				exit.status === 0
				? orderedUnique([...eventPaths, ...(selectedTargetPaths ?? [])])
				: eventPaths,
			preExisting,
			true
		);
		const terminalFailure =
			dependencyFailure ??
			terminalFailureFor(options.invocation, attempts, exit);
		const observedDerivations = new Set(
			attempts.flatMap((attempt) =>
				parseBuildActivities(attempt.log).map((activity) => activity.derivation)
			)
		);

		// A hook event can be lost. The build log and the recovered subjects
		// still show which paths this run built.
		builtPaths.addDerivations(observedDerivations);
		builtPaths.addPaths(builtSubjectPaths(subjects));

		return settleRun(options, reporter, dependencies, {
			observedDerivations,
			mode: 'streamed',
			exit,
			batcher,
			divergences,
			compression,
			transfer,
			uploads,
			startedAt,
			reportUpload,
			commitOptions,
			...(session !== undefined && { session }),
			maxQueueDepth,
			eventPaths,
			subjects,
			copiedFrom: watchedCopySources(attempts.map((attempt) => attempt.log)),
			...(selectedTargetPaths !== undefined && { selectedTargetPaths }),
			...(terminalFailure !== undefined && { terminalFailure })
		});
	}, [
		() => listener.drain(),
		() => batcher.stop(),
		() => {
			session?.close();

			return Promise.resolve();
		},
		() => roots?.close() ?? Promise.resolve(),
		() => listener.close(),
		() => removeRuntimeDirectory(plan.directory),
		() => removeRuntimeDirectory(targetLinkDirectory)
	]);
}

// A user-supplied command runs exactly once, its semantics untouched; a
// constructed invocation runs under the bounded attempt loop with a
// per-attempt activity log.
async function runInvocation(
	invocation: BuildInvocation,
	environment: ChildEnvironment,
	runtimeDirectory: string,
	dependencies: BuildPushDependencies,
	targetLinkDirectory: string
): Promise<BuildExecution> {
	if (invocation.kind === 'command') {
		const exit = await superviseBuild({
			command: invocation.command,
			environment,
			runtimeDirectory,
			...(dependencies.signalSource !== undefined && {
				signalSource: dependencies.signalSource
			}),
			...(dependencies.removeRuntimeDirectory !== undefined && {
				removeRuntimeDirectory: dependencies.removeRuntimeDirectory
			})
		});

		return { exit, attempts: [] };
	}

	if (
		invocation.build.rebuild === true &&
		discoverNixStoreConfig({ ...defaultNixConfigEnvironment, env: environment })
			.building.builders !== undefined
	) {
		throw new BuildRebuildRemoteDispatchError();
	}

	const dependencyAttempts: BuildExecutionAttempt[] = [];
	const requiredDependencies = invocation.build.dependencyBuilds ?? [];
	for (const [dependencyIndex, dependency] of requiredDependencies.entries()) {
		const candidate = await runDependencyBuild(
			dependency,
			invocation.build,
			environment,
			runtimeDirectory,
			dependencies,
			path.join(
				path.dirname(runtimeDirectory),
				'dependency-out-links',
				String(dependencyIndex)
			)
		);
		appendBuildAttempts(dependencyAttempts, candidate.attempts);
		if (!candidate.isRealised) {
			return {
				exit: candidate.exit,
				attempts: dependencyAttempts,
				terminalFailure: { kind: 'command' }
			};
		}
	}

	if (invocation.build.installables.length === 0) {
		return {
			exit: { status: 0, signal: undefined },
			attempts: dependencyAttempts
		};
	}

	const target =
		invocation.build.rebuild === true
			? await runRebuild(
					invocation.build,
					environment,
					runtimeDirectory,
					dependencies,
					targetLinkDirectory
				)
			: await runConstructedBuild(
					invocation.build,
					environment,
					runtimeDirectory,
					dependencies,
					path.join(targetLinkDirectory, outLinkName)
				);
	const terminalFailure =
		target.terminalFailure ??
		terminalFailureFor(invocation, target.attempts, target.exit);
	appendBuildAttempts(dependencyAttempts, target.attempts);
	return {
		...target,
		attempts: dependencyAttempts,
		...(terminalFailure !== undefined && { terminalFailure })
	};
}

interface BuildExecutionAttempt extends SupervisedAttempt {
	readonly verifiedOutputs?: readonly VerifiedBuildOutput[];
}

interface BuildExecution {
	readonly terminalFailure?: TerminalBuildFailureInput;
	readonly preExisting?: readonly string[];
	readonly exit: ChildExit;
	readonly attempts: readonly BuildExecutionAttempt[];
}

interface DependencyBuildExecution extends BuildExecution {
	readonly isRealised: boolean;
}

async function runDependencyBuild(
	dependency: NonNullable<ConstructedBuild['dependencyBuilds']>[number],
	build: ConstructedBuild,
	environment: ChildEnvironment,
	runtimeDirectory: string,
	dependencies: BuildPushDependencies,
	linkDirectory: string
): Promise<DependencyBuildExecution> {
	const attempts: BuildExecutionAttempt[] = [];
	let lastExit: ChildExit = { status: 1, signal: undefined };
	for (const [
		candidateIndex,
		installable
	] of dependency.installables.entries()) {
		const candidateLinks = path.join(linkDirectory, String(candidateIndex));
		await createRuntimeDirectory(candidateLinks);
		const candidate = await runConstructedBuild(
			{
				installables: [installable],
				...(build.attempts !== undefined && { attempts: build.attempts }),
				...(build.maxJobs !== undefined && { maxJobs: build.maxJobs })
			},
			environment,
			runtimeDirectory,
			dependencies,
			path.join(candidateLinks, outLinkName)
		);
		appendBuildAttempts(attempts, candidate.attempts);
		lastExit = candidate.exit;
		if (
			candidate.exit.signal !== undefined ||
			candidate.exit.status === 127 ||
			candidate.exit.status === undefined
		) {
			return { exit: candidate.exit, attempts, isRealised: false };
		}
		const valid = await dependencies.store.queryValidPaths([dependency.path]);
		if (valid.includes(dependency.path)) {
			return { exit: candidate.exit, attempts, isRealised: true };
		}
	}
	return {
		exit: { ...lastExit, status: lastExit.status === 0 ? 1 : lastExit.status },
		attempts,
		isRealised: false
	};
}

async function runConstructedBuild(
	build: ConstructedBuild,
	environment: ChildEnvironment,
	runtimeDirectory: string,
	dependencies: BuildPushDependencies,
	outLink?: string
): Promise<BuildExecution> {
	await createRuntimeDirectory(runtimeDirectory);
	return superviseAttemptedBuild({
		command: (logFile) => constructedNixCommand(build, logFile, outLink),
		attempts: build.attempts ?? defaultBuildAttempts,
		canRetry: (attempt) => canRetryBuild(attempt.log, dependencies.store),
		environment,
		runtimeDirectory,
		...(dependencies.signalSource !== undefined && {
			signalSource: dependencies.signalSource
		}),
		...(dependencies.nextAttemptId !== undefined && {
			nextAttemptId: dependencies.nextAttemptId
		}),
		...(dependencies.startDelay !== undefined && {
			startDelay: dependencies.startDelay
		}),
		...(dependencies.removeRuntimeDirectory !== undefined && {
			removeRuntimeDirectory: dependencies.removeRuntimeDirectory
		})
	});
}

async function runRebuild(
	build: ConstructedBuild,
	environment: ChildEnvironment,
	runtimeDirectory: string,
	dependencies: BuildPushDependencies,
	targetLinkDirectory: string
): Promise<BuildExecution> {
	const declaredByTarget = new Map<string, readonly string[]>();
	for (const installable of build.installables) {
		declaredByTarget.set(
			installable,
			await declaredOutputs(
				{ ...build, installables: [installable] },
				dependencies.store
			)
		);
	}
	const initiallyValid = new Set(
		await dependencies.store.queryValidPaths(
			declaredByTarget.values().toArray().flat()
		)
	);
	const normal = await runConstructedBuild(
		{ ...build, rebuild: false },
		environment,
		runtimeDirectory,
		dependencies,
		path.join(targetLinkDirectory, outLinkName)
	);
	if (normal.exit.status !== 0) {
		return { ...normal, preExisting: [...initiallyValid] };
	}

	const attempts = [...normal.attempts];
	const completed = new Set<string>(
		normal.attempts
			.filter((attempt) => attempt.exit.status === 0)
			.flatMap((attempt) =>
				parseBuildActivities(attempt.log)
					.filter((activity) => activity.machine === '')
					.map((activity) => activity.derivation)
			)
	);
	const linked = await outLinkTargets(targetLinkDirectory);
	const finalInfos = await dependencies.store.queryValidPathsInfo(linked);
	let failure: ChildExit | undefined;

	for (const [index, installable] of build.installables.entries()) {
		let selected = declaredByTarget.get(installable) ?? [];
		if (selected.length === 0) {
			const derivation = derivationPathOf(installable);
			selected =
				build.installables.length === 1
					? linked
					: finalInfos
							.filter(
								(info) =>
									derivation !== undefined && info.deriver === derivation
							)
							.map((info) => info.storePath);
		}
		if (selected.length === 0) {
			const links = path.join(targetLinkDirectory, String(index));
			await createRuntimeDirectory(links);
			const resolved = await runConstructedBuild(
				{ ...build, installables: [installable], rebuild: false },
				environment,
				runtimeDirectory,
				dependencies,
				path.join(links, outLinkName)
			);
			appendBuildAttempts(attempts, resolved.attempts);
			if (resolved.exit.status !== 0) {
				return {
					exit: resolved.exit,
					attempts,
					preExisting: [...initiallyValid]
				};
			}
			for (const attempt of resolved.attempts) {
				if (attempt.exit.status === 0) {
					for (const activity of parseBuildActivities(attempt.log)) {
						if (activity.machine === '') {
							completed.add(activity.derivation);
						}
					}
				}
			}
			selected = await outLinkTargets(links);
		}

		const infos = await dependencies.store.queryValidPathsInfo(selected);
		const requestedDerivation = derivationPathOf(installable);
		const targetDerivations = new Set([
			...(requestedDerivation === undefined ? [] : [requestedDerivation]),
			...infos.flatMap((info) => info.deriver ?? [])
		]);
		if (
			attempts.some(
				(attempt) =>
					attempt.exit.status === 0 &&
					parseBuildActivities(attempt.log).some(
						(activity) =>
							activity.machine !== '' &&
							targetDerivations.has(activity.derivation)
					)
			)
		) {
			throw new BuildRebuildRemoteDispatchError();
		}
		const requiresCheck =
			selected.length === 0 ||
			infos.length !== selected.length ||
			infos.some(
				(info) =>
					initiallyValid.has(info.storePath) ||
					info.deriver === undefined ||
					!completed.has(info.deriver)
			);
		if (!requiresCheck) {
			continue;
		}
		const checked = await runConstructedBuild(
			{ ...build, installables: [installable], rebuild: true },
			environment,
			runtimeDirectory,
			dependencies
		);
		if (checked.exit.status === 0) {
			if (
				checked.attempts.some(
					(attempt) =>
						attempt.exit.status === 0 &&
						parseBuildActivities(attempt.log).some(
							(activity) =>
								activity.machine !== '' &&
								targetDerivations.has(activity.derivation)
						)
				)
			) {
				throw new BuildRebuildRemoteDispatchError();
			}
			const checkedDerivations = new Set<string>(
				checked.attempts
					.filter((attempt) => attempt.exit.status === 0)
					.flatMap((attempt) =>
						parseBuildActivities(attempt.log)
							.filter((activity) => activity.machine === '')
							.map((activity) => activity.derivation)
					)
			);
			if (
				selected.length === 0 ||
				infos.length !== selected.length ||
				infos.some(
					(info) =>
						!checkedDerivations.has(
							derivationPathOf(installable) ?? info.deriver ?? ''
						)
				)
			) {
				throw new BuildObservationMissingError([installable]);
			}
			const checkedInfos =
				await dependencies.store.queryValidPathsInfo(selected);
			if (
				infos.some((info) =>
					checkedInfos.every(
						(checkedInfo) =>
							checkedInfo.storePath !== info.storePath ||
							checkedInfo.deriver !== info.deriver ||
							checkedInfo.narHash.digestHex() !== info.narHash.digestHex()
					)
				)
			) {
				throw new BuildObservationMissingError([installable]);
			}
			const verifiedAttempts = checked.attempts.map((attempt) => {
				if (attempt.exit.status !== 0) {
					return { ...attempt, verifiedOutputs: [] };
				}

				const activities = parseBuildActivities(attempt.log);
				const verifiedOutputs = checkedInfos.flatMap((info) =>
					info.deriver !== undefined &&
					activities.some(
						(activity) =>
							activity.derivation === info.deriver && activity.machine === ''
					)
						? {
								storePath: info.storePath,
								narHash: info.narHash.digestHex(),
								derivation: info.deriver
							}
						: []
				);

				return { ...attempt, verifiedOutputs };
			});
			appendBuildAttempts(attempts, verifiedAttempts);
			continue;
		}
		appendBuildAttempts(attempts, checked.attempts);
		failure ??= checked.exit;
		if (build.keepGoing !== true || checked.exit.signal !== undefined) {
			break;
		}
	}
	return {
		exit: failure ?? normal.exit,
		attempts,
		preExisting: failure === undefined ? [] : [...initiallyValid]
	};
}

function appendBuildAttempts(
	attempts: BuildExecutionAttempt[],
	additional: readonly BuildExecutionAttempt[]
): void {
	const offset = attempts.length;
	attempts.push(
		...additional.map((attempt) => ({
			...attempt,
			attempt: offset + attempt.attempt
		}))
	);
}

// Construct a `nix build` invocation and request an activity log for derivation
// and builder attribution. When provided, the out-link records realised outputs
// and keeps them alive during publication. Streaming hook events identify their
// own outputs and therefore require no out-link.
function constructedNixCommand(
	build: ConstructedBuild,
	logFile: string,
	outLink?: string
): ChildCommand {
	return [
		'nix',
		'build',
		...(build.rebuild === true ? ['--rebuild'] : []),
		...(build.rebuild === true ? ['--option', 'builders', ''] : []),
		...(outLink === undefined ? ['--no-link'] : ['--out-link', outLink]),
		'--option',
		'json-log-path',
		logFile,
		...(build.keepGoing === true ? ['--keep-going'] : []),
		...(build.maxJobs === undefined
			? []
			: ['--max-jobs', String(build.maxJobs)]),
		'--',
		...build.installables
	];
}

// `copySources` returns each store as a plain string, because `@cupboard/nix`
// does not depend on the receipt schemas. Brand the strings here, where they
// become receipt values.
function watchedCopySources(
	logs: readonly string[]
): ReadonlyMap<StorePathString, readonly NixStoreUri[]> {
	return new Map(
		copySources(logs)
			.entries()
			.map(([storePath, sources]) => [
				storePath,
				sources.map((source) => nixStoreUriSchema.parse(source))
			])
	);
}

async function attributeSubjects(
	invocation: BuildInvocation,
	dependencies: BuildPushDependencies,
	attempts: readonly BuildExecutionAttempt[],
	eventPaths: readonly StorePathString[],
	preExisting: readonly string[],
	canAttributeMultipleOutputs: boolean
): Promise<readonly BuildSubjectV3Input[]> {
	if (invocation.kind !== 'constructed' || eventPaths.length === 0) {
		return [];
	}

	const observed: readonly BuildAttempt[] = attempts
		.filter((attempt) => attempt.exit.status === 0)
		.toReversed()
		.map((attempt) => ({
			attempt: attempt.attempt,
			attemptId: attempt.attemptId,
			activities: parseBuildActivities(attempt.log),
			...(attempt.verifiedOutputs !== undefined && {
				verifiedOutputs: attempt.verifiedOutputs
			})
		}));

	if (observed.length === 0) {
		return [];
	}

	const infos = await dependencies.store.queryValidPathsInfo(eventPaths);

	const attributable = canAttributeMultipleOutputs
		? infos
		: Map.groupBy(infos, (info) => info.deriver)
				.values()
				.filter((outputs) => outputs.length === 1)
				.toArray()
				.flat();

	return receiptSubjects(
		observed,
		attributable,
		new Set(preExisting),
		autoBuildStore
	);
}

// Classify a non-zero exit as a target build failure only when a constructed
// invocation requested one installable and emitted build activity. Commands,
// signals, grouped requests, and failures before activity remain command
// failures.
function terminalFailureFor(
	invocation: BuildInvocation,
	attempts: readonly SupervisedAttempt[],
	exit: ChildExit
): TerminalBuildFailureInput | undefined {
	if (exit.status === 0) {
		return undefined;
	}

	if (
		invocation.kind === 'constructed' &&
		invocation.build.installables.length === 1 &&
		exit.status !== undefined &&
		attempts.some((attempt) => parseBuildActivities(attempt.log).length > 0)
	) {
		const firstFailingDerivation = firstBuildFailure(
			attempts.map((attempt) => attempt.log)
		);
		return {
			kind: 'target-build',
			failedTargets: [...invocation.build.installables],
			...(firstFailingDerivation !== undefined && {
				failedDerivations: invocation.build.installables.map((target) => ({
					target,
					derivation: firstFailingDerivation
				}))
			})
		};
	}

	return { kind: 'command' };
}

// Keep the activity logs and out-links in separate run directories. The
// out-links keep realised paths alive while the push reads them, replacing the
// temporary roots that a daemon-backed run would use.
const buildDirectoryName = 'build';
const outLinkDirectoryName = 'out-links';
const outLinkName = 'result';

// Exclude paths that were valid before the build from current-run provenance.
// A user command declares no outputs that can be reconciled, so this mode
// returns the preflight error for one.
async function runReconciledLocalBuildPush(
	options: BuildPushRunOptions,
	reporter: Reporter,
	dependencies: BuildPushDependencies,
	reason: UntrustedDaemonError
): Promise<BuildReceiptV3> {
	const { invocation } = options;
	if (invocation.kind !== 'constructed') {
		throw reason;
	}

	const startedAt = (dependencies.now ?? Date.now)();
	const uploadTotals = new BuildUploadTotals();

	reporter.info(
		buildPushModeDescription({ kind: 'reconciled-local', reason }),
		{
			humanMessage: shouldShowDetails(reporter)
				? buildPushModeDescription({ kind: 'reconciled-local', reason })
				: 'Outputs will be published after the build finishes.'
		}
	);

	const { build } = invocation;
	const directory = planInvocationDirectory({
		...dependencies.runtime,
		invocationId: dependencies.invocationId
	});
	const buildDirectory = path.join(directory, buildDirectoryName);
	const outLinkDirectory = path.join(directory, outLinkDirectoryName);
	const removeRuntimeDirectory =
		dependencies.removeRuntimeDirectory ?? removeInvocationRuntimeDirectory;

	return withCleanups(async () => {
		await createRuntimeDirectory(buildDirectory);
		await createRuntimeDirectory(outLinkDirectory);

		const declared = await declaredOutputs(build, dependencies.store);
		const initiallyValid = await dependencies.store.queryValidPaths(declared);
		const {
			exit: childExit,
			attempts,
			terminalFailure: dependencyFailure
		} = await reporter.phase(buildPushPhases.build, () =>
			runInvocation(
				invocation,
				dependencies.environment ?? process.env,
				buildDirectory,
				dependencies,
				outLinkDirectory
			)
		);
		dependencies.buildFinished?.();
		const exit = buildExit(childExit, attempts);
		const realised = await realisedOutputs(
			outLinkDirectory,
			declared,
			dependencies.store
		);

		const attemptLogs = attempts.map((attempt) => attempt.log);
		const subjects = await attributeSubjects(
			invocation,
			dependencies,
			attempts,
			realised
				.filter((storePath) => declared.includes(storePath))
				.map((storePath) => storePathSchema.parse(storePath)),
			build.rebuild === true && exit.status === 0 ? [] : initiallyValid,
			build.rebuild === true && exit.status === 0
		);
		const terminalFailure =
			dependencyFailure ?? terminalFailureFor(invocation, attempts, exit);
		if (exit.status === 0) {
			requireCompleteProvenance(invocation, realised, subjects);
		}
		let publicationResult: ResultPayload | undefined;
		const publicationReporter: Reporter = {
			...reporter,
			result(payload) {
				if (payload.kind === pushSummaryResultKind) {
					publicationResult = payload;
					return;
				}
				reporter.result(payload);
			}
		};
		let receipt: BuildReceiptV3;
		try {
			receipt = await publishRealised(
				{
					observedDerivations: new Set(
						attempts.flatMap((attempt) =>
							parseBuildActivities(attempt.log).map(
								(activity) => activity.derivation
							)
						)
					),
					realised,
					subjects,
					copiedFrom: watchedCopySources(attemptLogs),
					exit,
					...(terminalFailure !== undefined && { terminalFailure })
				},
				options,
				publicationReporter,
				dependencies,
				uploadTotals
			);
		} catch (error) {
			if (publicationResult !== undefined) {
				reporter.result(publicationResult);
			}
			throw error;
		}

		try {
			await writeReceiptFile(options.receiptFile, receipt);
		} catch (error) {
			if (exit.status !== 0) {
				throw childFailure(exit);
			}

			throw publicationFailure(error);
		}

		const publication = pushSummarySchema.safeParse(
			publicationResult?.data
		).data;
		const uploads = uploadTotals.summary();
		const uploaded = uploads.length;
		reportBuildSummary(
			reporter,
			{
				mode: 'reconciled-local',
				store: dependencies.storeDirectory,
				targetPaths: realised.length,
				intermediatePaths: options.intermediatePaths?.length ?? 0,
				queueDepth: 0,
				uploadedPaths: uploaded,
				uploadedBytes: uploads.reduce(
					(bytes, upload) => bytes + upload.uploadedBytes,
					0
				),
				uploads,
				pathReferences: uploadTotals.references(),
				durationMs: Math.max((dependencies.now ?? Date.now)() - startedAt, 0),
				...(publication !== undefined && { publication }),
				skipped: Math.max(receipt.paths.length - uploaded, 0),
				childExitStatus: childExitCode(exit),
				unconfirmedPaths: []
			},
			[]
		);

		if (exit.status !== 0) {
			throw childFailure(exit);
		}

		await dependencies.settledTargets?.(
			realised
				.filter(
					(storePath) =>
						!receipt.leftUpstream?.includes(storePathSchema.parse(storePath))
				)
				.map((storePath) => storePathSchema.parse(storePath))
		);

		return receipt;
	}, [() => removeRuntimeDirectory(directory)]);
}

// Resolve predictable output paths from derivation installables before the
// build. Outputs from other installable forms are discovered through out-links.
async function declaredOutputs(
	build: ConstructedBuild,
	store: BuildPushStore
): Promise<readonly string[]> {
	const outputs = new Set<string>();

	for (const installable of build.installables) {
		const drvPath = derivationPathOf(installable);

		if (drvPath === undefined) {
			continue;
		}

		const derivation = await store.readDerivation(drvPath);
		const selection = installable.split('^', 2)[1];
		const selectedNames =
			selection === undefined || selection === '*'
				? derivation.outputs.keys()
				: selection.split(',').values();

		for (const name of selectedNames) {
			const output = derivation.outputs.get(name);

			if (output !== undefined) {
				outputs.add(output);
			}
		}
	}

	return outputs.values().toArray();
}

// Combine the out-link targets with declared outputs that are now valid. The
// declared outputs preserve successful results from a partial `--keep-going`
// build even when Nix did not create out-links for them.
async function realisedOutputs(
	outLinkDirectory: string,
	declared: readonly string[],
	store: BuildPushStore
): Promise<readonly string[]> {
	const linked = await outLinkTargets(outLinkDirectory);

	return store.queryValidPaths([...new Set([...linked, ...declared])]);
}

// Read each out-link target instead of parsing Nix's `result`, `result-<n>` and
// `result-<output>` link names.
async function outLinkTargets(
	directory: string
): Promise<readonly StorePathString[]> {
	const entries = await readdir(directory, { withFileTypes: true });
	const targets = await Promise.all(
		entries.map(async (entry) => {
			const file = path.join(directory, entry.name);
			if (entry.isDirectory()) {
				return outLinkTargets(file);
			}
			return entry.isSymbolicLink() ? [await readlink(file)] : [];
		})
	);

	return orderedUnique(
		targets.flat().flatMap((target) => {
			const parsed = storePathSchema.safeParse(target);

			return parsed.success ? parsed.data : [];
		})
	);
}

interface RealisedBuild {
	readonly observedDerivations: ReadonlySet<string>;
	readonly realised: readonly string[];
	readonly subjects: readonly BuildSubjectV3Input[];
	readonly copiedFrom: ReadonlyMap<StorePathString, readonly NixStoreUri[]>;
	readonly exit: BuildExit;
	readonly terminalFailure?: TerminalBuildFailureInput;
}

async function selectRealisedTargets(
	paths: readonly string[],
	subjects: readonly BuildSubjectV3Input[],
	options: BuildPushRunOptions,
	dependencies: BuildPushDependencies,
	observedDerivations: ReadonlySet<string> = new Set()
): ReturnType<typeof selectPublicationPaths> {
	if (
		options.substituter !== 'leave' ||
		(options.invocation.kind === 'constructed' &&
			options.invocation.build.rebuild === true)
	) {
		return {
			published: paths.map((storePath) => storePathSchema.parse(storePath)),
			leftUpstream: []
		};
	}
	const pathInfos = await dependencies.store.queryValidPathsInfo(paths);
	const infos = new Map(pathInfos.map((info) => [info.storePath, info]));
	const byPath = new Map(
		subjects.map((subject) => [subject.storePath, subject])
	);
	return (dependencies.selectPublicationPaths ?? selectPublicationPaths)(
		paths.map((storePath) => {
			const subject = byPath.get(storePathSchema.parse(storePath));
			return {
				storePath,
				origin:
					subject?.origin === 'built' ||
					observedDerivations.has(
						infos.get(storePathSchema.parse(storePath))?.deriver ?? ''
					)
						? 'built'
						: 'store-held',
				...((subject?.derivation ??
					infos.get(storePathSchema.parse(storePath))?.deriver) !==
					undefined && {
					derivation:
						subject?.derivation ??
						infos.get(storePathSchema.parse(storePath))?.deriver
				})
			};
		}),
		{
			substituter:
				options.invocation.kind === 'constructed' &&
				options.invocation.build.rebuild === true
					? 'copy'
					: (options.substituter ?? 'copy'),
			...(options.tenantUrl !== undefined && { tenantUrl: options.tenantUrl }),
			...(dependencies.signal !== undefined && { signal: dependencies.signal })
		}
	);
}

async function clearExcludedRoot(
	selection: PublicationSelection,
	exit: ChildExit,
	options: BuildPushRunOptions,
	dependencies: BuildPushDependencies
) {
	if (
		exit.status !== 0 ||
		options.root === undefined ||
		selection.published.length > 0 ||
		selection.leftUpstream.length === 0
	) {
		return;
	}
	await dependencies.client.setRoot(options.root, {
		targets: [],
		retention: options.retention ?? { kind: 'inherit' }
	});
	return { root: options.root, applied: true, targets: [] };
}

// Publish the reconciled outputs together. A publication failure after a
// successful build uses a classified sysexits code; a failed build preserves
// the child's status.
async function publishRealised(
	built: RealisedBuild,
	options: BuildPushRunOptions,
	reporter: Reporter,
	dependencies: BuildPushDependencies,
	uploadTotals: BuildUploadTotals
): Promise<BuildReceiptV3> {
	const { exit } = built;
	const selection = await selectRealisedTargets(
		built.realised,
		built.subjects,
		options,
		dependencies,
		built.observedDerivations
	);
	const publication = PublicationCollection.of({
		targets: [...selection.published],
		...(options.intermediatePaths !== undefined && {
			intermediatePaths: [...options.intermediatePaths]
		})
	});
	const childExitStatus = childExitCode(exit);

	if (publication.entries.length === 0) {
		try {
			await clearExcludedRoot(selection, exit, options, dependencies);
		} catch (error) {
			if (isAbortError(error)) {
				throw error;
			}
			throw publicationFailure(error);
		}
		return buildReceiptV3Schema.parse({
			version: 3,
			paths: [],
			subjects: [],
			...(selection.leftUpstream.length > 0 && {
				leftUpstream: [...selection.leftUpstream]
			}),
			childExitStatus,
			...(built.terminalFailure !== undefined && {
				terminalFailure: built.terminalFailure
			})
		});
	}

	let published: BuildReceiptV3 | undefined;
	const builtPaths = new BuiltPaths();
	builtPaths.addDerivations(built.observedDerivations);
	builtPaths.addPaths(builtSubjectPaths(built.subjects));
	const divergences = new BuildOutputDivergences(
		options.divergencePolicy,
		(info) => builtPaths.has(info)
	);

	try {
		const shouldRetainTargets = exit.status === 0 && options.root !== undefined;

		published = await runPush(publication, reporter, {
			command: 'cupboard build-push',
			onResolved: (infos) => {
				for (const info of infos) {
					uploadTotals.resolved(info);
				}
			},
			onUploaded: (storePath, upload) => {
				uploadTotals.record(storePath, upload.blob.fileSize);
			},
			credential: dependencies.credential,
			client: dependencies.client,
			nix: dependencies.store,
			buildStore: autoBuildStore,
			copiedFrom: built.copiedFrom,
			retain: shouldRetainTargets,
			...(shouldRetainTargets && { root: options.root }),
			...(shouldRetainTargets && {
				retention: options.retention ?? { kind: 'inherit' }
			}),
			...(options.runRoot !== undefined && { runRoot: options.runRoot }),
			...((options.closure !== undefined ||
				options.publicationScope !== undefined) && {
				closure:
					options.publicationScope === 'closure' || options.closure === true
			}),
			...(options.wait !== undefined && { wait: options.wait }),
			...(options.waitTimeoutSeconds !== undefined && {
				waitTimeoutSeconds: options.waitTimeoutSeconds
			}),
			...(options.uploadConcurrency !== undefined && {
				uploadConcurrency: options.uploadConcurrency
			}),
			...(dependencies.createNarArchive !== undefined && {
				createNarArchive: dependencies.createNarArchive
			}),
			...(dependencies.compressNar !== undefined && {
				compressNar: dependencies.compressNar
			}),
			refuseDivergence: (info: NixValidPathInfo) =>
				divergences.isUnderFailPolicy(info)
		});
	} catch (error) {
		if (isAbortError(error) || error instanceof BuildPublicationFailedError) {
			throw error;
		}

		if (exit.status !== 0) {
			throw childFailure(exit);
		}

		throw publicationFailure(error);
	}

	if (published === undefined) {
		throw publicationFailure(undefined);
	}

	const builtByPath = new Map(
		built.subjects.map((subject) => [subject.storePath, subject])
	);

	return buildReceiptV3Schema.parse({
		...published,
		...(selection.leftUpstream.length > 0 && {
			leftUpstream: [...selection.leftUpstream]
		}),
		subjects: published.subjects.map((subject) => {
			const evidence = builtByPath.get(subject.storePath);

			return evidence?.narHash === subject.narHash &&
				evidence.derivation === subject.derivation
				? evidence
				: subject;
		}),
		childExitStatus,
		...(built.terminalFailure !== undefined && {
			terminalFailure: built.terminalFailure
		})
	});
}

function builtSubjectPaths(
	subjects: readonly BuildSubjectV3Input[]
): readonly StorePathString[] {
	return subjects
		.filter((subject) => subject.origin === 'built')
		.map((subject) => storePathSchema.parse(subject.storePath));
}

// Preserve both parts of the publication exit contract: the sysexits category
// derived from the cause and any unfinished paths reported by the push.
function publicationFailure(cause: unknown): BuildPublicationFailedError {
	const failedPaths =
		cause instanceof PushIncompleteError ? cause.failedPaths : [];
	const classification = classifyPublicationFailures([cause]);

	return new BuildPublicationFailedError(failedPaths, classification.exitCode, {
		cause: classification.cause
	});
}

interface RunFacts {
	readonly observedDerivations: ReadonlySet<string>;
	readonly mode: BuildSummaryInput['mode'];
	readonly exit: BuildExit;
	readonly batcher: BuildOutputBatcher;
	readonly divergences: BuildOutputDivergences;
	readonly compression: CompressionTotals;
	readonly transfer: TransferTotals;
	readonly reportUpload: UploadReport;
	readonly uploads: BuildUploadTotals;
	readonly startedAt: number;
	readonly commitOptions: CommitOptions;
	readonly session?: CommitSession;
	readonly maxQueueDepth: number;
	readonly eventPaths: readonly StorePathString[];
	readonly subjects: readonly BuildSubjectV3Input[];
	readonly copiedFrom: ReadonlyMap<StorePathString, readonly NixStoreUri[]>;
	readonly selectedTargetPaths?: readonly StorePathString[];
	readonly terminalFailure?: TerminalBuildFailureInput;
}

function requireCompleteProvenance(
	invocation: BuildInvocation,
	targetPaths: readonly string[],
	subjects: readonly BuildSubjectV3Input[]
): void {
	if (
		invocation.kind !== 'constructed' ||
		invocation.build.requireProvenance !== true
	) {
		return;
	}

	// Receipts also contain store-held subjects. Require a `built` subject for
	// every target so a path merely found in the store cannot satisfy provenance.
	const claimed = new Set(
		subjects
			.filter((subject) => subject.origin === 'built')
			.map((subject) => subject.storePath)
	);
	const missing = targetPaths.filter((storePath) => !claimed.has(storePath));

	if (missing.length > 0) {
		throw new BuildProvenanceIncompleteError(missing);
	}
}

interface TargetRoots {
	readonly roots: readonly StorePathString[];
	readonly read: (path: StorePathString) => Promise<Derivation>;
}

/**
The derivations of the published targets, and a reader that reads each
derivation once. A target whose derivation the run evaluates but whose output
the run did not publish does not contribute.
*/
async function targetRoots(
	build: ConstructedBuild,
	dependencies: BuildPushDependencies,
	targets: readonly StorePathString[],
	receipt: BuildReceiptV3
): Promise<TargetRoots> {
	const roots = new Set<StorePathString>();
	const terms = new Map<StorePathString, Promise<Derivation>>();
	const read = (path: StorePathString): Promise<Derivation> => {
		const known = terms.get(path);

		if (known !== undefined) {
			return known;
		}

		const term = dependencies.store.readDerivation(path);
		terms.set(path, term);

		return term;
	};
	const evaluated = await (dependencies.targetDerivations ?? targetDerivations)(
		build.installables,
		dependencies.environment ?? process.env,
		dependencies.signal
	);
	for (const [installable, paths] of evaluated) {
		for (const path of paths) {
			const term = await read(path);
			const selection = installable.split('^', 2)[1];
			const names =
				selection === undefined || selection === '*'
					? term.outputs.keys().toArray()
					: selection.split(',');
			if (
				names.some((name) => {
					const output = term.outputs.get(name);
					return output === undefined
						? receipt.subjects.some(
								(subject) =>
									subject.derivation === path &&
									targets.includes(subject.storePath)
							)
						: targets.includes(output);
				})
			) {
				roots.add(path);
			}
		}
	}

	return { roots: [...roots], read };
}

/**
The dependency graph of the derivations of the published targets.
*/
function targetDependencyGraph(
	roots: TargetRoots,
	dependencies: BuildPushDependencies,
	reporter: Reporter
): Promise<DependencyGraph> {
	return reporter.phase('Discovering dependency outputs', (phase) => {
		let checked = 0;
		return dependencyGraph(roots.roots, {
			readDerivation: async (path) => {
				const term = await roots.read(path);
				checked += 1;
				phase.fact('derivations', checked);
				return term;
			},
			...(dependencies.signal !== undefined && {
				signal: dependencies.signal
			})
		});
	});
}

async function publishTenantDependencies(
	options: BuildPushRunOptions,
	dependencies: BuildPushDependencies,
	reporter: Reporter,
	roots: () => Promise<TargetRoots>,
	receipt: BuildReceiptV3
): Promise<BuildReceiptV3> {
	if (
		options.referenceDependencies === false ||
		options.publicationScope !== 'built' ||
		options.tenantUrl === undefined ||
		options.invocation.kind !== 'constructed'
	) {
		return receipt;
	}
	const { dependencyOutputs } = await targetDependencyGraph(
		await roots(),
		dependencies,
		reporter
	);
	const paths = dependencyOutputs
		.map((output) => output.storePath)
		.filter((path) => !receipt.paths.includes(path));
	const tenantUrl = options.tenantUrl;
	const references = await reporter.phase(
		'Checking tenant dependency metadata',
		(phase) =>
			(dependencies.tenantDependencyReferences ?? tenantDependencyReferences)(
				paths,
				{
					tenantUrl,
					sources: tenantReferenceSources(tenantUrl, [
						{ url: options.destinationUrl ?? tenantUrl, paths: [] }
					]),
					onProgress(progress) {
						phase.fact('traceId', progress.traceId);
						phase.fact('source', progress.source);
						phase.fact('mode', progress.mode);
						phase.fact(
							'checked',
							`${String(progress.checked)}/${String(progress.total)}`
						);
						phase.fact('found', progress.found);
						phase.fact('requests', progress.requests);
						phase.fact('inFlight', progress.inFlight);
						phase.fact('elapsed', formatDuration(progress.elapsedMs));
					},
					...(dependencies.signal !== undefined && {
						signal: dependencies.signal
					})
				}
			)
	);
	if (references.length === 0) {
		return receipt;
	}
	const prepared = parseReferenceManifest(
		JSON.stringify({ version: 1, paths: references })
	);
	const collection = PublicationCollection.of({
		targets: [],
		references: prepared
	});
	const sources = references.map((reference) => new URL(reference.source));
	const client =
		(await dependencies.referenceClient?.(sources)) ?? dependencies.client;
	const publication = await runPush(collection, reporter, {
		command: 'cupboard build-push',
		credential: dependencies.credential,
		client,
		nix: dependencies.store,
		buildStore: autoBuildStore,
		referenceReceipt: true,
		retain: false,
		...(options.runRoot !== undefined && { runRoot: options.runRoot }),
		...(options.wait !== undefined && { wait: options.wait }),
		...(options.waitTimeoutSeconds !== undefined && {
			waitTimeoutSeconds: options.waitTimeoutSeconds
		})
	});
	if (publication === undefined) {
		throw new Error('Reference publication did not return a receipt');
	}
	return mergedReceipt(receipt, publication);
}

function mergedReceipt(
	receipt: BuildReceiptV3,
	publication: BuildReceiptV3
): BuildReceiptV3 {
	return buildReceiptV3Schema.parse({
		...receipt,
		paths: [...receipt.paths, ...publication.paths].toSorted(byCodeUnit),
		subjects: [...receipt.subjects, ...publication.subjects].toSorted(
			(left, right) => byCodeUnit(left.storePath, right.storePath)
		),
		uploaded: [
			...(receipt.uploaded ?? []),
			...(publication.uploaded ?? [])
		].toSorted(byCodeUnit)
	});
}

/**
Publishes, from the local store, the paths that consumers of the run's
publication need when no cache that they can use serves them: the runtime
closure of each published path that the local store has, and the build
inputs of each published target that is a local build. `publishRequiredPaths`
decides which paths consumers need.
*/
async function publishUnservedRequiredPaths(
	options: BuildPushRunOptions,
	dependencies: BuildPushDependencies,
	reporter: Reporter,
	publication: {
		readonly roots: () => Promise<TargetRoots>;
		readonly targets: readonly StorePathString[];
		readonly uploaded: readonly StorePathString[];
		readonly uploads: BuildUploadTotals;
		readonly divergences: BuildOutputDivergences;
	},
	receipt: BuildReceiptV3
): Promise<BuildReceiptV3> {
	if (
		options.publicationScope !== 'built' ||
		options.invocation.kind !== 'constructed' ||
		(publication.uploaded.length === 0 &&
			publication.targets.length === 0 &&
			receipt.paths.length === 0)
	) {
		return receipt;
	}

	const { store } = dependencies;
	const roots = await publication.roots();
	const graph = await localBuildGraph(roots.roots, {
		readDerivation: roots.read,
		realisedOutputs: storeRealisedOutputs(store),
		...(dependencies.signal !== undefined && { signal: dependencies.signal })
	});
	warnUncheckedBuildInputs(reporter, {
		actor: 'build-push',
		noun: 'target',
		targets: roots.roots.filter((root) => hasUnresolvedLocalBuild(root, graph))
	});

	let merged = receipt;
	const result = await reporter.phase(
		'Publishing required paths that no cache serves',
		async (phase) => {
			const found = await publishRequiredPaths(
				{
					uploaded: publication.uploaded,
					targets: publication.targets,
					graph,
					published: new Set(receipt.paths),
					diverged: new Set(
						publication.divergences
							.list()
							.map((divergence) => divergence.storePath)
					)
				},
				{
					references: async (storePath) => {
						const info = await store.queryPathInfo(storePath);

						return info.references;
					},
					destinationReferences: (paths) =>
						destinationReferences(paths, options, dependencies),
					upstreamServed: dependencies.upstreamServed,
					validPaths: async (paths) => {
						const valid = await store.queryValidPaths(paths);

						return new Set(
							valid.map((storePath) => storePathSchema.parse(storePath))
						);
					},
					publish: async (paths) => {
						const conceded = new Set<StorePathString>();
						const pushed = await runPush(
							PublicationCollection.of({
								targets: [],
								intermediatePaths: [...paths]
							}),
							reporter,
							{
								command: 'cupboard build-push',
								credential: dependencies.credential,
								client: dependencies.client,
								nix: store,
								buildStore: autoBuildStore,
								retain: false,
								onUploaded: (storePath, upload) => {
									publication.uploads.record(storePath, upload.blob.fileSize);
								},
								refuseDivergence: (info: NixValidPathInfo) =>
									publication.divergences.isUnderFailPolicy(info),
								onConceded: (storePath) => {
									conceded.add(storePath);
								},
								...(options.runRoot !== undefined && {
									runRoot: options.runRoot
								}),
								...(options.wait !== undefined && { wait: options.wait }),
								...(options.waitTimeoutSeconds !== undefined && {
									waitTimeoutSeconds: options.waitTimeoutSeconds
								}),
								...(options.uploadConcurrency !== undefined && {
									uploadConcurrency: options.uploadConcurrency
								}),
								...(dependencies.createNarArchive !== undefined && {
									createNarArchive: dependencies.createNarArchive
								}),
								...(dependencies.compressNar !== undefined && {
									compressNar: dependencies.compressNar
								})
							}
						);

						if (pushed === undefined) {
							throw new RequiredPathPublicationMissingError();
						}

						merged = mergedReceipt(merged, pushed);

						return conceded;
					}
				}
			);

			phase.fact('published', formatCount(found.published.length), {
				humanLabel: 'Paths published'
			});
			phase.fact('upstream', formatCount(found.upstream.length), {
				humanLabel: 'Paths on upstream caches'
			});

			return found;
		}
	);

	if (result.unavailable.length > 0) {
		reporter.warn('cannot publish every required path', {
			value: unavailableMessage(result.unavailable)
		});
	}

	if (result.undescribed.length > 0) {
		reporter.warn("cannot read the destination's copy", {
			value: undescribedMessage(result.undescribed)
		});
	}

	return merged;
}

/**
The most paths that a required-path warning lists by name.
*/
const listedPaths = 10;

/**
The runtime references of the destination's copy of each path, read from its
narinfo in the destination.
*/
async function destinationReferences(
	paths: readonly StorePathString[],
	options: BuildPushRunOptions,
	dependencies: BuildPushDependencies
): Promise<ReadonlyMap<StorePathString, readonly StorePathString[]>> {
	const destination = options.destinationUrl ?? options.tenantUrl;

	if (destination === undefined) {
		return new Map();
	}

	const copies = await (
		dependencies.tenantDependencyReferences ?? tenantDependencyReferences
	)(paths, {
		sources: [{ url: destination, paths: [] }],
		...(options.tenantUrl !== undefined && { tenantUrl: options.tenantUrl }),
		...(dependencies.signal !== undefined && { signal: dependencies.signal })
	});

	return new Map(
		copies.map((copy) => {
			const narInfo = NarInfo.parse(copy.narinfo);
			const storeDirectory = narInfo.storePath.storeDirectory;

			return [
				copy.storePath,
				narInfo.references.map((reference) =>
					storePathSchema.parse(`${storeDirectory}/${reference}`)
				)
			];
		})
	);
}

function undescribedMessage(paths: readonly StorePathString[]): string {
	const subject =
		paths.length === 1
			? "1 path differs from the destination's copy, and the destination returned no narinfo for it, so build-push checked the references of the local copy"
			: `${formatCount(paths.length)} paths differ from the destination's copies, and the destination returned no narinfo for them, so build-push checked the references of the local copies`;
	const listed = paths.slice(0, listedPaths).join(' ');
	const others = paths.length - listedPaths;

	return `${subject}: ${listed}${others > 0 ? `, and ${formatCount(others)} more` : ''}`;
}

function unavailableMessage(paths: readonly StorePathString[]): string {
	const subject =
		paths.length === 1
			? '1 path that consumers need is'
			: `${formatCount(paths.length)} paths that consumers need are`;
	const listed = paths.slice(0, listedPaths).join(' ');
	const others = paths.length - listedPaths;

	return `${subject} in no cache and not in the local store: ${listed}${others > 0 ? `, and ${formatCount(others)} more` : ''}`;
}

async function settleRun(
	options: BuildPushRunOptions,
	reporter: Reporter,
	dependencies: BuildPushDependencies,
	facts: RunFacts
): Promise<BuildReceiptV3> {
	const { exit, batcher } = facts;

	try {
		await reporter.phase(
			buildPushPhases.queue,
			(ctx) => {
				ctx.fact('accepted', formatCount(facts.eventPaths.length), {
					humanLabel: 'completed paths observed'
				});
				ctx.fact('queue depth', formatCount(facts.maxQueueDepth), {
					level: 'debug'
				});
			},
			{ humanLabel: 'Publishing completed outputs' }
		);

		await reporter.phase(
			buildPushPhases.upload,
			async (ctx) => {
				await batcher.drain();
				ctx.fact('outcomes', formatCount(batcher.outcomes.size), {
					level: 'debug'
				});
				ctx.fact('remaining', formatCount(batcher.candidates.length), {
					humanLabel: 'paths still waiting'
				});
			},
			{ humanLabel: 'Uploading missing paths' }
		);

		const declaredIntermediates = new Set(options.intermediatePaths);
		const targetPaths =
			facts.selectedTargetPaths ??
			facts.eventPaths.filter(
				(eventPath) => !declaredIntermediates.has(eventPath)
			);
		const selection = await selectRealisedTargets(
			targetPaths,
			facts.subjects,
			options,
			dependencies,
			facts.observedDerivations
		);
		const publishedTargets = selection.published;
		const targetSet = new Set(targetPaths);
		const dependencyPaths = await realisedDependencyBuilds(
			options,
			dependencies
		);
		const intermediates = new Set([
			...declaredIntermediates,
			...(options.publicationScope === undefined ||
			options.publicationScope === 'built'
				? facts.eventPaths.filter((eventPath) => !targetSet.has(eventPath))
				: []),
			...dependencyPaths.filter((storePath) => !targetSet.has(storePath))
		]);
		const targets: readonly ReconcileTarget[] = publishedTargets.map(
			(targetPath) => ({
				installable: targetPath,
				expectedPath: targetPath,
				...(options.root !== undefined && { root: options.root })
			})
		);
		if (exit.status === 0) {
			requireCompleteProvenance(
				options.invocation,
				targetPaths,
				facts.subjects
			);
		}

		let result = await reporter.phase(
			buildPushPhases.reconcile,
			async (ctx) => {
				if (options.wait !== false) {
					const now = dependencies.now ?? Date.now;
					const verdictStartedAt = now();
					let settledVerdicts = 0;
					const reportVerdicts = (): void => {
						ctx.fact('pending verdicts', batcher.pendingCommits);
						ctx.fact('settled verdicts', settledVerdicts);
						ctx.fact('verdict wait', formatDuration(now() - verdictStartedAt));
					};
					reportVerdicts();
					const heartbeat = setInterval(reportVerdicts, 10_000);
					try {
						await batcher.settleCommits(dependencies.signal, () => {
							settledVerdicts += 1;
							reportVerdicts();
						});
					} finally {
						clearInterval(heartbeat);
					}
				}
				const closureIntermediates = await closureExpansion(
					options,
					dependencies,
					publishedTargets
				);
				const reconciled = await reconcileBuild({
					targets,
					outcomes: batcher.outcomes,
					candidates: batcher.candidates,
					snapshot: { derivations: new Map() },
					intermediatePaths: [...intermediates, ...closureIntermediates],
					store: dependencies.store,
					client: dependencies.client,
					...(options.runRoot !== undefined && {
						runRoot: options.runRoot
					}),
					retention: options.retention ?? { kind: 'inherit' },
					...(options.wait !== undefined && { wait: options.wait }),
					commitOptions: facts.commitOptions,
					...(facts.session !== undefined && { session: facts.session }),
					...(options.uploadConcurrency !== undefined && {
						uploadConcurrency: options.uploadConcurrency
					}),
					...(dependencies.createNarArchive !== undefined && {
						createNarArchive: dependencies.createNarArchive
					}),
					...(dependencies.compressNar !== undefined && {
						compressNar: dependencies.compressNar
					}),
					...(facts.subjects.length > 0 && { subjects: facts.subjects }),
					uploadReport: facts.reportUpload,
					copiedFrom: facts.copiedFrom,
					childExitStatus: childExitCode(exit),
					...(facts.terminalFailure !== undefined && {
						terminalFailure: facts.terminalFailure
					}),
					divergences: facts.divergences
				});

				ctx.fact('servable', formatCount(reconciled.receipt.paths.length), {
					humanLabel: 'available paths'
				});
				ctx.fact('failed', formatCount(reconciled.receipt.failed?.length ?? 0));

				return reconciled;
			},
			{ humanLabel: 'Checking published outputs' }
		);
		const failedPaths = new Set(
			result.failures.map((failure) => failure.storePath)
		);
		reportDivergences(
			reporter,
			facts.divergences
				.list()
				.filter((divergence) => !failedPaths.has(divergence.storePath))
		);

		if (
			options.publicationScope === 'built' &&
			options.invocation.kind === 'constructed'
		) {
			await writeReceiptFile(options.receiptFile, {
				...result.receipt,
				...(selection.leftUpstream.length > 0 && {
					leftUpstream: [...selection.leftUpstream]
				})
			});
		}

		const { invocation } = options;
		const reconciledReceipt = result.receipt;
		let roots: Promise<TargetRoots> | undefined;
		const rootsOfTargets = (): Promise<TargetRoots> => {
			roots ??=
				invocation.kind === 'constructed'
					? targetRoots(
							invocation.build,
							dependencies,
							publishedTargets,
							reconciledReceipt
						)
					: Promise.resolve({
							roots: [],
							read: (path) => dependencies.store.readDerivation(path)
						});

			return roots;
		};
		const withReferences = await publishTenantDependencies(
			options,
			dependencies,
			reporter,
			rootsOfTargets,
			reconciledReceipt
		);

		result = {
			...result,
			receipt: await publishUnservedRequiredPaths(
				options,
				dependencies,
				reporter,
				{
					roots: rootsOfTargets,
					targets: publishedTargets,
					uploaded: reconciledReceipt.uploaded ?? [],
					uploads: facts.uploads,
					divergences: facts.divergences
				},
				withReferences
			)
		};

		const clearedRoot =
			result.failures.length === 0
				? await clearExcludedRoot(selection, exit, options, dependencies)
				: undefined;
		const settledResult =
			clearedRoot === undefined
				? result
				: { ...result, roots: [...result.roots, clearedRoot] };
		if (settledResult.roots.length > 0) {
			await reporter.phase(
				buildPushPhases.retention,
				(ctx) => {
					const applied = settledResult.roots.filter(
						(root) => root.applied
					).length;

					ctx.fact(
						'roots',
						`${formatCount(applied)}/${formatCount(settledResult.roots.length)} replaced`
					);
				},
				{ humanLabel: 'Updating retention roots' }
			);
		}

		await writeReceiptFile(options.receiptFile, {
			...result.receipt,
			...(selection.leftUpstream.length > 0 && {
				leftUpstream: [...selection.leftUpstream]
			})
		});
		reportSummary(
			reporter,
			dependencies,
			facts,
			targetPaths.length,
			settledResult
		);
		raiseExitContract(exit, result);
		await dependencies.settledTargets?.(publishedTargets);

		return {
			...result.receipt,
			...(selection.leftUpstream.length > 0 && {
				leftUpstream: [...selection.leftUpstream]
			})
		};
	} catch (error) {
		if (
			isAbortError(error) ||
			error instanceof BuildCommandFailedError ||
			error instanceof BuildPublicationFailedError
		) {
			throw error;
		}

		// A build failure takes precedence over a later publication error because
		// callers use the child's status to decide whether to retry the build.
		if (exit.status !== 0) {
			throw childFailure(exit);
		}

		const classification = classifyPublicationFailures([error]);

		throw new BuildPublicationFailedError([], classification.exitCode, {
			cause: classification.cause
		});
	}
}

/**
The paths of the invocation's dependency builds that the store now holds. A
`built` publication publishes them whether the run built them or found them
already valid, because the plan schedules a dependency build only for a path
that the run must publish.
*/
async function realisedDependencyBuilds(
	options: BuildPushRunOptions,
	dependencies: BuildPushDependencies
): Promise<readonly StorePathString[]> {
	if (
		options.publicationScope !== 'built' ||
		options.invocation.kind !== 'constructed'
	) {
		return [];
	}

	const paths = (options.invocation.build.dependencyBuilds ?? []).map(
		(dependency) => dependency.path
	);

	if (paths.length === 0) {
		return [];
	}

	const valid = await dependencies.store.queryValidPaths(paths);

	return valid.map((storePath) => storePathSchema.parse(storePath));
}

async function closureExpansion(
	options: BuildPushRunOptions,
	dependencies: BuildPushDependencies,
	targetPaths: readonly StorePathString[]
): Promise<readonly StorePathString[]> {
	if (
		(options.closure !== true && options.publicationScope !== 'closure') ||
		targetPaths.length === 0
	) {
		return [];
	}

	const targets = new Set(targetPaths);
	const closure = await dependencies.store.resolveClosure(targetPaths);

	return closure
		.map((info) => info.storePath)
		.filter((storePath) => !targets.has(storePath));
}

async function writeReceiptFile(
	receiptFile: string | undefined,
	receipt: BuildReceiptV3
): Promise<void> {
	if (receiptFile === undefined) {
		return;
	}

	await writeFile(receiptFile, `${JSON.stringify(receipt, undefined, '\t')}\n`);
}

function reportSummary(
	reporter: Reporter,
	dependencies: BuildPushDependencies,
	facts: RunFacts,
	targetCount: number,
	result: ReconcileResult
): void {
	const { receipt } = result;
	const uploads = facts.uploads.summary();
	const uploaded = uploads.length;
	const compressionSummary = facts.compression.summary(
		(dependencies.peakRss ?? processPeakRss)()
	);
	const transferSummary = facts.transfer.summary();

	reportBuildSummary(
		reporter,
		{
			mode: facts.mode,
			store: dependencies.storeDirectory,
			targetPaths: targetCount,
			intermediatePaths: facts.eventPaths.length - targetCount,
			queueDepth: facts.maxQueueDepth,
			uploadedPaths: uploaded,
			uploadedBytes: uploads.reduce(
				(bytes, upload) => bytes + upload.uploadedBytes,
				0
			),
			uploads,
			pathReferences: facts.uploads.references(),
			durationMs: Math.max(
				(dependencies.now ?? Date.now)() - facts.startedAt,
				0
			),
			skipped: Math.max(receipt.paths.length - uploaded, 0),
			childExitStatus: childExitCode(facts.exit),
			unconfirmedPaths: [...(receipt.failed ?? [])],
			...(compressionSummary !== undefined && {
				compression: compressionSummary
			}),
			...(transferSummary !== undefined && { transfer: transferSummary })
		},
		result.failures
	);
}

class BuildUploadTotals {
	private readonly bytesByPath = new Map<StorePathString, number>();
	private readonly referencesByPath = new Map<
		StorePathString,
		readonly StorePathString[]
	>();

	resolved(info: NixValidPathInfo): void {
		this.referencesByPath.set(info.storePath, info.references);
	}

	references(): NonNullable<BuildSummaryInput['pathReferences']> {
		return [...this.referencesByPath]
			.toSorted(([left], [right]) => left.localeCompare(right))
			.map(([storePath, references]) => ({
				storePath,
				references: [...references]
			}));
	}

	record(storePath: string, uploadedBytes: number): void {
		const path = storePathSchema.parse(storePath);
		this.bytesByPath.set(
			path,
			(this.bytesByPath.get(path) ?? 0) + uploadedBytes
		);
	}

	summary(): NonNullable<BuildSummaryInput['uploads']> {
		return [...this.bytesByPath]
			.toSorted(([left], [right]) => left.localeCompare(right))
			.map(([storePath, uploadedBytes]) => ({ storePath, uploadedBytes }));
	}
}

function uploadReporter(
	reporter: Reporter,
	compression: CompressionTotals,
	transfer: TransferTotals,
	uploads: BuildUploadTotals
): UploadReport {
	return {
		resolved: (info) => {
			uploads.resolved(info);
		},
		observe: (storePath) =>
			uploadObserver(reporter, StorePath.basename(storePath)),
		completed: (storePath, upload) => {
			uploads.record(storePath, upload.blob.fileSize);
			const name = StorePath.basename(storePath);

			if (upload.transfer !== undefined) {
				transfer.add(upload.transfer);
			}

			if (upload.compression !== undefined) {
				compression.add(upload.compression);
				reportNarCompression(reporter, name, upload.compression);
			}

			reportUploadDuration(reporter, name, upload.durationMs);
		}
	};
}

const failureRowLabels: Readonly<
	Record<
		TargetFailureReason,
		{ readonly paths: string; readonly cause: string }
	>
> = {
	build: { paths: 'Build failed', cause: 'First build failure' },
	upload: { paths: 'Upload failed', cause: 'First upload failure' },
	verification: {
		paths: 'Verification failed',
		cause: 'First verification failure'
	},
	collected: {
		paths: 'Removed from the local store',
		cause: 'First removal error'
	},
	retention: {
		paths: 'Retention not recorded',
		cause: 'First retention failure'
	}
};

const maxFailedPathsPerReason = 10;

// Lists the failed paths for each reason, in a fixed order, with the cause of
// the first failure. The rows appear without `--debug`, so a failed run shows
// what failed and why.
function failureRows(
	reporter: Reporter,
	failures: readonly ReconcileFailure[]
): readonly ResultRow[] {
	const reasons: readonly TargetFailureReason[] = [
		'build',
		'upload',
		'verification',
		'collected',
		'retention'
	];

	return reasons.flatMap((reason) => {
		const group = failures.filter((failure) => failure.reason === reason);
		const [first] = group;

		if (first === undefined) {
			return [];
		}

		const labels = failureRowLabels[reason];
		const names = group
			.slice(0, maxFailedPathsPerReason)
			.map((failure) => StorePath.basename(failure.storePath));
		const hidden = group.length - names.length;

		return [
			{
				label: labels.paths,
				value:
					hidden > 0
						? `${names.join(', ')} and ${formatCount(hidden)} more`
						: names.join(', ')
			},
			...(first.cause === undefined
				? []
				: [
						{
							label: labels.cause,
							value: formatHumanError(first.cause, {
								debug: reporter.presentation === 'debug'
							})
						}
					])
		];
	});
}

function reportBuildSummary(
	reporter: Reporter,
	summary: BuildSummaryInput,
	failures: readonly ReconcileFailure[]
): void {
	const { compression, transfer } = summary;
	const rows: ResultRow[] = [
		{ label: 'Uploaded paths', value: formatCount(summary.uploadedPaths) },
		{
			label: 'Paths without upload',
			value: `${formatCount(summary.skipped)} already available or published from a reusable blob`
		},
		...(summary.uploadedBytes === undefined
			? []
			: [
					{ label: 'Bytes uploaded', value: formatBytes(summary.uploadedBytes) }
				]),
		...(summary.durationMs === undefined
			? []
			: [{ label: 'Duration', value: formatDuration(summary.durationMs) }]),
		{
			label: 'Build exit status',
			value: formatCount(summary.childExitStatus)
		},
		...(compression === undefined ? [] : compressionRows(compression)),
		...(transfer === undefined ? [] : transferRows(transfer)),
		...(summary.unconfirmedPaths.length > 0
			? [
					{
						label: 'Availability not confirmed',
						value: formatCount(summary.unconfirmedPaths.length)
					}
				]
			: []),
		...(summary.publication?.roots ?? []).map((root) => ({
			label: 'Root',
			value: `${root.name}: ${root.expiresAt === undefined ? 'permanent' : formatTimestamp(root.expiresAt)}`
		})),
		...failureRows(reporter, failures)
	];
	const validated = buildSummarySchema.safeParse(summary);

	reporter.result({
		kind: buildSummaryResultKind,
		title: 'Build and publication result',
		data: validated.success ? validated.data : summary,
		rows
	});
}

// The numeric exit contract: a failed build exits with the child's own
// status, or 128 plus its signal number; a successful build with failed
// publication exits with the classified sysexits code. An abort among the
// failure causes is re-raised as the abort so the run exits 130.
function raiseExitContract(exit: BuildExit, result: ReconcileResult): void {
	if (exit.status !== 0) {
		throw childFailure(exit);
	}

	if (result.failures.length === 0) {
		return;
	}

	const causes = result.failures.map((failure) => failure.cause);
	const abort = causes.find((cause) => isAbortError(cause));

	if (abort !== undefined) {
		if (abort instanceof Error) {
			throw abort;
		}

		throw new CliAbortError();
	}

	const classification = classifyPublicationFailures(causes);

	throw new BuildPublicationFailedError(
		result.failures.map((failure) => failure.storePath),
		classification.exitCode,
		{ cause: classification.cause }
	);
}

function orderedUnique(
	paths: readonly StorePathString[]
): readonly StorePathString[] {
	return new Set(paths).values().toArray();
}
