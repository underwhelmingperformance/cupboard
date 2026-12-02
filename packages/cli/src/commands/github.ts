import { type CliUi, type MenuEntry } from '@cupboard/cli-ui';
import { CacheInfo } from '@cupboard/nix-store/cache-info';
import {
	type CacheAccessMode,
	type CacheScope
} from '@cupboard/nix-store/scalars';
import { withoutTrailingSlashes } from '@cupboard/nix-store/url';
import { type AccessKeySecret } from '@cupboard/protocol/access-keys';
import { cacheMetadataCapabilityHeader } from '@cupboard/protocol/cache-metadata';
import {
	type OidcTrustAddBodyInput,
	type OidcTrustExtendBodyInput,
	type OidcTrustListResponse,
	type OidcTrustRemoveResponse,
	type OidcTrustSummary
} from '@cupboard/protocol/oidc';
import { isClaimSatisfied } from '@cupboard/protocol/oidc-trust-match';
import { type Reporter, type ResultRow } from '@cupboard/reporter';
import { discardResponseBody } from '@cupboard/shared/cleanup';
import { filterProgressively } from '@cupboard/shared/collections';
import { genericExitCode } from '@cupboard/shared/errors';
import { basicAuthHeader } from '@cupboard/shared/http';
import { readResponseText } from '@cupboard/shared/response-body';
import { type Command, Option } from 'commander';
import { StatusCodes } from 'http-status-codes';

import { abortReason, type Delay } from '../abort.ts';
import {
	accessKeyFor,
	basicCredentialForAccessKey,
	parseAccessKey
} from '../access-key-options.ts';
import { cachedOwnerProvider } from '../auth/auth.ts';
import { parseCacheAccess } from '../cache-access.ts';
import { commandUi, type ProgramOptions } from '../cli.ts';
import { type TokenProvider } from '../client/client.ts';
import { bearerAttempt } from '../client/credentials.ts';
import {
	cachePages,
	listingLimits,
	procedureLister
} from '../client/listings.ts';
import { type CallOptions, tenantRpc } from '../client/orpc.ts';
import {
	type BuildInputsReadProbe,
	canGrantBuildInputs,
	memoiseProbe
} from '../client/server-features.ts';
import { parseWorkerUrl, resilientFetcher } from '../client/transport.ts';
import {
	CacheInfoRateLimitedError,
	CacheInfoServerError,
	CacheInfoTimeoutError,
	CacheInfoUnavailableError,
	CacheInfoUnparsableError,
	GithubCheckOptionError,
	GithubSetupDriftError,
	GithubSetupOwnerRuleConflictError,
	GithubSetupRemovalError,
	GithubSetupWebhookError,
	WorkflowReferenceMutableError
} from '../errors.ts';
import { classifyFailures } from '../exit-code.ts';
import { tenantUrlArgument } from '../url-argument.ts';

import { type GithubCheckOptions, runGithubCheck } from './github/check.ts';
import {
	githubBranchClaims,
	githubPullRequestClaims
} from './github/claims.ts';
import {
	parseExactWorkflowReference,
	parseWorkflowReference,
	publicationWorkflowReference,
	pullRequestCachePrefix,
	trustedContributorWorkflowReference,
	workflowReferenceClaimsOverlap
} from './github/convention.ts';
import { isDeepEqual } from './github/deep-equal.ts';
import {
	type GithubDeliveriesOptions,
	runGithubDeliveries
} from './github/deliveries.ts';
import { inspectDiscoveredGithubCheck } from './github/discovered-check.ts';
import {
	githubWorkflowSource,
	pinnedWorkflowClosesPullRequestCache,
	type WorkflowSource
} from './github/discovery.ts';
import { isPresetJob } from './github/publication.ts';
import {
	type GithubTrustScope,
	githubTrustScopes,
	offerDiscoveredGithubRepair,
	runDiscoveredGithubRepair
} from './github/repair.ts';
import { type GithubWebhookTenantClient } from './github/webhook.ts';
import { type GithubHooksApi, githubHooksApi } from './github/webhook-api.ts';
import {
	checkGithubWebhook,
	finishGithubWebhookCheck,
	withWebhookFindings
} from './github/webhook-check.ts';
import {
	applyPullRequestIdleLifetime,
	discoveredPullRequestCacheRelease,
	leastPinnedReleaseSupport,
	type PinnedReleaseSupport,
	pinnedReleaseSupport,
	pullRequestCacheRelease,
	type PullRequestIdleLifetimeClient,
	setUpGithubWebhook,
	type WebhookSetupStep
} from './github/webhook-setup.ts';
import { verifyWorkflowReference } from './github/workflow-reference.ts';
import {
	githubBranchAddBody,
	githubPrAddBody,
	isMergedCloseRule
} from './oidc-trust.ts';
import {
	lookupRepository,
	parseRepository,
	type RepositoryIdentity
} from './oidc-trust/github.ts';
import {
	isUpgradedPresetRule,
	presetUpgradeGrants
} from './oidc-trust/preset-upgrade.ts';
import { type ReuseViewClient } from './reuse-view.ts';

const maximumCacheInfoBytes = 1024 * 1024;
const tooManyRequestsStatus: number = StatusCodes.TOO_MANY_REQUESTS;
const serverErrorStatus: number = StatusCodes.INTERNAL_SERVER_ERROR;
const okStatus: number = StatusCodes.OK;
const unauthorisedStatus: number = StatusCodes.UNAUTHORIZED;
const cacheReadStatuses: ReadonlySet<number> = new Set([
	okStatus,
	unauthorisedStatus,
	StatusCodes.NOT_FOUND
]);

interface CacheInfoResponse {
	readonly target: URL;
	readonly response: Response;
	readonly signal: AbortSignal;
}

function cacheInfoRequester(
	dependencies: CacheInfoFetcherDependencies
): (url: URL) => Promise<CacheInfoResponse> {
	const fetcher = resilientFetcher('replay-safe', dependencies.fetch);
	const timeoutMs = dependencies.timeoutMs ?? cacheInfoTimeoutMs;

	return async (url) => {
		const target = new URL(url);
		target.pathname = `${withoutTrailingSlashes(target.pathname)}/nix-cache-info`;
		const timeoutSignal = AbortSignal.timeout(timeoutMs);
		const signal =
			dependencies.signal === undefined
				? timeoutSignal
				: AbortSignal.any([dependencies.signal, timeoutSignal]);

		try {
			return { target, response: await fetcher(target, { signal }), signal };
		} catch (error) {
			if (dependencies.signal?.aborted === true) {
				throw abortReason(dependencies.signal);
			}

			if (timeoutSignal.aborted) {
				throw new CacheInfoTimeoutError(target, timeoutMs, { cause: error });
			}

			throw error;
		}
	};
}

