export type { BuildEventMalformedKind } from '@cupboard/nix/build-observation';
export {
	BuildEventConnectionClosedError,
	BuildEventHandlingError,
	BuildEventMalformedError,
	BuildEventOutsideStoreError,
	BuildEventRejectedError,
	BuildEventTooLargeError,
	HookHelperMissingError,
	PostBuildHookConflictError,
	RemoteBuildPushStoreError,
	SocketPathTooLongError,
	UntrustedDaemonError
} from '@cupboard/nix/build-observation';

import type { TenantId } from '@cupboard/nix-store/scalars';
import type {
	AccessKeyLimit,
	AccessKeyRefusalProblem
} from '@cupboard/protocol/access-keys';
import {
	localStepStallWindowMs,
	type LocalStepStatus
} from '@cupboard/protocol/deployment';
import type { PermittedGrant } from '@cupboard/protocol/grants';
import {
	subjectTokenProblemSchema,
	type TrustRuleId
} from '@cupboard/protocol/oidc';
import { formatBytes } from '@cupboard/reporter';
import {
	CodedError,
	genericExitCode,
	transientExitCode,
	usageExitCode
} from '@cupboard/shared/errors';
import { StatusCodes } from 'http-status-codes';
import { z } from 'zod';

import {
	type OAuthErrorResponse,
	parseOAuthErrorBody
} from './auth/oauth-error.ts';
import {
	stalledTenantText,
	unwokenTenantText
} from './deploy/local-step-samples.ts';

// The CLI's own failure categories, layered on the shared generic (1), usage
// (2) and transient (75) codes. The values follow the BSD sysexits convention
// (77 EX_NOPERM, 69 EX_UNAVAILABLE, 74 EX_IOERR).
export const authExitCode = 77;
export const unavailableExitCode = 69;
// Publication or retention failed without a more specific exit status. Only
// build-push returns it. A failed build exits with the build command's own
// status, which can be 1, so a script can tell a publication failure from a
// failed build only through this separate status.
export const publicationExitCode = 74;

/**
The exit statuses that `classifyFailures` checks for before its fallback.
*/
export type RankedExitStatus =
	| typeof authExitCode
	| typeof transientExitCode
	| typeof unavailableExitCode
	| typeof usageExitCode;

const badRequestStatusCode: number = StatusCodes.BAD_REQUEST;
const unauthorisedStatusCode: number = StatusCodes.UNAUTHORIZED;
const forbiddenStatusCode: number = StatusCodes.FORBIDDEN;
const requestTimeoutStatusCode: number = StatusCodes.REQUEST_TIMEOUT;
const tooManyRequestsStatusCode: number = StatusCodes.TOO_MANY_REQUESTS;
const internalServerErrorStatusCode: number = StatusCodes.INTERNAL_SERVER_ERROR;
const insufficientStorageStatusCode: number = StatusCodes.INSUFFICIENT_STORAGE;

/**
Classifies an HTTP status as transient for the CLI exit code: a request
timeout, a rate limit or a server error. The transport retries a narrower
set of statuses, so do not use this function to decide whether to retry a
request.
*/
export function isTransientHttpStatus(status: number): boolean {
	return (
		status === requestTimeoutStatusCode ||
		status === tooManyRequestsStatusCode ||
		status >= internalServerErrorStatusCode
	);
}

export abstract class CliError extends CodedError {
	readonly humanMessage?: string;
}

abstract class CliCausedError extends CliError {
	override get exitCode(): number {
		return this.cause instanceof CodedError
			? this.cause.exitCode
			: genericExitCode;
	}
}

/**
A misuse of the CLI: a bad flag value or an unsupported combination.
*/
export abstract class CliUsageError extends CliError {
	override get exitCode(): number {
		return usageExitCode;
	}
}

export class UploadRequestLimitExceededError extends CliUsageError {
	public readonly maxPaths: number;
	constructor(maxPaths: number, options?: ErrorOptions) {
		super(
			`The upload request is too large. Send at most ${String(maxPaths)} paths per request.`,
			options
		);
		this.maxPaths = maxPaths;
		this.name = 'UploadRequestLimitExceededError';
	}
}

/**
The server refused a new access key because it would exceed a limit. The
message says what to do for each limit.
*/
export class AccessKeyLimitExceededError extends CliError {
	public readonly limit: AccessKeyLimit;
	public readonly maximum: number;
	constructor(limit: AccessKeyLimit, maximum: number, options?: ErrorOptions) {
		super(accessKeyLimitAdvice(limit, maximum), options);
		this.limit = limit;
		this.maximum = maximum;
		this.name = 'AccessKeyLimitExceededError';
	}
}

function accessKeyLimitAdvice(limit: AccessKeyLimit, maximum: number): string {
	switch (limit) {
		case 'depth': {
			return `A chain of access keys can be at most ${String(maximum)} keys long. Create the key with a key higher in the chain, or with your cupboard login session.`;
		}
		case 'origin': {
			return `Your sign-in session, or your keys without a session, already have ${String(maximum)} unexpired access keys. Delete keys that are no longer needed, or run cupboard login to start a new session.`;
		}
		case 'tenant': {
			return `The tenant already has ${String(maximum)} access keys. Delete keys that are no longer needed. Expired keys count until collection deletes them.`;
		}
	}
}

/**
The server refused to create or act on an access key. The message says why
and what to do.
*/
export class AccessKeyRefusedError extends CliError {
	public readonly problem: AccessKeyRefusalProblem;
	constructor(problem: AccessKeyRefusalProblem, options?: ErrorOptions) {
		super(accessKeyRefusalAdvice(problem), options);
		this.problem = problem;
		this.name = 'AccessKeyRefusedError';
	}
}

function accessKeyRefusalAdvice(problem: AccessKeyRefusalProblem): string {
	switch (problem) {
		case 'grants-not-covered': {
			return 'The new access key can have only grants that your credential has. Ask a tenant administrator for the missing grants.';
		}
		case 'expiry-required': {
			return "The new access key needs an expiry no later than your credential's expiry, because your grants do not include access-key:create for every resource in its grants. Use --expires-in or --expires-at, or ask a tenant administrator for access-key:create.";
		}
		case 'expiry-beyond-creator': {
			return 'The new access key would expire after your credential does. Without access-key:create for every resource in its grants, a key can expire no later than your credential; a cupboard login token lasts 10 minutes. Choose a shorter expiry, or ask a tenant administrator for access-key:create.';
		}
		case 'parent-ended': {
			return 'The session or access key that is creating the key has ended or been revoked. Run cupboard login again, or use another access key.';
		}
	}
}

export class CliAbortError extends CliError {
	constructor() {
		super('Aborted');
		this.name = 'CliAbortError';
	}
}

export class SigningKeyNotFoundError extends CliError {
	public readonly id: string;
	constructor(id: string) {
		super(`Signing key '${id}' was not found.`);
		this.id = id;
		this.name = 'SigningKeyNotFoundError';
	}
}

/**
The artifact's D1 migrations, in name order, differ from the migrations that
the schema transitions list. A migration added without a transition, or
listed under the wrong one, is detected here before the deploy changes
anything.
*/
export class MisclassifiedD1MigrationsError extends CliError {
	public readonly expected: readonly string[];
	public readonly found: readonly string[];
	constructor(expected: readonly string[], found: readonly string[]) {
		const position = expected.findIndex((name, index) => name !== found[index]);
		const first = position === -1 ? expected.length : position;
		const listed = new Set(expected);
		const contained = new Set(found);
		const missing = expected.filter((name) => !contained.has(name));
		const unlisted = found.filter((name) => !listed.has(name));

		super(
			`The D1 migrations do not match the schema transitions. They first differ at position ${String(first + 1)}, where the transitions list ${expected[first] ?? '(nothing)'} and the artifact contains ${found[first] ?? '(nothing)'}. Missing from the artifact: ${missing.join(', ') || '(none)'}. Listed by no transition: ${unlisted.join(', ') || '(none)'}. Add each new migration to a new transition at the end of schemaTransitions (@cupboard/protocol/deployment), in name order; a released transition's migrations must not change.`
		);
		this.expected = expected;
		this.found = found;
		this.name = 'MisclassifiedD1MigrationsError';
	}
}

/**
The releases that can complete `transition` without including `dependent`,
as text for the error and the plan row. The range starts at the deployed
release, because an older one would be a downgrade.
*/
export function completingReleases(
	transition: string,
	completedBy: string | undefined,
	dependent: string
): string {
	return completedBy === undefined
		? `a release that completes '${transition}', is not older than the deployed release, and does not include '${dependent}'`
		: `a release of ${completedBy} or later that is not older than the deployed release and does not include '${dependent}'`;
}

/**
A transition that is not independent (`dependent` below) could expand only
after the upload, because an earlier transition is not complete. The new
Workers would then run without its expand migrations, so the deploy stops
with this error before it changes anything. Once a deploy of a release that
does not include the dependent transition has completed the earlier
transition, the deploy can apply the dependent transition's expand
migrations before the upload.

The message gives a range of releases, not `completedBy` alone, and starts
it at the deployed release, because `completedBy` can be older than the
deployed release, and deploying it would then be a downgrade.
*/
export class TransitionIncompleteError extends CliError {
	public readonly transition: string;
	public readonly dependent: string;
	public readonly completedBy: string | undefined;
	constructor(
		transition: string,
		dependent: string,
		completedBy: string | undefined
	) {
		super(
			`The '${dependent}' schema transition can expand only after '${transition}' is complete, and D1 does not record '${transition}' as complete. First complete '${transition}' by running cupboard deploy with ${completingReleases(transition, completedBy, dependent)}. If the deployed release is one of these, rerun its cupboard deploy to complete '${transition}'. Then deploy this build.`
		);
		this.transition = transition;
		this.dependent = dependent;
		this.completedBy = completedBy;
		this.name = 'TransitionIncompleteError';
	}
}

/**
The deployment records a transition as complete, or its `deployment_phase`
row implies that it is complete, but `d1_migrations` does not record every
migration that the transition lists. The deploy never applies the migrations
of a complete transition, so it stops with this error before it changes
anything. Either a migration was added to a released transition, or the
records disagree with the migrations that ran.
*/
export class TransitionMigrationsMissingError extends CliError {
	public readonly transition: string;
	public readonly migrations: readonly string[];
	constructor(transition: string, migrations: readonly string[]) {
		super(
			`The deployment records the '${transition}' schema transition as complete, in deployment_transition or through the deployment_phase row, but these D1 migrations of the transition have not been applied: ${migrations.join(', ')}. If this build added them to a released transition, move each to a new transition in @cupboard/protocol/deployment. Otherwise the records disagree with d1_migrations; check which migrations ran before you change either.`
		);
		this.transition = transition;
		this.migrations = migrations;
		this.name = 'TransitionMigrationsMissingError';
	}
}

/**
`completeTransitions` found a transition that has not expanded.
`prepareTransitions` expands every incomplete transition or stops with an
error, so this happens only when `prepareTransitions` did not run. Running
the whole deploy again applies the expand migrations before the upload.
*/
export class TransitionNotExpandedError extends CliError {
	public readonly transition: string;
	constructor(transition: string) {
		super(
			`The '${transition}' schema transition has not expanded, so the deploy cannot apply its contract migrations. Re-run cupboard deploy, which applies expand migrations before it uploads the Workers.`
		);
		this.transition = transition;
		this.name = 'TransitionNotExpandedError';
	}
}

