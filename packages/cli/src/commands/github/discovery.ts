import { Buffer } from 'node:buffer';

import { parseTenantCacheUrl } from '@cupboard/nix-store/cache-url';
import { canonicalHref, withoutTrailingSlashes } from '@cupboard/nix-store/url';
import { StatusCodes } from 'http-status-codes';
import { parseDocument } from 'yaml';
import { z } from 'zod';

import { abortReason } from '../../abort.ts';
import {
	CliError,
	WorkflowReferenceExactRequiredError,
	WorkflowReferenceMalformedError,
	WorkflowReferenceMutableError,
	WorkflowReferenceTagPatternError,
	WorkflowReferenceUnpinnedError
} from '../../errors.ts';
import {
	githubApi,
	GithubPermissionError,
	GithubRateLimitError,
	isGithubRateLimitResponse,
	isGithubResponseStatus,
	type LookupRepositoryOptions,
	throwIfGithubTemporaryError
} from '../oidc-trust/github.ts';

import { parseExactWorkflowReference } from './convention.ts';
import {
	expressionInputs,
	jobConditionOutcome,
	type JobDependencyGate
} from './job-condition.ts';
import { ReferencePattern } from './reference-pattern.ts';

type WorkflowInput = string | number | boolean;
type WorkflowInputs = Readonly<Record<string, WorkflowInput>>;
export type AccessKeyWiring = 'none' | 'configured' | 'unknown';

export interface WorkflowSource {
	resolveWorkflowReference?(
		repository: string,
		reference: string
	): Promise<string>;
	resolveBranch(repository: string, branch: string): Promise<string>;
	list(repository: string, reference: string): Promise<readonly string[]>;
	read(repository: string, path: string, reference: string): Promise<string>;
}

export const referenceFilterKeys = [
	'branches',
	'branches-ignore',
	'tags',
	'tags-ignore'
] as const;
export type ReferenceFilterKey = (typeof referenceFilterKeys)[number];

export interface WorkflowTrigger {
	readonly event: string;
	readonly activityTypes?: readonly string[] | 'unknown';
	readonly dependencyGates?: readonly JobDependencyGate[];
	readonly filters: Readonly<
		Partial<Record<ReferenceFilterKey, readonly string[]>>
	>;
	readonly hasPathFilter: boolean;
	/**
	The job's `if` conditions. They are set only when the check cannot
	evaluate whether they allow the job to run for this event.
	*/
	readonly undecidedConditions?: readonly string[];
	/**
	Set for a `pull_request` trigger when the job's conditions exclude pull
	requests from forks.
	*/
	readonly isSameRepositoryOnly?: boolean;
}

export interface DiscoveredPublishingJob {
	readonly caller: string;
	readonly job: string;
	readonly kind: 'flake' | 'installable';
	readonly trustedContributorReuse?: true;
	readonly pullRequestsReadPermission?: 'granted' | 'missing' | 'unknown';
	/**
	Set only when the referenced push step specifies a nonempty run-root input.
	*/
	readonly installableRunRoot?: true;
	/**
	Set for a flake job whose cohort step at the pinned workflow reference
	accepts `record-build-inputs`, so that its runs request
	`build-inputs:record`.
	*/
	readonly recordsBuildInputs?: true;
	/**
	Set for a flake job when the check cannot read the flake workflow at its
	pinned reference, with the reason. The check then cannot tell whether the
	job's runs request `build-inputs:record`.
	*/
	readonly buildInputsRecordingUnverified?: string;
	/**
	Set for a flake job that manages a pull-request cache under the preset, when
	the check can read the flake workflow at its pinned reference. It is true
	when that workflow has the `close-cache` job of earlier releases, which
	closes the pull request's cache in `closed` runs.
	*/
	readonly doesClosePullRequestCache?: boolean;
	/**
	Set for an installable job that manages a pull-request cache, when the
	check can read the flake workflow of the job's pinned release. It is true
	when that flake workflow has the `close-cache` job. Such a release has a
	CLI that cannot read a cache summary with an idle lifetime.
	*/
	readonly releaseHasCloseCacheJob?: boolean;
	readonly workflowRef: string;
	readonly workflowRefInput?: string;
	readonly inputs: WorkflowInputs;
	/**
	Set for a flake job whose `push` input is an expression that the check can
	evaluate. `inputs` has the value of each input that the expression reads,
	keyed by lowercase name. The value comes from the calling job or from the
	input's default.
	*/
	readonly pushExpression?: {
		readonly expression: string;
		readonly inputs: WorkflowInputs;
	};
	readonly accessKeyWiring?: {
		readonly cache: AccessKeyWiring;
		readonly view: AccessKeyWiring;
	};
	readonly privateSubstitutersWiring?: 'configured' | 'unknown';
	readonly triggers: readonly WorkflowTrigger[];
	readonly excludedPullRequestTrigger?: WorkflowTrigger;
}

/**
The workflow that the `job_workflow_ref` claim of an unverified job's OIDC
token refers to: a Cupboard publishing workflow, a workflow file in the
checked repository, a reusable workflow in another repository, or a workflow
that the check could not read.
*/
export type UnverifiedJobWorkflow =
	'cupboard' | 'repository' | 'external' | 'unknown';

export interface UnverifiedPublishingJob {
	readonly caller: string;
	readonly job: string;
	readonly workflow: UnverifiedJobWorkflow;
	readonly workflowRef?: string;
	readonly detail: string;
}

export interface WorkflowDiscovery {
	readonly revision: string;
	readonly jobs: readonly DiscoveredPublishingJob[];
	readonly unverified: readonly UnverifiedPublishingJob[];
}

export class WorkflowDiscoveryError extends CliError {
	override readonly humanMessage: string =
		'The GitHub workflow could not be inspected. Check the repository reference, workflow file and GitHub access. Use --debug for diagnostic information.';

	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = 'WorkflowDiscoveryError';
	}
}

export class WorkflowParseError extends WorkflowDiscoveryError {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = 'WorkflowParseError';
	}
}

