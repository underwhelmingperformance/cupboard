import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

import { withReadAuthentication } from '@cupboard/nix';
import {
	ReadRefusalError,
	ReadResponseInvalidError,
	type ReadRpc,
	readRpc
} from '@cupboard/nix/read-rpc';
import {
	type CacheScope,
	type StoreDirectory,
	type StorePathHash,
	storePathSchema,
	type StorePathString
} from '@cupboard/nix-store/scalars';
import { StorePath } from '@cupboard/nix-store/store-path';
import { canonicalHref } from '@cupboard/nix-store/url';
import { cacheAvailabilityMaxPaths } from '@cupboard/protocol/cache-availability';
import {
	canonicalRootSuffix,
	type Cohort,
	type CohortPreFilterDecision,
	type PublishPlan,
	type PublishTarget,
	type RetainedTarget
} from '@cupboard/protocol/publish-plan';
import { type RandomSource } from '@cupboard/shared/backoff';
import { basicAuthHeader, type BasicCredential } from '@cupboard/shared/http';
import { lookupInPages } from '@cupboard/shared/paging';
import { loggedUrl, retryingFetcher } from '@cupboard/shared/retry';
import { type DeadlineTimer } from '@cupboard/shared/timeout';
import { StatusCodes } from 'http-status-codes';
import { z } from 'zod';

import {
	CacheAvailabilityQueryError,
	CacheAvailabilityResponseMalformedError,
	CacheAvailabilityResponseSchemaError,
	CacheAvailabilityResponseUnexpectedHashError,
	CohortExecutionContextError,
	CohortFailureToleranceError,
	DerivationGraphShapeError,
	DerivationNodeMissingError,
	DuplicateGroupKeyError,
	PublishPlanInvariantError,
	TargetEvaluationError,
	TargetEvaluationResponseError,
	TargetRootUnresolvedError
} from './errors.ts';
import { cacheUrlFor } from './substituters.ts';

const execFileAsync = promisify(execFile);
const maximumAvailabilityResponseBytes = 16 * 1024 * 1024;
const minimumErrorStatus: number = StatusCodes.BAD_REQUEST;

export const maximumConcurrentAvailabilityQueries = 4;

export type NixEvaluator = (
	arguments_: readonly string[]
) => Promise<{ stdout: string }>;

const defaultNixEvaluator: NixEvaluator = (arguments_) =>
	execFileAsync('nix', [...arguments_], {
		encoding: 'utf8',
		maxBuffer: 256 * 1024 * 1024
	});

/**
A stable key for joining a target with its evaluated paths and coverage.
*/
export function targetIdentityKey(target: PublishTarget): string {
	return JSON.stringify([
		canonicalRootSuffix(target.rootSuffix),
		target.attr,
		target.outputs
	]);
}

/**
Replaces each aggregate target with one synthetic target per component.
Components inherit the aggregate's execution context, failure policy, cohort
and root suffix, so they publish under one retention root. Targets without
components pass through unchanged. The aggregate itself is not evaluated or
built; the activating machine assembles it from the published components.
Input validation limits the component list to the number of targets a root
can accept in one update.
*/
export function expandComponents(
	targets: readonly PublishTarget[]
): readonly PublishTarget[] {
	return targets.flatMap((target) => {
		if (target.components === undefined) {
			return [target];
		}

		return target.components.map((component): PublishTarget => ({
			attr: component.attr,
			...(component.rootDrvPath !== undefined && {
				rootDrvPath: component.rootDrvPath
			}),
			system: target.system,
			os: target.os,
			remote: target.remote,
			bestEffort: target.bestEffort,
			rootSuffix: target.rootSuffix,
			outputs: component.outputs,
			...(target.cohort !== undefined && { cohort: target.cohort })
		}));
	});
}

export interface DerivationOutput {
	readonly name: string;
	readonly path?: StorePathString;
}