/**
After the upload, every deploy checks that each script serves the build that
it has just uploaded. Contract migrations remove what the earlier build
reads, so the deploy applies none until the check passes. A script fails
this check when it still serves an earlier build, or when a gradual
deployment splits its traffic across two versions.

The deploy has already uploaded the Workers when it throws this. Running the
deploy again once the rollout has finished applies the contract migrations.
*/
export class WorkersNotServingBuildError extends CliError {
	public readonly scripts: readonly string[];
	public readonly buildVersion: string;
	constructor(scripts: readonly string[], buildVersion: string) {
		const verb = scripts.length === 1 ? 'is' : 'are';

		super(
			`${scripts.join(' and ')} ${verb} not serving ${buildVersion} from a single version, so the deploy stopped before applying contract migrations or waking tenants. Re-run the deploy once the rollout has finished.`
		);
		this.scripts = scripts;
		this.buildVersion = buildVersion;
		this.name = 'WorkersNotServingBuildError';
	}
}

/**
Why tenants below a local step stopped the deploy or
`cupboard deployment resume`.

- `below-step`: the deploy's own readiness check found tenants below a
  transition's contract step. `stragglers` is a sample of them in slug
  order.
- `stalled`: tenants were still pending a whole stall window after the
  settlement's wake, and none was working. `status` is the last status that
  the settlement read.
*/
export type LocalStepShortfall =
	| {
			readonly kind: 'below-step';
			readonly pending: number;
			readonly requiredStep: number;
			readonly stragglers: readonly string[];
	  }
	| { readonly kind: 'stalled'; readonly status: LocalStepStatus };

/**
Active or suspended tenants have not recorded a local step, so the deploy or
`cupboard deployment resume` stopped. The Workers are already uploaded when
the deploy throws this. When the step is a transition's contract step, that
transition's contract migrations stay unapplied. After every transition is
complete, only tenant work remains. A woken tenant object continues while
it makes progress and stops after `localStepStallWindowMs` without it, and
the control Worker's cron trigger enqueues another wake for the stalled and
unwoken tenants on every tick.
*/
export class LocalStepUnreachedError extends CliError {
	readonly pending: number;
	readonly requiredStep: number;
	/**
	The pending tenants that the error lists.
	*/
	readonly stragglers: readonly string[];
	public readonly shortfall: LocalStepShortfall;
	public readonly url?: URL;

	constructor(shortfall: LocalStepShortfall, url?: URL) {
		const reading = readShortfall(shortfall);

		super(reading.message);
		this.shortfall = shortfall;
		this.url = url;
		this.name = 'LocalStepUnreachedError';
		this.pending = reading.pending;
		this.requiredStep = reading.requiredStep;
		this.stragglers = reading.stragglers;
	}
}

function readShortfall(shortfall: LocalStepShortfall): {
	readonly pending: number;
	readonly requiredStep: number;
	readonly stragglers: readonly string[];
	readonly message: string;
} {
	if (shortfall.kind === 'below-step') {
		const { pending, requiredStep, stragglers } = shortfall;

		return {
			pending,
			requiredStep,
			stragglers,
			message: `${tenantsHaveNotReached(pending, requiredStep)}: ${namedTenants(stragglers, pending)}. A schema transition that waits for this step stays incomplete until they have; once every transition is complete, only this tenant work remains. Run cupboard deployment status <url> to inspect the tenants and cupboard deployment resume <url> to wake them and wait. Repair any reported tenant failures, then re-run cupboard init if a schema transition is still incomplete.`
		};
	}

	const { status } = shortfall;
	const minutes = String(localStepStallWindowMs / 60_000);
	const stragglers = [
		...status.stalledSample.map(({ tenant }) => tenant),
		...status.unwokenSample.map(({ tenant }) => tenant)
	];
	const samples = [
		...(status.stalledSample.length === 0
			? []
			: [
					`Stalled: ${status.stalledSample.map((tenant) => stalledTenantText(tenant)).join('; ')}.`
				]),
		...(status.unwokenSample.length === 0
			? []
			: [
					`Not yet woken: ${status.unwokenSample.map((tenant) => unwokenTenantText(tenant)).join('; ')}.`
				]),
		...(status.pending > stragglers.length
			? [`${String(status.pending - stragglers.length)} more are pending.`]
			: [])
	];

	return {
		pending: status.pending,
		requiredStep: status.required,
		stragglers,
		message: `${tenantsHaveNotReached(status.pending, status.required)}, and ${minutes} minutes after the wake none of them is classified as working. ${samples.join(' ')} A tenant object that makes progress continues without the deploy; one that makes no progress for ${minutes} minutes stops, and the control Worker's cron trigger enqueues another wake for the stalled and unwoken tenants on every tick. Run cupboard deployment status <url> to follow them. Repair the reported failures, then run cupboard deployment resume <url> to wake them and wait, and re-run cupboard init if a schema transition is still incomplete.`
	};
}

function tenantsHaveNotReached(pending: number, step: number): string {
	const tenants =
		pending === 1 ? '1 tenant has' : `${String(pending)} tenants have`;

	return `${tenants} not reached local step ${String(step)}`;
}

function namedTenants(stragglers: readonly string[], pending: number): string {
	const unnamed = pending - stragglers.length;

	return unnamed > 0
		? `${stragglers.join(', ')} and ${String(unnamed)} more`
		: stragglers.join(', ');
}

export class TrustRuleFileConflictError extends CliUsageError {
	public readonly options: readonly string[];
	constructor(options: readonly string[]) {
		super(
			`--from-file contains the whole rule, so it can't be combined with ${options.join(', ')}.`
		);
		this.options = options;
		this.name = 'TrustRuleFileConflictError';
	}
}

export class TrustRuleOptionsRequiredError extends CliUsageError {
	public readonly options: readonly string[];
	constructor(options: readonly string[]) {
		super(
			`A trust rule needs ${options.join(' and ')}. Pass them, or pass the whole rule with --from-file.`
		);
		this.options = options;
		this.name = 'TrustRuleOptionsRequiredError';
	}
}

export class TrustGrantsFileConflictError extends CliUsageError {
	public readonly options: readonly string[];
	constructor(options: readonly string[]) {
		super(
			`--from-file contains the grants to add, so it can't be combined with ${options.join(', ')}.`
		);
		this.options = options;
		this.name = 'TrustGrantsFileConflictError';
	}
}

export class TrustGrantsRequiredError extends CliUsageError {
	constructor() {
		super(
			'Pass the grants to add with --allow, or pass a JSON list of grants with --from-file.'
		);
		this.name = 'TrustGrantsRequiredError';
	}
}

/**
`oidc-trust extend` was asked to add grants that the rule already permits
for every token that it accepts. `grants` lists those requested grants, and
`descriptions` describes each of them as the extension plan does.
*/
export class TrustRuleGrantsPermittedError extends CliUsageError {
	public readonly id: TrustRuleId;
	public readonly grants: readonly PermittedGrant[];
	public readonly descriptions: readonly string[];
	constructor(
		id: TrustRuleId,
		grants: readonly PermittedGrant[],
		descriptions: readonly string[]
	) {
		super(
			[
				`Trust rule ${id} already permits these requested grants for every token that it accepts. Leave them out and run the command again.`,
				...descriptions.map((description) => `- ${description}`)
			].join('\n')
		);
		this.id = id;
		this.grants = grants;
		this.descriptions = descriptions;
		this.name = 'TrustRuleGrantsPermittedError';
	}
}

/**
The trust rule accepts GitHub Actions tokens without an exact
`repository_id` or `repository_owner_id` claim, and the server refuses to add
grants to such a rule.
*/
export class TrustRuleRepositoryPinRequiredError extends CliUsageError {
	public readonly id: TrustRuleId;
	constructor(id: TrustRuleId) {
		super(
			`Trust rule ${id} accepts GitHub Actions tokens without an exact repository_id or repository_owner_id claim, so grants cannot be added to it. Add a rule that pins the repository and has all the grants that you need, then remove this rule.`
		);
		this.id = id;
		this.name = 'TrustRuleRepositoryPinRequiredError';
	}
}

export class TrustRuleDisabledError extends CliUsageError {
	public readonly id: TrustRuleId;
	constructor(id: TrustRuleId) {
		super(
			`Trust rule ${id} is disabled, and a disabled rule cannot be extended. Add a new rule with the grants that you need.`
		);
		this.id = id;
		this.name = 'TrustRuleDisabledError';
	}
}

export class OwnerTrustRuleImmutableError extends CliUsageError {
	public readonly id: TrustRuleId;
	constructor(id: TrustRuleId) {
		super(
			`Trust rule ${id} is the tenant's owner rule, which cannot be changed. Add a separate rule with the grants that you need.`
		);
		this.id = id;
		this.name = 'OwnerTrustRuleImmutableError';
	}
}

/**
The server refused to extend a trust rule because the stored rule no longer
matches the rule that the command read. The server gives the same refusal for
a rule that was disabled in the meantime.
*/
export class TrustRuleChangedError extends CliError {
	override readonly humanMessage: string;
	public readonly id: TrustRuleId;

	constructor(id: TrustRuleId, options?: ErrorOptions) {
		super(
			`Trust rule ${id} changed or was disabled after this command read it. Review the rule and run the command again.`,
			options
		);
		this.id = id;
		this.name = 'TrustRuleChangedError';
		this.humanMessage = this.message;
	}
}

export class InvalidCacheNameError extends CliUsageError {
	public readonly cache: string;
	constructor(cache: string) {
		super(`Invalid cache name: ${cache}`);
		this.cache = cache;
		this.name = 'InvalidCacheNameError';
	}
}

export class InvalidCacheTargetUrlError extends CliUsageError {
	public readonly value: string;
	constructor(value: string, options?: { readonly cause: unknown }) {
		super(`Invalid cache URL: ${value}`, options);
		this.value = value;
		this.name = 'InvalidCacheTargetUrlError';
	}
}

export class CacheTargetConflictError extends CliUsageError {
	public readonly tenantUrl: string;
	public readonly cache: string;
	constructor(tenantUrl: string, cache: string) {
		super(
			`The URL already selects cache '${cache}', so do not supply another cache name.`
		);
		this.tenantUrl = tenantUrl;
		this.cache = cache;
		this.name = 'CacheTargetConflictError';
	}
}

export class CacheDefaultsTenantUrlRequiredError extends CliUsageError {
	constructor() {
		super(
			'Cache creation defaults require a tenant URL without a /cache/<name> segment.'
		);
		this.name = 'CacheDefaultsTenantUrlRequiredError';
	}
}

