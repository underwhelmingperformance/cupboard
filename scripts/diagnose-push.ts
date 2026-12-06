import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { argv, env, exit } from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { type CliUi, createCliUi, resolveReporterMode } from '@cupboard/cli-ui';
import type { Reporter, ReporterMode, ResultRow } from '@cupboard/reporter';
import { chunk } from '@cupboard/shared/collections';
import { CodedError, genericExitCode } from '@cupboard/shared/errors';
import { isFailureRecord } from '@cupboard/shared/failure-record';
import Cloudflare from 'cloudflare';
import type { TelemetryQueryParams } from 'cloudflare/resources/workers/observability/telemetry';
import { Command, InvalidArgumentError } from 'commander';
import { StatusCodes } from 'http-status-codes';
import { z } from 'zod';

import {
	obtainAuthorizationCode,
	postForm
} from '../packages/cli/src/auth/oidc-login.ts';
import {
	cacheDirectory,
	readSecretFile,
	writeSecretFile
} from '../packages/cli/src/auth/secret-file.ts';

import {
	analyseClientLogs,
	type ClientCoverageCaveat,
	type ClientDiagnostics,
	type ClientLogCollection,
	clientLogWindow,
	discoverLogArtifacts,
	type LogArtifactDiscovery,
	readClientLogs,
	selectClientTelemetry,
	type TelemetrySelection as ClientTelemetrySelection
} from './diagnostic-client-logs.ts';

type WindowSource =
	'github-job' | 'client-log-timestamps' | 'lookback' | 'explicit-interval';

interface DiagnosticAttachments {
	readonly scope?: {
		readonly windowSource: WindowSource;
		readonly selection: ClientTelemetrySelection;
		readonly workers?: readonly string[];
		readonly retrieval?: 'identifier-filtered';
	};
	readonly storageReads?: readonly StorageReadEvent[];
	readonly workerInvocations?: readonly WorkerInvocation[];
	readonly clientDiagnostics?: ClientDiagnostics;
	readonly logArtifacts?: LogArtifactDiscovery;
}

// The diagnostic talks to Cloudflare as a dedicated public OAuth client (the id
// lives in `cf_analytics_client_id` at the repo root), separate from the deploy
// client: it needs only Workers Observability, which the deploy grant does not
// include. The loopback redirect ports below must be registered on that client as
// `http://localhost:<port>/oauth/callback`.
const authorizationEndpoint = 'https://dash.cloudflare.com/oauth2/auth';
const tokenEndpoint = 'https://dash.cloudflare.com/oauth2/token';

const loopback = {
	ports: [8377, 8378, 8379] as const,
	host: 'localhost',
	path: '/oauth/callback'
} as const;

// Scope ids on cupboard's OAuth clients use the dotted spelling (`d1.write`,
// `workers-scripts.write`). Observability supplies the telemetry; the account
// read lets the SDK list accounts so the id resolves without `--account`;
// `offline_access` returns a refresh token so repeat runs skip the browser.
const observabilityScope =
	'workers-observability.write account-settings.read offline_access';

const repositoryRoot = path.resolve(fileURLToPath(import.meta.url), '..', '..');

const pageLimit = 1000;
const serverErrorThreshold: number = StatusCodes.INTERNAL_SERVER_ERROR;

// The window is cut into slices, each paged on its own and fetched concurrently:
// about `sliceTargetMinutes` per slice, capped at `maxSlices`, with
// `fetchConcurrency` queries in flight at once across both views.
const sliceTargetMinutes = 30;
const maxSlices = 48;
const fetchConcurrency = 8;

const slowestCount = 12;

const defaultSearchMinutes = 120;

export abstract class DiagnoseError extends CodedError {}

export class InvalidOutputModeError extends DiagnoseError {
	public readonly mode: string;
	constructor(mode: string) {
		super(`Output mode must be terminal or json, not ${mode}`);
		this.mode = mode;
		this.name = 'InvalidOutputModeError';
	}
}

export class InvalidGitHubJobUrlError extends DiagnoseError {
	public readonly value: string;
	constructor(value: string, options: { readonly cause?: unknown } = {}) {
		super(
			'The positional argument must identify a GitHub Actions job',
			options
		);
		this.value = value;
		this.name = 'InvalidGitHubJobUrlError';
	}
}

export class GitHubJobRequestError extends DiagnoseError {
	public readonly reference: GitHubJobReference;
	public readonly status: number;
	constructor(reference: GitHubJobReference, status: number) {
		super(`GitHub returned HTTP ${String(status)} for the selected job`);
		this.reference = reference;
		this.status = status;
		this.name = 'GitHubJobRequestError';
	}
}

export class InvalidGitHubJobMetadataError extends DiagnoseError {
	public readonly reference: GitHubJobReference;
	public readonly metadata: unknown;
	constructor(reference: GitHubJobReference, metadata: unknown) {
		super('GitHub returned invalid metadata for the selected job');
		this.reference = reference;
		this.metadata = metadata;
		this.name = 'InvalidGitHubJobMetadataError';
	}
}

export class EmptyCloudflareClientIdError extends DiagnoseError {
	constructor() {
		super('cf_analytics_client_id is empty');
		this.name = 'EmptyCloudflareClientIdError';
	}
}

export class CloudflareTokenRequestError extends DiagnoseError {
	public readonly status: number;
	constructor(status: number) {
		super(`Token request failed with HTTP ${String(status)}`);
		this.status = status;
		this.name = 'CloudflareTokenRequestError';
	}
}

export class InvalidCloudflareTokenResponseError extends DiagnoseError {
	public readonly issues: readonly z.core.$ZodIssue[];
	constructor(issues: readonly z.core.$ZodIssue[]) {
		super('Token response did not include an access token');
		this.issues = issues;
		this.name = 'InvalidCloudflareTokenResponseError';
	}
}

interface CloudflareAccountSummary {
	readonly id: string;
	readonly name: string;
}

export class CloudflareAccountRequiredError extends DiagnoseError {
	public readonly accounts: readonly CloudflareAccountSummary[];
	constructor(accounts: readonly CloudflareAccountSummary[]) {
		super(
			`Pass --account <id>; available accounts:\n${accounts
				.map((account) => `  ${account.id}  ${account.name}`)
				.join('\n')}`
		);
		this.accounts = accounts;
		this.name = 'CloudflareAccountRequiredError';
	}
}

export interface WorkerLog {
	readonly requestId: string | undefined;
	readonly timestamp: number;
	readonly message: string;
	readonly httpMethod: string | undefined;
	readonly rpcMethod: string | undefined;
	readonly path: string | undefined;
	readonly status: number | undefined;
	/**
	The logger level of the record, such as `error` or `warning`.
	*/
	readonly level: string | undefined;
	readonly rowsRead: number;
	readonly rowsWritten: number;
	readonly bucket: string;
}

export interface TraceSummary {
	readonly traceId: string;
	readonly bucket: string;
	readonly durationMs: number;
	readonly spans: number;
	readonly startMs: number;
	readonly errors: readonly string[];
}

export interface TraceErrorStat {
	readonly bucket: string;
	readonly message: string;
	readonly occurrences: number;
}

const nonzeroTraceId = z
	.string()
	.regex(/^[0-9a-f]{32}$/u)
	.refine((value) => value !== '0'.repeat(32));
const nonzeroSpanId = z
	.string()
	.regex(/^[0-9a-f]{16}$/u)
	.refine((value) => value !== '0'.repeat(16));
