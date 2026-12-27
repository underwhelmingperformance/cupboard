import {
	currentLocalStep,
	hasReachedTransitionState,
	type LocalStep
} from '@cupboard/protocol/deployment';
import { workersInvocationAllowances } from '@cupboard/protocol/platform';
import {
	type PhaseContext,
	type PresentationLevel,
	type Reporter,
	type ResultRow,
	shouldShowDetails
} from '@cupboard/reporter';
import { APIError, NotFoundError } from 'cloudflare';
import { z } from 'zod';

import { throwIfAborted } from '../abort.ts';
import { WorkersNotServingBuildError } from '../errors.ts';

import type { DeploymentArtifact } from './artifact.ts';
import type { WorkerBundle } from './bundle.ts';
import {
	type CloudflareApi,
	liveD1BindingSchema,
	type ScriptConfiguration,
	type WorkerSecret
} from './cloudflare-api.ts';
import {
	type DeploymentConfig,
	deploymentD1Bindings,
	type WorkerConfig
} from './config.ts';
import type { D1QueryApi } from './d1-query.ts';
import {
	type DeploymentDatabase,
	isFreshDeployment
} from './deployment-state.ts';
import { cloudflareZoneCandidates } from './domain.ts';
import {
	type DeploymentTarget,
	type DomainChange,
	removedDomains
} from './existing-deployment.ts';
import {
	githubWebhookKeyCurrentVariable,
	type GithubWebhookKeyPlan,
	githubWebhookKeySecretName,
	type GithubWebhookKeySlot
} from './github-webhook-key.ts';
import type { DatabaseId, KvNamespaceId, ScriptName } from './identifiers.ts';
import type { DeploySecrets } from './secrets.ts';
import {
	type DeploymentPlan,
	hasWorkerScripts,
	transitionPlanRows
} from './transition.ts';
import {
	completeTransitions,
	prepareTransitions,
	type TransitionEvent,
	type TransitionWalk,
	validateTransitions
} from './transitions.ts';
import {
	buildScriptMetadata,
	type ResolvedResources,
	type ScriptMetadata
} from './upload.ts';

// Cloudflare's error code for `limits` on a plan that does not allow them.
const cpuLimitsUnsupportedCode = 100_328;

function isCpuLimitsUnsupported(error: unknown): boolean {
	return (
		error instanceof APIError &&
		error.errors.some((detail) => detail.code === cpuLimitsUnsupportedCode)
	);
}

/**
Upload a script, dropping the CPU limit if the plan does not support one
(the Free plan rejects the `limits` field outright). The Worker still
deploys and runs within the plan's own CPU budget.
*/
async function uploadScriptForPlan(
	dependencies: DeployDependencies,
	context: PhaseContext,
	scriptName: ScriptName,
	metadata: ScriptMetadata,
	bundle: WorkerBundle
): Promise<void> {
	try {
		await dependencies.api.uploadScript(scriptName, metadata, bundle);
	} catch (error) {
		if (!isCpuLimitsUnsupported(error) || metadata.limits === undefined) {
			throw error;
		}

		context.warn('CPU limit not applied', {
			value: `${scriptName}: this plan does not support CPU limits, so the Worker runs within the plan's CPU budget`
		});

		const { limits: _limits, ...withoutLimits } = metadata;
		await dependencies.api.uploadScript(scriptName, withoutLimits, bundle);
	}
}

// A forced upload runs even when the Worker already has this build, so that
// the uploaded `metadata` takes effect.
interface UploadOptions {
	readonly isForced?: boolean;
	readonly metadata?: ScriptMetadata;
}

export interface DeployOptions {
	readonly domain: string | undefined;
	readonly secrets: DeploySecrets;
	readonly githubWebhookKey: GithubWebhookKeyPlan;
}

export interface DeployDependencies {
	readonly plan: DeploymentPlan;
	readonly api: CloudflareApi;
	readonly reporter: Reporter;
	readonly options: DeployOptions;
	readonly signal?: AbortSignal;
	readonly settleTenants?: (requiredStep: LocalStep) => Promise<void>;
	readonly now?: () => Date;
	readonly beforeContract?: (transition: string) => Promise<void>;
}

interface ResourcePlan {
	readonly r2Buckets: readonly string[];
	readonly d1Databases: readonly string[];
	readonly kvTitles: readonly string[];
	readonly queues: readonly string[];
}

function uniqueSorted(values: Iterable<string>): string[] {
	return [...new Set(values)].toSorted((left, right) =>
		left.localeCompare(right)
	);
}