export class CacheTargetPayloadRequiredError extends CliUsageError {
	public readonly target: {
		readonly tenantUrl: URL;
		readonly cache: { readonly kind: 'named'; readonly name: string };
	};
	public readonly payloadDescription: string;
	public readonly cacheUrl: URL;
	constructor(
		target: {
			readonly tenantUrl: URL;
			readonly cache: { readonly kind: 'named'; readonly name: string };
		},
		payloadDescription: string,
		cacheUrl: URL
	) {
		const name = target.cache.name;

		super(
			`Cache '${name}' exists, so Cupboard treated '${name}' as the cache target, but the command still requires ${payloadDescription}. ` +
				`Use './${name}' to pass a local path to the default cache, or select the cache explicitly with ${cacheUrl.href}.`
		);
		this.target = target;
		this.payloadDescription = payloadDescription;
		this.cacheUrl = cacheUrl;
		this.name = 'CacheTargetPayloadRequiredError';
	}
}

export class CacheTargetPayloadCountError extends CliUsageError {
	public readonly actual: number;
	public readonly maximum: number;
	public readonly payloadDescription: string;
	constructor(actual: number, maximum: number, payloadDescription: string) {
		super(
			`Too many positional arguments: expected at most ${String(maximum)} for ${payloadDescription}, received ${String(actual)}.`
		);
		this.actual = actual;
		this.maximum = maximum;
		this.payloadDescription = payloadDescription;
		this.name = 'CacheTargetPayloadCountError';
	}
}

export class CommandPayloadRequiredError extends CliUsageError {
	public readonly payloadDescription: string;
	constructor(payloadDescription: string) {
		super(`The command requires ${payloadDescription}.`);
		this.payloadDescription = payloadDescription;
		this.name = 'CommandPayloadRequiredError';
	}
}

export class NamedCacheTargetRequiredError extends CliUsageError {
	constructor(action: string) {
		super(
			`${action} requires a named cache. Supply its name after the tenant URL or use a /cache/<name> URL.`
		);
		this.name = 'NamedCacheTargetRequiredError';
	}
}

export class InvalidCachePriorityError extends CliUsageError {
	public readonly value: string;
	constructor(value: string) {
		super(`Invalid cache priority (expected a non-negative integer): ${value}`);
		this.value = value;
		this.name = 'InvalidCachePriorityError';
	}
}

export class InvalidCacheRetirementChoiceError extends CliUsageError {
	public readonly value: string;
	constructor(value: string) {
		super(`Invalid retirement choice (expected true or false): ${value}`);
		this.value = value;
		this.name = 'InvalidCacheRetirementChoiceError';
	}
}

export class InvalidCacheAccessModeError extends CliUsageError {
	public readonly value: string;
	constructor(value: string) {
		super(`Invalid cache access mode (expected public or private): ${value}`);
		this.value = value;
		this.name = 'InvalidCacheAccessModeError';
	}
}

export class InvalidRootNameError extends CliUsageError {
	public readonly value: string;
	constructor(value: string) {
		super(`Invalid root name: ${value}`);
		this.value = value;
		this.name = 'InvalidRootNameError';
	}
}

export class InvalidAudienceError extends CliUsageError {
	public readonly value: string;
	constructor(value: string) {
		super(`Invalid --audience (expected a non-empty string): ${value}`);
		this.value = value;
		this.name = 'InvalidAudienceError';
	}
}

export class InvalidStoreUriError extends CliUsageError {
	public readonly value: string;
	constructor(value: string, options?: { readonly cause: unknown }) {
		super(
			`Invalid --store (expected an ssh-ng:// URI with an SSH destination): ${value}`,
			options
		);
		this.value = value;
		this.name = 'InvalidStoreUriError';
	}
}

export class InvalidClaimError extends CliUsageError {
	public readonly value: string;
	constructor(value: string) {
		super(`Invalid --claim (expected key=value): ${value}`);
		this.value = value;
		this.name = 'InvalidClaimError';
	}
}

export class InvalidUploadConcurrencyError extends CliUsageError {
	public readonly value: string;
	constructor(value: string) {
		super(
			`Invalid --upload-concurrency (expected a positive integer): ${value}`
		);
		this.value = value;
		this.name = 'InvalidUploadConcurrencyError';
	}
}

export class InvalidCohortTargetsFileError extends CliUsageError {
	public readonly path: string;
	constructor(path: string, detail: string) {
		super(`Invalid cohort targets file ${path}: ${detail}`);
		this.path = path;
		this.name = 'InvalidCohortTargetsFileError';
	}
}

export class InvalidMeasureTargetsFileError extends CliUsageError {
	public readonly path: string;
	constructor(path: string, detail: string) {
		super(`Invalid measure targets file ${path}: ${detail}`);
		this.path = path;
		this.name = 'InvalidMeasureTargetsFileError';
	}
}

export class InvalidDurationError extends CliUsageError {
	public readonly value: string;
	constructor(value: string) {
		super(
			`Invalid duration (expected a value like "7d", "12h" or "30m", units s, m, h, d, w): ${value}`
		);
		this.value = value;
		this.name = 'InvalidDurationError';
	}
}

export class InvalidTtlError extends CliUsageError {
	public readonly value: string;
	public readonly minSeconds: number;
	public readonly maxSeconds: number;
	constructor(value: string, minSeconds: number, maxSeconds: number) {
		super(
			`TTL must be between ${String(minSeconds)} and ${String(maxSeconds)} seconds: ${value}`
		);
		this.value = value;
		this.minSeconds = minSeconds;
		this.maxSeconds = maxSeconds;
		this.name = 'InvalidTtlError';
	}
}

export class InvalidIdleCloseError extends CliUsageError {
	public readonly value: string;
	public readonly minSeconds: number;
	public readonly maxSeconds: number;
	constructor(value: string, minSeconds: number, maxSeconds: number) {
		super(
			`Idle lifetime must be between ${String(minSeconds)} and ${String(maxSeconds)} seconds: ${value}`
		);
		this.value = value;
		this.minSeconds = minSeconds;
		this.maxSeconds = maxSeconds;
		this.name = 'InvalidIdleCloseError';
	}
}

export class InvalidGraceError extends CliUsageError {
	public readonly value: string;
	public readonly maxSeconds: number;
	constructor(value: string, maxSeconds: number) {
		super(
			`Grace must be between 0 and ${String(maxSeconds)} seconds: ${value}`
		);
		this.value = value;
		this.maxSeconds = maxSeconds;
		this.name = 'InvalidGraceError';
	}
}

export class RootRetentionOptionError extends CliUsageError {
	constructor() {
		super('Specify exactly one of --root-ttl or --permanent.');
		this.name = 'RootRetentionOptionError';
	}
}

export class RootRetentionOptionConflictError extends CliUsageError {
	public readonly left: string;
	public readonly right: string;
	constructor(left = '--ttl', right = '--permanent') {
		super(`${left} and ${right} cannot be used together.`);
		this.left = left;
		this.right = right;
		this.name = 'RootRetentionOptionConflictError';
	}
}

export class InvalidWaitTimeoutError extends CliUsageError {
	public readonly value: string;
	constructor(value: string) {
		super(
			`--wait-timeout must be at least 1 second; use --no-wait to skip waiting: ${value}`
		);
		this.value = value;
		this.name = 'InvalidWaitTimeoutError';
	}
}

export class InvalidWorkerUrlError extends CliUsageError {
	public readonly value: string;
	constructor(value: string) {
		super(
			`Invalid Worker URL: ${value}. ` +
				'Expected a URL like https://cupboard.example.workers.dev.'
		);
		this.value = value;
		this.name = 'InvalidWorkerUrlError';
	}
}

/**
A Worker URL that includes credentials, a query string or a fragment. Each
route is resolved against the base URL's origin and path, so credentials, a
query string or a fragment would either be dropped or appear in the wrong
place in every request built from that URL.
*/
export class InvalidWorkerUrlBaseError extends CliUsageError {
	constructor() {
		super(
			'Worker URL must not include credentials, a query string, or a fragment'
		);
		this.name = 'InvalidWorkerUrlBaseError';
	}
}

/**
A Worker URL that uses plain HTTP to a host other than a loopback address.
Requests to a cupboard URL can contain tokens and access keys, which an
on-path observer could read over plain HTTP.
*/
export class InsecureWorkerUrlError extends CliUsageError {
	public readonly value: string;
	constructor(value: string) {
		super(
			`Worker URL must use https://. http:// is allowed only for localhost, 127.0.0.1 and [::1]: ${value}`
		);
		this.value = value;
		this.name = 'InsecureWorkerUrlError';
	}
}

export class UnreachableHostError extends CliError {
	public readonly host: string;
	constructor(host: string, cause: Error) {
		const underlying = cause.cause;
		const detail = (underlying instanceof Error ? underlying : cause).message;

		super(`Could not reach ${host}: ${detail}`);
		this.host = host;
		this.name = 'UnreachableHostError';
		this.cause = cause;
	}

	override get exitCode(): number {
		return transientExitCode;
	}
}

export class OwnerLoginRequiredError extends CliError {
	constructor(options: { readonly message?: string } & ErrorOptions = {}) {
		super(
			options.message ??
				'No cupboard session, or it has expired. Run `cupboard login`.',
			options
		);
		this.name = 'OwnerLoginRequiredError';
	}

	override get exitCode(): number {
		return authExitCode;
	}
}

/**
The server ended the sign-in session because one of its refresh tokens was
used twice. That follows a lost refresh response or a restored backup of the
CLI's sessions, and also a copied token.
*/
export class SessionEndedByReplayError extends OwnerLoginRequiredError {
	constructor(options?: ErrorOptions) {
		super({
			...options,
			message:
				'The server ended your cupboard session because one of its refresh tokens was used twice. That happens after a lost response or a restored backup of your sessions, and also when someone else has a copy. Run `cupboard login`. A tenant administrator should check `cupboard session list` for the ended session and run `cupboard session revoke <id>` if it may have been stolen.'
		});
		this.name = 'SessionEndedByReplayError';
	}
}

/**
Renders a renewal window in whole seconds, for error messages.
*/
export function windowSeconds(windowMs: number): string {
	return String(Math.round(windowMs / 1000));
}

/**
The CLI stopped a session renewal without a token response, while time is
left in the window after its first attempt with the refresh token. The server
may already have replaced the refresh token. A later renewal with it inside
the window can still return the replacement.
*/
export class SessionRenewalUnconfirmedError extends CliError {
	public readonly host: string;
	public readonly attempts: number;
	public readonly windowMs: number;
	/**
	@param host The host of the session's server.
	@param attempts The number of refresh requests in this renewal.
	@param windowMs The length of the window, from the start of the first
	attempt.
	@param cause The failure of the last attempt.
	*/
	constructor(host: string, attempts: number, windowMs: number, cause: Error) {
		super(
			`The CLI could not confirm the session renewal with ${host}. It can repeat the renewal until ${windowSeconds(windowMs)} seconds after the first attempt, so run the command again now. If it reports that it can no longer renew the session, run \`cupboard login\`.`,
			{ cause }
		);
		this.host = host;
		this.attempts = attempts;
		this.windowMs = windowMs;
		this.name = 'SessionRenewalUnconfirmedError';
	}

	override get exitCode(): number {
		return transientExitCode;
	}
}

