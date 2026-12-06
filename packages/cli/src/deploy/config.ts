import JSON5 from 'json5';
import { z } from 'zod';

import {
	kvNamespaceIdSchema,
	type RateLimitNamespaceId,
	rateLimitNamespaceIdSchema,
	type ScriptName,
	scriptNameSchema
} from './identifiers.ts';
import { controlWorker, tenantWorker } from './source.ts';

/**
A Durable Object binding. `scriptName` is set only for the cross-script
binding on the control Worker, which reaches the `CupboardServer` class
defined in the tenant script.
*/
export interface DurableObjectBinding {
	readonly binding: string;
	readonly className: string;
	readonly scriptName: ScriptName | undefined;
}

export interface R2Binding {
	readonly binding: string;
	readonly bucketName: string;
}

/**
A KV namespace binding. `title` is the account-level name this command
reconciles by, derived from the binding (the wrangler config only contains a
placeholder id).
*/
export interface KvBinding {
	readonly binding: string;
	readonly title: string;
}

export interface D1Binding {
	readonly binding: string;
	readonly databaseName: string;
	readonly migrationsDirectory?: string;
}

/**
A Workers rate-limit binding with a `simple` limit: `limit` requests for
each key in each `period` seconds.
*/
export interface RateLimitBinding {
	readonly binding: string;
	readonly namespaceId: RateLimitNamespaceId;
	readonly limit: number;
	readonly period: 10 | 60;
}

export interface QueueProducerBinding {
	readonly binding: string;
	readonly queue: string;
}

export interface ServiceBinding {
	readonly binding: string;
	readonly service: ScriptName;
	readonly entrypoint: string | undefined;
}

export interface QueueConsumerConfig {
	readonly queue: string;
	readonly maxBatchSize: number | undefined;
	readonly maxBatchTimeout: number | undefined;
	readonly maxRetries: number | undefined;
	readonly maxConcurrency: number | undefined;
	readonly deadLetterQueue: string | undefined;
}

type DurableObjectStorage = 'sqlite' | 'legacy-kv';

export type DurableObjectExport =
	| {
			readonly type: 'durable-object';
			readonly state?: 'created';
			readonly storage: DurableObjectStorage;
	  }
	| { readonly type: 'durable-object'; readonly state: 'deleted' }
	| {
			readonly type: 'durable-object';
			readonly state: 'renamed';
			readonly renamed_to: string;
	  }
	| {
			readonly type: 'durable-object';
			readonly state: 'transferred';
			readonly transferred_to: string;
	  }
	| {
			readonly type: 'durable-object';
			readonly state: 'expecting-transfer';
			readonly storage: DurableObjectStorage;
			readonly transfer_from: string;
	  };

export interface WorkerConfig {
	readonly name: ScriptName;
	readonly mainModule: string;
	readonly compatibilityDate: string;
	readonly compatibilityFlags: readonly string[];
	readonly cpuMs: number | undefined;
	readonly observability: boolean;
	/**
	Whether Workers Logs records an invocation log for each request.
	*/
	readonly invocationLogs: boolean;
	/**
	The fraction of invocations whose logs Workers Logs keeps, from 0 to 1.
	*/
	readonly logSamplingRate: number;
	readonly tracing: boolean;
	/**
	The fraction of invocations that Workers tracing traces, from 0 to 1.
	*/
	readonly traceSamplingRate: number;
	readonly vars: Readonly<Record<string, string>>;
	readonly durableObjects: readonly DurableObjectBinding[];
	readonly r2Buckets: readonly R2Binding[];
	readonly kvNamespaces: readonly KvBinding[];
	readonly d1Databases: readonly D1Binding[];
	readonly rateLimits: readonly RateLimitBinding[];
	readonly queueProducers: readonly QueueProducerBinding[];
	readonly queueConsumers: readonly QueueConsumerConfig[];
	readonly services: readonly ServiceBinding[];
	readonly cacheEnabled: boolean;
	readonly workersDev: boolean;
	readonly previewUrls: boolean;
	readonly crons: readonly string[];
	readonly exports: Readonly<Record<string, DurableObjectExport>>;
}

export interface DeploymentConfig {
	readonly control: WorkerConfig;
	readonly tenant: WorkerConfig;
}

