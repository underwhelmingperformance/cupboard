import { type CliUi } from '@cupboard/cli-ui';
import {
	type AccessKeyStatus,
	type GithubWebhookKeySlot,
	type WebhookAccessKeySummary
} from '@cupboard/protocol/access-keys';
import {
	type GithubWebhookDelivery,
	type GithubWebhookDeliveryOutcome
} from '@cupboard/protocol/github-webhooks';
import { type Reporter, type ResultRow } from '@cupboard/reporter';
import { StatusCodes } from 'http-status-codes';

import { type Delay } from '../../abort.ts';
import { isRpcForbiddenError } from '../../client/rpc-errors.ts';
import {
	GithubCheckFailedError,
	GithubCheckIncompleteError,
	GithubHookNotFoundError,
	GithubSetupWebhookError,
	GithubWebhookPermissionError
} from '../../errors.ts';
import { webhookKeyStatusDescription } from '../access-key.ts';
import { type RepositoryIdentity } from '../oidc-trust/github.ts';

import { CheckFinding, FailedCheckFinding } from './finding.ts';
import {
	GithubWebhookRoute,
	type GithubWebhookTenantClient,
	hookForKey,
	ignoredWebhookKeys,
	listWebhookKeys,
	orphanedHooks,
	repositoryWebhookKey
} from './webhook.ts';
import {
	type GithubHook,
	type GithubHookDelivery,
	githubHookEvents,
	type GithubHooksApi,
	isSuccessfulDelivery
} from './webhook-api.ts';
import {
	applyPullRequestIdleLifetime,
	type PinnedReleaseSupport,
	type PullRequestIdleLifetimeClient,
	setUpGithubWebhook,
	type WebhookSetupStep
} from './webhook-setup.ts';

const setupAdvice = 'run cupboard github setup';

export class WebhookKeyMissingFinding extends FailedCheckFinding {
	constructor() {
		super('webhook key');
	}

	detail(): string {
		return `the repository has no webhook key; ${setupAdvice}`;
	}
}

export class WebhookKeyStatusFinding extends FailedCheckFinding {
	public readonly keyId: string;
	public readonly keyStatus: Exclude<AccessKeyStatus, 'valid'>;
	constructor(keyId: string, keyStatus: Exclude<AccessKeyStatus, 'valid'>) {
		super('webhook key');
		this.keyId = keyId;
		this.keyStatus = keyStatus;
	}

	detail(): string {
		return `${this.keyId}: ${webhookKeyStatusDescription(this.keyStatus)} (${this.keyStatus}), so the tenant refuses its deliveries; fix the trust rules, or delete the key with cupboard access-key delete and ${setupAdvice}`;
	}
}

export class WebhookKeyFinding extends CheckFinding {
	readonly status = 'ok';
	public readonly keyId: string;

	constructor(keyId: string) {
		super('webhook key');
		this.keyId = keyId;
	}

	detail(): string {
		return `${this.keyId}; ${webhookKeyStatusDescription('valid')}`;
	}
}

/**
A webhook key that acts for the repository but has templates other than
`pullRequestCloseTemplate`. Setup does not adopt it, and the check does not
use it, so the finding passes the check.
*/
export class IgnoredWebhookKeyFinding extends CheckFinding {
	readonly status = 'warning';
	public readonly keyId: string;

	constructor(keyId: string) {
		super('ignored webhook key');
		this.keyId = keyId;
	}

	detail(): string {
		return `${this.keyId} acts for the repository, but its grant templates differ from the template that setup creates, so setup and this check ignore it; delete it with cupboard access-key delete if nothing uses it`;
	}
}

/**
The tenant lists the webhook keys that setup creates only to a caller whose
grants include the wildcard, because only the wildcard covers their
templates. The delivery log needs the wildcard too, so the tenant refuses it
to any other caller, and the check cannot tell whether the repository has a
webhook key.
*/
export class WebhookKeyUnverifiedFinding extends CheckFinding {
	readonly status = 'unverified';

	constructor() {
		super('webhook key');
	}

	detail(): string {
		return 'the tenant shows the webhook keys that setup creates, and the delivery log, only to a caller with the wildcard grant; run the check as a tenant administrator with the wildcard grant';
	}
}