interface DerivationNode {
	readonly drvPath: string;
	readonly outputs: readonly DerivationOutput[];
}

export interface TargetEvaluation {
	readonly target: PublishTarget;
	readonly rootDrvPath: string;
	readonly targetPaths: readonly StorePathString[];
}

export interface UnevaluatedTarget {
	readonly target: PublishTarget;
	readonly reason: string;
}

export interface EvaluatedTargets {
	readonly evaluations: readonly TargetEvaluation[];
	readonly unevaluated: readonly UnevaluatedTarget[];
}

interface ResolvedTargetRoot {
	readonly target: PublishTarget;
	readonly rootDrvPath: string;
}

export function planPublish(options: {
	readonly evaluations: readonly TargetEvaluation[];
	readonly retainedRoots: ReadonlySet<string>;
	readonly unevaluated?: readonly PublishTarget[];
}): PublishPlan {
	const retained: RetainedTarget[] = [];
	const pending: TargetEvaluation[] = [];

	for (const evaluation of options.evaluations) {
		if (options.retainedRoots.has(evaluation.target.rootSuffix)) {
			retained.push({ ...evaluation.target, paths: evaluation.targetPaths });
			continue;
		}

		pending.push(evaluation);
	}

	const targets = [
		...pending.map((evaluation) => evaluation.target),
		...(options.unevaluated ?? [])
	];

	// Cohort membership comes from the complete manifest, not the pending build
	// set. A retained target must remain in any cohort job that still runs.
	const allTargets = [
		...options.evaluations.map((evaluation) => evaluation.target),
		...(options.unevaluated ?? [])
	];

	return {
		retained,
		targets,
		cohorts: cohortsFor(allTargets)
	};
}

// Probe only the predictable outputs used by the retained-target check, not
// every path in each target's dependency graph.
export function cacheProbePaths(
	evaluations: readonly TargetEvaluation[]
): StorePathString[] {
	const paths = new Set<StorePathString>(
		evaluations.flatMap((evaluation) => evaluation.targetPaths)
	);

	return paths.values().toArray();
}

export async function evaluateTargets(
	targets: readonly PublishTarget[],
	storeDirectory: StoreDirectory,
	evaluator: NixEvaluator = defaultNixEvaluator
): Promise<EvaluatedTargets> {
	const resolved: ResolvedTargetRoot[] = [];
	const unevaluated: UnevaluatedTarget[] = [];

	for (const target of targets) {
		if (target.rootDrvPath !== undefined) {
			resolved.push({ target, rootDrvPath: target.rootDrvPath });
			continue;
		}

		const error = new TargetRootUnresolvedError(target.attr);

		if (!target.bestEffort) {
			throw error;
		}

		unevaluated.push({ target, reason: error.message });
	}

	if (resolved.length === 0) {
		return { evaluations: [], unevaluated };
	}

	const evaluated = await evaluateResolvedTargets(
		resolved,
		storeDirectory,
		evaluator
	);

	return {
		evaluations: evaluated.filter(
			(evaluation): evaluation is TargetEvaluation =>
				'targetPaths' in evaluation
		),
		unevaluated: [
			...unevaluated,
			...evaluated.filter(
				(evaluation): evaluation is UnevaluatedTarget => 'reason' in evaluation
			)
		]
	};
}

async function evaluateResolvedTargets(
	resolutions: readonly ResolvedTargetRoot[],
	storeDirectory: StoreDirectory,
	evaluator: NixEvaluator
): Promise<(TargetEvaluation | UnevaluatedTarget)[]> {
	if (resolutions.length === 1) {
		return [
			await evaluateResolvedTarget(
				requireFirst(resolutions),
				storeDirectory,
				evaluator
			)
		];
	}

	try {
		const attributes = resolutions.map((resolution) => resolution.target.attr);
		const rootDrvPaths = [
			...new Set(resolutions.map((resolution) => resolution.rootDrvPath))
		];
		const label = attributes.join(', ');
		const value = await evaluateDerivationsAsync(
			rootDrvPaths,
			evaluator,
			label
		);
		const nodes = derivationNodes(label, value, storeDirectory);

		return resolutions.map(({ target, rootDrvPath }) =>
			evaluationForRoot(target, nodes, rootDrvPath)
		);
	} catch {
		const evaluated: (TargetEvaluation | UnevaluatedTarget)[] = [];

		for (const resolution of resolutions) {
			evaluated.push(
				await evaluateResolvedTarget(resolution, storeDirectory, evaluator)
			);
		}

		return evaluated;
	}
}