/**
The window after the first refresh attempt with the cached refresh token has
passed, and no attempt has returned a token response. The server may already
have replaced the refresh token and stopped returning the replacement. It
revokes the whole session when it receives the old token after that, so the
CLI does not send the token again. Code that handles a missing session
handles this error too.
*/
export class SessionRenewalExpiredError extends OwnerLoginRequiredError {
	public readonly host: string;
	public readonly windowMs: number;
	/**
	@param host The host of the session's server.
	@param windowMs The length of the window, from the start of the first
	attempt.
	@param cause The failure of the last attempt, if this renewal made one.
	*/
	constructor(host: string, windowMs: number, cause?: Error) {
		super({
			message: `The CLI could not confirm the session renewal with ${host} within ${windowSeconds(windowMs)} seconds of its first attempt, so it can no longer renew the session. Run \`cupboard login\`.`,
			cause
		});
		this.host = host;
		this.windowMs = windowMs;
		this.name = 'SessionRenewalExpiredError';
	}
}

export class SessionRejectedError extends CliError {
	constructor(options?: ErrorOptions) {
		super(
			'The server refused your session; it may have expired. ' +
				'Run `cupboard login <url>` to sign in again.',
			options
		);
		this.name = 'SessionRejectedError';
	}

	override get exitCode(): number {
		return authExitCode;
	}
}

export class ScopeForbiddenError extends CliError {
	constructor(options?: ErrorOptions) {
		super(
			'Your token lacks the scope this command needs. A tenant command ' +
				"needs that tenant's admin token; a control-plane command (tenant, " +
				'control-key) needs the operator token.',
			options
		);
		this.name = 'ScopeForbiddenError';
	}

	override get exitCode(): number {
		return authExitCode;
	}
}

export type AdminApiTransientStatus = 408 | 429 | 503;

/**
The admin API responded with 408, 429 or 503, so the same request may succeed
later.
*/
export class AdminApiTransientError extends CliError {
	/**
	How long the server asked the client to wait before it retries, when the
	refusal stated a delay.
	*/
	public readonly retryAfterSeconds: number | undefined;
	public readonly status: AdminApiTransientStatus;
	public readonly code: string;

	constructor(
		status: AdminApiTransientStatus,
		code: string,
		options?: ErrorOptions & { readonly retryAfterSeconds?: number }
	) {
		super(
			`The admin API responded with ${String(status)} (${code}). ${
				options?.retryAfterSeconds === undefined
					? 'Run the command again later.'
					: `Run the command again in ${String(options.retryAfterSeconds)} seconds.`
			}`,
			options
		);
		this.status = status;
		this.code = code;
		this.name = 'AdminApiTransientError';
		this.retryAfterSeconds = options?.retryAfterSeconds;
	}

	override get exitCode(): number {
		return transientExitCode;
	}
}

// Deleting a path frees its bytes once no other path in the tenant uses them.
// Removing a root leaves the paths that it kept for garbage collection to
// delete.
export const overQuotaAdvice =
	"Ask the deployment's operator to raise the tenant's quota " +
	'(`cupboard tenant set-quota`), or free space: delete paths you no longer ' +
	'need (`cupboard delete`), or remove roots (`cupboard root remove`) and ' +
	'let garbage collection delete the paths that they kept.';

export class QuotaExceededError extends CliError {
	public readonly detail: string;
	constructor(detail: string, options?: ErrorOptions) {
		super(`${quotaExplanation(detail)} ${overQuotaAdvice}`, options);
		this.detail = detail;
		this.name = 'QuotaExceededError';
	}
}

function quotaExplanation(detail: string): string {
	const explanation = detail.trim();

	if (explanation === '') {
		return "The upload would exceed the tenant's storage quota.";
	}

	return /[.!?]$/u.test(explanation) ? explanation : `${explanation}.`;
}

/**
The operator tried to suspend, resume or change the quota of a tenant whose
removal has begun. Removal runs to completion, so the tenant's next status
can only be `offboarded`.
*/
export class TenantOffboardingError extends CliError {
	public readonly tenant: TenantId;
	constructor(tenant: TenantId) {
		super(
			`Tenant ${tenant} is being removed, so its status and quota can no ` +
				'longer be changed. Removal cannot be undone. `cupboard tenant list` ' +
				'shows the tenant as `offboarding` until removal finishes, then ' +
				'`offboarded`.'
		);
		this.tenant = tenant;
		this.name = 'TenantOffboardingError';
	}
}

/**
The deployment created the tenant but could not publish its membership, so
requests to the tenant can be refused. Repeating the identical create request
after `retryAfterSeconds` publishes it.
*/
export class TenantMembershipUnpublishedError extends CliError {
	override readonly humanMessage: string;
	public readonly tenant: TenantId;
	public readonly retryAfterSeconds: number;

	constructor(
		tenant: TenantId,
		retryAfterSeconds: number,
		options?: ErrorOptions
	) {
		super(
			`Tenant ${tenant} was created, but the deployment could not publish its ` +
				'membership, so requests to it can be refused. Run `cupboard deploy` ' +
				'again to publish it.',
			options
		);
		this.tenant = tenant;
		this.retryAfterSeconds = retryAfterSeconds;
		this.name = 'TenantMembershipUnpublishedError';
		this.humanMessage = this.message;
	}

	override get exitCode(): number {
		return transientExitCode;
	}
}

/**
`cupboard tenant create` repeated the create while the deployment kept failing
to publish the tenant's membership, or a request after the first such answer
failed in another way, which is then the cause. The tenant exists.
*/
export class TenantCreateIncompleteError extends CliError {
	override readonly humanMessage: string;
	public readonly tenant: TenantId;
	public readonly attempts: number;

	constructor(tenant: TenantId, attempts: number, options?: ErrorOptions) {
		super(
			`Tenant ${tenant} exists, but the deployment could not publish its ` +
				`membership after ${String(attempts)} attempts, so requests to it ` +
				'can be refused. Run `cupboard deploy` again to publish the ' +
				'membership of every tenant.',
			options
		);
		this.tenant = tenant;
		this.attempts = attempts;
		this.name = 'TenantCreateIncompleteError';
		this.humanMessage = this.message;
	}
}

/**
The operator asked for a quota below what the tenant already stores.
*/
export class QuotaBelowUsageError extends CliError {
	public readonly tenant: TenantId;
	public readonly usedBytes: number;
	constructor(tenant: TenantId, usedBytes: number) {
		super(
			`Tenant ${tenant} already stores ${formatBytes(usedBytes)} ` +
				`(${String(usedBytes)} bytes), which is more than the requested ` +
				"quota. Choose a larger quota, or ask the tenant's administrators to " +
				'free some space first.'
		);
		this.tenant = tenant;
		this.usedBytes = usedBytes;
		this.name = 'QuotaBelowUsageError';
	}
}

export type CupboardHttpErrorOptions = ErrorOptions & {
	// Cloudflare's per-request ray id from the response, when present. It
	// identifies the matching server-side log entry.
	readonly ray?: string;
};

export class CupboardHttpError extends CliError {
	readonly oauthError: OAuthErrorResponse | undefined;
	public readonly method: string;
	public readonly path: string;
	public readonly status: number;
	public readonly body: string;
	public readonly ray?: string;

	constructor(
		method: string,
		path: string,
		status: number,
		body: string,
		options?: CupboardHttpErrorOptions
	) {
		const rayNote =
			options?.ray === undefined ? '' : ` (Cloudflare ray ${options.ray})`;

		super(
			`${method} ${path} failed with ${String(status)}: ${body}${rayNote}`,
			options
		);
		this.method = method;
		this.path = path;
		this.status = status;
		this.body = body;
		this.ray = options?.ray;
		this.name = 'CupboardHttpError';
		this.oauthError = parseOAuthErrorBody(body);
	}

	override get exitCode(): number {
		if (
			this.status === unauthorisedStatusCode ||
			this.status === forbiddenStatusCode
		) {
			return authExitCode;
		}

		if (this.status === badRequestStatusCode && this.oauthError !== undefined) {
			const { error, problem } = this.oauthError;
			if (error === 'invalid_grant') {
				return authExitCode;
			}
			if (error === 'invalid_authorization_details') {
				return problem === 'malformed' || problem === 'empty'
					? usageExitCode
					: authExitCode;
			}
			if (error === 'invalid_request') {
				return subjectTokenProblemSchema.safeParse(problem).success
					? authExitCode
					: usageExitCode;
			}
			if (error === 'unsupported_grant_type') {
				return usageExitCode;
			}
		}

		// The server returns 507 when the cache is over its storage quota, and a
		// re-run fails in the same way.
		if (this.status === insufficientStorageStatusCode) {
			return genericExitCode;
		}

		if (isTransientHttpStatus(this.status)) {
			return transientExitCode;
		}

		return genericExitCode;
	}
}

export class PushNarMetadataMismatchError extends CliError {
	public readonly storePath: string;
	public readonly expectedNarHash: string;
	public readonly actualNarHash: string;
	public readonly expectedNarSize: number;
	public readonly actualNarSize: number;
	constructor(
		storePath: string,
		expectedNarHash: string,
		actualNarHash: string,
		expectedNarSize: number,
		actualNarSize: number
	) {
		super(
			`Computed NAR metadata does not match local Nix metadata: ${storePath}`
		);
		this.storePath = storePath;
		this.expectedNarHash = expectedNarHash;
		this.actualNarHash = actualNarHash;
		this.expectedNarSize = expectedNarSize;
		this.actualNarSize = actualNarSize;
		this.name = 'PushNarMetadataMismatchError';
	}
}

export class BuildOutputDivergedError extends CliError {
	public readonly storePath: string;
	public readonly localNarHash: string;
	public readonly cacheNarHash: string;
	constructor(storePath: string, localNarHash: string, cacheNarHash: string) {
		super(
			`The build store holds ${storePath} with NAR hash ${localNarHash}, but ` +
				`the destination cache serves ${cacheNarHash}. The same store path was ` +
				'realised with different bytes.'
		);
		this.storePath = storePath;
		this.localNarHash = localNarHash;
		this.cacheNarHash = cacheNarHash;
		this.name = 'BuildOutputDivergedError';
	}
}

export abstract class CupboardResponseError extends CliError {
	public readonly path: string;
	protected constructor(path: string, message: string) {
		super(message);
		this.path = path;
	}
}

export class MalformedResponseError extends CupboardResponseError {
	public readonly cause: SyntaxError;
	constructor(path: string, cause: SyntaxError) {
		super(path, `Response from ${path} was not valid JSON`);
		this.cause = cause;
		this.name = 'MalformedResponseError';
	}
}

export class ResponseSchemaMismatchError extends CupboardResponseError {
	public readonly cause: z.ZodError;
	constructor(path: string, cause: z.ZodError) {
		super(
			path,
			`Response from ${path} did not match the expected schema:\n${z.prettifyError(cause)}`
		);
		this.cause = cause;
		this.name = 'ResponseSchemaMismatchError';
	}
}

export class UnexpectedUploadDecisionError extends CliError {
	public readonly storePathHash: string;
	public readonly narHash: string;
	constructor(storePathHash: string, narHash: string) {
		super(
			`Upload decision did not match a prepared path: ${storePathHash} ${narHash}`
		);
		this.storePathHash = storePathHash;
		this.narHash = narHash;
		this.name = 'UnexpectedUploadDecisionError';
	}
}