const probeCount = z.number().int().nonnegative();
const pageProbeOutcome = z.enum([
	'complete',
	'continuation',
	'refused',
	'error'
]);
const probeOutcome = z.enum([
	'complete',
	'continuation',
	'refused',
	'error',
	'found',
	'missing'
]);
const probeSourcePath = z
	.string()
	.max(2048)
	.regex(/^\/[^?#\s]*$/u);
const probeAccess = z.enum(['public', 'private']);
const probeAttributesSchema = z.object({
	clientTraceId: nonzeroTraceId.optional(),
	clientSpanId: nonzeroSpanId.optional(),
	requestedPaths: probeCount.optional(),
	canonicalReads: probeCount.optional(),
	access: probeAccess.optional(),
	sourcePath: probeSourcePath.optional(),
	foundPaths: probeCount.optional(),
	missingPaths: probeCount.optional(),
	continuation: z.boolean().optional(),
	pathSetSha256: z
		.string()
		.regex(/^[0-9a-f]{64}$/u)
		.optional(),
	outcome: probeOutcome.optional()
});

type ProbeAttributes = z.infer<typeof probeAttributesSchema>;

interface ProbePathSet {
	readonly sourcePath: string;
	readonly canonicalReadAttempts: number | 'unknown';
	readonly sha256: string;
	readonly attempts: number;
	readonly requestedPathAttempts: number | 'unknown';
}

interface MetadataProbeStat {
	readonly clientTraceId: string;
	readonly clientSpanIds: readonly string[];
	readonly attempts: number;
	readonly requestedPathAttempts: number | 'unknown';
	readonly canonicalReadAttempts: number | 'unknown';
	readonly accessModes: readonly z.infer<typeof probeAccess>[];
	readonly foundPathResults: number | 'unknown';
	readonly missingPathResults: number | 'unknown';
	readonly continuationAttempts: number | 'unknown';
	readonly summedServerMs: number;
	readonly observedWallSpanMs: number;
	readonly outcomes: Readonly<
		Record<z.infer<typeof pageProbeOutcome> | 'unknown', number>
	>;
	readonly pathSets: readonly ProbePathSet[];
}

export interface SpanEvent {
	readonly traceId: string;
	readonly spanId: string | undefined;
	readonly parentSpanId: string | undefined;
	readonly name: string;
	readonly startMs: number;
	readonly endMs: number;
	readonly probe?: ProbeAttributes;
	readonly r2Outcome?: 'succeeded' | 'missing' | 'failed' | 'unknown';
	readonly invocation?: {
		readonly outcome: string;
		readonly wallTimeMs: number | undefined;
	};
	/**
	The SQLite rows that the span's operation read and wrote, from its
	`cupboard.cost.*` attributes.
	*/
	readonly cost?: { readonly rowsRead: number; readonly rowsWritten: number };
}

export interface StorageReadEvent {
	readonly timestamp: number;
	readonly storageOperationId: string;
	readonly message: string;
	readonly requestId?: string;
	readonly traceId?: string;
	readonly objectKey?: string;
	readonly disposition?: string;
	readonly attempt?: number;
	readonly attempts?: number;
	readonly elapsedMs?: number;
	/**
	The transient error code that an `R2 get retrying` record retries.
	*/
	readonly code?: number;
	readonly delayMs?: number;
}

/**
The logs whose content an `r2-get` span also records.
*/
const spanOutcomeLogs: ReadonlySet<string> = new Set([
	'R2 get returned',
	'R2 get failed'
]);

const storageReadSchema = z.object({
	storageOperationId: z.string().max(128),
	requestId: z.string().max(128).optional(),
	objectKey: z.string().max(1024).optional(),
	disposition: z.string().max(64).optional(),
	attempt: z.number().int().nonnegative().optional(),
	attempts: z.number().int().nonnegative().optional(),
	elapsedMs: z.number().nonnegative().optional(),
	code: z.number().int().optional(),
	delayMs: z.number().nonnegative().optional()
});

const storageReadSpanSchema = z.object({
	'cupboard.storage.operation_id': z.string().max(128),
	'cupboard.storage.object_key': z.string().max(1024).optional(),
	'cupboard.storage.outcome': z.string().max(64).optional(),
	'cupboard.storage.attempts': z.number().int().nonnegative().optional()
});

/**
Reads an `r2-get` span as a storage read event. The span replaced the
`R2 get started`, `R2 get attempt started` and `R2 get returned` logs; older
telemetry still contains those logs, which {@link parseStorageReadEvent}
reads.
*/
function parseStorageReadSpan(event: unknown): StorageReadEvent | undefined {
	const parsed = spanSchema.safeParse(event);

	if (
		!parsed.success ||
		parsed.data.$metadata.type !== 'span' ||
		parsed.data.$metadata.spanName !== 'r2-get'
	) {
		return undefined;
	}

	const source = structuredSource.safeParse(parsed.data.source).data ?? {};
	const fields = storageReadSpanSchema.safeParse(
		Object.fromEntries(
			Object.keys(storageReadSpanSchema.shape).map((key) => [
				key,
				probeSourceValue(source, key)
			])
		)
	);

	if (!fields.success) {
		return undefined;
	}

	const meta = parsed.data.$metadata;
	const startMs = meta.startTime ?? parsed.data.timestamp;
	const objectKey = fields.data['cupboard.storage.object_key'];
	const disposition = fields.data['cupboard.storage.outcome'];
	const attempts = fields.data['cupboard.storage.attempts'];

	return {
		timestamp: parsed.data.timestamp,
		storageOperationId: fields.data['cupboard.storage.operation_id'],
		message: 'r2-get',
		...(meta.traceId !== undefined && { traceId: meta.traceId }),
		...(objectKey !== undefined && { objectKey }),
		...(disposition !== undefined && { disposition }),
		...(attempts !== undefined && { attempts }),
		...(meta.endTime !== undefined && {
			elapsedMs: Math.max(0, meta.endTime - startMs)
		})
	};
}

/**
Fills the request ID of each storage read that lacks one from the
`cupboard.request` span in the same trace. An `r2-get` span carries no request
ID of its own.
*/
export function withRequestIds(
	reads: readonly StorageReadEvent[],
	events: readonly unknown[]
): StorageReadEvent[] {
	const requestIds = new Map<string, string>();

	for (const event of events) {
		const parsed = spanSchema.safeParse(event);

		if (
			!parsed.success ||
			parsed.data.$metadata.spanName !== 'cupboard.request' ||
			parsed.data.$metadata.traceId === undefined
		) {
			continue;
		}

		const source = structuredSource.safeParse(parsed.data.source).data ?? {};
		const requestId = z
			.string()
			.safeParse(probeSourceValue(source, 'cupboard.request_id')).data;

		if (requestId !== undefined) {
			requestIds.set(parsed.data.$metadata.traceId, requestId);
		}
	}

	return reads.map((read) => {
		const requestId =
			read.traceId === undefined ? undefined : requestIds.get(read.traceId);

		return requestId === undefined || read.requestId !== undefined
			? read
			: { ...read, requestId };
	});
}

export function parseStorageReadEvent(
	event: unknown
): StorageReadEvent | undefined {
	const span = parseStorageReadSpan(event);

	if (span !== undefined) {
		return span;
	}

	const parsed = eventSchema.safeParse(event);
	if (!parsed.success || typeof parsed.data.source !== 'object') {
		return undefined;
	}
	const source = parsed.data.source;
	const fields = storageReadSchema.safeParse(source);
	const message = z.string().safeParse(source.msg ?? source.message).data;
	if (message === undefined || !fields.success) {
		return undefined;
	}
	const traceId = z
		.string()
		.safeParse(
			probeSourceValue(structuredSource.parse(event), '$metadata.traceId')
		).data;
	return {
		...fields.data,
		message,
		timestamp: parsed.data.timestamp,
		...(traceId !== undefined && { traceId })
	};
}

/**
A leaf span kind rolled up across an operation. `busyMs` is the wall time the
kind occupied: overlapping spans within a call are merged, so concurrent
subrequests (634 R2 HEADs at once) count once against the clock rather than
summing past the request's own duration.
*/
export interface SpanStat {
	readonly name: string;
	readonly count: number;
	readonly busyMs: number;
}

export interface OperationStat {
	readonly bucket: string;
	readonly group: string;
	readonly traceCount: number;
	readonly totalMs: number;
	readonly p50Ms: number;
	readonly p95Ms: number;
	readonly maxMs: number;
	readonly logCount: number;
	/**
	SQL rows read, summed from the `cupboard.cost.*` attributes on the
	operation's spans. Spans are sampled with their trace.
	*/
	readonly spanRowsRead: number;
	/**
	SQL rows written, summed from the same span attributes.
	*/
	readonly spanRowsWritten: number;
	/**
	SQL rows read, summed from the operation's log records that report a cost.
	*/
	readonly logRowsRead: number;
	/**
	SQL rows written, summed from the same log records.
	*/
	readonly logRowsWritten: number;
	/**
	Log records for this operation that `isFailureRecord` accepts. A request can
	produce more than one such record.
	*/
	readonly logFailureRecords: number;
	/**
	Sampled traces of this operation that recorded an error.
	*/
	readonly erroredTraces: number;
	readonly spanCount: number;
	/**
	Wall time outside the operation's traced leaf spans.
	*/
	readonly unaccountedMs: number;
	readonly spans: readonly SpanStat[];
}

export interface OperationGroup {
	readonly group: string;
	readonly tracedServerMs: number;
	readonly traceCount: number;
	readonly operations: readonly OperationStat[];
}

export interface TimeWindow {
	readonly from: number;
	readonly to: number;
}

export interface HttpRequest {
	readonly timestamp: number;
	readonly requestId: string;
	readonly traceId: string | undefined;
	readonly method: string;
	readonly url: string;
	readonly status: number;
	readonly outcome: string | undefined;
}

export interface HttpStatusAnalysis extends DiagnosticAttachments {
	readonly worker: string;
	readonly window: TimeWindow;
	readonly status: number;
	readonly hostname: string | undefined;
	readonly requests: readonly HttpRequest[];
}

export interface WorkerInvocation {
	readonly timestamp: number;
	readonly requestId: string;
	readonly traceId: string | undefined;
	readonly worker: string | undefined;
	readonly outcome: string;
	readonly wallTimeMs: number | undefined;
}

const workerInvocationSchema = z.object({
	timestamp: z.number(),
	$metadata: z.object({
		type: z.literal('cf-worker-event'),
		requestId: z.string(),
		traceId: z.string().optional(),
		service: z.string().optional()
	}),
	$workers: z.object({
		outcome: z.string(),
		wallTimeMs: z.number().nonnegative().optional()
	})
});

// The root span of an invocation carries what its invocation log did. The
// Workers stopped writing invocation logs; earlier telemetry still has them.
// Cloudflare documents the wall time as `cloudflare.wall_time_ms`, and deployed
// root spans carry it as a top-level `wall_time_ms` beside
// `http.response.status_code` and `server.address`, so both keys are read.
const rootSpanSchema = z.object({
	timestamp: z.number(),
	$metadata: z.object({
		type: z.literal('span'),
		requestId: z.string(),
		traceId: z.string().optional(),
		service: z.string().optional()
	}),
	source: z.record(z.string(), z.unknown())
});

interface RootSpan {
	readonly timestamp: number;
	readonly requestId: string;
	readonly traceId: string | undefined;
	readonly worker: string | undefined;
	readonly outcome: string;
	readonly attribute: (key: string) => unknown;
}

function parseRootSpan(event: unknown): RootSpan | undefined {
	const parsed = rootSpanSchema.safeParse(event);

	if (!parsed.success) {
		return undefined;
	}

	const { source } = parsed.data;
	const outcome = z
		.string()
		.safeParse(probeSourceValue(source, 'cloudflare.outcome')).data;

	if (outcome === undefined) {
		return undefined;
	}

	return {
		timestamp: parsed.data.timestamp,
		requestId: parsed.data.$metadata.requestId,
		traceId: parsed.data.$metadata.traceId,
		worker: parsed.data.$metadata.service,
		outcome,
		attribute: (key) => probeSourceValue(source, key)
	};
}

export function parseWorkerInvocation(
	event: unknown
): WorkerInvocation | undefined {
	const root = parseRootSpan(event);

	if (root !== undefined) {
		return {
			timestamp: root.timestamp,
			requestId: root.requestId,
			traceId: root.traceId,
			worker: root.worker,
			outcome: root.outcome,
			wallTimeMs: z
				.number()
				.nonnegative()
				.safeParse(
					root.attribute('cloudflare.wall_time_ms') ??
						root.attribute('wall_time_ms')
				).data
		};
	}

	const parsed = workerInvocationSchema.safeParse(event);
	if (!parsed.success) {
		return undefined;
	}
	const { timestamp, $metadata: metadata, $workers: workers } = parsed.data;
	return {
		timestamp,
		requestId: metadata.requestId,
		traceId: metadata.traceId,
		worker: metadata.service,
		outcome: workers.outcome,
		wallTimeMs: workers.wallTimeMs
	};
}

const httpStatusSchema = z.number().int().min(StatusCodes.CONTINUE).max(599);
const httpRequestEventSchema = z.object({
	request: z.object({ method: z.string(), url: z.url() }),
	response: z.object({ status: httpStatusSchema })
});
const httpRequestSchema = z.object({
	timestamp: z.number(),
	$metadata: z.object({
		type: z.literal('cf-worker-event'),
		requestId: z.string(),
		traceId: z.string().optional()
	}),
	$workers: z.object({
		outcome: z.string().optional(),
		event: httpRequestEventSchema
	})
});

export class InvalidHttpResponseEventError extends DiagnoseError {
	public readonly issues: readonly z.core.$ZodIssue[];
	constructor(issues: readonly z.core.$ZodIssue[]) {
		super(
			'Cloudflare returned an invalid HTTP response event; the status query is incomplete'
		);
		this.issues = issues;
		this.name = 'InvalidHttpResponseEventError';
	}
}

const rootSpanRequestSchema = z.object({
	method: z.string(),
	url: z.url(),
	status: httpStatusSchema
});

export function parseHttpRequest(event: unknown): HttpRequest {
	const root = parseRootSpan(event);
	const request =
		root === undefined
			? undefined
			: rootSpanRequestSchema.safeParse({
					method: root.attribute('http.request.method'),
					url: root.attribute('url.full'),
					status: root.attribute('http.response.status_code')
				});

	if (root !== undefined && request?.success === true) {
		const url = new URL(request.data.url);

		return {
			timestamp: root.timestamp,
			requestId: root.requestId,
			traceId: root.traceId,
			method: request.data.method,
			url: `${url.origin}${url.pathname}`,
			status: request.data.status,
			outcome: root.outcome
		};
	}

	const parsed = httpRequestSchema.safeParse(event);

	if (!parsed.success) {
		throw new InvalidHttpResponseEventError(parsed.error.issues);
	}

	const { timestamp, $metadata: metadata, $workers: workers } = parsed.data;
	const url = new URL(workers.event.request.url);

	return {
		timestamp,
		requestId: metadata.requestId,
		traceId: metadata.traceId,
		method: workers.event.request.method,
		url: `${url.origin}${url.pathname}`,
		status: workers.event.response.status,
		outcome: workers.outcome
	};
}

const invocationLogKeySchema = z.object({
	$metadata: z.object({
		type: z.string(),
		requestId: z.string(),
		service: z.string().optional()
	})
});

function invocationKey(requestId: string, service = ''): string {
	return `${service}\0${requestId}`;
}

/**
Drops each invocation log whose invocation also has a root span. Telemetry
from when the Workers wrote invocation logs holds both for a request. Root
spans are never dropped, so distinct invocations that share a request ID stay
distinct.
*/
export function withoutShadowedInvocationLogs(
	events: readonly unknown[]
): unknown[] {
	const rootSpans = new Set<string>();

	for (const event of events) {
		const root = parseRootSpan(event);

		if (root !== undefined) {
			rootSpans.add(invocationKey(root.requestId, root.worker));
		}
	}

	return events.filter((event) => {
		const parsed = invocationLogKeySchema.safeParse(event);

		return (
			!parsed.success ||
			parsed.data.$metadata.type !== 'cf-worker-event' ||
			!rootSpans.has(
				invocationKey(
					parsed.data.$metadata.requestId,
					parsed.data.$metadata.service
				)
			)
		);
	});
}

export function lookbackWindow(now: number, minutes: number): TimeWindow {
	return { from: now - minutes * 60 * 1000, to: now };
}

export interface GitHubJobReference {
	readonly owner: string;
	readonly repository: string;
	readonly runId: string;
	readonly jobId: string;
}

type DominantCost =
	| { readonly kind: 'outside-spans'; readonly durationMs: number }
	| {
			readonly kind: 'span';
			readonly durationMs: number;
			readonly name: string;
			readonly count: number;
	  };

export type Verdict =
	| {
			readonly kind: 'telemetry-unavailable';
			readonly scope: ClientTelemetrySelection['kind'];
	  }
	| {
			readonly kind: 'traces-unavailable';
			readonly scope: ClientTelemetrySelection['kind'];
			readonly busiest: Pick<
				OperationStat,
				'bucket' | 'logCount' | 'logRowsRead'
			>;
	  }
	| { readonly kind: 'no-positive-duration' }
	| {
			readonly kind: 'dominant-operation';
			readonly group: string;
			readonly bucket: string;
			readonly totalMs: number;
			readonly traceCount: number;
			readonly sharePercent: number;
			readonly cost: DominantCost;
	  };

export interface Analysis extends DiagnosticAttachments {
	readonly nativeReads?: {
		readonly outcomes: Readonly<
			Record<'succeeded' | 'missing' | 'failed' | 'unknown', number>
		>;
		readonly invocations: readonly {
			readonly traceId: string;
			readonly outcome: string;
			readonly wallTimeMs: number | undefined;
			readonly spanDurationMs: number;
		}[];
	};
	readonly metadataProbes?: readonly MetadataProbeStat[];
	readonly worker: string;
	readonly window: TimeWindow;
	/**
	The number of sampled traces, one for each sampled invocation.
	*/
	readonly tracedInvocations: number;
	/**
	The number of distinct request IDs in the log records.
	*/
	readonly loggedInvocations: number;
	readonly tracedServerMs: number;
	readonly wallSpanMs: number;
	readonly tracingAvailable: boolean;
	readonly verdict: Verdict;
	readonly groups: readonly OperationGroup[];
	readonly slowest: readonly TraceSummary[];
	readonly traceErrors: readonly TraceErrorStat[];
	readonly totals: {
		/**
		SQL rows read, summed from the `cupboard.cost.*` attributes on spans.
		Spans are sampled with their trace, so this covers only the sampled
		invocations.
		*/
		readonly spanRowsRead: number;
		/**
		SQL rows written, summed from the same span attributes.
		*/
		readonly spanRowsWritten: number;
		/**
		SQL rows read, summed from log records that report a cost. The Workers
		log a cost only when no recording span is active to record it.
		*/
		readonly logRowsRead: number;
		/**
		SQL rows written, summed from the same log records.
		*/
		readonly logRowsWritten: number;
		/**
		Log records that `isFailureRecord` accepts. A request can produce more than
		one such record.
		*/
		readonly logFailureRecords: number;
		/**
		Sampled traces that recorded an error.
		*/
		readonly erroredTraces: number;
	};
}

const dynamicSegment = /^([0-9a-z]{20,}|[0-9a-f]{16,}|.*%3[Aa].*)/;

const traceArtifactMessage = /^[A-Z]+ https?:\/\//;

// Segments whose meaning comes from the segment before them. Tenant slugs, cache
// names, store-path names, hashes and ids are collapsed so distinct pushes of
// distinct paths roll up into one operation bucket.
function normaliseSegment(
	segment: string,
	previous: string | undefined
): string {
	if (segment === '') {
		return segment;
	}

	if (previous === 't') {
		return ':tenant';
	}

	if (previous === 'cache') {
		return ':cache';
	}

	if (previous === 'nar' || previous === 'roots') {
		return ':name';
	}

	if (previous === 'attestations') {
		return ':id';
	}

	if (previous === 'attestation-bundles') {
		return ':digest';
	}

	if (previous === 'uploads' && segment !== 'prepare' && segment !== 'status') {
		return ':id';
	}

	if (segment.endsWith('.narinfo')) {
		return ':hash.narinfo';
	}

	if (dynamicSegment.test(segment)) {
		return ':id';
	}

	return segment;
}

/**
Collapses a request path's dynamic segments to placeholders so that pushes of
different store paths to different tenants share one operation bucket. The
path is treated as already URL-encoded, so an encoded root name keeps its
slashes inside a single segment.
*/
export function normalisePath(rawPath: string): string {
	const withoutQuery = rawPath.split('?', 1)[0] ?? rawPath;
	const parts = withoutQuery.split('/');

	const normalised = parts.map((segment, index) =>
		normaliseSegment(segment, index > 0 ? parts[index - 1] : '')
	);

	const joined = normalised.join('/');

	return joined === '' ? '/' : joined;
}

function pathOfUrl(rawPathOrUrl: string): string {
	const scheme = rawPathOrUrl.indexOf('://');

	if (scheme === -1) {
		return rawPathOrUrl;
	}

	const afterHost = rawPathOrUrl.slice(scheme + 3).indexOf('/');

	return afterHost === -1 ? '/' : rawPathOrUrl.slice(scheme + 3 + afterHost);
}

function stripTenantPrefix(requestPath: string): string {
	if (!requestPath.startsWith('/t/')) {
		return requestPath;
	}

	const afterTenant = requestPath.slice(3).indexOf('/');

	return afterTenant === -1 ? '/' : requestPath.slice(3 + afterTenant);
}

/**
Reduces a request URL or path to the operation key that both layers share:
the worker's own logs record the inner Durable Object request (no host, no
`/t/<tenant>` prefix), while a trace records the outer request. Stripping the
scheme, host and tenant prefix lets a trace's timing join the log's row cost.
*/
export function canonicalPath(rawPathOrUrl: string): string {
	return normalisePath(stripTenantPrefix(pathOfUrl(rawPathOrUrl)));
}

export function bucketForLog(
	httpMethod: string | undefined,
	rpcMethod: string | undefined,
	requestPath: string | undefined,
	message: string
): string {
	if (requestPath !== undefined) {
		return `${httpMethod ?? '?'} ${canonicalPath(requestPath)}`;
	}

	if (rpcMethod !== undefined) {
		return `rpc ${rpcMethod}`;
	}

	return message;
}

// Traces with no root span name, whether the root transaction and span names
// are `null`, absent or empty, are grouped under this label. The traces view
// sends `null` for both names on some traces.
const noRootSpanNameBucket = '(no root span name)';

export function bucketForTrace(rootTransactionName: string): string {
	const firstSpace = rootTransactionName.indexOf(' ');

	if (firstSpace === -1) {
		return rootTransactionName;
	}

	const method = rootTransactionName.slice(0, firstSpace);
	const requestPath = rootTransactionName.slice(firstSpace + 1);

	return `${method} ${canonicalPath(requestPath)}`;
}

const httpMethods = new Set([
	'GET',
	'POST',
	'PUT',
	'DELETE',
	'HEAD',
	'PATCH',
	'OPTIONS'
]);

const triggerKinds = new Set(['rpc', 'queue', 'alarm', 'scheduled', 'cron']);

export function triggerGroup(bucket: string): string {
	const first = bucket.split(' ', 1)[0] ?? bucket;

	if (httpMethods.has(first)) {
		return 'fetch';
	}

	if (triggerKinds.has(first)) {
		return first;
	}

	return 'other';
}

const logSourceSchema = z.object({
	level: z.string().optional().catch(undefined),
	message: z.string().optional(),
	msg: z.string().optional(),
	method: z.string().optional(),
	path: z.string().optional(),
	status: z.number().optional(),
	rowsRead: z.number().optional(),
	rowsWritten: z.number().optional()
});

const structuredSource = z.record(z.string(), z.unknown());

const eventSchema = z.object({
	timestamp: z.number(),
	source: z.union([z.string(), structuredSource]).optional(),
	$metadata: z
		.object({
			requestId: z.string().optional(),
			trigger: z.string().optional()
		})
		.optional()
});

const traceSchema = z.object({
	traceId: z.string(),
	rootTransactionName: z.string().nullish(),
	rootSpanName: z.string().nullish(),
	traceDurationMs: z.number(),
	spans: z.number().optional(),
	traceStartMs: z.number(),
	errors: z.array(z.string()).optional()
});

const spanSchema = z.object({
	timestamp: z.number(),
	source: z.unknown().optional(),
	$metadata: z.object({
		type: z.string().optional(),
		traceId: z.string().optional(),
		spanId: z.string().optional(),
		parentSpanId: z.string().optional(),
		spanName: z.string().optional(),
		transactionName: z.string().optional(),
		startTime: z.number().optional(),
		endTime: z.number().optional()
	})
});

export function parseWorkerLog(event: unknown): WorkerLog | undefined {
	const parsed = eventSchema.safeParse(event);

	// The events view also includes span events. Row accounting uses only Worker
	// console events with a structured message.
	if (!parsed.success || typeof parsed.data.source !== 'object') {
		return undefined;
	}

	const fields = logSourceSchema.safeParse(parsed.data.source);

	if (!fields.success) {
		return undefined;
	}

	const data = fields.data;
	const message = data.message ?? data.msg;

	if (message === undefined || message.trim() === '') {
		return undefined;
	}

	// The traces view already supplies each root request. Omit its duplicate event
	// from the operation totals.
	if (data.path === undefined && traceArtifactMessage.test(message)) {
		return undefined;
	}

	const requestPath = data.path;
	const httpMethod = requestPath === undefined ? undefined : data.method;
	const rpcMethod = requestPath === undefined ? data.method : undefined;

	return {
		requestId: parsed.data.$metadata?.requestId,
		timestamp: parsed.data.timestamp,
		message,
		httpMethod,
		rpcMethod,
		path: requestPath,
		status: data.status,
		level: data.level,
		rowsRead: data.rowsRead ?? 0,
		rowsWritten: data.rowsWritten ?? 0,
		bucket: bucketForLog(httpMethod, rpcMethod, requestPath, message)
	};
}

export function parseTraceSummary(trace: unknown): TraceSummary | undefined {
	const parsed = traceSchema.safeParse(trace);

	if (!parsed.success) {
		return undefined;
	}

	const named =
		parsed.data.rootTransactionName ?? parsed.data.rootSpanName ?? '';

	return {
		traceId: parsed.data.traceId,
		bucket: named === '' ? noRootSpanNameBucket : bucketForTrace(named),
		durationMs: parsed.data.traceDurationMs,
		spans: parsed.data.spans ?? 0,
		startMs: parsed.data.traceStartMs,
		errors: parsed.data.errors ?? []
	};
}

function probeSourceValue(
	source: Record<string, unknown>,
	key: string
): unknown {
	if (Object.hasOwn(source, key)) {
		return source[key];
	}

	let value: unknown = source;

	for (const segment of key.split('.')) {
		value = structuredSource.safeParse(value).data?.[segment];
	}

	return value;
}

function parseProbeAttributes(
	source: Record<string, unknown> | undefined
): ProbeAttributes | undefined {
	if (source === undefined) {
		return undefined;
	}

	const fields = [
		['clientTraceId', 'cupboard.upstream.trace_id', nonzeroTraceId],
		['clientSpanId', 'cupboard.upstream.span_id', nonzeroSpanId],
		['requestedPaths', 'cupboard.probe.requested_paths', probeCount],
		['canonicalReads', 'cupboard.probe.canonical_reads', probeCount],
		['access', 'cupboard.probe.access', probeAccess],
		['sourcePath', 'url.path', probeSourcePath],
		['foundPaths', 'cupboard.probe.found_paths', probeCount],
		['missingPaths', 'cupboard.probe.missing_paths', probeCount],
		['continuation', 'cupboard.probe.continuation', z.boolean()],
		[
			'pathSetSha256',
			'cupboard.probe.path_set_sha256',
			z.string().regex(/^[0-9a-f]{64}$/u)
		],
		['outcome', 'cupboard.probe.outcome', probeOutcome]
	] as const;
	const values = fields.flatMap(([key, nativeKey, schema]) => {
		const parsed = schema.safeParse(probeSourceValue(source, nativeKey));

		return parsed.success ? [[key, parsed.data]] : [];
	});

	return values.length === 0
		? undefined
		: probeAttributesSchema.parse(Object.fromEntries(values));
}

export function parseSpanEvent(event: unknown): SpanEvent | undefined {
	const parsed = spanSchema.safeParse(event);

	if (!parsed.success || parsed.data.$metadata.type !== 'span') {
		return undefined;
	}

	const meta = parsed.data.$metadata;
	const name = meta.spanName ?? meta.transactionName;

	if (name === undefined || meta.traceId === undefined) {
		return undefined;
	}

	const startMs = meta.startTime ?? parsed.data.timestamp;
	const endMs = Math.max(startMs, meta.endTime ?? startMs);
	const probe =
		name === 'cache-metadata-probe' || name === 'narinfo-read'
			? parseProbeAttributes(
					structuredSource.safeParse(parsed.data.source).data
				)
			: undefined;
	const source = structuredSource.safeParse(parsed.data.source).data ?? {};
	const outcome = z
		.string()
		.safeParse(probeSourceValue(source, 'cloudflare.outcome')).data;
	const wallTimeMs = z
		.number()
		.nonnegative()
		.safeParse(
			probeSourceValue(source, 'cloudflare.wall_time_ms') ?? source.wall_time_ms
		).data;
	const rowCount = z.number().int().nonnegative();
	const rowsRead = rowCount.safeParse(
		probeSourceValue(source, 'cupboard.cost.rows_read')
	).data;
	const rowsWritten = rowCount.safeParse(
		probeSourceValue(source, 'cupboard.cost.rows_written')
	).data;
	const r2Success = probeSourceValue(source, 'cloudflare.r2.response.success');
	const r2Code = probeSourceValue(source, 'cloudflare.r2.error.code');
	const r2Outcome =
		r2Code === 10_007
			? 'missing'
			: r2Success === true
				? 'succeeded'
				: r2Success === false || typeof r2Code === 'number'
					? 'failed'
					: 'unknown';

	return {
		traceId: meta.traceId,
		spanId: meta.spanId,
		parentSpanId: meta.parentSpanId,
		name,
		startMs,
		endMs,
		...(name === 'r2_get' && { r2Outcome }),
		...(outcome !== undefined && { invocation: { outcome, wallTimeMs } }),
		...(probe !== undefined && { probe }),
		...((rowsRead !== undefined || rowsWritten !== undefined) && {
			cost: { rowsRead: rowsRead ?? 0, rowsWritten: rowsWritten ?? 0 }
		})
	};
}

export function percentile(
	sortedAscending: readonly number[],
	p: number
): number {
	if (sortedAscending.length === 0) {
		return 0;
	}

	const rank = Math.min(
		sortedAscending.length - 1,
		Math.max(0, Math.ceil((p / 100) * sortedAscending.length) - 1)
	);

	return sortedAscending[rank] ?? 0;
}

interface Bucket {
	durations: number[];
	logCount: number;
	spanRowsRead: number;
	spanRowsWritten: number;
	logRowsRead: number;
	logRowsWritten: number;
	logFailureRecords: number;
	erroredTraces: number;
	spanCount: number;
	unaccountedMs: number;
	spans: Map<string, { count: number; busyMs: number }>;
}

/**
The wall time covered by a set of intervals, overlaps counted once: the
intervals are sorted and merged, then their lengths summed. This is how
concurrent subrequests of one kind add up to time on the clock rather than to
their summed durations.
*/
export function mergeBusy(
	intervals: readonly (readonly [number, number])[]
): number {
	const sorted = intervals.toSorted((a, b) => a[0] - b[0]);
	const first = sorted[0];

	if (first === undefined) {
		return 0;
	}

	let total = 0;
	let [, currentEnd] = first;
	let currentStart = first[0];

	for (const [start, end] of sorted.slice(1)) {
		if (start > currentEnd) {
			total += currentEnd - currentStart;
			currentStart = start;
			currentEnd = end;
		} else if (end > currentEnd) {
			currentEnd = end;
		}
	}

	return total + (currentEnd - currentStart);
}

// A leaf span (no other span in the trace names it as parent) is an actual unit
// of work: a D1 query, an R2 op, a storage exec. The parent spans that only wrap
// them are left out of the breakdown so their time is not counted twice.
function leafSpanKeys(spans: readonly SpanEvent[]): Set<string> {
	const parents = new Set<string>();

	for (const span of spans) {
		if (span.parentSpanId !== undefined) {
			parents.add(`${span.traceId}:${span.parentSpanId}`);
		}
	}

	const leaves = new Set<string>();

	for (const span of spans) {
		const key = `${span.traceId}:${span.spanId ?? ''}`;

		if (span.spanId === undefined || !parents.has(key)) {
			leaves.add(key);
		}
	}

	return leaves;
}

function emptyBucket(): Bucket {
	return {
		durations: [],
		logCount: 0,
		spanRowsRead: 0,
		spanRowsWritten: 0,
		logRowsRead: 0,
		logRowsWritten: 0,
		logFailureRecords: 0,
		erroredTraces: 0,
		spanCount: 0,
		unaccountedMs: 0,
		spans: new Map()
	};
}

const topSpanKinds = 8;

function isLoggedFailure(log: WorkerLog): boolean {
	return isFailureRecord({ level: log.level, status: log.status });
}

export function analyse(
	worker: string,
	window: TimeWindow,
	logs: readonly WorkerLog[],
	traces: readonly TraceSummary[],
	spans: readonly SpanEvent[],
	selection?: ClientTelemetrySelection
): Analysis {
	const buckets = new Map<string, Bucket>();

	const bucketFor = (key: string): Bucket => {
		const existing = buckets.get(key);

		if (existing !== undefined) {
			return existing;
		}

		const created = emptyBucket();
		buckets.set(key, created);

		return created;
	};

	for (const log of logs) {
		const bucket = bucketFor(log.bucket);
		bucket.logCount += 1;
		bucket.logRowsRead += log.rowsRead;
		bucket.logRowsWritten += log.rowsWritten;

		if (isLoggedFailure(log)) {
			bucket.logFailureRecords += 1;
		}
	}

	const bucketByTrace = new Map<string, string>();

	for (const trace of traces) {
		const bucket = bucketFor(trace.bucket);
		bucket.durations.push(trace.durationMs);
		bucket.spanCount += trace.spans;
		bucketByTrace.set(trace.traceId, trace.bucket);

		if (trace.errors.length > 0) {
			bucket.erroredTraces += 1;
		}
	}

	// Operations record their row counts on spans; older deployments logged them.
	let spanRowsRead = 0;
	let spanRowsWritten = 0;

	for (const span of spans) {
		if (span.cost === undefined) {
			continue;
		}

		// The totals count every span, as they count every log. An operation
		// counts the spans of the traces that the traces view returned.
		spanRowsRead += span.cost.rowsRead;
		spanRowsWritten += span.cost.rowsWritten;
		const bucketKey = bucketByTrace.get(span.traceId);

		if (bucketKey === undefined) {
			continue;
		}

		const bucket = bucketFor(bucketKey);
		bucket.spanRowsRead += span.cost.rowsRead;
		bucket.spanRowsWritten += span.cost.rowsWritten;
	}

	const traceErrors = new Map<
		string,
		{ bucket: string; message: string; occurrences: number }
	>();

	for (const trace of traces) {
		for (const message of trace.errors) {
			const key = `${trace.bucket}\0${message}`;
			const current = traceErrors.get(key);

			if (current === undefined) {
				traceErrors.set(key, {
					bucket: trace.bucket,
					message,
					occurrences: 1
				});
			} else {
				current.occurrences += 1;
			}
		}
	}

	// Leaf spans only, grouped by trace and kind so each kind's overlapping
	// intervals merge within a single call before its busy time is summed across
	// calls. A leaf with no usable interval still counts towards the fan-out.
	const leaves = leafSpanKeys(spans);
	const perTraceKind = new Map<
		string,
		{
			bucket: string;
			name: string;
			count: number;
			intervals: [number, number][];
		}
	>();
	const leafIntervalsByTrace = new Map<string, [number, number][]>();

	for (const span of spans) {
		const bucketKey = bucketByTrace.get(span.traceId);

		if (
			bucketKey === undefined ||
			!leaves.has(`${span.traceId}:${span.spanId ?? ''}`)
		) {
			continue;
		}

		const key = `${span.traceId}\0${span.name}`;
		const group = perTraceKind.get(key) ?? {
			bucket: bucketKey,
			name: span.name,
			count: 0,
			intervals: []
		};
		group.count += 1;
		group.intervals.push([span.startMs, span.endMs]);
		perTraceKind.set(key, group);

		const traceIntervals = leafIntervalsByTrace.get(span.traceId) ?? [];
		traceIntervals.push([span.startMs, span.endMs]);
		leafIntervalsByTrace.set(span.traceId, traceIntervals);
	}

	for (const group of perTraceKind.values()) {
		const kinds = bucketFor(group.bucket).spans;
		const kind = kinds.get(group.name) ?? { count: 0, busyMs: 0 };
		kind.count += group.count;
		kind.busyMs += mergeBusy(group.intervals);
		kinds.set(group.name, kind);
	}

	// Subtract the union of the leaf spans from the trace duration. The remainder
	// is time for which the trace contains no leaf-span attribution.
	for (const trace of traces) {
		const inSubrequests = mergeBusy(
			leafIntervalsByTrace.get(trace.traceId) ?? []
		);
		bucketFor(trace.bucket).unaccountedMs += Math.max(
			0,
			trace.durationMs - inSubrequests
		);
	}

	const operations: OperationStat[] = [...buckets]
		.map(([bucket, value]) => {
			const sorted = value.durations.toSorted((a, b) => a - b);
			const totalMs = sorted.reduce((sum, ms) => sum + ms, 0);

			return {
				bucket,
				group: triggerGroup(bucket),
				traceCount: sorted.length,
				totalMs,
				p50Ms: percentile(sorted, 50),
				p95Ms: percentile(sorted, 95),
				maxMs: sorted.at(-1) ?? 0,
				logCount: value.logCount,
				spanRowsRead: value.spanRowsRead,
				spanRowsWritten: value.spanRowsWritten,
				logRowsRead: value.logRowsRead,
				logRowsWritten: value.logRowsWritten,
				logFailureRecords: value.logFailureRecords,
				erroredTraces: value.erroredTraces,
				spanCount: value.spanCount,
				unaccountedMs: value.unaccountedMs,
				spans: [...value.spans]
					.map(([name, stat]) => ({ name, ...stat }))
					.toSorted((a, b) => b.busyMs - a.busyMs || b.count - a.count)
					.slice(0, topSpanKinds)
			};
		})
		.toSorted((a, b) => b.totalMs - a.totalMs || b.logCount - a.logCount);

	const tracedServerMs = traces.reduce((sum, t) => sum + t.durationMs, 0);

	const slowest = traces
		.toSorted((a, b) => b.durationMs - a.durationMs)
		.slice(0, slowestCount);

	const invocationIds = new Set(
		logs.map((log) => log.requestId).filter((id) => id !== undefined)
	);

	const groups = groupOperations(operations);
	const metadataProbes = metadataProbeStats(spans);
	const nativeOutcomes = { succeeded: 0, missing: 0, failed: 0, unknown: 0 };
	for (const span of spans) {
		if (span.r2Outcome !== undefined) {
			nativeOutcomes[span.r2Outcome] += 1;
		}
	}
	const nativeInvocations = spans
		.toSorted((left, right) => right.startMs - left.startMs)
		.flatMap((span) =>
			span.invocation === undefined
				? []
				: {
						traceId: span.traceId,
						...span.invocation,
						spanDurationMs: span.endMs - span.startMs
					}
		);

	return {
		...(spans.some(
			(span) => span.r2Outcome !== undefined || span.invocation !== undefined
		) && {
			nativeReads: { outcomes: nativeOutcomes, invocations: nativeInvocations }
		}),
		...(metadataProbes.length > 0 && { metadataProbes }),
		worker,
		window,
		tracedInvocations: traces.length,
		loggedInvocations: invocationIds.size,
		tracedServerMs,
		wallSpanMs: window.to - window.from,
		tracingAvailable: traces.length > 0,
		verdict: buildVerdict(groups, traces.length > 0, selection),
		groups,
		slowest,
		traceErrors: traceErrors
			.values()
			.toArray()
			.toSorted(
				(a, b) =>
					b.occurrences - a.occurrences ||
					a.bucket.localeCompare(b.bucket) ||
					a.message.localeCompare(b.message)
			),
		totals: {
			spanRowsRead,
			spanRowsWritten,
			logRowsRead: logs.reduce((sum, log) => sum + log.rowsRead, 0),
			logRowsWritten: logs.reduce((sum, log) => sum + log.rowsWritten, 0),
			logFailureRecords: operations.reduce(
				(sum, op) => sum + op.logFailureRecords,
				0
			),
			erroredTraces: operations.reduce((sum, op) => sum + op.erroredTraces, 0)
		}
	};
}

function completeProbeCount(
	values: readonly (number | undefined)[]
): number | 'unknown' {
	if (values.includes(undefined)) {
		return 'unknown';
	}

	return values.reduce<number>((sum, value = 0) => sum + value, 0);
}

function metadataProbeStats(spans: readonly SpanEvent[]): MetadataProbeStat[] {
	const byClient = new Map<string, SpanEvent[]>();

	for (const span of spans) {
		if (span.name !== 'cache-metadata-probe' || span.probe === undefined) {
			continue;
		}

		const key = span.probe.clientTraceId ?? 'uncorrelated';
		const group = byClient.get(key) ?? [];
		group.push(span);
		byClient.set(key, group);
	}

	return [...byClient]
		.map(([clientTraceId, attempts]) => {
			const outcomes = {
				complete: 0,
				continuation: 0,
				refused: 0,
				error: 0,
				unknown: 0
			};
			const pathSets = new Map<
				string,
				{ sourcePath: string; sha256: string; matching: SpanEvent[] }
			>();
			const accessModes = new Set<z.infer<typeof probeAccess>>();
			const clientSpanIds = new Set<string>();
			let earliestMs = Infinity;
			let latestMs = -Infinity;

			for (const span of attempts) {
				earliestMs = Math.min(earliestMs, span.startMs);
				latestMs = Math.max(latestMs, span.endMs);

				if (span.probe?.clientSpanId !== undefined) {
					clientSpanIds.add(span.probe.clientSpanId);
				}

				if (span.probe?.access !== undefined) {
					accessModes.add(span.probe.access);
				}

				outcomes[
					pageProbeOutcome.safeParse(span.probe?.outcome).data ?? 'unknown'
				] += 1;
				const fingerprint = span.probe?.pathSetSha256;

				if (fingerprint === undefined) {
					continue;
				}

				const sourcePath = span.probe?.sourcePath ?? 'unknown';
				const key = JSON.stringify([sourcePath, fingerprint]);
				const group = pathSets.get(key) ?? {
					sourcePath,
					sha256: fingerprint,
					matching: []
				};
				group.matching.push(span);
				pathSets.set(key, group);
			}

			return {
				clientTraceId,
				clientSpanIds: [...clientSpanIds].toSorted((a, b) =>
					a.localeCompare(b)
				),
				attempts: attempts.length,
				requestedPathAttempts: completeProbeCount(
					attempts.map((span) => span.probe?.requestedPaths)
				),
				canonicalReadAttempts: completeProbeCount(
					attempts.map((span) => span.probe?.canonicalReads)
				),
				accessModes: [...accessModes].toSorted((a, b) => a.localeCompare(b)),
				foundPathResults: completeProbeCount(
					attempts.map((span) => span.probe?.foundPaths)
				),
				missingPathResults: completeProbeCount(
					attempts.map((span) => span.probe?.missingPaths)
				),
				continuationAttempts: completeProbeCount(
					attempts.map((span) =>
						span.probe?.continuation === undefined
							? undefined
							: Number(span.probe.continuation)
					)
				),
				summedServerMs: attempts.reduce(
					(sum, span) => sum + span.endMs - span.startMs,
					0
				),
				observedWallSpanMs: latestMs - earliestMs,
				outcomes,
				pathSets: pathSets
					.values()
					.map(({ sourcePath, sha256, matching }) => ({
						sourcePath,
						sha256,
						attempts: matching.length,
						canonicalReadAttempts: completeProbeCount(
							matching.map((span) => span.probe?.canonicalReads)
						),
						requestedPathAttempts: completeProbeCount(
							matching.map((span) => span.probe?.requestedPaths)
						)
					}))
					.toArray()
					.toSorted(
						(a, b) =>
							b.attempts - a.attempts ||
							a.sourcePath.localeCompare(b.sourcePath) ||
							a.sha256.localeCompare(b.sha256)
					)
			};
		})
		.toSorted(
			(a, b) =>
				b.summedServerMs - a.summedServerMs ||
				a.clientTraceId.localeCompare(b.clientTraceId)
		);
}

export function groupOperations(
	operations: readonly OperationStat[]
): OperationGroup[] {
	const byGroup = new Map<string, OperationStat[]>();

	for (const operation of operations) {
		const existing = byGroup.get(operation.group);

		if (existing === undefined) {
			byGroup.set(operation.group, [operation]);
			continue;
		}

		existing.push(operation);
	}

	return [...byGroup]
		.map(([group, groupOps]) => ({
			group,
			tracedServerMs: groupOps.reduce((sum, op) => sum + op.totalMs, 0),
			traceCount: groupOps.reduce((sum, op) => sum + op.traceCount, 0),
			operations: groupOps.toSorted(
				(a, b) => b.totalMs - a.totalMs || b.logCount - a.logCount
			)
		}))
		.toSorted((a, b) => b.tracedServerMs - a.tracedServerMs);
}

/**
Describes a storage read record: a retry by its attempt, error code and
delay, and any other record by its outcome and attempt count.
*/
function formatStorageReadOutcome(event: StorageReadEvent): string {
	if (event.attempt !== undefined) {
		return [
			`attempt ${String(event.attempt)}`,
			event.code === undefined ? 'unknown code' : `code ${String(event.code)}`,
			event.delayMs === undefined
				? 'unknown delay'
				: `retry after ${formatMs(event.delayMs)}`
		].join(' · ');
	}

	return `${event.disposition ?? 'unknown'} · ${event.attempts === undefined ? 'unknown attempts' : `${String(event.attempts)} attempts`}`;
}

function formatMs(ms: number): string {
	if (ms >= 1000) {
		return `${(ms / 1000).toFixed(1)}s`;
	}

	return `${String(Math.round(ms))}ms`;
}

function formatCount(count: number): string {
	if (count >= 1000) {
		return `${(count / 1000).toFixed(1)}k`;
	}

	return String(count);
}

function dominantCost(op: OperationStat): DominantCost {
	const topSpan = op.spans[0];

	if (topSpan === undefined || op.unaccountedMs >= topSpan.busyMs) {
		return { kind: 'outside-spans', durationMs: op.unaccountedMs };
	}

	return {
		kind: 'span',
		durationMs: topSpan.busyMs,
		name: topSpan.name,
		count: topSpan.count
	};
}

/**
Identifies the dominant operation and cost, or the available telemetry's limits.
*/
export function buildVerdict(
	groups: readonly OperationGroup[],
	isTracingAvailable: boolean,
	selection?: ClientTelemetrySelection
): Verdict {
	if (!isTracingAvailable) {
		const busiest = groups
			.flatMap((group) => group.operations)
			.toSorted((a, b) => b.logCount - a.logCount)[0];

		if (busiest === undefined) {
			return {
				kind: 'telemetry-unavailable',
				scope: selection?.kind ?? 'time-window'
			};
		}

		return {
			kind: 'traces-unavailable',
			scope: selection?.kind ?? 'time-window',
			busiest: {
				bucket: busiest.bucket,
				logCount: busiest.logCount,
				logRowsRead: busiest.logRowsRead
			}
		};
	}

	const group =
		groups.find((g) => g.group === 'fetch' && g.tracedServerMs > 0) ??
		groups.find((g) => g.tracedServerMs > 0);
	const top = group?.operations.find((op) => op.totalMs > 0);

	if (group === undefined || top === undefined) {
		return { kind: 'no-positive-duration' };
	}

	return {
		kind: 'dominant-operation',
		group: group.group,
		bucket: top.bucket,
		totalMs: top.totalMs,
		traceCount: top.traceCount,
		sharePercent: Math.round((top.totalMs / group.tracedServerMs) * 100),
		cost: dominantCost(top)
	};
}

function formatVerdict(verdict: Verdict): string {
	switch (verdict.kind) {
		case 'telemetry-unavailable': {
			return verdict.scope === 'client-identifiers'
				? 'No matching request logs or native traces are available. Server telemetry may be sampled, delayed or unavailable; this does not show whether the request executed.'
				: 'No server telemetry is available in the query window. Telemetry may be sampled, delayed or unavailable.';
		}
		case 'traces-unavailable': {
			const coverage =
				verdict.scope === 'client-identifiers'
					? 'No matching native traces are available'
					: 'No native traces are available in the query window';
			const busiest = verdict.busiest;

			return `${coverage} (telemetry may be sampled, delayed or unavailable); the operation with the most log records is ${busiest.bucket} (${formatCount(busiest.logCount)} records, ${formatCount(busiest.logRowsRead)} rows read in those records). Most invocations write no log record, so the number of invocations with log records is not a request count.`;
		}
		case 'no-positive-duration': {
			return 'No trace has a positive duration.';
		}
		case 'dominant-operation': {
			const lead =
				verdict.group === 'fetch' ? 'Push path' : `${verdict.group} work`;
			const cost = verdict.cost;
			const costSummary =
				cost.kind === 'outside-spans'
					? `${formatMs(cost.durationMs)} outside traced leaf spans`
					: `${formatMs(cost.durationMs)} in ${cost.name} (${formatCount(cost.count)} calls)`;

			return `${lead}: most time (${formatMs(verdict.totalMs)} over ${formatCount(verdict.traceCount)} sampled traces, ${String(verdict.sharePercent)}% of ${verdict.group}) is ${verdict.bucket}, ${costSummary}.`;
		}
	}
}

export function summaryRows(analysis: Analysis): ResultRow[] {
	const from = new Date(analysis.window.from).toISOString();
	const to = new Date(analysis.window.to).toISOString();
	const concurrency =
		analysis.wallSpanMs > 0
			? (analysis.tracedServerMs / analysis.wallSpanMs).toFixed(1)
			: '0';

	// With no trace and no span cost, every figure marked (sampled) is zero.
	const hasSampledFigures =
		analysis.tracingAvailable ||
		analysis.totals.spanRowsRead + analysis.totals.spanRowsWritten > 0;

	return [
		{ label: 'Verdict', value: formatVerdict(analysis.verdict) },
		...(hasSampledFigures
			? [
					{
						label: 'Sampling',
						value:
							'Figures marked (sampled), and the traced figures in the operation notes, come from traces, which cover only a sampled share of invocations. Divide traced counts, span row totals, summed times (the traced server time and the first time in each operation note) and concurrency by the trace sampling rate to estimate the figure for all invocations. The division is undefined at a rate of 0, which records no traces. A span row total contains only the costs that recording spans recorded, so its estimate leaves out the costs that the Workers logged. Do not scale p95, per-call averages, percentages or individual durations.'
					}
				]
			: []),
		{
			label: 'Logged figures',
			value:
				'Logged figures come from log records and are not scaled. Logged rows cover only the costs that no recording span records, and logged failure records cover only the records at error or fatal level and the records at warning level or above with a 5xx status. Log record counts and invocations with log records include every record that the Workers write, not only costs and failures.'
		},
		{
			label: 'Window',
			value: `${from} -> ${to} (${formatMs(analysis.wallSpanMs)})`
		},
		{
			label: 'Invocations (sampled)',
			value: formatCount(analysis.tracedInvocations)
		},
		{
			label: 'Invocations with log records',
			value: formatCount(analysis.loggedInvocations)
		},
		{
			label: 'Traced server time (sampled)',
			value: formatMs(analysis.tracedServerMs)
		},
		{ label: 'Concurrency (sampled)', value: `~${concurrency}x` },
		{
			label: 'Span rows read/written (sampled)',
			value: `${formatCount(analysis.totals.spanRowsRead)}/${formatCount(analysis.totals.spanRowsWritten)}`
		},
		{
			label: 'Logged rows read/written',
			value: `${formatCount(analysis.totals.logRowsRead)}/${formatCount(analysis.totals.logRowsWritten)}`
		},
		{
			label: 'Errored traces (sampled)',
			value: String(analysis.totals.erroredTraces)
		},
		{
			label: 'Logged failure records',
			value: String(analysis.totals.logFailureRecords)
		}
	];
}

function tracedPartsOf(op: OperationStat): string[] {
	if (op.traceCount === 0) {
		return [];
	}

	const perCall = Math.round(op.spanCount / op.traceCount);

	return [
		formatMs(op.totalMs),
		`p95 ${formatMs(op.p95Ms)}`,
		`traced ${formatCount(op.traceCount)}×`,
		...(op.spanCount > 0
			? [`${formatCount(op.spanCount)} spans (${formatCount(perCall)}/call)`]
			: []),
		`span r/w ${formatCount(op.spanRowsRead)}/${formatCount(op.spanRowsWritten)}`
	];
}

export function operationRows(
	operations: readonly OperationStat[]
): ResultRow[] {
	return operations.flatMap((op) => {
		const parts = [
			...tracedPartsOf(op),
			...(op.logCount > 0
				? [
						`log records ${formatCount(op.logCount)}`,
						`logged r/w ${formatCount(op.logRowsRead)}/${formatCount(op.logRowsWritten)}`
					]
				: []),
			...(op.erroredTraces > 0
				? [`errored traces ${formatCount(op.erroredTraces)}`]
				: []),
			...(op.logFailureRecords > 0
				? [`logged failure records ${formatCount(op.logFailureRecords)}`]
				: [])
		];

		const head: ResultRow = {
			label: op.bucket,
			value: parts.join(' · ')
		};

		const costs = [
			...op.spans.map((span) => ({
				label: span.name,
				value: `${formatCount(span.count)}× · ${formatMs(span.busyMs)} busy`,
				weight: span.busyMs
			})),
			...(op.unaccountedMs > 0
				? [
						{
							label: 'outside traced leaf spans',
							value: formatMs(op.unaccountedMs),
							weight: op.unaccountedMs
						}
					]
				: [])
		]
			.toSorted((a, b) => b.weight - a.weight)
			.map((cost) => ({ label: `  ↳ ${cost.label}`, value: cost.value }));

		return [head, ...costs];
	});
}

export function slowestRows(analysis: Analysis): ResultRow[] {
	return analysis.slowest.map((trace) => ({
		label: formatMs(trace.durationMs),
		value: `${trace.bucket}${trace.errors.length > 0 ? ' (error)' : ''}`
	}));
}

function probeCountText(value: number | 'unknown'): string {
	return value === 'unknown'
		? 'unknown (incomplete telemetry)'
		: formatCount(value);
}

function metadataProbeRows(probe: MetadataProbeStat): ResultRow[] {
	return [
		{
			label: 'Client span IDs',
			value: probe.clientSpanIds.join(', ') || 'unknown'
		},
		{ label: 'Page attempts', value: formatCount(probe.attempts) },
		{
			label: 'Canonical read attempts',
			value: probeCountText(probe.canonicalReadAttempts)
		},
		{ label: 'Access modes', value: probe.accessModes.join(', ') || 'unknown' },
		{
			label: 'Requested path attempts',
			value: `${probeCountText(probe.requestedPathAttempts)} (unique paths unknown)`
		},
		{
			label: 'Found/missing path results',
			value: `${probeCountText(probe.foundPathResults)}/${probeCountText(probe.missingPathResults)}`
		},
		{
			label: 'Continuation attempts',
			value: probeCountText(probe.continuationAttempts)
		},
		{
			label: 'Outcomes',
			value: Object.entries(probe.outcomes)
				.map(([outcome, count]) => `${outcome} ${formatCount(count)}`)
				.join(' · ')
		},
		{
			label: 'Summed server duration',
			value: `${formatMs(probe.summedServerMs)} (overlapping attempts add)`
		},
		{
			label: 'Observed probe wall span',
			value: formatMs(probe.observedWallSpanMs)
		},
		...probe.pathSets.map((set) => ({
			label: `Path set ${set.sha256} · ${set.sourcePath === 'unknown' ? 'unknown source' : set.sourcePath}`,
			value: `${formatCount(set.attempts)} attempts · ${probeCountText(set.requestedPathAttempts)} requested path attempts · ${probeCountText(set.canonicalReadAttempts)} canonical read attempts${set.attempts > 1 ? ' (repeated exact set)' : ''}`
		}))
	];
}

export function traceErrorRows(analysis: Analysis): ResultRow[] {
	return analysis.traceErrors.map((error) => ({
		label: `${formatCount(error.occurrences)}× ${error.bucket}`,
		value: error.message
	}));
}

interface Options {
	readonly clientLogs?: string;
	readonly controlWorker?: string;
	readonly interval?: TimeWindow;
	readonly traceIds?: readonly string[];
	readonly worker: string;
	readonly searchMinutes: number;
	readonly sinceMinutes: number | undefined;
	readonly account: string | undefined;
	readonly mode: ReporterMode;
	readonly forceLogin: boolean;
	readonly githubJob: GitHubJobReference | undefined;
	readonly status: number | undefined;
	readonly hostname: string | undefined;
}

function resolveMode(
	isJson: boolean,
	outputMode: string | undefined
): ReporterMode {
	if (isJson) {
		return 'json';
	}

	if (outputMode === 'terminal' || outputMode === 'json') {
		return resolveReporterMode(outputMode);
	}

	if (outputMode !== undefined) {
		throw new InvalidOutputModeError(outputMode);
	}

	return resolveReporterMode();
}

function positiveNumber(value: string): number {
	const parsed = Number(value);

	if (!Number.isFinite(parsed) || parsed <= 0) {
		throw new InvalidArgumentError('Expected a positive number.');
	}

	return parsed;
}

function httpStatus(value: string): number {
	const parsed = httpStatusSchema.safeParse(Number(value));

	if (!parsed.success) {
		throw new InvalidArgumentError(
			'Expected an HTTP status code from 100 to 599.'
		);
	}

	return parsed.data;
}

export class InvalidStatusQueryError extends DiagnoseError {
	constructor(message: string) {
		super(message);
		this.name = 'InvalidStatusQueryError';
	}
}

interface ProgramFlags {
	readonly clientLogs?: string;
	readonly controlWorker?: string;
	readonly from?: number;
	readonly to?: number;
	readonly traceId?: readonly string[];
	readonly worker: string;
	readonly search: number;
	readonly since?: number;
	readonly account?: string;
	readonly outputMode?: string;
	readonly json?: boolean;
	readonly login?: boolean;
	readonly status?: number;
	readonly hostname?: string;
}

export function parseOptions(arguments_: readonly string[]): Options {
	const program = new Command()
		.name('diagnose-push')
		.description(
			'Analyse cupboard pushes or find HTTP responses by status, from Cloudflare Workers telemetry.'
		)
		.argument(
			'[github-job-url]',
			'use the start and completion times of a GitHub Actions job'
		)
		.option('--worker <name>', 'Worker script to query', 'cupboard-tenant')
		.option(
			'--control-worker <name>',
			'also query this control Worker in the same report'
		)
		.option(
			'--from <timestamp>',
			'start of an explicit UTC failure interval',
			utcTimestamp
		)
		.option(
			'--to <timestamp>',
			'end of an explicit UTC failure interval',
			utcTimestamp
		)
		.option(
			'--trace-id <ids...>',
			'retrieve only these native trace IDs',
			nativeTraceIdArgument
		)
		.option(
			'--client-logs <directory>',
			'read client diagnostic logs from an extracted artifact directory'
		)
		.option(
			'--search <minutes>',
			'how far back to look for activity',
			positiveNumber,
			defaultSearchMinutes
		)
		.option(
			'--since <minutes>',
			'query this many minutes of activity',
			positiveNumber
		)
		.option('--account <id>', 'Cloudflare account id (otherwise resolved)')
		.option(
			'--status <code>',
			'list HTTP responses with this status (requires an explicit window)',
			httpStatus
		)
		.option('--hostname <host>', 'restrict --status to this request host')
		.option('--output-mode <mode>', 'force the output mode: terminal or json')
		.option('--json', 'shorthand for --output-mode json')
		.option('--login', 'force a fresh browser login, ignoring the cached grant')
		.allowExcessArguments(false);

	program.parse(arguments_, { from: 'user' });

	const flags = program.opts<ProgramFlags>();
	if (
		(flags.from === undefined) !== (flags.to === undefined) ||
		(flags.from !== undefined &&
			flags.to !== undefined &&
			flags.from >= flags.to)
	) {
		throw new InvalidStatusQueryError(
			'--from and --to must specify an increasing UTC interval'
		);
	}
	if (flags.from !== undefined && flags.since !== undefined) {
		throw new InvalidStatusQueryError(
			'--since cannot be combined with --from and --to'
		);
	}
	const githubJobUrl = program.args[0];

	if (
		githubJobUrl === undefined &&
		flags.status !== undefined &&
		flags.since === undefined &&
		flags.from === undefined
	) {
		throw new InvalidStatusQueryError(
			'--status requires --since <minutes> or a GitHub Actions job URL'
		);
	}

	if (flags.status === undefined && flags.hostname !== undefined) {
		throw new InvalidStatusQueryError('--hostname requires --status');
	}

	return {
		...(flags.controlWorker !== undefined && {
			controlWorker: flags.controlWorker
		}),
		...(flags.from !== undefined &&
			flags.to !== undefined && {
				interval: { from: flags.from, to: flags.to }
			}),
		...(flags.traceId !== undefined && { traceIds: flags.traceId }),
		...(flags.clientLogs !== undefined && { clientLogs: flags.clientLogs }),
		worker: flags.worker,
		searchMinutes: flags.search,
		sinceMinutes: flags.since,
		account: flags.account,
		mode: resolveMode(flags.json ?? false, flags.outputMode),
		forceLogin: flags.login ?? false,
		status: flags.status,
		hostname: flags.hostname,
		githubJob:
			githubJobUrl === undefined ? undefined : parseGitHubJobUrl(githubJobUrl)
	};
}

function utcTimestamp(value: string): number {
	const timestamp = Date.parse(value);
	if (
		!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(value) ||
		!Number.isFinite(timestamp)
	) {
		throw new InvalidArgumentError(
			'Expected a UTC timestamp such as 2026-10-26T01:26:00Z.'
		);
	}
	return timestamp;
}

function nativeTraceIdArgument(
	value: string,
	previous: readonly string[] = []
): readonly string[] {
	if (!/^[0-9a-f]{1,32}$/u.test(value) || /^0+$/u.test(value)) {
		throw new InvalidArgumentError(
			'Expected a nonzero hexadecimal native trace ID of at most 32 characters.'
		);
	}
	return [...previous, value];
}

const githubJobPath =
	/^\/([^/]+)\/([^/]+)\/actions\/runs\/(\d+)\/job\/(\d+)\/?$/u;

export function parseGitHubJobUrl(value: string): GitHubJobReference {
	let url: URL;

	try {
		url = new URL(value);
	} catch (error) {
		throw new InvalidGitHubJobUrlError(value, { cause: error });
	}

	const match = githubJobPath.exec(url.pathname);

	if (match === null || url.hostname !== 'github.com') {
		throw new InvalidGitHubJobUrlError(value);
	}

	const [, owner, repository, runId, jobId] = match;

	if (
		owner === undefined ||
		repository === undefined ||
		runId === undefined ||
		jobId === undefined
	) {
		throw new InvalidGitHubJobUrlError(value);
	}

	return { owner, repository, runId, jobId };
}

const githubJobSchema = z.object({
	id: z.number().int(),
	run_id: z.number().int(),
	started_at: z.string().nullable(),
	completed_at: z.string().nullish()
});

const githubJobWindowMarginMs = 2 * 60 * 1000;

export async function windowForGitHubJob(
	reference: GitHubJobReference,
	now: number,
	fetcher: typeof fetch = fetch
): Promise<TimeWindow> {
	const token = env.GITHUB_TOKEN ?? env.GH_TOKEN;
	const response = await fetcher(
		`https://api.github.com/repos/${encodeURIComponent(reference.owner)}/${encodeURIComponent(reference.repository)}/actions/jobs/${reference.jobId}`,
		{
			headers: {
				accept: 'application/vnd.github+json',
				'user-agent': 'cupboard-diagnose-push',
				...(token !== undefined && { authorization: `Bearer ${token}` })
			}
		}
	);

	if (!response.ok) {
		throw new GitHubJobRequestError(reference, response.status);
	}

	const metadata: unknown = await response.json();
	const parsed = githubJobSchema.safeParse(metadata);

	if (
		!parsed.success ||
		String(parsed.data.id) !== reference.jobId ||
		String(parsed.data.run_id) !== reference.runId ||
		parsed.data.started_at === null
	) {
		throw new InvalidGitHubJobMetadataError(reference, metadata);
	}

	const startedAt = Date.parse(parsed.data.started_at);
	const completedAt =
		parsed.data.completed_at === null || parsed.data.completed_at === undefined
			? now
			: Date.parse(parsed.data.completed_at) + githubJobWindowMarginMs;

	if (!Number.isFinite(startedAt) || !Number.isFinite(completedAt)) {
		throw new InvalidGitHubJobMetadataError(reference, parsed.data);
	}

	return {
		from: startedAt - githubJobWindowMarginMs,
		to: Math.min(now, completedAt)
	};
}

const cachedGrantSchema = z.object({
	access_token: z.string().min(1),
	refresh_token: z.string().min(1).optional(),
	expires_at: z.number().int()
});

const tokenResponseSchema = z.object({
	access_token: z.string().min(1),
	refresh_token: z.string().min(1).optional(),
	expires_in: z.number().int().positive().optional()
});

interface Grant {
	readonly accessToken: string;
	readonly refreshToken: string | undefined;
	readonly expiresAt: number;
}

function tokenCachePath(): string {
	return path.join(cacheDirectory(), 'diagnose-push-token.json');
}

async function readCachedGrant(): Promise<Grant | undefined> {
	const contents = await readSecretFile(tokenCachePath());

	if (contents === undefined) {
		return undefined;
	}

	let payload: unknown;

	try {
		payload = JSON.parse(contents);
	} catch {
		return undefined;
	}

	const parsed = cachedGrantSchema.safeParse(payload);

	if (!parsed.success) {
		return undefined;
	}

	return {
		accessToken: parsed.data.access_token,
		refreshToken: parsed.data.refresh_token,
		expiresAt: parsed.data.expires_at
	};
}

function isFresh(grant: Grant, now: number): boolean {
	return grant.expiresAt > now + 60_000;
}

async function loadClientId(): Promise<string> {
	const raw = await readFile(
		path.join(repositoryRoot, 'cf_analytics_client_id'),
		{
			encoding: 'utf8'
		}
	);
	const clientId = raw.trim();

	if (clientId === '') {
		throw new EmptyCloudflareClientIdError();
	}

	return clientId;
}

async function exchange(
	form: Readonly<Record<string, string>>,
	previous: Grant | undefined,
	now: number
): Promise<Grant> {
	const response = await fetch(tokenEndpoint, postForm(form));

	if (!response.ok) {
		throw new CloudflareTokenRequestError(response.status);
	}

	const parsed = tokenResponseSchema.safeParse(await response.json());

	if (!parsed.success) {
		throw new InvalidCloudflareTokenResponseError(parsed.error.issues);
	}

	const grant: Grant = {
		accessToken: parsed.data.access_token,
		// Cloudflare may rotate the refresh token, or omit it on a refresh; keep
		// the previous one when the response does not replace it.
		refreshToken: parsed.data.refresh_token ?? previous?.refreshToken,
		expiresAt: now + (parsed.data.expires_in ?? 3600) * 1000
	};

	await writeCachedGrant(grant);

	return grant;
}

async function login(clientId: string, ui: CliUi, now: number): Promise<Grant> {
	const obtained = await obtainAuthorizationCode({
		authorizationEndpoint,
		clientId,
		scope: observabilityScope,
		nonce: randomBytes(32).toBase64({
			alphabet: 'base64url',
			omitPadding: true
		}),
		openBrowser: (url) => {
			ui.openBrowser(url);
		},
		loopback
	});

	return exchange(
		{
			grant_type: 'authorization_code',
			code: obtained.code,
			redirect_uri: obtained.redirectUri,
			client_id: clientId,
			code_verifier: obtained.codeVerifier
		},
		undefined,
		now
	);
}

// Returns undefined when the refresh is declined (a revoked or expired grant)
// so the caller falls back to an interactive login.
async function refresh(
	clientId: string,
	grant: Grant,
	now: number
): Promise<Grant | undefined> {
	if (grant.refreshToken === undefined) {
		return undefined;
	}

	try {
		return await exchange(
			{
				grant_type: 'refresh_token',
				refresh_token: grant.refreshToken,
				client_id: clientId
			},
			grant,
			now
		);
	} catch {
		return undefined;
	}
}

async function writeCachedGrant(grant: Grant): Promise<void> {
	const stored: z.infer<typeof cachedGrantSchema> = {
		access_token: grant.accessToken,
		...(grant.refreshToken !== undefined && {
			refresh_token: grant.refreshToken
		}),
		expires_at: grant.expiresAt
	};

	await writeSecretFile(tokenCachePath(), `${JSON.stringify(stored)}\n`);
}

async function authenticate(
	ui: CliUi,
	options: Options,
	now: number
): Promise<string> {
	const clientId = await loadClientId();
	const cached = options.forceLogin ? undefined : await readCachedGrant();

	if (cached !== undefined && isFresh(cached, now)) {
		return cached.accessToken;
	}

	if (cached?.refreshToken !== undefined) {
		const renewed = await refresh(clientId, cached, now);

		if (renewed !== undefined) {
			return renewed.accessToken;
		}
	}

	ui.info('Logging in to Cloudflare for Workers Observability...');

	const grant = await login(clientId, ui, now);

	return grant.accessToken;
}

async function resolveAccountId(
	client: Cloudflare,
	override: string | undefined
): Promise<string> {
	const fromEnv = override ?? env.CLOUDFLARE_ACCOUNT_ID;

	if (fromEnv !== undefined && fromEnv !== '') {
		return fromEnv;
	}

	const accounts: CloudflareAccountSummary[] = [];

	for await (const account of client.accounts.list()) {
		accounts.push({ id: account.id, name: account.name });
	}

	const sole = accounts[0];

	if (sole !== undefined && accounts.length === 1) {
		return sole.id;
	}

	throw new CloudflareAccountRequiredError(accounts);
}

function serviceFilter(worker: string): {
	readonly key: string;
	readonly operation: 'eq';
	readonly type: 'string';
	readonly value: string;
} {
	return {
		key: '$metadata.service',
		operation: 'eq',
		type: 'string',
		value: worker
	};
}

interface TelemetrySelection {
	readonly worker: string;
	readonly controlWorker?: string;
	readonly traceIds?: readonly string[];
	readonly status?: number | undefined;
	readonly hostname?: string | undefined;
}

/**
Matches the invocations that answered with `status`, optionally only for one
`Host`. A root span records the response; telemetry from before the Workers
stopped writing invocation logs records it in the invocation log instead.
*/
function httpStatusFilter(
	status: number,
	hostname: string | undefined
): NonNullable<TelemetryQueryParams.Parameters['filters']>[number] {
	return {
		kind: 'group',
		filterCombination: 'or',
		filters: [
			{
				kind: 'group',
				filterCombination: 'and',
				filters: [
					{
						key: '$metadata.type',
						operation: 'eq',
						type: 'string',
						value: 'span'
					},
					{
						key: 'cloudflare.outcome',
						operation: 'exists',
						type: 'string'
					},
					{
						key: 'http.response.status_code',
						operation: 'eq',
						type: 'number',
						value: status
					},
					...(hostname === undefined
						? []
						: [
								{
									key: 'server.address',
									operation: 'eq' as const,
									type: 'string' as const,
									value: hostname
								}
							])
				]
			},
			{
				kind: 'group',
				filterCombination: 'and',
				filters: [
					{
						key: '$metadata.type',
						operation: 'eq',
						type: 'string',
						value: 'cf-worker-event'
					},
					{
						key: '$workers.event.response.status',
						operation: 'eq',
						type: 'number',
						value: status
					},
					...(hostname === undefined
						? []
						: [
								{
									key: '$workers.event.request.headers.host',
									operation: 'eq' as const,
									type: 'string' as const,
									value: hostname
								}
							])
				]
			}
		]
	};
}

function telemetryParameters(
	selection: TelemetrySelection
): TelemetryQueryParams.Parameters {
	const filters: NonNullable<TelemetryQueryParams.Parameters['filters']> = [
		serviceFilter(selection.worker)
	];
	if (selection.traceIds !== undefined) {
		filters.push({
			key: '$metadata.traceId',
			operation: 'in',
			type: 'string',
			value: selection.traceIds.join(',')
		});
	}

	if (selection.status !== undefined) {
		filters.push(httpStatusFilter(selection.status, selection.hostname));
	}

	return { filterCombination: 'and', filters };
}

type PageProgress = (pageRows: number) => void;

export interface TelemetryPageResponse {
	readonly events?: { readonly events?: unknown[] | null } | null;
	readonly traces?: unknown[] | null;
}

export type TelemetryQuery = (parameters: {
	readonly view: 'events' | 'traces';
	readonly limit: number;
	readonly timeframe: { readonly from: number; readonly to: number };
	readonly offset?: string;
	readonly offsetDirection?: 'next';
}) => Promise<TelemetryPageResponse>;

type Sleep = (ms: number) => Promise<void>;

const defaultSleep: Sleep = (ms) =>
	new Promise((resolve) => setTimeout(resolve, ms));

const telemetryQueryAttempts = 5;
const telemetryRetryBaseDelayMs = 500;
const unauthorisedStatus: number = StatusCodes.UNAUTHORIZED;
const tooManyRequestsStatus: number = StatusCodes.TOO_MANY_REQUESTS;

export const minPageLimit = 25;
const relaxAfterCleanPages = 4;

// The telemetry endpoint intermittently answers a bare 401 for a valid token,
// and 429/5xx are ordinary transient refusals; all are worth a few retries
// before the run fails.
function isRetryableTelemetryStatus(status: number): boolean {
	return (
		status === unauthorisedStatus ||
		status === tooManyRequestsStatus ||
		status >= serverErrorThreshold
	);
}

function telemetryErrorStatus(error: unknown): number | undefined {
	if (!(error instanceof Cloudflare.APIError)) {
		return undefined;
	}

	const status: unknown = error.status;

	return typeof status === 'number' ? status : undefined;
}

// The telemetry endpoint caps a response body at about a megabyte and truncates
// past it, so a page of large rows (a burst of fault logs, each containing a
// serialised error) arrives as an unterminated JSON body the SDK cannot parse.
// The failure is a plain parse error, not an API status, so it is told apart by
// its message.
function isTruncatedBodyError(error: unknown): boolean {
	return (
		error instanceof Error &&
		/invalid json response body|unterminated string|unexpected end of (json|input)/i.test(
			error.message
		)
	);
}

// The row count of a page, adapted to the response-body cap the telemetry
// endpoint truncates at. A truncated body means the rows overflowed the cap,
// not that the timeframe was wrong, so the same page refetched with fewer rows
// fits: the limit halves on each truncation, down to a floor. It eases back up
// after a run of clean pages so the sparse remainder of a window is not walked
// one tiny page at a time once a dense burst is behind it.
class AdaptivePageLimit {
	private limit: number;
	private cleanPages = 0;
	readonly #ceiling: number;

	constructor(ceiling: number = pageLimit) {
		this.#ceiling = ceiling;
		this.limit = ceiling;
	}

	value(): number {
		return this.limit;
	}

	// Halve the page after a truncated body. Returns false once the floor is
	// reached, where a smaller page cannot help and the parse failure is real.
	shrink(): boolean {
		if (this.limit <= minPageLimit) {
			return false;
		}

		this.limit = Math.max(minPageLimit, Math.floor(this.limit / 2));
		this.cleanPages = 0;

		return true;
	}

	// A page parsed cleanly. After a short run of them, ease the limit back up.
	relax(): void {
		if (this.limit >= this.#ceiling) {
			return;
		}

		this.cleanPages += 1;

		if (!(this.cleanPages >= relaxAfterCleanPages)) {
			return;
		}

		this.limit = Math.min(this.#ceiling, this.limit * 2);
		this.cleanPages = 0;
	}
}

interface FetchedPage {
	readonly response: TelemetryPageResponse;
	readonly limit: number;
}

async function queryPageWithRetry(
	query: TelemetryQuery,
	parameters: Omit<Parameters<TelemetryQuery>[0], 'limit'>,
	pageSize: AdaptivePageLimit,
	sleep: Sleep
): Promise<FetchedPage> {
	let attempt = 0;

	for (;;) {
		try {
			const limit = pageSize.value();
			const response = await query({ ...parameters, limit });
			pageSize.relax();

			return { response, limit };
		} catch (error) {
			// A truncation retry refetches the same page smaller; it is not a
			// transient refusal, so it does not spend the retry budget.
			if (isTruncatedBodyError(error) && pageSize.shrink()) {
				continue;
			}

			attempt += 1;
			const status = telemetryErrorStatus(error);

			if (
				status === undefined ||
				attempt >= telemetryQueryAttempts ||
				!isRetryableTelemetryStatus(status)
			) {
				throw error;
			}

			await sleep(
				telemetryRetryBaseDelayMs * attempt +
					Math.random() * telemetryRetryBaseDelayMs
			);
		}
	}
}

function pageRowsOf(
	response: TelemetryPageResponse,
	view: 'events' | 'traces'
): unknown[] {
	return view === 'events'
		? (response.events?.events ?? [])
		: (response.traces ?? []);
}

function smallestCursor(
	page: readonly unknown[],
	cursorOf: (row: unknown) => string | undefined
): string | undefined {
	let smallest: string | undefined;

	for (const row of page) {
		const id = cursorOf(row);

		if (id !== undefined && (smallest === undefined || id < smallest)) {
			smallest = id;
		}
	}

	return smallest;
}

function oldestTimestamp(
	page: readonly unknown[],
	timestampOf: (row: unknown) => number | undefined
): number | undefined {
	let oldest: number | undefined;

	for (const row of page) {
		const at = timestampOf(row);

		if (at !== undefined && (oldest === undefined || at < oldest)) {
			oldest = at;
		}
	}

	return oldest;
}

// The telemetry API leaves out rows at exactly `from` and at exactly `to`. A
// `TimeWindow` includes both ends, so the query widens it by a millisecond on
// each side.
function apiTimeframe(window: TimeWindow): {
	readonly from: number;
	readonly to: number;
} {
	return { from: window.from - 1, to: window.to + 1 };
}

// The traces view returns at most 500 rows a page, whatever the requested
// limit. This cap was observed and is not documented. The timeframe walk asks
// for 500, so a page with `limit` rows shows that the view may have had more
// rows than it returned.
const timeframePageLimit = 500;

async function fetchByCursor(
	query: TelemetryQuery,
	view: 'events' | 'traces',
	window: TimeWindow,
	cursorOf: (row: unknown) => string | undefined,
	timestampOf: (row: unknown) => number | undefined,
	onPage: PageProgress,
	sleep: Sleep
): Promise<unknown[]> {
	const rows: unknown[] = [];
	const seen = new Set<string>();
	const pageSize = new AdaptivePageLimit();
	let upper = window.to;
	let offset: string | undefined;

	for (;;) {
		const { response } = await queryPageWithRetry(
			query,
			{
				view,
				timeframe: apiTimeframe({ from: window.from, to: upper }),
				...(offset !== undefined && {
					offset,
					offsetDirection: 'next' as const
				})
			},
			pageSize,
			sleep
		);

		const page = pageRowsOf(response, view);

		if (page.length === 0) {
			break;
		}

		const fresh = page.filter((row) => {
			const id = cursorOf(row);

			return id === undefined || !seen.has(id);
		});

		for (const row of fresh) {
			const id = cursorOf(row);

			if (id !== undefined) {
				seen.add(id);
			}
		}

		rows.push(...fresh);
		onPage(fresh.length);

		const next = smallestCursor(page, cursorOf);

		if (next !== undefined && (offset === undefined || next < offset)) {
			offset = next;
			continue;
		}

		// The cursor cannot move any lower within this bound. Step the bound
		// below the oldest timestamp seen and start a fresh cursor beneath it;
		// everything at or above that timestamp is already collected.
		const oldest = oldestTimestamp(page, timestampOf);

		if (oldest === undefined || oldest <= window.from) {
			break;
		}

		upper = oldest - 1;
		offset = undefined;
	}

	return rows;
}

// Pages a view without a cursor by moving the timeframe's upper bound down to
// the millisecond of the oldest row on each page. The rows in that
// millisecond may not all fit on the page, so the next page reads the
// millisecond again and drops the rows that the walk has already collected.
// After a page with nothing new, the walk moves the bound one millisecond
// lower. If that page is full, the millisecond had more rows than one page,
// and the walk warns that some were lost.
//
// The walk ends on an empty page or when the bound passes `window.from`.
// The 500-row cap is observed, not documented, so a short page does not end
// the window.
async function fetchByTimeframe(
	query: TelemetryQuery,
	view: 'events' | 'traces',
	window: TimeWindow,
	timestampOf: (row: unknown) => number | undefined,
	onPage: PageProgress,
	sleep: Sleep
): Promise<unknown[]> {
	const rows: unknown[] = [];
	const pageSize = new AdaptivePageLimit(timeframePageLimit);
	let upper = window.to;
	let boundary = new Set<string>();
	// A row without a readable timestamp cannot place the bound, and any later
	// page may return it again. The walk keeps such rows for its whole length,
	// so it collects each of them once.
	const unreadable = new Set<string>();

	while (upper >= window.from) {
		const { response, limit } = await queryPageWithRetry(
			query,
			{
				view,
				timeframe: apiTimeframe({ from: window.from, to: upper })
			},
			pageSize,
			sleep
		);

		const page = pageRowsOf(response, view);

		if (page.length === 0) {
			break;
		}

		const fresh = page.filter((row) => {
			const key = JSON.stringify(row);

			return !boundary.has(key) && !unreadable.has(key);
		});

		if (fresh.length === 0) {
			if (page.length >= limit) {
				// A full page of rows from one millisecond means that the millisecond
				// has more rows than one page, and the view offers no cursor into it.
				console.warn(
					`telemetry ${view} truncated at ${String(upper)}: a same-millisecond burst exceeds one page`
				);
			}

			upper -= 1;
			boundary = new Set();
			continue;
		}

		rows.push(...fresh);
		onPage(fresh.length);

		for (const row of fresh) {
			if (timestampOf(row) === undefined) {
				unreadable.add(JSON.stringify(row));
			}
		}

		const oldest = oldestTimestamp(fresh, timestampOf) ?? upper;
		const atBoundary = fresh
			.filter((row) => timestampOf(row) === oldest)
			.map((row) => JSON.stringify(row));

		// At a repeated upper bound the boundary set grows instead of resetting,
		// so the walk either moves the bound lower or reaches a page with nothing
		// new.
		boundary = new Set(
			oldest === upper ? [...boundary, ...atBoundary] : atBoundary
		);
		upper = oldest;
	}

	return rows;
}

// Walks a telemetry view a page at a time, newest rows first. A view whose
// rows have a cursor ID pages by cursor, and any other view pages by
// timeframe.
export async function fetchPaged(
	query: TelemetryQuery,
	view: 'events' | 'traces',
	window: TimeWindow,
	timestampOf: (row: unknown) => number | undefined,
	cursorOf: ((row: unknown) => string | undefined) | undefined,
	onPage: PageProgress,
	sleep: Sleep = defaultSleep
): Promise<unknown[]> {
	if (cursorOf !== undefined) {
		return fetchByCursor(
			query,
			view,
			window,
			cursorOf,
			timestampOf,
			onPage,
			sleep
		);
	}

	return fetchByTimeframe(query, view, window, timestampOf, onPage, sleep);
}

export function sliceWindow(window: TimeWindow): TimeWindow[] {
	const span = window.to - window.from;

	if (span <= 0) {
		return [window];
	}

	const count = Math.min(
		maxSlices,
		Math.max(1, Math.round(span / (sliceTargetMinutes * 60 * 1000)))
	);
	const size = Math.ceil(span / count);
	const slices: TimeWindow[] = [];

	for (let index = 0; index < count; index += 1) {
		const from = window.from + index * size;

		if (from > window.to) {
			break;
		}

		// The last slice reaches the window's end so the inclusive final
		// millisecond is covered and no stray sliver is left over.
		const to =
			index === count - 1 ? window.to : Math.min(window.to, from + size - 1);
		slices.push({ from, to });
	}

	return slices;
}

async function mapWithConcurrency<T, R>(
	items: readonly T[],
	limit: number,
	task: (item: T) => Promise<R>
): Promise<R[]> {
	const results: R[] = Array.from({ length: items.length });
	let next = 0;

	const worker = async (): Promise<void> => {
		for (let index = next++; index < items.length; index = next++) {
			const item = items[index];

			if (item !== undefined) {
				results[index] = await task(item);
			}
		}
	};

	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, () => worker())
	);

	return results;
}

type TelemetryView = 'events' | 'traces';

interface ViewProgress {
	rows: number;
	pages: number;
	slicesDone: number;
}

const traceStartSchema = z.object({ traceStartMs: z.number() });

// The traces walk reads only the start time, so a trace that
// `parseTraceSummary` rejects still moves the bound below it.
export function traceStartOf(row: unknown): number | undefined {
	return traceStartSchema.safeParse(row).data?.traceStartMs;
}

const timestampOf: Record<TelemetryView, (row: unknown) => number | undefined> =
	{
		events: (row) => eventSchema.safeParse(row).data?.timestamp,
		traces: traceStartOf
	};

const eventCursorSchema = z.object({
	$metadata: z.object({ id: z.string() })
});

const cursorOf: Record<
	TelemetryView,
	((row: unknown) => string | undefined) | undefined
> = {
	events: (row) => eventCursorSchema.safeParse(row).data?.$metadata.id,
	traces: undefined
};

// Both views and every slice share one bounded pool of in-flight queries.
// Disjoint slices need no dedup; their rows are concatenated per view.
export async function fetchTelemetry(
	client: Cloudflare,
	accountId: string,
	selection: TelemetrySelection,
	window: TimeWindow,
	onProgress: (
		view: TelemetryView,
		progress: ViewProgress,
		sliceCount: number
	) => void
): Promise<Record<TelemetryView, unknown[]>> {
	const slices = sliceWindow(window);
	const workers = [
		...new Set([
			selection.worker,
			...(selection.controlWorker === undefined
				? []
				: [selection.controlWorker])
		])
	];
	const identifierBatches =
		selection.traceIds === undefined
			? [undefined]
			: chunk([...new Set(selection.traceIds)], 50);
	const totalSlices = slices.length * workers.length * identifierBatches.length;
	const views: readonly TelemetryView[] =
		selection.status === undefined ? ['events', 'traces'] : ['events'];
	const progress: Record<TelemetryView, ViewProgress> = {
		events: { rows: 0, pages: 0, slicesDone: 0 },
		traces: { rows: 0, pages: 0, slicesDone: 0 }
	};
	const out: Record<TelemetryView, unknown[]> = { events: [], traces: [] };

	const tasks = workers.flatMap((worker) =>
		identifierBatches.flatMap((traceIds) =>
			views.flatMap((view) =>
				slices.map((slice) => ({ worker, traceIds, view, slice }))
			)
		)
	);

	await mapWithConcurrency(
		tasks,
		fetchConcurrency,
		async ({ worker, traceIds, view, slice }) => {
			const query: TelemetryQuery = (parameters) =>
				client.workers.observability.telemetry.query({
					account_id: accountId,
					queryId: 'cupboard-diagnose-push',
					parameters: telemetryParameters({
						...selection,
						worker,
						...(traceIds !== undefined && { traceIds })
					}),
					...parameters
				});
			const rows = await fetchPaged(
				query,
				view,
				slice,
				timestampOf[view],
				cursorOf[view],
				(pageRows) => {
					progress[view].rows += pageRows;
					progress[view].pages += 1;
					onProgress(view, progress[view], totalSlices);
				},
				defaultSleep
			);
			progress[view].slicesDone += 1;
			onProgress(view, progress[view], totalSlices);

			// A slice can contain tens of thousands of rows; spreading them into push
			// would overflow the argument stack, so append element by element.
			for (const row of rows) {
				out[view].push(row);
			}
		}
	);

	return out;
}

/**
Renders the analysis: the result card and per-group notes in terminal mode.
JSON mode writes the analysis alone to stdout, apart from the progress
events on stderr, so it can be piped or redirected on its own.
*/
export function renderAnalysis(
	ui: CliUi,
	reporter: Reporter,
	mode: ReporterMode,
	analysis: Analysis
): void {
	if (mode === 'json') {
		reporter.data(JSON.stringify(analysis));

		return;
	}

	reporter.result({
		kind: 'push-diagnostic',
		data: analysis,
		rows: summaryRows(analysis)
	});

	renderDiagnosticAttachments(ui, analysis);

	for (const group of analysis.groups) {
		ui.note(
			`${group.group} · ${formatMs(group.tracedServerMs)} · ${formatCount(group.traceCount)} traced (sampled)`,
			operationRows(group.operations)
		);
	}

	if (analysis.slowest.length > 0) {
		ui.note('Slowest invocations (sampled)', slowestRows(analysis));
	}

	const metadataProbes = analysis.metadataProbes ?? [];

	for (const probe of metadataProbes) {
		ui.note(
			`Metadata probes · ${probe.clientTraceId === 'uncorrelated' ? 'uncorrelated' : `client trace ${probe.clientTraceId}`}`,
			metadataProbeRows(probe)
		);
	}

	if (analysis.traceErrors.length > 0) {
		ui.note('Trace errors (sampled)', traceErrorRows(analysis));
	}
	if (analysis.nativeReads !== undefined) {
		ui.note('Native R2 evidence', [
			{
				label: 'Read outcomes',
				value: JSON.stringify(analysis.nativeReads.outcomes)
			},
			{
				label: 'Coverage limit',
				value:
					'Unknown reads have no terminal response attributes. Span duration, including zero, does not establish success. Force-closed spans can understate elapsed time.'
			},
			...analysis.nativeReads.invocations
				.filter((invocation) => invocation.outcome !== 'ok')
				.slice(0, slowestCount)
				.map((invocation) => ({
					label: `Trace ${invocation.traceId} · ${invocation.outcome}`,
					value: `Invocation wall time ${invocation.wallTimeMs === undefined ? 'unknown' : formatMs(invocation.wallTimeMs)} · span duration ${formatMs(invocation.spanDurationMs)}`
				}))
		]);
	}
}

export function renderHttpStatusAnalysis(
	ui: CliUi,
	reporter: Reporter,
	mode: ReporterMode,
	analysis: HttpStatusAnalysis
): void {
	if (mode === 'json') {
		reporter.data(JSON.stringify(analysis));

		return;
	}

	renderDiagnosticAttachments(ui, analysis);

	const rows: ResultRow[] = [
		{ label: 'Worker', value: analysis.worker },
		{
			label: 'Window',
			value: `${new Date(analysis.window.from).toISOString()} to ${new Date(analysis.window.to).toISOString()}`
		},
		{ label: 'HTTP status', value: String(analysis.status) },
		{ label: 'Matching requests', value: formatCount(analysis.requests.length) }
	];

	if (analysis.hostname !== undefined) {
		rows.push({ label: 'Hostname', value: analysis.hostname });
	}

	reporter.result({ kind: 'http-status-diagnostic', data: analysis, rows });

	if (analysis.requests.length > 0) {
		ui.note(
			'Matching requests',
			analysis.requests.map((request) => ({
				label: `${new Date(request.timestamp).toISOString()} ${request.method} ${request.url}`,
				value: `request ${request.requestId} · trace ${request.traceId ?? 'unavailable'} · outcome ${request.outcome ?? 'unknown'}`
			}))
		);
	}
}

const clientCoverageMessages: Readonly<Record<ClientCoverageCaveat, string>> = {
	'server-telemetry':
		'Server telemetry may be sampled, delayed or unavailable. An unmatched record does not prove that the request was not executed.',
	'untrusted-client-parent':
		'Client parent identifiers are untrusted attributes. They do not identify a server trace.',
	'path-and-time':
		'Path and time matches are candidates and depend on clock alignment.',
	'client-log-coverage':
		'Rotation, queue drops and abrupt termination can remove client records.'
};

function formatArtifactCoverage(discovery: LogArtifactDiscovery): string {
	const unavailable = discovery.unavailable;

	if (unavailable === undefined) {
		return discovery.incomplete ? 'partial' : 'complete';
	}

	if (unavailable.kind === 'http') {
		return `HTTP ${String(unavailable.status)}`;
	}

	return unavailable.kind === 'invalid-response'
		? 'Invalid artifact response'
		: 'Artifact request failed';
}

function renderDiagnosticAttachments(
	ui: CliUi,
	analysis: DiagnosticAttachments
): void {
	const scope = analysis.scope;

	if (scope !== undefined) {
		const selection = scope.selection;
		ui.note('Telemetry selection', [
			{ label: 'Query window', value: scope.windowSource },
			{ label: 'Selection', value: selection.kind },
			...(scope.workers === undefined
				? []
				: [{ label: 'Workers', value: scope.workers.join(', ') }]),
			...(scope.retrieval === undefined
				? []
				: [
						{
							label: 'Retrieval',
							value:
								'Identifier-filtered; deliberately excludes other requests in the interval.'
						}
					]),
			...(selection.kind === 'client-identifiers'
				? [
						{
							label: 'Matching records',
							value: JSON.stringify(selection.matchedBy)
						},
						{
							label: 'Excluded',
							value: `${String(selection.excludedEvents)} events, ${String(selection.excludedTraces)} native traces`
						}
					]
				: [
						{
							label: 'Coverage',
							value:
								'This window can contain concurrent jobs. Supply --client-logs to select requests by identifier.'
						}
					])
		]);
	}

	const client = analysis.clientDiagnostics;

	if (client !== undefined) {
		ui.note('Client diagnostic logs', [
			{
				label: 'Coverage',
				value: `${String(client.files)} files, ${String(client.records)} records, ${String(client.incompleteFiles.length)} incomplete, ${String(client.unreadableFiles.length)} unreadable; truncated: ${String(client.truncated)}`
			},
			{
				label: 'HTTP',
				value: `${String(client.attempts)} attempts, ${String(client.responses)} responses, ${String(client.transportFailures)} transport failures, ${String(client.bodyFailures)} body failures`
			},
			{
				label: 'Operations',
				value: `${String(client.recoveredOperations)} recovered, ${String(client.exhaustedOperations)} exhausted, ${String(client.cancelledOperations)} cancelled, ${String(client.deadlineOperations)} deadline expiries`
			},
			{
				label: 'HTTP attempt aborts',
				value: `${String(client.httpAttemptDeadlines)} deadline expiries, ${String(client.httpAttemptCancellations)} caller cancellations`
			},
			{
				label: 'Probe attempt failures',
				value: `${String(client.attemptDeadlines)} deadline expiries, ${String(client.attemptBodyFailures)} response body failures`
			},
			{ label: 'Logical probes', value: JSON.stringify(client.logicalProbes) },
			{
				label: 'Unclassified transport failures',
				value: `${String(client.unclassifiedTransportFailures)} (older records may lack failure classification)`
			},
			{
				label: 'Correlation (records)',
				value: JSON.stringify(client.correlation)
			},
			{ label: 'Dropped records', value: String(client.droppedRecords) },
			...client.caveats.map((caveat) => ({
				label: 'Coverage limit',
				value: clientCoverageMessages[caveat]
			}))
		]);
	}

	const discovery = analysis.logArtifacts;
	const failedInvocations =
		analysis.workerInvocations?.filter(
			(invocation) => invocation.outcome !== 'ok'
		) ?? [];
	if (failedInvocations.length > 0) {
		ui.note(
			'Invocation outcomes',
			failedInvocations
				.toSorted((left, right) => right.timestamp - left.timestamp)
				.slice(0, slowestCount)
				.map((invocation) => ({
					label: `${invocation.worker ?? 'unknown Worker'} · ${invocation.outcome}`,
					value: `Request ${invocation.requestId} · trace ${invocation.traceId ?? 'unknown'} · wall time ${invocation.wallTimeMs === undefined ? 'unknown' : formatMs(invocation.wallTimeMs)}`
				}))
		);
	}
	const storageReads = analysis.storageReads;
	if (storageReads !== undefined && storageReads.length > 0) {
		// An `r2-get` span records its read's outcome, so a read that has one
		// drops the logs that repeat that outcome. Retries and late completions
		// are only in the logs.
		const spanReads = new Set(
			storageReads
				.filter((event) => event.message === 'r2-get')
				.map((event) => event.storageOperationId)
		);
		ui.note(
			'R2 get lifecycle',
			storageReads
				.filter(
					(event) =>
						event.message !== 'R2 get attempt started' &&
						event.message !== 'R2 get started' &&
						!(
							spanOutcomeLogs.has(event.message) &&
							spanReads.has(event.storageOperationId)
						)
				)
				.toSorted((left, right) => left.timestamp - right.timestamp)
				.slice(-slowestCount)
				.map((event) => ({
					label: `${event.storageOperationId} · ${event.message}`,
					value: `${formatStorageReadOutcome(event)} · request ${event.requestId ?? 'unknown'} · trace ${event.traceId ?? 'unknown'}`
				}))
		);
	}

	if (discovery !== undefined) {
		ui.note('Workflow diagnostic artifacts', [
			{
				label: 'Coverage',
				value: formatArtifactCoverage(discovery)
			},
			...discovery.artifacts.map((artifact) => ({
				label: artifact.name,
				value: `${String(artifact.id)}${artifact.expired ? ' (expired)' : ''}`
			}))
		]);
	}
}

async function resolveTelemetryWindow(
	options: Options,
	now: number,
	reporter: Reporter,
	clientLogs: ClientLogCollection | undefined
): Promise<{ readonly window: TimeWindow; readonly source: WindowSource }> {
	if (options.interval !== undefined) {
		return { window: options.interval, source: 'explicit-interval' };
	}
	const githubJob = options.githubJob;

	if (githubJob !== undefined) {
		return {
			window: await reporter.phase('Reading GitHub job timing', () =>
				windowForGitHubJob(githubJob, now)
			),
			source: 'github-job'
		};
	}

	const clientWindow =
		clientLogs === undefined ? undefined : clientLogWindow(clientLogs);

	if (clientWindow !== undefined && options.sinceMinutes === undefined) {
		return { window: clientWindow, source: 'client-log-timestamps' };
	}

	return {
		window: lookbackWindow(now, options.sinceMinutes ?? options.searchMinutes),
		source: 'lookback'
	};
}

async function main(): Promise<void> {
	const now = Date.now();
	const options = parseOptions(argv.slice(2));
	const workerLabel = [
		options.worker,
		...(options.controlWorker === undefined ? [] : [options.controlWorker])
	].join(', ');

	const ui = createCliUi({ mode: options.mode });
	const reporter = ui.reporter();

	ui.intro(
		`${options.status === undefined ? 'Push' : 'HTTP status'} diagnostic: ${workerLabel}`
	);
	const directory = options.clientLogs;
	const clientLogs =
		directory === undefined
			? undefined
			: await reporter.phase('Reading client logs', () =>
					readClientLogs(directory)
				);
	const { window: searchWindow, source: windowSource } =
		await resolveTelemetryWindow(options, now, reporter, clientLogs);

	const accessToken = await authenticate(ui, options, now);
	const client = new Cloudflare({ apiToken: accessToken });
	const accountId = await resolveAccountId(client, options.account);
	const lookbackMinutes = Math.ceil(
		(searchWindow.to - searchWindow.from) / (60 * 1000)
	);
	const lookbackLabel =
		options.githubJob === undefined
			? lookbackMinutes >= 60 && lookbackMinutes % 60 === 0
				? `${String(lookbackMinutes / 60)}h`
				: `${String(lookbackMinutes)}m`
			: 'the GitHub job window';

	const fetchedTelemetry = await reporter.phase(
		`Fetching ${lookbackLabel} of ${options.status === undefined ? 'logs and traces' : 'HTTP responses'} (account ${accountId})`,
		async (context) => {
			const fetched = await fetchTelemetry(
				client,
				accountId,
				options,
				searchWindow,
				(view, progress, sliceCount) => {
					const slices =
						sliceCount > 1
							? ` · ${String(progress.slicesDone)}/${String(sliceCount)} slices`
							: '';

					context.fact(
						view,
						`${formatCount(progress.rows)} rows · ${String(progress.pages)} pages${slices}`
					);
				}
			);

			return { rawEvents: fetched.events, rawTraces: fetched.traces };
		}
	);

	const unfiltered: ClientTelemetrySelection = { kind: 'time-window' };
	const selected =
		clientLogs === undefined
			? {
					events: fetchedTelemetry.rawEvents,
					traces: fetchedTelemetry.rawTraces,
					selection: unfiltered
				}
			: selectClientTelemetry(
					clientLogs,
					fetchedTelemetry.rawEvents,
					fetchedTelemetry.rawTraces
				);
	const rawEvents = selected.events;
	const rawTraces = selected.traces;

	const diagnosticAttachments: DiagnosticAttachments = {
		workerInvocations: withoutShadowedInvocationLogs(rawEvents)
			.map((event) => parseWorkerInvocation(event))
			.filter((event) => event !== undefined),
		scope: {
			windowSource,
			selection: selected.selection,
			...(options.controlWorker !== undefined && {
				workers: [options.worker, options.controlWorker]
			}),
			...(options.traceIds !== undefined && {
				retrieval: 'identifier-filtered'
			})
		},
		storageReads: withRequestIds(
			rawEvents
				.map((event) => parseStorageReadEvent(event))
				.filter((event) => event !== undefined),
			rawEvents
		),
		...(clientLogs !== undefined && {
			clientDiagnostics: analyseClientLogs(clientLogs, [
				...fetchedTelemetry.rawEvents,
				...fetchedTelemetry.rawTraces
			])
		}),
		...(options.githubJob !== undefined && {
			logArtifacts: await discoverLogArtifacts(options.githubJob, {
				token: env.GH_TOKEN ?? env.GITHUB_TOKEN
			})
		})
	};

	if (options.status !== undefined) {
		const requests = withoutShadowedInvocationLogs(rawEvents)
			.map((event) => parseHttpRequest(event))
			.toSorted(
				(left, right) =>
					right.timestamp - left.timestamp ||
					left.requestId.localeCompare(right.requestId)
			);

		renderHttpStatusAnalysis(ui, reporter, options.mode, {
			...diagnosticAttachments,
			worker: workerLabel,
			window: searchWindow,
			status: options.status,
			hostname: options.hostname,
			requests
		});
		ui.outro('Done');

		return;
	}

	// The events view includes the Worker's logs and trace spans; each
	// raw event is one or the other, so both are read from the one fetch.
	const { logs, traces, spans } = await reporter.phase(
		`Parsing ${formatCount(rawEvents.length + rawTraces.length)} telemetry rows`,
		(context) => {
			const parsedLogs = rawEvents
				.map((event) => parseWorkerLog(event))
				.filter((log): log is WorkerLog => log !== undefined);
			const parsedSpans = rawEvents
				.map((event) => parseSpanEvent(event))
				.filter((span): span is SpanEvent => span !== undefined);
			const parsedTraces = rawTraces
				.map((trace) => parseTraceSummary(trace))
				.filter((trace): trace is TraceSummary => trace !== undefined);

			context.fact('logs', formatCount(parsedLogs.length));
			context.fact('traces', formatCount(parsedTraces.length));
			context.fact('spans', formatCount(parsedSpans.length));

			return { logs: parsedLogs, traces: parsedTraces, spans: parsedSpans };
		}
	);

	const analysis = await reporter.phase('Analysing', (context) => {
		const window = searchWindow;

		const isInWindow = (stamp: number): boolean =>
			stamp >= window.from && stamp <= window.to;

		const windowedSpans = spans.filter((span) => isInWindow(span.startMs));
		context.fact('spans in window', formatCount(windowedSpans.length));

		return analyse(
			workerLabel,
			window,
			logs.filter((log) => isInWindow(log.timestamp)),
			traces.filter((trace) => isInWindow(trace.startMs)),
			windowedSpans,
			selected.selection
		);
	});

	renderAnalysis(ui, reporter, options.mode, {
		...analysis,
		...diagnosticAttachments
	});

	ui.outro('Done');
}

if (argv[1] !== undefined && import.meta.url === pathToFileURL(argv[1]).href) {
	try {
		await main();
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(`diagnose-push failed: ${message}`);
		exit(error instanceof CodedError ? error.exitCode : genericExitCode);
	}
}