/**
Returns a function that reads the capabilities that a cache's
`nix-cache-info` lists in `x-cupboard-read-capabilities`. It sends no
credentials. The server lists them on the refusal for a private cache and on
the 404 for a cache that does not exist, and a server that lists none is an
earlier server. Any other status comes from something other than the cache
read, such as an edge error page, so it throws
`CacheInfoUnavailableError`.
*/
export function cacheReadCapabilitiesFetcher(
	dependencies: CacheInfoFetcherDependencies = {}
): (url: URL) => Promise<ReadonlySet<string>> {
	const request = cacheInfoRequester(dependencies);

	return async (url) => {
		const { target, response } = await request(url);

		try {
			if (!cacheReadStatuses.has(response.status)) {
				throw new CacheInfoUnavailableError(target, response.status);
			}

			const advertised =
				response.headers.get(cacheMetadataCapabilityHeader)?.split(/[\s,]+/u) ??
				[];

			return new Set(advertised.filter((capability) => capability !== ''));
		} finally {
			await discardResponseBody(response);
		}
	};
}

export function cacheAccessFetcher(
	dependencies: CacheInfoFetcherDependencies = {}
): (url: URL) => Promise<CacheAccessMode> {
	const request = cacheInfoRequester(dependencies);

	return async (url) => {
		const { target, response, signal } = await request(url);

		try {
			if (response.status === okStatus) {
				try {
					const body = await readResponseText(response, {
						description: `Cache information from ${target.href}`,
						maximumBytes: maximumCacheInfoBytes,
						signal
					});
					CacheInfo.parse(body);
				} catch (error) {
					throw new CacheInfoUnparsableError(target, { cause: error });
				}

				return 'public';
			}

			if (response.status === unauthorisedStatus) {
				return 'private';
			}

			throw new CacheInfoUnavailableError(target, response.status);
		} finally {
			await discardResponseBody(response);
		}
	};
}

interface GithubCheckCommandOptions extends Omit<
	GithubCheckOptions,
	'workflowRef' | 'branch'
> {
	readonly branch?: string;
	readonly workflowRef?: string;
	readonly fix?: boolean;
	readonly yes?: boolean;
	readonly trustScope?: GithubTrustScope;
	readonly tagPattern?: string;
	readonly allowBranchWorkflow?: boolean;
}

export interface GithubSetupOptions {
	readonly repo: string;
	readonly branch: string;
	readonly workflowRef: string;
	readonly allowBranchWorkflow?: boolean;
	readonly yes?: boolean;
	readonly accessKey?: AccessKeySecret;
	readonly cacheAccessMode?: CacheAccessMode;
	readonly trustedContributorReuse?: boolean;
	readonly skipWebhook?: boolean;
	readonly rotateWebhookSecret?: boolean;
}

export interface GithubSetupClient extends GithubWebhookTenantClient {
	readonly caches: PullRequestIdleLifetimeClient['caches'] & {
		readonly get: {
			inDefaultCache(
				input: object
			): Promise<{ readonly access: CacheAccessMode }>;
		};
		list(
			options?: {
				readonly namePrefix?: string;
				readonly cursor?: string;
			} & CallOptions
		): Promise<{
			readonly caches: readonly {
				readonly scope: CacheScope;
				readonly access: CacheAccessMode;
				readonly idleClose?: { readonly seconds: number };
				readonly retirementStartedAt?: string;
			}[];
			readonly cursor?: string;
		}>;
	};
	readonly reuseViews: Pick<ReuseViewClient, 'list' | 'set'>;
	readonly buildInputs: { readonly read: BuildInputsReadProbe };
	readonly oidcTrust: {
		list(): Promise<OidcTrustListResponse>;
		add(input: OidcTrustAddBodyInput): Promise<OidcTrustSummary>;
		remove(input: { id: string }): Promise<OidcTrustRemoveResponse>;
		extend(
			input: OidcTrustExtendBodyInput & { readonly id: string }
		): Promise<OidcTrustSummary>;
	};
}

export interface GithubSetupDependencies {
	readonly lookupRepository?: typeof lookupRepository;
	readonly fetchCacheInfo?: (url: URL) => Promise<CacheInfo>;
	readonly verifyWorkflowReference?: typeof verifyWorkflowReference;
	readonly signal?: AbortSignal;
	readonly githubHooks?: (repository: string) => GithubHooksApi;
	readonly delay?: Delay;
	readonly pingChecks?: number;
	/**
	Reads the repository's workflows and the flake workflows of their pinned
	releases, to decide whether those releases can read idle lifetimes.
	*/
	readonly workflowSource?: WorkflowSource;
}

// For `drift`, setup leaves the stored state unchanged for the operator to
// resolve. `missing` means setup deferred a creation because another step had
// drifted.
export interface SetupStep {
	readonly step: string;
	readonly outcome:
		| WebhookSetupStep['outcome']
		| 'extended'
		| 'removed'
		| 'retained'
		| 'drift'
		| 'missing';
	readonly detail?: string;
}

export interface CacheInfoReadOptions {
	readonly accessKey?: AccessKeySecret;
	readonly signal?: AbortSignal;
}

interface CacheInfoFetcherDependencies {
	readonly fetch?: typeof fetch;
	readonly timeoutMs?: number;
	readonly ownerCredential?: TokenProvider;
	readonly signal?: AbortSignal;
}

const cacheInfoTimeoutMs = 30_000;

/**
Reads `nix-cache-info` with the access key from the options or from
`CUPBOARD_ACCESS_KEY`. A private cache returns 401 without one.
*/
export function cacheInfoFetcher(
	options: CacheInfoReadOptions,
	dependencies: CacheInfoFetcherDependencies = {}
): (url: URL) => Promise<CacheInfo> {
	const accessKey = accessKeyFor(options);
	const headers =
		accessKey === undefined
			? undefined
			: basicAuthHeader(basicCredentialForAccessKey(accessKey));
	const fetcher = resilientFetcher('replay-safe', dependencies.fetch);
	const timeoutMs = dependencies.timeoutMs ?? cacheInfoTimeoutMs;

	return async (url: URL) => {
		const target = new URL(url);
		target.pathname = `${withoutTrailingSlashes(target.pathname)}/nix-cache-info`;
		const timeoutSignal = AbortSignal.timeout(timeoutMs);
		const signal =
			options.signal === undefined
				? timeoutSignal
				: AbortSignal.any([options.signal, timeoutSignal]);
		let response: Response;
		let body: string;

		try {
			const ownerAttempt =
				headers === undefined && dependencies.ownerCredential !== undefined
					? await bearerAttempt(dependencies.ownerCredential)
					: undefined;
			response = await fetcher(target, {
				...(headers !== undefined && { headers }),
				...(ownerAttempt !== undefined && { headers: ownerAttempt.headers }),
				signal
			});
			if (ownerAttempt && response.status === unauthorisedStatus) {
				await discardResponseBody(response);
				const refreshed =
					await ownerAttempt.refreshAfterAuthenticationFailure();
				if (refreshed === undefined) {
					throw new CacheInfoUnavailableError(target, response.status);
				}
				response = await fetcher(target, {
					headers: refreshed.headers,
					signal
				});
			}
			body = await readResponseText(response, {
				description: `Cache information from ${target.href}`,
				maximumBytes: maximumCacheInfoBytes,
				signal
			});
		} catch (error) {
			if (options.signal?.aborted === true) {
				throw abortReason(options.signal);
			}

			if (timeoutSignal.aborted) {
				throw new CacheInfoTimeoutError(target, timeoutMs, { cause: error });
			}

			throw error;
		}

		if (!response.ok) {
			if (response.status === tooManyRequestsStatus) {
				throw new CacheInfoRateLimitedError(target);
			}

			if (response.status >= serverErrorStatus) {
				throw new CacheInfoServerError(target, response.status);
			}

			throw new CacheInfoUnavailableError(target, response.status);
		}

		try {
			return CacheInfo.parse(body);
		} catch (error) {
			throw new CacheInfoUnparsableError(target, { cause: error });
		}
	};
}