/**
The full set of named resources both Workers depend on, deduped. Drives both
the dry-run plan and the reconcile step.
*/
export function collectResources(config: DeploymentConfig): ResourcePlan {
	const workers = [config.control, config.tenant];

	const queues = [
		...config.control.queueProducers.map((producer) => producer.queue),
		...config.control.queueConsumers.flatMap((consumer) => [
			consumer.queue,
			...(consumer.deadLetterQueue === undefined
				? []
				: [consumer.deadLetterQueue])
		])
	];

	return {
		r2Buckets: uniqueSorted(
			workers.flatMap((worker) =>
				worker.r2Buckets.map((bucket) => bucket.bucketName)
			)
		),
		d1Databases: uniqueSorted(
			workers.flatMap((worker) =>
				worker.d1Databases.map((database) => database.databaseName)
			)
		),
		kvTitles: uniqueSorted(
			workers.flatMap((worker) =>
				worker.kvNamespaces.map((namespace) => namespace.title)
			)
		),
		queues: uniqueSorted(queues)
	};
}

/**
The plan facts that are derived from the built artifact and cannot be
changed at deploy time: bundle sizes, derived KV titles, migration count,
and which secrets will be set.
*/
export function derivedPlanRows(
	artifact: DeploymentArtifact,
	secrets: DeploySecrets,
	annotatedSecrets: readonly string[] = []
): ResultRow[] {
	const resources = collectResources(artifact.config);
	const secretNames = [
		...[...secrets.control, ...secrets.tenant].map((secret) => secret.name),
		...annotatedSecrets
	];

	return [
		{ label: 'Build', value: artifact.buildVersion },
		{
			label: 'Subrequests per invocation',
			value:
				artifact.config.tenant.vars.CUPBOARD_SUBREQUESTS_PER_INVOCATION ??
				String(workersInvocationAllowances.free.subrequests)
		},
		{
			label: 'Control worker',
			value: `${(artifact.controlBundle.code.length / 1024).toFixed(0)} KiB`
		},
		{
			label: 'Tenant worker',
			value: `${(artifact.tenantBundle.code.length / 1024).toFixed(0)} KiB`
		},
		{ label: 'KV namespaces', value: resources.kvTitles.join(', ') },
		{
			label: 'D1 migrations',
			value: String(
				Object.values({
					CUPBOARD_DB: artifact.d1Migrations,
					...artifact.d1MigrationSets
				}).reduce((count, migrations) => count + migrations.length, 0)
			)
		},
		{ label: 'Secrets', value: secretNames.join(', ') || '(none)' }
	];
}

/**
The plan facts the user may change while reviewing: resource names, cron
triggers and the custom domain.
*/
export function choicePlanRows(
	config: DeploymentConfig,
	domain: string | undefined = '(none)'
): ResultRow[] {
	const resources = collectResources(config);

	return [
		{ label: 'R2 buckets', value: resources.r2Buckets.join(', ') },
		{ label: 'D1 databases', value: resources.d1Databases.join(', ') },
		{ label: 'Queues', value: resources.queues.join(', ') },
		{
			label: 'Cron triggers',
			value: config.control.crons.join(', ') || '(none)'
		},
		{ label: 'Custom domain', value: domain }
	];
}

/**
Returns the deployment review at the requested level of detail.
*/
/**
Describes the changes that a deploy makes to the GitHub webhook key, for
the plan that the operator confirms.
*/
function githubWebhookKeyReview(plan: GithubWebhookKeyPlan): string {
	const changes = [
		...(plan.restore ?? []).map(
			(slot) =>
				`restore ${githubWebhookKeySecretName(slot)} on both Workers from the environment`
		),
		...(plan.generate === undefined
			? []
			: [`generate ${githubWebhookKeySecretName(plan.generate)}`]),
		...(plan.after === plan.during
			? []
			: [
					`switch the current slot from ${plan.during} to ${plan.after}; hooks keep working until slot ${plan.during} is retired`
				]),
		...(plan.retire === undefined
			? []
			: [
					`delete ${githubWebhookKeySecretName(plan.retire)} from both Workers; hooks that still use slot ${plan.retire} stop working`
				])
	];

	return changes.length === 0
		? `Keep slot ${plan.after}`
		: `Slot ${plan.after}: ${changes.join('; ')}`;
}