export class GithubWebhookUnverifiedFinding extends CheckFinding {
	readonly status = 'unverified';
	public readonly isTokenSet: boolean;

	constructor(isTokenSet: boolean) {
		super('GitHub webhook');
		this.isTokenSet = isTokenSet;
	}

	detail(): string {
		const permission = 'the repository permission "Webhooks: read"';

		return this.isTokenSet
			? `GitHub refused the token; reading the hook needs ${permission}`
			: `no GitHub token is set; set GH_TOKEN or GITHUB_TOKEN to a token with ${permission}`;
	}
}

export class GithubWebhookMissingFinding extends FailedCheckFinding {
	public readonly earlierHookId?: number;
	constructor(earlierHookId?: number) {
		super('GitHub webhook');
		this.earlierHookId = earlierHookId;
	}

	detail(): string {
		return this.earlierHookId === undefined
			? `the repository has no hook with the webhook key's URL; ${setupAdvice}`
			: `hook ${String(this.earlierHookId)} has the URL of an earlier secret version, which the tenant refuses; ${setupAdvice}`;
	}
}

export class GithubWebhookConfigurationFinding extends FailedCheckFinding {
	public readonly hookId: number;
	public readonly problems: readonly string[];
	constructor(hookId: number, problems: readonly string[]) {
		super('GitHub webhook');
		this.hookId = hookId;
		this.problems = problems;
	}

	detail(): string {
		return `hook ${String(this.hookId)} ${this.problems.join(', ')}; ${setupAdvice}`;
	}
}

export class GithubWebhookFinding extends CheckFinding {
	readonly status = 'ok';
	public readonly hookId: number;

	constructor(hookId: number) {
		super('GitHub webhook');
		this.hookId = hookId;
	}

	detail(): string {
		return `hook ${String(this.hookId)}`;
	}
}

export class GithubWebhookDeliveryFinding extends CheckFinding {
	readonly status = 'ok';
	public readonly statusCode?: number;

	constructor(statusCode?: number) {
		super('GitHub webhook deliveries');
		this.statusCode = statusCode;
	}

	detail(): string {
		return this.statusCode === undefined
			? 'GitHub has not delivered an event yet'
			: `the latest delivery received HTTP ${String(this.statusCode)}`;
	}
}

export class GithubWebhookDeliveryFailedFinding extends FailedCheckFinding {
	public readonly statusCode: number;
	constructor(statusCode: number) {
		super('GitHub webhook deliveries');
		this.statusCode = statusCode;
	}

	detail(): string {
		const received = `the latest delivery received HTTP ${String(this.statusCode)}`;

		return this.statusCode === forbiddenStatus
			? `${received}, so the hook's secret does not match or is missing; ${setupAdvice}`
			: received;
	}
}

/**
A hook with the URL of a webhook key that no longer exists. Revoking the
sign-in session in which setup ran deletes the keys that setup created in
it. Setup replaces only the first orphaned hook, and only when the
repository has no hook for its webhook key; `isReplacedBySetup` says
whether setup replaces this one.
*/
export class OrphanedWebhookFinding extends FailedCheckFinding {
	public readonly hookId: number;
	public readonly keyId: string;
	public readonly isReplacedBySetup: boolean;
	constructor(hookId: number, keyId: string, isReplacedBySetup: boolean) {
		super('orphaned webhook');
		this.hookId = hookId;
		this.keyId = keyId;
		this.isReplacedBySetup = isReplacedBySetup;
	}

	detail(): string {
		const problem = `hook ${String(this.hookId)} uses webhook key ${this.keyId}, which no longer exists, so the tenant refuses its deliveries`;

		return this.isReplacedBySetup
			? `${problem}; revoking the sign-in session that created a key deletes the key; ${setupAdvice} to replace the hook`
			: `${problem}; delete the hook in GitHub, because cupboard github setup updates a different hook of the repository`;
	}
}

/**
The newest entries of the tenant's delivery log. `repair` says what repairs
a failure: `setup` for a refusal that re-running setup repairs, and
`deliveries` for a refusal whose cause the delivery log shows.
*/
export class WebhookDeliveryLogFinding extends CheckFinding {
	public readonly status: 'ok' | 'failed';
	public readonly entries: readonly string[];
	public readonly repair?: 'setup' | 'deliveries';
	public readonly isBeforeHookUpdate: boolean;
	constructor(
		status: 'ok' | 'failed',
		entries: readonly string[],
		repair?: 'setup' | 'deliveries',
		isBeforeHookUpdate = false
	) {
		super('webhook delivery log');
		this.status = status;
		this.entries = entries;
		this.repair = repair;
		this.isBeforeHookUpdate = isBeforeHookUpdate;
	}