export class WorkflowBranchNotFoundError extends WorkflowDiscoveryError {
	override readonly humanMessage: string;
	public readonly repository: string;
	public readonly branch: string;

	constructor(repository: string, branch: string) {
		super(`GitHub repository ${repository} has no branch ${branch}.`);
		this.repository = repository;
		this.branch = branch;
		this.name = 'WorkflowBranchNotFoundError';
		this.humanMessage = this.message;
	}
}

export class WorkflowReferenceMissingError extends WorkflowDiscoveryError {
	override readonly humanMessage: string;
	public readonly repository: string;
	public readonly reference: string;

	constructor(repository: string, reference: string) {
		super(
			`GitHub could not find a tag or branch for ${repository}@${reference}`
		);
		this.repository = repository;
		this.reference = reference;
		this.name = 'WorkflowReferenceMissingError';
		this.humanMessage = this.message;
	}
}

const inputSchema = z.union([z.string(), z.number(), z.boolean()]);
const mappingSchema = z.record(z.string(), z.unknown());

// GitHub accepts one pattern or a list. A value of another shape becomes a
// pattern that the check reports as unsupported.
const patternsSchema = z
	.unknown()
	.transform((value): readonly string[] =>
		(Array.isArray(value) ? value : [value]).map((pattern: unknown) =>
			typeof pattern === 'string' ? pattern : JSON.stringify(pattern)
		)
	);

const inputDeclarationSchema = z
	.looseObject({
		default: inputSchema.optional().catch(undefined),
		type: z.string().optional().catch(undefined)
	})
	.catch({});
const inputDeclarationsSchema = z
	.record(z.string(), inputDeclarationSchema)
	.optional()
	.catch(undefined);

const eventSchema = z.looseObject({
	types: z.unknown().optional(),
	branches: patternsSchema.optional(),
	'branches-ignore': patternsSchema.optional(),
	tags: patternsSchema.optional(),
	'tags-ignore': patternsSchema.optional(),
	paths: z.unknown().optional(),
	'paths-ignore': z.unknown().optional(),
	inputs: inputDeclarationsSchema
});
// An event without configuration, such as `pull_request:`, parses as null.
const eventConfigurationSchema = eventSchema.optional().catch(undefined);
const eventsSchema = z.record(z.string(), eventConfigurationSchema);

const stepSchema = z.looseObject({
	uses: z.string().optional().catch(undefined),
	run: z.string().optional().catch(undefined),
	with: mappingSchema.optional().catch(undefined)
});
const stepsSchema = z.array(stepSchema.catch({})).optional().catch(undefined);

const jobSchema = z.looseObject({
	if: z.unknown().optional(),
	needs: z.unknown().optional(),
	uses: z.string().optional().catch(undefined),
	with: mappingSchema.optional().catch(undefined),
	secrets: z.unknown().optional(),
	permissions: z.unknown().optional(),
	steps: stepsSchema
});
const jobsSchema = z
	.record(z.string(), jobSchema.catch({}))
	.optional()
	.catch(undefined);

const eventListSchema = z.array(z.unknown());
const onSchema = z
	.union([z.string(), eventListSchema, eventsSchema])
	.optional()
	.catch(undefined);

const workflowSchema = z.looseObject({
	on: onSchema,
	jobs: jobsSchema,
	permissions: z.unknown().optional()
});

const actionSchema = z.looseObject({
	runs: z
		.looseObject({
			using: z.string().optional().catch(undefined),
			steps: stepsSchema
		})
		.optional()
		.catch(undefined)
});

type Workflow = z.output<typeof workflowSchema>;
type WorkflowJob = z.output<typeof jobSchema>;
type WorkflowStep = z.output<typeof stepSchema>;
function yamlFile<T>(
	content: string,
	path: string,
	schema: z.ZodType<T>,
	description: string
): T {
	const parsed = parseDocument(content, { uniqueKeys: true });

	if (parsed.errors.length > 0) {
		throw new WorkflowParseError(
			`Cannot parse ${path}: ${parsed.errors[0]?.message ?? 'invalid YAML'}`,
			{
				cause: parsed.errors[0]
			}
		);
	}

	const file = schema.safeParse(parsed.toJS());

	if (!file.success) {
		throw new WorkflowParseError(`${path} must contain ${description}`, {
			cause: file.error
		});
	}

	return file.data;
}

function workflowTriggers(on: Workflow['on']): WorkflowTrigger[] {
	if (typeof on === 'string') {
		return [{ event: on, filters: {}, hasPathFilter: false }];
	}

	if (Array.isArray(on)) {
		return on
			.filter((entry): entry is string => typeof entry === 'string')
			.map((event) => ({ event, filters: {}, hasPathFilter: false }));
	}

	return Object.entries(on ?? {}).map(([event, configuration]) => ({
		event,
		...(event === 'pull_request' &&
			configuration?.types !== undefined && {
				activityTypes: activityTypes(configuration.types)
			}),
		filters: Object.fromEntries(
			referenceFilterKeys.flatMap((key) => {
				const patterns = configuration?.[key];

				return patterns === undefined ? [] : [[key, patterns]];
			})
		),
		hasPathFilter:
			configuration?.paths !== undefined ||
			configuration?.['paths-ignore'] !== undefined
	}));
}

function activityTypes(value: unknown): readonly string[] | 'unknown' {
	if (
		!Array.isArray(value) ||
		value.some(
			(entry: unknown) => typeof entry !== 'string' || entry.includes('${{')
		)
	) {
		return 'unknown';
	}

	return z.array(z.string()).parse(value);
}

function jobCondition(value: unknown): string | boolean {
	if (value === undefined) {
		return true;
	}
	return typeof value === 'string' || typeof value === 'boolean'
		? value
		: `unsupported condition (${JSON.stringify(value)})`;
}

interface DependencyTraversal {
	readonly ancestors: ReadonlySet<string>;
	readonly budget: { remaining: number };
}