async function evaluateResolvedTarget(
	resolution: ResolvedTargetRoot,
	storeDirectory: StoreDirectory,
	evaluator: NixEvaluator
): Promise<TargetEvaluation | UnevaluatedTarget> {
	const { target, rootDrvPath } = resolution;

	try {
		const value = await evaluateDerivationsAsync(
			[rootDrvPath],
			evaluator,
			target.attr
		);
		const nodes = derivationNodes(target.attr, value, storeDirectory);

		return evaluationForRoot(target, nodes, rootDrvPath);
	} catch (error) {
		if (!target.bestEffort) {
			throw error;
		}

		return { target, reason: evaluationFailureReason(error) };
	}
}

// Best-effort failures become workflow warnings. Include the evaluator's cause
// so the warning explains the failure instead of reporting only the target.
function evaluationFailureReason(error: unknown): string {
	if (error instanceof TargetEvaluationError && error.cause instanceof Error) {
		return `${error.message}: ${error.cause.message}`;
	}

	return error instanceof Error ? error.message : String(error);
}

function evaluationForRoot(
	target: PublishTarget,
	nodes: ReadonlyMap<string, DerivationNode>,
	rootDrvPath: string
): TargetEvaluation {
	const root = nodes.get(rootDrvPath);

	if (root === undefined) {
		throw new DerivationNodeMissingError(target.attr, rootDrvPath);
	}

	const selected = new Set(target.outputs);
	const targetPaths = root.outputs
		.filter((output) => selected.has(output.name))
		.map((output) => output.path)
		.filter((outputPath) => outputPath !== undefined);

	return { target, rootDrvPath, targetPaths };
}

async function evaluateDerivationsAsync(
	installables: readonly string[],
	evaluator: NixEvaluator,
	label = installables.join(', ')
): Promise<unknown> {
	const arguments_ = ['derivation', 'show', '--', ...installables];

	try {
		const result = await evaluator(arguments_);

		return parseDerivationResponse(label, result.stdout);
	} catch (error) {
		if (error instanceof TargetEvaluationResponseError) {
			throw error;
		}

		throw new TargetEvaluationError(label, { cause: error });
	}
}

function parseDerivationResponse(label: string, stdout: string): unknown {
	try {
		return JSON.parse(stdout);
	} catch (error) {
		throw new TargetEvaluationResponseError(
			label,
			error instanceof SyntaxError ? error : new SyntaxError(String(error))
		);
	}
}

const derivationOutputSchema = z.looseObject({ path: z.string().optional() });

// An output path can appear in `path` or in the matching `env` value.
// Content-addressed placeholders are not store paths, so those outputs remain
// unresolved. Ignore fields that planning does not use.
const derivationNodeBaseSchema = z.looseObject({
	outputs: z.record(z.string(), derivationOutputSchema).default({}),
	env: z.record(z.string(), z.string()).default({})
});

type DerivationNodeDocumentEntry = z.output<typeof derivationNodeBaseSchema>;

function derivationNodeSchema(storeDirectory: StoreDirectory) {
	return derivationNodeBaseSchema.transform((node) => ({
		outputs: nodeOutputs(node, storeDirectory)
	}));
}

// Nix prints a bare map from derivation path to node. The Determinate evaluator
// wraps the same map in `derivations`; unwrap it before parsing the nodes.
const derivationWrapperSchema = z.looseObject({
	derivations: z.record(z.string(), z.unknown())
});