export type UploadNegotiationMismatch = 'missing' | 'duplicate' | 'unexpected';

/**
A negotiate or preview response that does not match its request.
*/
export class UploadNegotiationMismatchError extends CliError {
	public readonly mismatch: UploadNegotiationMismatch;
	public readonly storePathHash: string;
	public readonly narHash: string;
	constructor(
		mismatch: UploadNegotiationMismatch,
		storePathHash: string,
		narHash: string
	) {
		super(
			`Upload negotiation response mismatch (${mismatch} decision): ${storePathHash} ${narHash}`
		);
		this.mismatch = mismatch;
		this.storePathHash = storePathHash;
		this.narHash = narHash;
		this.name = 'UploadNegotiationMismatchError';
	}
}

/**
A response of a paged procedure that does not answer, in order, every store
path of its request. `storePath` is the first store path, or store-path hash,
that the response did not answer as requested.
*/
export class PathResponseMismatchError extends CliError {
	public readonly procedure: string;
	public readonly storePath: string;
	constructor(procedure: string, storePath: string) {
		super(
			`The ${procedure} response does not match its request at ${storePath}`
		);
		this.procedure = procedure;
		this.storePath = storePath;
		this.name = 'PathResponseMismatchError';
	}
}

/**
Build inputs to record list two entries for store paths with the same hash.
The server refuses such entries in one request, and the results of entries in
different requests could not be told apart.
*/
export class DuplicateBuildInputsEntryError extends CliError {
	public readonly storePath: string;
	constructor(storePath: string) {
		super(`The build inputs to record list ${storePath} more than once`);
		this.storePath = storePath;
		this.name = 'DuplicateBuildInputsEntryError';
	}
}

export type UploadVerificationStatus = 'mismatch' | 'over-quota' | 'absent';

export class UploadVerificationFailedError extends CliError {
	public readonly uploadId: string;
	public readonly status: UploadVerificationStatus;
	constructor(uploadId: string, status: UploadVerificationStatus) {
		super(uploadVerificationMessage(status));
		this.uploadId = uploadId;
		this.status = status;
		this.name = 'UploadVerificationFailedError';
	}

	override get exitCode(): number {
		return this.status === 'absent' ? transientExitCode : genericExitCode;
	}
}

/**
The push's cache was removed while the push was running. The server refuses
the rest of the push, and the push stops without negotiating its remaining
paths.
*/
export class CacheRemovedError extends CliError {
	public readonly cacheName: string;
	constructor(cacheName: string) {
		super(
			`The cache ${cacheName} was removed while this push was running, so the push stopped. Pushing again creates a new, empty cache ${cacheName} with default settings.`
		);
		this.cacheName = cacheName;
		this.name = 'CacheRemovedError';
	}
}

function uploadVerificationMessage(status: UploadVerificationStatus): string {
	switch (status) {
		case 'mismatch': {
			return 'An uploaded NAR did not match the hash it declared. Re-run cupboard push to retry.';
		}

		case 'over-quota': {
			return `An upload would exceed the tenant's storage quota. ${overQuotaAdvice}`;
		}

		case 'absent': {
			return 'An uploaded NAR was not stored. Re-run cupboard push to retry.';
		}
	}
}

export class UploadGraceFactsUnsupportedError extends CliError {
	public readonly cause: Error;
	constructor(cause: Error) {
		super(
			'This operation requires upload grace facts, but the server did not ' +
				'acknowledge that capability. Upgrade the server before publishing ' +
				'without retention or using this preview.'
		);
		this.cause = cause;
		this.name = 'UploadGraceFactsUnsupportedError';
	}
}

/**
The exit statuses that a push with failed paths can return.
*/
export type IncompletePushExitStatus =
	RankedExitStatus | typeof genericExitCode;

/**
The command that the user ran. `PushIncompleteError` includes it in its
advice.
*/
export type PushCommand =
	'cupboard push' | 'cupboard build-push' | 'cupboard plan dependencies';

/**
The credential that a push uses: the owner session cached by
`cupboard login`, a token exchanged for the GitHub Actions OIDC token with
`--github-oidc`, or an access key from `--access-key`. `PushIncompleteError`
gives advice for it when a push is not authorised.
*/
export type PushCredential = 'cupboard-login' | 'github-oidc' | 'access-key';

/**
The step of a push at which a path failed. A path that fails at `verify` was
committed, and then either the server reported that its verification failed
or the server had not verified it when the push stopped waiting.
*/
export type PushFailureStage = 'resolve' | 'upload' | 'commit' | 'verify';

/**
A path that a push did not publish. For a path that failed deferred
verification, `verdict` is `failed` when the server reported that
verification failed, for example because the upload did not match its hash
or the server lost the path. It is `pending` when the server had not
verified the path when the push stopped waiting, so the server may still
publish it.
*/
export type FailedPushPath =
	| {
			readonly path: string;
			readonly stage: Exclude<PushFailureStage, 'verify'>;
	  }
	| {
			readonly path: string;
			readonly stage: 'verify';
			readonly verdict: 'failed' | 'pending';
	  };

export interface IncompletePush {
	readonly failures: readonly FailedPushPath[];
	readonly exitStatus: IncompletePushExitStatus;
	readonly command: PushCommand;
	readonly credential: PushCredential;
	/**
	Whether the push has retention to record. It has none with `--no-retain`,
	or for a build-push run without `--root`.
	*/
	readonly recordsRetention: boolean;
}

/**
Some paths of a push failed. The error's exit status comes from
`classifyFailures`, applied to the per-path failures.
*/
export class PushIncompleteError extends CliError {
	readonly failedPaths: readonly string[];
	public readonly push: IncompletePush;

	constructor(push: IncompletePush) {
		super(`${incompletePushOutcome(push)} ${pushRetryAdvice(push)}`);
		this.push = push;
		this.name = 'PushIncompleteError';
		this.failedPaths = push.failures.map((failure) => failure.path);
	}

	override get exitCode(): number {
		return this.push.exitStatus;
	}
}

// The push records retention after every path has been committed, and before
// deferred verification finishes. A failure at any earlier stage therefore
// means that the push did not record retention.
function incompletePushOutcome(push: IncompletePush): string {
	const unpublished: string[] = [];
	const failed: string[] = [];
	const pending: string[] = [];

	for (const failure of push.failures) {
		if (failure.stage !== 'verify') {
			unpublished.push(failure.path);
			continue;
		}

		(failure.verdict === 'failed' ? failed : pending).push(failure.path);
	}

	const sentences: string[] = [];

	if (unpublished.length > 0) {
		sentences.push(
			`This push did not publish ${String(unpublished.length)} path(s): ${unpublished.join(', ')}.`
		);
	}

	if (failed.length > 0) {
		sentences.push(
			`Verification failed for ${String(failed.length)} committed path(s): ${failed.join(', ')}.`
		);
	}

	if (pending.length > 0) {
		sentences.push(
			`The server had not verified ${String(pending.length)} committed path(s) when the push stopped waiting: ${pending.join(', ')}. It may still publish them.`
		);
	}

	if (push.recordsRetention) {
		sentences.push(
			unpublished.length > 0
				? 'The push did not record retention.'
				: 'The push recorded retention before verification.'
		);
	}

	return sentences.join(' ');
}

function pushRetryAdvice({
	exitStatus,
	command,
	credential
}: IncompletePush): string {
	if (exitStatus === authExitCode) {
		switch (credential) {
			case 'github-oidc': {
				return `Check that a trust rule of the tenant grants this GitHub workflow the push, then run ${command} again.`;
			}
			case 'access-key': {
				return `Check that the access key exists, has not expired, and has publication grants for this cache, then run ${command} again.`;
			}
			case 'cupboard-login': {
				return `Sign in again with cupboard login or use a credential that allows the push, then run ${command} again.`;
			}
		}
	}

	if (exitStatus === transientExitCode) {
		return `Run ${command} again to publish the failed paths.`;
	}

	return `Fix the failure reported above for each path, then run ${command} again.`;
}

export class PathsNotConfirmedError extends CliError {
	public readonly storePaths: readonly string[];
	constructor(storePaths: readonly string[]) {
		super(
			`${String(storePaths.length)} path(s) were not confirmed (not present ` +
				`in the cache): ${storePaths.join(', ')}`
		);
		this.storePaths = storePaths;
		this.name = 'PathsNotConfirmedError';
	}
}

/**
A confirm request failed after the server had checked some of the paths.
`checkedPaths` counts the paths that earlier answers covered, out of
`totalPaths`. Each checked path that the server confirmed already has its
extended retention deadline.
*/
export class ConfirmIncompleteError extends CliCausedError {
	public readonly checkedPaths: number;
	public readonly totalPaths: number;
	public readonly cause: unknown;
	constructor(checkedPaths: number, totalPaths: number, cause: unknown) {
		super(
			`${String(checkedPaths)} of ${String(totalPaths)} paths were checked ` +
				`before a confirm request failed; paths reported confirmed are ` +
				`already extended`
		);
		this.checkedPaths = checkedPaths;
		this.totalPaths = totalPaths;
		this.cause = cause;
		this.name = 'ConfirmIncompleteError';
	}
}

export class CommitSocketProtocolError extends CliError {
	public readonly path: string;
	public readonly detail: string;
	constructor(path: string, detail: string) {
		super(`Commit over ${path} broke protocol: ${detail}`);
		this.path = path;
		this.detail = detail;
		this.name = 'CommitSocketProtocolError';
	}
}

/**
The upload credential advertised a capability that the commit socket's
handshake does not. The client chose its protocol from the credential
response, so it cannot continue on this socket.
*/
export class CommitSocketCapabilityMismatchError extends CliError {
	public readonly path: string;
	public readonly capability: string;
	constructor(path: string, capability: string) {
		super(
			`The upload credential advertised ${capability}, but the commit socket at ${path} did not. A proxy between the CLI and the deployment may remove the x-cupboard-commit-capabilities header from the WebSocket handshake, or the deployment may have changed during the push. Check that the header reaches the CLI, then run the push again.`
		);
		this.path = path;
		this.capability = capability;
		this.name = 'CommitSocketCapabilityMismatchError';
	}
}

export class TokenProviderError extends CliError {
	constructor(cause: unknown) {
		super('The token provider rejected with a value that is not an Error', {
			cause
		});
		this.name = 'TokenProviderError';
	}
}

// The state when a capacity timeout expires. `ahead` is the latest queued count,
// or `undefined` if the server never sent a queued frame. It is diagnostic only
// and does not represent the current queue position or an estimated wait.
//
// If the server refused an upgrade during this wait, the refusal is available
// as the nested cause. A successful connection that grants no credit has no
// nested cause.
export class CommitCapacityQueuedError extends CliError {
	public readonly ahead?: number;
	constructor(options?: { readonly ahead?: number; readonly cause?: Error }) {
		super(
			options?.ahead === undefined
				? 'The server did not grant commit capacity'
				: `The server last reported ${String(options.ahead)} session(s) ahead`,
			options
		);
		this.ahead = options?.ahead;
		this.name = 'CommitCapacityQueuedError';
	}
}