// Account-level resource names (Workers, buckets, queues, databases) share
// Cloudflare's shape: lowercase letters, digits and inner hyphens.
function resourceName(what: string): z.ZodString {
	return z
		.string()
		.regex(
			/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/,
			`${what} must be lowercase letters, digits and hyphens (not at the ends)`
		)
		.max(63, `${what} must be at most 63 characters`);
}

export const workerNameSchema = resourceName('worker name');
const bucketName = resourceName('R2 bucket name').min(
	3,
	'R2 bucket name must be at least 3 characters'
);
const databaseName = resourceName('D1 database name');
const queueName = resourceName('queue name');

/**
KV namespace titles come from their bindings, so the interactive editor
accepts changes only for these account-level resources.
*/
export type EditableResourceKind = 'bucket' | 'database' | 'queue';

export const editableResourceKinds: readonly EditableResourceKind[] = [
	'bucket',
	'database',
	'queue'
];

/**
The kinds of account-level resource whose names follow Cloudflare's shared
shape. KV namespace titles are not included, because their limits differ.
*/
export type NamedResourceKind = EditableResourceKind | 'worker';

const nameSchemas: Record<NamedResourceKind, () => z.ZodString> = {
	worker: () => workerNameSchema,
	bucket: () => bucketName,
	database: () => databaseName,
	queue: () => queueName
};

/**
Uses the same schemas as the checked-in Wrangler configuration so an
interactive edit or a deployment name cannot create a value that the
configuration parser rejects.
*/
export function resourceNameProblem(
	kind: NamedResourceKind,
	value: string
): string | undefined {
	const parsed = nameSchemas[kind]().safeParse(value);

	return parsed.success ? undefined : parsed.error.issues[0]?.message;
}

export function cronProblem(value: string): string | undefined {
	const parsed = cronExpression.safeParse(value);

	return parsed.success ? undefined : parsed.error.issues[0]?.message;
}

// Five whitespace-separated fields of cron vocabulary. Cloudflare evaluates
// the expression itself at deploy time; this catches structural mistakes
// (missing fields, stray characters) before anything is provisioned.
const cronExpression = z.string().refine((value) => {
	const fields = value.trim().split(/\s+/);

	return (
		fields.length === 5 &&
		fields.every((field) => /^[A-Za-z0-9*,/-]+$/.test(field))
	);
}, 'cron trigger must have five fields: minute hour day month weekday');

const durableObjectBinding = z.object({
	name: z.string(),
	class_name: z.string(),
	script_name: z.string().optional()
});

const r2BucketBinding = z.object({
	binding: z.string(),
	bucket_name: bucketName
});

const kvNamespaceBinding = z.object({
	binding: z.string(),
	id: kvNamespaceIdSchema
});

const d1DatabaseBinding = z.object({
	binding: z.string(),
	database_name: databaseName,
	migrations_dir: z.string().optional()
});

export function readD1Bindings(source: string): readonly D1Binding[] {
	const raw = z
		.object({ d1_databases: z.array(d1DatabaseBinding).default([]) })
		.parse(JSON5.parse(source));
	return raw.d1_databases.map((database) => ({
		binding: database.binding,
		databaseName: database.database_name,
		...(database.migrations_dir !== undefined && {
			migrationsDirectory: database.migrations_dir
		})
	}));
}

export class D1BindingConflictError extends Error {
	constructor(binding: string) {
		super(
			`D1 binding ${binding} has conflicting database names or migration directories.`
		);
		this.name = 'D1BindingConflictError';
	}
}

export function mergeD1Bindings(
	databases: readonly D1Binding[]
): readonly D1Binding[] {
	const bindings = new Map<string, D1Binding>();
	for (const database of databases) {
		const existing = bindings.get(database.binding);
		const alias = bindings
			.values()
			.find(
				(candidate) =>
					candidate.databaseName === database.databaseName &&
					candidate.binding !== database.binding
			);
		if (
			alias !== undefined ||
			(existing !== undefined &&
				(existing.databaseName !== database.databaseName ||
					(existing.migrationsDirectory !== undefined &&
						database.migrationsDirectory !== undefined &&
						existing.migrationsDirectory !== database.migrationsDirectory)))
		) {
			throw new D1BindingConflictError(database.binding);
		}
		bindings.set(
			database.binding,
			existing !== undefined && database.migrationsDirectory === undefined
				? existing
				: database
		);
	}
	return bindings.values().toArray();
}

