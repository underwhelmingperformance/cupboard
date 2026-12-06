import { isDeepStrictEqual } from 'node:util';

import {
	publicationLifecycleSeconds,
	publicationMultipartSeconds,
	publicationStagingPrefix
} from '@cupboard/protocol/publication';
import {
	filterProgressively,
	findProgressively,
	type ProgressivePage
} from '@cupboard/shared/collections';
import { mapWithConcurrency } from '@cupboard/shared/concurrency';
import Cloudflare from 'cloudflare';
import { NotFoundError } from 'cloudflare';
import type { Queue } from 'cloudflare/resources/queues/queues';
import type { LifecycleUpdateParams } from 'cloudflare/resources/r2/buckets/lifecycle';
import type { RouteListResponse } from 'cloudflare/resources/workers/routes';
import { StatusCodes } from 'http-status-codes';
import { z } from 'zod';

import { CliError } from '../errors.ts';

import type { WorkerBundle } from './bundle.ts';
import type { D1Statement } from './d1-query.ts';
import {
	type CloudflareAccountId,
	cloudflareAccountIdSchema,
	type DatabaseId,
	databaseIdSchema,
	type KvNamespaceId,
	kvNamespaceIdSchema,
	type QueueId,
	queueIdSchema,
	type ScriptName,
	scriptNameSchema,
	type ZoneId,
	zoneIdSchema
} from './identifiers.ts';
import type { ScriptMetadata } from './upload.ts';

export interface AccountSummary {
	readonly id: CloudflareAccountId;
	readonly name: string;
}

/**
An account product subscription. Read `rate_plan.id` as a string because
the SDK's zone-plan union does not cover account product subscriptions.
*/
export interface AccountSubscription {
	readonly state: string | undefined;
	readonly ratePlanId: string | undefined;
}

/**
The result of subscription lookup. An empty list and a failed lookup must
remain distinct so deployment can explain why it selected an allowance.
*/
export type AccountSubscriptions =
	| {
			readonly kind: 'listed';
			readonly subscriptions: readonly AccountSubscription[];
	  }
	| { readonly kind: 'unreadable' }
	| { readonly kind: 'unavailable' }
	| { readonly kind: 'unparsed' };

export interface QueueConsumerSettings {
	readonly maxBatchSize: number | undefined;
	readonly maxBatchTimeout: number | undefined;
	readonly maxRetries: number | undefined;
	readonly maxConcurrency: number | undefined;
	readonly deadLetterQueue: string | undefined;
}

/**
Cloudflare returned a queue consumer that Cupboard must update, but the response
had no consumer ID.
*/
export class QueueConsumerIdMissingError extends CliError {
	public readonly queueId: QueueId;
	public readonly scriptName: ScriptName;
	constructor(queueId: QueueId, scriptName: ScriptName) {
		super(
			`Cloudflare returned the consumer for Worker ${scriptName} on queue ${queueId} with settings Cupboard must update, but the response had no consumer ID.`
		);
		this.queueId = queueId;
		this.scriptName = scriptName;
		this.name = 'QueueConsumerIdMissingError';
	}
}

export interface WorkerSecret {
	readonly name: string;
	readonly text: string;
}

/**
A D1 binding in a script's live settings. The database id can be in
`database_id`, in `id`, or in both. When both fields are present, the schema
uses `database_id`. The parsed binding has the id in `database_id` only, so
it compares equal to the binding that an upload sends.
*/
export const liveD1BindingSchema = z.union([
	z
		.looseObject({
			type: z.literal('d1'),
			name: z.string(),
			database_id: databaseIdSchema
		})
		.transform(({ id: _id, ...binding }) => binding),
	z
		.looseObject({
			type: z.literal('d1'),
			name: z.string(),
			id: databaseIdSchema
		})
		.transform(({ id, ...binding }) => ({ ...binding, database_id: id }))
]);

const liveLogsSchema = z
	.object({
		enabled: z.boolean().nullish(),
		invocation_logs: z.boolean().nullish(),
		head_sampling_rate: z.number().nullish()
	})
	.nullish();

const liveTracesSchema = z
	.object({
		enabled: z.boolean().nullish(),
		head_sampling_rate: z.number().nullish()
	})
	.nullish();

const liveObservabilitySchema = z
	.object({
		enabled: z.boolean().nullish(),
		head_sampling_rate: z.number().nullish(),
		logs: liveLogsSchema,
		traces: liveTracesSchema
	})
	.nullish();

/**
The log and trace settings that `cupboard deploy` manages, from the
observability settings of a script. A rate that Cloudflare does not report, or
reports as null, has the default of 1. `observability.head_sampling_rate` is the
log rate when `observability.logs.head_sampling_rate` is absent. An upload
sends the same value as `observability.enabled` and `observability.logs.enabled`,
so each is read on its own, and `observability.enabled` is the value of
`observability.logs.enabled` when that is absent. Invocation logs are on unless
`observability.logs.invocation_logs` is false, as the config reader assumes.
*/
function liveObservabilitySettings(
	observability: z.infer<typeof liveObservabilitySchema>
): Pick<
	ScriptConfiguration,
	| 'logSamplingRate'
	| 'traceSamplingRate'
	| 'tracesEnabled'
	| 'observabilityEnabled'
	| 'logsEnabled'
	| 'invocationLogs'
> {
	const logRate =
		observability?.logs?.head_sampling_rate ??
		observability?.head_sampling_rate;

	return {
		logSamplingRate: logRate ?? 1,
		traceSamplingRate: observability?.traces?.head_sampling_rate ?? 1,
		tracesEnabled: observability?.traces?.enabled ?? false,
		observabilityEnabled: observability?.enabled ?? false,
		logsEnabled:
			observability?.logs?.enabled ?? observability?.enabled ?? false,
		invocationLogs: observability?.logs?.invocation_logs ?? true
	};
}

