import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { env } from 'node:process';

import { rootLogger } from '@cupboard/logger';
import { discoverNixStoreConfig, type NixBuildSettings } from '@cupboard/nix';
import { parseTenantCacheUrl } from '@cupboard/nix-store/cache-url';
import {
	type CacheScope,
	rootNameMaxLength,
	rootNameSchema,
	type StoreDirectory,
	storePathSchema,
	type StorePathString
} from '@cupboard/nix-store/scalars';
import { byCodeUnit } from '@cupboard/nix-store/store-path';
import { canonicalHref } from '@cupboard/nix-store/url';
import { type AccessKeySecret } from '@cupboard/protocol/access-keys';
import {
	type Cohort,
	type CohortPreFilterDecision,
	type DocumentVersions,
	joinRoot,
	type PlanReferenceOutcome,
	type PublishPlan,
	type PublishPlanDocument,
	publishPlanVersion,
	type PublishTarget,
	publishTargetsSchema,
	type RetainedTarget
} from '@cupboard/protocol/publish-plan';
import {
	type RootBatchResult,
	rootBatchResultSchema,
	type RootEnsureResponse,
	rootEnsureResponseSchema,
	rootSetMaxTargets,
	type RootTarget,
	type RootTargetListings,
	rootTargetListingsSchema,
	rootTargetSchema
} from '@cupboard/protocol/retention';
import {
	createGithubReporter,
	formatDuration,
	parseReporterResults,
	type Reporter,
	type ReporterResultEvent,
	type ResultPayload,
	ResultTable
} from '@cupboard/reporter';
import {
	type ClosedChildProcess,
	observeChildProcess,
	waitForAbortableChildProcess
} from '@cupboard/shared/child-process';
import { mapWithConcurrency } from '@cupboard/shared/concurrency';
import { subprocessTraceEnvironment } from '@cupboard/shared/node-tracing';
import type { Command } from 'commander';
import { z } from 'zod';

import { hasBaseCacheSupport, resolveBaseCache } from '../base-cache.ts';
import {
	builderDescription,
	cohortBuildLocation,
	cohortJobName
} from '../build-location.ts';
import {
	accessKeyInvocation,
	cliVersionCheck,
	cupboardDebugArguments,
	type CupboardInvocation,
	inspectCommandOptions,
	inspectCupboardVersion,
	inspectDocumentVersions,
	isReleaseVersion,
	resolveAccessKey,
	runAfterVersionCheck
} from '../cupboard-run.ts';
import {
	BuildRebuildRemoteDispatchError,
	BuiltPublicationObservationUnsupportedError,
	CommandFailedError,
	ComponentRootTargetLimitError,
	MatrixJobLimitError,
	MeasureResultInvalidError,
	MeasureResultMissingError,
	MissingInputError,
	PackCapacityInvalidError,
	PublishRootTargetLimitError,
	PublishTargetsJsonError,
	PublishTargetsSchemaError,
	ReferenceSourceInvalidError,
	RemoteOutputPathUnknownDuringPlanningError,
	RetentionChoiceConflictError,
	RootEnsureCommandError,
	RootEnsureResultInvalidError,
	RootEnsureResultMissingError,
	RootNameInvalidError,
	RootTargetsCommandError,
	RootTargetsResultInvalidError,
	RootTargetsResultMissingError
} from '../errors.ts';
import { type Environment, requireEnvironment, setOutput } from '../inputs.ts';
import {
	basicCredentialForAccessKey,
	isEnabled,
	provided,
	providedAccessKey,
	providedCacheSelection,
	providedChoice,
	providedUrl
} from '../options.ts';
import { packCohorts } from '../packing.ts';
import { exportEncryptedDerivations } from '../plan-archive.ts';
import {
	checkReferenceForCohorts,
	publishReferenceTargets
} from '../plan-reference.ts';
import {
	availableCachePaths,
	cacheProbePaths,
	cohortPreFilterDecision,
	cohortsFor,
	evaluateTargetCoverage,
	evaluateTargets,
	expandComponents,
	isBestEffortCohort,
	type NixEvaluator,
	planPublish,
	type TargetCoverage,
	type TargetEvaluation,
	targetIdentityKey
} from '../publish-plan.ts';
import { assertReleasePlatformSupported } from '../release-platform.ts';
import { cacheUrlFor } from '../substituters.ts';

import {
	runWithLocalDerivationRoots,
	type WithLocalDerivationRoots
} from './build-cohort.ts';

/**
Runs a cupboard command and returns its output. `environment` contains the
variables that the command needs in addition to the action's own.
*/
export type EnsureRunner = (
	...runnerArguments: [
		command: string,
		arguments_: readonly string[],
		signal?: AbortSignal,
		environment?: Environment
	]
) => Promise<{ stdout: string; stderr: string }>;

const maximumCapturedOutputBytes = 16 * 1024 * 1024;

class CapturedCommandError extends CommandFailedError {
	public readonly stdout: string;
	public readonly stderr: string;
	constructor(
		command: string,
		result: ClosedChildProcess,
		stdout: string,
		stderr: string
	) {
		super(command, result.status, {
			detail: result.error?.message,
			...(result.error !== undefined && { cause: result.error }),
			...(result.signal !== undefined && { signal: result.signal })
		});
		this.stdout = stdout;
		this.stderr = stderr;
		this.name = 'CapturedCommandError';
	}
}

/**
The credential for a `root` command: the destination's access key in the
command's environment when the run has one, and the job's OIDC token otherwise.
*/
function rootCommandCredential(
	inputs: Pick<PlanInputs, 'accessKey' | 'audience'>
): CupboardInvocation {
	if (inputs.accessKey !== '') {
		return accessKeyInvocation(inputs.accessKey);
	}

	return {
		arguments: [
			'--github-oidc',
			...(inputs.audience === '' ? [] : ['--audience', inputs.audience])
		],
		environment: {}
	};
}

const defaultEnsureRunner: EnsureRunner = async (
	command,
	arguments_,
	signal,
	environment = {}
) => {
	const debugArguments = await cupboardDebugArguments(command, env, { signal });
	signal?.throwIfAborted();

	const child = spawn(command, [...debugArguments, ...arguments_], {
		stdio: ['ignore', 'pipe', 'pipe'],
		env: { ...env, ...environment, ...subprocessTraceEnvironment() }
	});
	const outputLimit = new AbortController();
	const lifecycleSignal =
		signal === undefined
			? outputLimit.signal
			: AbortSignal.any([signal, outputLimit.signal]);
	const stdout: Buffer[] = [];
	const stderr: Buffer[] = [];
	let stdoutBytes = 0;
	let stderrBytes = 0;
	const capture = (
		chunks: Buffer[],
		chunk: Buffer,
		capturedBytes: number,
		stream: 'stdout' | 'stderr'
	): number => {
		const nextBytes = capturedBytes + chunk.byteLength;

		if (nextBytes > maximumCapturedOutputBytes) {
			outputLimit.abort(
				new Error(
					`${command} ${stream} exceeded ${String(maximumCapturedOutputBytes)} bytes`
				)
			);

			return nextBytes;
		}

		chunks.push(chunk);

		return nextBytes;
	};

	child.stdout.on('data', (chunk: Buffer) => {
		stdoutBytes = capture(stdout, chunk, stdoutBytes, 'stdout');
	});
	child.stderr.on('data', (chunk: Buffer) => {
		stderrBytes = capture(stderr, chunk, stderrBytes, 'stderr');
	});

	const result = await waitForAbortableChildProcess(
		observeChildProcess(child),
		lifecycleSignal
	);
	const capturedStdout = Buffer.concat(stdout).toString('utf8');
	const capturedStderr = Buffer.concat(stderr).toString('utf8');

	if (result.error !== undefined || result.status !== 0) {
		throw new CapturedCommandError(
			command,
			result,
			capturedStdout,
			capturedStderr
		);
	}

	return { stdout: capturedStdout, stderr: capturedStderr };
};
const maximumConcurrentRootEnsures = 8;

const capturedCommandOutputSchema = z.looseObject({
	stdout: z.string().optional(),
	stderr: z.string().optional()
});

interface ReplayedCommandOutput {
	readonly wasReported: boolean;
}

function hasErrorWorkflowCommand(output: string): boolean {
	return /(?:^|\r?\n)::error(?: [^\r\n]*)?::/u.test(output);
}

export function replayCapturedCommandOutput(
	error: unknown
): ReplayedCommandOutput {
	const captured = capturedCommandOutputSchema.safeParse(error);
	const stdout = captured.success ? (captured.data.stdout ?? '') : '';
	const stderr = captured.success ? (captured.data.stderr ?? '') : '';

	if (stdout !== '') {
		process.stdout.write(stdout);
	}

	if (stderr !== '') {
		process.stderr.write(stderr);
	}

	return {
		wasReported:
			hasErrorWorkflowCommand(stdout) || hasErrorWorkflowCommand(stderr)
	};
}

export interface PlanOptions {
	readonly targets?: string;
	readonly url?: string;
	readonly cache?: string;
	readonly rootPrefix?: string;
	readonly ttl?: string;
	readonly permanent?: string;
	readonly referenceSource?: string;
	readonly baseCache?: string;
	readonly audience?: string;
	readonly cupboardPath?: string;
	readonly planFile?: string;
	readonly optimise?: string;
	readonly enablePacking?: string;
	readonly packCapacity?: string;
	readonly maximiseSpace?: string;
	readonly store?: string;
	readonly builders?: string;
	readonly build?: string;
	readonly substituter?: string;
	readonly publish?: string;
	readonly exportDerivations?: string;
}

