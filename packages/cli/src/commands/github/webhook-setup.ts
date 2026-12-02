import {
	type CacheName,
	type CacheScope,
	type IdleCloseSeconds,
	idleCloseSecondsSchema
} from '@cupboard/nix-store/scalars';
import { type WebhookAccessKeySummary } from '@cupboard/protocol/access-keys';
import { type CacheUpdateBody } from '@cupboard/protocol/caches';
import { type GithubWebhookConfiguration } from '@cupboard/protocol/github-webhooks';
import { filterProgressively } from '@cupboard/shared/collections';

import { type Delay, delayMs, isAbortError } from '../../abort.ts';
import {
	type CacheLister,
	cachePages,
	listingLimits
} from '../../client/listings.ts';
import { isRpcCacheClosedError } from '../../client/rpc-errors.ts';
import {
	GithubWebhookPermissionError,
	GithubWebhookPingFailedError,
	WebhookKeyResponseError
} from '../../errors.ts';
import {
	GithubPermissionError,
	type RepositoryIdentity
} from '../oidc-trust/github.ts';

import { pullRequestCachePrefix } from './convention.ts';
import {
	discoverPublishingJobs,
	WorkflowBranchNotFoundError,
	type WorkflowDiscovery,
	WorkflowDiscoveryError,
	type WorkflowSource
} from './discovery.ts';
import { isPullRequestCacheManaged } from './pull-request-lifecycle.ts';
import {
	type GithubWebhookTenantClient,
	hookForKey,
	listWebhookKeys,
	pullRequestCloseTemplate,
	repositoryWebhookKey
} from './webhook.ts';
import {
	type GithubHook,
	type GithubHooksApi,
	isSuccessfulDelivery
} from './webhook-api.ts';

/**
The idle lifetime that setup gives the repository's pull-request caches: 14
days. A cache closes once no root has been written to it for this long, so a
pull request whose closure the webhook missed still has its cache closed.
*/
export const pullRequestIdleCloseSeconds: IdleCloseSeconds =
	idleCloseSecondsSchema.parse(14 * 24 * 60 * 60);

export interface WebhookSetupStep {
	readonly step: string;
	readonly outcome:
		| 'created'
		| 'updated'
		| 'unchanged'
		| 'rotated'
		| 'verified'
		| 'unverified'
		| 'failed'
		| 'not configured'
		| 'skipped';
	readonly detail?: string;
}

interface PullRequestCacheEntry {
	readonly scope: CacheScope;
	readonly idleClose?: { readonly seconds: number };
	readonly retirementStartedAt?: string;
}

export interface PullRequestIdleLifetimeClient {
	readonly caches: CacheLister<PullRequestCacheEntry> & {
		readonly update: {
			inNamedCache(
				input: { readonly cacheName: CacheName } & CacheUpdateBody
			): Promise<unknown>;
		};
	};
}

/**
Whether the CLI of the release that the repository's workflows pin can read
a cache summary with `idleClose`. An earlier CLI refuses such a summary, so
its publishing runs fail once their pull-request cache has an idle lifetime.
The first release that reads `idleClose` is also the first release whose
flake workflow has no `close-cache` job.

`unknown` means that setup cannot tell which release runs.
`workflows-refused` means that GitHub refused to show the repository's
workflows, and `workflows-unreadable` means that discovery could not read or
model some of them.
*/
export type PinnedReleaseSupport =
	| 'reads-idle-close'
	| 'earlier-release'
	| 'unknown'
	| 'workflows-refused'
	| 'workflows-unreadable';

/**
The support of a release whose flake workflow has (`true`) or lacks
(`false`) the `close-cache` job, or `unknown` when the workflow is unread.
*/
export function pinnedReleaseSupport(
	closesPullRequestCache: boolean | undefined
): PinnedReleaseSupport {
	if (closesPullRequestCache === undefined) {
		return 'unknown';
	}

	return closesPullRequestCache ? 'earlier-release' : 'reads-idle-close';
}

/**
The order in which a support decides {@link leastPinnedReleaseSupport}. An
earlier release comes first, because that release is known to fail. The
other supports describe what setup could not read.
*/
const leastSupportOrder: readonly PinnedReleaseSupport[] = [
	'earlier-release',
	'workflows-refused',
	'workflows-unreadable',
	'unknown'
];