	detail(): string {
		if (this.entries.length === 0) {
			return 'the tenant has received no deliveries for the repository';
		}

		const latest = `latest ${this.entries.join('; ')}`;

		if (this.repair === 'setup') {
			return `${latest}; ${setupAdvice}`;
		}

		if (this.repair === 'deliveries') {
			return `${latest}; see cupboard github deliveries`;
		}

		return this.isBeforeHookUpdate
			? `${latest}; GitHub has updated the hook since these deliveries`
			: latest;
	}
}

const forbiddenStatus: number = StatusCodes.FORBIDDEN;
const deliveryLogEntries = 5;
const redeliveryWindowMs = 3 * 24 * 60 * 60 * 1000;

/**
The refusals that re-running setup repairs: a hook that uses a deleted key,
or an earlier secret version of its key.
*/
const setupRepairedOutcomes: ReadonlySet<GithubWebhookDeliveryOutcome> =
	new Set(['key-absent', 'version-stale']);

/**
The refusals that setup does not repair: a hook on another repository, a
grant or trust rule that refused the closure, or a processing failure.
*/
const otherRefusalOutcomes: ReadonlySet<GithubWebhookDeliveryOutcome> = new Set(
	['repository-mismatch', 'grant-refused', 'rule-refused', 'failed']
);

/**
The tenant procedures that `github check` calls. The check never calls
`githubWebhooks.configure`, which returns the hook's secret.
*/
export interface GithubWebhookCheckClient {
	readonly accessKeys: GithubWebhookTenantClient['accessKeys'];
	readonly githubWebhooks: Pick<
		GithubWebhookTenantClient['githubWebhooks'],
		'deliveries'
	>;
}

export interface GithubWebhookCheckDependencies {
	readonly hooks: GithubHooksApi;
}

export interface GithubWebhookCheckResult {
	readonly findings: readonly CheckFinding[];
}

function keyFinding(key: WebhookAccessKeySummary | undefined): CheckFinding {
	if (key === undefined) {
		return new WebhookKeyMissingFinding();
	}

	if (key.status !== 'valid') {
		return new WebhookKeyStatusFinding(key.id, key.status);
	}

	return new WebhookKeyFinding(key.id);
}

function hookProblems(hook: GithubHook): string[] {
	const missingEvents = githubHookEvents.filter(
		(event) => !hook.events.includes(event)
	);

	return [
		...(hook.active ? [] : ['is inactive']),
		...(missingEvents.length === 0
			? []
			: [`does not subscribe to ${missingEvents.join(' and ')}`]),
		...(hook.config.contentType === 'json' ? [] : ['does not send JSON']),
		...(hook.config.insecureSsl === '0' ? [] : ['does not verify TLS'])
	];
}

function deliveryFinding(
	deliveries: readonly GithubHookDelivery[]
): CheckFinding {
	const [latest] = deliveries;

	if (latest === undefined) {
		return new GithubWebhookDeliveryFinding();
	}

	if (!isSuccessfulDelivery(latest.statusCode)) {
		return new GithubWebhookDeliveryFailedFinding(latest.statusCode);
	}

	return new GithubWebhookDeliveryFinding(latest.statusCode);
}

/**
The hook findings, and the hook that has the key's current URL when there is
one.
*/
interface GithubFindings {
	readonly findings: CheckFinding[];
	readonly hook?: GithubHook;
}

/**
Reports the orphaned hooks of the route and marks the hook that setup would
replace. Without a key, setup creates a key that no hook uses yet, so setup
replaces the first orphaned hook.
*/
function orphanFindings(
	listed: readonly GithubHook[],
	route: GithubWebhookRoute,
	key: WebhookAccessKeySummary | undefined,
	keys: readonly WebhookAccessKeySummary[]
): OrphanedWebhookFinding[] {
	const orphans = orphanedHooks(listed, route, keys);
	const match =
		key === undefined
			? orphans.at(0)
			: hookForKey(listed, key.hookUrl, key, keys);
	const replacedId = match?.kind === 'orphaned' ? match.hook.id : undefined;

	return orphans.map(
		({ hook, keyId }) =>
			new OrphanedWebhookFinding(hook.id, keyId, hook.id === replacedId)
	);
}