export interface PlanInputs {
	readonly targets: readonly PublishTarget[];
	readonly url: URL;
	readonly cache: CacheScope;
	readonly rootPrefix: string;
	readonly ttl: string;
	readonly permanent: boolean;
	readonly accessKey: AccessKeySecret | '';
	readonly referenceSource: string;
	/**
	A cache that every consumer of the destination also reads, or the empty
	string. Cohort jobs leave the paths that it serves out of the destination.
	*/
	readonly baseCache: string;
	readonly viewAccessKey: AccessKeySecret | '';
	readonly audience: string;
	readonly cupboardPath: string;
	readonly planFile: string;
	readonly optimise: boolean;
	readonly temporaryDirectory: string;
	readonly enablePacking: boolean;
	readonly packCapacity: number;
	/**
	Whether cohort jobs free disk space when they may build. Without it, every
	cohort keeps `mayBuild` true, and the plan does not ask which outputs the
	reference source serves.
	*/
	readonly maximiseSpace: boolean;
	readonly store: string;
	/**
	The Nix `builders` specification that remote cohorts use. The plan reads
	it only to show the builder's host in job names and in the job summary.
	*/
	readonly builders: string;
	readonly build: 'missing' | 'rebuild';
	readonly substituter: 'leave' | 'copy';
	readonly publish: 'none' | 'outputs' | 'built' | 'closure';
	/**
	Whether the plan writes the derivation closure of its cohorts to an archive
	for the cohort jobs to import.
	*/
	readonly exportDerivations: boolean;
}

/**
Dependencies that callers can replace to run planning without spawning Nix
or Cupboard processes or making network requests.
*/
export interface PlanDependencies {
	readonly buildSettings?: NixBuildSettings;
	readonly evaluator?: NixEvaluator;
	/**
	When omitted, planning reads the store directory from the runner's Nix
	configuration. Nix evaluation reports output paths relative to this
	directory.
	*/
	readonly storeDirectory?: StoreDirectory;
	readonly fetcher?: typeof fetch;
	readonly runner?: EnsureRunner;
	readonly inspectVersion?: typeof inspectCupboardVersion;
	readonly inspectCommandOptions?: typeof inspectCommandOptions;
	readonly inspectDocumentVersions?: typeof inspectDocumentVersions;
	readonly signal?: AbortSignal;
	readonly createArtifactName?: () => string;
	readonly createDerivationArtifactName?: () => string;
	readonly exportEncryptedDerivations?: typeof exportEncryptedDerivations;
	readonly withLocalDerivationRoots?: WithLocalDerivationRoots;
	/**
	When packing is enabled, returns each surviving target's substitutable NAR
	size by attribute. The default runs `cupboard plan measure` against the
	selected build store.
	*/
	readonly measurer?: (
		cohorts: readonly Cohort[],
		evaluations: readonly TargetEvaluation[]
	) => Promise<ReadonlyMap<string, number>>;
}

export function registerPlanCommand(
	program: Command,
	environment: Environment = env,
	signal?: AbortSignal
): void {
	program
		.command('plan')
		.description(
			'Plan a flake publication by checking which targets the cache already serves.'
		)
		.requiredOption('--targets <json>', 'JSON target manifest to evaluate')
		.requiredOption('--url <url>', 'cupboard Worker URL')
		.requiredOption(
			'--cupboard-path <path>',
			'path to the cupboard binary installed by the setup action'
		)
		.requiredOption(
			'--root-prefix <prefix>',
			"prefix used to form each target's retention root"
		)
		.option('--cache <name>', 'Inspect and publish to a named cache.')
		.option('--ttl <ttl>', 'TTL applied when retaining a cached target')
		.option(
			'--permanent <value>',
			'retain cached targets permanently: true or false',
			'false'
		)
		.option(
			'--reference-source <url>',
			'cache URL to publish unchanged targets from'
		)
		.option(
			'--base-cache <url>',
			'cache that every consumer of the destination also reads; targets that it serves are not published'
		)
		.option('--audience <audience>', 'GitHub OIDC audience (defaults to url)')
		.option('--plan-file <path>', 'destination for the detailed JSON plan')
		.option(
			'--optimise <value>',
			'inspect the cache and derivation graph: true or false'
		)
		.option(
			'--enable-packing <value>',
			'combine measured cohorts within a disk budget: true or false'
		)
		.option(
			'--pack-capacity <bytes>',
			'available disk capacity, in bytes, for measured cohort packing'
		)
		.option(
			'--maximise-space <value>',
			'whether cohort jobs free disk space when they may build: true or false'
		)
		.option(
			'--store <uri>',
			'remote ssh-ng store for cohort builds; remote planning requires predictable output paths'
		)
		.option(
			'--builders <spec>',
			"Nix builders specification for remote cohorts, used to show each builder's host"
		)
		.option(
			'--build <mode>',
			'control target builds: missing reuses available outputs; rebuild builds them again'
		)
		.option(
			'--substituter <mode>',
			'control publication of externally substituted targets: leave or copy'
		)
		.option(
			'--publish <scope>',
			'control published paths: none, outputs, built, or closure'
		)
		.option(
			'--export-derivations <value>',
			'write the derivation closure of the planned cohorts to an archive for the cohort jobs: true or false'
		)
		.action((options: PlanOptions) =>
			planAction(options, {
				environment,
				dependencies: {
					...(signal !== undefined && { signal })
				}
			})
		);
}

export function resolvePlanInputs(
	options: PlanOptions,
	environment: Environment
): PlanInputs {
	const declaredTargets = parseTargets(options.targets);

	validateComponentLimits(declaredTargets);

	const targets = expandComponents(declaredTargets);

	const url = providedUrl('url', options.url);

	if (url === undefined) {
		throw new MissingInputError('url');
	}

	const referenceSource = providedUrl(
		'reference-source',
		options.referenceSource
	);
	if (referenceSource !== undefined) {
		try {
			const source = parseTenantCacheUrl(referenceSource);
			const destination = parseTenantCacheUrl(url);
			if (
				canonicalHref(source.tenantUrl) !== canonicalHref(destination.tenantUrl)
			) {
				throw new ReferenceSourceInvalidError();
			}
		} catch (error) {
			if (error instanceof ReferenceSourceInvalidError) {
				throw error;
			}
			throw new ReferenceSourceInvalidError(error);
		}
	}

	const publish = providedChoice(
		'publish',
		options.publish,
		['none', 'outputs', 'built', 'closure'],
		'outputs'
	);
	const cache = providedCacheSelection(options.cache);
	const baseCache = resolveBaseCache(
		options.baseCache,
		cacheUrlFor(url, cache),
		publish
	);
	const rootPrefix = provided(options.rootPrefix);

	if (rootPrefix === undefined) {
		throw new MissingInputError('root-prefix');
	}

	validateTargetRoots(rootPrefix, targets);
	validateTargetOutputLimits(targets);
	validateCohorts(targets);

	const cupboardPath = provided(options.cupboardPath);

	if (cupboardPath === undefined) {
		throw new MissingInputError('cupboard-path');
	}

	assertReleasePlatformSupported();

	const accessKey = resolveAccessKey(
		providedAccessKey('access-key', environment.ACCESS_KEY),
		environment,
		'cache'
	);
	const inputViewAccessKey = providedAccessKey(
		'view-access-key',
		environment.VIEW_ACCESS_KEY
	);
	const viewAccessKey =
		referenceSource === undefined && baseCache === undefined
			? inputViewAccessKey
			: resolveAccessKey(inputViewAccessKey, environment, 'reference-source');

	const temporaryDirectory = requireEnvironment(environment, 'RUNNER_TEMP');
	const isPackingEnabled = isEnabled(
		'enable-packing',
		options.enablePacking,
		false
	);

	const ttl = provided(options.ttl) ?? '';
	const isPermanent = isEnabled('permanent', options.permanent, false);

	if (ttl !== '' && isPermanent) {
		throw new RetentionChoiceConflictError('ttl', 'permanent');
	}

	return {
		targets,
		url,
		cache,
		rootPrefix,
		ttl,
		permanent: isPermanent,
		accessKey,
		referenceSource:
			referenceSource === undefined ? '' : canonicalHref(referenceSource),
		baseCache: baseCache ?? '',
		viewAccessKey,
		audience: provided(options.audience) ?? '',
		cupboardPath,
		optimise: isEnabled('optimise', options.optimise, true),
		temporaryDirectory,
		planFile:
			provided(options.planFile) ??
			path.join(temporaryDirectory, 'cupboard-publish-plan.json'),
		enablePacking: isPackingEnabled,
		packCapacity: resolvePackCapacity(isPackingEnabled, options.packCapacity),
		maximiseSpace: isEnabled('maximise-space', options.maximiseSpace, false),
		store: provided(options.store) ?? '',
		builders: provided(options.builders) ?? '',
		build: providedChoice(
			'build',
			options.build,
			['missing', 'rebuild'],
			'missing'
		),
		substituter: providedChoice(
			'substituter',
			options.substituter,
			['leave', 'copy'],
			'leave'
		),
		publish,
		exportDerivations: isEnabled(
			'export-derivations',
			options.exportDerivations,
			false
		)
	};
}

function resolvePackCapacity(
	isPackingEnabled: boolean,
	value: string | undefined
): number {
	if (!isPackingEnabled) {
		return 0;
	}

	const trimmed = provided(value);

	if (trimmed === undefined) {
		throw new MissingInputError('pack-capacity');
	}

	const parsed = Number(trimmed);

	if (!Number.isSafeInteger(parsed) || parsed <= 0) {
		throw new PackCapacityInvalidError(trimmed);
	}

	return parsed;
}