export function deploymentD1Bindings(
	config: DeploymentConfig
): readonly D1Binding[] {
	return mergeD1Bindings([
		...config.control.d1Databases,
		...config.tenant.d1Databases
	]);
}

const rateLimitSimple = z.object({
	limit: z.number().int().positive(),
	period: z.literal([10, 60])
});

const rateLimitBinding = z.object({
	name: z.string(),
	namespace_id: rateLimitNamespaceIdSchema,
	simple: rateLimitSimple
});

const queueProducer = z.object({ binding: z.string(), queue: queueName });

const serviceBinding = z.object({
	binding: z.string(),
	service: workerNameSchema,
	entrypoint: z.string().optional()
});

const queueConsumer = z.object({
	queue: queueName,
	max_batch_size: z.number().optional(),
	max_batch_timeout: z.number().optional(),
	max_retries: z.number().optional(),
	max_concurrency: z.number().optional(),
	dead_letter_queue: queueName.optional()
});

const durableObjectStorage = z.enum(['sqlite', 'legacy-kv']);
const durableObjectExport = z.union([
	z
		.object({
			type: z.literal('durable-object'),
			state: z.literal('created').optional(),
			storage: durableObjectStorage
		})
		.strict(),
	z
		.object({
			type: z.literal('durable-object'),
			state: z.literal('deleted')
		})
		.strict(),
	z
		.object({
			type: z.literal('durable-object'),
			state: z.literal('renamed'),
			renamed_to: z.string()
		})
		.strict(),
	z
		.object({
			type: z.literal('durable-object'),
			state: z.literal('transferred'),
			transferred_to: z.string()
		})
		.strict(),
	z
		.object({
			type: z.literal('durable-object'),
			state: z.literal('expecting-transfer'),
			storage: durableObjectStorage,
			transfer_from: z.string()
		})
		.strict()
]);

const observability = z
	.object({
		enabled: z.boolean(),
		logs: z
			.object({
				invocation_logs: z.boolean(),
				head_sampling_rate: z.number().min(0).max(1)
			})
			.partial()
			.strict()
			.optional(),
		traces: z
			.object({
				enabled: z.boolean(),
				head_sampling_rate: z.number().min(0).max(1)
			})
			.partial()
			.strict()
			.optional()
	})
	.strict();

const rawWranglerSchema = z
	.object({
		name: workerNameSchema,
		compatibility_date: z
			.string()
			.regex(/^\d{4}-\d{2}-\d{2}$/, 'compatibility_date must be YYYY-MM-DD'),
		compatibility_flags: z.array(z.string()).default([]),
		vars: z.record(z.string(), z.string()).default({}),
		limits: z.object({ cpu_ms: z.number() }).partial().optional(),
		observability: observability.optional(),
		durable_objects: z
			.object({ bindings: z.array(durableObjectBinding) })
			.optional(),
		r2_buckets: z.array(r2BucketBinding).default([]),
		kv_namespaces: z.array(kvNamespaceBinding).default([]),
		d1_databases: z.array(d1DatabaseBinding).default([]),
		ratelimits: z.array(rateLimitBinding).default([]),
		queues: z
			.object({
				producers: z.array(queueProducer).default([]),
				consumers: z.array(queueConsumer).default([])
			})
			.optional(),
		services: z.array(serviceBinding).default([]),
		cache: z.object({ enabled: z.boolean() }).optional(),
		workers_dev: z.boolean().default(true),
		preview_urls: z.boolean().default(true),
		triggers: z
			.object({ crons: z.array(cronExpression).default([]) })
			.optional(),
		exports: z.record(z.string(), durableObjectExport).default({}),
		migrations: z.unknown().optional()
	})
	.superRefine((config, context) => {
		if (config.migrations === undefined) {
			return;
		}

		context.addIssue({
			code: 'custom',
			path: ['migrations'],
			message: 'use declarative exports for Durable Object class lifecycle'
		});
	});

type RawWrangler = z.infer<typeof rawWranglerSchema>;

export type WranglerConfigIssue = z.core.$ZodIssue;