/**
The least support among `supports`, or `reads-idle-close` when every release
can read idle lifetimes.
*/
export function leastPinnedReleaseSupport(
	supports: Iterable<PinnedReleaseSupport>
): PinnedReleaseSupport {
	const found = new Set(supports);

	return (
		leastSupportOrder.find((support) => found.has(support)) ??
		'reads-idle-close'
	);
}

/**
Whether every release that the repository's jobs pin can read idle lifetimes.
Only the jobs that manage a pull-request cache matter: preset flake jobs and
installable jobs with `manage-pr-cache`. The flake workflow of each job's
release decides, because a `close-cache` job marks an earlier release. A
discovery with unverified jobs gives `workflows-unreadable`, because one of
those jobs could use the repository's pull-request caches.
*/
export function pullRequestCacheRelease(
	discovery: Pick<WorkflowDiscovery, 'jobs' | 'unverified'>,
	identity: RepositoryIdentity
): PinnedReleaseSupport {
	const unverified: PinnedReleaseSupport[] =
		discovery.unverified.length > 0 ? ['workflows-unreadable'] : [];

	return leastPinnedReleaseSupport([
		...discovery.jobs
			.filter((job) => isPullRequestCacheManaged(job, identity))
			.map((job) =>
				pinnedReleaseSupport(
					job.kind === 'flake'
						? job.doesClosePullRequestCache
						: job.releaseHasCloseCacheJob
				)
			),
		...unverified
	]);
}

/**
Discovers the jobs on the repository's default branch as `github check` does,
and returns {@link pullRequestCacheRelease} for them. GitHub answers a branch
lookup of a private repository with 403 or 404 when the token lacks
"Contents: read", so either answer gives `workflows-refused`. Any other
discovery failure gives `workflows-unreadable`.
*/
export async function discoveredPullRequestCacheRelease(
	identity: RepositoryIdentity,
	tenant: URL,
	source: WorkflowSource
): Promise<PinnedReleaseSupport> {
	try {
		const discovery = await discoverPublishingJobs(
			identity.fullName,
			identity.defaultBranch,
			tenant,
			source
		);

		return pullRequestCacheRelease(discovery, identity);
	} catch (error) {
		if (
			error instanceof GithubPermissionError ||
			error instanceof WorkflowBranchNotFoundError
		) {
			return 'workflows-refused';
		}

		if (error instanceof WorkflowDiscoveryError) {
			return 'workflows-unreadable';
		}

		throw error;
	}
}

const idleLifetimeStep = 'pull-request cache idle lifetime';

const skippedIdleLifetimeDetails: Readonly<
	Record<Exclude<PinnedReleaseSupport, 'reads-idle-close'>, string>
> = {
	'earlier-release':
		'a workflow that uses pull-request caches pins a release that cannot read idle lifetimes; update the workflow, then run cupboard github setup again',
	unknown:
		'setup cannot tell which release runs in each workflow that uses pull-request caches; pin each workflow to an exact release, then run cupboard github setup again',
	'workflows-refused':
		'GitHub refused to show the repository\'s workflows; set GH_TOKEN or GITHUB_TOKEN to a token with the repository permission "Contents: read", then run cupboard github setup again',
	'workflows-unreadable':
		"setup could not read some of the repository's workflows; run cupboard github check to see them, then run cupboard github setup again"
};

/**
Gives each open pull-request cache of the repository the 14-day idle
lifetime, and replaces a different lifetime. It skips every cache, and
returns a skipped step, unless every release that uses the repository's
pull-request caches can read idle lifetimes.
A closed cache has `retirementStartedAt`, and the server refuses to update
it, so a cache that closes after the listing is skipped too. Returns no step
when no cache changed.
*/
export async function applyPullRequestIdleLifetime(
	client: PullRequestIdleLifetimeClient,
	identity: RepositoryIdentity,
	support: PinnedReleaseSupport
): Promise<WebhookSetupStep | undefined> {
	if (support !== 'reads-idle-close') {
		return {
			step: idleLifetimeStep,
			outcome: 'skipped',
			detail: skippedIdleLifetimeDetails[support]
		};
	}

	const prefix = pullRequestCachePrefix(identity.repositoryId);
	const pending = await filterProgressively(
		await cachePages(client.caches, prefix),
		(cache) =>
			cache.scope.kind === 'named' &&
			cache.scope.name.startsWith(prefix) &&
			cache.retirementStartedAt === undefined &&
			cache.idleClose?.seconds !== pullRequestIdleCloseSeconds,
		listingLimits('The pull-request cache listing')
	);
	const names = pending.flatMap((cache) =>
		cache.scope.kind === 'named' ? cache.scope.name : []
	);
	const updated: CacheName[] = [];

	for (const cacheName of names) {
		const set = await setIdleLifetime(client, cacheName);

		if (set !== undefined) {
			updated.push(set);
		}
	}

	if (updated.length === 0) {
		return undefined;
	}

	return {
		step: idleLifetimeStep,
		outcome: 'updated',
		detail: `14 days on ${updated.join(', ')}`
	};
}