function validateTargetRoots(
	rootPrefix: string,
	targets: readonly PublishTarget[]
): void {
	for (const target of targets) {
		const root = joinRoot(rootPrefix, target.rootSuffix);

		if (rootNameSchema.safeParse(root).success) {
			continue;
		}

		throw new RootNameInvalidError(target.attr, rootNameMaxLength);
	}
}

function validateTargetOutputLimits(targets: readonly PublishTarget[]): void {
	for (const target of targets) {
		if (target.outputs.length <= rootSetMaxTargets) {
			continue;
		}

		throw new PublishRootTargetLimitError(
			target.attr,
			target.outputs.length,
			rootSetMaxTargets
		);
	}
}

// Validate the aggregate before `expandComponents` replaces it. All components
// share one retention root, so the server must accept the complete component
// list in one update.
function validateComponentLimits(targets: readonly PublishTarget[]): void {
	for (const target of targets) {
		if (
			target.components === undefined ||
			target.components.length <= rootSetMaxTargets
		) {
			continue;
		}

		throw new ComponentRootTargetLimitError(
			target.attr,
			target.components.length,
			rootSetMaxTargets
		);
	}
}

// `cohortsFor` rejects members that use different execution contexts. Run it
// before evaluation so an invalid manifest fails before build work starts.
function validateCohorts(targets: readonly PublishTarget[]): void {
	cohortsFor(targets);
}

export function parseTargets(
	source: string | undefined
): readonly PublishTarget[] {
	const raw = provided(source);

	if (raw === undefined) {
		throw new MissingInputError('targets');
	}

	let value: unknown;

	try {
		value = JSON.parse(raw);
	} catch (error) {
		throw new PublishTargetsJsonError(
			error instanceof SyntaxError ? error : new SyntaxError(String(error))
		);
	}

	const targets = publishTargetsSchema.safeParse(value);

	if (!targets.success) {
		throw new PublishTargetsSchemaError(targets.error);
	}

	return targets.data;
}

export async function planAction(
	options: PlanOptions,
	injected: {
		environment?: Environment;
		reporter?: Reporter;
		dependencies?: PlanDependencies;
	} = {}
): Promise<void> {
	const environment = injected.environment ?? env;
	const reporter = injected.reporter ?? createGithubReporter({ environment });
	const dependencies = injected.dependencies ?? {};
	dependencies.signal?.throwIfAborted();

	const requestedInputs = resolvePlanInputs(options, environment);
	const inputs = {
		...requestedInputs,
		...(await publicationSource(requestedInputs, dependencies))
	};
	if (
		inputs.build === 'rebuild' &&
		inputs.store === '' &&
		(inputs.targets.some((target) => target.remote) ||
			(dependencies.buildSettings ?? discoverNixStoreConfig().building)
				.builders !== undefined)
	) {
		throw new BuildRebuildRemoteDispatchError();
	}
	if (inputs.publish === 'built' && inputs.store !== '') {
		throw new BuiltPublicationObservationUnsupportedError();
	}
	const checkedDependencies: PlanDependencies = {
		...dependencies,
		runner: runAfterVersionCheck(
			dependencies.runner ?? defaultEnsureRunner,
			cliVersionCheck(
				inputs.cupboardPath,
				dependencies.inspectVersion ?? inspectCupboardVersion,
				dependencies.signal
			)
		)
	};

	if (!inputs.exportDerivations) {
		await planResolved(inputs, environment, reporter, checkedDependencies);
		return;
	}

	// The manifest evaluation that created the derivations has exited, so
	// nothing else keeps their closures alive until the export copies them.
	const rootDerivations = [
		...new Set(
			inputs.targets
				.map((target) => target.rootDrvPath)
				.filter((rootDrvPath) => rootDrvPath !== undefined)
				.map((rootDrvPath) => storePathSchema.parse(rootDrvPath))
		)
	].toSorted(byCodeUnit);

	await (dependencies.withLocalDerivationRoots ?? runWithLocalDerivationRoots)(
		rootDerivations,
		() => planResolved(inputs, environment, reporter, checkedDependencies),
		dependencies.signal
	);
}

/**
Selects either the base cache or the reference source. The run uses the base
cache when the installed cupboard supports it, and then publishes no target by
reference.
*/
async function publicationSource(
	inputs: PlanInputs,
	dependencies: PlanDependencies
): Promise<Pick<PlanInputs, 'baseCache' | 'referenceSource'>> {
	const { baseCache, referenceSource } = inputs;
	const isLayered =
		baseCache !== '' &&
		(await hasBaseCacheSupport(
			dependencies.inspectCommandOptions ?? inspectCommandOptions,
			inputs.cupboardPath,
			dependencies.signal
		));

	return isLayered
		? { baseCache, referenceSource: '' }
		: { baseCache: '', referenceSource };
}

async function planResolved(
	inputs: PlanInputs,
	environment: Environment,
	reporter: Reporter,
	dependencies: PlanDependencies
): Promise<void> {
	// The ensure of served roots and the pre-filter both depend on the version
	// of the installed cupboard, which one `document-versions` run reports.
	const ensureChoice = memoised(() => rootEnsureChoice(inputs, dependencies));
	const { plan, evaluations, referencePublications, availability } =
		inputs.optimise
			? await optimisedPlan(inputs, reporter, dependencies, ensureChoice)
			: {
					plan: unoptimisedPlan(inputs.targets),
					evaluations: [],
					referencePublications: [],
					availability: {
						servedPaths: new Set<StorePathString>(),
						referenceTargets: new Set<string>()
					}
				};
	// Only an optimised plan has the evaluated graph that the pre-filter needs.
	// An unoptimised plan must keep every cohort in the matrix.
	let cohortDecisions: readonly CohortPreFilterDecision[];

	if (
		inputs.optimise &&
		inputs.build === 'missing' &&
		inputs.publish === 'outputs'
	) {
		const checked = await cohortPreFilter(
			inputs,
			{ cohorts: plan.cohorts },
			evaluations,
			dependencies.runner,
			dependencies.signal,
			() => preFilterMode(inputs, dependencies, reporter, ensureChoice)
		);
		const byKey = new Map(checked.map((decision) => [decision.key, decision]));
		cohortDecisions = plan.cohorts.map(
			(cohort) => byKey.get(cohort.key) ?? { key: cohort.key, pruned: false }
		);
	} else {
		cohortDecisions = plan.cohorts.map((cohort) => ({
			key: cohort.key,
			pruned: false
		}));
	}

	const jobCohorts = await writePlan(
		environment,
		inputs,
		reporter,
		plan,
		cohortDecisions,
		referencePublications,
		evaluations,
		{
			...availability,
			servedPaths: await cohortSkippablePaths(
				inputs,
				availability.servedPaths,
				dependencies
			)
		},
		dependencies.createArtifactName?.() ??
			`cupboard-publish-plan-${randomUUID()}`,
		dependencies.measurer ??
			packingMeasurer(
				inputs,
				reporter,
				dependencies.runner,
				dependencies.signal
			)
	);

	if (inputs.exportDerivations) {
		await exportCohortDerivations(
			environment,
			inputs,
			reporter,
			cohortDerivations(jobCohorts, evaluations),
			dependencies
		);
	}
}

/**
Returns the root derivation of every evaluated target in `cohorts`, once
each and in a stable order. Cohort jobs build these derivations, so their
closure is what a cohort job needs in its store.
*/
function cohortDerivations(
	cohorts: readonly Cohort[],
	evaluations: readonly TargetEvaluation[]
): readonly StorePathString[] {
	const evaluationByTarget = new Map(
		evaluations.map((evaluation) => [
			targetIdentityKey(evaluation.target),
			evaluation
		])
	);
	const derivations = cohorts
		.flatMap((cohort) => cohort.targets)
		.map((target) => evaluationByTarget.get(targetIdentityKey(target)))
		.filter((evaluation) => evaluation !== undefined)
		.map((evaluation) => storePathSchema.parse(evaluation.rootDrvPath));

	return [...new Set(derivations)].toSorted(byCodeUnit);
}

async function exportCohortDerivations(
	environment: Environment,
	inputs: PlanInputs,
	reporter: Reporter,
	derivations: readonly StorePathString[],
	dependencies: PlanDependencies
): Promise<void> {
	if (derivations.length === 0) {
		reporter.info(
			'No cohort has an evaluated target, so the plan exports no derivations.'
		);
		return;
	}

	const { ticket, ...exported } = await reporter.phase(
		'Exporting the cohort derivations',
		async (phase) => {
			const result = await (
				dependencies.exportEncryptedDerivations ?? exportEncryptedDerivations
			)(
				derivations,
				path.join(inputs.temporaryDirectory, 'cupboard-derivations'),
				inputs,
				{ signal: dependencies.signal }
			);

			phase.fact('Paths in the closure', result.paths);
			phase.fact('Archive bytes', result.archiveBytes);
			phase.fact('Checking the closure', formatDuration(result.checkMs));
			phase.fact('Copying from the store', formatDuration(result.copyMs));
			phase.fact('Packing', formatDuration(result.packMs));
			phase.fact('Encrypting', formatDuration(result.encryptMs));

			return result;
		}
	);

	rootLogger().info('exported the cohort derivations', { ...exported });
	await setOutput(environment, 'derivation-ticket', ticket);
	await setOutput(environment, 'derivation-cache-file', exported.archive);
	await setOutput(
		environment,
		'derivation-artifact-name',
		dependencies.createDerivationArtifactName?.() ??
			`cupboard-derivations-${randomUUID()}`
	);
}