export function deploymentReviewRows(
	plan: DeploymentPlan,
	secrets: DeploySecrets,
	domain: string | undefined,
	options: {
		readonly annotatedSecrets?: readonly string[];
		readonly presentation?: PresentationLevel;
		readonly target?: DeploymentTarget;
		readonly githubWebhookKey?: GithubWebhookKeyPlan;
	} = {}
): ResultRow[] {
	const {
		annotatedSecrets = [],
		presentation = 'summary',
		target,
		githubWebhookKey
	} = options;
	const observed = plan.observation;
	const config = plan.artifact.config;
	const resources = collectResources(config);
	const pending =
		observed.kind === 'existing'
			? plan.transitions.filter(
					(item) =>
						!hasReachedTransitionState(
							observed.transitions.get(item.transition.id),
							'complete'
						)
				).length
			: undefined;
	const rows: ResultRow[] = [
		{ label: 'Version', value: plan.artifact.buildVersion },
		{
			label: 'Deployment',
			value: deploymentRowValue(config, target, observed)
		},
		{
			label: 'Deployment URL',
			value:
				domain === undefined
					? (config.control.vars.CUPBOARD_DEPLOYMENT_URL ??
						'Assigned during deployment')
					: `https://${domain}`
		},
		...(target?.domainChange === undefined
			? []
			: [
					{
						label: 'Domain change',
						value: domainChangeText(target.domainChange)
					}
				]),
		{
			label: 'Changes',
			value:
				observed.kind === 'offline'
					? 'Preview only; existing deployment has not been checked'
					: observed.kind === 'new'
						? 'Create a deployment'
						: `${String(pending)} outstanding upgrade steps; update the deployment configuration`
		},
		{
			label: 'Resources',
			value: `${String(resources.r2Buckets.length)} storage buckets, ${String(resources.d1Databases.length)} databases, ${String(resources.kvTitles.length)} key-value stores, ${String(resources.queues.length)} queues; create missing resources and reuse existing resources`
		},
		{
			label: 'Storage credentials',
			value: [...secrets.control, ...secrets.tenant].some(
				(secret) => secret.name === 'R2_ACCESS_KEY_ID'
			)
				? 'Set the supplied credentials'
				: annotatedSecrets.length > 0
					? 'Review existing storage credentials before upload'
					: 'Checked during deployment'
		},
		...(githubWebhookKey === undefined
			? []
			: [
					{
						label: 'GitHub webhook key',
						value: githubWebhookKeyReview(githubWebhookKey)
					}
				]),
		{
			label: 'Tenant readiness',
			value:
				observed.kind === 'offline'
					? 'Not checked'
					: observed.kind === 'new'
						? 'No existing tenants'
						: observed.readiness.pending > 0
							? `${String(observed.readiness.pending)} pending data updates; full readiness will be checked during deployment`
							: 'No pending data updates in the preflight check. Full readiness will be checked during deployment.'
		},
		...(observed.kind === 'offline'
			? [
					{
						label: 'Checks',
						value:
							'Account, existing resources, credentials and tenant readiness have not been checked.'
					}
				]
			: []),
		{
			label: 'Recovery',
			value:
				'Deploying an older release will not undo this upgrade. If deployment stops partway through, fix the reported problem and rerun it with the same release and source.'
		},
		{
			label: 'Waiting',
			value:
				'Waits for tenant updates and checks deployment availability. Cancelling stops the wait; tenant updates continue on the server.'
		}
	];
	if (presentation !== 'summary') {
		rows.push(
			{ label: '', value: '' },
			...resources.r2Buckets.map((value) => ({
				label: 'Storage bucket',
				value
			})),
			...resources.d1Databases.map((value) => ({ label: 'Database', value })),
			...resources.kvTitles.map((value) => ({
				label: 'Key-value store',
				value
			})),
			...resources.queues.map((value) => ({
				label: queueRole(config, value),
				value
			})),
			{
				label: 'Maintenance schedule',
				value: config.control.crons.join(', ') || '(none)'
			},
			{ label: 'Custom domain', value: domain ?? '(none)' }
		);
	}
	if (presentation === 'debug') {
		rows.push(
			{ label: '', value: '' },
			...derivedPlanRows(plan.artifact, secrets, annotatedSecrets),
			...transitionPlanRows(plan)
		);
	}
	return rows;
}

function deploymentRowValue(
	config: DeploymentConfig,
	target: DeploymentTarget | undefined,
	observed: DeploymentPlan['observation']
): string {
	const name = config.control.name;

	if (target === undefined) {
		return `${name} (the account has not been checked)`;
	}

	if (target.isExisting) {
		return `Update the existing deployment ${name}`;
	}

	return observed.kind === 'existing'
		? `Recreate the control Worker of the existing deployment ${name}, whose database is already in use`
		: `Create the deployment ${name}`;
}