function jobDependencyGate(
	jobs: NonNullable<Workflow['jobs']>,
	id: string,
	traversal: DependencyTraversal
): JobDependencyGate {
	const job = jobs[id];
	if (
		job === undefined ||
		!Object.hasOwn(jobs, id) ||
		traversal.ancestors.has(id) ||
		traversal.ancestors.size >= 32 ||
		traversal.budget.remaining <= 0
	) {
		return { condition: true, dependencies: 'unknown' };
	}
	traversal.budget.remaining -= 1;
	const condition = jobCondition(job.if);
	if (job.needs === undefined) {
		return { condition, dependencies: [] };
	}
	const names = typeof job.needs === 'string' ? [job.needs] : job.needs;
	if (
		!Array.isArray(names) ||
		names.some(
			(name: unknown) => typeof name !== 'string' || name.includes('${{')
		)
	) {
		return { condition, dependencies: 'unknown' };
	}
	const visited: DependencyTraversal = {
		ancestors: new Set([...traversal.ancestors, id]),
		budget: traversal.budget
	};
	return {
		condition,
		dependencies: z
			.array(z.string())
			.parse(names)
			.map((name) => jobDependencyGate(jobs, name, visited))
	};
}

type InputDeclaration = z.output<typeof inputDeclarationSchema>;

// GitHub matches input names without regard to case, so the check keys the
// inputs of a workflow by lowercase name. A map has no inherited entries, so
// an input name such as `constructor` finds only a declared or passed input.
function lowercaseMap<T>(
	entries: Readonly<Record<string, T>>
): ReadonlyMap<string, T> {
	return new Map(
		Object.entries(entries).map(([key, value]) => [key.toLowerCase(), value])
	);
}

function inputDeclarations(
	workflow: Workflow
): ReadonlyMap<string, InputDeclaration> {
	const on = workflow.on;
	const declarations =
		typeof on === 'object' && !Array.isArray(on)
			? on.workflow_call?.inputs
			: undefined;

	return lowercaseMap(declarations ?? {});
}

function inputDefaults(
	declarations: ReadonlyMap<string, InputDeclaration>
): ReadonlyMap<string, WorkflowInput> {
	return new Map(
		[...declarations].flatMap(([key, declaration]) =>
			declaration.default === undefined ? [] : [[key, declaration.default]]
		)
	);
}

const passThrough = /^\$\{\{\s*inputs\.([A-Za-z0-9_-]+)\s*\}\}$/;
const inputTypes = new Set(['boolean', 'number', 'string']);

/**
The inputs of the workflow that contains a job, keyed by lowercase name.
`isCalled` is false for a workflow that no other workflow calls. The check
does not resolve such a workflow's inputs.
*/
interface WorkflowInputContext {
	readonly inputs: ReadonlyMap<string, WorkflowInput>;
	readonly declarations: ReadonlyMap<string, InputDeclaration>;
	readonly isCalled: boolean;
}

/**
The `push` expression of a flake job with the values of the inputs that it
reads, or why the check cannot evaluate it.
*/
function pushExpression(
	expression: string,
	context: WorkflowInputContext
):
	| NonNullable<DiscoveredPublishingJob['pushExpression']>
	| { readonly unsupported: string } {
	const read = expressionInputs(expression);

	if (read.outcome === 'unsupported') {
		return {
			unsupported: `the check cannot evaluate ${read.part} in the push input, so it cannot determine whether this job publishes or only reads`
		};
	}

	const values = new Map<string, WorkflowInput>();

	for (const name of read.inputs) {
		if (!context.isCalled) {
			return {
				unsupported: `the push input reads inputs.${name}, but the check reads only the workflow_call inputs of a workflow that another workflow calls, so it cannot determine whether this job publishes or only reads`
			};
		}

		const value = context.inputs.get(name);

		if (
			value === undefined ||
			(typeof value === 'string' && value.includes('${{'))
		) {
			return {
				unsupported: `the push input reads inputs.${name}, which has no literal value or default, so the check cannot determine whether this job publishes or only reads`
			};
		}

		// GitHub may convert a value of another type to the declared type, but
		// the check does not know how, so it does not convert the value.
		const type = context.declarations.get(name)?.type;

		if (type !== undefined && typeof value !== type && inputTypes.has(type)) {
			return {
				unsupported: `the push input reads inputs.${name}, whose value ${JSON.stringify(value)} does not match its declared type ${type}, so the check cannot determine whether this job publishes or only reads`
			};
		}

		values.set(name, value);
	}

	return { expression, inputs: Object.fromEntries(values) };
}

function resolveInputs(
	values: WorkflowJob['with'],
	parent: ReadonlyMap<string, WorkflowInput>
): WorkflowInputs {
	return Object.fromEntries(
		Object.entries(values ?? {}).flatMap(([key, entry]) => {
			const value = inputSchema.safeParse(entry);

			if (!value.success) {
				return [];
			}

			if (typeof value.data === 'string') {
				const parameter = passThrough.exec(value.data)?.[1];

				const resolved =
					parameter === undefined
						? undefined
						: parent.get(parameter.toLowerCase());

				if (resolved !== undefined) {
					return [[key, resolved]];
				}
			}

			return [[key, value.data]];
		})
	);
}

function calledWorkflow(
	uses: string,
	repository: string,
	branch: string,
	revision: string,
	currentReference: string
): { path: string; ref: string } | undefined {
	if (uses.startsWith('./.github/workflows/')) {
		return { path: uses.slice(2), ref: currentReference };
	}

	const prefix = `${repository}/`;

	if (!uses.toLowerCase().startsWith(prefix.toLowerCase())) {
		return;
	}

	const at = uses.lastIndexOf('@');

	if (at === -1) {
		return;
	}

	const reference = uses.slice(at + 1);

	return {
		path: uses.slice(prefix.length, at),
		ref: reference === branch ? revision : reference
	};
}

export const cupboardRepository = 'underwhelmingperformance/cupboard';
const cupboardWorkflowPrefix = `${cupboardRepository}/.github/workflows/`;
const publishingActions = new Set([
	'push',
	'attest',
	'attest-attach',
	'build-cohort',
	'plan',
	'setup'
]);
const cupboardAction =
	/^underwhelmingperformance\/cupboard\/actions\/([^@/]+)@/u;