export interface ScriptConfiguration {
	readonly buildVersion?: string;
	readonly bindings: readonly unknown[];
	readonly cacheEnabled: boolean;
	readonly crossVersionCache: boolean;
	readonly logSamplingRate: number;
	readonly traceSamplingRate: number;
	readonly tracesEnabled: boolean;
	readonly observabilityEnabled: boolean;
	readonly logsEnabled: boolean;
	readonly invocationLogs: boolean;
}

// One version of a script, and the share of requests its deployment sends to
// that version. A gradual deployment splits traffic between versions, so a
// single entry at 100 means every request reaches one version.
export interface DeployedVersion {
	readonly versionId: string;
	readonly percentage: number;
}

export interface WorkersDevelopmentRoutes {
	readonly workersDev: boolean;
	readonly previewUrls: boolean;
}

/**
The custom domain that a script keeps. `zoneId` is needed only to attach a
domain that the script does not have yet.
*/
export interface CustomDomain {
	readonly hostname: string;
	readonly zoneId: ZoneId | undefined;
}

/**
The result of `setCustomDomain`. `zone-missing` means that the script does not
have the domain and no zone was given to attach it in, so the call changed
nothing.
*/
export type CustomDomainOutcome = 'set' | 'zone-missing';

export interface TokenPermissionGroup {
	readonly id: string;
	readonly name: string;
}

export interface TokenPolicyInput {
	readonly permissionGroupIds: readonly string[];
	readonly resources: Readonly<Record<string, string>>;
}

export interface CreatedApiToken {
	readonly id: string;
	/**
	The secret value, which Cloudflare returns only on creation or rotation.
	*/
	readonly value: string;
}

export interface WorkerLogQuery {
	readonly needle: string;
	readonly fromMs: number;
	readonly toMs: number;
	readonly limit: number;
}

export interface WorkerLogEvent {
	readonly message: string | undefined;
	readonly error: string | undefined;
	readonly source: string;
}

/**
An existing account resource, and whether anything uses it.
*/
export interface AccountResource {
	readonly isUsed: boolean;
}

/**
The routes of a hostname's zone that the deploy could not list. The reason
is `zone-unavailable` when the token cannot see the zone, and
`permission-denied` when the token sees it but may not list its routes.
*/
export interface UncheckedRoutes {
	readonly kind: 'zone-unavailable' | 'permission-denied';
}

/**
Whether the routes were listed, which narrows them to the Workers that the
matching routes run. An empty list means the zone has no matching route.
*/
export function areRoutesListed(
	routes: readonly ScriptName[] | UncheckedRoutes
): routes is readonly ScriptName[] {
	return Array.isArray(routes);
}

/**
The Workers that serve a hostname. Cloudflare runs the Workers of matching
routes in front of the custom-domain Worker. `routes` says why the deploy
could not list them when the token cannot see the zone or may not list its
routes.
*/
export interface HostnameWorkers {
	readonly customDomain: ScriptName | undefined;
	readonly routes: readonly ScriptName[] | UncheckedRoutes;
}

/**
The Cloudflare operations the deploy pipeline performs, as a narrow interface
over the official SDK. Resource-creation methods return the live id and are
safe to call when the resource already exists.
*/
export interface CloudflareApi {
	listAccounts(): Promise<AccountSummary[]>;

	/**
	Lists account subscriptions for plan detection. Lookup failures produce a
	typed result; request cancellation propagates. Pass the run's signal so
	the SDK can distinguish cancellation from other request failures.
	*/
	listAccountSubscriptions(signal?: AbortSignal): Promise<AccountSubscriptions>;

	r2BucketExists(name: string): Promise<boolean>;
	/**
	The bucket called `name`, or `undefined` when it does not exist.
	`isUsed` is true when it contains an object.
	*/
	findR2Bucket(name: string): Promise<AccountResource | undefined>;
	/**
	The KV namespace with the title, or `undefined` when none has it.
	`isUsed` is true when it contains a key.
	*/
	findKvNamespace(
		title: string
	): Promise<(AccountResource & { readonly id: KvNamespaceId }) | undefined>;
	/**
	The queue called `name`, or `undefined` when it does not exist.
	`isUsed` is true when a producer writes to it or a consumer reads it.
	`deadLetterOf` lists the Workers whose consumers use it as their
	dead-letter queue; it is empty when `isUsed` is true, because a used
	queue is refused regardless.
	*/
	findQueue(
		name: string
	): Promise<
		| (AccountResource & { readonly deadLetterOf: readonly ScriptName[] })
		| undefined
	>;
	ensureR2Bucket(name: string): Promise<void>;
	/**
	Configures the one-day legacy staging rule and publication staging's
	seven-day expiry and 48-hour multipart abort. Refuses overlapping rules
	that reclaim publication staging earlier. The bucket must already exist.
	*/
	ensureStagingLifecycleRule(bucketName: string): Promise<void>;
	findD1Database(name: string): Promise<DatabaseId | undefined>;
	/**
	`undefined` when Cloudflare reports no database with this id.
	*/
	findD1DatabaseName(databaseId: DatabaseId): Promise<string | undefined>;
	ensureD1Database(name: string): Promise<DatabaseId>;
	ensureKvNamespace(title: string): Promise<KvNamespaceId>;
	ensureQueue(name: string): Promise<QueueId>;
	/**
	The dead-letter queue of the script's consumer on the queue `queueName`,
	or `undefined` when the queue does not exist, the script has no consumer
	on it, or the consumer has no dead-letter queue. Cloudflare reports a
	missing dead-letter queue as an empty name.
	*/
	findConsumerDeadLetterQueue(
		queueName: string,
		scriptName: ScriptName
	): Promise<string | undefined>;