// Without `maximise-space`, cohort jobs never free disk space, so the plan keeps
// `mayBuild` true and does not inspect cupboard. Every cohort job installs the
// same cupboard as the plan job. A build from source compiles cupboard in each
// cohort job, and a release without `plan cohort --complete-targets` refuses a
// store below its headroom. A cohort that skipped the cleanup could then run
// out of space or be refused, so `mayBuild` stays true in both cases.
async function cohortSkippablePaths(
	inputs: PlanInputs,
	servedPaths: ReadonlySet<StorePathString>,
	dependencies: PlanDependencies
): Promise<ReadonlySet<StorePathString>> {
	if (!inputs.maximiseSpace || servedPaths.size === 0) {
		return new Set();
	}

	const version = await (dependencies.inspectVersion ?? inspectCupboardVersion)(
		inputs.cupboardPath,
		dependencies.signal
	);

	if (!isReleaseVersion(version)) {
		return new Set();
	}

	const options = await (
		dependencies.inspectCommandOptions ?? inspectCommandOptions
	)(inputs.cupboardPath, ['plan', 'cohort'], dependencies.signal);

	return options.has('--complete-targets') ? servedPaths : new Set();
}

/**
Uses `root ensure --plan` only when the installed cupboard reads the plan
version that this action writes. `resolve-cupboard` can select any release:
an older release has no `--plan`, or reads another plan version, and gets one
ensure per root, which every release accepts. A cupboard that cannot report
its document versions is treated the same way.
*/
async function rootEnsureChoice(
	inputs: PlanInputs,
	dependencies: PlanDependencies
): Promise<RootEnsureChoice> {
	let versions: DocumentVersions;

	try {
		versions = await (
			dependencies.inspectDocumentVersions ?? inspectDocumentVersions
		)(inputs.cupboardPath, dependencies.signal);
	} catch (error) {
		dependencies.signal?.throwIfAborted();

		return {
			mode: 'per-root',
			reason: `cupboard could not report the document versions that it reads: ${error instanceof Error ? error.message : String(error)}`
		};
	}

	if (versions.publishPlan !== publishPlanVersion) {
		return {
			mode: 'per-root',
			reason: `cupboard reads publish plan version ${String(versions.publishPlan ?? 'none')}, not ${String(publishPlanVersion)}`
		};
	}

	return { mode: 'plan' };
}

/**
The outcome of `rootEnsureChoice`. A `per-root` choice includes the reason, so
each caller can log what it does instead.
*/
type RootEnsureChoice =
	| { readonly mode: 'plan' }
	| { readonly mode: 'per-root'; readonly reason: string };

function memoised<T>(compute: () => Promise<T>): () => Promise<T> {
	let pending: Promise<T> | undefined;

	return () => (pending ??= compute());
}

/**
Uses the batched pre-filter only when `root ensure --plan` is usable
(`rootEnsureChoice`) and the installed cupboard also has `root targets --plan`.
Otherwise the pre-filter starts one `root targets` and one `root ensure`
command for each target, and this function logs why.
*/
async function preFilterMode(
	inputs: PlanInputs,
	dependencies: PlanDependencies,
	reporter: Reporter,
	ensureChoice: () => Promise<RootEnsureChoice>
): Promise<PreFilterMode> {
	const perTarget = (reason: string): PreFilterMode => {
		reporter.info(
			`Checking the retention root of each cohort target with its own root targets and root ensure commands, because ${reason}`
		);

		return 'per-target';
	};
	const choice = await ensureChoice();

	if (choice.mode === 'per-root') {
		return perTarget(choice.reason);
	}

	let options: ReadonlySet<string>;

	try {
		options = await (
			dependencies.inspectCommandOptions ?? inspectCommandOptions
		)(inputs.cupboardPath, ['root', 'targets'], dependencies.signal);
	} catch (error) {
		dependencies.signal?.throwIfAborted();

		return perTarget(
			`cupboard could not report the options of root targets: ${error instanceof Error ? error.message : String(error)}`
		);
	}

	return options.has('--plan')
		? 'batched'
		: perTarget('the installed cupboard has no root targets --plan');
}

async function optimisedPlan(
	inputs: PlanInputs,
	reporter: Reporter,
	dependencies: PlanDependencies,
	ensureChoice: () => Promise<RootEnsureChoice>
): Promise<{
	readonly plan: PublishPlan;
	readonly evaluations: readonly TargetEvaluation[];
	readonly referencePublications: readonly PlanReferenceOutcome[];
	readonly availability: CohortAvailability;
}> {
	const { evaluations, unevaluated } = await evaluateTargets(
		inputs.targets,
		dependencies.storeDirectory ?? discoverNixStoreConfig().storeDirectory,
		dependencies.evaluator
	);
	validateRemoteOutputPredictability(
		inputs.store,
		evaluations,
		unevaluated.map((failure) => failure.target.attr)
	);

	for (const failure of unevaluated) {
		reporter.warn(
			`Planning ${failure.target.attr} as a direct build because it did not evaluate: ${failure.reason}`
		);
	}

	const destinationPaths = await destinationServedPaths(
		inputs,
		evaluations,
		dependencies
	);
	// The reference check depends only on the destination's answer, so it runs
	// while the plan sets the roots of the targets that the destination serves.
	const [retainedRoots, referenceCheck] = await Promise.all([
		ensureAvailableTargets(
			inputs,
			evaluations,
			destinationPaths,
			dependencies.runner,
			dependencies.signal,
			async () => {
				const choice = await ensureChoice();

				if (choice.mode === 'per-root') {
					reporter.info(
						`Ensuring each served root separately, because ${choice.reason}`
					);
				}

				return choice.mode;
			}
		),
		checkReferenceForCohorts(inputs, evaluations, destinationPaths, {
			...(dependencies.fetcher !== undefined && {
				fetcher: dependencies.fetcher
			}),
			...(dependencies.signal !== undefined && { signal: dependencies.signal })
		})
	]);
	const referencePublications = await publishReferenceTargets(
		inputs,
		evaluations.filter(
			(evaluation) => !retainedRoots.has(evaluation.target.rootSuffix)
		),
		{
			runner: dependencies.runner ?? defaultEnsureRunner,
			...(dependencies.fetcher !== undefined && {
				fetcher: dependencies.fetcher
			}),
			...(dependencies.signal !== undefined && { signal: dependencies.signal })
		}
	);
	for (const outcome of referencePublications) {
		if (outcome.status === 'failed') {
			reporter.warn(
				`Plan-job reference publication for ${outcome.attr} failed: ${outcome.reason ?? 'unknown failure'}. The cohort will handle the target.`
			);
		}
	}
	if (referenceCheck.status === 'failed') {
		reporter.warn(
			`The plan could not check which target outputs the ${inputs.baseCache === '' ? 'reference source' : 'base cache'} serves: ${referenceCheck.reason}. Cohorts with targets that the destination does not serve free disk space. Each cohort job still checks that cache itself.`
		);
	}
	const publishedRoots = new Set(
		referencePublications
			.filter((outcome) => outcome.status === 'published')
			.map((outcome) => outcome.root)
	);
	const pendingPlan = planPublish({
		evaluations: evaluations.filter(
			(evaluation) =>
				!publishedRoots.has(
					joinRoot(inputs.rootPrefix, evaluation.target.rootSuffix)
				)
		),
		retainedRoots,
		unevaluated: unevaluated.map((failure) => failure.target)
	});

	const plan = {
		...pendingPlan,
		retained: [
			...pendingPlan.retained,
			...evaluations
				.filter((evaluation) =>
					publishedRoots.has(
						joinRoot(inputs.rootPrefix, evaluation.target.rootSuffix)
					)
				)
				.map((evaluation) => ({
					...evaluation.target,
					paths: evaluation.targetPaths
				}))
		]
	};
	return {
		plan,
		evaluations: evaluations.filter(
			(evaluation) =>
				!publishedRoots.has(
					joinRoot(inputs.rootPrefix, evaluation.target.rootSuffix)
				)
		),
		referencePublications,
		availability: cohortAvailability(
			evaluations.filter(
				(evaluation) => !retainedRoots.has(evaluation.target.rootSuffix)
			),
			destinationPaths,
			referenceCheck.status === 'checked'
				? referenceCheck.servedPaths
				: new Set()
		)
	};
}

/**
What the plan job found in the destination cache and in the base cache or the
reference source, for computing `mayBuild` and the plan summary. A cohort job
probes the same caches. With `build: missing`, the cohort job leaves a
single-output target out of its build set when either cache serves the target's
output. It publishes a target from the reference source by reference, and does
not publish a target that the base cache serves.
*/
interface CohortAvailability {
	/**
	Expected paths that the destination, the base cache or the reference source
	serves.
	*/
	readonly servedPaths: ReadonlySet<StorePathString>;
	/**
	Identity keys of the targets that the base cache or the reference source
	serves and the destination does not.
	*/
	readonly referenceTargets: ReadonlySet<string>;
}

function cohortAvailability(
	unretained: readonly TargetEvaluation[],
	destinationPaths: ReadonlySet<StorePathString>,
	referencePaths: ReadonlySet<StorePathString>
): CohortAvailability {
	const referenceTargets = unretained.filter((evaluation) => {
		const expectedPath = expectedPathFor(evaluation.target, evaluation);

		return expectedPath !== undefined && referencePaths.has(expectedPath);
	});

	return {
		servedPaths: destinationPaths.union(referencePaths),
		referenceTargets: new Set(
			referenceTargets.map((evaluation) => targetIdentityKey(evaluation.target))
		)
	};
}