// One uninterrupted period without commit progress. A grant or terminal update
// resets the period, so a cache that keeps granting credit does not reach this
// error. `totalWaitedSeconds` sums all such periods for diagnostics. Only queued
// paths fail; paths already committing are unaffected.
export class CommitCapacityTimeoutError extends CliError {
	public readonly timeoutSeconds: number;
	public readonly waitedSeconds: number;
	public readonly cause: CommitCapacityQueuedError;
	public readonly totalWaitedSeconds?: number;
	constructor(
		timeoutSeconds: number,
		waitedSeconds: number,
		cause: CommitCapacityQueuedError,
		totalWaitedSeconds?: number
	) {
		super(
			`Timed out after ${String(waitedSeconds)}s of a ${String(timeoutSeconds)}s budget waiting to commit`
		);
		this.timeoutSeconds = timeoutSeconds;
		this.waitedSeconds = waitedSeconds;
		this.cause = cause;
		this.totalWaitedSeconds = totalWaitedSeconds;
		this.name = 'CommitCapacityTimeoutError';
	}

	override get exitCode(): number {
		return transientExitCode;
	}
}

export class UploadWaitTimeoutError extends CliError {
	public readonly pending: number;
	public readonly timeoutSeconds: number;
	constructor(pending: number, timeoutSeconds: number) {
		super(
			`Timed out after ${String(timeoutSeconds)}s waiting for ${String(pending)} upload(s) to become servable. Verification may still finish; retry the push later, and contact the cache operator if the delay persists.`
		);
		this.pending = pending;
		this.timeoutSeconds = timeoutSeconds;
		this.name = 'UploadWaitTimeoutError';
	}

	override get exitCode(): number {
		return transientExitCode;
	}
}

export class AttestationBundleInvalidError extends CliError {
	public readonly path: string;
	constructor(
		path: string,
		detail = 'expected a Sigstore bundle containing a DSSE envelope with an in-toto statement'
	) {
		super(`Invalid attestation bundle ${path}: ${detail}`);
		this.path = path;
		this.name = 'AttestationBundleInvalidError';
	}
}

export class AttestationSubjectNotPushedError extends CliError {
	public readonly path: string;
	public readonly subjectDigests: readonly string[];
	constructor(path: string, subjectDigests: readonly string[]) {
		super(
			`Attestation bundle ${path} has subjects outside the selected paths: ${subjectDigests.join(', ')}`
		);
		this.path = path;
		this.subjectDigests = subjectDigests;
		this.name = 'AttestationSubjectNotPushedError';
	}
}

export class AttestationDivergedPathError extends CliError {
	public readonly storePath: string;
	public readonly localNarHash: string;
	public readonly cacheNarHash: string;
	constructor(storePath: string, localNarHash: string, cacheNarHash: string) {
		super(
			`Attestation describes ${storePath} as ${localNarHash}, but the cache ` +
				`holds ${cacheNarHash} for it: the same store path was realised with ` +
				`different bytes, so the attestation cannot attach. Delete the cached ` +
				`path and push again, or drop the attestation.`
		);
		this.storePath = storePath;
		this.localNarHash = localNarHash;
		this.cacheNarHash = cacheNarHash;
		this.name = 'AttestationDivergedPathError';
	}
}

export class AttestationUploadUnavailableError extends CliError {
	public readonly method: string;
	constructor(method: string) {
		super(`Push client does not support attestation uploads: ${method}`);
		this.method = method;
		this.name = 'AttestationUploadUnavailableError';
	}
}

export class AttestationBundleTransportUnavailableError extends CliError {
	constructor(options: ErrorOptions) {
		super(
			'Bundle attachment transport is unavailable on this server.',
			options
		);
		this.name = 'AttestationBundleTransportUnavailableError';
	}
}

export class AttestationBundleResponseMismatchError extends CliError {
	public readonly operation: 'negotiation' | 'attachment';
	public readonly mismatch: 'missing' | 'duplicate' | 'unexpected';
	public readonly identity: string;
	constructor(
		operation: 'negotiation' | 'attachment',
		mismatch: 'missing' | 'duplicate' | 'unexpected',
		identity: string
	) {
		const detail = {
			missing: 'omitted the requested result for',
			duplicate: 'returned multiple results for',
			unexpected: 'returned an unrequested result for'
		}[mismatch];
		super(`Attestation ${operation} ${detail} ${identity}`);
		this.operation = operation;
		this.mismatch = mismatch;
		this.identity = identity;
		this.name = 'AttestationBundleResponseMismatchError';
	}
}

export class AttestationPathUnservableError extends CliError {
	public readonly storePathHash: string;
	constructor(storePathHash: string) {
		super(
			`The cache no longer serves ${storePathHash}; attachment was not recorded`
		);
		this.storePathHash = storePathHash;
		this.name = 'AttestationPathUnservableError';
	}
}

export class UnexpectedAttestationDecisionError extends CliError {
	public readonly storePathHash: string;
	public readonly digest: string;
	constructor(storePathHash: string, digest: string) {
		super(
			`No prepared attestation bundle matches the server decision: ${storePathHash} ${digest}`
		);
		this.storePathHash = storePathHash;
		this.digest = digest;
		this.name = 'UnexpectedAttestationDecisionError';
	}
}

export type AttestationNegotiationMismatch =
	'missing' | 'duplicate' | 'unexpected';

export class AttestationNegotiationMismatchError extends CliError {
	public readonly mismatch: AttestationNegotiationMismatch;
	public readonly storePathHash: string;
	public readonly digest: string;
	constructor(
		mismatch: AttestationNegotiationMismatch,
		storePathHash: string,
		digest: string
	) {
		super(
			attestationNegotiationMismatchMessage(mismatch, storePathHash, digest)
		);
		this.mismatch = mismatch;
		this.storePathHash = storePathHash;
		this.digest = digest;
		this.name = 'AttestationNegotiationMismatchError';
	}
}

function attestationNegotiationMismatchMessage(
	mismatch: AttestationNegotiationMismatch,
	storePathHash: string,
	digest: string
): string {
	const identity = `${storePathHash} ${digest}`;

	switch (mismatch) {
		case 'missing': {
			return `Attestation negotiation returned no decision for ${identity}`;
		}

		case 'duplicate': {
			return `Attestation negotiation returned more than one decision for ${identity}`;
		}

		case 'unexpected': {
			return `Attestation negotiation returned a decision for an unrequested bundle: ${identity}`;
		}
	}
}

export class AttestationAttachResponseMismatchError extends CliError {
	public readonly expectedStorePathHash: string;
	public readonly expectedDigest: string;
	public readonly actualStorePathHash: string;
	public readonly actualDigest: string;
	constructor(
		expectedStorePathHash: string,
		expectedDigest: string,
		actualStorePathHash: string,
		actualDigest: string
	) {
		super(
			'Attestation attach response did not match its negotiated bundle: ' +
				`expected ${expectedStorePathHash} ${expectedDigest}, ` +
				`received ${actualStorePathHash} ${actualDigest}`
		);
		this.expectedStorePathHash = expectedStorePathHash;
		this.expectedDigest = expectedDigest;
		this.actualStorePathHash = actualStorePathHash;
		this.actualDigest = actualDigest;
		this.name = 'AttestationAttachResponseMismatchError';
	}
}

export class AttestationsDisabledError extends CliUsageError {
	constructor() {
		super('Cannot pass --attestation when attestation attachment is disabled');
		this.name = 'AttestationsDisabledError';
	}
}

export class AttestAttachBundleRequiredError extends CliUsageError {
	constructor() {
		super(
			'attest attach requires at least one bundle through --attestation or --attestations-file'
		);
		this.name = 'AttestAttachBundleRequiredError';
	}
}

export class NoRetainConflictError extends CliUsageError {
	public readonly flag: '--root' | '--roots-file' | '--ttl' | '--permanent';
	constructor(flag: '--root' | '--roots-file' | '--ttl' | '--permanent') {
		super(`--no-retain cannot be combined with ${flag}`);
		this.flag = flag;
		this.name = 'NoRetainConflictError';
	}
}

export class RunRootTtlWithoutRunRootError extends CliUsageError {
	constructor() {
		super('--run-root-ttl requires --run-root');
		this.name = 'RunRootTtlWithoutRunRootError';
	}
}

export class RunRootRetentionWithoutRunRootError extends CliUsageError {
	public readonly option: '--run-root-permanent';
	constructor(option: '--run-root-permanent') {
		super(`${option} requires --run-root`);
		this.option = option;
		this.name = 'RunRootRetentionWithoutRunRootError';
	}
}

export class ReceiptFileRequiresStoreError extends CliUsageError {
	constructor() {
		super(
			'--receipt-file requires --store because the receipt must identify ' +
				"the selected build store. A push using Nix's default store has no " +
				'explicit store selection to record.'
		);
		this.name = 'ReceiptFileRequiresStoreError';
	}
}

export class OidcRetentionChoiceRequiredError extends CliUsageError {
	constructor() {
		super(
			'A GitHub OIDC push must choose its retention. Use --root <name> ' +
				'to keep the pushed paths under a named root that this run owns; ' +
				"choose this for a build's own outputs. Use --no-retain to publish " +
				"them unretained, kept only by the destination cache's retention " +
				'grace; choose this for intermediates that a later job will ' +
				'substitute and root itself.'
		);
		this.name = 'OidcRetentionChoiceRequiredError';
	}
}

export class InvalidReuseViewPriorityError extends CliUsageError {
	public readonly value: string;
	constructor(value: string) {
		super(`Invalid priority (expected a non-negative integer): ${value}`);
		this.value = value;
		this.name = 'InvalidReuseViewPriorityError';
	}
}

export class InvalidReuseViewSelectorError extends CliUsageError {
	public readonly value: string;
	constructor(value: string) {
		super(
			`Invalid reuse-view selector (expected default, all, all-named, cache:<name> or prefix:<prefix>): ${value}`
		);
		this.value = value;
		this.name = 'InvalidReuseViewSelectorError';
	}
}

export class ReuseViewSelectorRequiredError extends CliUsageError {
	constructor() {
		super('reuse-view set requires at least one --select');
		this.name = 'ReuseViewSelectorRequiredError';
	}
}

export class CacheInfoUnavailableError extends CliError {
	public readonly target: URL;
	public readonly status: number;
	constructor(target: URL, status: number) {
		super(`${target} answered HTTP ${String(status)}`);
		this.target = target;
		this.status = status;
		this.name = 'CacheInfoUnavailableError';
	}
}

export class CacheInfoRateLimitedError extends CliError {
	public readonly target: URL;
	constructor(target: URL) {
		super(`${target} rate limited the nix-cache-info request`);
		this.target = target;
		this.name = 'CacheInfoRateLimitedError';
	}

	override get exitCode(): number {
		return transientExitCode;
	}
}

export class CacheInfoServerError extends CliError {
	public readonly target: URL;
	public readonly status: number;
	constructor(target: URL, status: number) {
		super(
			`${target} answered HTTP ${String(status)} while serving nix-cache-info`
		);
		this.target = target;
		this.status = status;
		this.name = 'CacheInfoServerError';
	}

	override get exitCode(): number {
		return transientExitCode;
	}
}