// Rule ids and disabled state do not form part of a rule body. Compare every
// field that affects matching or the authority issued by an exchange.
function isRuleMatchingBody(
	rule: OidcTrustSummary,
	body: OidcTrustAddBodyInput
): boolean {
	return (
		(rule.issuer === body.issuer &&
			rule.audience === body.audience &&
			isDeepEqual(rule.claims, body.claims) &&
			isDeepEqual(rule.permittedGrants, body.permittedGrants)) ||
		isUpgradedPresetRule(rule, body)
	);
}

interface DesiredTrustRule {
	readonly step: string;
	readonly kind: 'pull-request' | 'branch';
	readonly trigger: string;
	readonly body: OidcTrustAddBodyInput;
	readonly tokenClaims: Readonly<Record<string, string>>;
}

type ClaimEvaluation = 'match' | 'mismatch' | 'unknown';

function evaluateClaim(
	desired: DesiredTrustRule,
	claim: string,
	expected: OidcTrustSummary['claims'][string]
): ClaimEvaluation {
	const actual = desired.tokenClaims[claim];

	if (actual !== undefined) {
		return isClaimSatisfied(expected, actual) ? 'match' : 'mismatch';
	}

	if (claim === 'job_workflow_ref') {
		const desiredReference = desired.body.claims.job_workflow_ref;

		if (desiredReference !== undefined) {
			const overlaps = workflowReferenceClaimsOverlap(
				desiredReference,
				expected
			);

			if (overlaps !== undefined) {
				return overlaps ? 'match' : 'mismatch';
			}
		}
	}

	if (
		claim === 'ref' &&
		typeof expected === 'string' &&
		desired.kind === 'pull-request'
	) {
		// GitHub gives pull-request runs refs of this form.
		return /^refs\/pull\/[1-9]\d*\/merge$/.test(expected)
			? 'match'
			: 'mismatch';
	}

	return 'unknown';
}

interface RuleMatchEvaluation {
	readonly outcome: 'match' | 'possible' | 'no';
	readonly unknownClaims: readonly string[];
}

const noMatch: RuleMatchEvaluation = { outcome: 'no', unknownClaims: [] };

function evaluateRuleMatch(
	rule: OidcTrustSummary,
	desired: DesiredTrustRule,
	shouldIncludeWorkflowReference: boolean
): RuleMatchEvaluation {
	if (
		rule.disabled ||
		rule.issuer !== desired.body.issuer ||
		rule.audience !== desired.body.audience
	) {
		return noMatch;
	}

	const unknownClaims: string[] = [];

	for (const [claim, expected] of Object.entries(rule.claims)) {
		if (!shouldIncludeWorkflowReference && claim === 'job_workflow_ref') {
			continue;
		}

		const evaluation = evaluateClaim(desired, claim, expected);

		if (evaluation === 'mismatch') {
			return noMatch;
		}

		if (evaluation === 'unknown') {
			unknownClaims.push(claim);
		}
	}

	return {
		outcome: unknownClaims.length > 0 ? 'possible' : 'match',
		unknownClaims: unknownClaims.toSorted((left, right) =>
			left.localeCompare(right)
		)
	};
}

interface ClassifiedTrustRule {
	readonly rule: OidcTrustSummary;
	readonly triggers: readonly string[];
	readonly unknownClaims: readonly string[];
}

// Remove `conflicts` before setup completes because the modelled claims match
// them. `earlier` rules are the preset's rules as an earlier release wrote them,
// and setup extends them with the operations added since. Never remove
// `uncertain` automatically: they contain claims outside the model and require
// an explicit interactive selection. `superseded` rules use a different
// workflow reference and can coexist with the new rules.
interface TrustRuleClassification {
	readonly conflicts: readonly ClassifiedTrustRule[];
	readonly earlier: readonly EarlierTrustRule[];
	readonly uncertain: readonly ClassifiedTrustRule[];
	readonly superseded: readonly ClassifiedTrustRule[];
}

interface EarlierTrustRule extends ClassifiedTrustRule {
	readonly permittedGrants: OidcTrustAddBodyInput['permittedGrants'];
}

type TrustRuleBucket = 'conflict' | 'uncertain' | 'superseded';

const bucketPrecedence: Record<TrustRuleBucket, number> = {
	conflict: 2,
	uncertain: 1,
	superseded: 0
};

interface TrustRuleEntry {
	readonly rule: OidcTrustSummary;
	readonly triggers: string[];
	readonly unknownClaims: Set<string>;
	bucket: TrustRuleBucket;
}

function classifyTrustRule(
	rule: OidcTrustSummary,
	desired: DesiredTrustRule,
	currentRuleIds: ReadonlySet<string>,
	entries: Map<string, TrustRuleEntry>
): void {
	if (
		currentRuleIds.has(rule.id) ||
		evaluateRuleMatch(rule, desired, false).outcome === 'no'
	) {
		return;
	}

	const full = evaluateRuleMatch(rule, desired, true);
	let bucket: TrustRuleBucket;

	if (full.outcome === 'match') {
		bucket = 'conflict';
	} else if (full.outcome === 'possible') {
		bucket = 'uncertain';
	} else {
		const workflowReference = rule.claims.job_workflow_ref;

		if (
			workflowReference === undefined ||
			rule.id === 'owner' ||
			isDeepEqual(workflowReference, desired.body.claims.job_workflow_ref)
		) {
			return;
		}

		bucket = 'superseded';
	}

	const entry = entries.get(rule.id) ?? {
		rule,
		triggers: [],
		unknownClaims: new Set<string>(),
		bucket
	};

	if (!entry.triggers.includes(desired.trigger)) {
		entry.triggers.push(desired.trigger);
	}

	for (const claim of full.unknownClaims) {
		entry.unknownClaims.add(claim);
	}

	if (bucketPrecedence[bucket] > bucketPrecedence[entry.bucket]) {
		entry.bucket = bucket;
	}

	entries.set(rule.id, entry);
}