async function destinationServedPaths(
	inputs: PlanInputs,
	evaluations: readonly TargetEvaluation[],
	dependencies: PlanDependencies
): Promise<ReadonlySet<StorePathString>> {
	if (
		inputs.build === 'rebuild' ||
		(inputs.publish !== 'outputs' && inputs.publish !== 'built')
	) {
		return new Set();
	}

	const credentials =
		inputs.accessKey === ''
			? {}
			: { credentials: basicCredentialForAccessKey(inputs.accessKey) };
	const fetcher =
		dependencies.fetcher === undefined ? {} : { fetcher: dependencies.fetcher };

	return availableCachePaths({
		baseUrl: inputs.url,
		cache: inputs.cache,
		paths: cacheProbePaths(evaluations),
		...credentials,
		...fetcher
	});
}

export function validateRemoteOutputPredictability(
	store: string,
	evaluations: readonly TargetEvaluation[],
	unevaluatedTargets: readonly string[] = []
): void {
	if (store === '') {
		return;
	}

	const unsupportedTargets = [
		...evaluations
			.filter(
				(evaluation) =>
					evaluation.targetPaths.length !== evaluation.target.outputs.length
			)
			.map((evaluation) => evaluation.target.attr),
		...unevaluatedTargets
	];

	if (unsupportedTargets.length === 0) {
		return;
	}

	throw new RemoteOutputPathUnknownDuringPlanningError(unsupportedTargets);
}

function unoptimisedPlan(targets: readonly PublishTarget[]): PublishPlan {
	return {
		retained: [],
		targets,
		cohorts: cohortsFor(targets)
	};
}

async function writePlan(
	environment: Environment,
	inputs: PlanInputs,
	reporter: Reporter,
	plan: PublishPlan,
	cohortDecisions: readonly CohortPreFilterDecision[],
	referencePublications: readonly PlanReferenceOutcome[],
	evaluations: readonly TargetEvaluation[],
	availability: CohortAvailability,
	artifactName: string,
	measurer: NonNullable<PlanDependencies['measurer']>
): Promise<readonly Cohort[]> {
	const document: PublishPlanDocument = {
		version: publishPlanVersion,
		rootPrefix: inputs.rootPrefix,
		...plan,
		cohortPreFilter: cohortDecisions,
		...(referencePublications.length > 0 && { referencePublications })
	};

	await mkdir(path.dirname(inputs.planFile), { recursive: true });
	await writeFile(
		inputs.planFile,
		`${JSON.stringify(document, undefined, 2)}\n`
	);
	await setOutput(environment, 'plan-file', inputs.planFile);
	await setOutput(environment, 'plan-artifact-name', artifactName);
	await setOutput(
		environment,
		'target-matrix',
		JSON.stringify({ include: targetMatrix(inputs, plan) })
	);
	const prunedKeys = new Set(
		cohortDecisions
			.filter((decision) => decision.pruned)
			.map((decision) => decision.key)
	);
	const survivingCohorts = plan.cohorts.filter(
		(cohort) => !prunedKeys.has(cohort.key)
	);
	const packedCohorts = await packedCohortsFor(
		inputs,
		survivingCohorts,
		evaluations,
		measurer
	);
	const cohortEntries = cohortMatrix(
		inputs,
		packedCohorts,
		evaluations,
		availability.servedPaths
	);
	await setOutput(
		environment,
		'cohort-matrix',
		matrix('cohort', cohortEntries)
	);
	await setOutput(environment, 'cohort-count', String(cohortEntries.length));
	await setOutput(environment, 'retained-count', String(plan.retained.length));
	await setOutput(environment, 'target-count', String(plan.targets.length));
	reporter.result(
		planSummary(
			inputs,
			plan.retained,
			packedCohorts,
			plan.cohorts.filter((cohort) => prunedKeys.has(cohort.key)),
			referencePublications,
			availability.referenceTargets
		)
	);

	return packedCohorts;
}

interface PlannedTargetSummary {
	readonly job: string;
	readonly attr: string;
	readonly system: string;
	readonly runner: string;
	readonly builder: string;
	readonly bestEffort: boolean;
	readonly decision:
		'retained' | 'cohort' | 'cohort-base' | 'cohort-reference' | 'reference';
}

const planDecisionText: Readonly<
	Record<PlannedTargetSummary['decision'], string>
> = {
	reference: 'Published by reference in the plan job',
	retained: 'Retained without building',
	cohort: 'Checked by the cohort',
	'cohort-base': 'Left to the base cache',
	'cohort-reference': 'Published by reference in the cohort'
};

function planSummary(
	inputs: PlanInputs,
	retained: readonly PublishTarget[],
	jobCohorts: readonly Cohort[],
	prunedCohorts: readonly Cohort[],
	referencePublications: readonly PlanReferenceOutcome[],
	referenceTargets: ReadonlySet<string>
): ResultPayload<readonly PlannedTargetSummary[]> {
	const retainedRoots = new Set(retained.map((target) => target.rootSuffix));
	const summarise = (
		job: string,
		target: PublishTarget,
		decision: PlannedTargetSummary['decision']
	): PlannedTargetSummary => ({
		job,
		attr: target.attr,
		system: target.system,
		runner: target.os,
		builder: builderDescription(cohortBuildLocation(target, inputs)),
		bestEffort: target.bestEffort,
		decision
	});
	const cohortDecision = (
		target: PublishTarget
	): PlannedTargetSummary['decision'] => {
		if (retainedRoots.has(target.rootSuffix)) {
			return 'retained';
		}

		if (!referenceTargets.has(targetIdentityKey(target))) {
			return 'cohort';
		}

		return inputs.baseCache === '' ? 'cohort-reference' : 'cohort-base';
	};
	const targets = [
		...jobCohorts.flatMap((cohort) =>
			cohort.targets.map((target) =>
				summarise(cohortName(inputs, cohort), target, cohortDecision(target))
			)
		),
		...prunedCohorts.flatMap((cohort) =>
			cohort.targets.map((target) => summarise('None', target, 'retained'))
		),
		...retained
			.filter((target) =>
				referencePublications.some(
					(outcome) =>
						outcome.status === 'published' &&
						outcome.root === joinRoot(inputs.rootPrefix, target.rootSuffix)
				)
			)
			.map((target) => summarise('None', target, 'reference'))
	];

	return {
		kind: 'publication-plan',
		title: 'Publication plan',
		data: targets,
		rows: [],
		table: ResultTable.of(
			[
				{ key: 'job', label: 'Job' },
				{ key: 'attr', label: 'Target' },
				{ key: 'system', label: 'System' },
				{ key: 'runner', label: 'Runner' },
				{ key: 'builder', label: 'Builder' },
				{ key: 'bestEffort', label: 'Best effort' },
				{ key: 'decision', label: 'Decision' }
			],
			targets.map((target) => ({
				...target,
				bestEffort: target.bestEffort ? 'yes' : 'no',
				decision: planDecisionText[target.decision]
			}))
		),
		jobSummary: true
	};
}

function cohortName(inputs: PlanInputs, cohort: Cohort): string {
	return cohortJobName(cohort, cohortBuildLocation(cohort, inputs));
}

export async function ensureAvailableTargets(
	inputs: PlanInputs,
	evaluations: readonly TargetEvaluation[],
	availablePaths: ReadonlySet<StorePathString>,
	runner: EnsureRunner = defaultEnsureRunner,
	signal?: AbortSignal,
	ensureMode: () => Promise<RootEnsureMode> = () => Promise.resolve('per-root')
): Promise<Set<string>> {
	const cached = cachedRoots(inputs.targets, evaluations, availablePaths);

	if (cached.length === 0) {
		return new Set();
	}

	if ((await ensureMode()) === 'plan') {
		return ensureRootsFromPlan(
			inputs,
			cached.map(({ rootSuffix, evaluations }) => ({
				rootSuffix,
				retained: evaluations.map((evaluation) => ({
					...evaluation.target,
					paths: evaluation.targetPaths
				}))
			})),
			runner,
			signal
		);
	}

	const results = await mapWithConcurrency(
		cached,
		maximumConcurrentRootEnsures,
		async ({ rootSuffix, paths }) => {
			const root = joinRoot(inputs.rootPrefix, rootSuffix);
			const response = await ensureRoot(inputs, root, paths, runner, signal);

			return { rootSuffix, response };
		}
	);

	const retained = new Set<string>();

	for (const result of results) {
		if (result.response.status === 'retained') {
			retained.add(result.rootSuffix);
		}
	}

	return retained;
}

/**
How the plan ensures the roots of served targets: through one
`cupboard root ensure --plan` invocation, or, for a released cupboard without
that option, through one `cupboard root ensure` invocation per root.
*/
export type RootEnsureMode = 'plan' | 'per-root';

interface CachedRoot {
	readonly rootSuffix: string;
	readonly evaluations: readonly TargetEvaluation[];
	readonly paths: readonly StorePathString[];
}

const describedRootsMaxNames = 3;

// Error messages list a few roots and count the rest, so a plan with hundreds
// of roots still produces a short message.
function describedRoots(names: readonly string[]): string {
	const shown = names.slice(0, describedRootsMaxNames).join(', ');
	const hidden = names.length - describedRootsMaxNames;

	return hidden > 0 ? `${shown} and ${String(hidden)} more` : shown;
}