async function githubFindings(
	key: WebhookAccessKeySummary | undefined,
	route: GithubWebhookRoute,
	keys: readonly WebhookAccessKeySummary[],
	hooks: GithubHooksApi
): Promise<GithubFindings> {
	let listed: GithubHook[];

	try {
		listed = await hooks.list();
	} catch (error) {
		if (error instanceof GithubWebhookPermissionError) {
			return {
				findings: [new GithubWebhookUnverifiedFinding(error.isTokenSet)]
			};
		}

		throw error;
	}

	const orphans = orphanFindings(listed, route, key, keys);

	if (key === undefined) {
		return { findings: orphans };
	}

	const hook = listed.find((candidate) => candidate.config.url === key.hookUrl);

	if (hook === undefined) {
		const earlier = listed.find(
			(candidate) => route.keyIdOf(candidate.config.url) === key.id
		);

		return {
			findings: [...orphans, new GithubWebhookMissingFinding(earlier?.id)]
		};
	}

	let deliveries: GithubHookDelivery[];

	try {
		deliveries = await hooks.deliveries(hook.id);
	} catch (error) {
		if (error instanceof GithubHookNotFoundError) {
			return { findings: [...orphans, new GithubWebhookMissingFinding()] };
		}

		throw error;
	}

	const problems = hookProblems(hook);

	return {
		findings: [
			...orphans,
			problems.length === 0
				? new GithubWebhookFinding(hook.id)
				: new GithubWebhookConfigurationFinding(hook.id, problems),
			deliveryFinding(deliveries)
		],
		hook
	};
}

function deliveryLogEntry(
	delivery: GithubWebhookDelivery,
	currentSlot: GithubWebhookKeySlot | undefined
): string {
	const subject =
		delivery.pullRequest === undefined
			? 'hook deletion'
			: `PR ${String(delivery.pullRequest)}`;
	const slot =
		currentSlot === undefined || delivery.keySlot === currentSlot
			? ''
			: ' with the previous deployment key';

	return `${subject} ${delivery.outcome}${slot}`;
}

/**
Reports the newest entries of the delivery log. Only the newest entry
decides the result, and only when the tenant received it after GitHub last
updated the hook. Setup updates the hook on every run, so an older entry
shows a configuration that setup has since replaced. Without the
hook's update time, the newest entry decides.
*/
function deliveryLogFinding(
	deliveries: readonly GithubWebhookDelivery[],
	currentSlot: GithubWebhookKeySlot | undefined,
	hookUpdatedAt: string | undefined
): WebhookDeliveryLogFinding {
	const entries = deliveries.map((delivery) =>
		deliveryLogEntry(delivery, currentSlot)
	);
	const [latest] = deliveries;

	if (latest === undefined) {
		return new WebhookDeliveryLogFinding('ok', entries);
	}

	if (
		hookUpdatedAt !== undefined &&
		Date.parse(latest.receivedAt) < Date.parse(hookUpdatedAt)
	) {
		return new WebhookDeliveryLogFinding('ok', entries, undefined, true);
	}

	if (
		setupRepairedOutcomes.has(latest.outcome) ||
		(currentSlot !== undefined && latest.keySlot !== currentSlot)
	) {
		return new WebhookDeliveryLogFinding('failed', entries, 'setup');
	}

	if (otherRefusalOutcomes.has(latest.outcome)) {
		return new WebhookDeliveryLogFinding('failed', entries, 'deliveries');
	}

	return new WebhookDeliveryLogFinding('ok', entries);
}

/**
The tenant's webhook keys and the repository's newest delivery log entries,
or undefined when the tenant refuses to list either of them.
*/
async function tenantWebhookState(
	identity: RepositoryIdentity,
	client: GithubWebhookCheckClient
): Promise<
	| {
			readonly keys: WebhookAccessKeySummary[];
			readonly log: readonly GithubWebhookDelivery[];
	  }
	| undefined