/**
Sets the idle lifetime of one cache and returns its name, or undefined when
the server reports that the cache is closed.
*/
async function setIdleLifetime(
	client: PullRequestIdleLifetimeClient,
	cacheName: CacheName
): Promise<CacheName | undefined> {
	try {
		await client.caches.update.inNamedCache({
			cacheName,
			kind: 'set-idle-close',
			seconds: pullRequestIdleCloseSeconds
		});

		return cacheName;
	} catch (error) {
		if (isRpcCacheClosedError(error)) {
			return undefined;
		}

		throw error;
	}
}

/**
How many times setup reads a hook's deliveries after pinging it, and the
delay before each read.
*/
export const defaultPingChecks = 5;
export const pingCheckIntervalMs = 2000;

export interface GithubWebhookSetupDependencies {
	readonly hooks: GithubHooksApi;
	readonly delay?: Delay;
	readonly signal?: AbortSignal;
	readonly pingChecks?: number;
}

export interface GithubWebhookSetupOptions {
	readonly rotateSecret?: boolean;
}

/**
The steps that the webhook setup completed, and the error that stopped it,
if one did. The caller reports the steps before it throws the error.
*/
export interface GithubWebhookSetupResult {
	readonly steps: readonly WebhookSetupStep[];
	readonly failure?: unknown;
}

/**
Configures the repository's webhook. It lists the repository's hooks, finds
or creates the repository's webhook key, asks the tenant for the hook's URL
and secret, creates or updates the hook on GitHub, records the hook's id on
the key, and pings the hook to prove the URL and secret. It never reports
the secret.
*/
export async function setUpGithubWebhook(
	identity: RepositoryIdentity,
	options: GithubWebhookSetupOptions,
	client: GithubWebhookTenantClient,
	dependencies: GithubWebhookSetupDependencies
): Promise<GithubWebhookSetupResult> {
	const steps: WebhookSetupStep[] = [];

	try {
		await configureWebhook(identity, options, client, dependencies, steps);

		return { steps };
	} catch (error) {
		if (isAbortError(error)) {
			throw error;
		}

		return { steps: [...steps, failureStep(error)], failure: error };
	}
}

function failureStep(error: unknown): WebhookSetupStep {
	if (error instanceof GithubWebhookPingFailedError) {
		return {
			step: 'GitHub webhook delivery',
			outcome: 'failed',
			detail: `the ping received HTTP ${String(error.status)}`
		};
	}

	if (!(error instanceof GithubWebhookPermissionError)) {
		return {
			step: 'GitHub webhook',
			outcome: 'not configured',
			detail: 'see the error below'
		};
	}

	const permission = `the repository permission "Webhooks: ${error.access}"`;

	return {
		step: 'GitHub webhook',
		outcome: 'not configured',
		detail: error.isTokenSet
			? `GitHub refused the token; it needs ${permission}`
			: `no GitHub token is set; set GH_TOKEN or GITHUB_TOKEN to a token with ${permission}`
	};
}