/**
Describes a plan's change to the custom domains of an existing deployment,
and whether tenants keep the addresses that they were created at.
*/
export function domainChangeText(change: DomainChange): string {
	const kept = change.to === undefined ? [] : [change.to];
	const removed = removedDomains(change);

	switch (change.kind) {
		case 'first-domain': {
			return `Adds the custom domain ${domainAddresses(kept)} to the existing deployment, which keeps its workers.dev address. Tenants keep the URL that they were created at.`;
		}

		case 'move': {
			return `Changes the custom domains of the existing deployment from ${domainAddresses(change.from)} to ${domainAddresses(kept)}. Tenants created at a removed domain lose that address.`;
		}

		case 'removal': {
			const noun = removed.length === 1 ? 'custom domain' : 'custom domains';

			return `Removes the ${noun} ${domainAddresses(removed)} from the existing deployment, which keeps ${domainAddresses(kept)}. Tenants created at a removed domain lose that address.`;
		}
	}
}

function domainAddresses(domains: readonly string[]): string {
	return domains.length === 0
		? 'none (its workers.dev address only)'
		: domains.map((domain) => `https://${domain}`).join(' and ');
}

/**
Identifies the configured purpose of an editable queue.
*/
export function queueRole(config: DeploymentConfig, queue: string): string {
	const consumers = config.control.queueConsumers;
	const isDeadLetter = consumers.some(
		(consumer) => consumer.deadLetterQueue === queue
	);
	const isMaintenance =
		consumers.some((consumer) => consumer.queue === queue) ||
		config.control.queueProducers.some((producer) => producer.queue === queue);
	if (isDeadLetter && isMaintenance) {
		return 'Maintenance and dead-letter queue';
	}
	if (isDeadLetter) {
		return 'Dead-letter queue';
	}
	return 'Maintenance queue';
}

async function reconcileResources(
	dependencies: DeployDependencies,
	plan: ResourcePlan
): Promise<ResolvedResources> {
	const { api, reporter } = dependencies;

	return reporter.phase(
		'Reconciling resources',
		async (context) => {
			await Promise.all(
				plan.r2Buckets.map(async (name) => {
					await api.ensureR2Bucket(name);
					await api.ensureStagingLifecycleRule(name);
				})
			);
			await Promise.all(plan.queues.map((name) => api.ensureQueue(name)));

			const d1 = new Map<string, DatabaseId>();

			for (const name of plan.d1Databases) {
				d1.set(name, await api.ensureD1Database(name));
			}

			const kv = new Map<string, KvNamespaceId>();

			for (const title of plan.kvTitles) {
				kv.set(title, await api.ensureKvNamespace(title));
			}

			context.fact(
				'resources',
				plan.r2Buckets.length +
					plan.d1Databases.length +
					plan.kvTitles.length +
					plan.queues.length
			);

			return { d1, kv };
		},
		{ humanLabel: 'Preparing deployment resources' }
	);
}

async function configureTriggers(
	dependencies: DeployDependencies
): Promise<void> {
	const { api, reporter, options, plan } = dependencies;
	const { artifact } = plan;
	const control = artifact.config.control;

	await reporter.phase(
		'Configuring triggers',
		async (context) => {
			for (const consumer of control.queueConsumers) {
				const queueId = await api.ensureQueue(consumer.queue);

				await api.ensureQueueConsumer(queueId, control.name, {
					maxBatchSize: consumer.maxBatchSize,
					maxBatchTimeout: consumer.maxBatchTimeout,
					maxRetries: consumer.maxRetries,
					maxConcurrency: consumer.maxConcurrency,
					deadLetterQueue: consumer.deadLetterQueue
				});
			}

			await api.ensureSchedules(control.name, control.crons);

			if (options.domain === undefined) {
				await api.setCustomDomain(control.name, undefined);

				return;
			}

			const outcome = await api.setCustomDomain(control.name, {
				hostname: options.domain,
				zoneId: await findHostnameZoneId(api, options.domain)
			});

			if (outcome === 'zone-missing') {
				context.warn('No Cloudflare zone for', {
					value: `${options.domain}; add the domain to this account, then re-run.`
				});
			}
		},
		{ humanLabel: 'Configuring maintenance and domain' }
	);
}