export class WranglerConfigError extends Error {
	public readonly label: string;
	public readonly issues: readonly WranglerConfigIssue[];
	constructor(label: string, issues: readonly WranglerConfigIssue[]) {
		const detail = issues
			.map(
				(issue) => `${issue.path.join('.')}: ${issue.code}: ${issue.message}`
			)
			.join('; ');

		super(`Invalid ${label} wrangler config: ${detail}`);
		this.label = label;
		this.issues = issues;
		this.name = 'WranglerConfigError';
	}
}

// KV namespaces are referenced in the wrangler config by binding plus a
// placeholder id; the reconcile name is derived so it is stable and
// account-unique: `TENANT_CACHE` -> `cupboard-tenant-cache`.
function kvTitle(binding: string): string {
	return `cupboard-${binding.toLowerCase().replaceAll('_', '-')}`;
}

function toWorkerConfig(raw: RawWrangler, mainModule: string): WorkerConfig {
	return {
		name: scriptNameSchema.parse(raw.name),
		mainModule,
		compatibilityDate: raw.compatibility_date,
		compatibilityFlags: raw.compatibility_flags,
		cpuMs: raw.limits?.cpu_ms,
		observability: raw.observability?.enabled ?? false,
		invocationLogs: raw.observability?.logs?.invocation_logs ?? true,
		logSamplingRate: raw.observability?.logs?.head_sampling_rate ?? 1,
		tracing: raw.observability?.traces?.enabled ?? false,
		traceSamplingRate: raw.observability?.traces?.head_sampling_rate ?? 1,
		vars: raw.vars,
		durableObjects: (raw.durable_objects?.bindings ?? []).map((binding) => ({
			binding: binding.name,
			className: binding.class_name,
			scriptName:
				binding.script_name === undefined
					? undefined
					: scriptNameSchema.parse(binding.script_name)
		})),
		r2Buckets: raw.r2_buckets.map((bucket) => ({
			binding: bucket.binding,
			bucketName: bucket.bucket_name
		})),
		kvNamespaces: raw.kv_namespaces.map((namespace) => ({
			binding: namespace.binding,
			title: kvTitle(namespace.binding)
		})),
		d1Databases: raw.d1_databases.map((database) => ({
			binding: database.binding,
			databaseName: database.database_name,
			...(database.migrations_dir !== undefined && {
				migrationsDirectory: database.migrations_dir
			})
		})),
		rateLimits: raw.ratelimits.map((rateLimit) => ({
			binding: rateLimit.name,
			namespaceId: rateLimit.namespace_id,
			limit: rateLimit.simple.limit,
			period: rateLimit.simple.period
		})),
		queueProducers: raw.queues?.producers ?? [],
		queueConsumers: (raw.queues?.consumers ?? []).map((consumer) => ({
			queue: consumer.queue,
			maxBatchSize: consumer.max_batch_size,
			maxBatchTimeout: consumer.max_batch_timeout,
			maxRetries: consumer.max_retries,
			maxConcurrency: consumer.max_concurrency,
			deadLetterQueue: consumer.dead_letter_queue
		})),
		services: raw.services.map((service) => ({
			binding: service.binding,
			service: scriptNameSchema.parse(service.service),
			entrypoint: service.entrypoint
		})),
		cacheEnabled: raw.cache?.enabled ?? false,
		workersDev: raw.workers_dev,
		previewUrls: raw.preview_urls,
		crons: raw.triggers?.crons ?? [],
		exports: raw.exports
	};
}

function parseWorker(
	label: string,
	source: string,
	mainModule: string
): WorkerConfig {
	const parsed = rawWranglerSchema.safeParse(JSON5.parse(source));

	if (!parsed.success) {
		throw new WranglerConfigError(label, parsed.error.issues);
	}

	return toWorkerConfig(parsed.data, mainModule);
}

/**
Parse the control and tenant `wrangler.jsonc` contents into the typed
configuration the deploy pipeline reconciles against. Takes the file contents
(not paths) so it is testable and usable from the build-time embed step.
*/
export function parseDeploymentConfig(
	controlSource: string,
	tenantSource: string
): DeploymentConfig {
	return {
		control: parseWorker('control', controlSource, controlWorker.mainModule),
		tenant: parseWorker('tenant', tenantSource, tenantWorker.mainModule)
	};
}