/**
The retained targets of one root, as a provisional plan lists them. The
components of an aggregate target share their root.
*/
interface PlanRoot {
	readonly rootSuffix: string;
	readonly retained: readonly RetainedTarget[];
}

// A provisional plan lists the targets whose roots a command reads, so one
// `root ensure --plan` or `root targets --plan` invocation covers every root.
async function writeProvisionalPlan(
	inputs: PlanInputs,
	roots: readonly PlanRoot[],
	fileKind: 'root-ensure-plan' | 'root-targets-plan'
): Promise<string> {
	const planFile = path.join(
		inputs.temporaryDirectory,
		`cupboard-${fileKind}-${randomUUID()}.json`
	);
	const provisional: PublishPlanDocument = {
		version: publishPlanVersion,
		rootPrefix: inputs.rootPrefix,
		retained: roots.flatMap((root) => root.retained),
		targets: [],
		cohorts: [],
		cohortPreFilter: []
	};

	await writeFile(planFile, `${JSON.stringify(provisional, undefined, 2)}\n`);

	return planFile;
}

// A single `root ensure --plan` invocation ensures the root of each target of
// the provisional plan in batches.
async function ensureRootsFromPlan(
	inputs: PlanInputs,
	planRoots: readonly PlanRoot[],
	runner: EnsureRunner,
	signal?: AbortSignal
): Promise<Set<string>> {
	const roots = planRoots.map((root) => ({
		rootSuffix: root.rootSuffix,
		name: joinRoot(inputs.rootPrefix, root.rootSuffix)
	}));
	const description = describedRoots(roots.map((root) => root.name));
	const planFile = await writeProvisionalPlan(
		inputs,
		planRoots,
		'root-ensure-plan'
	);
	const resultFile = path.join(
		inputs.temporaryDirectory,
		`cupboard-root-ensure-${randomUUID()}.jsonl`
	);

	try {
		await runner(
			inputs.cupboardPath,
			[
				'--output-mode',
				'github',
				'--no-colour',
				'--result-file',
				resultFile,
				'root',
				'ensure',
				canonicalHref(cacheUrlFor(inputs.url, inputs.cache)),
				'--plan',
				planFile,
				...rootCommandCredential(inputs).arguments,
				...(inputs.ttl === '' ? [] : ['--ttl', inputs.ttl]),
				...(inputs.permanent ? ['--permanent'] : [])
			],
			signal,
			rootCommandCredential(inputs).environment
		);
	} catch (error) {
		signal?.throwIfAborted();

		const replayed = replayCapturedCommandOutput(error);

		throw new RootEnsureCommandError(description, {
			cause: error,
			wasReported: replayed.wasReported
		});
	}

	const results = batchEnsureResults(
		description,
		await readEnsureResults(description, resultFile)
	);
	const statusByName = new Map<string, RootBatchResult['status']>(
		results.map((result) => [result.name, result.status])
	);
	const retained = new Set<string>();

	for (const root of roots) {
		const status = statusByName.get(root.name);

		if (status === undefined) {
			throw new RootEnsureResultMissingError(root.name);
		}

		if (status === 'retained') {
			retained.add(root.rootSuffix);
		}
	}

	return retained;
}

function batchEnsureResults(
	description: string,
	recorded: string
): readonly RootBatchResult[] {
	let events: readonly ReporterResultEvent[];

	try {
		events = parseReporterResults(recorded);
	} catch (error) {
		throw new RootEnsureResultInvalidError(description, { cause: error });
	}

	for (const event of events) {
		if (event.kind !== 'root-ensures') {
			continue;
		}

		const results = z.array(rootBatchResultSchema).safeParse(event.data);

		if (!results.success) {
			throw new RootEnsureResultInvalidError(description, {
				cause: results.error
			});
		}

		return results.data;
	}

	throw new RootEnsureResultMissingError(description);
}

// The components of an aggregate target share its root, and an ensure replaces
// the root's whole target list. A root is therefore ensured once, with every
// component's outputs, and only when the destination serves all of them.
// Otherwise its components stay in their cohort and are built.
function cachedRoots(
	declared: readonly PublishTarget[],
	evaluations: readonly TargetEvaluation[],
	availablePaths: ReadonlySet<StorePathString>
): readonly CachedRoot[] {
	const evaluated = new Set(
		evaluations.map((evaluation) => targetIdentityKey(evaluation.target))
	);
	const groups = Map.groupBy(
		evaluations,
		(evaluation) => evaluation.target.rootSuffix
	);

	return groups
		.entries()
		.filter(
			([rootSuffix, group]) =>
				declared
					.filter((target) => target.rootSuffix === rootSuffix)
					.every((target) => evaluated.has(targetIdentityKey(target))) &&
				group.every(
					(evaluation) =>
						evaluation.targetPaths.length ===
							evaluation.target.outputs.length &&
						evaluation.targetPaths.every((storePath) =>
							availablePaths.has(storePath)
						)
				)
		)
		.map(([rootSuffix, group]) => ({
			rootSuffix,
			evaluations: group,
			paths: [...new Set(group.flatMap((evaluation) => evaluation.targetPaths))]
		}))
		.toArray();
}

async function ensureRoot(
	inputs: PlanInputs,
	root: string,
	storePaths: readonly StorePathString[],
	runner: EnsureRunner,
	signal?: AbortSignal
): Promise<RootEnsureResponse> {
	const resultFile = path.join(
		inputs.temporaryDirectory,
		`cupboard-root-ensure-${randomUUID()}.jsonl`
	);
	const arguments_ = [
		'--output-mode',
		'github',
		'--no-colour',
		'--result-file',
		resultFile,
		'root',
		'ensure',
		canonicalHref(cacheUrlFor(inputs.url, inputs.cache)),
		root,
		...storePaths,
		...rootCommandCredential(inputs).arguments,
		...(inputs.ttl === '' ? [] : ['--ttl', inputs.ttl]),
		...(inputs.permanent ? ['--permanent'] : [])
	];

	try {
		await runner(
			inputs.cupboardPath,
			arguments_,
			signal,
			rootCommandCredential(inputs).environment
		);
	} catch (error) {
		signal?.throwIfAborted();

		const replayed = replayCapturedCommandOutput(error);

		throw new RootEnsureCommandError(root, {
			cause: error,
			wasReported: replayed.wasReported
		});
	}

	return ensureResponse(root, await readEnsureResults(root, resultFile));
}

// A run that never opened its result file recorded no result. Any other read
// failure comes from the environment, so it propagates unchanged.
async function readEnsureResults(
	root: string,
	resultFile: string
): Promise<string> {
	try {
		return await readFile(resultFile, 'utf8');
	} catch (error) {
		if (isFileNotFound(error)) {
			throw new RootEnsureResultMissingError(root);
		}

		throw error;
	}
}