/**
The Cloudflare zone of `hostname`: the most specific candidate zone that the
account can see.
*/
export async function findHostnameZoneId(
	api: Pick<CloudflareApi, 'findZoneId'>,
	hostname: string
): Promise<Awaited<ReturnType<CloudflareApi['findZoneId']>>> {
	for (const candidate of cloudflareZoneCandidates(hostname)) {
		const zoneId = await api.findZoneId(candidate);

		if (zoneId !== undefined) {
			return zoneId;
		}
	}

	return undefined;
}

/**
Whether the live log and trace settings of a script are the ones that
`worker` configures. An upload replaces the live log settings, and the trace
settings when the Worker enables traces, so an unchanged build whose live
settings differ, for example after a change in the Cloudflare dashboard, needs
an upload. The comparison covers whether observability, logs and invocation logs
are on, the log sampling rate, and, for a Worker that enables traces, whether
traces are on and the trace sampling rate. The trace settings are compared only
when the Worker enables traces, because otherwise the upload does not send
them.
*/
function hasMatchingLogAndTraceSettings(
	worker: WorkerConfig,
	live: ScriptConfiguration
): boolean {
	return (
		live.observabilityEnabled === worker.observability &&
		live.logsEnabled === worker.observability &&
		live.invocationLogs === worker.invocationLogs &&
		live.logSamplingRate === worker.logSamplingRate &&
		(!worker.tracing ||
			(live.tracesEnabled &&
				live.traceSamplingRate === worker.traceSamplingRate))
	);
}

const plainTextBinding = z.object({
	type: z.literal('plain_text'),
	name: z.string(),
	text: z.string()
});

/**
Whether the bindings that a deployed script reports match the bindings that
this deploy would upload. Cloudflare preserves secrets and any plain-text
variables that the upload omits, so exclude those from the comparison.
A live D1 binding can have its database id in `id`, so D1
bindings are compared by their normalised `database_id`. Any other difference
counts as a mismatch, including a field that the API adds. Treating such a
difference as a mismatch costs one redundant upload on each deploy while the
difference persists.
*/
export function hasMatchingBindings(
	planned: ScriptMetadata['bindings'],
	live: readonly unknown[] | undefined
): boolean {
	if (planned === undefined || live === undefined) {
		return false;
	}

	const plannedNames = new Set(planned.map((binding) => binding.name));
	const keptLive = live
		.filter((binding) => !isSecretBinding(binding))
		.filter((binding) => {
			const variable = plainTextBinding.safeParse(binding);

			return !variable.success || plannedNames.has(variable.data.name);
		})
		.map((binding) => normaliseD1Binding(binding));

	if (keptLive.length !== planned.length) {
		return false;
	}

	const plannedCanonical = canonicalise(planned);

	return canonicalise(keptLive).every(
		(binding, index) => binding === plannedCanonical[index]
	);
}

function canonicalise(bindings: readonly unknown[]): string[] {
	// Both sides of the equality check run through this same comparator, so the
	// absolute order does not matter, only that it is a consistent total order.
	return bindings
		.map((binding) => canonicalJson(binding))
		.toSorted((a, b) => a.localeCompare(b));
}

function normaliseD1Binding(binding: unknown): unknown {
	const parsed = liveD1BindingSchema.safeParse(binding);

	return parsed.success ? parsed.data : binding;
}

function isSecretBinding(binding: unknown): boolean {
	return z.looseObject({ type: z.literal('secret_text') }).safeParse(binding)
		.success;
}