> {
	try {
		const keys = await listWebhookKeys(client);
		const { deliveries } = await client.githubWebhooks.deliveries.list({
			repositoryId: String(identity.repositoryId),
			limit: deliveryLogEntries
		});

		return { keys, log: deliveries };
	} catch (error) {
		if (isRpcForbiddenError(error)) {
			return undefined;
		}

		throw error;
	}
}

async function webhookFindings(
	tenantUrl: URL,
	identity: RepositoryIdentity,
	client: GithubWebhookCheckClient,
	dependencies: GithubWebhookCheckDependencies
): Promise<CheckFinding[]> {
	const state = await tenantWebhookState(identity, client);

	if (state === undefined) {
		return [new WebhookKeyUnverifiedFinding()];
	}

	const { keys, log } = state;
	const key = repositoryWebhookKey(keys, identity.repositoryId);
	const route =
		(key === undefined
			? undefined
			: GithubWebhookRoute.ofHookUrl(key.hookUrl)) ??
		GithubWebhookRoute.ofTenantUrl(tenantUrl);
	const github = await githubFindings(key, route, keys, dependencies.hooks);

	return [
		keyFinding(key),
		...ignoredWebhookKeys(keys, identity.repositoryId).map(
			(ignored) => new IgnoredWebhookKeyFinding(ignored.id)
		),
		...github.findings,
		deliveryLogFinding(log, key?.keySlot, github.hook?.updatedAt)
	];
}

/**
Checks the repository's webhook: its webhook key and the key's status, the
hook on GitHub and its latest delivery, hooks of deleted keys, and the
newest entries of the tenant's delivery log. Without the wildcard grant, the
webhook check is unverified.

The key's status comes from the tenant, which checks the key's grant with
the same function that it uses for every delivery.
*/
export async function inspectGithubWebhook(
	tenantUrl: URL,
	identity: RepositoryIdentity,
	reporter: Reporter,
	client: GithubWebhookCheckClient,
	dependencies: GithubWebhookCheckDependencies
): Promise<GithubWebhookCheckResult> {
	const findings = await reporter.phase('Checking the GitHub webhook', () =>
		webhookFindings(tenantUrl, identity, client, dependencies)
	);
	const rows: ResultRow[] = findings.map((finding) => ({
		label: finding.check,
		value: finding.render()
	}));

	reporter.result({
		kind: 'github-check-webhook',
		title: 'GitHub webhook',
		data: { findings },
		rows
	});

	return { findings };
}

function isRepairedBySetup(finding: CheckFinding): boolean {
	if (finding instanceof WebhookKeyStatusFinding) {
		return false;
	}

	if (finding instanceof OrphanedWebhookFinding) {
		return finding.isReplacedBySetup;
	}

	if (finding instanceof WebhookDeliveryLogFinding) {
		return finding.repair === 'setup';
	}

	return true;
}

/**
Whether `github check --fix` can repair a webhook finding: a failure that
re-running setup repairs. Setup repairs neither a key that the trust rules
no longer allow, an orphaned hook that setup does not replace, nor a refusal
that setup does not repair.
*/
export function isWebhookRepairOffered(
	result: GithubWebhookCheckResult
): boolean {
	return result.findings.some(
		(finding) => finding.status === 'failed' && isRepairedBySetup(finding)
	);
}

export interface GithubWebhookRepairDependencies {
	readonly hooks: GithubHooksApi;
	readonly pinnedRelease: PinnedReleaseSupport;
	readonly now?: () => Date;
	readonly delay?: Delay;
	readonly signal?: AbortSignal;
	readonly pingChecks?: number;
}

/**
The failed closures of a hook from the last three days, which GitHub can
still redeliver. A delivery is skipped when a later attempt with the same
`guid` succeeded.
*/
function redeliverableDeliveries(
	deliveries: readonly GithubHookDelivery[],
	since: Date
): GithubHookDelivery[] {
	const succeeded = new Set(
		deliveries
			.filter((delivery) => isSuccessfulDelivery(delivery.statusCode))
			.map((delivery) => delivery.guid)
	);
	const seen = new Set<string>();

	return deliveries.filter((delivery) => {
		if (
			delivery.event !== 'pull_request' ||
			delivery.action !== 'closed' ||
			new Date(delivery.deliveredAt) < since ||
			succeeded.has(delivery.guid) ||
			seen.has(delivery.guid)
		) {
			return false;
		}

		seen.add(delivery.guid);

		return true;
	});
}