function firstEarlierCopy(
	rules: readonly OidcTrustSummary[],
	desired: DesiredTrustRule
): EarlierTrustRule | undefined {
	for (const rule of rules) {
		const permittedGrants = rule.disabled
			? undefined
			: presetUpgradeGrants(rule, desired.body);

		if (permittedGrants !== undefined) {
			return {
				rule,
				triggers: [desired.trigger],
				unknownClaims: [],
				permittedGrants
			};
		}
	}

	return undefined;
}

function classifyTrustRules(
	rules: readonly OidcTrustSummary[],
	desiredRules: readonly DesiredTrustRule[]
): TrustRuleClassification {
	const entries = new Map<string, TrustRuleEntry>();
	const earlier: EarlierTrustRule[] = [];
	// Setup extends at most one earlier copy for each preset rule, and none when
	// the tenant already has the preset's rule or an extended copy. Every other
	// earlier copy is a conflict, so setup never leaves two rules for the same
	// runs.
	const upgradable = desiredRules.filter((desired) =>
		rules.every(
			(rule) => rule.disabled || !isRuleMatchingBody(rule, desired.body)
		)
	);

	for (const desired of upgradable) {
		const copy = firstEarlierCopy(rules, desired);

		if (copy !== undefined) {
			earlier.push(copy);
		}
	}

	// A rule that an earlier release wrote from a preset is the preset's rule
	// once setup extends it, so it is current, as a rule equal to the preset is.
	const currentRuleIds = new Set([
		...rules
			.filter(
				(rule) =>
					!rule.disabled &&
					desiredRules.some((desired) => isRuleMatchingBody(rule, desired.body))
			)
			.map((rule) => rule.id),
		...earlier.map(({ rule }) => rule.id)
	]);

	for (const desired of desiredRules) {
		for (const rule of rules) {
			classifyTrustRule(rule, desired, currentRuleIds, entries);
		}
	}

	const inBucket = (bucket: TrustRuleBucket): ClassifiedTrustRule[] =>
		entries
			.values()
			.filter((entry) => entry.bucket === bucket)
			.map((entry) => ({
				rule: entry.rule,
				triggers: [...entry.triggers],
				unknownClaims:
					bucket === 'uncertain'
						? [...entry.unknownClaims].toSorted((left, right) =>
								left.localeCompare(right)
							)
						: []
			}))
			.toArray()
			.toSorted((left, right) => left.rule.id.localeCompare(right.rule.id));

	return {
		conflicts: inBucket('conflict'),
		earlier,
		uncertain: inBucket('uncertain'),
		superseded: inBucket('superseded')
	};
}

function pinnedReference(
	reference: string
): ReturnType<typeof parseExactWorkflowReference> | undefined {
	try {
		const parsed = parseExactWorkflowReference(reference);
		return parsed.pin.kind === 'branch' ? undefined : parsed;
	} catch {
		return undefined;
	}
}

function workflowReferenceDescription(
	claim: OidcTrustSummary['claims'][string] | undefined
): string {
	if (typeof claim === 'string') {
		return claim;
	}

	if (claim !== undefined) {
		return `workflow references matching ${claim.pattern}`;
	}

	return 'any workflow reference';
}

function ruleCaveat(classified: ClassifiedTrustRule): string | undefined {
	if (classified.unknownClaims.length > 0) {
		return `setup cannot check ${classified.unknownClaims.join(', ')}`;
	}

	const workflowReference = classified.rule.claims.job_workflow_ref;

	if (
		typeof workflowReference === 'string' &&
		pinnedReference(workflowReference) === undefined
	) {
		return 'trusts future edits to the workflow';
	}

	return undefined;
}

function ruleLabel(classified: ClassifiedTrustRule): string {
	return `${classified.triggers.join(' and ')} (${classified.rule.id})`;
}

function ruleMenuEntry(classified: ClassifiedTrustRule): MenuEntry<string> {
	const description = workflowReferenceDescription(
		classified.rule.claims.job_workflow_ref
	);
	const caveat = ruleCaveat(classified);

	return {
		value: classified.rule.id,
		label: ruleLabel(classified),
		hint: caveat === undefined ? description : `${description} (${caveat})`
	};
}

function ruleResultStep(
	classification: 'conflicting' | 'possibly conflicting' | 'superseded',
	classified: ClassifiedTrustRule,
	outcome: 'removed' | 'retained',
	problem?: string
): SetupStep {
	const detail = [
		classified.triggers.join(' and '),
		workflowReferenceDescription(classified.rule.claims.job_workflow_ref),
		ruleCaveat(classified),
		problem
	]
		.filter((part) => part !== undefined)
		.join('; ');

	return {
		step: `${classification} trust rule ${classified.rule.id}`,
		outcome,
		detail
	};
}

interface PlannedSetupStep {
	readonly step: SetupStep;
	readonly apply?: () => Promise<void>;
}

async function planPullRequestCacheAccess(
	client: GithubSetupClient,
	identity: RepositoryIdentity,
	access: CacheAccessMode
): Promise<PlannedSetupStep | undefined> {
	const prefix = pullRequestCachePrefix(identity.repositoryId);
	const differentAccess = await filterProgressively(
		await cachePages(client.caches, prefix),
		(cache) => cache.access !== access,
		listingLimits('The pull-request cache listing')
	);
	const mismatched = differentAccess.flatMap((cache) =>
		cache.scope.kind === 'named' && cache.scope.name.startsWith(prefix)
			? cache.scope.name
			: []
	);

	if (mismatched.length === 0) {
		return undefined;
	}

	return {
		step: {
			step: 'pull-request cache access',
			outcome: 'drift',
			detail: `${mismatched.join(', ')} already has access that differs from the selected ${access} mode`
		}
	};
}

function planTrustRule(
	client: GithubSetupClient,
	rules: OidcTrustListResponse['rules'],
	step: string,
	body: OidcTrustAddBodyInput
): PlannedSetupStep {
	const matching = rules.find(
		(rule) => !rule.disabled && isRuleMatchingBody(rule, body)
	);

	if (matching !== undefined) {
		return { step: { step, outcome: 'unchanged' } };
	}

	return {
		step: {
			step,
			outcome: 'created',
			detail: workflowReferenceDescription(body.claims.job_workflow_ref)
		},
		apply: async () => {
			await client.oidcTrust.add(body);
		}
	};
}

function reportSetupResult(
	reporter: Reporter,
	steps: readonly SetupStep[]
): void {
	const rows: ResultRow[] = steps.map((step) => ({
		label: step.step,
		value:
			step.detail === undefined
				? step.outcome
				: `${step.outcome}: ${step.detail}`
	}));

	reporter.result({
		kind: 'github-setup',
		title: 'GitHub publishing setup',
		data: { steps },
		rows
	});
}