function derivationDocumentSchema(storeDirectory: StoreDirectory) {
	return z.preprocess(
		(value) => {
			const wrapper = derivationWrapperSchema.safeParse(value);

			return wrapper.success ? wrapper.data.derivations : value;
		},
		z.record(z.string(), derivationNodeSchema(storeDirectory))
	);
}

function derivationNodes(
	attribute: string,
	value: unknown,
	storeDirectory: StoreDirectory
): Map<string, DerivationNode> {
	const parsed = derivationDocumentSchema(storeDirectory).safeParse(value);

	if (!parsed.success) {
		throw new DerivationGraphShapeError(attribute, { cause: parsed.error });
	}

	const nodes = new Map<string, DerivationNode>();

	for (const [rawDrvPath, body] of Object.entries(parsed.data)) {
		const drvPath = absoluteStorePath(rawDrvPath, storeDirectory);
		nodes.set(drvPath, { drvPath, ...body });
	}

	return nodes;
}

function nodeOutputs(
	node: DerivationNodeDocumentEntry,
	storeDirectory: StoreDirectory
): DerivationOutput[] {
	return Object.entries(node.outputs).map(([name, output]) => {
		const candidate = output.path ?? node.env[name];

		if (candidate === undefined) {
			return { name };
		}

		const path = storePathSchema.safeParse(
			absoluteStorePath(candidate, storeDirectory)
		);

		return path.success ? { name, path: path.data } : { name };
	});
}

// A bare derivation basename refers to the store used by the Nix evaluator.
// Resolve it against that store's configured directory, not `/nix/store`.
function absoluteStorePath(
	storePath: string,
	storeDirectory: StoreDirectory
): string {
	const prefix = `${storeDirectory}/`;

	return storePath.startsWith(prefix) ? storePath : `${prefix}${storePath}`;
}

interface ProbeOptions {
	readonly baseUrl: URL;
	readonly paths: readonly StorePathString[];
	readonly credentials?: BasicCredential;
	readonly fetcher?: typeof fetch;
	readonly signal?: AbortSignal;
	/**
	The random source for the backoff between attempts. The default is
	`Math.random`.
	*/
	readonly random?: RandomSource;
	/**
	The timer that arms the deadline of each request. The default uses
	`setTimeout`.
	*/
	readonly deadlineTimer?: DeadlineTimer;
}

export function availableCachePaths(
	options: ProbeOptions & {
		readonly cache: CacheScope;
	}
): Promise<Set<StorePathString>> {
	return availablePathsAt(
		cacheUrlFor(options.baseUrl, options.cache),
		options,
		cacheAvailabilityMaxPaths
	);
}

async function availablePathsAt(
	probeUrl: URL,
	options: ProbeOptions,
	maximumBatchSize: number
): Promise<Set<StorePathString>> {
	const paths = new Set(options.paths).values().toArray();

	if (paths.length === 0) {
		return new Set();
	}

	const pathsByHash = Map.groupBy(paths, (storePath) =>
		StorePath.hash(storePath)
	);

	const hashes = pathsByHash.keys().toArray();
	// Append the protocol path to one canonical rendering of the cache URL.
	const url = new URL(canonicalHref(probeUrl));
	const { missingPaths } = readRpc(url, {
		fetcher: retryingFetcher(
			withReadAuthentication(options.fetcher ?? fetch, {
				tenantUrl: options.baseUrl
			}),
			'replay-safe',
			{ trustedOrigin: new URL(options.baseUrl).origin, random: options.random }
		),
		...(options.credentials !== undefined && {
			headers: basicAuthHeader(options.credentials)
		}),
		maximumResponseBytes: maximumAvailabilityResponseBytes,
		description: 'cache availability response'
	});
	const target = `${url.href}/api/v1/missing-paths`;
	const availability = await lookupInPages(hashes, {
		pageSize: maximumBatchSize,
		concurrency: maximumConcurrentAvailabilityQueries,
		finishFirstPage: true,
		deadline: {
			target: { url: loggedUrl(target) },
			replaySafety: 'replay-safe',
			...(options.signal !== undefined && { signal: options.signal }),
			random: options.random,
			deadlineTimer: options.deadlineTimer
		},
		request: async (batch, signal) => {
			const missing = new Set(
				await queryMissingStorePathHashes(missingPaths, batch, signal)
			);
			return batch.map((hash) => (missing.has(hash) ? 'missing' : 'available'));
		}
	});
	const available = new Set<StorePathString>();

	for (const [index, matchingPaths] of pathsByHash
		.values()
		.toArray()
		.entries()) {
		if (availability[index] !== 'available') {
			continue;
		}

		for (const storePath of matchingPaths) {
			available.add(storePath);
		}
	}

	return available;
}