/**
Repairs the repository's webhook for `github check --fix`. After the user
confirms, it runs the webhook steps of `github setup` and asks GitHub to
redeliver the hook's failed closures from the last three days, except for
pull requests that are open now. The GitHub requests need the repository
permission "Webhooks: write", and reading a pull request's state needs
"Pull requests: read".
*/
export async function repairGithubWebhook(
	identity: RepositoryIdentity,
	ui: CliUi,
	client: GithubWebhookTenantClient & PullRequestIdleLifetimeClient,
	dependencies: GithubWebhookRepairDependencies
): Promise<void> {
	const outcome = await ui.confirm({
		message: `Re-run the webhook steps of github setup for ${identity.fullName}?`,
		detail:
			"Setup updates the repository's hook with the webhook key's URL and secret, and GitHub redelivers the hook's failed pull-request closures from the last three days, except for pull requests that are open now."
	});

	if (outcome !== 'yes') {
		ui.cancelled('The GitHub webhook was left unchanged.');
		return;
	}

	const reporter = ui.reporter();
	const { steps, failure } = await reporter.phase(
		'Repairing the GitHub webhook',
		async () => {
			const idleLifetime = await applyPullRequestIdleLifetime(
				client,
				identity,
				dependencies.pinnedRelease
			);
			const webhook = await setUpGithubWebhook(
				identity,
				{},
				client,
				dependencies
			);
			const repaired: WebhookSetupStep[] = [
				...(idleLifetime === undefined ? [] : [idleLifetime]),
				...webhook.steps
			];

			if (webhook.failure !== undefined) {
				return { steps: repaired, failure: webhook.failure };
			}

			return {
				steps: [...repaired, await redeliver(identity, client, dependencies)]
			};
		}
	);

	reporter.result({
		kind: 'github-webhook-repair',
		title: 'GitHub webhook repair',
		data: { steps },
		rows: steps.map((step) => ({
			label: step.step,
			value:
				step.detail === undefined
					? step.outcome
					: `${step.outcome}: ${step.detail}`
		}))
	});

	if (failure !== undefined) {
		throw new GithubSetupWebhookError({ cause: failure });
	}
}

/**
Why the repair did not redeliver a closure: the pull request is open now, or
GitHub did not show its state.
*/
interface SkippedRedelivery {
	readonly pullRequest: number | undefined;
	readonly reason: 'open' | 'unknown';
}

function skippedRedeliveryText(skipped: SkippedRedelivery): string {
	const subject =
		skipped.pullRequest === undefined
			? 'a closure without a pull request number'
			: `PR ${String(skipped.pullRequest)}`;

	return skipped.reason === 'open'
		? `skipped ${subject}, which is open now`
		: `skipped ${subject} because GitHub did not show its state; the token needs the repository permission "Pull requests: read"`;
}

async function redeliver(
	identity: RepositoryIdentity,
	client: GithubWebhookTenantClient,
	dependencies: GithubWebhookRepairDependencies
): Promise<WebhookSetupStep> {
	const step = 'failed deliveries';
	const keys = await listWebhookKeys(client);
	const hookId = repositoryWebhookKey(keys, identity.repositoryId)?.actor
		.hookId;

	if (hookId === undefined) {
		return { step, outcome: 'unchanged' };
	}

	try {
		return await redeliverClosures(Number(hookId), dependencies);
	} catch (error) {
		if (error instanceof GithubHookNotFoundError) {
			return {
				step,
				outcome: 'skipped',
				detail: `hook ${hookId} no longer exists`
			};
		}

		throw error;
	}
}