	d1QueryBatch(
		databaseId: DatabaseId,
		statements: readonly D1Statement[]
	): Promise<void>;
	/**
	Runs one read query and returns the first column of each row. A row whose
	first column is not a string is left out.
	*/
	d1QueryRows(databaseId: DatabaseId, sql: string): Promise<string[]>;

	/**
	The live bindings and cache settings needed for deployment convergence.
	Returns `undefined` when the script is not deployed.
	*/
	getScriptConfiguration(
		scriptName: ScriptName
	): Promise<ScriptConfiguration | undefined>;
	uploadScript(
		scriptName: ScriptName,
		metadata: ScriptMetadata,
		bundle: WorkerBundle
	): Promise<void>;

	/**
	The traffic split of the script's newest deployment. Empty when the script
	has never been deployed.
	*/
	listDeployedVersions(scriptName: ScriptName): Promise<DeployedVersion[]>;

	ensureQueueConsumer(
		queueId: QueueId,
		scriptName: ScriptName,
		settings: QueueConsumerSettings
	): Promise<void>;
	/**
	The script's cron triggers, in the order that Cloudflare reports them.
	Empty when the script is not deployed.
	*/
	listSchedules(scriptName: ScriptName): Promise<string[]>;
	ensureSchedules(
		scriptName: ScriptName,
		crons: readonly string[]
	): Promise<void>;
	putSecret(scriptName: ScriptName, secret: WorkerSecret): Promise<void>;
	/**
	Removes a secret; one that is already absent counts as removed.
	*/
	deleteSecret(scriptName: ScriptName, name: string): Promise<void>;
	listScriptSecrets(scriptName: ScriptName): Promise<string[]>;
	/**
	The names of every Worker script on the account.
	*/
	listScriptNames(): Promise<ScriptName[]>;

	findZoneId(name: string): Promise<ZoneId | undefined>;
	findCustomDomain(scriptName: ScriptName): Promise<string | undefined>;
	/**
	The hostnames of every custom domain routed to the script.
	*/
	listCustomDomains(scriptName: ScriptName): Promise<string[]>;
	/**
	The Workers that serve `hostname`: the Worker whose custom domain it is
	on the account, and the Workers of the routes in the zone `zoneId` that
	match it. Hostnames are compared in lower case.
	*/
	findHostnameWorkers(
		hostname: string,
		zoneId: ZoneId | undefined
	): Promise<HostnameWorkers>;
	setCustomDomain(
		scriptName: ScriptName,
		domain: CustomDomain | undefined
	): Promise<CustomDomainOutcome>;

	listTokenPermissionGroups(): Promise<TokenPermissionGroup[]>;
	findApiTokenId(name: string): Promise<string | undefined>;
	createApiToken(
		name: string,
		policy: TokenPolicyInput
	): Promise<CreatedApiToken>;
	rollApiTokenSecret(tokenId: string): Promise<string>;

	getWorkersDevSubdomain(): Promise<string | undefined>;
	setWorkersDevRoutes(
		scriptName: ScriptName,
		routes: WorkersDevelopmentRoutes
	): Promise<void>;

	/**
	Recent Workers Observability log events matching a full-text needle in a
	time window. Returns an empty array when observability is off or no event
	matches yet, since ingestion lags the request by a few seconds.
	*/
	queryWorkerLogs(query: WorkerLogQuery): Promise<readonly WorkerLogEvent[]>;
}

interface CloudflarePage<T> {
	getPaginatedItems(): T[];
	hasNextPage(): boolean;
	getNextPage(): Promise<CloudflarePage<T>>;
}

export const maximumCloudflareCollectionItems = 10_000;
export const maximumCloudflareCollectionPages = 100;

function progressiveCloudflarePage<T>(
	page: CloudflarePage<T>
): ProgressivePage<T> {
	return {
		items: page.getPaginatedItems(),
		...(page.hasNextPage() && {
			next: async () => progressiveCloudflarePage(await page.getNextPage())
		})
	};
}

function cloudflareCollectionLimits(description: string) {
	return {
		description,
		maximumItems: maximumCloudflareCollectionItems,
		maximumPages: maximumCloudflareCollectionPages
	};
}

async function findCloudflareItem<T>(
	firstPage: PromiseLike<CloudflarePage<T>>,
	isMatch: (item: T) => boolean,
	description: string
): Promise<T | undefined> {
	return findProgressively(
		progressiveCloudflarePage(await firstPage),
		isMatch,
		cloudflareCollectionLimits(description)
	);
}

async function filterCloudflareItems<T>(
	firstPage: PromiseLike<CloudflarePage<T>>,
	isMatch: (item: T) => boolean,
	description: string
): Promise<T[]> {
	return filterProgressively(
		progressiveCloudflarePage(await firstPage),
		isMatch,
		cloudflareCollectionLimits(description)
	);
}

const lifecyclePrefixSchema = z.string().default('');