export class CacheInfoTimeoutError extends CliError {
	public readonly target: URL;
	public readonly timeoutMs: number;
	constructor(
		target: URL,
		timeoutMs: number,
		options: { readonly cause: unknown }
	) {
		super(
			`${target} did not answer nix-cache-info within ${String(timeoutMs)}ms`,
			{ cause: options.cause }
		);
		this.target = target;
		this.timeoutMs = timeoutMs;
		this.name = 'CacheInfoTimeoutError';
	}

	override get exitCode(): number {
		return transientExitCode;
	}
}

export class CacheInfoUnparsableError extends CliError {
	public readonly target: URL;
	constructor(target: URL, options: { readonly cause: unknown }) {
		super(`${target} did not answer with a parsable nix-cache-info body`, {
			cause: options.cause
		});
		this.target = target;
		this.name = 'CacheInfoUnparsableError';
	}
}

/**
github setup found stored state that differs from what it would write. Setup
never replaces stored state, so the drifted steps are reported and left in
place, and the non-zero exit makes the divergence visible to scripts and CI.
*/
export class GithubSetupDriftError extends CliError {
	public readonly steps: readonly string[];
	constructor(steps: readonly string[]) {
		super(
			`Stored tenant state differs from what github setup would write: ${steps.join(', ')}. ` +
				'Each drift row above lists the diverging fields. Setup never replaces ' +
				'stored state, so resolve each drift row (for a trust rule, remove ' +
				'it with `cupboard oidc-trust remove`) and re-run setup.'
		);
		this.steps = steps;
		this.name = 'GithubSetupDriftError';
	}
}

/**
Neither `--reference-paths-file` nor `--reference-source` is meaningful on
its own.
*/
export class ReferenceSourcePairError extends CliUsageError {
	constructor() {
		super(
			'--reference-paths-file and --reference-source must be supplied together'
		);
		this.name = 'ReferenceSourcePairError';
	}
}

/**
The destination demanded an upload for a path published by reference.
Publication by reference never reads the NAR from a local store, so there are
no bytes to send. The tenant was expected to hold the blob already.
*/
export class ReferenceUploadRequiredError extends CliError {
	public readonly storePath: string;
	constructor(storePath: string) {
		super(
			`${storePath} is published by reference, but the destination demanded ` +
				'an upload; the tenant was expected to hold the blob'
		);
		this.storePath = storePath;
		this.name = 'ReferenceUploadRequiredError';
	}
}

/**
The token service refused a push token request that included read access to
private reference sources. The refusal does not say which grant failed, so
the push reports the read grants as the likely cause.
*/
export class ReferenceSourceReadRefusedError extends CliError {
	public readonly sources: readonly URL[];
	constructor(sources: readonly URL[], options?: ErrorOptions) {
		super(
			`The trust rule refused this push's token request, which includes ` +
				`read access to ${sources.map((source) => source.href).join(', ')}. ` +
				'A push that publishes by reference from a private cache or reuse ' +
				'view needs a trust rule that permits reading it. Run ' +
				'`cupboard github check` to find and repair the missing grant.',
			options
		);
		this.sources = sources;
		this.name = 'ReferenceSourceReadRefusedError';
	}

	override get exitCode(): number {
		return authExitCode;
	}
}

/**
The reference source served metadata for a different store path.
*/
export class ReferencePathMismatchError extends CliError {
	public readonly requestedStorePath: string;
	public readonly servedStorePath: string;
	constructor(requestedStorePath: string, servedStorePath: string) {
		super(
			`the reference source served metadata for ${servedStorePath} when ` +
				`${requestedStorePath} was requested`
		);
		this.requestedStorePath = requestedStorePath;
		this.servedStorePath = servedStorePath;
		this.name = 'ReferencePathMismatchError';
	}
}

/**
The reference source did not serve the requested narinfo.
*/
export class NarInfoUnavailableError extends CliError {
	public readonly target: URL;
	public readonly status: number;
	constructor(target: URL, status: number) {
		super(`${target} answered HTTP ${String(status)} for the narinfo`);
		this.target = target;
		this.status = status;
		this.name = 'NarInfoUnavailableError';
	}
}

/**
The reference source served a body that does not parse as a narinfo.
*/
export class NarInfoUnparsableError extends CliError {
	public readonly target: URL;
	constructor(target: URL, options: { readonly cause: unknown }) {
		super(`${target} did not answer with a parsable narinfo body`, {
			cause: options.cause
		});
		this.target = target;
		this.name = 'NarInfoUnparsableError';
	}
}

/**
A `job_workflow_ref` claim without an `@<ref>` becomes a pattern that matches
the workflow file at every ref, so an edit to the workflow would gain the
publishing authority granted by the rule. The github commands therefore
require the exact claim, including its ref.
*/
export class WorkflowReferenceUnpinnedError extends CliUsageError {
	public readonly reference: string;
	constructor(reference: string) {
		super(
			`--workflow-ref must be the exact job_workflow_ref claim including its '@<ref>'; got '${reference}'`
		);
		this.reference = reference;
		this.name = 'WorkflowReferenceUnpinnedError';
	}
}

export class WorkflowReferenceMalformedError extends CliUsageError {
	public readonly reference: string;
	constructor(reference: string) {
		super(
			`--workflow-ref must name a direct .github/workflows/*.yml or *.yaml file; got '${reference}'`
		);
		this.reference = reference;
		this.name = 'WorkflowReferenceMalformedError';
	}
}

/**
A mutable ref moves to whichever commit it later points at, so a trust rule
that pins a mutable ref also trusts every future edit to the workflow. The
GitHub mutations require explicit opt-in for a branch workflow reference.
*/
export class WorkflowReferenceMutableError extends CliUsageError {
	public readonly reference: string;
	public readonly pin: string;
	constructor(reference: string, pin: string) {
		super(
			`--workflow-ref must pin a full commit id or an immutable release tag; an exact refs/heads/<branch> reference requires --allow-branch-workflow and accepts future workflow edits; got '${pin}' in '${reference}'`
		);
		this.reference = reference;
		this.pin = pin;
		this.name = 'WorkflowReferenceMutableError';
	}
}

/**
A `*` wildcard is only meaningful in the tag part of a reference, as
`refs/tags/<glob>` with literal tag characters and single `*` wildcards.
Anywhere else the wildcard cannot match any ref, so the reference is refused
rather than stored as a rule that no token can satisfy.
*/
export class WorkflowReferenceTagPatternError extends CliUsageError {
	public readonly reference: string;
	public readonly pin: string;
	constructor(reference: string, pin: string) {
		super(
			`--workflow-ref with '*' must pin a tag pattern 'refs/tags/<glob>'; got '${pin}' in '${reference}'`
		);
		this.reference = reference;
		this.pin = pin;
		this.name = 'WorkflowReferenceTagPatternError';
	}
}

/**
A configuration check evaluates the workflow release the caller will
actually run. Tag patterns describe a wider setup policy and cannot identify
that release.
*/
export class WorkflowReferenceExactRequiredError extends CliUsageError {
	public readonly reference: string;
	constructor(reference: string) {
		super(
			`github check --workflow-ref must name the exact release tag or full commit id currently used by the caller; got tag pattern '${reference}'`
		);
		this.reference = reference;
		this.name = 'WorkflowReferenceExactRequiredError';
	}
}

export class WorkflowReferenceNotFoundError extends CliUsageError {
	public readonly reference: string;
	constructor(reference: string) {
		super(
			`--workflow-ref does not resolve to a workflow file or published release on GitHub: '${reference}'`
		);
		this.reference = reference;
		this.name = 'WorkflowReferenceNotFoundError';
	}
}

export class GithubCheckOptionError extends CliUsageError {
	constructor(reason: string) {
		super(reason);
		this.name = 'GithubCheckOptionError';
	}
}

/**
A page of the tenant membership rebuild failed. The tenants of the earlier
pages have their markers. The hourly refresh writes the markers that are
missing, but it does not rewrite a marker that exists.
*/
export class MembershipRebuildError extends CliCausedError {
	public readonly rebuiltTenants: number;
	constructor(rebuiltTenants: number, options: { readonly cause: unknown }) {
		super(
			`The tenant membership rebuild failed after ${String(rebuiltTenants)} ` +
				'tenants. The hourly membership refresh writes markers that are ' +
				'missing but does not rewrite existing ones, so if this release ' +
				'changed how membership is stored, the tenants after those may ' +
				'be unreachable until the rebuild completes. Run `cupboard ' +
				'deploy` again to retry the rebuild.',
			{ cause: options.cause }
		);
		this.rebuiltTenants = rebuiltTenants;
		this.name = 'MembershipRebuildError';
	}
}

/**
A page of the tenant membership rebuild, requested after the tenant `after`,
returned a cursor that does not come after `after`. Following it would request
the same page again.
*/
export class MembershipRebuildStalledError extends CliError {
	public readonly after: string;
	public readonly cursor: string;
	constructor(after: string, cursor: string) {
		super(
			`The tenant membership rebuild returned the cursor ${cursor} after ` +
				`${after}, which does not advance. The rebuild stopped. Report ` +
				'this as a server defect.'
		);
		this.after = after;
		this.cursor = cursor;
		this.name = 'MembershipRebuildStalledError';
	}
}

/**
Optional trust-rule removals failed after the new configuration was already
applied. The result report names each rule that stayed behind; the non-zero
exit tells scripts the cleanup is incomplete.
*/
export class GithubSetupRemovalError extends CliCausedError {
	public readonly ruleIds: readonly string[];
	constructor(
		ruleIds: readonly string[],
		options: { readonly cause: unknown }
	) {
		super(
			`The new configuration was applied, but removing ${
				ruleIds.length === 1 ? 'trust rule' : 'trust rules'
			} ${ruleIds.join(', ')} failed. ` +
				'Remove each with `cupboard oidc-trust remove` or re-run setup.',
			{ cause: options.cause }
		);
		this.ruleIds = ruleIds;
		this.name = 'GithubSetupRemovalError';
	}
}

export class GithubSetupOwnerRuleConflictError extends CliUsageError {
	constructor() {
		super(
			'The immutable owner trust rule can match this GitHub workflow. ' +
				'Change the deployment owner OIDC configuration before running github setup.'
		);
		this.name = 'GithubSetupOwnerRuleConflictError';
	}
}

/**
The GitHub repository permission "Webhooks" at the level that a request
needs. Listing hooks and their deliveries needs `read`. Creating, updating
and pinging a hook, and redelivering a delivery, need `write`.
*/
export type GithubWebhookAccess = 'read' | 'write';

/**
No GitHub token is set, or GitHub refused a request for a repository's
hooks. GitHub answers 404 for a token that cannot see the hooks and 403 for
a token without the permission.
*/
export class GithubWebhookPermissionError extends CliError {
	public readonly repository: string;
	public readonly access: GithubWebhookAccess;
	public readonly isTokenSet: boolean;
	constructor(
		repository: string,
		access: GithubWebhookAccess,
		isTokenSet: boolean,
		options?: ErrorOptions
	) {
		super(
			isTokenSet
				? `GitHub refused access to the webhooks of ${repository}. Set GH_TOKEN or GITHUB_TOKEN to a token with the repository permission "Webhooks: ${access}".`
				: `No GitHub token is set. Set GH_TOKEN or GITHUB_TOKEN to a token with the repository permission "Webhooks: ${access}" for ${repository}.`,
			options
		);
		this.repository = repository;
		this.access = access;
		this.isTokenSet = isTokenSet;
		this.name = 'GithubWebhookPermissionError';
	}

