import type { ScriptUpdateParams } from 'cloudflare/resources/workers/scripts/scripts';

import type { DurableObjectExport, WorkerConfig } from './config.ts';
import type { DatabaseId, KvNamespaceId } from './identifiers.ts';

type Metadata = ScriptUpdateParams.Metadata;
type Binding = NonNullable<Metadata['bindings']>[number];

export interface ScriptMetadata extends Metadata {
	/**
	Declarative Durable Object class lifecycle. The Cloudflare upload API
	accepts this field, but the pinned SDK's metadata type predates it.
	*/
	readonly exports?: Readonly<Record<string, DurableObjectExport>>;
	readonly cache_options: {
		readonly enabled: boolean;
		readonly cross_version_cache: boolean;
	};
}

/**
Live resource identifiers resolved by name during reconciliation. R2 buckets
and queues are bound by name, so only D1 and KV need an id lookup.
*/
export interface ResolvedResources {
	readonly d1: ReadonlyMap<string, DatabaseId>;
	readonly kv: ReadonlyMap<string, KvNamespaceId>;
}

export class MissingResourceError extends Error {
	public readonly kind: string;
	public readonly resourceName: string;
	constructor(kind: string, resourceName: string) {
		super(`No resolved ${kind} for "${resourceName}"`);
		this.kind = kind;
		this.resourceName = resourceName;
		this.name = 'MissingResourceError';
	}
}

function bindingsFor(
	worker: WorkerConfig,
	resources: ResolvedResources
): Binding[] {
	const bindings: Binding[] = Array.from(
		worker.durableObjects,
		(durableObject) =>
			({
				type: 'durable_object_namespace',
				name: durableObject.binding,
				class_name: durableObject.className,
				...(durableObject.scriptName !== undefined && {
					script_name: durableObject.scriptName
				})
			}) satisfies ScriptUpdateParams.Metadata.WorkersBindingKindDurableObjectNamespace
	);

	for (const bucket of worker.r2Buckets) {
		bindings.push({
			type: 'r2_bucket',
			name: bucket.binding,
			bucket_name: bucket.bucketName
		} satisfies ScriptUpdateParams.Metadata.WorkersBindingKindR2Bucket);
	}

	for (const namespace of worker.kvNamespaces) {
		const namespaceId = resources.kv.get(namespace.title);

		if (namespaceId === undefined) {
			throw new MissingResourceError('KV namespace', namespace.title);
		}

		bindings.push({
			type: 'kv_namespace',
			name: namespace.binding,
			namespace_id: namespaceId
		} satisfies ScriptUpdateParams.Metadata.WorkersBindingKindKVNamespace);
	}

	for (const database of worker.d1Databases) {
		const databaseId = resources.d1.get(database.databaseName);

		if (databaseId === undefined) {
			throw new MissingResourceError('D1 database', database.databaseName);
		}

		bindings.push({
			type: 'd1',
			name: database.binding,
			database_id: databaseId
		} satisfies ScriptUpdateParams.Metadata.WorkersBindingKindD1);
	}

	for (const rateLimit of worker.rateLimits) {
		bindings.push({
			type: 'ratelimit',
			name: rateLimit.binding,
			namespace_id: rateLimit.namespaceId,
			simple: { limit: rateLimit.limit, period: rateLimit.period }
		} satisfies ScriptUpdateParams.Metadata.WorkersBindingKindRatelimit);
	}

	for (const producer of worker.queueProducers) {
		bindings.push({
			type: 'queue',
			name: producer.binding,
			queue_name: producer.queue
		} satisfies ScriptUpdateParams.Metadata.WorkersBindingKindQueue);
	}

	for (const service of worker.services) {
		bindings.push({
			type: 'service',
			name: service.binding,
			service: service.service,
			...(service.entrypoint !== undefined && {
				entrypoint: service.entrypoint
			})
		} satisfies ScriptUpdateParams.Metadata.WorkersBindingKindService);
	}

	for (const [name, text] of Object.entries(worker.vars)) {
		bindings.push({
			type: 'plain_text',
			name,
			text
		} satisfies ScriptUpdateParams.Metadata.WorkersBindingKindPlainText);
	}

	return bindings;
}

/**
Build the multipart upload metadata for a Worker from its config and the
resolved resource ids. `vars` become `plain_text` bindings; `keep_bindings`
preserves secrets and variables set out of band across content uploads,
which is what `keep_vars: true` in both wrangler configs preserves them. A
binding that this metadata lists is still deployed from here.
*/
export function buildScriptMetadata(
	worker: WorkerConfig,
	resources: ResolvedResources
): ScriptMetadata {
	return {
		main_module: worker.mainModule,
		compatibility_date: worker.compatibilityDate,
		compatibility_flags: [...worker.compatibilityFlags],
		observability: {
			enabled: worker.observability,
			// Sent even when it matches Cloudflare's default, so that turning
			// invocation logs back on takes effect on an existing Worker.
			logs: {
				enabled: worker.observability,
				invocation_logs: worker.invocationLogs,
				head_sampling_rate: worker.logSamplingRate
			},
			...(worker.tracing && {
				traces: {
					enabled: true,
					head_sampling_rate: worker.traceSamplingRate
				}
			})
		},
		keep_bindings: ['secret_text', 'plain_text'],
		bindings: bindingsFor(worker, resources),
		cache_options: {
			enabled: worker.cacheEnabled,
			cross_version_cache: worker.cacheEnabled
		},
		...(Object.keys(worker.exports).length > 0 && { exports: worker.exports }),
		...(worker.cpuMs !== undefined && { limits: { cpu_ms: worker.cpuMs } })
	};
}