/**
A queue consumer as the live API returns it. The published schema (and the
SDK's types) say the Worker is identified by `script_name`. The live
endpoint returns `script`, or `service` for service bindings. Wrangler also
matches these live fields. The schema accepts all three field names and does
not depend on the SDK's response types.
*/
const liveConsumerSchema = z.object({
	type: z.string().optional(),
	consumer_id: z.string().optional(),
	script_name: z.string().optional(),
	script: z.string().optional(),
	service: z.string().optional(),
	dead_letter_queue: z.string().optional(),
	settings: z
		.object({
			batch_size: z.number().optional(),
			max_wait_time_ms: z.number().optional(),
			max_retries: z.number().optional(),
			max_concurrency: z.number().nullable().optional()
		})
		.optional()
});
const liveSubscriptionSchema = z.object({
	state: z.string().optional(),
	rate_plan: z.object({ id: z.string().optional() }).loose().optional()
});

const liveDeployedVersionSchema = z.object({
	version_id: z.string(),
	percentage: z.number()
});

const liveDeploymentSchema = z.object({
	created_on: z.string(),
	versions: z.array(liveDeployedVersionSchema)
});

/**
Whether Cloudflare rejected the request with an authentication or
authorisation error.
*/
function isTokenRefusal(error: unknown): boolean {
	return (
		error instanceof Cloudflare.APIError &&
		(error.status === StatusCodes.FORBIDDEN ||
			error.status === StatusCodes.UNAUTHORIZED)
	);
}

const defaultQueueBatchSize = 10;
const defaultQueueBatchWaitMilliseconds = 5000;
const defaultQueueRetries = 3;

/**
Whether a live queue consumer uses the configured values, or Cloudflare's
documented defaults for settings the deployment omits.
*/
function isConsumerSettled(
	existing: {
		readonly settings?: {
			readonly batch_size?: number;
			readonly max_wait_time_ms?: number;
			readonly max_retries?: number;
			readonly max_concurrency?: number | null;
		};
		readonly dead_letter_queue?: string;
	},
	desired: QueueConsumerSettings
): boolean {
	const liveMaxConcurrency = existing.settings?.max_concurrency;
	const effectiveMaxConcurrency =
		typeof liveMaxConcurrency === 'number' ? liveMaxConcurrency : undefined;

	return (
		(existing.settings?.batch_size ?? defaultQueueBatchSize) ===
			(desired.maxBatchSize ?? defaultQueueBatchSize) &&
		(existing.settings?.max_wait_time_ms ??
			defaultQueueBatchWaitMilliseconds) ===
			(desired.maxBatchTimeout === undefined
				? defaultQueueBatchWaitMilliseconds
				: desired.maxBatchTimeout * 1000) &&
		(existing.settings?.max_retries ?? defaultQueueRetries) ===
			(desired.maxRetries ?? defaultQueueRetries) &&
		effectiveMaxConcurrency === desired.maxConcurrency &&
		(existing.dead_letter_queue ?? '') === (desired.deadLetterQueue ?? '')
	);
}

const consumerListConcurrency = 6;

const stagingPrefix = 'staging/';
const stagingReclaimRuleId = 'cupboard-staging-reclaim';
const oneDayInSeconds = 24 * 60 * 60;

/**
The lifecycle rule reclaiming a push's transient staging objects: it expires
anything under `staging/` a day after it is written, and aborts incomplete
multipart uploads there a day after they begin. An abandoned incomplete
multipart upload is not a listable object, so this rule is the only thing
that can recover its storage.
*/
function stagingReclaimRule(): LifecycleUpdateParams.Rule {
	return {
		id: stagingReclaimRuleId,
		enabled: true,
		conditions: { prefix: stagingPrefix },
		deleteObjectsTransition: {
			condition: { type: 'Age', maxAge: oneDayInSeconds }
		},
		abortMultipartUploadsTransition: {
			condition: { type: 'Age', maxAge: oneDayInSeconds }
		}
	};
}

// The subset of a lifecycle rule this deploy owns. Projecting both the stored
// and desired rule down to it makes the idempotency check ignore fields R2 adds
// on its own.
interface ManagedLifecycleFields {
	readonly id?: string;
	readonly enabled?: boolean;
	readonly conditions?: { readonly prefix?: string };
	readonly deleteObjectsTransition?: unknown;
	readonly abortMultipartUploadsTransition?: unknown;
}

function managedLifecycleFields(rule: ManagedLifecycleFields): {
	id: string | undefined;
	enabled: boolean | undefined;
	prefix: string | undefined;
	deleteObjectsTransition: unknown;
	abortMultipartUploadsTransition: unknown;
} {
	return {
		id: rule.id,
		enabled: rule.enabled,
		prefix: rule.conditions?.prefix,
		deleteObjectsTransition: rule.deleteObjectsTransition,
		abortMultipartUploadsTransition: rule.abortMultipartUploadsTransition
	};
}