async function queryMissingStorePathHashes(
	missingPaths: ReadRpc['missingPaths'],
	storePathHashes: readonly StorePathHash[],
	signal: AbortSignal
): Promise<readonly StorePathHash[]> {
	let answer: Awaited<ReturnType<ReadRpc['missingPaths']>>;

	try {
		answer = await missingPaths(
			{ storePathHashes: [...storePathHashes] },
			{ signal }
		);
	} catch (error) {
		throw availabilityQueryError(error);
	}

	const requested = new Set(storePathHashes);
	const unexpected = answer.missingStorePathHashes.find(
		(storePathHash) => !requested.has(storePathHash)
	);

	if (unexpected !== undefined) {
		throw new CacheAvailabilityResponseUnexpectedHashError(unexpected);
	}

	return answer.missingStorePathHashes;
}

// Every refusal is reported by its status. A failure of the transport or of a
// body while it is read keeps its error, so the deadline can retry it.
function availabilityQueryError(error: unknown): unknown {
	if (error instanceof ReadRefusalError) {
		return new CacheAvailabilityQueryError(error.status);
	}

	if (!(error instanceof ReadResponseInvalidError)) {
		return error;
	}

	if (error.status >= minimumErrorStatus) {
		return new CacheAvailabilityQueryError(error.status);
	}

	return error.reason === 'schema'
		? new CacheAvailabilityResponseSchemaError(error)
		: new CacheAvailabilityResponseMalformedError(error);
}

/**
Fails the plan when two cohorts would emit the same key. The workflow selects
a job by its key alone, so two cohorts sharing one could not be told apart.
*/
export function assertDistinctGroupKeys(
	groups: readonly { readonly key: string }[]
): void {
	const seen = new Set<string>();

	for (const group of groups) {
		if (seen.has(group.key)) {
			throw new DuplicateGroupKeyError(group.key);
		}

		seen.add(group.key);
	}
}

// GitHub matches runner labels case-insensitively, so grouping and keying
// compare this canonical form, never the raw spelling.
function canonicalRunnerLabel(label: string): string {
	return label.toLowerCase();
}

function executionContextKey(target: PublishTarget): string {
	return JSON.stringify([
		target.system,
		canonicalRunnerLabel(target.os),
		target.remote
	]);
}

export function isBestEffortCohort(members: readonly PublishTarget[]): boolean {
	return members.every((member) => member.bestEffort);
}

/**
Destination availability does not change cohort membership. Partition the
complete manifest by explicit `cohort` label, with an individual cohort for
each target that has no label.
*/
export function cohortsFor(targets: readonly PublishTarget[]): Cohort[] {
	const byLabel = Map.groupBy(
		targets,
		(target) => target.cohort ?? target.attr
	);

	const cohorts = byLabel
		.entries()
		.map(([label, members]) => cohortFor(label, members))
		.toArray()
		.toSorted((left, right) => left.key.localeCompare(right.key));

	assertDistinctGroupKeys(cohorts);

	return cohorts;
}