export async function runGithubSetup(
	url: URL,
	options: GithubSetupOptions,
	ui: CliUi,
	client: GithubSetupClient,
	dependencies: GithubSetupDependencies = {}
): Promise<void> {
	const reporter = ui.reporter();
	const resolveRepository = dependencies.lookupRepository ?? lookupRepository;
	const verifyReference =
		dependencies.verifyWorkflowReference ?? verifyWorkflowReference;
	const lookupOptions =
		dependencies.signal === undefined ? {} : { signal: dependencies.signal };
	const isTrustedContributorReuse =
		options.trustedContributorReuse ??
		(ui.interactive && options.yes !== true
			? (await ui.confirm({
					message: 'Reuse outputs from the merged pull request on branch runs?',
					detail:
						'Enable only for trusted contributors. A PR controls its Nix configuration and builders. The caller must use cupboard-flake-publish-trusted.yml and grant pull-requests: read.'
				})) === 'yes'
			: options.workflowRef.includes('/cupboard-flake-publish-trusted.yml@'));
	const publishingReference = publicationWorkflowReference(options.workflowRef);

	const workflowReference = parseWorkflowReference(options.workflowRef);

	if (
		workflowReference.pin.kind === 'branch' &&
		options.allowBranchWorkflow !== true
	) {
		throw new WorkflowReferenceMutableError(
			workflowReference.reference,
			workflowReference.pin.value
		);
	}

	if (workflowReference.pin.kind !== 'tag-pattern') {
		const exactWorkflowReference = parseExactWorkflowReference(
			workflowReference.reference
		);
		if (exactWorkflowReference.pin.kind === 'branch') {
			ui.note('Branch workflow trust', [
				{
					label: exactWorkflowReference.reference,
					value: 'Trust rules accept future edits to this branch workflow.'
				}
			]);
		}

		await reporter.phase('Checking workflow reference on GitHub', () =>
			verifyReference(exactWorkflowReference, {
				...lookupOptions,
				...(options.allowBranchWorkflow === true && {
					allowBranchWorkflow: true
				})
			})
		);
	}

	const identity = await reporter.phase(
		'Reading repository identity from GitHub',
		() => resolveRepository(options.repo, lookupOptions)
	);
	const workflowSource =
		dependencies.workflowSource ?? githubWorkflowSource(lookupOptions);
	const setupRelease: PinnedReleaseSupport =
		workflowReference.pin.kind === 'tag-pattern'
			? 'unknown'
			: await reporter.phase('Reading the pinned flake workflow', async () =>
					pinnedReleaseSupport(
						await pinnedWorkflowClosesPullRequestCache(
							publishingReference,
							workflowSource
						)
					)
				);
	const discoveredRelease = await reporter.phase(
		'Reading publishing workflows from GitHub',
		() => discoveredPullRequestCacheRelease(identity, url, workflowSource)
	);
	const pinnedRelease = leastPinnedReleaseSupport([
		setupRelease,
		discoveredRelease
	]);
	const trustedWorkflow =
		trustedContributorWorkflowReference(publishingReference);
	const callerWorkflow =
		workflowReference.pin.kind === 'tag-pattern'
			? `${trustedWorkflow.slice(0, trustedWorkflow.lastIndexOf('@'))}@vX.Y.Z`
			: trustedWorkflow;
	ui.note('Reuse direction', [
		{ label: 'Pull requests', value: 'Reuse the default cache.' },
		{
			label: 'Branch runs',
			value: isTrustedContributorReuse
				? `Reuse only the merged PR cache. Call ${callerWorkflow} with pull-requests: read.`
				: 'Build outputs without PR-cache reuse.'
		}
	]);
	const defaultCache = await reporter.phase(
		'Reading default cache access',
		() => client.caches.get.inDefaultCache({})
	);
	const access = options.cacheAccessMode ?? defaultCache.access;
	const prCacheAccess = await reporter.phase(
		'Reading pull-request cache access',
		() => planPullRequestCacheAccess(client, identity, access)
	);
	const shouldGrantBuildInputs = await reporter.phase(
		'Checking server features',
		() => canGrantBuildInputs(client.buildInputs.read)
	);
	const { rules } = await reporter.phase('Reading trust rules', () =>
		client.oidcTrust.list()
	);
	const prBodyOptions = {
		repo: options.repo,
		jobWorkflowRef: publishingReference,
		readCache: access === 'private',
		readDefaultCache: defaultCache.access === 'private'
	};
	const closingPrBody = githubPrAddBody(url, identity, prBodyOptions);
	// Earlier releases of setup wrote the pull-request rule with `cache:close`.
	// Setup keeps such a rule, because a rule without the grant would conflict
	// with it and setup would offer to remove the rule that runs use.
	const prBody =
		setupRelease !== 'reads-idle-close' ||
		rules.some(
			(rule) => !rule.disabled && isRuleMatchingBody(rule, closingPrBody)
		)
			? closingPrBody
			: githubPrAddBody(url, identity, { ...prBodyOptions, closeCache: false });
	const branchBody = githubBranchAddBody(url, identity, {
		repo: options.repo,
		branch: options.branch,
		jobWorkflowRef: publishingReference,
		readCache: defaultCache.access === 'private',
		readPullRequestCaches: isTrustedContributorReuse && access === 'private',
		shouldGrantBuildInputs
	});
	// These are the default claims that setup can determine without seeing a
	// token. GitHub environments and custom subject templates can change `sub`,
	// so this classification is a preflight model rather than evidence from a
	// workflow run.
	const desiredRules: readonly DesiredTrustRule[] = [
		{
			step: 'pull-request trust rule',
			kind: 'pull-request',
			trigger: 'pull requests',
			body: prBody,
			tokenClaims: githubPullRequestClaims(url, identity, {
				...(workflowReference.pin.kind !== 'tag-pattern' && {
					workflowReference: publishingReference
				})
			})
		},
		{
			step: `${options.branch} trust rule`,
			kind: 'branch',
			trigger: `${options.branch} pushes`,
			body: branchBody,
			tokenClaims: githubBranchClaims(url, identity, {
				branch: options.branch,
				...(workflowReference.pin.kind !== 'tag-pattern' && {
					workflowReference: publishingReference
				})
			})
		}
	];
	// Setup writes no merged-close rule, but callers of `cupboard-publish.yml`
	// with `manage-pr-cache` still need one, so setup never offers to remove it.
	// `github check --fix` removes the merged-close rules that no job needs and
	// that accept only the default branch.
	const classification = classifyTrustRules(
		rules.filter((rule) => !isMergedCloseRule(rule, identity.repositoryId)),
		desiredRules
	);

	if (
		[...classification.conflicts, ...classification.uncertain].some(
			({ rule }) => rule.id === 'owner'
		)
	) {
		throw new GithubSetupOwnerRuleConflictError();
	}

	const previousWorkflowReferences = [
		...new Set(
			classification.superseded
				.map(({ rule }) => rule.claims.job_workflow_ref)
				.filter((reference) => typeof reference === 'string')
		)
	]
		.map((reference) => pinnedReference(reference))
		.filter((parsed) => parsed !== undefined)
		.toSorted((left, right) => left.reference.localeCompare(right.reference));

	if (previousWorkflowReferences.length > 0) {
		await reporter.phase(
			'Checking previous workflow references on GitHub',
			() =>
				Promise.all(
					previousWorkflowReferences.map((reference) =>
						verifyReference(reference, lookupOptions)
					)
				)
		);
	}

	const configurationPlans = prCacheAccess === undefined ? [] : [prCacheAccess];
	const drifted = configurationPlans.filter(
		({ step }) => step.outcome === 'drift'
	);

	if (drifted.length > 0) {
		const steps = [
			...configurationPlans.map(({ step }) =>
				step.outcome === 'created'
					? {
							...step,
							outcome: 'missing' as const,
							detail: 'setup would create it after the drift is resolved'
						}
					: step
			),
			...classification.uncertain.map((classified) =>
				ruleResultStep('possibly conflicting', classified, 'retained')
			),
			...classification.superseded.map((classified) =>
				ruleResultStep('superseded', classified, 'retained')
			)
		];

		reportSetupResult(reporter, steps);

		throw new GithubSetupDriftError(drifted.map(({ step }) => step.step));
	}

	if (classification.conflicts.length > 0) {
		const outcome = await ui.confirm({
			message: 'Remove all conflicting trust rules to continue?',
			detail: classification.conflicts
				.map(
					(classified) =>
						`${ruleLabel(classified)}: ${workflowReferenceDescription(
							classified.rule.claims.job_workflow_ref
						)}`
				)
				.join('\n')
		});

		if (outcome !== 'yes') {
			ui.cancelled('GitHub setup was left unchanged.');

			return;
		}
	}

	let uncertainRuleIds = new Set<string>();

	if (
		classification.uncertain.length > 0 &&
		options.yes !== true &&
		ui.interactive
	) {
		const selected = await ui.multiSelect({
			message: 'Remove trust rules that may also match the new workflow?',
			entries: classification.uncertain.map((classified) =>
				ruleMenuEntry(classified)
			),
			initialValues: []
		});

		uncertainRuleIds = new Set(selected);
	}

	const removedRuleIds = new Set([
		...classification.conflicts.map(({ rule }) => rule.id),
		...uncertainRuleIds
	]);

	const steps = await reporter.phase(
		'Converging tenant configuration',
		async () => {
			for (const plan of configurationPlans) {
				await plan.apply?.();
			}

			const extendedRules = new Map<string, OidcTrustSummary>();
			const earlierSteps: SetupStep[] = [];

			for (const earlier of classification.earlier) {
				extendedRules.set(
					earlier.rule.id,
					await client.oidcTrust.extend({
						id: earlier.rule.id,
						expected: earlier.rule,
						permittedGrants: earlier.permittedGrants
					})
				);
				earlierSteps.push({
					step: `earlier trust rule ${earlier.rule.id}`,
					outcome: 'extended',
					detail: `${earlier.triggers.join(' and ')}; added ${earlier.permittedGrants
						.flatMap((grant) => ('actions' in grant ? grant.actions : []))
						.join(', ')}`
				});
			}

			// Add the new rules before removing old ones. A partial failure must not
			// leave the repository without a matching trust rule.
			const remainingRules = rules
				.filter((rule) => !removedRuleIds.has(rule.id))
				.map((rule) => extendedRules.get(rule.id) ?? rule);
			const trustPlans = desiredRules.map((desired) =>
				planTrustRule(client, remainingRules, desired.step, desired.body)
			);

			await Promise.all(
				trustPlans
					.map((plan) => plan.apply)
					.filter((apply) => apply !== undefined)
					.map((apply) => apply())
			);

			const conflictSteps: SetupStep[] = [];

			for (const classified of classification.conflicts) {
				await client.oidcTrust.remove({ id: classified.rule.id });
				conflictSteps.push(
					ruleResultStep('conflicting', classified, 'removed')
				);
			}

			for (const classified of classification.uncertain) {
				if (!uncertainRuleIds.has(classified.rule.id)) {
					conflictSteps.push(
						ruleResultStep('possibly conflicting', classified, 'retained')
					);
					continue;
				}

				await client.oidcTrust.remove({ id: classified.rule.id });
				conflictSteps.push(
					ruleResultStep('possibly conflicting', classified, 'removed')
				);
			}

			return [
				...configurationPlans.map(({ step }) => step),
				...earlierSteps,
				...conflictSteps,
				...trustPlans.map(({ step }) => step)
			];
		}
	);
	if (workflowReference.pin.kind === 'branch') {
		steps.push({
			step: 'branch workflow trust',
			outcome: 'unchanged',
			detail: `${workflowReference.reference}; trust rules accept future edits to this branch workflow`
		});
	}
	let supersededRuleIds = new Set<string>();

	if (
		classification.superseded.length > 0 &&
		options.yes !== true &&
		ui.interactive
	) {
		const selected = await ui.multiSelect({
			message: 'Remove superseded trust rules?',
			entries: classification.superseded.map((classified) =>
				ruleMenuEntry(classified)
			),
			initialValues: []
		});

		supersededRuleIds = new Set(selected);
	}

	const removalFailures = new Map<string, unknown>();

	if (supersededRuleIds.size > 0) {
		await reporter.phase('Removing superseded trust rules', async () => {
			const ids = [...supersededRuleIds];
			const outcomes = await Promise.allSettled(
				ids.map((id) => client.oidcTrust.remove({ id }))
			);

			for (const [index, outcome] of outcomes.entries()) {
				const id = ids[index];

				if (id !== undefined && outcome.status === 'rejected') {
					removalFailures.set(id, outcome.reason);
				}
			}
		});
	}

	for (const classified of classification.superseded) {
		const { id } = classified.rule;

		if (supersededRuleIds.has(id) && !removalFailures.has(id)) {
			steps.push(ruleResultStep('superseded', classified, 'removed'));
			continue;
		}

		steps.push(
			ruleResultStep(
				'superseded',
				classified,
				'retained',
				removalFailures.has(id) ? 'the removal failed' : undefined
			)
		);
	}

	const webhookFailure = await reporter.phase(
		'Configuring the GitHub webhook',
		async () => {
			const idleLifetime = await applyPullRequestIdleLifetime(
				client,
				identity,
				pinnedRelease
			);

			if (idleLifetime !== undefined) {
				steps.push(idleLifetime);
			}

			if (options.skipWebhook === true) {
				steps.push({
					step: 'GitHub webhook',
					outcome: 'skipped',
					detail: 'pull-request caches close only through their idle lifetime'
				});

				return;
			}

			const webhook = await setUpGithubWebhook(
				identity,
				{ rotateSecret: options.rotateWebhookSecret === true },
				client,
				{
					hooks: (dependencies.githubHooks ?? defaultGithubHooks(dependencies))(
						identity.fullName
					),
					...(dependencies.delay !== undefined && {
						delay: dependencies.delay
					}),
					...(dependencies.signal !== undefined && {
						signal: dependencies.signal
					}),
					...(dependencies.pingChecks !== undefined && {
						pingChecks: dependencies.pingChecks
					})
				}
			);

			steps.push(...webhook.steps);

			return webhook.failure;
		}
	);

	reportSetupResult(reporter, steps);

	if (removalFailures.size > 0) {
		const failedIds = removalFailures
			.keys()
			.toArray()
			.toSorted((left, right) => left.localeCompare(right));

		throw new GithubSetupRemovalError(failedIds, {
			cause: classifyFailures(
				removalFailures.values().toArray(),
				genericExitCode
			).cause
		});
	}

	if (webhookFailure !== undefined) {
		throw new GithubSetupWebhookError({ cause: webhookFailure });
	}
}