function isFileNotFound(error: unknown): boolean {
	return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function ensureResponse(root: string, recorded: string): RootEnsureResponse {
	let events: readonly ReporterResultEvent[];

	try {
		events = parseReporterResults(recorded);
	} catch (error) {
		throw new RootEnsureResultInvalidError(root, { cause: error });
	}

	for (const event of events) {
		if (event.kind !== 'root-ensure') {
			continue;
		}

		const response = rootEnsureResponseSchema.safeParse(event.data);

		if (!response.success) {
			throw new RootEnsureResultInvalidError(root, { cause: response.error });
		}

		return response.data;
	}

	throw new RootEnsureResultMissingError(root);
}

// Refresh the complete reconciled root, including content-addressed and
// upstream outputs that are absent from the current manifest. Refreshing only
// manifest targets could reconcile those retained outputs away.
async function readRootTargets(
	inputs: PlanInputs,
	root: string,
	runner: EnsureRunner,
	signal?: AbortSignal
): Promise<ReadonlySet<StorePathString>> {
	const resultFile = path.join(
		inputs.temporaryDirectory,
		`cupboard-root-targets-${randomUUID()}.jsonl`
	);
	const arguments_ = [
		'--output-mode',
		'github',
		'--no-colour',
		'--result-file',
		resultFile,
		'root',
		'targets',
		canonicalHref(cacheUrlFor(inputs.url, inputs.cache)),
		root,
		...rootCommandCredential(inputs).arguments
	];

	try {
		await runner(
			inputs.cupboardPath,
			arguments_,
			signal,
			rootCommandCredential(inputs).environment
		);
	} catch (error) {
		signal?.throwIfAborted();

		const replayed = replayCapturedCommandOutput(error);

		throw new RootTargetsCommandError(root, {
			cause: error,
			wasReported: replayed.wasReported
		});
	}

	const targets = rootTargetsResponse(
		root,
		await readRootTargetsResults(root, resultFile)
	);

	return new Set(targets.map((target) => target.storePath));
}

// A run that never opened its result file recorded no result. Any other read
// failure comes from the environment, so it propagates unchanged.
async function readRootTargetsResults(
	root: string,
	resultFile: string
): Promise<string> {
	try {
		return await readFile(resultFile, 'utf8');
	} catch (error) {
		if (isFileNotFound(error)) {
			throw new RootTargetsResultMissingError(root);
		}

		throw error;
	}
}

function rootTargetsResponse(
	root: string,
	recorded: string
): readonly RootTarget[] {
	let events: readonly ReporterResultEvent[];

	try {
		events = parseReporterResults(recorded);
	} catch (error) {
		throw new RootTargetsResultInvalidError(root, { cause: error });
	}

	for (const event of events) {
		if (event.kind !== 'root-targets') {
			continue;
		}

		const response = z.array(rootTargetSchema).safeParse(event.data);

		if (!response.success) {
			throw new RootTargetsResultInvalidError(root, { cause: response.error });
		}

		return response.data;
	}

	throw new RootTargetsResultMissingError(root);
}

// A single `root targets --plan` invocation reads the reconciled targets of
// every root of the provisional plan. A root that the result omits is an
// error, because the pre-filter treats a missing list as an empty one.
async function readRootTargetsFromPlan(
	inputs: PlanInputs,
	planRoots: readonly PlanRoot[],
	runner: EnsureRunner,
	signal?: AbortSignal
): Promise<ReadonlyMap<string, ReadonlySet<StorePathString>>> {
	const names = planRoots.map((root) =>
		joinRoot(inputs.rootPrefix, root.rootSuffix)
	);
	const description = describedRoots(names);
	const planFile = await writeProvisionalPlan(
		inputs,
		planRoots,
		'root-targets-plan'
	);
	const resultFile = path.join(
		inputs.temporaryDirectory,
		`cupboard-root-targets-${randomUUID()}.jsonl`
	);

	try {
		await runner(
			inputs.cupboardPath,
			[
				'--output-mode',
				'github',
				'--no-colour',
				'--result-file',
				resultFile,
				'root',
				'targets',
				canonicalHref(cacheUrlFor(inputs.url, inputs.cache)),
				'--plan',
				planFile,
				...rootCommandCredential(inputs).arguments
			],
			signal,
			rootCommandCredential(inputs).environment
		);
	} catch (error) {
		signal?.throwIfAborted();

		const replayed = replayCapturedCommandOutput(error);

		throw new RootTargetsCommandError(description, {
			cause: error,
			wasReported: replayed.wasReported
		});
	}

	const listings = rootTargetListingsResponse(
		description,
		await readRootTargetsResults(description, resultFile)
	);
	const targetsByRoot = new Map<string, ReadonlySet<StorePathString>>(
		listings.map((listing) => [
			listing.name,
			new Set(listing.targets.map((target) => target.storePath))
		])
	);

	for (const name of names) {
		if (!targetsByRoot.has(name)) {
			throw new RootTargetsResultMissingError(name);
		}
	}

	return targetsByRoot;
}

function rootTargetListingsResponse(
	description: string,
	recorded: string
): RootTargetListings {
	let events: readonly ReporterResultEvent[];

	try {
		events = parseReporterResults(recorded);
	} catch (error) {
		throw new RootTargetsResultInvalidError(description, { cause: error });
	}

	for (const event of events) {
		if (event.kind !== 'root-target-listings') {
			continue;
		}

		const listings = rootTargetListingsSchema.safeParse(event.data);

		if (!listings.success) {
			throw new RootTargetsResultInvalidError(description, {
				cause: listings.error
			});
		}

		return listings.data;
	}

	throw new RootTargetsResultMissingError(description);
}

async function targetCoverageOutcome(
	target: PublishTarget,
	evaluationByTarget: ReadonlyMap<string, TargetEvaluation>,
	inputs: PlanInputs,
	runner: EnsureRunner,
	signal?: AbortSignal
): Promise<TargetCoverage> {
	const evaluation = evaluationByTarget.get(targetIdentityKey(target));

	if (evaluation?.targetPaths.length !== target.outputs.length) {
		return { attr: target.attr, status: 'unknown-output' };
	}

	const root = joinRoot(inputs.rootPrefix, target.rootSuffix);
	let reconciledPaths: ReadonlySet<StorePathString>;

	try {
		reconciledPaths = await readRootTargets(inputs, root, runner, signal);
	} catch (error) {
		signal?.throwIfAborted();

		return {
			attr: target.attr,
			status: 'failed',
			reason: error instanceof Error ? error.message : String(error)
		};
	}

	if (reconciledPaths.size === 0) {
		return { attr: target.attr, status: 'not-covered' };
	}

	try {
		const response = await ensureRoot(
			inputs,
			root,
			[...reconciledPaths],
			runner,
			signal
		);

		return evaluateTargetCoverage(target, evaluation.targetPaths, {
			retained: response.status === 'retained',
			reconciledPaths
		});
	} catch (error) {
		signal?.throwIfAborted();

		return {
			attr: target.attr,
			status: 'failed',
			reason: error instanceof Error ? error.message : String(error)
		};
	}
}

/**
How the pre-filter checks the roots of the cohort targets: through one
`cupboard root targets --plan` and one `cupboard root ensure --plan`
invocation for the whole plan, or, for a released cupboard without those
options, through one `root targets` and one `root ensure` invocation for each
target.
*/
export type PreFilterMode = 'batched' | 'per-target';

function failedCoverage(target: PublishTarget, error: unknown): TargetCoverage {
	return {
		attr: target.attr,
		status: 'failed',
		reason: error instanceof Error ? error.message : String(error)
	};
}

interface CheckableTarget {
	readonly target: PublishTarget;
	readonly evaluation: TargetEvaluation;
}

// The roots of the targets that the pre-filter can check, with each root's
// targets in plan order. A target without a complete evaluation has no
// coverage to check.
function checkableRoots(
	targets: readonly PublishTarget[],
	evaluationByTarget: ReadonlyMap<string, TargetEvaluation>
): {
	readonly unknown: readonly PublishTarget[];
	readonly roots: ReadonlyMap<
		string,
		readonly [CheckableTarget, ...CheckableTarget[]]
	>;
} {
	const unknown: PublishTarget[] = [];
	const roots = new Map<string, [CheckableTarget, ...CheckableTarget[]]>();

	for (const target of targets) {
		const evaluation = evaluationByTarget.get(targetIdentityKey(target));

		if (evaluation?.targetPaths.length !== target.outputs.length) {
			unknown.push(target);
			continue;
		}

		const members = roots.get(target.rootSuffix);

		if (members === undefined) {
			roots.set(target.rootSuffix, [{ target, evaluation }]);
			continue;
		}

		members.push({ target, evaluation });
	}

	return { unknown, roots };
}

// Reads the reconciled list of every root with one invocation, then ensures
// every non-empty list with another. A failed invocation fails the targets
// that depended on it. The roots of the targets are read and ensured once,
// however many targets share a root.
async function batchedCoverage(
	inputs: PlanInputs,
	targets: readonly PublishTarget[],
	evaluationByTarget: ReadonlyMap<string, TargetEvaluation>,
	runner: EnsureRunner,
	signal?: AbortSignal
): Promise<ReadonlyMap<string, TargetCoverage>> {
	const { unknown, roots } = checkableRoots(targets, evaluationByTarget);
	const coverageByTarget = new Map<string, TargetCoverage>(
		unknown.map((target) => [
			targetIdentityKey(target),
			{ attr: target.attr, status: 'unknown-output' }
		])
	);

	if (roots.size === 0) {
		return coverageByTarget;
	}

	const planRoots = [...roots].map(([rootSuffix, members]) => ({
		rootSuffix,
		retained: members.map(({ target, evaluation }) => ({
			...target,
			paths: evaluation.targetPaths
		}))
	}));
	const setCoverage = (
		members: readonly CheckableTarget[],
		coverage: (member: CheckableTarget) => TargetCoverage
	): void => {
		for (const member of members) {
			coverageByTarget.set(targetIdentityKey(member.target), coverage(member));
		}
	};
	let reconciledByRoot: ReadonlyMap<string, ReadonlySet<StorePathString>>;

	try {
		reconciledByRoot = await readRootTargetsFromPlan(
			inputs,
			planRoots,
			runner,
			signal
		);
	} catch (error) {
		signal?.throwIfAborted();

		for (const members of roots.values()) {
			setCoverage(members, ({ target }) => failedCoverage(target, error));
		}

		return coverageByTarget;
	}

	const reconciledOf = (rootSuffix: string): ReadonlySet<StorePathString> =>
		reconciledByRoot.get(joinRoot(inputs.rootPrefix, rootSuffix)) ?? new Set();
	const ensurable = [...roots].filter(
		([rootSuffix]) => reconciledOf(rootSuffix).size > 0
	);

	for (const [rootSuffix, members] of roots) {
		if (reconciledOf(rootSuffix).size === 0) {
			setCoverage(members, ({ target }) => ({
				attr: target.attr,
				status: 'not-covered'
			}));
		}
	}

	if (ensurable.length === 0) {
		return coverageByTarget;
	}

	let retainedSuffixes: ReadonlySet<string>;

	try {
		retainedSuffixes = await ensureRootsFromPlan(
			inputs,
			ensurable.map(([rootSuffix, [first]]) => ({
				rootSuffix,
				retained: [{ ...first.target, paths: [...reconciledOf(rootSuffix)] }]
			})),
			runner,
			signal
		);
	} catch (error) {
		signal?.throwIfAborted();

		for (const [, members] of ensurable) {
			setCoverage(members, ({ target }) => failedCoverage(target, error));
		}

		return coverageByTarget;
	}

	for (const [rootSuffix, members] of ensurable) {
		setCoverage(members, ({ target, evaluation }) =>
			evaluateTargetCoverage(target, evaluation.targetPaths, {
				retained: retainedSuffixes.has(rootSuffix),
				reconciledPaths: reconciledOf(rootSuffix)
			})
		);
	}

	return coverageByTarget;
}

/**
Returns an advisory prune decision for every cohort. The filter reads only
retention roots, so each remaining job still calculates its partition
against the selected store. A failed check keeps the cohort in the matrix
and records the reason without failing the plan.
*/
export async function cohortPreFilter(
	inputs: PlanInputs,
	plan: Pick<PublishPlan, 'cohorts'>,
	evaluations: readonly TargetEvaluation[],
	runner: EnsureRunner = defaultEnsureRunner,
	signal?: AbortSignal,
	mode: () => Promise<PreFilterMode> = () => Promise.resolve('per-target')
): Promise<readonly CohortPreFilterDecision[]> {
	const evaluationByTarget = new Map(
		evaluations.map((evaluation) => [
			targetIdentityKey(evaluation.target),
			evaluation
		])
	);
	const targets = plan.cohorts.flatMap((cohort) => cohort.targets);
	const hasCheckableTarget =
		checkableRoots(targets, evaluationByTarget).roots.size > 0;
	const coverageByTarget =
		hasCheckableTarget && (await mode()) === 'batched'
			? await batchedCoverage(
					inputs,
					targets,
					evaluationByTarget,
					runner,
					signal
				)
			: new Map(
					await mapWithConcurrency(
						targets,
						maximumConcurrentRootEnsures,
						async (target) =>
							[
								targetIdentityKey(target),
								await targetCoverageOutcome(
									target,
									evaluationByTarget,
									inputs,
									runner,
									signal
								)
							] as const
					)
				);

	return plan.cohorts.map((cohort) =>
		cohortPreFilterDecision(cohort, coverageByTarget)
	);
}

function targetMatrix(
	inputs: PlanInputs,
	plan: PublishPlan
): readonly object[] {
	return plan.targets.map((target) => ({
		attr: target.attr,
		system: target.system,
		os: target.os,
		remote: target.remote,
		bestEffort: target.bestEffort,
		rootSuffix: target.rootSuffix,
		outputs: target.outputs,
		root: joinRoot(inputs.rootPrefix, target.rootSuffix),
		runsOn: target.os
	}));
}

// `queryInstallables` uses derived paths from evaluation. `expectedPaths` has a
// value only for a target with one predictable output. A missing value in
// either list tells the build job to keep the target in its build set.
//
// The build job leaves a target out of its build set when `build` is `missing`
// and a probed cache serves the target's expected path. `servedPaths` lists the
// paths that the plan found in those caches. `mayBuild` is false only when every
// target of the cohort has its expected path in `servedPaths`, and the flake
// publish workflow then skips freeing disk space in the job.
function cohortMatrix(
	inputs: PlanInputs,
	cohorts: readonly Cohort[],
	evaluations: readonly TargetEvaluation[],
	servedPaths: ReadonlySet<string>
): readonly object[] {
	const evaluationByTarget = new Map(
		evaluations.map((evaluation) => [
			targetIdentityKey(evaluation.target),
			evaluation
		])
	);

	return cohorts.map((cohort) => {
		const expectedPaths = cohort.targets.map((target) =>
			expectedPathFor(target, evaluationByTarget.get(targetIdentityKey(target)))
		);

		return {
			key: cohort.key,
			name: cohortName(inputs, cohort),
			attrs: cohort.targets.map((target) => target.attr),
			installables: cohort.installables,
			queryInstallables: cohort.targets.map((target) =>
				queryInstallableFor(
					target,
					evaluationByTarget.get(targetIdentityKey(target))
				)
			),
			expectedPaths,
			system: cohort.system,
			os: cohort.os,
			remote: cohort.remote,
			bestEffort: isBestEffortCohort(cohort.targets),
			runsOn: cohort.os,
			roots: cohort.targets.map((target) =>
				joinRoot(inputs.rootPrefix, target.rootSuffix)
			),
			mayBuild:
				inputs.build !== 'missing' ||
				expectedPaths.some(
					(expectedPath) =>
						expectedPath === undefined || !servedPaths.has(expectedPath)
				)
		};
	});
}

async function packedCohortsFor(
	inputs: PlanInputs,
	cohorts: readonly Cohort[],
	evaluations: readonly TargetEvaluation[],
	measurer: NonNullable<PlanDependencies['measurer']>
): Promise<readonly Cohort[]> {
	if (!inputs.enablePacking) {
		return cohorts;
	}

	const measurements = await measurer(cohorts, evaluations);
	const packed = packCohorts({
		enabled: true,
		cohorts,
		measurements,
		capacity: inputs.packCapacity
	});

	return packed?.cohorts ?? cohorts;
}

const measurementSchema = z.object({
	downloadSize: z.number(),
	narSize: z.number()
});
const planMeasureResultSchema = z.object({
	measurements: z.record(z.string(), measurementSchema)
});

interface MeasurableTarget {
	readonly attr: string;
	readonly installable: string;
}

/**
Measures each surviving target's substitutable NAR size by invoking
`cupboard plan measure` once per target against the selected build store. If
any measurement fails, returns an empty map; the planner retains the cohorts
from the manifest and succeeds.
*/
export function packingMeasurer(
	inputs: PlanInputs,
	reporter: Reporter,
	runner: EnsureRunner = defaultEnsureRunner,
	signal?: AbortSignal
): NonNullable<PlanDependencies['measurer']> {
	return async (cohorts, evaluations) => {
		const cohortTargets = cohorts.flatMap((cohort) => cohort.targets);
		if (
			new Set(cohortTargets.map((target) => target.attr)).size !==
			cohortTargets.length
		) {
			reporter.warn(
				'Packing measurement skipped because multiple targets use the same attribute'
			);
			return new Map();
		}
		const evaluationByTarget = new Map(
			evaluations.map((evaluation) => [
				targetIdentityKey(evaluation.target),
				evaluation
			])
		);
		const targets = cohortTargets.flatMap((target): MeasurableTarget[] => {
			const installable = queryInstallableFor(
				target,
				evaluationByTarget.get(targetIdentityKey(target))
			);

			return installable === undefined
				? []
				: [{ attr: target.attr, installable }];
		});

		if (targets.length === 0) {
			return new Map();
		}

		try {
			return await measureTargetSizes(inputs, targets, runner, signal);
		} catch (error) {
			signal?.throwIfAborted();

			reporter.warn(
				'Packing measurement failed; using the cohorts from the manifest',
				{ value: error instanceof Error ? error.message : String(error) }
			);

			return new Map();
		}
	};
}

async function measureTargetSizes(
	inputs: PlanInputs,
	targets: readonly MeasurableTarget[],
	runner: EnsureRunner,
	signal?: AbortSignal
): Promise<ReadonlyMap<string, number>> {
	const identifier = randomUUID();
	const targetsFile = path.join(
		inputs.temporaryDirectory,
		`cupboard-plan-measure-targets-${identifier}.json`
	);
	const resultFile = path.join(
		inputs.temporaryDirectory,
		`cupboard-plan-measure-${identifier}.jsonl`
	);
	const measureFile = path.join(
		inputs.temporaryDirectory,
		`cupboard-plan-measure-${identifier}.json`
	);

	await writeFile(targetsFile, `${JSON.stringify({ targets })}\n`);
	await runner(
		inputs.cupboardPath,
		[
			'--output-mode',
			'github',
			'--no-colour',
			'--result-file',
			resultFile,
			'plan',
			'measure',
			'--targets-file',
			targetsFile,
			'--measure-file',
			measureFile,
			...(inputs.store === '' ? [] : ['--store', inputs.store])
		],
		signal
	);

	return measureResponse(await readMeasureResults(resultFile));
}

// A run that never opened its result file recorded no result. Any other read
// failure comes from the environment, so it propagates unchanged.
async function readMeasureResults(resultFile: string): Promise<string> {
	try {
		return await readFile(resultFile, 'utf8');
	} catch (error) {
		if (isFileNotFound(error)) {
			throw new MeasureResultMissingError();
		}

		throw error;
	}
}

function measureResponse(recorded: string): ReadonlyMap<string, number> {
	let events: readonly ReporterResultEvent[];

	try {
		events = parseReporterResults(recorded);
	} catch (error) {
		throw new MeasureResultInvalidError({ cause: error });
	}

	for (const event of events) {
		if (event.kind !== 'plan-measure') {
			continue;
		}

		const response = planMeasureResultSchema.safeParse(event.data);

		if (!response.success) {
			throw new MeasureResultInvalidError({ cause: response.error });
		}

		return new Map(
			Object.entries(response.data.measurements).map(([attribute, sizes]) => [
				attribute,
				sizes.narSize
			])
		);
	}

	throw new MeasureResultMissingError();
}

function queryInstallableFor(
	target: PublishTarget,
	evaluation: TargetEvaluation | undefined
): string | undefined {
	if (evaluation === undefined) {
		return undefined;
	}

	return `${evaluation.rootDrvPath}^${target.outputs.join(',')}`;
}

// Return no expected path unless exactly one selected output was resolved. The
// build job treats a missing expected path as requiring a build; choosing one
// output from a multi-output target could incorrectly prune it.
function expectedPathFor(
	target: PublishTarget,
	evaluation: TargetEvaluation | undefined
): StorePathString | undefined {
	if (
		target.outputs.length !== 1 ||
		evaluation?.targetPaths.length !== target.outputs.length
	) {
		return undefined;
	}

	return evaluation.targetPaths[0];
}

// GitHub runs at most this many jobs for a single matrix; an oversized plan
// is refused at plan time with the matrix and the counts named.
export const maximumMatrixJobs = 256;

export function matrix(name: string, entries: readonly object[]): string {
	if (entries.length > maximumMatrixJobs) {
		throw new MatrixJobLimitError(name, entries.length, maximumMatrixJobs);
	}

	return JSON.stringify({ include: entries });
}