// JSON with object keys sorted at every level, so two structurally equal
// bindings serialise identically regardless of property order.
function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
	}

	if (typeof value === 'object' && value !== null) {
		const entries = Object.entries(value)
			.toSorted(([left], [right]) => left.localeCompare(right))
			.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`);

		return `{${entries.join(',')}}`;
	}

	return JSON.stringify(value);
}

/**
Provisions, migrates, uploads, and configures a Cupboard deployment after the
caller has accepted the plan. The command handles `--dry-run` before it calls
this mutating operation.
*/
export async function runDeploy(
	dependencies: DeployDependencies
): Promise<ResultRow[]> {
	throwIfAborted(dependencies.signal);

	try {
		const result = await performDeploy(dependencies);
		throwIfAborted(dependencies.signal);

		return result;
	} catch (error) {
		throwIfAborted(dependencies.signal);

		throw error;
	}
}

async function performDeploy(
	dependencies: DeployDependencies
): Promise<ResultRow[]> {
	const { api, reporter, options, plan } = dependencies;
	const { artifact } = plan;

	const resources = await reconcileResources(
		dependencies,
		collectResources(artifact.config)
	);

	const databases = deploymentD1Bindings(artifact.config)
		.flatMap((binding) => {
			const id = resources.d1.get(binding.databaseName);
			return id === undefined
				? []
				: { binding: binding.binding, name: binding.databaseName, id };
		})
		.toSorted(
			(left, right) =>
				Number(left.binding === 'CUPBOARD_DB') -
				Number(right.binding === 'CUPBOARD_DB')
		);
	const d1Database = databases.find(
		(database) => database.binding === 'CUPBOARD_DB'
	);
	if (databases.length > 0) {
		await reporter.phase(
			'Preparing schema transitions',
			async (context) => {
				const isFresh =
					d1Database !== undefined &&
					(await isFreshDeployment(d1QueryApiOf(api), d1Database.id, () =>
						hasWorkerScripts(api, artifact)
					));
				if (databases.length > 1) {
					for (const database of databases) {
						await validateTransitions(
							transitionWalk(dependencies, database, context),
							isFresh
						);
					}
				}
				for (const database of databases) {
					await prepareTransitions(
						transitionWalk(dependencies, database, context),
						isFresh
					);
				}
			},
			{ humanLabel: 'Preparing the upgrade' }
		);
	}

	const withBuildVersion = (metadata: ScriptMetadata): ScriptMetadata => ({
		...metadata,
		annotations: {
			...metadata.annotations,
			'workers/tag': artifact.buildVersion
		}
	});
	// Deploy uploads the webhook key slot with each Worker, so a redeploy keeps
	// the slot that it read from the live Workers.
	const metadataFor = (
		worker: WorkerConfig,
		slot: GithubWebhookKeySlot
	): ScriptMetadata =>
		withBuildVersion(
			buildScriptMetadata(
				{
					...worker,
					vars: { ...worker.vars, [githubWebhookKeyCurrentVariable]: slot }
				},
				resources
			)
		);
	const keyPlan = options.githubWebhookKey;
	const tenantMetadata = metadataFor(artifact.config.tenant, keyPlan.during);
	const controlMetadata = metadataFor(artifact.config.control, keyPlan.during);

	const unchanged = await reporter.phase(
		'Checking the deployed Workers',
		async (context) => {
			context.fact('build', artifact.buildVersion, { level: 'debug' });

			// A dirty build's version cannot distinguish two different working trees.
			if (artifact.buildVersion.endsWith('+dirty')) {
				return { tenant: false, control: false };
			}

			const [tenantLive, controlLive] = await Promise.all([
				api.getScriptConfiguration(artifact.config.tenant.name),
				api.getScriptConfiguration(artifact.config.control.name)
			]);

			return {
				tenant:
					tenantLive?.buildVersion === artifact.buildVersion &&
					hasMatchingBindings(tenantMetadata.bindings, tenantLive.bindings) &&
					tenantLive.cacheEnabled === artifact.config.tenant.cacheEnabled &&
					tenantLive.crossVersionCache ===
						artifact.config.tenant.cacheEnabled &&
					hasMatchingLogAndTraceSettings(artifact.config.tenant, tenantLive),
				control:
					controlLive?.buildVersion === artifact.buildVersion &&
					hasMatchingBindings(controlMetadata.bindings, controlLive.bindings) &&
					controlLive.cacheEnabled === artifact.config.control.cacheEnabled &&
					controlLive.crossVersionCache ===
						artifact.config.control.cacheEnabled &&
					hasMatchingLogAndTraceSettings(artifact.config.control, controlLive)
			};
		},
		{ humanLabel: 'Checking the current deployment' }
	);

	const uploadTenant = async ({
		isForced = false,
		metadata = tenantMetadata
	}: UploadOptions = {}): Promise<void> => {
		if (!isForced && unchanged.tenant) {
			reporter.step(
				`${artifact.config.tenant.name} already runs this build and configuration; upload skipped.`,
				{
					humanMessage:
						'This service already has the requested version and configuration.'
				}
			);

			return;
		}

		await reporter.phase(
			'Uploading tenant worker',
			(context) =>
				uploadScriptForPlan(
					dependencies,
					context,
					artifact.config.tenant.name,
					metadata,
					artifact.tenantBundle
				),
			{ humanLabel: 'Updating tenant services' }
		);
	};
	const uploadControl = async ({
		isForced = false,
		metadata = controlMetadata
	}: UploadOptions = {}): Promise<void> => {
		if (!isForced && unchanged.control) {
			reporter.step(
				`${artifact.config.control.name} already runs this build and configuration; upload skipped.`,
				{
					humanMessage:
						'This service already has the requested version and configuration.'
				}
			);

			return;
		}

		await reporter.phase(
			'Uploading control worker',
			(context) =>
				uploadScriptForPlan(
					dependencies,
					context,
					artifact.config.control.name,
					metadata,
					artifact.controlBundle
				),
			{ humanLabel: 'Updating the deployment' }
		);
	};
	const tenantRoutes = {
		workersDev: artifact.config.tenant.workersDev,
		previewUrls: artifact.config.tenant.previewUrls
	};
	const shouldRestrictTenantRoutes =
		!tenantRoutes.workersDev || !tenantRoutes.previewUrls;

	if (shouldRestrictTenantRoutes) {
		try {
			await api.setWorkersDevRoutes(artifact.config.tenant.name, tenantRoutes);
		} catch (error) {
			// The settings route does not exist before the first script upload. The
			// required call after upload must still confirm the restricted routes.
			if (!isMissingWorkerScriptError(error)) {
				throw error;
			}
		}
	}

	const hasNamedTenantEntrypoint = artifact.config.control.services.some(
		(service) =>
			service.binding === 'CUPBOARD_TENANT' && service.entrypoint !== undefined
	);

	const orderedUploads: readonly {
		secrets: readonly WorkerSecret[];
		upload: (options?: UploadOptions) => Promise<void>;
		settled: ScriptMetadata;
	}[] = hasNamedTenantEntrypoint
		? [
				{
					secrets: options.secrets.tenant,
					upload: uploadTenant,
					settled: metadataFor(artifact.config.tenant, keyPlan.after)
				},
				{
					secrets: options.secrets.control,
					upload: uploadControl,
					settled: metadataFor(artifact.config.control, keyPlan.after)
				}
			]
		: [
				{
					secrets: options.secrets.control,
					upload: uploadControl,
					settled: metadataFor(artifact.config.control, keyPlan.after)
				},
				{
					secrets: options.secrets.tenant,
					upload: uploadTenant,
					settled: metadataFor(artifact.config.tenant, keyPlan.after)
				}
			];

	for (const { upload } of orderedUploads) {
		await upload();
	}

	await api.setWorkersDevRoutes(artifact.config.tenant.name, tenantRoutes);

	const secretWork: { scriptName: ScriptName; secret: WorkerSecret }[] = [
		...options.secrets.control.map((secret) => ({
			scriptName: artifact.config.control.name,
			secret
		})),
		...options.secrets.tenant.map((secret) => ({
			scriptName: artifact.config.tenant.name,
			secret
		}))
	];

	if (secretWork.length > 0) {
		await reporter.phase(
			'Setting secrets',
			async (context) => {
				for (const { scriptName, secret } of secretWork) {
					await api.putSecret(scriptName, secret);
				}

				context.fact('secrets', secretWork.length);
			},
			{ humanLabel: 'Configuring storage access' }
		);
	} else {
		reporter.step('Setting secrets · no secrets to set', {
			humanMessage: 'Keeping the existing storage credentials.'
		});
	}

	// A rotation selects the new slot only after both Workers have its key.
	for (const { secrets, upload, settled } of orderedUploads) {
		if (secrets.length > 0 || keyPlan.after !== keyPlan.during) {
			await upload({ isForced: true, metadata: settled });
		}
	}

	if (keyPlan.retire !== undefined) {
		const name = githubWebhookKeySecretName(keyPlan.retire);

		await reporter.phase(
			`Retiring ${name}`,
			async () => {
				await api.deleteSecret(artifact.config.control.name, name);
				await api.deleteSecret(artifact.config.tenant.name, name);
			},
			{ humanLabel: 'Retiring the previous GitHub webhook key' }
		);
	}

	await configureTriggers(dependencies);

	if (databases.length > 0) {
		await reporter.phase(
			'Completing schema transitions',
			async (context) => {
				for (const database of databases) {
					await completeTransitions(
						transitionWalk(dependencies, database, context)
					);
				}
			},
			{ humanLabel: 'Completing the upgrade' }
		);
		if (dependencies.settleTenants !== undefined) {
			await dependencies.settleTenants(currentLocalStep);
		}
	}

	const rows: ResultRow[] = [
		{ label: 'Control worker', value: artifact.config.control.name },
		{ label: 'Tenant worker', value: artifact.config.tenant.name },
		...databases.map((database) => ({
			label:
				databases.length === 1
					? 'D1 database'
					: `D1 database ${database.binding}`,
			value: `${database.name} · ${database.id}`
		})),
		...(options.domain === undefined
			? []
			: [{ label: 'Cache URL', value: `https://${options.domain}` }])
	];

	reporter.result({
		kind: 'deployment',
		title: 'Deployment uploaded',
		data: {
			controlWorker: artifact.config.control.name,
			tenantWorker: artifact.config.tenant.name,
			d1Database:
				d1Database === undefined
					? undefined
					: { name: d1Database.name, id: d1Database.id },
			...(databases.length > 1 && { d1Databases: databases }),
			cacheUrl:
				options.domain === undefined ? undefined : `https://${options.domain}`
		},
		rows: shouldShowDetails(reporter)
			? rows
			: [
					{ label: 'Upload', value: 'Completed; availability is checked next' },
					...(options.domain === undefined
						? []
						: [{ label: 'Deployment URL', value: `https://${options.domain}` }])
				]
	});

	return rows;
}