	override get exitCode(): number {
		return authExitCode;
	}
}

/**
GitHub answered 404 for a request about one hook. Every webhook step lists
the repository's hooks first, and a token without access to the repository
fails there, so a later 404 means that the hook no longer exists.
*/
export class GithubHookNotFoundError extends CliError {
	public readonly repository: string;
	public readonly hookId: number;
	constructor(repository: string, hookId: number, options?: ErrorOptions) {
		super(
			`Hook ${String(hookId)} of ${repository} no longer exists on GitHub. Run \`cupboard github setup\` to create the hook again.`,
			options
		);
		this.repository = repository;
		this.hookId = hookId;
		this.name = 'GithubHookNotFoundError';
	}
}

/**
Setup applied the tenant configuration but could not configure the
repository's GitHub webhook. The exit status is the cause's, so a missing
permission exits 77.
*/
export class GithubSetupWebhookError extends CliCausedError {
	constructor(options: { readonly cause: unknown }) {
		super(
			'The tenant configuration was applied, but the GitHub webhook was not configured. ' +
				'Re-run `cupboard github setup` once the cause is fixed, or pass --skip-webhook to close pull-request caches only through their idle lifetime.',
			{ cause: options.cause }
		);
		this.name = 'GithubSetupWebhookError';
	}
}

/**
The server answered a request for a webhook key with a bearer key.
*/
export class WebhookKeyResponseError extends CliError {
	constructor() {
		super(
			'The server answered the request for a webhook key with a bearer key. Upgrade the deployment to a release with webhook keys.'
		);
		this.name = 'WebhookKeyResponseError';
	}
}

/**
GitHub recorded a non-2xx status for the ping that setup sent to the hook.
*/
export class GithubWebhookPingFailedError extends CliError {
	public readonly hookId: number;
	public readonly status: number;
	constructor(hookId: number, status: number) {
		super(
			`GitHub's ping to hook ${String(hookId)} received HTTP ${String(status)}. ` +
				'Run `cupboard github check` to see the hook and its deliveries.'
		);
		this.hookId = hookId;
		this.status = status;
		this.name = 'GithubWebhookPingFailedError';
	}
}

/**
An access-key option or variable has a value that is not an access key. These
options accept only access keys; an access token is refused.
*/
export class InvalidAccessKeyError extends CliUsageError {
	public readonly source: string;
	constructor(source: string) {
		super(
			`${source} must be an access key, as \`cupboard access-key create\` prints it (cupboard_ak_...)`
		);
		this.source = source;
		this.name = 'InvalidAccessKeyError';
	}
}

export class AccessKeyWithGithubOidcError extends CliUsageError {
	constructor() {
		super(
			'Use either --access-key (or CUPBOARD_ACCESS_KEY) or --github-oidc, not both'
		);
		this.name = 'AccessKeyWithGithubOidcError';
	}
}

export class InvalidCacheAccessKeysError extends CliUsageError {
	constructor(options?: { readonly cause: unknown }) {
		super(
			'Invalid cache access keys (expected a JSON array of cache scopes and access keys)',
			options
		);
		this.name = 'InvalidCacheAccessKeysError';
	}
}

/**
Each access key must match a cache selected for the Nix configuration.
*/
export class UnknownCacheAccessKeyError extends CliUsageError {
	public readonly cache: string;
	constructor(cache: string) {
		super(`Select ${cache} in the command or remove its access key.`);
		this.cache = cache;
		this.name = 'UnknownCacheAccessKeyError';
	}
}

/**
`cupboard check` found committed paths whose stored objects are missing or
wrong. The report lists each path.
*/
export class CheckDiscrepanciesError extends CliError {
	public readonly count: number;
	constructor(count: number) {
		super(
			count === 1
				? 'The check found 1 discrepancy.'
				: `The check found ${String(count)} discrepancies.`
		);
		this.count = count;
		this.name = 'CheckDiscrepanciesError';
	}
}

/**
Some checks failed. `unverified` lists the checks that could not be verified
as well.
*/
export class GithubCheckFailedError extends CliError {
	public readonly checks: readonly string[];
	public readonly unverified: readonly string[];
	constructor(checks: readonly string[], unverified: readonly string[] = []) {
		super(
			unverified.length === 0
				? `Configuration checks failed: ${checks.join(', ')}`
				: `Configuration checks failed: ${checks.join(', ')}. Could not verify: ${unverified.join(', ')}`
		);
		this.checks = checks;
		this.unverified = unverified;
		this.name = 'GithubCheckFailedError';
	}
}

/**
Some invariants could not be verified in this environment (no `gh`, no
evaluated manifest). No check failed, but the configuration was not proven
correct either, so the exit code is EX_UNAVAILABLE and not success.
*/
export class GithubCheckIncompleteError extends CliError {
	public readonly checks: readonly string[];
	constructor(checks: readonly string[]) {
		super(`Could not verify: ${checks.join(', ')}`);
		this.checks = checks;
		this.name = 'GithubCheckIncompleteError';
	}

	override get exitCode(): number {
		return unavailableExitCode;
	}
}

/**
The token's granted authorization_details do not cover an operation this
run needs on a root, so a later step would fail after the expensive build.
The run is refused before the build starts, and the error states which
operation and root are missing.
*/
export class MissingGrantError extends CliError {
	public readonly operation: string;
	public readonly root: string;
	constructor(operation: string, root: string) {
		super(
			`The access token does not grant ${operation} on root ${root}; ` +
				`request it in the token exchange's authorization_details.`
		);
		this.operation = operation;
		this.root = root;
		this.name = 'MissingGrantError';
	}

	override get exitCode(): number {
		return authExitCode;
	}
}

/**
The supervised build command itself failed. The run exits with the child's
own status, or 128 plus the number of the signal that killed it, so a build
failure is never re-labelled as a cache failure.
*/
export class BuildCommandFailedError extends CliError {
	private readonly code: number;
	public readonly status: number | undefined;
	public readonly signal: string | undefined;
	public readonly failedDerivations: readonly string[];
	constructor(
		status: number | undefined,
		signal: string | undefined,
		code: number,
		failedDerivations: readonly string[] = []
	) {
		super(buildCommandFailure(status ?? code, signal, failedDerivations));
		this.status = status;
		this.signal = signal;
		this.code = code;
		this.failedDerivations = failedDerivations;
		this.name = 'BuildCommandFailedError';
	}

	override get exitCode(): number {
		return this.code;
	}
}

function buildCommandFailure(
	status: number,
	signal: string | undefined,
	failedDerivations: readonly string[]
): string {
	if (signal !== undefined) {
		return `The build command was killed by ${signal}`;
	}

	const [derivation, ...others] = failedDerivations;

	if (derivation === undefined) {
		return `The build command failed with status ${String(status)}`;
	}

	if (others.length === 0) {
		return `Nix could not build ${derivation}. Run \`nix log ${derivation}\` to read its build log.`;
	}

	return `Nix could not build ${failedDerivations.join(', ')}. Run \`nix log\` with one of these derivations to read its build log.`;
}

/**
A build-push run takes exactly one build input.
*/
export class CohortInputError extends CliUsageError {
	constructor() {
		super('pass a build command after -- or --cohorts-file, and not both');
		this.name = 'CohortInputError';
	}
}

/**
A push must name at least one local, intermediate, or reference path.
*/
export class EmptyPublicationError extends CliUsageError {
	constructor() {
		super(
			'push at least one path argument, intermediate path, or reference path'
		);
		this.name = 'EmptyPublicationError';
	}
}

/**
The cohorts file did not parse into the typed cohort schema.
*/
export class CohortsFileInvalidError extends CliUsageError {
	constructor(options?: { readonly cause: unknown }) {
		super(
			'the cohorts file must be JSON of the shape ' +
				'{"cohorts": [{"command": [...]} | {"installables": [...]}]}',
			options
		);
		this.name = 'CohortsFileInvalidError';
	}
}

/**
A provenance-required build did not claim every selected final output.
*/
export class BuildProvenanceIncompleteError extends Error {
	public readonly missingPaths: readonly string[];
	constructor(missingPaths: readonly string[]) {
		super(
			`The build did not produce current-run provenance for: ${missingPaths.join(', ')}`
		);
		this.missingPaths = missingPaths;
		this.name = 'BuildProvenanceIncompleteError';
	}
}

/**
The rebuild completed without observed execution of each selected derivation.
*/
export class BuildObservationMissingError extends CliError {
	public readonly installables: readonly string[];
	constructor(installables: readonly string[]) {
		super(
			`The rebuild did not observe a build for ${installables.join(', ')}; check the selected Nix store and its build logs.`
		);
		this.installables = installables;
		this.name = 'BuildObservationMissingError';
	}
}

/**
Configured remote builders can reuse outputs without executing the derivation.
*/
export class BuildRebuildRemoteDispatchError extends CliError {
	constructor() {
		super(
			'Rebuilding requires execution in the selected Nix store. Configured remote builders cannot guarantee that execution. Select the remote store directly.'
		);
		this.name = 'BuildRebuildRemoteDispatchError';
	}
}

/**
The build succeeded but its publication or retention did not complete. The
exit code uses the classified sysexits category so callers can distinguish a
publication failure from a build failure. The receipt records each affected
path.
*/
export class BuildPublicationFailedError extends CliError {
	private readonly code: RankedExitStatus | typeof publicationExitCode;
	public readonly failedPaths: readonly string[];
	constructor(
		failedPaths: readonly string[],
		code: RankedExitStatus | typeof publicationExitCode,
		options: { readonly cause?: unknown } = {}
	) {
		super(
			failedPaths.length === 0
				? 'Publication did not complete.'
				: failedPaths.length === 1
					? 'One path was not published or retained.'
					: `${String(failedPaths.length)} paths were not published or retained.`,
			options
		);
		this.failedPaths = failedPaths;
		this.code = code;
		this.name = 'BuildPublicationFailedError';
	}

	override get exitCode(): number {
		return this.code;
	}
}

export class PublicationUploadRequiredError extends CliError {
	public readonly uploadId: string;
	constructor(uploadId: string) {
		super(
			'Publication bytes are required. Upload the NAR and resubmit this operation.'
		);
		this.uploadId = uploadId;
		this.name = 'PublicationUploadRequiredError';
	}

	override get exitCode(): number {
		return transientExitCode;
	}
}
export class PublicationRefusedError extends CliError {
	public readonly reason: string;
	public readonly status: number;
	constructor(reason: string, status: number, message: string) {
		super(message);
		this.reason = reason;
		this.status = status;
		this.name = 'PublicationRefusedError';
	}

	override get exitCode(): number {
		return this.status >= 500
			? transientExitCode
			: this.status === 403 || this.status === 401
				? authExitCode
				: genericExitCode;
	}
}