// The CLI commands that accept --github-oidc and change the tenant. A call
// through a variable, such as "${CUPBOARD_PATH}" cache remove, has no
// `cupboard` word, so the check also looks for the flag itself.
const publishingCommand =
	/\bcupboard\s+(?:push|build-push|attest\s+attach|plan\s+cohort|cache\s+(?:create|remove|close|reopen)|root\s+ensure|confirm)\b|--github-oidc\b/u;

function pullRequestsReadPermission(
	value: unknown
): 'granted' | 'missing' | 'unknown' {
	if (value === 'read-all' || value === 'write-all') {
		return 'granted';
	}
	if (value === undefined) {
		return 'unknown';
	}
	const parsed = z.record(z.string(), z.string()).safeParse(value);
	if (!parsed.success) {
		return 'unknown';
	}
	const permission = parsed.data['pull-requests'];
	if (permission?.includes('${{') === true) {
		return 'unknown';
	}
	return permission === 'read' || permission === 'write'
		? 'granted'
		: 'missing';
}

function publicationKind(
	uses: string
): DiscoveredPublishingJob['kind'] | undefined {
	const reference = uses.toLowerCase();

	if (
		reference.startsWith(
			`${cupboardWorkflowPrefix}cupboard-flake-publish.yml@`
		) ||
		reference.startsWith(
			`${cupboardWorkflowPrefix}cupboard-flake-publish-trusted.yml@`
		)
	) {
		return 'flake';
	}

	if (reference.startsWith(`${cupboardWorkflowPrefix}cupboard-publish.yml@`)) {
		return 'installable';
	}
}

/**
The directory of a local action, such as `.github/actions/publish` for
`uses: ./.github/actions/publish`. GitHub resolves the path from the root of
the repository.
*/
function localActionDirectory(uses: string | undefined): string | undefined {
	if (uses?.startsWith('./') !== true) {
		return undefined;
	}

	return withoutTrailingSlashes(uses.slice(2));
}