/**
Whether a Workers route pattern, such as `cache.example.com/*` or
`*.example.com/api/*`, matches requests to `hostname`. A leading `*` in the
host matches any prefix, so `*example.com` matches `example.com` and every
subdomain.
*/
function doesRouteMatchHost(pattern: string, hostname: string): boolean {
	const withoutScheme = pattern.replace(/^https?:\/\//, '');
	const host = (withoutScheme.split('/', 1)[0] ?? '').toLowerCase();

	return host.startsWith('*')
		? hostname.endsWith(host.slice(1))
		: host === hostname;
}

/**
A D1 query response has no `results`. The caller cannot tell it from a query
that found no rows, so the read fails.
*/
export class D1QueryResultsMissingError extends CliError {
	constructor() {
		super('The D1 query response did not include its results.');
		this.name = 'D1QueryResultsMissingError';
	}
}

/**
The real {@link CloudflareApi}, backed by the official SDK. Resource creators
look the resource up by name first and create it only when absent, so a
re-run converges; existing resources are updated in place.
*/
export function createCloudflareApi(
	client: Cloudflare,
	accountId: CloudflareAccountId
): CloudflareApi {
	const account = { account_id: accountId };

	const isBucketPresent = async (name: string): Promise<boolean> => {
		try {
			await client.r2.buckets.get(name, account);

			return true;
		} catch (error) {
			if (error instanceof NotFoundError) {
				return false;
			}

			throw error;
		}
	};

	const findQueueId = async (name: string): Promise<QueueId | undefined> => {
		const existing = await findCloudflareItem(
			client.queues.list(account),
			(queue) => queue.queue_name === name,
			'Cloudflare queue list'
		);

		return existing?.queue_id === undefined
			? undefined
			: queueIdSchema.parse(existing.queue_id);
	};

	// The queue list and the consumers of each queue are read at most once in
	// a run, and only when a lookup needs them. A failed read is not kept, so
	// the next lookup reads again.
	let queueList: Promise<readonly Queue[]> | undefined;
	const listQueues = (): Promise<readonly Queue[]> => {
		if (queueList === undefined) {
			const listed = filterCloudflareItems(
				client.queues.list(account),
				() => true,
				'Cloudflare queue list'
			);
			queueList = listed;
			void listed.catch(() => {
				queueList = undefined;
			});
		}

		return queueList;
	};
	const queueConsumers = new Map<string, Promise<readonly unknown[]>>();
	const consumersOf = (queueId: string): Promise<readonly unknown[]> => {
		const existing = queueConsumers.get(queueId);

		if (existing !== undefined) {
			return existing;
		}

		const read = filterCloudflareItems(
			client.queues.consumers.list(queueId, account),
			() => true,
			'Cloudflare queue consumer list'
		);
		queueConsumers.set(queueId, read);
		void read.catch(() => {
			queueConsumers.delete(queueId);
		});

		return read;
	};
	// The consumers of a queue that was deleted after the list cannot be read,
	// and that queue has no consumers to report.
	const consumersOfListedQueue = async (
		queueId: string
	): Promise<readonly unknown[]> => {
		try {
			return await consumersOf(queueId);
		} catch (error) {
			if (error instanceof NotFoundError) {
				return [];
			}

			throw error;
		}
	};

	const listSchedules = async (scriptName: ScriptName): Promise<string[]> => {
		try {
			const current = await client.workers.scripts.schedules.get(
				scriptName,
				account
			);

			return current.schedules.map((schedule) => schedule.cron);
		} catch (error) {
			if (error instanceof NotFoundError) {
				return [];
			}

			throw error;
		}
	};

	type LiveConsumer = z.infer<typeof liveConsumerSchema>;

	const findWorkerConsumer = async (
		queueId: QueueId,
		scriptName: ScriptName
	): Promise<LiveConsumer | undefined> => {
		const existing = await findCloudflareItem(
			client.queues.consumers.list(queueId, account),
			(consumer) => {
				const parsed = liveConsumerSchema.safeParse(consumer);

				return (
					parsed.success &&
					(parsed.data.type === undefined || parsed.data.type === 'worker') &&
					[
						parsed.data.script_name,
						parsed.data.script,
						parsed.data.service
					].includes(scriptName)
				);
			},
			'Cloudflare queue consumer list'
		);

		return existing === undefined
			? undefined
			: liveConsumerSchema.parse(existing);
	};

	return {
		async listAccounts() {
			const accounts = await filterCloudflareItems(
				client.accounts.list(),
				() => true,
				'Cloudflare account list'
			);

			return accounts.map((item) => ({
				id: cloudflareAccountIdSchema.parse(item.id),
				name: item.name
			}));
		},

		async listAccountSubscriptions(signal) {
			let listed: unknown[];

			try {
				listed = await filterCloudflareItems(
					client.accounts.subscriptions.get(account, {
						...(signal !== undefined && { signal })
					}),
					() => true,
					'Cloudflare account subscription list'
				);
			} catch (error) {
				if (error instanceof Cloudflare.APIUserAbortError) {
					throw error;
				}

				return {
					kind: isTokenRefusal(error)
						? ('unreadable' as const)
						: ('unavailable' as const)
				};
			}

			const parsed = z.array(liveSubscriptionSchema).safeParse(listed);

			return parsed.success
				? {
						kind: 'listed' as const,
						subscriptions: parsed.data.map((subscription) => ({
							state: subscription.state,
							ratePlanId: subscription.rate_plan?.id
						}))
					}
				: { kind: 'unparsed' as const };
		},

		r2BucketExists: isBucketPresent,

		async listScriptNames() {
			const scripts = await filterCloudflareItems(
				client.workers.scripts.list(account),
				() => true,
				'Cloudflare Worker script list'
			);

			const names: ScriptName[] = [];

			for (const script of scripts) {
				if (script.id !== undefined) {
					names.push(scriptNameSchema.parse(script.id));
				}
			}

			return names;
		},

		async findR2Bucket(name) {
			if (!(await isBucketPresent(name))) {
				return;
			}

			const objects = await client.r2.buckets.objects.list(name, {
				...account,
				per_page: 1
			});

			return { isUsed: objects.getPaginatedItems().length > 0 };
		},

		async findKvNamespace(title) {
			const existing = await findCloudflareItem(
				client.kv.namespaces.list(account),
				(namespace) => namespace.title === title,
				'Cloudflare KV namespace list'
			);

			if (existing?.id === undefined) {
				return;
			}

			const keys = await client.kv.namespaces.keys.list(existing.id, {
				...account,
				limit: 10
			});

			return {
				id: kvNamespaceIdSchema.parse(existing.id),
				isUsed: keys.getPaginatedItems().length > 0
			};
		},

		async findQueue(name) {
			const queues = await listQueues();
			const queue = queues.find((item) => item.queue_name === name);

			if (queue?.queue_id === undefined) {
				return;
			}

			const producers = queue.producers_total_count ?? queue.producers?.length;

			if (producers !== undefined && producers > 0) {
				return { isUsed: true, deadLetterOf: [] };
			}

			let ownConsumers: readonly unknown[];

			try {
				ownConsumers = await consumersOf(queue.queue_id);
			} catch (error) {
				// A 404 here means that the queue was deleted after the list was
				// read, so report it as absent.
				if (error instanceof NotFoundError) {
					return;
				}

				throw error;
			}

			if (ownConsumers.length > 0) {
				return { isUsed: true, deadLetterOf: [] };
			}

			const otherQueueIds: string[] = [];

			for (const item of queues) {
				if (item.queue_id !== undefined && item.queue_id !== queue.queue_id) {
					otherQueueIds.push(item.queue_id);
				}
			}

			const consumers = await mapWithConcurrency(
				otherQueueIds,
				consumerListConcurrency,
				consumersOfListedQueue
			);
			const deadLetterOf: ScriptName[] = [];

			for (const consumer of consumers.flat()) {
				const parsed = liveConsumerSchema.safeParse(consumer);

				if (!parsed.success || parsed.data.dead_letter_queue !== name) {
					continue;
				}

				const script =
					parsed.data.script_name ?? parsed.data.script ?? parsed.data.service;

				if (script !== undefined) {
					deadLetterOf.push(scriptNameSchema.parse(script));
				}
			}

			return { isUsed: false, deadLetterOf };
		},

		async ensureR2Bucket(name) {
			if (await isBucketPresent(name)) {
				return;
			}

			await client.r2.buckets.create({ ...account, name });
		},

		async ensureStagingLifecycleRule(bucketName) {
			const desired = [
				stagingReclaimRule(),
				{
					id: 'cupboard-publication-staging-reclaim',
					enabled: true,
					conditions: { prefix: publicationStagingPrefix },
					deleteObjectsTransition: {
						condition: {
							type: 'Age' as const,
							maxAge: publicationLifecycleSeconds
						}
					},
					abortMultipartUploadsTransition: {
						condition: {
							type: 'Age' as const,
							maxAge: publicationMultipartSeconds
						}
					}
				}
			];
			const current = await client.r2.buckets.lifecycle.get(
				bucketName,
				account
			);
			const rules = current.rules ?? [];
			const others = rules.filter((rule) =>
				desired.every((managed) => managed.id !== rule.id)
			);
			for (const rule of others) {
				const prefix = lifecyclePrefixSchema.parse(rule.conditions.prefix);
				if (
					!rule.enabled ||
					(!publicationStagingPrefix.startsWith(prefix) &&
						!prefix.startsWith(publicationStagingPrefix))
				) {
					continue;
				}
				const expiry = rule.deleteObjectsTransition?.condition;
				const abort = rule.abortMultipartUploadsTransition?.condition;
				if (
					(expiry !== undefined &&
						(expiry.type !== 'Age' ||
							expiry.maxAge < publicationLifecycleSeconds)) ||
					(abort !== undefined && abort.maxAge < publicationMultipartSeconds)
				) {
					throw new Error(
						`R2 lifecycle rule ${rule.id} reclaims publication staging earlier than the supported recovery bound. Change that rule before deployment.`
					);
				}
			}
			if (
				desired.every((rule) => {
					const existing = rules.find(
						(currentRule) => currentRule.id === rule.id
					);
					return (
						existing !== undefined &&
						isDeepStrictEqual(
							managedLifecycleFields(existing),
							managedLifecycleFields(rule)
						)
					);
				})
			) {
				return;
			}
			await client.r2.buckets.lifecycle.update(bucketName, {
				...account,
				rules: [...others, ...desired]
			});
		},

		async findD1Database(name) {
			const existing = await findCloudflareItem(
				client.d1.database.list({ ...account, name }),
				(database) => database.name === name,
				'Cloudflare D1 database list'
			);
			return existing?.uuid === undefined
				? undefined
				: databaseIdSchema.parse(existing.uuid);
		},

		async findD1DatabaseName(databaseId) {
			try {
				const database = await client.d1.database.get(databaseId, account);

				return database.name;
			} catch (error) {
				if (error instanceof NotFoundError) {
					return;
				}

				throw error;
			}
		},

		async ensureD1Database(name) {
			const existing = await findCloudflareItem(
				client.d1.database.list({ ...account, name }),
				(database) => database.name === name,
				'Cloudflare D1 database list'
			);

			if (existing?.uuid !== undefined) {
				return databaseIdSchema.parse(existing.uuid);
			}

			const created = await client.d1.database.create({ ...account, name });

			return databaseIdSchema.parse(created.uuid ?? '');
		},

		async ensureKvNamespace(title) {
			const existing = await findCloudflareItem(
				client.kv.namespaces.list(account),
				(namespace) => namespace.title === title,
				'Cloudflare KV namespace list'
			);

			if (existing?.id !== undefined) {
				return kvNamespaceIdSchema.parse(existing.id);
			}

			const created = await client.kv.namespaces.create({ ...account, title });

			return kvNamespaceIdSchema.parse(created.id);
		},

		async ensureQueue(name) {
			const existing = await findQueueId(name);

			if (existing !== undefined) {
				return existing;
			}

			const created = await client.queues.create({
				...account,
				queue_name: name
			});

			return queueIdSchema.parse(created.queue_id ?? '');
		},

		async findConsumerDeadLetterQueue(queueName, scriptName) {
			const queueId = await findQueueId(queueName);

			if (queueId === undefined) {
				return;
			}

			const consumer = await findWorkerConsumer(queueId, scriptName);
			const deadLetterQueue = consumer?.dead_letter_queue;

			return deadLetterQueue === '' ? undefined : deadLetterQueue;
		},

		async d1QueryBatch(databaseId, statements) {
			const batch = statements.map((statement) =>
				typeof statement === 'string' ? { sql: statement } : statement
			);

			// The generated SDK accepts only string parameters. Request options
			// preserve the numeric and null bindings supported by D1.
			await client.d1.database.query(
				databaseId,
				{ ...account, batch: batch.map(({ sql }) => ({ sql })) },
				{ body: { batch } }
			);
		},

		async d1QueryRows(databaseId, sql) {
			const response = await client.d1.database.query(databaseId, {
				...account,
				sql
			});

			const rows: string[] = [];

			for (const result of response.result) {
				// A query that returns no rows still has an empty `results`, so a
				// response without it is not an empty answer.
				if (result.results === undefined) {
					throw new D1QueryResultsMissingError();
				}

				for (const record of result.results) {
					// Read the first column by position, so a caller can pass any
					// single-column query without aliasing the column.
					const [value] = Object.values(record as Record<string, unknown>);

					if (typeof value === 'string') {
						rows.push(value);
					}
				}
			}

			return rows;
		},

		async getScriptConfiguration(scriptName) {
			try {
				const settings =
					await client.workers.scripts.scriptAndVersionSettings.get(
						scriptName,
						account
					);
				// Cloudflare returns cache_options here, but the pinned SDK's
				// response type omits it.
				const parsed = z
					.object({
						annotations: z
							.object({ 'workers/tag': z.string().optional() })
							.optional(),
						bindings: z.array(z.unknown()).default([]),
						cache_options: z
							.object({
								enabled: z.boolean(),
								cross_version_cache: z.boolean().optional()
							})
							.optional(),
						observability: liveObservabilitySchema
					})
					.parse(settings);

				return {
					...(parsed.annotations?.['workers/tag'] !== undefined && {
						buildVersion: parsed.annotations['workers/tag']
					}),
					bindings: parsed.bindings,
					cacheEnabled: parsed.cache_options?.enabled ?? false,
					crossVersionCache: parsed.cache_options?.cross_version_cache ?? false,
					...liveObservabilitySettings(parsed.observability)
				};
			} catch (error) {
				if (error instanceof NotFoundError) {
					return;
				}

				throw error;
			}
		},

		async uploadScript(scriptName, metadata, bundle) {
			const form = new FormData();
			form.append(
				'metadata',
				new File([JSON.stringify(metadata)], 'metadata', {
					type: 'application/json'
				})
			);
			form.append(
				bundle.mainModule,
				new File([bundle.code], bundle.mainModule, {
					type: 'application/javascript+module'
				})
			);

			// The generated update method models these as nested fields, but the
			// Worker upload API requires the metadata and module as named parts.
			await client.put(
				`/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(scriptName)}`,
				{ body: form }
			);
		},

		async listDeployedVersions(scriptName) {
			try {
				const page = await client.workers.scripts.deployments.list(
					scriptName,
					account
				);
				// The API uses result.deployments; the SDK's pagination expects
				// result.items.
				const { deployments } = z
					.object({ deployments: z.array(liveDeploymentSchema) })
					.parse(page.result);
				const newest = deployments.toSorted((left, right) =>
					right.created_on.localeCompare(left.created_on)
				)[0];

				return (newest?.versions ?? []).map((version) => ({
					versionId: version.version_id,
					percentage: version.percentage
				}));
			} catch (error) {
				if (error instanceof NotFoundError) {
					return [];
				}

				throw error;
			}
		},

		async ensureQueueConsumer(queueId, scriptName, settings) {
			const body = {
				...account,
				type: 'worker' as const,
				script_name: scriptName,
				settings: {
					...(settings.maxBatchSize !== undefined && {
						batch_size: settings.maxBatchSize
					}),
					...(settings.maxBatchTimeout !== undefined && {
						max_wait_time_ms: settings.maxBatchTimeout * 1000
					}),
					...(settings.maxRetries !== undefined && {
						max_retries: settings.maxRetries
					}),
					...(settings.maxConcurrency !== undefined && {
						max_concurrency: settings.maxConcurrency
					})
				},
				...(settings.deadLetterQueue !== undefined && {
					dead_letter_queue: settings.deadLetterQueue
				})
			};

			const existing = await findWorkerConsumer(queueId, scriptName);

			if (existing === undefined) {
				await client.queues.consumers.create(queueId, body);
				return;
			}

			if (isConsumerSettled(existing, settings)) {
				return;
			}

			if (existing.consumer_id === undefined || existing.consumer_id === '') {
				throw new QueueConsumerIdMissingError(queueId, scriptName);
			}

			// This endpoint is PUT, so omitted settings return to their platform
			// defaults when a deployment removes them.
			await client.queues.consumers.update(existing.consumer_id, {
				...body,
				queue_id: queueId
			});
		},

		listSchedules,

		async ensureSchedules(scriptName, crons) {
			const live = await listSchedules(scriptName);

			if (
				live.length === crons.length &&
				live.every((cron, index) => cron === crons[index])
			) {
				return;
			}

			await client.workers.scripts.schedules.update(scriptName, {
				...account,
				body: crons.map((cron) => ({ cron }))
			});
		},

		async putSecret(scriptName, secret) {
			await client.workers.scripts.secrets.update(scriptName, {
				...account,
				name: secret.name,
				text: secret.text,
				type: 'secret_text'
			});
		},

		async deleteSecret(scriptName, name) {
			try {
				await client.workers.scripts.secrets.delete(name, {
					...account,
					script_name: scriptName
				});
			} catch (error) {
				if (!(error instanceof NotFoundError)) {
					throw error;
				}
			}
		},

		async listScriptSecrets(scriptName) {
			try {
				const secrets = await filterCloudflareItems(
					client.workers.scripts.secrets.list(scriptName, account),
					() => true,
					'Cloudflare Worker secret list'
				);

				return secrets.map((secret) => secret.name);
			} catch (error) {
				// A script that has not been deployed yet has no secrets to list.
				if (
					error instanceof Error &&
					'status' in error &&
					error.status === StatusCodes.NOT_FOUND
				) {
					return [];
				}

				throw error;
			}
		},

		async findZoneId(name) {
			const zone = await findCloudflareItem(
				client.zones.list({ name, account: { id: accountId } }),
				(item) => item.name === name && item.account.id === accountId,
				'Cloudflare zone list'
			);

			return zone === undefined ? undefined : zoneIdSchema.parse(zone.id);
		},

		async findCustomDomain(scriptName) {
			const existing = await findCloudflareItem(
				client.workers.domains.list(account),
				(domain) => domain.service === scriptName,
				'Cloudflare Worker domain list'
			);

			return existing?.hostname;
		},

		async listCustomDomains(scriptName) {
			const domains = await filterCloudflareItems(
				client.workers.domains.list(account),
				(domain) => domain.service === scriptName,
				'Cloudflare Worker domain list'
			);

			return domains.map((domain) => domain.hostname);
		},

		async findHostnameWorkers(hostname, zoneId) {
			const normalised = hostname.toLowerCase();
			const domain = await findCloudflareItem(
				client.workers.domains.list(account),
				(item) => item.hostname.toLowerCase() === normalised,
				'Cloudflare Worker domain list'
			);
			const customDomain =
				domain === undefined
					? undefined
					: scriptNameSchema.parse(domain.service);

			if (zoneId === undefined) {
				return { customDomain, routes: { kind: 'zone-unavailable' } };
			}

			let routes: RouteListResponse[];

			try {
				routes = await filterCloudflareItems(
					client.workers.routes.list({ zone_id: zoneId }),
					(route) => doesRouteMatchHost(route.pattern, normalised),
					'Cloudflare Worker route list'
				);
			} catch (error) {
				if (isTokenRefusal(error)) {
					return { customDomain, routes: { kind: 'permission-denied' } };
				}

				throw error;
			}

			const routeScripts = new Set(
				routes.flatMap((route) => route.script ?? [])
			);

			return {
				customDomain,
				routes: [...routeScripts].map((script) =>
					scriptNameSchema.parse(script)
				)
			};
		},

		async setCustomDomain(scriptName, desired) {
			const current = await filterCloudflareItems(
				client.workers.domains.list(account),
				(domain) => domain.service === scriptName,
				'Cloudflare Worker domain list'
			);

			if (
				desired !== undefined &&
				current.every((domain) => domain.hostname !== desired.hostname)
			) {
				if (desired.zoneId === undefined) {
					return 'zone-missing';
				}

				await client.workers.domains.update({
					...account,
					hostname: desired.hostname,
					zone_id: desired.zoneId,
					service: scriptName
				});
			}

			for (const domain of current) {
				if (domain.hostname === desired?.hostname) {
					continue;
				}

				await client.workers.domains.delete(domain.id, account);
			}

			return 'set';
		},

		async listTokenPermissionGroups() {
			const groups = await filterCloudflareItems(
				client.accounts.tokens.permissionGroups.list(account),
				(group) => group.id !== undefined && group.name !== undefined,
				'Cloudflare token permission group list'
			);

			return groups.map((group) => ({
				id: group.id ?? '',
				name: group.name ?? ''
			}));
		},

		async findApiTokenId(name) {
			const existing = await findCloudflareItem(
				client.accounts.tokens.list(account),
				(token) => token.name === name,
				'Cloudflare API token list'
			);

			return existing?.id;
		},

		async createApiToken(name, policy) {
			const created = await client.accounts.tokens.create({
				...account,
				name,
				policies: [
					{
						effect: 'allow',
						permission_groups: policy.permissionGroupIds.map((id) => ({
							id
						})),
						resources: { ...policy.resources }
					}
				]
			});

			return { id: created.id ?? '', value: created.value ?? '' };
		},

		rollApiTokenSecret: async (tokenId) =>
			client.accounts.tokens.value.update(tokenId, account),

		async getWorkersDevSubdomain() {
			try {
				const response = await client.workers.subdomains.get(account);

				return response.subdomain === '' ? undefined : response.subdomain;
			} catch (error) {
				if (error instanceof NotFoundError) {
					return;
				}

				throw error;
			}
		},

		async setWorkersDevRoutes(scriptName, routes) {
			await client.workers.scripts.subdomain.create(scriptName, {
				...account,
				enabled: routes.workersDev,
				previews_enabled: routes.previewUrls
			});
		},

		async queryWorkerLogs(query) {
			const response = await client.workers.observability.telemetry.query({
				...account,
				queryId: 'cupboard-claim-failure',
				view: 'events',
				limit: query.limit,
				timeframe: { from: query.fromMs, to: query.toMs },
				parameters: { needle: { value: query.needle, matchCase: false } }
			});

			return (response.events?.events ?? []).map((event) => ({
				message: event.$metadata.message,
				error: event.$metadata.error,
				source:
					typeof event.source === 'string'
						? event.source
						: JSON.stringify(event.source)
			}));
		}
	};
}