// The D1 query surface that the transition walk and the readiness reads share.
function d1QueryApiOf(api: CloudflareApi): D1QueryApi {
	return {
		queryBatch: (database, statements) =>
			api.d1QueryBatch(database, statements),
		queryRows: (database, sql) => api.d1QueryRows(database, sql)
	};
}

function transitionEventText(event: TransitionEvent): string {
	switch (event.kind) {
		case 'reconciled': {
			return `${event.state} (from the recorded phase)`;
		}

		case 'expanded': {
			return `expanded · applied ${String(event.applied.length)}`;
		}

		case 'tenants-ready': {
			return `tenants at local step ${String(event.step)}`;
		}

		case 'complete': {
			return `complete · applied ${String(event.applied.length)}`;
		}
	}
}

function transitionWalk(
	dependencies: DeployDependencies,
	database: DeploymentDatabase & { readonly binding: string },
	context: PhaseContext
): TransitionWalk {
	const { api, plan } = dependencies;

	return {
		api: d1QueryApiOf(api),
		database,
		transitions: plan.transitions.filter(
			(planned) =>
				(planned.transition.database ?? 'CUPBOARD_DB') === database.binding
		),
		hooks: {
			now: dependencies.now ?? (() => new Date()),
			checkServing: () => checkServing(api, plan.artifact),
			wakeTenants: dependencies.settleTenants,
			beforeContract: dependencies.beforeContract,
			report: (event) => {
				context.fact(event.transition, transitionEventText(event), {
					level: 'debug'
				});
			}
		}
	};
}