async function redeliverClosures(
	hookId: number,
	dependencies: GithubWebhookRepairDependencies
): Promise<WebhookSetupStep> {
	const step = 'failed deliveries';
	const { hooks } = dependencies;
	const now = (dependencies.now ?? (() => new Date()))();
	const since = new Date(now.getTime() - redeliveryWindowMs);
	const failed = redeliverableDeliveries(
		await hooks.deliveries(hookId, { since }),
		since
	);
	const skipped: SkippedRedelivery[] = [];
	let redelivered = 0;

	for (const delivery of failed) {
		const pullRequest = await hooks.deliveredPullRequest(hookId, delivery.id);
		const state =
			pullRequest === undefined
				? 'unknown'
				: await hooks.pullRequestState(pullRequest);

		if (state !== 'closed') {
			skipped.push({ pullRequest, reason: state });
			continue;
		}

		await hooks.redeliver(hookId, delivery.id);
		redelivered += 1;
	}

	if (failed.length === 0) {
		return { step, outcome: 'unchanged' };
	}

	const detail = [
		...(redelivered === 0
			? []
			: [
					`GitHub redelivers ${String(redelivered)} pull_request ${redelivered === 1 ? 'delivery' : 'deliveries'}`
				]),
		...skipped.map((entry) => skippedRedeliveryText(entry))
	].join('; ');

	return {
		step,
		outcome: redelivered === 0 ? 'skipped' : 'updated',
		detail
	};
}

export interface GithubWebhookCheckRun {
	readonly isFixRequested: boolean;
	/**
	Returns the GitHub requests for the repository. `write` is the access
	that a repair needs, and `read` is the access that the check needs.
	*/
	readonly hooks: (access: 'read' | 'write') => GithubHooksApi;
	/**
	Whether every release that the repository's pull-request cache jobs pin
	can read idle lifetimes. The repair sets idle lifetimes only when they
	all can.
	*/
	readonly pinnedRelease: PinnedReleaseSupport;
	readonly now?: () => Date;
	readonly delay?: Delay;
	readonly signal?: AbortSignal;
}

/**
Checks the repository's webhook and, with `--fix`, repairs it and checks it
again. Returns the findings of the last check.
*/
export async function checkGithubWebhook(
	tenantUrl: URL,
	identity: RepositoryIdentity,
	ui: CliUi,
	client: GithubWebhookTenantClient & PullRequestIdleLifetimeClient,
	run: GithubWebhookCheckRun
): Promise<GithubWebhookCheckResult> {
	const reporter = ui.reporter();
	const result = await inspectGithubWebhook(
		tenantUrl,
		identity,
		reporter,
		client,
		{ hooks: run.hooks('read') }
	);

	if (!run.isFixRequested || !isWebhookRepairOffered(result)) {
		return result;
	}

	await repairGithubWebhook(identity, ui, client, {
		hooks: run.hooks('write'),
		pinnedRelease: run.pinnedRelease,
		...(run.now !== undefined && { now: run.now }),
		...(run.delay !== undefined && { delay: run.delay }),
		...(run.signal !== undefined && { signal: run.signal })
	});

	return inspectGithubWebhook(tenantUrl, identity, reporter, client, {
		hooks: run.hooks('read')
	});
}

function checksWith(
	result: GithubWebhookCheckResult | undefined,
	status: 'failed' | 'unverified'
): string[] {
	return (result?.findings ?? [])
		.filter((finding) => finding.status === status)
		.map((finding) => finding.check);
}

/**
Combines the error that the publishing-job check threw with the webhook
findings. A webhook failure turns an incomplete check into a failed one, and
the error keeps the checks that could not be verified. Any other error is
returned unchanged.
*/
export function withWebhookFindings(
	error: unknown,
	result: GithubWebhookCheckResult | undefined
): unknown {
	const failed = checksWith(result, 'failed');
	const unverified = checksWith(result, 'unverified');

	if (error instanceof GithubCheckFailedError) {
		return new GithubCheckFailedError(
			[...error.checks, ...failed],
			[...error.unverified, ...unverified]
		);
	}

	if (!(error instanceof GithubCheckIncompleteError)) {
		return error;
	}

	if (failed.length > 0) {
		return new GithubCheckFailedError(failed, [...error.checks, ...unverified]);
	}

	return new GithubCheckIncompleteError([...error.checks, ...unverified]);
}

/**
Throws `GithubCheckFailedError` when a webhook check failed, and
`GithubCheckIncompleteError` when one could not be verified.
*/
export function finishGithubWebhookCheck(
	result: GithubWebhookCheckResult | undefined
): void {
	const failed = checksWith(result, 'failed');
	const unverified = checksWith(result, 'unverified');

	if (failed.length > 0) {
		throw new GithubCheckFailedError(failed, unverified);
	}

	if (unverified.length > 0) {
		throw new GithubCheckIncompleteError(unverified);
	}
}