function cohortFor(label: string, members: readonly PublishTarget[]): Cohort {
	const first = requireFirst(members);
	const context = executionContextKey(first);

	for (const member of members) {
		if (executionContextKey(member) !== context) {
			throw new CohortExecutionContextError(label, first.attr, member.attr);
		}

		if (member.bestEffort !== first.bestEffort) {
			const bestEffortAttribute = first.bestEffort ? first.attr : member.attr;
			const requiredAttribute = first.bestEffort ? member.attr : first.attr;

			throw new CohortFailureToleranceError(
				label,
				bestEffortAttribute,
				requiredAttribute
			);
		}
	}

	return {
		key: cohortKey(label, first),
		system: first.system,
		os: first.os,
		remote: first.remote,
		targets: members,
		installables: members.map(
			(member) => `${member.attr}^${member.outputs.join(',')}`
		)
	};
}

// Combine readable context fields with a 64-bit hash of the complete tuple.
// The label is part of the hash so per-target cohorts remain distinct within
// one execution context. Hashing also prevents ambiguous joined fields such as
// (`a-b`, `c`) and (`a`, `b-c`) from colliding. `assertDistinctGroupKeys`
// rejects any remaining collision.
function cohortKey(label: string, target: PublishTarget): string {
	const os = canonicalRunnerLabel(target.os);
	const mode = target.remote ? 'remote' : 'local';
	const digest = createHash('sha256')
		.update(JSON.stringify([target.system, os, target.remote, label]))
		.digest('hex')
		.slice(0, 16);

	return `cohort-${target.system}-${os}-${mode}-${digest}`;
}

export type TargetCoverageStatus =
	'covered' | 'not-covered' | 'unknown-output' | 'failed';

/**
`covered` requires the root's last reconciled list to contain every current
output. Keep unknown output paths and failed reads distinct so callers do not
treat them as cache misses.
*/
export interface TargetCoverage {
	readonly attr: string;
	readonly status: TargetCoverageStatus;
	readonly reason?: string;
}

/**
A retained root covers a known-output target only when its last reconciled
path list contains every current output. Callers handle unknown outputs and
failed reads before this check.
*/
export function evaluateTargetCoverage(
	target: PublishTarget,
	targetPaths: readonly StorePathString[],
	check: {
		readonly retained: boolean;
		readonly reconciledPaths: ReadonlySet<StorePathString>;
	}
): TargetCoverage {
	if (!check.retained) {
		return { attr: target.attr, status: 'not-covered' };
	}

	const isCovered = targetPaths.every((path) =>
		check.reconciledPaths.has(path)
	);

	return { attr: target.attr, status: isCovered ? 'covered' : 'not-covered' };
}

/**
The advisory pre-filter may prune a cohort only when every member is covered.
An uncovered, unknown or failed member keeps the job in the plan. Failures
record their reasons but do not fail planning because this check exists only
to avoid unnecessary runner work.
*/
export function cohortPreFilterDecision(
	cohort: Cohort,
	coverageByTarget: ReadonlyMap<string, TargetCoverage>
): CohortPreFilterDecision {
	const coverage = cohort.targets.map(
		(target): TargetCoverage =>
			coverageByTarget.get(targetIdentityKey(target)) ?? {
				attr: target.attr,
				status: 'not-covered'
			}
	);
	const failures = coverage.filter((entry) => entry.status === 'failed');

	if (failures.length > 0) {
		return {
			key: cohort.key,
			pruned: false,
			reason: failures
				.map((entry) => `${entry.attr}: ${entry.reason ?? 'unknown failure'}`)
				.join('; ')
		};
	}

	const isPruned = coverage.every((entry) => entry.status === 'covered');

	return { key: cohort.key, pruned: isPruned };
}

function requireFirst<T>(values: readonly T[]): T {
	const [first] = values;

	if (first === undefined) {
		throw new PublishPlanInvariantError('index 0');
	}

	return first;
}