function defaultGithubHooks(
	dependencies: Pick<GithubSetupDependencies, 'signal'>
): (repository: string) => GithubHooksApi {
	return (repository) =>
		githubHooksApi(repository, {
			access: 'write',
			...(dependencies.signal !== undefined && { signal: dependencies.signal })
		});
}

interface GithubCheckCommandDependencies {
	readonly inspectDiscoveredGithubCheck: typeof inspectDiscoveredGithubCheck;
	readonly runDiscoveredGithubRepair: typeof runDiscoveredGithubRepair;
	readonly githubHooks: typeof githubHooksApi;
}

const defaultCheckDependencies: GithubCheckCommandDependencies = {
	inspectDiscoveredGithubCheck,
	runDiscoveredGithubRepair,
	githubHooks: githubHooksApi
};

export function registerGithubCommands(
	program: Command,
	programOptions: ProgramOptions & Partial<GithubCheckCommandDependencies> = {}
): void {
	const checkDependencies = {
		inspectDiscoveredGithubCheck:
			programOptions.inspectDiscoveredGithubCheck ??
			defaultCheckDependencies.inspectDiscoveredGithubCheck,
		runDiscoveredGithubRepair:
			programOptions.runDiscoveredGithubRepair ??
			defaultCheckDependencies.runDiscoveredGithubRepair,
		githubHooks:
			programOptions.githubHooks ?? defaultCheckDependencies.githubHooks
	};
	const github = program
		.command('github')
		.description(
			"Set up and check a tenant for cupboard's GitHub flake publish workflow."
		);

	github
		.command('setup')
		.description(
			"Add the trust rules that cupboard's flake publish workflow needs for a GitHub repository, and configure the repository's webhook, through which the tenant closes a pull request's cache when the pull request closes."
		)
		.argument('<url>', tenantUrlArgument, parseWorkerUrl)
		.requiredOption(
			'--repo <owner/name>',
			'the GitHub repository that will publish',
			parseRepository
		)
		.option(
			'--branch <name>',
			'the branch whose runs publish to the default cache',
			'main'
		)
		.requiredOption(
			'--job-workflow-ref, --workflow-ref <owner/repo/path@ref>',
			'the workflow that the trust rules accept, as owner/repo/path@ref. The ref can be a full commit ID, the tag of a release that GitHub reports as immutable, or a tag pattern such as refs/tags/v*. An exact refs/heads/<branch> reference requires --allow-branch-workflow and accepts future workflow edits. A pattern also matches tags created later. With github check --fix, choose future tags using --trust-scope tag-pattern --tag-pattern v* instead.'
		)
		.option(
			'--allow-branch-workflow',
			'also accept an exact refs/heads/<branch> workflow reference; trust rules will accept future edits to that branch workflow'
		)
		.option(
			'-y, --yes',
			'remove conflicting trust rules without asking. Rules that only might conflict, and rules for a different workflow reference, are kept.'
		)
		.option(
			'--access-key <key>',
			'access key for reading private cache and view metadata; it does not select access mode or workflow grants (default: $CUPBOARD_ACCESS_KEY)',
			parseAccessKey
		)
		.option(
			'--trusted-contributor-reuse',
			'allow branch runs to reuse only the merged PR cache; requires the trusted workflow and pull-requests: read'
		)
		.option(
			'--access, --cache-access-mode <mode>',
			'read access for new pull-request caches: public or private (default: the tenant default cache access); does not change the default cache',
			parseCacheAccess
		)
		.option(
			'--skip-webhook',
			"do not configure the repository's GitHub webhook; pull-request caches then close only through their idle lifetime"
		)
		.option(
			'--rotate-webhook-secret',
			"move the repository's webhook key to a new secret version and update the hook; the previous URL and secret stop working"
		)
		.addHelpText(
			'after',
			[
				'',
				'Configuring the webhook needs GH_TOKEN or GITHUB_TOKEN with the repository',
				'permission "Webhooks: write". Without it, setup applies the tenant',
				'configuration, reports that the webhook was not configured and exits 77.',
				'For a private repository, giving open pull-request caches an idle',
				'lifetime also needs "Contents: read", because setup reads the',
				"repository's workflows."
			].join('\n')
		)
		.action(async (url: URL, options: GithubSetupOptions) => {
			const ui = commandUi(program, programOptions, { assumeYes: options.yes });
			const ownerCredential = cachedOwnerProvider(url, {
				signal: programOptions.signal
			});
			const rpc = tenantRpc(url, {
				credential: ownerCredential,
				signal: programOptions.signal
			});

			await runGithubSetup(
				url,
				options,
				ui,
				{
					caches: {
						get: {
							inDefaultCache: (input) => rpc.caches.get.inDefaultCache(input)
						},
						list: procedureLister((input, options) =>
							rpc.caches.list(input, options)
						).list,
						update: {
							inNamedCache: (input) => rpc.caches.update.inNamedCache(input)
						}
					},
					reuseViews: rpc.reuseViews,
					buildInputs: rpc.buildInputs,
					oidcTrust: rpc.oidcTrust,
					accessKeys: rpc.accessKeys,
					githubWebhooks: rpc.githubWebhooks
				},
				{
					...(programOptions.signal !== undefined && {
						signal: programOptions.signal
					}),
					fetchCacheInfo: cacheInfoFetcher(
						{
							...options,
							signal: programOptions.signal
						},
						{ ownerCredential }
					)
				}
			);
		});

	github
		.command('deliveries')
		.description(
			"List the tenant's GitHub webhook deliveries, newest first, with what the tenant did with each."
		)
		.argument('<url>', tenantUrlArgument, parseWorkerUrl)
		.option(
			'--repo <owner/name>',
			'list only the deliveries of this GitHub repository',
			parseRepository
		)
		.option('--json', 'print the deliveries to standard output as a JSON array')
		.action(async (url: URL, options: GithubDeliveriesOptions) => {
			const reporter = commandUi(program, programOptions).reporter();
			const rpc = tenantRpc(url, {
				credential: cachedOwnerProvider(url, {
					signal: programOptions.signal
				}),
				signal: programOptions.signal
			});

			await runGithubDeliveries(options, reporter, rpc, {
				...(programOptions.signal !== undefined && {
					signal: programOptions.signal
				})
			});
		});

	github
		.command('check')
		.description(
			"Check that the tenant will accept the publishing jobs in a GitHub repository's workflow files, and offer to repair the tenant's settings."
		)
		.argument('<url>', tenantUrlArgument, parseWorkerUrl)
		.requiredOption(
			'--repo <owner/name>',
			'the GitHub repository to check',
			parseRepository
		)
		.option(
			'--branch <name>',
			"branch to read the workflow files from (default: the repository's default branch). With --workflow-ref, the branch whose push runs publish (default: main)."
		)
		.option(
			'--job-workflow-ref, --workflow-ref <owner/repo/path@ref>',
			'check one workflow reference, as owner/repo/path@ref, without reading the workflow files. The ref can be a full commit ID, the tag of a release that GitHub reports as immutable, or an exact refs/heads/<branch> reference. Branch trust accepts future workflow edits.'
		)
		.option(
			'--fix',
			'show the tenant changes that would repair the failing jobs, and apply them after you confirm'
		)
		.option(
			'--allow-branch-workflow',
			'with --fix, also permit exact trust in branch workflow references; trust rules will accept future edits to those branch workflows'
		)
		.option('-y, --yes', 'apply the repair without the confirmation prompt')
		.addOption(
			new Option(
				'--trust-scope <scope>',
				"which cupboard workflow references the repair's new trust rules accept: exact (the references that the workflows use now) or tag-pattern (release tags that match --tag-pattern)"
			).choices(githubTrustScopes)
		)
		.option(
			'--tag-pattern <glob>',
			'release tag pattern that new trust rules accept, such as v* (without refs/tags/); github setup instead includes refs/tags/v* in --workflow-ref'
		)
		.option(
			'--root-prefix <value>',
			"the root-prefix value that the repository's workflow passes"
		)
		.option(
			'--access-key <key>',
			'access key for reading private cache and view metadata; it does not select access mode or workflow grants (default: $CUPBOARD_ACCESS_KEY)',
			parseAccessKey
		)
		.addHelpText(
			'after',
			[
				'',
				'Exits 1 if any check failed, and 69 if no check failed but at least one',
				'could not be verified. With --fix, once the repair has written a change,',
				'it exits 1 if a later step of the repair fails, even for a transient',
				'failure, or if a repaired job still fails or cannot be verified. Jobs',
				'that the repair did not change still give 1 or 69 as above.',
				'',
				'For a repository that uses the flake preset, the check also inspects',
				'its GitHub webhook, which needs GH_TOKEN or GITHUB_TOKEN with the',
				'repository permission "Webhooks: read". With --fix, it re-runs the',
				'webhook steps of github setup and asks GitHub to redeliver the failed',
				'closures of the last three days, which needs "Webhooks: write". It',
				'skips a closure whose pull request is open now; reading a pull',
				'request\'s state needs "Pull requests: read". The tenant shows webhook',
				'keys and the delivery log only to a caller with the wildcard grant;',
				'without it, the webhook check is unverified.'
			].join('\n')
		)
		.action(async (url: URL, options: GithubCheckCommandOptions) => {
			if (
				options.fix !== true &&
				(options.yes === true ||
					options.trustScope !== undefined ||
					options.tagPattern !== undefined)
			) {
				throw new GithubCheckOptionError(
					'--yes, --trust-scope and --tag-pattern require --fix.'
				);
			}

			if (options.fix !== true && options.allowBranchWorkflow === true) {
				throw new GithubCheckOptionError(
					'--allow-branch-workflow requires --fix. Read-only checks already inspect branch workflow references.'
				);
			}

			if (options.workflowRef !== undefined && options.fix === true) {
				throw new GithubCheckOptionError(
					'--fix requires workflow discovery. Omit --workflow-ref.'
				);
			}

			if (
				options.workflowRef === undefined &&
				options.rootPrefix !== undefined
			) {
				throw new GithubCheckOptionError(
					"--root-prefix requires --workflow-ref. Discovery reads each job's root prefix from its workflow inputs."
				);
			}

			const ui = commandUi(program, programOptions, {
				assumeYes: options.yes
			});
			const reporter = ui.reporter();
			const ownerCredential = cachedOwnerProvider(url, {
				signal: programOptions.signal
			});
			const rpc = tenantRpc(url, {
				credential: ownerCredential,
				signal: programOptions.signal
			});

			const client = {
				caches: {
					get: {
						inDefaultCache: (input: object) =>
							rpc.caches.get.inDefaultCache(input)
					},
					list: procedureLister((input, options) =>
						rpc.caches.list(input, options)
					).list
				},
				reuseViews: rpc.reuseViews,
				buildInputs: rpc.buildInputs,
				oidcTrust: rpc.oidcTrust
			};
			const dependencies = {
				...(programOptions.signal !== undefined && {
					signal: programOptions.signal
				}),
				canGrantBuildInputs: memoiseProbe(() =>
					canGrantBuildInputs(rpc.buildInputs.read)
				),
				fetchCacheAccess: cacheAccessFetcher({
					signal: programOptions.signal
				}),
				fetchCacheInfo: cacheInfoFetcher(
					{
						...options,
						signal: programOptions.signal
					},
					{ ownerCredential }
				)
			};

			if (options.workflowRef !== undefined) {
				await runGithubCheck(
					url,
					{
						...options,
						branch: options.branch ?? 'main',
						workflowRef: options.workflowRef
					},
					reporter,
					client,
					dependencies
				);
				return;
			}

			const result = await checkDependencies.inspectDiscoveredGithubCheck(
				url,
				{
					repo: options.repo,
					...(options.branch !== undefined && { branch: options.branch }),
					...(accessKeyFor(options) !== undefined && { hasAccessKey: true }),
					isFixRequested: options.fix === true
				},
				reporter,
				client,
				dependencies
			);

			const webhook = result.discovery.jobs.some((job) => isPresetJob(job))
				? await checkGithubWebhook(
						url,
						result.identity,
						ui,
						{
							accessKeys: rpc.accessKeys,
							githubWebhooks: rpc.githubWebhooks,
							caches: {
								list: client.caches.list,
								update: {
									inNamedCache: (input) => rpc.caches.update.inNamedCache(input)
								}
							}
						},
						{
							isFixRequested: options.fix === true,
							pinnedRelease: pullRequestCacheRelease(
								result.discovery,
								result.identity
							),
							hooks: (access) =>
								checkDependencies.githubHooks(result.identity.fullName, {
									access,
									...(programOptions.signal !== undefined && {
										signal: programOptions.signal
									})
								}),
							...(programOptions.signal !== undefined && {
								signal: programOptions.signal
							})
						}
					)
				: undefined;

			try {
				await offerDiscoveredGithubRepair(
					result,
					ui,
					options.fix === true,
					() =>
						checkDependencies.runDiscoveredGithubRepair(
							url,
							{
								...options,
								...(accessKeyFor(options) !== undefined && {
									hasAccessKey: true
								})
							},
							ui,
							client,
							dependencies,
							result
						)
				);
			} catch (error) {
				throw withWebhookFindings(error, webhook);
			}

			finishGithubWebhookCheck(webhook);
		});
}