async function configureWebhook(
	identity: RepositoryIdentity,
	options: GithubWebhookSetupOptions,
	client: GithubWebhookTenantClient,
	dependencies: GithubWebhookSetupDependencies,
	steps: WebhookSetupStep[]
): Promise<void> {
	// Setup lists the hooks before it changes the tenant, so a missing token,
	// or one that cannot read hooks, stops setup before it creates or rotates
	// a key.
	const hooks = await dependencies.hooks.list();
	const keys = await listWebhookKeys(client);
	const existing = repositoryWebhookKey(keys, identity.repositoryId);
	const key = existing ?? (await createWebhookKey(client, identity));

	if (existing !== undefined && options.rotateSecret === true) {
		await rewriteHookBeforeRotation(
			existing,
			hooks,
			keys,
			client,
			dependencies
		);
	}

	const configuration = await client.githubWebhooks.configure({
		id: key.id,
		...(options.rotateSecret === true && { rotate: true })
	});

	steps.push(keyStep(key, existing === undefined, options, configuration));

	const match = hookForKey(hooks, configuration.url, key, keys);
	const hook =
		match === undefined
			? await dependencies.hooks.create(configuration)
			: await dependencies.hooks.update(match.hook.id, configuration);

	steps.push({
		step: 'GitHub webhook',
		outcome: match === undefined ? 'created' : 'updated',
		detail: [
			`hook ${String(hook.id)}`,
			configuration.url,
			...(match?.kind === 'orphaned'
				? [`replaced the hook of deleted webhook key ${match.keyId}`]
				: [])
		].join('; ')
	});

	if (key.actor.hookId !== String(hook.id)) {
		await client.githubWebhooks.configure({
			id: key.id,
			hookId: String(hook.id)
		});
	}

	steps.push(await verifyHook(hook, dependencies));
}

/**
Writes the key's current URL and secret to the key's hook, if the repository
has one. A rotation makes the current URL stop verifying. GitHub lets a token
with only "Webhooks: read" list and ping hooks, so a successful listing does
not show that setup can update the hook after the rotation. This update needs
"Webhooks: write", so a token without it stops setup before the rotation, and
the hook keeps a URL and secret that verify.
*/
async function rewriteHookBeforeRotation(
	key: WebhookAccessKeySummary,
	hooks: readonly GithubHook[],
	keys: readonly WebhookAccessKeySummary[],
	client: GithubWebhookTenantClient,
	dependencies: GithubWebhookSetupDependencies
): Promise<void> {
	const match = hookForKey(hooks, key.hookUrl, key, keys);

	if (match === undefined) {
		return;
	}

	const current = await client.githubWebhooks.configure({ id: key.id });

	await dependencies.hooks.update(match.hook.id, current);
}

async function createWebhookKey(
	client: GithubWebhookTenantClient,
	identity: RepositoryIdentity
): Promise<WebhookAccessKeySummary> {
	const created = await client.accessKeys.create({
		kind: 'webhook',
		actor: {
			kind: 'github-repository-webhook',
			repositoryId: String(identity.repositoryId)
		},
		grantTemplates: [pullRequestCloseTemplate(identity.repositoryId)]
	});

	if (!('kind' in created)) {
		throw new WebhookKeyResponseError();
	}

	return created;
}

function keyStep(
	key: WebhookAccessKeySummary,
	isCreated: boolean,
	options: GithubWebhookSetupOptions,
	configuration: GithubWebhookConfiguration
): WebhookSetupStep {
	const detail = `${key.id}; secret version ${String(configuration.secretVersion)}`;

	if (isCreated) {
		return { step: 'webhook key', outcome: 'created', detail };
	}

	return {
		step: 'webhook key',
		outcome: options.rotateSecret === true ? 'rotated' : 'unchanged',
		detail
	};
}

/**
Pings the hook and reads the ping's entry from the hook's deliveries. The
ping is the newest `ping` delivery that the listing before the ping did not
contain.
*/
async function verifyHook(
	hook: GithubHook,
	dependencies: GithubWebhookSetupDependencies
): Promise<WebhookSetupStep> {
	const step = 'GitHub webhook delivery';
	const before = await dependencies.hooks.deliveries(hook.id);
	const earlier = new Set(before.map((delivery) => delivery.id));

	await dependencies.hooks.ping(hook.id);

	const checks = dependencies.pingChecks ?? defaultPingChecks;

	for (let check = 0; check < checks; check += 1) {
		await delayMs(pingCheckIntervalMs, dependencies);

		const deliveries = await dependencies.hooks.deliveries(hook.id);
		const ping = deliveries.find(
			(delivery) => delivery.event === 'ping' && !earlier.has(delivery.id)
		);

		if (ping === undefined) {
			continue;
		}

		if (!isSuccessfulDelivery(ping.statusCode)) {
			throw new GithubWebhookPingFailedError(hook.id, ping.statusCode);
		}

		return {
			step,
			outcome: 'verified',
			detail: `the ping received HTTP ${String(ping.statusCode)}`
		};
	}

	return {
		step,
		outcome: 'unverified',
		detail:
			'GitHub has not recorded the ping yet; run cupboard github check to see its result'
	};
}