function isDirectPublicationStep(step: WorkflowStep, tenant: URL): boolean {
	const action =
		step.uses === undefined
			? undefined
			: cupboardAction.exec(step.uses.toLowerCase())?.[1];

	if (action !== undefined && publishingActions.has(action)) {
		if (action === 'setup') {
			const provisionCache = step.with?.['provision-cache'];

			if (
				provisionCache === undefined ||
				(typeof provisionCache === 'string' && provisionCache.trim() === '')
			) {
				return false;
			}
		}

		const url = step.with?.[action === 'setup' ? 'cache-url' : 'url'];

		return (
			typeof url !== 'string' ||
			url.includes('${{') ||
			isTargetTenant(url, tenant)
		);
	}

	const run = step.run;

	if (run === undefined || !publishingCommand.test(run)) {
		return false;
	}

	const urls = run.match(/https?:\/\/[^\s"'`]+/gu) ?? [];

	return (
		run.includes('$') ||
		urls.length === 0 ||
		urls.some((url) => isTargetTenant(url, tenant))
	);
}

/**
The reference to verify for a Cupboard workflow pin. A caller can write a
tag with or without `refs/tags/`. GitHub resolves bare refs with tag
precedence. Branch refs remain exact for an opted-in repair.
*/
async function pinnedReference(
	uses: string,
	source: WorkflowSource
): Promise<string | undefined> {
	const at = uses.lastIndexOf('@');
	const pin = uses.slice(at + 1);
	const reference =
		pin.startsWith('refs/') || /^[0-9a-f]{40}$/.test(pin)
			? uses
			: `${uses.slice(0, at + 1)}${(await source.resolveWorkflowReference?.(cupboardRepository, pin)) ?? `refs/tags/${pin}`}`;

	try {
		return parseExactWorkflowReference(reference).reference;
	} catch (error) {
		if (
			error instanceof WorkflowReferenceExactRequiredError ||
			error instanceof WorkflowReferenceMalformedError ||
			error instanceof WorkflowReferenceMutableError ||
			error instanceof WorkflowReferenceTagPatternError ||
			error instanceof WorkflowReferenceUnpinnedError
		) {
			return;
		}

		throw error;
	}
}

function isTargetTenant(value: string, tenant: URL): boolean {
	try {
		return parseTenantCacheUrl(new URL(value)).tenantUrl.href === tenant.href;
	} catch {
		return false;
	}
}

function isExternalPublication(inputs: WorkflowInputs, tenant: URL): boolean {
	return Object.entries(inputs).some(
		([input, value]) =>
			typeof value === 'string' &&
			(isTargetTenant(value, tenant) ||
				(value.includes('${{') &&
					(input === 'url' ||
						input.endsWith('-url') ||
						/\b(?:secrets|vars)\./u.test(value))))
	);
}

/**
The triggers for which the job's `if` conditions may allow it to run. A
trigger that a condition excludes is dropped. When the check cannot evaluate
the conditions for a trigger, it keeps the trigger and records the
conditions so that the check can report them.
*/
function conditionedTriggers(
	triggers: readonly WorkflowTrigger[],
	conditions: readonly (string | boolean)[],
	dependencyGates: readonly JobDependencyGate[]
): WorkflowTrigger[] {
	return triggers.flatMap((trigger) => {
		const [branch] = trigger.filters.branches ?? [];
		const reference =
			branch !== undefined &&
			trigger.event === 'push' &&
			trigger.filters.branches?.length === 1 &&
			Object.keys(trigger.filters).length === 1 &&
			ReferencePattern.parse(branch) !== undefined &&
			!branch.includes('*')
				? `refs/heads/${branch}`
				: undefined;
		const outcomes = conditions.map((condition) =>
			jobConditionOutcome(condition, trigger.event, {
				source: 'repository',
				activity: reference === undefined ? undefined : { ref: reference }
			})
		);

		if (outcomes.includes(false)) {
			return [];
		}

		const isSameRepositoryOnly =
			trigger.event === 'pull_request' &&
			conditions.some(
				(condition) =>
					jobConditionOutcome(condition, trigger.event, { source: 'fork' }) ===
					false
			);
		const conditioned = {
			...trigger,
			...(isSameRepositoryOnly && { isSameRepositoryOnly }),
			...(dependencyGates.length > 0 && { dependencyGates })
		};

		if (outcomes.every((outcome) => outcome === true)) {
			return conditioned;
		}

		return {
			...conditioned,
			undecidedConditions: conditions.map(String)
		};
	});
}

interface VisitContext {
	readonly caller: string;
	readonly callerLabel?: string;
	readonly path: string;
	readonly reference: string;
	readonly inputs: WorkflowInputs;
	readonly secretKeys: ReadonlySet<string> | 'unknown';
	readonly triggers: readonly WorkflowTrigger[];
	readonly pullRequestTrigger?: WorkflowTrigger;
	readonly conditions: readonly (string | boolean)[];
	readonly dependencyGates: readonly JobDependencyGate[];
	readonly ancestors: ReadonlySet<string>;
	readonly pullRequestsPermission?: 'granted' | 'missing' | 'unknown';
}

function secretKeys(
	secrets: unknown,
	inherited: ReadonlySet<string> | 'unknown'
): ReadonlySet<string> | 'unknown' {
	if (secrets === undefined) {
		return new Set();
	}

	if (secrets === 'inherit') {
		return inherited === 'unknown' || inherited.size === 0
			? 'unknown'
			: inherited;
	}

	if (
		typeof secrets !== 'object' ||
		secrets === null ||
		Array.isArray(secrets)
	) {
		return 'unknown';
	}

	return new Set(Object.keys(secrets));
}

function accessKeyWiring(
	keys: ReadonlySet<string> | 'unknown'
): DiscoveredPublishingJob['accessKeyWiring'] {
	if (keys === 'unknown') {
		return { cache: 'unknown', view: 'unknown' };
	}

	const cache: AccessKeyWiring = keys.has('access_key') ? 'configured' : 'none';
	const view: AccessKeyWiring = keys.has('view_access_key')
		? 'configured'
		: 'none';

	return cache === 'none' && view === 'none' ? undefined : { cache, view };
}

function hasCloseCacheJob(workflow: Workflow): boolean {
	return Object.hasOwn(workflow.jobs ?? {}, 'close-cache');
}

/**
Whether the flake workflow at `reference`, an exact workflow reference, has
the `close-cache` job of the releases before webhook closure. Undefined when
GitHub refuses to show the workflow or the file is not a workflow.
*/
export async function pinnedWorkflowClosesPullRequestCache(
	reference: string,
	source: WorkflowSource
): Promise<boolean | undefined> {
	const selected = parseExactWorkflowReference(reference);

	try {
		const content = await source.read(
			`${selected.owner}/${selected.repo}`,
			selected.path,
			selected.pin.value
		);

		return hasCloseCacheJob(
			yamlFile(content, selected.path, workflowSchema, 'a workflow object')
		);
	} catch (error) {
		if (
			error instanceof WorkflowDiscoveryError ||
			error instanceof GithubPermissionError
		) {
			return undefined;
		}

		throw error;
	}
}

export async function discoverPublishingJobs(
	repository: string,
	branch: string,
	tenant: URL,
	source: WorkflowSource
): Promise<WorkflowDiscovery> {
	const revision = await source.resolveBranch(repository, branch);
	const jobs: DiscoveredPublishingJob[] = [];
	const unverified: UnverifiedPublishingJob[] = [];
	const files = await source.list(repository, revision);
	const workflows = new Map<string, Promise<Workflow>>();
	type LocalAction = z.output<typeof actionSchema>;

	const actions = new Map<string, Promise<LocalAction>>();
	const workflowReferences = new Map<string, Promise<string | undefined>>();

	function resolvePublishingReference(
		reference: string
	): Promise<string | undefined> {
		const cached = workflowReferences.get(reference);
		if (cached !== undefined) {
			return cached;
		}
		const resolved = pinnedReference(reference, source);
		workflowReferences.set(reference, resolved);
		return resolved;
	}

	function readWorkflow(
		path: string,
		reference: string,
		workflowRepository = repository
	): Promise<Workflow> {
		const location = `${workflowRepository}/${path}@${reference}`;
		const cached = workflows.get(location);

		if (cached !== undefined) {
			return cached;
		}

		const workflow = (async () => {
			const content = await source.read(workflowRepository, path, reference);

			return yamlFile(content, path, workflowSchema, 'a workflow object');
		})();
		workflows.set(location, workflow);

		return workflow;
	}

	async function readPinnedWorkflow(
		workflowReference: string
	): Promise<
		| { readonly kind: 'read'; readonly workflow: Workflow }
		| { readonly kind: 'unreadable'; readonly reason: string }
	> {
		const selected = parseExactWorkflowReference(workflowReference);

		try {
			return {
				kind: 'read',
				workflow: await readWorkflow(
					selected.path,
					selected.pin.value,
					`${selected.owner}/${selected.repo}`
				)
			};
		} catch (error) {
			if (
				error instanceof WorkflowDiscoveryError ||
				error instanceof GithubPermissionError
			) {
				return { kind: 'unreadable', reason: error.message };
			}

			throw error;
		}
	}

	async function flakeWorkflowClosesPullRequestCache(
		workflowReference: string
	): Promise<boolean | undefined> {
		const pinned = await readPinnedWorkflow(workflowReference);

		if (pinned.kind === 'unreadable') {
			return undefined;
		}

		return hasCloseCacheJob(pinned.workflow);
	}

	async function flakeWorkflowRecording(
		workflowReference: string
	): Promise<'records' | 'does-not-record' | { readonly unreadable: string }> {
		const pinned = await readPinnedWorkflow(workflowReference);

		if (pinned.kind === 'unreadable') {
			return { unreadable: pinned.reason };
		}

		const flakeWorkflow = pinned.workflow;

		// A literal false turns recording off. An expression, such as the
		// workflow's check of the event name, can turn it on.
		const doesRecord = Object.values(flakeWorkflow.jobs ?? {})
			.flatMap((job) => job.steps ?? [])
			.some((step) => {
				const value = step.with?.['record-build-inputs'];

				return (
					step.uses === '$/actions/build-cohort' &&
					value !== undefined &&
					value !== false &&
					value !== 'false'
				);
			});

		return doesRecord ? 'records' : 'does-not-record';
	}

	function readAction(
		directory: string,
		reference: string
	): Promise<LocalAction> {
		const location = `${directory}@${reference}`;
		const cached = actions.get(location);

		if (cached !== undefined) {
			return cached;
		}

		const prefix = directory === '' ? '' : `${directory}/`;
		const action = (async () => {
			let path = `${prefix}action.yml`;
			let content: string;

			try {
				content = await source.read(repository, path, reference);
			} catch (error) {
				if (!(error instanceof WorkflowDiscoveryError)) {
					throw error;
				}

				path = `${prefix}action.yaml`;
				content = await source.read(repository, path, reference);
			}

			return yamlFile(content, path, actionSchema, 'an action object');
		})();
		actions.set(location, action);

		return action;
	}

	/**
	Why a job's steps publish directly, or `undefined` when they do not. The
	check also reads the steps of each local composite action that a step
	uses.
	*/
	async function directPublication(
		steps: readonly WorkflowStep[],
		reference: string,
		through: readonly string[]
	): Promise<string | undefined> {
		for (const step of steps) {
			if (isDirectPublicationStep(step, tenant)) {
				const [outer] = through;

				return outer === undefined
					? 'this job calls a Cupboard action or CLI command directly; inspect its tenant, grant and root inputs'
					: `this job calls a Cupboard action or CLI command through the local action ./${outer}; inspect its tenant, grant and root inputs`;
			}

			const directory = localActionDirectory(step.uses);

			if (directory === undefined || through.includes(directory)) {
				continue;
			}

			let action: LocalAction;

			try {
				action = await readAction(directory, reference);
			} catch (error) {
				if (!(error instanceof WorkflowDiscoveryError)) {
					throw error;
				}

				return `the check cannot read the local action ./${directory}: ${error.message}`;
			}

			if (action.runs?.using !== 'composite') {
				continue;
			}

			const detail = await directPublication(
				action.runs.steps ?? [],
				reference,
				[...through, directory]
			);

			if (detail !== undefined) {
				return detail;
			}
		}

		return undefined;
	}

	async function visit(context: VisitContext): Promise<void> {
		const { caller, callerLabel, path, reference } = context;
		const location = `${path}@${reference}`;

		if (context.ancestors.has(location)) {
			unverified.push({
				caller,
				job: callerLabel ?? 'workflow',
				workflow: 'unknown',
				detail: `reusable workflow calls form a cycle at ${location}`
			});
			return;
		}

		let workflow: Workflow;

		try {
			workflow = await readWorkflow(path, reference);
		} catch (error) {
			if (!(error instanceof WorkflowDiscoveryError)) {
				throw error;
			}

			unverified.push({
				caller,
				job: callerLabel ?? 'workflow',
				workflow: 'unknown',
				detail: error.message
			});
			return;
		}

		// A workflow's own inputs exist only when another workflow calls it.
		const declarations = inputDeclarations(workflow);
		const isCalled = callerLabel !== undefined;
		const effectiveInputs = isCalled
			? new Map([
					...inputDefaults(declarations),
					...lowercaseMap(context.inputs)
				])
			: lowercaseMap(context.inputs);
		const ancestors = new Set([...context.ancestors, location]);

		const workflowJobs = Object.entries(workflow.jobs ?? {});

		for (const [jobId, job] of workflowJobs) {
			const label =
				callerLabel === undefined
					? jobId
					: `${callerLabel} (${path.slice(path.lastIndexOf('/') + 1)}: ${jobId})`;
			const conditions =
				job.if === undefined
					? context.conditions
					: [...context.conditions, jobCondition(job.if)];
			const dependencyGates =
				job.needs === undefined
					? context.dependencyGates
					: [
							...context.dependencyGates,
							jobDependencyGate(workflow.jobs ?? {}, jobId, {
								ancestors: new Set(),
								budget: { remaining: 128 }
							})
						];
			const triggers = conditionedTriggers(
				context.triggers,
				conditions,
				dependencyGates
			);

			if (triggers.length === 0 && context.pullRequestTrigger === undefined) {
				continue;
			}

			const direct =
				triggers.length === 0
					? undefined
					: await directPublication(job.steps ?? [], reference, []);

			if (direct !== undefined && triggers.length > 0) {
				unverified.push({
					caller,
					job: label,
					workflow: 'repository',
					detail: direct
				});
			}

			const uses = job.uses;

			if (uses === undefined) {
				continue;
			}

			const supplied = resolveInputs(job.with, effectiveInputs);
			const kind = publicationKind(uses);
			const ownPermission = job.permissions ?? workflow.permissions;
			const localPullRequests =
				ownPermission === undefined
					? (context.pullRequestsPermission ?? 'unknown')
					: pullRequestsReadPermission(ownPermission);
			const pullRequestsPermission =
				context.pullRequestsPermission === 'missing'
					? 'missing'
					: localPullRequests === 'granted' &&
						  context.pullRequestsPermission === 'unknown'
						? 'unknown'
						: localPullRequests;

			const nested =
				kind === undefined
					? calledWorkflow(uses, repository, branch, revision, reference)
					: undefined;

			if (nested !== undefined) {
				await visit({
					caller,
					callerLabel: label,
					path: nested.path,
					reference: nested.ref,
					inputs: supplied,
					pullRequestsPermission,
					secretKeys: secretKeys(job.secrets, context.secretKeys),
					triggers,
					...(context.pullRequestTrigger !== undefined && {
						pullRequestTrigger: context.pullRequestTrigger
					}),
					conditions,
					dependencyGates,
					ancestors
				});
				continue;
			}

			if (kind === undefined) {
				if (
					triggers.length > 0 &&
					uses.includes('/.github/workflows/') &&
					isExternalPublication(supplied, tenant)
				) {
					unverified.push({
						caller,
						job: label,
						workflow: 'external',
						detail: `${uses} is an external reusable workflow; the check cannot inspect its publication steps`
					});
				}

				continue;
			}

			const isPullRequestCacheManaged =
				supplied.publish !== 'none' &&
				(kind === 'flake'
					? supplied.preset === 'pull-request-and-branch' &&
						supplied.push !== false
					: supplied['manage-pr-cache'] === true);
			const excludedPullRequestTrigger =
				isPullRequestCacheManaged &&
				triggers.every((trigger) => trigger.event !== 'pull_request')
					? context.pullRequestTrigger
					: undefined;

			if (excludedPullRequestTrigger === undefined && triggers.length === 0) {
				continue;
			}

			const pin = uses.slice(uses.lastIndexOf('@') + 1);
			const target = supplied.url;
			if (
				typeof target === 'string' &&
				!target.includes('${{') &&
				!isTargetTenant(target, tenant)
			) {
				continue;
			}
			const workflowPath =
				kind === 'flake'
					? 'cupboard-flake-publish.yml'
					: 'cupboard-publish.yml';
			let workflowReference: string | undefined;
			try {
				if (uses.includes('/cupboard-flake-publish-trusted.yml@')) {
					await resolvePublishingReference(uses);
				}
				workflowReference = await resolvePublishingReference(
					`${cupboardWorkflowPrefix}${workflowPath}@${pin}`
				);
			} catch (error) {
				if (!(error instanceof WorkflowReferenceMissingError)) {
					throw error;
				}
				unverified.push({
					caller,
					job: label,
					workflow: 'cupboard',
					detail: error.message
				});
				continue;
			}
			if (typeof target !== 'string' || target.includes('${{')) {
				unverified.push({
					caller,
					job: label,
					workflow: 'cupboard',
					...(workflowReference !== undefined && {
						workflowRef: workflowReference
					}),
					detail: `with.url is missing or uses an expression, so the check cannot determine whether this job targets ${canonicalHref(tenant)}`
				});
				continue;
			}

			if (!isTargetTenant(target, tenant)) {
				continue;
			}

			if (
				supplied.publish !== undefined &&
				supplied.publish !== 'none' &&
				supplied.publish !== 'outputs' &&
				supplied.publish !== 'built' &&
				supplied.publish !== 'closure'
			) {
				unverified.push({
					caller,
					job: label,
					workflow: 'cupboard',
					...(workflowReference !== undefined && {
						workflowRef: workflowReference
					}),
					detail:
						'the publish input is dynamic or invalid, so the check cannot determine whether this job publishes'
				});
				continue;
			}

			const push =
				kind === 'flake' && typeof supplied.push === 'string'
					? pushExpression(supplied.push, {
							inputs: effectiveInputs,
							declarations,
							isCalled
						})
					: undefined;

			if (push !== undefined && 'unsupported' in push) {
				unverified.push({
					caller,
					job: label,
					workflow: 'cupboard',
					...(workflowReference !== undefined && {
						workflowRef: workflowReference
					}),
					detail: push.unsupported
				});
				continue;
			}

			if (workflowReference === undefined) {
				unverified.push({
					caller,
					job: label,
					workflow: 'cupboard',
					detail: `${uses} does not use an exact release tag, branch ref or full commit ID`
				});
				continue;
			}

			let hasInstallableRunRoot = false;

			if (kind === 'installable' && supplied.publish !== 'none') {
				const selected = parseExactWorkflowReference(workflowReference);
				let publishingWorkflow: Workflow;

				try {
					publishingWorkflow = await readWorkflow(
						selected.path,
						selected.pin.value,
						`${selected.owner}/${selected.repo}`
					);
				} catch (error) {
					if (
						!(error instanceof WorkflowDiscoveryError) &&
						!(error instanceof GithubPermissionError)
					) {
						throw error;
					}

					unverified.push({
						caller,
						job: label,
						workflow: 'cupboard',
						workflowRef: workflowReference,
						detail: `the check cannot inspect run-root publication in ${workflowReference}: ${error.message}`
					});
					continue;
				}

				const pushSteps = Object.values(publishingWorkflow.jobs ?? {})
					.flatMap((job) => job.steps ?? [])
					.filter((step) => step.uses === '$/actions/push');

				if (pushSteps.length === 0) {
					unverified.push({
						caller,
						job: label,
						workflow: 'cupboard',
						workflowRef: workflowReference,
						detail: `the check cannot determine run-root publication in ${workflowReference}: no recognised push step`
					});
					continue;
				}

				hasInstallableRunRoot = pushSteps.some(
					(step) =>
						typeof step.with?.['run-root'] === 'string' &&
						step.with['run-root'].trim() !== ''
				);
			}

			const recording =
				kind === 'flake' &&
				(supplied.publish ?? 'built') === 'built' &&
				supplied.push !== false
					? await flakeWorkflowRecording(workflowReference)
					: 'does-not-record';

			const doesClosePullRequestCache =
				kind === 'flake' && isPullRequestCacheManaged
					? await flakeWorkflowClosesPullRequestCache(workflowReference)
					: undefined;
			const releaseHasCloseCacheJob =
				kind === 'installable' && isPullRequestCacheManaged
					? await flakeWorkflowClosesPullRequestCache(
							`${cupboardWorkflowPrefix}cupboard-flake-publish.yml${workflowReference.slice(workflowReference.lastIndexOf('@'))}`
						)
					: undefined;

			const keys = secretKeys(job.secrets, context.secretKeys);
			const readSecrets = accessKeyWiring(keys);

			jobs.push({
				caller,
				job: label,
				kind,
				...(uses.includes('/cupboard-flake-publish-trusted.yml@') && {
					trustedContributorReuse: true as const,
					pullRequestsReadPermission: pullRequestsPermission
				}),
				...(hasInstallableRunRoot && { installableRunRoot: true as const }),
				...(recording === 'records' && { recordsBuildInputs: true as const }),
				...(typeof recording === 'object' && {
					buildInputsRecordingUnverified: recording.unreadable
				}),
				...(doesClosePullRequestCache !== undefined && {
					doesClosePullRequestCache
				}),
				...(releaseHasCloseCacheJob !== undefined && {
					releaseHasCloseCacheJob
				}),
				workflowRef: workflowReference,
				...(!pin.startsWith('refs/') &&
					parseExactWorkflowReference(workflowReference).pin.kind ===
						'branch' && {
						workflowRefInput: `${cupboardWorkflowPrefix}${workflowPath}@${pin}`
					}),
				inputs: supplied,
				...(push !== undefined && { pushExpression: push }),
				...(keys === 'unknown'
					? { privateSubstitutersWiring: 'unknown' as const }
					: keys.has('private_substituters')
						? { privateSubstitutersWiring: 'configured' as const }
						: {}),
				...(readSecrets !== undefined && { accessKeyWiring: readSecrets }),
				triggers,
				...(excludedPullRequestTrigger !== undefined && {
					excludedPullRequestTrigger: {
						...excludedPullRequestTrigger,
						undecidedConditions: conditions.map(String),
						...(dependencyGates.length > 0 && { dependencyGates })
					}
				})
			});
		}
	}

	const sortedFiles = files.toSorted((left, right) =>
		left.localeCompare(right)
	);

	for (const path of sortedFiles) {
		if (!/^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)) {
			continue;
		}

		let workflow: Workflow;

		try {
			workflow = await readWorkflow(path, revision);
		} catch (error) {
			if (!(error instanceof WorkflowDiscoveryError)) {
				throw error;
			}

			unverified.push({
				caller: path,
				job: 'workflow',
				workflow: 'unknown',
				detail: error.message
			});
			continue;
		}

		const triggers = workflowTriggers(workflow.on).filter(
			(trigger) => trigger.event !== 'workflow_call'
		);

		if (triggers.length === 0) {
			continue;
		}

		const pullRequestTrigger = triggers.find(
			(trigger) => trigger.event === 'pull_request'
		);
		await visit({
			caller: path,
			path,
			reference: revision,
			inputs: {},
			secretKeys: new Set(),
			triggers,
			...(pullRequestTrigger !== undefined && {
				pullRequestTrigger
			}),
			conditions: [],
			dependencyGates: [],
			ancestors: new Set()
		});
	}

	return { revision, jobs, unverified };
}

function repositoryParts(repository: string): { owner: string; repo: string } {
	const [owner, repository_] = repository.split('/', 2);

	if (owner === undefined || repository_ === undefined) {
		throw new WorkflowDiscoveryError(`Invalid GitHub repository ${repository}`);
	}

	return { owner, repo: repository_ };
}

export function githubWorkflowSource(
	options: LookupRepositoryOptions = {}
): WorkflowSource {
	const octokit = githubApi(options);

	async function request<T>(
		resource: string,
		body: () => Promise<T>
	): Promise<T> {
		try {
			return await body();
		} catch (error) {
			if (options.signal?.aborted === true) {
				throw abortReason(options.signal);
			}

			if (isGithubRateLimitResponse(error)) {
				throw new GithubRateLimitError();
			}

			if (
				isGithubResponseStatus(error, StatusCodes.UNAUTHORIZED) ||
				isGithubResponseStatus(error, StatusCodes.FORBIDDEN)
			) {
				throw new GithubPermissionError(resource);
			}

			if (error instanceof WorkflowDiscoveryError) {
				throw error;
			}

			throwIfGithubTemporaryError(error, resource);
			throw new WorkflowDiscoveryError(`Cannot read ${resource} from GitHub`, {
				cause: error
			});
		}
	}

	return {
		resolveWorkflowReference(repository, reference) {
			return request(`${repository} workflow ref ${reference}`, async () => {
				for (const prefix of ['tags', 'heads']) {
					try {
						const response = await octokit.rest.git.getRef({
							...repositoryParts(repository),
							ref: `${prefix}/${reference}`,
							headers: { 'cache-control': 'no-cache' }
						});
						return response.data.ref;
					} catch (error) {
						if (!isGithubResponseStatus(error, StatusCodes.NOT_FOUND)) {
							throw error;
						}
					}
				}
				throw new WorkflowReferenceMissingError(repository, reference);
			});
		},
		resolveBranch(repository, branch) {
			return request(`${repository} branch ${branch}`, async () => {
				try {
					// The branch head can change while a cached response is still
					// fresh.
					const response = await octokit.rest.repos.getBranch({
						...repositoryParts(repository),
						branch,
						headers: { 'cache-control': 'no-cache' }
					});

					return response.data.commit.sha;
				} catch (error) {
					if (isGithubResponseStatus(error, StatusCodes.NOT_FOUND)) {
						throw new WorkflowBranchNotFoundError(repository, branch);
					}

					throw error;
				}
			});
		},
		list(repository, reference) {
			return request(`${repository}/.github/workflows`, async () => {
				let response: Awaited<ReturnType<typeof octokit.rest.repos.getContent>>;

				try {
					response = await octokit.rest.repos.getContent({
						...repositoryParts(repository),
						path: '.github/workflows',
						ref: reference
					});
				} catch (error) {
					if (isGithubResponseStatus(error, StatusCodes.NOT_FOUND)) {
						return [];
					}

					throw error;
				}

				if (!Array.isArray(response.data)) {
					throw new WorkflowDiscoveryError(
						`${repository}/.github/workflows is not a directory`
					);
				}

				return response.data.map((file) => file.path);
			});
		},
		read(repository, path, reference) {
			return request(`${repository}/${path}@${reference}`, async () => {
				const response = await octokit.rest.repos.getContent({
					...repositoryParts(repository),
					path,
					ref: reference,
					...(reference.startsWith('refs/heads/') && {
						headers: { 'cache-control': 'no-cache' }
					})
				});

				if (
					Array.isArray(response.data) ||
					response.data.type !== 'file' ||
					response.data.encoding !== 'base64'
				) {
					throw new WorkflowDiscoveryError(
						`${repository}/${path}@${reference} is not a readable workflow file`
					);
				}

				return Buffer.from(response.data.content, 'base64').toString('utf8');
			});
		}
	};
}