function isMissingWorkerScriptError(error: unknown): boolean {
	return (
		error instanceof NotFoundError &&
		error.errors.some((item) => item.code === 10_007)
	);
}

/**
Returns the build a script is serving, or undefined when its deployment does
not send every request to one version. A gradual deployment splits traffic
between two versions, and there is then no single build to report.

This reads the deployment's intended allocation. Cloudflare has accepted a
deployment that sends every request to this build; whether every colo is
already serving it is not reported, and nothing here measures that
propagation or the completion of requests already in flight.
*/
async function servingBuildVersion(
	api: CloudflareApi,
	scriptName: ScriptName
): Promise<string | undefined> {
	const versions = await api.listDeployedVersions(scriptName);
	const [only] = versions;

	if (versions.length !== 1 || only?.percentage !== 100) {
		return undefined;
	}

	const configuration = await api.getScriptConfiguration(scriptName);

	return configuration?.buildVersion;
}

/**
Confirms that both Workers serve this build from a single version. Every
deploy runs this check after the upload, before it applies any contract
migrations, because those remove what the earlier build reads.

The deployments API reports the configured allocation, not whether old
requests have finished. Old requests can therefore reach a contracted
schema, which must reject their incompatible writes. If a script is still
split across versions, or still serves an earlier build, this throws
{@link WorkersNotServingBuildError} and the recorded transition states do
not change.
*/
async function checkServing(
	api: CloudflareApi,
	artifact: DeploymentArtifact
): Promise<void> {
	const notServing: ScriptName[] = [];

	for (const scriptName of [
		artifact.config.control.name,
		artifact.config.tenant.name
	]) {
		const serving = await servingBuildVersion(api, scriptName);

		if (serving !== artifact.buildVersion) {
			notServing.push(scriptName);
		}
	}

	if (notServing.length > 0) {
		throw new WorkersNotServingBuildError(notServing, artifact.buildVersion);
	}
}
