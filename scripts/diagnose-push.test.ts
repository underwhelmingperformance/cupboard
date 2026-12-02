import Cloudflare from 'cloudflare';
import { StatusCodes } from 'http-status-codes';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { fakeCliUi } from '../packages/cli-ui/src/testing.ts';
import type { ResultRow } from '../packages/reporter/src/reporter.ts';

import {
	analyse,
	type Analysis,
	bucketForLog,
	bucketForTrace,
	buildVerdict,
	canonicalPath,
	fetchPaged,
	fetchTelemetry,
	GitHubJobRequestError,
	InvalidGitHubJobMetadataError,
	InvalidGitHubJobUrlError,
	InvalidHttpResponseEventError,
	InvalidStatusQueryError,
	lookbackWindow,
	mergeBusy,
	minPageLimit,
	normalisePath,
	type OperationGroup,
	operationRows,
	type OperationStat,
	parseGitHubJobUrl,
	parseHttpRequest,
	parseOptions,
	parseSpanEvent,
	parseStorageReadEvent,
	parseTraceSummary,
	parseWorkerInvocation,
	parseWorkerLog,
	percentile,
	renderAnalysis,
	renderHttpStatusAnalysis,
	sliceWindow,
	slowestRows,
	type SpanEvent,
	summaryRows,
	type TelemetryQuery,
	type TimeWindow,
	traceStartOf,
	type TraceSummary,
	triggerGroup,
	windowForGitHubJob,
	withoutShadowedInvocationLogs,
	withRequestIds,
	type WorkerLog
} from './diagnose-push.ts';

const httpEvent = {
	timestamp: 1000,
	$metadata: {
		id: 'event-1',
		type: 'cf-worker-event',
		requestId: 'request-1',
		traceId: 'trace-1'
	},
	$workers: {
		outcome: 'ok',
		event: {
			request: {
				method: 'POST',
				url: 'https://user:password@cupboard.example.workers.dev/t/acme/token?secret=redacted#fragment'
			},
			response: { status: StatusCodes.INTERNAL_SERVER_ERROR }
		}
	}
};

function nativeTraceQuery(worker: string, view: string): unknown {
	return {
		queryId: 'cupboard-diagnose-push',
		parameters: {
			filterCombination: 'and',
			filters: [
				{
					key: '$metadata.service',
					operation: 'eq',
					type: 'string',
					value: worker
				},
				{
					key: '$metadata.traceId',
					operation: 'in',
					type: 'string',
					value: 'a'.repeat(32)
				}
			]
		},
		view,
		limit: view === 'events' ? 1000 : 500,
		timeframe: { from: 0, to: 3 }
	};
}

describe('HTTP status queries', () => {
	it('accepts an explicit failure interval and a cross-Worker native trace selection', () => {
		expect(
			parseOptions([
				'--control-worker',
				'cupboard',
				'--from',
				'2026-10-26T01:26:00Z',
				'--to',
				'2026-10-26T01:29:00Z',
				'--trace-id',
				'a'.repeat(32),
				'--json'
			])
		).toStrictEqual({
			worker: 'cupboard-tenant',
			controlWorker: 'cupboard',
			interval: {
				from: Date.parse('2026-10-26T01:26:00Z'),
				to: Date.parse('2026-10-26T01:29:00Z')
			},
			traceIds: ['a'.repeat(32)],
			searchMinutes: 120,
			sinceMinutes: undefined,
			account: undefined,
			mode: 'json',
			forceLogin: false,
			githubJob: undefined,
			status: undefined,
			hostname: undefined
		});
	});

	it('queries native identifiers across both Workers without broadening to the whole interval', async () => {
		const bodies: unknown[] = [];
		const client = new Cloudflare({
			apiToken: 'test',
			fetch: (_url, init) => {
				bodies.push(JSON.parse(z.string().parse(init?.body)));
				return Promise.resolve(
					Response.json({
						success: true,
						result: { events: { events: [] }, traces: [] }
					})
				);
			}
		});
		const result = await fetchTelemetry(
			client,
			'account',
			{
				worker: 'cupboard-tenant',
				controlWorker: 'cupboard',
				traceIds: ['a'.repeat(32)]
			},
			{ from: 1, to: 2 },
			vi.fn()
		);
		expect({ result, bodies }).toStrictEqual({
			result: { events: [], traces: [] },
			bodies: [
				nativeTraceQuery('cupboard-tenant', 'events'),
				nativeTraceQuery('cupboard-tenant', 'traces'),
				nativeTraceQuery('cupboard', 'events'),
				nativeTraceQuery('cupboard', 'traces')
			]
		});
	});

	it('requires an explicit window for a status query', () => {
		expect(() => parseOptions(['--status', '500'])).toThrow(
			InvalidStatusQueryError
		);
	});

	it.each(['99', '600', 'abc', '500.5'])('rejects HTTP status %s', (status) => {
		const exitError = new Error('Unexpected process.exit');
		const exit = vi.spyOn(process, 'exit').mockImplementation((): never => {
			throw exitError;
		});
		const canWriteStderr = vi
			.spyOn(process.stderr, 'write')
			.mockImplementation(() => true);

		try {
			expect(() =>
				parseOptions(['--since', '2880', '--status', status])
			).toThrow(exitError);
			expect(exit.mock.calls).toStrictEqual([[1]]);
		} finally {
			exit.mockRestore();
			canWriteStderr.mockRestore();
		}
	});

	it.each([
		['100', StatusCodes.CONTINUE],
		['599', 599]
	] as const)('accepts HTTP status %s', (status, expected) => {
		expect(
			parseOptions(['--since', '2880', '--status', status, '--json'])
		).toStrictEqual({
			worker: 'cupboard-tenant',
			searchMinutes: 120,
			sinceMinutes: 2880,
			account: undefined,
			mode: 'json',
			forceLogin: false,
			githubJob: undefined,
			status: expected,
			hostname: undefined
		});
	});

	it('accepts a fixed status query and hostname', () => {
		expect(
			parseOptions([
				'--since',
				'2880',
				'--status',
				'500',
				'--hostname',
				'cupboard.example.workers.dev',
				'--json'
			])
		).toStrictEqual({
			worker: 'cupboard-tenant',
			searchMinutes: 120,
			sinceMinutes: 2880,
			account: undefined,
			mode: 'json',
			forceLogin: false,
			githubJob: undefined,
			status: StatusCodes.INTERNAL_SERVER_ERROR,
			hostname: 'cupboard.example.workers.dev'
		});
	});

	it('fetches every page of matching invocation events without fetching traces', async () => {
		const bodies: unknown[] = [];
		const client = new Cloudflare({
			apiToken: 'test-token',
			fetch: (_url, init) => {
				const body: unknown = JSON.parse(z.string().parse(init?.body));
				bodies.push(body);

				return Promise.resolve(
					Response.json({
						success: true,
						result: {
							events: { events: bodies.length === 1 ? [httpEvent] : [] }
						}
					})
				);
			}
		});
		const result = await fetchTelemetry(
			client,
			'account',
			{
				worker: 'cupboard',
				status: StatusCodes.INTERNAL_SERVER_ERROR,
				hostname: 'cupboard.example.workers.dev'
			},
			{ from: 0, to: 2000 },
			vi.fn()
		);
		const parameters = {
			filterCombination: 'and',
			filters: [
				{
					key: '$metadata.service',
					operation: 'eq',
					type: 'string',
					value: 'cupboard'
				},
				{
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
									value: StatusCodes.INTERNAL_SERVER_ERROR
								},
								{
									key: 'server.address',
									operation: 'eq',
									type: 'string',
									value: 'cupboard.example.workers.dev'
								}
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
									value: StatusCodes.INTERNAL_SERVER_ERROR
								},
								{
									key: '$workers.event.request.headers.host',
									operation: 'eq',
									type: 'string',
									value: 'cupboard.example.workers.dev'
								}
							]
						}
					]
				}
			]
		};

		expect({ result, bodies }).toStrictEqual({
			result: { events: [httpEvent], traces: [] },
			bodies: [
				{
					queryId: 'cupboard-diagnose-push',
					parameters,
					view: 'events',
					timeframe: { from: -1, to: 2001 },
					limit: 1000
				},
				{
					queryId: 'cupboard-diagnose-push',
					parameters,
					view: 'events',
					timeframe: { from: -1, to: 2001 },
					limit: 1000,
					offset: 'event-1',
					offsetDirection: 'next'
				}
			]
		});
	});

	it('parses an invocation response without including URL credentials or query parameters', () => {
		expect(parseHttpRequest(httpEvent)).toStrictEqual({
			timestamp: 1000,
			requestId: 'request-1',
			traceId: 'trace-1',
			method: 'POST',
			url: 'https://cupboard.example.workers.dev/t/acme/token',
			status: StatusCodes.INTERNAL_SERVER_ERROR,
			outcome: 'ok'
		});
	});

	it('parses a root span response without its query parameters', () => {
		const rootSpan = {
			timestamp: 1000,
			$metadata: {
				type: 'span',
				requestId: 'request-1',
				traceId: 'trace-1',
				service: 'cupboard'
			},
			source: {
				cloudflare: { outcome: 'ok' },
				wall_time_ms: 12,
				http: {
					request: { method: 'POST' },
					response: { status_code: StatusCodes.INTERNAL_SERVER_ERROR }
				},
				url: { full: 'https://cupboard.example.workers.dev/t/acme/token?x=1' }
			}
		};

		expect({
			request: parseHttpRequest(rootSpan),
			invocation: parseWorkerInvocation(rootSpan)
		}).toStrictEqual({
			request: {
				timestamp: 1000,
				requestId: 'request-1',
				traceId: 'trace-1',
				method: 'POST',
				url: 'https://cupboard.example.workers.dev/t/acme/token',
				status: StatusCodes.INTERNAL_SERVER_ERROR,
				outcome: 'ok'
			},
			invocation: {
				timestamp: 1000,
				requestId: 'request-1',
				traceId: 'trace-1',
				worker: 'cupboard',
				outcome: 'ok',
				wallTimeMs: 12
			}
		});
	});

	it('drops an invocation log only when its invocation has a root span', () => {
		const shadowed = {
			$metadata: {
				type: 'cf-worker-event',
				requestId: 'request-1',
				service: 'cupboard'
			}
		};
		const otherWorker = {
			$metadata: {
				type: 'cf-worker-event',
				requestId: 'request-1',
				service: 'cupboard-tenant'
			}
		};
		const workerSpan = {
			timestamp: 1,
			$metadata: { type: 'span', requestId: 'request-1', service: 'cupboard' },
			source: { cloudflare: { outcome: 'ok' } }
		};
		const objectSpan = { ...workerSpan, timestamp: 2 };

		expect(
			withoutShadowedInvocationLogs([
				shadowed,
				otherWorker,
				workerSpan,
				objectSpan
			])
		).toStrictEqual([otherWorker, workerSpan, objectSpan]);
	});

	it('reads the documented wall time key of a root span', () => {
		expect(
			parseWorkerInvocation({
				timestamp: 1,
				$metadata: { type: 'span', requestId: 'request', service: 'cupboard' },
				source: { cloudflare: { outcome: 'exceededCpu', wall_time_ms: 30_000 } }
			})?.wallTimeMs
		).toBe(30_000);
	});

	it.each(['cf-worker', 'span'])(
		'rejects a %s event as an HTTP response',
		(type) => {
			expect(() =>
				parseHttpRequest({
					...httpEvent,
					$metadata: { ...httpEvent.$metadata, type }
				})
			).toThrow(InvalidHttpResponseEventError);
		}
	);

	it.each(['terminal', 'json'] as const)(
		'renders a zero-match result in %s mode',
		(mode) => {
			const { ui, captured } = fakeCliUi();
			const analysis = {
				worker: 'cupboard',
				window: { from: 0, to: 1000 },
				status: StatusCodes.INTERNAL_SERVER_ERROR,
				hostname: undefined,
				requests: []
			};

			renderHttpStatusAnalysis(ui, ui.reporter(), mode, analysis);

			expect({
				data: captured.data,
				results: captured.results,
				notes: captured.notes
			}).toStrictEqual(
				mode === 'json'
					? { data: [JSON.stringify(analysis)], results: [], notes: [] }
					: {
							data: [],
							notes: [],
							results: [
								{
									kind: 'http-status-diagnostic',
									data: analysis,
									rows: [
										{ label: 'Worker', value: 'cupboard' },
										{
											label: 'Window',
											value:
												'1970-01-01T00:00:00.000Z to 1970-01-01T00:00:01.000Z'
										},
										{ label: 'HTTP status', value: '500' },
										{ label: 'Matching requests', value: '0' }
									]
								}
							]
						}
			);
		}
	);

	it.each(['terminal', 'json'] as const)(
		'renders a matching request in %s mode',
		(mode) => {
			const { ui, captured } = fakeCliUi();
			const request = parseHttpRequest(httpEvent);
			const analysis = {
				worker: 'cupboard',
				window: { from: 0, to: 1000 },
				status: StatusCodes.INTERNAL_SERVER_ERROR,
				hostname: undefined,
				requests: [request]
			};

			renderHttpStatusAnalysis(ui, ui.reporter(), mode, analysis);

			expect({
				data: captured.data,
				results: captured.results,
				notes: captured.notes
			}).toStrictEqual(
				mode === 'json'
					? { data: [JSON.stringify(analysis)], results: [], notes: [] }
					: {
							data: [],
							results: [
								{
									kind: 'http-status-diagnostic',
									data: analysis,
									rows: [
										{ label: 'Worker', value: 'cupboard' },
										{
											label: 'Window',
											value:
												'1970-01-01T00:00:00.000Z to 1970-01-01T00:00:01.000Z'
										},
										{ label: 'HTTP status', value: '500' },
										{ label: 'Matching requests', value: '1' }
									]
								}
							],
							notes: [
								{
									title: 'Matching requests',
									body: '1970-01-01T00:00:01.000Z POST https://cupboard.example.workers.dev/t/acme/token\trequest request-1 · trace trace-1 · outcome ok'
								}
							]
						}
			);
		}
	);
});

describe('client diagnostic options', () => {
	it('accepts a client log directory without changing the query window', () => {
		expect(
			parseOptions([
				'--client-logs',
				'/tmp/diagnostics',
				'--since',
				'10',
				'--json'
			])
		).toStrictEqual({
			clientLogs: '/tmp/diagnostics',
			worker: 'cupboard-tenant',
			searchMinutes: 120,
			sinceMinutes: 10,
			account: undefined,
			mode: 'json',
			forceLogin: false,
			githubJob: undefined,
			status: undefined,
			hostname: undefined
		});
	});
});

const completedGitHubJob: typeof fetch = () =>
	Promise.resolve(
		Response.json({
			id: 30,
			run_id: 20,
			started_at: '2026-08-17T08:00:00Z',
			completed_at: '2026-08-17T08:30:00Z'
		})
	);

const activeGitHubJob: typeof fetch = () =>
	Promise.resolve(
		Response.json({
			id: 30,
			run_id: 20,
			started_at: '2026-08-17T08:00:00Z'
		})
	);

describe('GitHub job window', () => {
	it('parses a GitHub Actions job URL', () => {
		expect(
			parseGitHubJobUrl(
				'https://github.com/iainlane/dotfiles/actions/runs/32007544027/job/95321136432'
			)
		).toStrictEqual({
			owner: 'iainlane',
			repository: 'dotfiles',
			runId: '32007544027',
			jobId: '95321136432'
		});
	});

	it('rejects a URL that does not identify an Actions job', () => {
		expect(() =>
			parseGitHubJobUrl('https://github.com/iainlane/dotfiles/actions')
		).toThrow(InvalidGitHubJobUrlError);
	});

	it('reports a GitHub HTTP refusal as GitHubJobRequestError', async () => {
		const reference = parseGitHubJobUrl(
			'https://github.com/iainlane/dotfiles/actions/runs/20/job/30'
		);
		const request = windowForGitHubJob(reference, 0, () =>
			Promise.resolve(
				new Response(undefined, { status: StatusCodes.FORBIDDEN })
			)
		);

		await expect(request).rejects.toBeInstanceOf(GitHubJobRequestError);
	});

	it('reports malformed GitHub job metadata as its own error type', async () => {
		const reference = parseGitHubJobUrl(
			'https://github.com/iainlane/dotfiles/actions/runs/20/job/30'
		);
		const metadata = { id: 30 };
		const request = windowForGitHubJob(reference, 0, () =>
			Promise.resolve(Response.json(metadata))
		);

		await expect(request).rejects.toBeInstanceOf(InvalidGitHubJobMetadataError);
	});

	it('uses the job timestamps and a margin for a completed job', async () => {
		const reference = parseGitHubJobUrl(
			'https://github.com/iainlane/dotfiles/actions/runs/20/job/30'
		);
		expect(
			await windowForGitHubJob(
				reference,
				Date.parse('2026-08-17T09:00:00Z'),
				completedGitHubJob
			)
		).toStrictEqual({
			from: Date.parse('2026-08-17T07:58:00Z'),
			to: Date.parse('2026-08-17T08:32:00Z')
		});
	});

	it('ends an active job window at the current time', async () => {
		const reference = parseGitHubJobUrl(
			'https://github.com/iainlane/dotfiles/actions/runs/20/job/30'
		);
		const now = Date.parse('2026-08-17T08:30:00Z');

		expect(
			await windowForGitHubJob(reference, now, activeGitHubJob)
		).toStrictEqual({
			from: Date.parse('2026-08-17T07:58:00Z'),
			to: now
		});
	});
});

describe('lookbackWindow', () => {
	it('returns the requested interval', () => {
		const now = Date.parse('2026-08-17T09:00:00Z');

		expect(lookbackWindow(now, 45)).toStrictEqual({
			from: Date.parse('2026-08-17T08:15:00Z'),
			to: now
		});
	});
});

describe('normalisePath', () => {
	it.each([
		['/t/acme/cache/pr-144/uploads', '/t/:tenant/cache/:cache/uploads'],
		[
			'/t/acme/cache/pr-144/uploads/prepare',
			'/t/:tenant/cache/:cache/uploads/prepare'
		],
		[
			'/cache/pr-144/uploads/0n8w9k2j4h5g6f7d8s9a0p1q2w3e4r5t',
			'/cache/:cache/uploads/:id'
		],
		[
			'/cache/pr-144/roots/github%3Aiainlane%2Fdotfiles%2Fpr-144%2Faarch64-linux',
			'/cache/:cache/roots/:name'
		],
		[
			'/t/acme/cache/pr-144/nar/abcdef0123',
			'/t/:tenant/cache/:cache/nar/:name'
		],
		[
			'/t/acme/cache/pr-144/0n8w9k2j4h5g6f7d8s9a0p1q2w3e4r5t.narinfo',
			'/t/:tenant/cache/:cache/:hash.narinfo'
		],
		['/_version', '/_version']
	])('normalises %s', (input, expected) => {
		expect(normalisePath(input)).toBe(expected);
	});
});

describe('bucketForLog', () => {
	it('keys HTTP logs by method and normalised path', () => {
		expect(
			bucketForLog(
				'PUT',
				undefined,
				'/cache/pr-1/uploads/abc123def456',
				'request finished'
			)
		).toBe('PUT /cache/:cache/uploads/:id');
	});

	it('keys RPC logs by method name', () => {
		expect(
			bucketForLog(undefined, 'verification', undefined, 'method finished')
		).toBe('rpc verification');
	});

	it('uses the message when no HTTP or RPC fields are present', () => {
		expect(
			bucketForLog(
				undefined,
				undefined,
				undefined,
				'verification request not enqueued'
			)
		).toBe('verification request not enqueued');
	});
});

describe('canonicalPath', () => {
	it.each([
		[
			'https://cupboard.supply/t/acme/cache/pr-144/uploads/abc123def456ghij',
			'/cache/:cache/uploads/:id'
		],
		['https://cupboard.supply/t/acme/token', '/token'],
		['/cache/pr-144/uploads/abc123def456ghij', '/cache/:cache/uploads/:id'],
		['https://cupboard.supply/t/acme', '/']
	])('canonicalises %s', (input, expected) => {
		expect(canonicalPath(input)).toBe(expected);
	});
});

describe('bucketForTrace', () => {
	it('drops host and tenant so a trace joins the inner log', () => {
		expect(
			bucketForTrace(
				'PUT https://cupboard.supply/t/acme/cache/pr-144/roots/github%3Aiainlane'
			)
		).toBe('PUT /cache/:cache/roots/:name');
	});

	it('passes a name without a method through unchanged', () => {
		expect(bucketForTrace('alarm')).toBe('alarm');
	});
});

describe('parseWorkerLog', () => {
	it.each(['message', 'msg'] as const)(
		'parses an HTTP event with %s',
		(key) => {
			const message = 'request finished';
			const event = {
				timestamp: 1000,
				source: {
					[key]: message,
					method: 'PUT',
					path: '/cache/pr-1/uploads/abc123def456ghij',
					status: StatusCodes.OK,
					rowsRead: 22,
					rowsWritten: 19
				},
				$metadata: { requestId: 'r1' }
			};

			expect(parseWorkerLog(event)).toStrictEqual({
				requestId: 'r1',
				timestamp: 1000,
				message,
				httpMethod: 'PUT',
				rpcMethod: undefined,
				path: '/cache/pr-1/uploads/abc123def456ghij',
				status: StatusCodes.OK,
				level: undefined,
				rowsRead: 22,
				rowsWritten: 19,
				bucket: 'PUT /cache/:cache/uploads/:id'
			});
		}
	);

	it('parses an RPC method-finished event', () => {
		const event = {
			timestamp: 2000,
			source: {
				message: 'method finished',
				method: 'verification',
				rowsRead: 24,
				rowsWritten: 12
			},
			$metadata: { requestId: 'r2' }
		};

		expect(parseWorkerLog(event)).toStrictEqual({
			requestId: 'r2',
			timestamp: 2000,
			message: 'method finished',
			httpMethod: undefined,
			rpcMethod: 'verification',
			path: undefined,
			status: undefined,
			level: undefined,
			rowsRead: 24,
			rowsWritten: 12,
			bucket: 'rpc verification'
		});
	});

	it('keeps the row counts of an event whose level is not a string', () => {
		const event = {
			timestamp: 3500,
			source: {
				level: 30,
				msg: 'method finished',
				method: 'verification',
				rowsRead: 4,
				rowsWritten: 1
			},
			$metadata: { requestId: 'r4' }
		};

		expect(parseWorkerLog(event)).toStrictEqual({
			requestId: 'r4',
			timestamp: 3500,
			message: 'method finished',
			httpMethod: undefined,
			rpcMethod: 'verification',
			path: undefined,
			status: undefined,
			level: undefined,
			rowsRead: 4,
			rowsWritten: 1,
			bucket: 'rpc verification'
		});
	});

	it('parses the level of a failure record that has no status', () => {
		const event = {
			timestamp: 3000,
			source: {
				level: 'error',
				msg: 'unhandled server error',
				method: 'PUT',
				path: '/cache/pr-1/uploads/abc123def456ghij'
			},
			$metadata: { requestId: 'r3' }
		};

		expect(parseWorkerLog(event)).toStrictEqual({
			requestId: 'r3',
			timestamp: 3000,
			message: 'unhandled server error',
			httpMethod: 'PUT',
			rpcMethod: undefined,
			path: '/cache/pr-1/uploads/abc123def456ghij',
			status: undefined,
			level: 'error',
			rowsRead: 0,
			rowsWritten: 0,
			bucket: 'PUT /cache/:cache/uploads/:id'
		});
	});

	it('rejects a malformed event', () => {
		expect(parseWorkerLog({ source: 'no timestamp' })).toBeUndefined();
	});

	it.each([
		['a string-source span event', { timestamp: 1, source: 'span' }],
		['a source without a message', { timestamp: 1, source: { rowsRead: 3 } }],
		['an empty message', { timestamp: 1, source: { message: '  ' } }],
		[
			'a trace-root URL message',
			{
				timestamp: 1,
				source: {
					message: 'POST https://cupboard.supply/uploads'
				}
			}
		]
	])('drops %s', (_label, event) => {
		expect(parseWorkerLog(event)).toBeUndefined();
	});
});

describe('parseTraceSummary', () => {
	it('parses a trace summary', () => {
		const trace = {
			traceId: 't1',
			rootTransactionName: 'POST /cache/pr-1/uploads',
			traceDurationMs: 120,
			spans: 4,
			traceStartMs: 5000,
			errors: ['boom']
		};

		expect(parseTraceSummary(trace)).toStrictEqual({
			traceId: 't1',
			bucket: 'POST /cache/:cache/uploads',
			durationMs: 120,
			spans: 4,
			startMs: 5000,
			errors: ['boom']
		});
	});

	it('labels a trace with no root span name', () => {
		expect(parseTraceSummary(traceRow(0, 5000, false))).toStrictEqual({
			traceId: 'trace-0',
			bucket: '(no root span name)',
			durationMs: 10,
			spans: 0,
			startMs: 5000,
			errors: []
		});
	});
});

describe('parseSpanEvent', () => {
	it('retains a cancelled invocation without requiring response headers or spans', () => {
		expect(
			parseWorkerInvocation({
				timestamp: 1,
				$metadata: {
					type: 'cf-worker-event',
					requestId: 'ray',
					traceId: 'control',
					service: 'cupboard'
				},
				$workers: {
					outcome: 'canceled',
					wallTimeMs: 30_000,
					event: { request: { url: 'https://secret.invalid/?token=private' } }
				}
			})
		).toStrictEqual({
			timestamp: 1,
			requestId: 'ray',
			traceId: 'control',
			worker: 'cupboard',
			outcome: 'canceled',
			wallTimeMs: 30_000
		});
	});

	it('preserves R2 get identity and excludes raw provider errors', () => {
		expect(
			parseStorageReadEvent({
				timestamp: 1,
				$metadata: { traceId: 'native' },
				source: {
					msg: 'R2 get failed',
					storageOperationId: 'operation',
					requestId: 'request',
					objectKey: 't/acme/nar/key',
					disposition: 'timeout',
					attempts: 1,
					elapsedMs: 15_000,
					error: { message: 'private provider data' }
				}
			})
		).toStrictEqual({
			timestamp: 1,
			traceId: 'native',
			message: 'R2 get failed',
			storageOperationId: 'operation',
			requestId: 'request',
			objectKey: 't/acme/nar/key',
			disposition: 'timeout',
			attempts: 1,
			elapsedMs: 15_000
		});
	});

	it('keeps the code and delay of an R2 get retry', () => {
		expect(
			parseStorageReadEvent({
				timestamp: 1,
				source: {
					msg: 'R2 get retrying',
					storageOperationId: 'operation',
					attempt: 1,
					code: 10_001,
					delayMs: 50
				}
			})
		).toStrictEqual({
			timestamp: 1,
			message: 'R2 get retrying',
			storageOperationId: 'operation',
			attempt: 1,
			code: 10_001,
			delayMs: 50
		});
	});

	it('reads an R2 get span as a storage read', () => {
		expect(
			parseStorageReadEvent({
				timestamp: 1,
				$metadata: {
					type: 'span',
					traceId: 'native',
					spanId: 'span',
					spanName: 'r2-get',
					startTime: 1,
					endTime: 41
				},
				source: {
					cupboard: {
						storage: {
							operation_id: 'operation',
							object_key: 't/acme/nar/key',
							budget_ms: 15_000,
							outcome: 'returned',
							attempts: 2
						}
					}
				}
			})
		).toStrictEqual({
			timestamp: 1,
			traceId: 'native',
			message: 'r2-get',
			storageOperationId: 'operation',
			objectKey: 't/acme/nar/key',
			disposition: 'returned',
			attempts: 2,
			elapsedMs: 40
		});
	});

	it('fills an R2 read request ID from the request span of its trace', () => {
		expect(
			withRequestIds(
				[
					{
						timestamp: 1,
						storageOperationId: 'span-read',
						message: 'r2-get',
						traceId: 'traced'
					},
					{
						timestamp: 2,
						storageOperationId: 'logged-read',
						message: 'R2 get failed',
						requestId: 'own',
						traceId: 'traced'
					}
				],
				[
					{
						timestamp: 0,
						$metadata: {
							type: 'span',
							traceId: 'traced',
							spanName: 'cupboard.request'
						},
						source: { cupboard: { request_id: 'request' } }
					}
				]
			).map((read) => read.requestId)
		).toStrictEqual(['request', 'own']);
	});

	it('reads the row counts that a span records', () => {
		expect(
			parseSpanEvent({
				timestamp: 1,
				$metadata: {
					type: 'span',
					traceId: 'trace',
					spanId: 'span',
					spanName: 'tenant-rpc',
					startTime: 1,
					endTime: 2
				},
				source: { cupboard: { cost: { rows_read: 4, rows_written: 1 } } }
			})?.cost
		).toStrictEqual({ rowsRead: 4, rowsWritten: 1 });
	});

	it('does not interpret a zero-duration R2 span without response attributes as success', () => {
		expect(
			parseSpanEvent({
				timestamp: 1000,
				source: { cloudflare: { r2: { operation: 'GetObject' } } },
				$metadata: {
					type: 'span',
					traceId: 'native',
					spanName: 'r2_get',
					startTime: 1000,
					endTime: 1000
				}
			})
		).toStrictEqual({
			traceId: 'native',
			spanId: undefined,
			parentSpanId: undefined,
			name: 'r2_get',
			startMs: 1000,
			endMs: 1000,
			r2Outcome: 'unknown'
		});
	});

	it('keeps invocation wall time and cancellation separate from span duration', () => {
		expect(
			parseSpanEvent({
				timestamp: 1000,
				source: { cloudflare: { outcome: 'canceled' }, wall_time_ms: 30_000 },
				$metadata: {
					type: 'span',
					traceId: 'native',
					spanName: 'fetch',
					startTime: 1000,
					endTime: 1000
				}
			})
		).toStrictEqual({
			traceId: 'native',
			spanId: undefined,
			parentSpanId: undefined,
			name: 'fetch',
			startMs: 1000,
			endMs: 1000,
			invocation: { outcome: 'canceled', wallTimeMs: 30_000 }
		});
	});

	it.each([
		[10_007, 'missing'],
		[10_001, 'failed']
	] as const)(
		'separates native R2 code %s from incomplete reads',
		(code, r2Outcome) => {
			expect(
				parseSpanEvent({
					timestamp: 1,
					source: {
						'cloudflare.r2.response.success': false,
						'cloudflare.r2.error.code': code
					},
					$metadata: { type: 'span', traceId: 'native', spanName: 'r2_get' }
				})
			).toStrictEqual({
				traceId: 'native',
				spanId: undefined,
				parentSpanId: undefined,
				name: 'r2_get',
				startMs: 1,
				endMs: 1,
				r2Outcome
			});
		}
	);

	it('parses a span with its duration and tree links', () => {
		const event = {
			timestamp: 1000,
			$metadata: {
				type: 'span',
				traceId: 'tr1',
				spanId: 'sp1',
				parentSpanId: 'sp0',
				spanName: 'd1_run',
				startTime: 1000,
				endTime: 1071
			}
		};

		expect(parseSpanEvent(event)).toStrictEqual({
			traceId: 'tr1',
			spanId: 'sp1',
			parentSpanId: 'sp0',
			name: 'd1_run',
			startMs: 1000,
			endMs: 1071
		});
	});

	it.each(['legacy source text', ['unstructured']])(
		'keeps span parsing compatible with non-object source %j',
		(source) => {
			expect(
				parseSpanEvent({
					timestamp: 1,
					source,
					$metadata: {
						type: 'span',
						traceId: 'native',
						spanName: 'ordinary'
					}
				})
			).toStrictEqual({
				traceId: 'native',
				spanId: undefined,
				parentSpanId: undefined,
				name: 'ordinary',
				startMs: 1,
				endMs: 1
			});
		}
	);

	it.each(['flat', 'nested'])(
		'preserves only known probe fields from %s source',
		(shape) => {
			const attributes = {
				'cupboard.upstream.trace_id': 'a'.repeat(32),
				'cupboard.upstream.span_id': 'b'.repeat(16),
				'cupboard.probe.requested_paths': 32,
				'cupboard.probe.canonical_reads': 6,
				'cupboard.probe.access': 'public',
				'url.path': '/t/acme/cache/source/api/v1/path-info',
				'cupboard.probe.found_paths': 4,
				'cupboard.probe.missing_paths': 0,
				'cupboard.probe.continuation': true,
				'cupboard.probe.path_set_sha256': 'c'.repeat(64),
				'cupboard.probe.outcome': 'continuation',
				authorization: 'private-token',
				'cupboard.probe.paths': ['/nix/store/private-path']
			};
			const source =
				shape === 'flat'
					? attributes
					: {
							cupboard: {
								upstream: { trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16) },
								probe: {
									requested_paths: 32,
									canonical_reads: 6,
									access: 'public',
									found_paths: 4,
									missing_paths: 0,
									continuation: true,
									path_set_sha256: 'c'.repeat(64),
									outcome: 'continuation',
									paths: ['/nix/store/private-path']
								}
							},
							authorization: 'private-token',
							url: { path: '/t/acme/cache/source/api/v1/path-info' }
						};
			expect(
				parseSpanEvent({
					timestamp: 1,
					source,
					$metadata: {
						type: 'span',
						traceId: 'native',
						spanId: 'native-span',
						spanName: 'cache-metadata-probe',
						startTime: 1,
						endTime: 10
					}
				})
			).toStrictEqual({
				traceId: 'native',
				spanId: 'native-span',
				parentSpanId: undefined,
				name: 'cache-metadata-probe',
				startMs: 1,
				endMs: 10,
				probe: {
					clientTraceId: 'a'.repeat(32),
					clientSpanId: 'b'.repeat(16),
					requestedPaths: 32,
					canonicalReads: 6,
					access: 'public',
					sourcePath: '/t/acme/cache/source/api/v1/path-info',
					foundPaths: 4,
					missingPaths: 0,
					continuation: true,
					pathSetSha256: 'c'.repeat(64),
					outcome: 'continuation'
				}
			});
		}
	);

	it.each(['found', 'missing'])(
		'preserves the canonical narinfo %s outcome',
		(outcome) => {
			expect(
				parseSpanEvent({
					timestamp: 1,
					source: {
						'cupboard.probe.outcome': outcome,
						'cupboard.probe.requested_paths': 1
					},
					$metadata: {
						type: 'span',
						traceId: 'native',
						spanName: 'narinfo-read'
					}
				})
			).toStrictEqual({
				traceId: 'native',
				spanId: undefined,
				parentSpanId: undefined,
				name: 'narinfo-read',
				startMs: 1,
				endMs: 1,
				probe: { outcome, requestedPaths: 1 }
			});
		}
	);

	it('omits invalid probe values and arbitrary source fields', () => {
		expect(
			parseSpanEvent({
				timestamp: 1,
				source: {
					'cupboard.upstream.trace_id': '0'.repeat(32),
					'cupboard.upstream.span_id': 'bad',
					'cupboard.probe.requested_paths': -1,
					'cupboard.probe.canonical_reads': -1,
					'cupboard.probe.access': 'private-token',
					'url.path': '/api/v1/path-info?token=private-token',
					'cupboard.probe.found_paths': 0.5,
					'cupboard.probe.missing_paths': '0',
					'cupboard.probe.continuation': 'false',
					'cupboard.probe.path_set_sha256': 'private-token',
					'cupboard.probe.outcome': 'private-token',
					headers: { authorization: 'private-token' }
				},
				$metadata: {
					type: 'span',
					traceId: 'native',
					spanName: 'cache-metadata-probe'
				}
			})
		).toStrictEqual({
			traceId: 'native',
			spanId: undefined,
			parentSpanId: undefined,
			name: 'cache-metadata-probe',
			startMs: 1,
			endMs: 1
		});
	});

	it.each([
		['a log event (not a span)', { timestamp: 1, $metadata: { type: 'log' } }],
		[
			'a span without a name',
			{ timestamp: 1, $metadata: { type: 'span', traceId: 't' } }
		]
	])('rejects %s', (_label, event) => {
		expect(parseSpanEvent(event)).toBeUndefined();
	});
});

const noSleep = (): Promise<void> => Promise.resolve();
const noProgress = (): void => {
	/*
	progress unobserved
	*/
};
const ignoreWarning = (): void => {
	/*
	the spy counts the warning
	*/
};
const timestampRowSchema = z.object({ timestamp: z.unknown() });
const timestampOf = (row: unknown): number | undefined => {
	const timestamp = timestampRowSchema.safeParse(row).data?.timestamp;

	return timestamp === undefined ? undefined : Number(timestamp);
};

const cursorRowSchema = z.object({ id: z.string() });
const cursorOf = (row: unknown): string | undefined =>
	cursorRowSchema.safeParse(row).data?.id;

const traceRowSchema = z.object({
	traceId: z.string(),
	traceStartMs: z.number(),
	traceDurationMs: z.number(),
	rootSpanName: z.string().nullable(),
	rootTransactionName: z.string().nullable()
});

type TraceRow = z.infer<typeof traceRowSchema>;

/**
Builds a row from the JSON that the traces view sends, so the row contains
`null` exactly as the wire does. For a trace with no root span name, the
view sends `null` as both the root transaction name and the root span name.
*/
function traceRow(
	index: number,
	traceStartMs: number,
	hasRootSpanName = true
): TraceRow {
	const rootName = hasRootSpanName ? '"GET"' : 'null';

	return traceRowSchema.parse(
		JSON.parse(
			`{"traceId":"trace-${String(index)}","traceStartMs":${String(traceStartMs)},"traceDurationMs":10,"rootSpanName":${rootName},"rootTransactionName":${rootName}}`
		)
	);
}

const tracesViewPageCap = 500;

/**
A traces view that behaves like Cloudflare's. It returns the rows that start
strictly between `from` and `to`, newest first, and at most 500 of them
whatever the requested limit. It rejects every query after the first
`maxQueries`, so a walk that stops making progress fails instead of running
forever.
*/
function fakeTracesView(rows: readonly TraceRow[]): {
	readonly query: TelemetryQuery;
	readonly queryCount: () => number;
} {
	const newestFirst = rows.toSorted(
		(left, right) => right.traceStartMs - left.traceStartMs
	);
	let queries = 0;

	const query: TelemetryQuery = ({ limit, timeframe }) => {
		queries += 1;

		if (queries > 20) {
			return Promise.reject(new RangeError('query budget exhausted'));
		}

		const page = newestFirst
			.filter(
				(row) =>
					row.traceStartMs > timeframe.from && row.traceStartMs < timeframe.to
			)
			.slice(0, Math.min(limit, tracesViewPageCap));

		return Promise.resolve({ traces: page });
	};

	return { query, queryCount: () => queries };
}

function tracePage(from: number, count: number): { timestamp: number }[] {
	return Array.from({ length: count }, (_, index) => ({
		timestamp: from - index
	}));
}

describe('fetchPaged', () => {
	it('continues past a short page and stops on the empty one', async () => {
		const timeframes: { from: number; to: number }[] = [];
		const pages = [tracePage(1000, 500), tracePage(500, 100), []];
		const query: TelemetryQuery = (parameters) => {
			timeframes.push({ ...parameters.timeframe });

			return Promise.resolve({ traces: pages.shift() ?? [] });
		};

		const rows = await fetchPaged(
			query,
			'traces',
			{ from: 0, to: 1000 },
			timestampOf,
			undefined,
			noProgress,
			noSleep
		);

		expect({ rowCount: rows.length, timeframes }).toStrictEqual({
			rowCount: 600,
			timeframes: [
				{ from: -1, to: 1001 },
				{ from: -1, to: 502 },
				{ from: -1, to: 402 }
			]
		});
	});

	it('walks through a same-millisecond boundary without dropping rows', async () => {
		const timeframes: { from: number; to: number }[] = [];
		const pages = [
			[
				{ timestamp: 800, id: 'a' },
				{ timestamp: 700, id: 'b' },
				{ timestamp: 700, id: 'c' }
			],
			[
				{ timestamp: 700, id: 'b' },
				{ timestamp: 700, id: 'c' },
				{ timestamp: 700, id: 'd' },
				{ timestamp: 650, id: 'e' }
			],
			[]
		];
		const query: TelemetryQuery = (parameters) => {
			timeframes.push({ ...parameters.timeframe });

			return Promise.resolve({ traces: pages.shift() ?? [] });
		};

		const rows = await fetchPaged(
			query,
			'traces',
			{ from: 0, to: 1000 },
			timestampOf,
			undefined,
			noProgress,
			noSleep
		);

		expect({ rows, timeframes }).toStrictEqual({
			rows: [
				{ timestamp: 800, id: 'a' },
				{ timestamp: 700, id: 'b' },
				{ timestamp: 700, id: 'c' },
				{ timestamp: 700, id: 'd' },
				{ timestamp: 650, id: 'e' }
			],
			timeframes: [
				{ from: -1, to: 1001 },
				{ from: -1, to: 701 },
				{ from: -1, to: 651 }
			]
		});
	});

	it.each([
		{
			label: 'the oldest trace has no root span name',
			window: { from: 0, to: 20_000 },
			rows: Array.from({ length: 1200 }, (_, index) =>
				traceRow(index, 10_000 - index * 5, index !== 1199 && index % 7 !== 0)
			),
			queries: 5
		},
		{
			label: 'one millisecond straddles the end of a page',
			window: { from: 0, to: 20_000 },
			rows: [
				...Array.from({ length: 498 }, (_, index) =>
					traceRow(index, 2000 - index)
				),
				...Array.from({ length: 4 }, (_, index) => traceRow(498 + index, 1000)),
				...Array.from({ length: 10 }, (_, index) =>
					traceRow(502 + index, 900 - index)
				)
			],
			queries: 4
		},
		{
			label: 'traces start on the first and last millisecond of the window',
			window: { from: 1000, to: 2000 },
			rows: [
				traceRow(0, 2001),
				traceRow(1, 2000),
				traceRow(2, 1500),
				traceRow(3, 1000),
				traceRow(4, 999)
			],
			queries: 2
		}
	])(
		'collects every trace once when $label',
		async ({ window, rows, queries }) => {
			const view = fakeTracesView(rows);

			const collected = await fetchPaged(
				view.query,
				'traces',
				window,
				traceStartOf,
				undefined,
				noProgress,
				noSleep
			);

			expect({
				rows: collected,
				queries: view.queryCount()
			}).toStrictEqual({
				rows: rows
					.filter(
						(row) =>
							row.traceStartMs >= window.from && row.traceStartMs <= window.to
					)
					.toSorted((left, right) => right.traceStartMs - left.traceStartMs),
				queries
			});
		}
	);

	it('collects a trace without a readable start time once', async () => {
		const unreadable = traceRow(2, 85);
		const rows = [traceRow(0, 100), traceRow(1, 90), unreadable];
		const view = fakeTracesView(rows);
		const startOf = (row: unknown): number | undefined =>
			traceRowSchema.safeParse(row).data?.traceId === unreadable.traceId
				? undefined
				: traceStartOf(row);

		const collected = await fetchPaged(
			view.query,
			'traces',
			{ from: 0, to: 200 },
			startOf,
			undefined,
			noProgress,
			noSleep
		);

		expect({ rows: collected, queries: view.queryCount() }).toStrictEqual({
			rows,
			queries: 8
		});
	});

	it('warns when one millisecond has more traces than fit on one page', async () => {
		const burst = Array.from({ length: 600 }, (_, index) =>
			traceRow(index, 700)
		);
		const older = traceRow(600, 650);
		const view = fakeTracesView([...burst, older]);
		const warn = vi.spyOn(console, 'warn').mockImplementation(ignoreWarning);

		try {
			const rows = await fetchPaged(
				view.query,
				'traces',
				{ from: 0, to: 1000 },
				traceStartOf,
				undefined,
				noProgress,
				noSleep
			);

			expect({
				rows,
				queries: view.queryCount(),
				warnings: warn.mock.calls.length
			}).toStrictEqual({
				rows: [...burst.slice(0, tracesViewPageCap), older],
				queries: 5,
				warnings: 1
			});
		} finally {
			warn.mockRestore();
		}
	});

	it('retries a transient telemetry refusal and then succeeds', async () => {
		const sleeps: number[] = [];
		let failures = 2;
		const query: TelemetryQuery = () => {
			if (failures > 0) {
				failures -= 1;

				return Promise.reject(
					new Cloudflare.APIError(
						StatusCodes.UNAUTHORIZED,
						undefined,
						'unauthorized',
						undefined
					)
				);
			}

			return Promise.resolve({ traces: [] });
		};

		const rows = await fetchPaged(
			query,
			'traces',
			{ from: 0, to: 1000 },
			timestampOf,
			undefined,
			noProgress,
			(ms) => {
				sleeps.push(ms);

				return Promise.resolve();
			}
		);

		expect({ rows, retries: sleeps.length }).toStrictEqual({
			rows: [],
			retries: 2
		});
	});

	it('surfaces the refusal once the retries are exhausted', async () => {
		let attempts = 0;
		const query: TelemetryQuery = () => {
			attempts += 1;

			return Promise.reject(
				new Cloudflare.APIError(
					StatusCodes.TOO_MANY_REQUESTS,
					undefined,
					'rate limited',
					undefined
				)
			);
		};

		await expect(
			fetchPaged(
				query,
				'traces',
				{ from: 0, to: 1000 },
				timestampOf,
				undefined,
				noProgress,
				noSleep
			)
		).rejects.toBeInstanceOf(Cloudflare.APIError);
		expect(attempts).toBe(5);
	});

	it('does not retry a refusal that will not change', async () => {
		let attempts = 0;
		const query: TelemetryQuery = () => {
			attempts += 1;

			return Promise.reject(
				new Cloudflare.APIError(
					StatusCodes.BAD_REQUEST,
					undefined,
					'bad query',
					undefined
				)
			);
		};

		await expect(
			fetchPaged(
				query,
				'traces',
				{ from: 0, to: 1000 },
				timestampOf,
				undefined,
				noProgress,
				noSleep
			)
		).rejects.toBeInstanceOf(Cloudflare.APIError);
		expect(attempts).toBe(1);
	});

	it('steps a truncated page down repeatedly until the body fits', async () => {
		const limits: number[] = [];
		const query: TelemetryQuery = (parameters) => {
			limits.push(parameters.limit);

			if (parameters.limit > 125) {
				return Promise.reject(
					new Error(
						'invalid json response body reason: Unterminated string in JSON'
					)
				);
			}

			const page = parameters.timeframe.to === 1001 ? tracePage(1000, 10) : [];

			return Promise.resolve({ traces: page });
		};

		const rows = await fetchPaged(
			query,
			'traces',
			{ from: 0, to: 1000 },
			timestampOf,
			undefined,
			noProgress,
			noSleep
		);

		expect({ rowCount: rows.length, limits }).toStrictEqual({
			rowCount: 10,
			limits: [500, 250, 125, 125]
		});
	});

	it('surfaces a truncation that persists at the smallest page', async () => {
		const limits: number[] = [];
		const query: TelemetryQuery = (parameters) => {
			limits.push(parameters.limit);

			return Promise.reject(
				new Error(
					'invalid json response body reason: Unterminated string in JSON'
				)
			);
		};

		await expect(
			fetchPaged(
				query,
				'traces',
				{ from: 0, to: 1000 },
				timestampOf,
				undefined,
				noProgress,
				noSleep
			)
		).rejects.toThrow('Unterminated string');
		expect(limits).toStrictEqual([500, 250, 125, 62, 31, minPageLimit]);
	});

	it('pages a same-millisecond burst by its smallest id', async () => {
		const requests: {
			offset: string | undefined;
			direction: string | undefined;
			timeframe: { from: number; to: number };
		}[] = [];
		const pages = [
			[
				{ timestamp: 700, id: 'g' },
				{ timestamp: 700, id: 'f' }
			],
			[
				{ timestamp: 700, id: 'e' },
				{ timestamp: 700, id: 'd' }
			],
			[]
		];
		const query: TelemetryQuery = (parameters) => {
			requests.push({
				offset: parameters.offset,
				direction: parameters.offsetDirection,
				timeframe: { ...parameters.timeframe }
			});

			return Promise.resolve({ events: { events: pages.shift() ?? [] } });
		};

		const rows = await fetchPaged(
			query,
			'events',
			{ from: 0, to: 1000 },
			timestampOf,
			cursorOf,
			noProgress,
			noSleep
		);

		expect({ rows, requests }).toStrictEqual({
			rows: [
				{ timestamp: 700, id: 'g' },
				{ timestamp: 700, id: 'f' },
				{ timestamp: 700, id: 'e' },
				{ timestamp: 700, id: 'd' }
			],
			requests: [
				{
					offset: undefined,
					direction: undefined,
					timeframe: { from: -1, to: 1001 }
				},
				{ offset: 'f', direction: 'next', timeframe: { from: -1, to: 1001 } },
				{ offset: 'd', direction: 'next', timeframe: { from: -1, to: 1001 } }
			]
		});
	});

	it('drops rows the view replays across pages', async () => {
		const pages = [
			[
				{ timestamp: 700, id: 'g' },
				{ timestamp: 700, id: 'f' }
			],
			[
				{ timestamp: 700, id: 'g' },
				{ timestamp: 650, id: 'e' }
			],
			[]
		];
		const query: TelemetryQuery = () =>
			Promise.resolve({ events: { events: pages.shift() ?? [] } });

		const rows = await fetchPaged(
			query,
			'events',
			{ from: 0, to: 1000 },
			timestampOf,
			cursorOf,
			noProgress,
			noSleep
		);

		expect(rows).toStrictEqual([
			{ timestamp: 700, id: 'g' },
			{ timestamp: 700, id: 'f' },
			{ timestamp: 650, id: 'e' }
		]);
	});

	it('continues the timeframe walk across quiet gaps', async () => {
		let requests = 0;
		const pages = [
			[{ timestamp: 1000 }, { timestamp: 950 }],
			[{ timestamp: 950 }, { timestamp: -2000 }],
			[]
		];
		const query: TelemetryQuery = () => {
			requests += 1;

			return Promise.resolve({ traces: pages.shift() ?? [] });
		};

		const rows = await fetchPaged(
			query,
			'traces',
			{ from: -10_000, to: 1000 },
			timestampOf,
			undefined,
			noProgress,
			noSleep
		);

		expect({ rows, requests }).toStrictEqual({
			rows: [{ timestamp: 1000 }, { timestamp: 950 }, { timestamp: -2000 }],
			requests: 3
		});
	});

	it('continues the cursor walk across quiet gaps', async () => {
		let requests = 0;
		const pages = [
			[
				{ timestamp: 1000, id: 'd' },
				{ timestamp: 950, id: 'c' }
			],
			[{ timestamp: -2000, id: 'a' }],
			[]
		];
		const query: TelemetryQuery = () => {
			requests += 1;

			return Promise.resolve({ events: { events: pages.shift() ?? [] } });
		};

		const rows = await fetchPaged(
			query,
			'events',
			{ from: -10_000, to: 1000 },
			timestampOf,
			cursorOf,
			noProgress,
			noSleep
		);

		expect({ rows, requests }).toStrictEqual({
			rows: [
				{ timestamp: 1000, id: 'd' },
				{ timestamp: 950, id: 'c' },
				{ timestamp: -2000, id: 'a' }
			],
			requests: 3
		});
	});

	it('steps the bound below the oldest row when the cursor stalls', async () => {
		const requests: {
			offset: string | undefined;
			to: number;
		}[] = [];
		const query: TelemetryQuery = (parameters) => {
			requests.push({ offset: parameters.offset, to: parameters.timeframe.to });

			if (parameters.timeframe.to === 1001) {
				return Promise.resolve({
					events: {
						events: [
							{ timestamp: 700, id: 'g' },
							{ timestamp: 700, id: 'f' }
						]
					}
				});
			}

			return Promise.resolve({
				events: {
					events:
						parameters.timeframe.to === 700 && parameters.offset === undefined
							? [{ timestamp: 650, id: 'e' }]
							: []
				}
			});
		};

		const rows = await fetchPaged(
			query,
			'events',
			{ from: 0, to: 1000 },
			timestampOf,
			cursorOf,
			noProgress,
			noSleep
		);

		expect({ rows, requests }).toStrictEqual({
			rows: [
				{ timestamp: 700, id: 'g' },
				{ timestamp: 700, id: 'f' },
				{ timestamp: 650, id: 'e' }
			],
			requests: [
				{ offset: undefined, to: 1001 },
				{ offset: 'f', to: 1001 },
				{ offset: undefined, to: 700 },
				{ offset: 'e', to: 700 }
			]
		});
	});
});

describe('sliceWindow', () => {
	const hour = 60 * 60 * 1000;

	it('returns the whole window when it is short', () => {
		expect(sliceWindow({ from: 0, to: 1000 })).toStrictEqual([
			{ from: 0, to: 1000 }
		]);
	});

	it('covers the window exactly, last slice reaching the end', () => {
		const slices = sliceWindow({ from: 0, to: hour });

		expect(slices).toStrictEqual([
			{ from: 0, to: 1_799_999 },
			{ from: 1_800_000, to: hour }
		]);
	});

	it('caps the number of slices', () => {
		const slices = sliceWindow({ from: 0, to: 1000 * hour });

		expect(slices).toHaveLength(48);
		expect(slices.at(0)?.from).toBe(0);
		expect(slices.at(-1)?.to).toBe(1000 * hour);
	});
});

describe('mergeBusy', () => {
	it.each([
		[
			'merges overlaps and sums gaps',
			[
				[0, 100],
				[50, 120],
				[200, 250]
			],
			170
		],
		['is zero for no intervals', [], 0]
	])('%s', (_label, intervals, expected) => {
		expect(mergeBusy(intervals as [number, number][])).toBe(expected);
	});
});

describe('percentile', () => {
	it.each([
		[50, 30],
		[95, 50],
		[100, 50]
	])('p%i of 10..50 is %i', (p, expected) => {
		expect(percentile([10, 20, 30, 40, 50], p)).toBe(expected);
	});

	it('is zero for an empty series', () => {
		expect(percentile([], 95)).toBe(0);
	});
});

describe('analyse', () => {
	const window: TimeWindow = { from: 0, to: 10_000 };

	const logs: WorkerLog[] = [
		{
			requestId: 'r1',
			timestamp: 1000,
			message: 'request finished',
			httpMethod: 'PUT',
			rpcMethod: undefined,
			path: '/cache/c/uploads/aaa111bbb222ccc3',
			status: StatusCodes.OK,
			level: 'debug',
			rowsRead: 20,
			rowsWritten: 10,
			bucket: 'PUT /cache/:cache/uploads/:id'
		},
		{
			requestId: 'r2',
			timestamp: 2000,
			message: 'request finished',
			httpMethod: 'PUT',
			rpcMethod: undefined,
			path: '/cache/c/uploads/ddd444eee555fff6',
			status: StatusCodes.INTERNAL_SERVER_ERROR,
			level: 'debug',
			rowsRead: 30,
			rowsWritten: 15,
			bucket: 'PUT /cache/:cache/uploads/:id'
		},
		{
			requestId: 'r3',
			timestamp: 3000,
			message: 'request finished',
			httpMethod: 'POST',
			rpcMethod: undefined,
			path: '/cache/c/uploads',
			status: StatusCodes.OK,
			level: 'debug',
			rowsRead: 5,
			rowsWritten: 0,
			bucket: 'POST /cache/:cache/uploads'
		}
	];

	const traces: TraceSummary[] = [
		{
			traceId: 't1',
			bucket: 'PUT /cache/:cache/uploads/:id',
			durationMs: 400,
			spans: 3,
			startMs: 1000,
			errors: []
		},
		{
			traceId: 't2',
			bucket: 'PUT /cache/:cache/uploads/:id',
			durationMs: 800,
			spans: 3,
			startMs: 2000,
			errors: ['staging object missing', 'staging object missing']
		},
		{
			traceId: 't3',
			bucket: 'POST /cache/:cache/uploads',
			durationMs: 100,
			spans: 2,
			startMs: 3000,
			errors: []
		}
	];

	const span = (
		traceId: string,
		spanId: string,
		parentSpanId: string | undefined,
		name: string,
		startMs: number,
		endMs: number
	): SpanEvent => ({
		traceId,
		spanId,
		parentSpanId,
		name,
		startMs,
		endMs
	});

	const spans: SpanEvent[] = [
		span('t1', 's0', undefined, 'PUT', 0, 400),
		span('t1', 's1', 's0', 'r2_head', 0, 100),
		span('t1', 's2', 's0', 'r2_head', 50, 120),
		span('t1', 's3', 's0', 'd1_run', 120, 125),
		span('t1', 's9', 's0', 'durable_object_storage_exec', 125, 125),
		span('t2', 's4', undefined, 'PUT', 0, 800),
		span('t2', 's5', 's4', 'r2_head', 0, 200),
		span('t2', 's6', 's4', 'd1_run', 10, 17),
		span('t3', 's7', undefined, 'POST', 0, 100),
		span('t3', 's8', 's7', 'r2_put', 0, 30)
	];

	it('adds the row counts that spans record to their operation', () => {
		const analysis = analyse('cupboard-tenant', window, [], traces, [
			span('t1', 's0', undefined, 'PUT', 0, 400),
			{
				...span('t1', 's1', 's0', 'cupboard.request', 0, 400),
				cost: { rowsRead: 7, rowsWritten: 3 }
			},
			{
				...span('t3', 's7', undefined, 'POST', 0, 100),
				cost: { rowsRead: 2, rowsWritten: 0 }
			},
			{
				...span('unlisted', 's10', undefined, 'tenant-rpc', 0, 10),
				cost: { rowsRead: 1, rowsWritten: 1 }
			}
		]);

		expect({
			operations: analysis.groups
				.flatMap((group) => group.operations)
				.map(
					({
						bucket,
						spanRowsRead,
						spanRowsWritten,
						logRowsRead,
						logRowsWritten
					}) => ({
						bucket,
						spanRowsRead,
						spanRowsWritten,
						logRowsRead,
						logRowsWritten
					})
				)
				.toSorted((left, right) => left.bucket.localeCompare(right.bucket)),
			totals: analysis.totals
		}).toStrictEqual({
			operations: [
				{
					bucket: 'POST /cache/:cache/uploads',
					spanRowsRead: 2,
					spanRowsWritten: 0,
					logRowsRead: 0,
					logRowsWritten: 0
				},
				{
					bucket: 'PUT /cache/:cache/uploads/:id',
					spanRowsRead: 7,
					spanRowsWritten: 3,
					logRowsRead: 0,
					logRowsWritten: 0
				}
			],
			totals: {
				spanRowsRead: 10,
				spanRowsWritten: 4,
				logRowsRead: 0,
				logRowsWritten: 0,
				logFailureRecords: 0,
				erroredTraces: 1
			}
		});
	});

	it('rolls traces, logs and spans up by operation, busiest first', () => {
		const analysis = analyse('cupboard-tenant', window, logs, traces, spans);

		expect(analysis.tracingAvailable).toBe(true);
		expect(analysis.tracedServerMs).toBe(1300);
		expect(analysis.tracedInvocations).toBe(3);
		expect(analysis.loggedInvocations).toBe(3);
		expect(analysis.totals).toStrictEqual({
			spanRowsRead: 0,
			spanRowsWritten: 0,
			logRowsRead: 55,
			logRowsWritten: 25,
			logFailureRecords: 0,
			erroredTraces: 1
		});
		expect(analysis.traceErrors).toStrictEqual([
			{
				bucket: 'PUT /cache/:cache/uploads/:id',
				message: 'staging object missing',
				occurrences: 2
			}
		]);
		expect(analysis.groups).toStrictEqual([
			{
				group: 'fetch',
				tracedServerMs: 1300,
				traceCount: 3,
				operations: [
					{
						bucket: 'PUT /cache/:cache/uploads/:id',
						group: 'fetch',
						traceCount: 2,
						totalMs: 1200,
						p50Ms: 400,
						p95Ms: 800,
						maxMs: 800,
						logCount: 2,
						spanRowsRead: 0,
						spanRowsWritten: 0,
						logRowsRead: 50,
						logRowsWritten: 25,
						logFailureRecords: 0,
						erroredTraces: 1,
						spanCount: 6,
						unaccountedMs: 875,
						spans: [
							{ name: 'r2_head', count: 3, busyMs: 320 },
							{ name: 'd1_run', count: 2, busyMs: 12 },
							{ name: 'durable_object_storage_exec', count: 1, busyMs: 0 }
						]
					},
					{
						bucket: 'POST /cache/:cache/uploads',
						group: 'fetch',
						traceCount: 1,
						totalMs: 100,
						p50Ms: 100,
						p95Ms: 100,
						maxMs: 100,
						logCount: 1,
						spanRowsRead: 0,
						spanRowsWritten: 0,
						logRowsRead: 5,
						logRowsWritten: 0,
						logFailureRecords: 0,
						erroredTraces: 0,
						spanCount: 2,
						unaccountedMs: 70,
						spans: [{ name: 'r2_put', count: 1, busyMs: 30 }]
					}
				]
			}
		]);
	});

	const logRecord = (
		message: string,
		level: string,
		status: number | undefined
	): WorkerLog => ({
		requestId: 'r9',
		timestamp: 4000,
		message,
		httpMethod: 'PUT',
		rpcMethod: undefined,
		path: '/cache/c/uploads/aaa111bbb222ccc3',
		status,
		level,
		rowsRead: 0,
		rowsWritten: 0,
		bucket: 'PUT /cache/:cache/uploads/:id'
	});

	const failureCounts = (record: WorkerLog) => {
		const analysis = analyse('cupboard-tenant', window, [record], [], []);

		return {
			total: analysis.totals.logFailureRecords,
			operation: analysis.groups.flatMap((group) =>
				group.operations.map((operation) => operation.logFailureRecords)
			)
		};
	};

	it.each([
		['unhandled server error', 'error', undefined],
		['unhandled server error', 'fatal', undefined],
		['request failed', 'error', undefined],
		['some warning', 'warning', StatusCodes.SERVICE_UNAVAILABLE]
	])(
		'counts a %s record at level %s with status %s as a logged failure record',
		(message, level, status) => {
			expect(failureCounts(logRecord(message, level, status))).toStrictEqual({
				total: 1,
				operation: [1]
			});
		}
	);

	it.each([
		['method finished', 'info', undefined],
		['request finished', 'debug', StatusCodes.OK],
		['request finished', 'debug', StatusCodes.INTERNAL_SERVER_ERROR],
		['some warning', 'warning', undefined],
		['some warning', 'warning', StatusCodes.TOO_MANY_REQUESTS]
	])(
		'does not count a %s record at level %s with status %s as a failure',
		(message, level, status) => {
			expect(failureCounts(logRecord(message, level, status))).toStrictEqual({
				total: 0,
				operation: [0]
			});
		}
	);

	it.each([StatusCodes.SERVICE_UNAVAILABLE, StatusCodes.GATEWAY_TIMEOUT])(
		'reads the status %s of a warning from its event and counts it as a failure record',
		(status) => {
			const log = parseWorkerLog({
				timestamp: 4000,
				source: { level: 'warning', msg: 'any warning', status },
				$metadata: { requestId: 'r9' }
			});

			expect(log).toBeDefined();
			expect(log && failureCounts(log)).toStrictEqual({
				total: 1,
				operation: [1]
			});
		}
	);

	it('splits operations into one group per trigger', () => {
		const queueTrace: TraceSummary = {
			traceId: 'q1',
			bucket: 'queue',
			durationMs: 5000,
			spans: 1,
			startMs: 4000,
			errors: []
		};

		const analysis = analyse(
			'cupboard-tenant',
			window,
			logs,
			[...traces, queueTrace],
			[]
		);

		expect(analysis.groups.map((group) => group.group)).toStrictEqual([
			'queue',
			'fetch'
		]);
	});

	it('reports a no-trace fallback in the verdict', () => {
		const analysis = analyse('cupboard-tenant', window, logs, [], []);

		expect({
			tracingAvailable: analysis.tracingAvailable,
			verdict: analysis.verdict
		}).toStrictEqual({
			tracingAvailable: false,
			verdict: {
				kind: 'traces-unavailable',
				scope: 'time-window',
				busiest: {
					bucket: 'PUT /cache/:cache/uploads/:id',
					logCount: 2,
					logRowsRead: 50
				}
			}
		});
	});

	it('leads the summary rows with the verdict and marks the sampled figures', () => {
		const analysis = analyse('cupboard-tenant', window, logs, traces, spans);
		const rows = summaryRows(analysis);

		expect(rows.map((row) => row.label)).toStrictEqual([
			'Verdict',
			'Sampling',
			'Logged figures',
			'Window',
			'Invocations (sampled)',
			'Invocations with log records',
			'Traced server time (sampled)',
			'Concurrency (sampled)',
			'Span rows read/written (sampled)',
			'Logged rows read/written',
			'Errored traces (sampled)',
			'Logged failure records'
		]);
	});

	it('reports span-derived and logged row totals as separate rows', () => {
		const analysis = analyse(
			'cupboard-tenant',
			window,
			logs,
			traces,
			spans.map((event) =>
				event.spanId === 's1'
					? { ...event, cost: { rowsRead: 7, rowsWritten: 3 } }
					: event
			)
		);

		expect(
			summaryRows(analysis).filter((row) => row.label.includes('rows read'))
		).toStrictEqual([
			{ label: 'Span rows read/written (sampled)', value: '7/3' },
			{ label: 'Logged rows read/written', value: '55/25' }
		]);
	});

	it('reports errored traces and logged failure records as separate rows', () => {
		const analysis = analyse('cupboard-tenant', window, logs, traces, spans);

		expect(
			summaryRows(analysis).filter((row) =>
				/^Errored|failure records$/.test(row.label)
			)
		).toStrictEqual([
			{ label: 'Errored traces (sampled)', value: '1' },
			{ label: 'Logged failure records', value: '0' }
		]);
	});

	const samplingRows = [
		{
			label: 'Sampling',
			value:
				'Figures marked (sampled), and the traced figures in the operation notes, come from traces, which cover only a sampled share of invocations. Divide traced counts, span row totals, summed times (the traced server time and the first time in each operation note) and concurrency by the trace sampling rate to estimate the figure for all invocations. The division is undefined at a rate of 0, which records no traces. A span row total contains only the costs that recording spans recorded, so its estimate leaves out the costs that the Workers logged. Do not scale p95, per-call averages, percentages or individual durations.'
		},
		{
			label: 'Logged figures',
			value:
				'Logged figures come from log records and are not scaled. Logged rows cover only the costs that no recording span records, and logged failure records cover only the records at error or fatal level and the records at warning level or above with a 5xx status. Log record counts and invocations with log records include every record that the Workers write, not only costs and failures.'
		}
	];

	it.each([
		['traces and logs', logs, traces, spans, samplingRows],
		['logs only', logs, [], [], samplingRows.slice(1)],
		[
			'span costs without traces',
			[],
			[],
			[
				{
					traceId: 't1',
					spanId: 's1',
					parentSpanId: undefined,
					name: 'tenant-rpc',
					startMs: 0,
					endMs: 10,
					cost: { rowsRead: 7, rowsWritten: 3 }
				}
			],
			samplingRows
		]
	])(
		'explains which summary figures are sampled and which are logged for %s',
		(_name, windowLogs, windowTraces, windowSpans, expectedRows) => {
			const analysis = analyse(
				'cupboard-tenant',
				window,
				windowLogs,
				windowTraces,
				windowSpans
			);

			expect(
				summaryRows(analysis).filter((row) =>
					['Sampling', 'Logged figures'].includes(row.label)
				)
			).toStrictEqual(expectedRows);
		}
	);

	it('renders an operation row with its span breakdown beneath it', () => {
		const analysis = analyse('cupboard-tenant', window, logs, traces, spans);
		const fetchGroup = analysis.groups.find((group) => group.group === 'fetch');

		expect(operationRows(fetchGroup?.operations ?? [])).toStrictEqual([
			{
				label: 'PUT /cache/:cache/uploads/:id',
				value:
					'1.2s · p95 800ms · traced 2× · 6 spans (3/call) · span r/w 0/0 · log records 2 · logged r/w 50/25 · errored traces 1'
			},
			{ label: '  ↳ outside traced leaf spans', value: '875ms' },
			{ label: '  ↳ r2_head', value: '3× · 320ms busy' },
			{ label: '  ↳ d1_run', value: '2× · 12ms busy' },
			{ label: '  ↳ durable_object_storage_exec', value: '1× · 0ms busy' },
			{
				label: 'POST /cache/:cache/uploads',
				value:
					'100ms · p95 100ms · traced 1× · 2 spans (2/call) · span r/w 0/0 · log records 1 · logged r/w 5/0'
			},
			{ label: '  ↳ outside traced leaf spans', value: '70ms' },
			{ label: '  ↳ r2_put', value: '1× · 30ms busy' }
		]);
	});
});

describe('triggerGroup', () => {
	it.each([
		['PUT /cache/:cache/uploads/:id', 'fetch'],
		['POST /token', 'fetch'],
		['rpc verification', 'rpc'],
		['queue', 'queue'],
		['alarm', 'alarm'],
		['scheduled', 'scheduled'],
		['verification request not enqueued', 'other']
	])('groups %s as %s', (bucket, expected) => {
		expect(triggerGroup(bucket)).toBe(expected);
	});
});

const operationStat = (
	over: Partial<OperationStat> & { bucket: string }
): OperationStat => ({
	group: 'fetch',
	traceCount: 1,
	totalMs: 0,
	p50Ms: 0,
	p95Ms: 0,
	maxMs: 0,
	logCount: 0,
	spanRowsRead: 0,
	spanRowsWritten: 0,
	logRowsRead: 0,
	logRowsWritten: 0,
	logFailureRecords: 0,
	erroredTraces: 0,
	spanCount: 0,
	unaccountedMs: 0,
	spans: [],
	...over
});

const fetchGroupOf = (operations: OperationStat[]): OperationGroup => ({
	group: 'fetch',
	tracedServerMs: operations.reduce((sum, o) => sum + o.totalMs, 0),
	traceCount: operations.reduce((sum, o) => sum + o.traceCount, 0),
	operations
});

describe('buildVerdict', () => {
	it('describes unavailable matching telemetry without claiming no execution', () => {
		expect(
			buildVerdict([], false, {
				kind: 'client-identifiers',
				matchedBy: { requestId: 0, ray: 0, untrustedClientParent: 0 },
				excludedEvents: 10,
				excludedTraces: 2
			})
		).toStrictEqual({
			kind: 'telemetry-unavailable',
			scope: 'client-identifiers'
		});
	});

	it('reports time outside traced leaf spans when it dominates', () => {
		const roots = operationStat({
			bucket: 'PUT /cache/:cache/roots/:name',
			traceCount: 10,
			totalMs: 412_000,
			p95Ms: 408_000,
			unaccountedMs: 411_000,
			spans: [{ name: 'r2_head', count: 50, busyMs: 419 }]
		});

		expect(buildVerdict([fetchGroupOf([roots])], true)).toStrictEqual({
			kind: 'dominant-operation',
			group: 'fetch',
			bucket: 'PUT /cache/:cache/roots/:name',
			totalMs: 412_000,
			traceCount: 10,
			sharePercent: 100,
			cost: { kind: 'outside-spans', durationMs: 411_000 }
		});
	});

	it('reports the busiest traced leaf-span kind when it dominates', () => {
		const uploads = operationStat({
			bucket: 'POST /cache/:cache/uploads',
			totalMs: 5000,
			unaccountedMs: 100,
			spans: [{ name: 'r2_head', count: 634, busyMs: 4800 }]
		});

		expect(buildVerdict([fetchGroupOf([uploads])], true)).toStrictEqual({
			kind: 'dominant-operation',
			group: 'fetch',
			bucket: 'POST /cache/:cache/uploads',
			totalMs: 5000,
			traceCount: 1,
			sharePercent: 100,
			cost: { kind: 'span', durationMs: 4800, name: 'r2_head', count: 634 }
		});
	});

	it('explains an empty window', () => {
		expect(buildVerdict([], true)).toStrictEqual({
			kind: 'no-positive-duration'
		});
	});
});

const noteBody = (rows: readonly ResultRow[]): string =>
	rows.map((row) => `${row.label}\t${row.value}`).join('\n');

describe('operationRows without traces', () => {
	it('shows log records and logged rows without a span figure', () => {
		expect(
			operationRows([
				operationStat({
					bucket: 'queue',
					traceCount: 0,
					logCount: 3,
					logRowsRead: 2,
					logRowsWritten: 1
				})
			])
		).toStrictEqual([
			{
				label: 'queue',
				value: 'log records 3 · logged r/w 2/1'
			}
		]);
	});
});

describe('renderAnalysis', () => {
	const operations = [
		operationStat({
			bucket: 'PUT /cache/:cache/roots/:name',
			totalMs: 400,
			p95Ms: 400,
			unaccountedMs: 300,
			spans: [{ name: 'r2_head', count: 2, busyMs: 100 }]
		})
	];

	const analysis: Analysis = {
		worker: 'cupboard-tenant',
		window: { from: 0, to: 10_000 },
		tracedInvocations: 1,
		loggedInvocations: 0,
		tracedServerMs: 400,
		wallSpanMs: 10_000,
		tracingAvailable: true,
		verdict: buildVerdict([fetchGroupOf(operations)], true),
		groups: [fetchGroupOf(operations)],
		slowest: [
			{
				traceId: 't1',
				bucket: 'PUT /cache/:cache/roots/:name',
				durationMs: 400,
				spans: 3,
				startMs: 0,
				errors: []
			}
		],
		traceErrors: [],
		totals: {
			spanRowsRead: 20,
			spanRowsWritten: 10,
			logRowsRead: 0,
			logRowsWritten: 0,
			logFailureRecords: 0,
			erroredTraces: 0
		}
	};

	it('writes the analysis alone to stdout in JSON mode', () => {
		const { ui, captured } = fakeCliUi();

		renderAnalysis(ui, ui.reporter(), 'json', analysis);

		expect(captured.data).toStrictEqual([JSON.stringify(analysis)]);
		expect(captured.results).toStrictEqual([]);
		expect(captured.notes).toStrictEqual([]);
	});

	it('orders native invocation spans by start time', () => {
		const spans: SpanEvent[] = [2, 3, 1].map((id) => ({
			traceId: `trace-${String(id)}`,
			spanId: undefined,
			parentSpanId: undefined,
			name: 'Worker',
			startMs: id * 1000,
			endMs: id * 1000 + 100,
			invocation: { outcome: 'canceled', wallTimeMs: 30_000 }
		}));
		const result = analyse('worker', { from: 0, to: 4000 }, [], [], spans);
		expect(result.nativeReads).toStrictEqual({
			outcomes: { succeeded: 0, missing: 0, failed: 0, unknown: 0 },
			invocations: [3, 2, 1].map((id) => ({
				traceId: `trace-${String(id)}`,
				outcome: 'canceled',
				wallTimeMs: 30_000,
				spanDurationMs: 100
			}))
		});
	});

	it('shows the outcome of a read that has a span once, from the span', () => {
		const { ui, captured } = fakeCliUi();
		renderAnalysis(ui, ui.reporter(), 'terminal', {
			...analysis,
			groups: [],
			slowest: [],
			workerInvocations: [],
			storageReads: [
				{
					timestamp: 0,
					storageOperationId: 'failed-read',
					message: 'R2 get retrying',
					attempt: 1,
					code: 10_001,
					delayMs: 50,
					requestId: 'request',
					traceId: 'trace'
				},
				{
					timestamp: 1,
					storageOperationId: 'failed-read',
					message: 'R2 get failed',
					disposition: 'timeout',
					attempts: 1,
					requestId: 'request',
					traceId: 'trace'
				},
				{
					timestamp: 2,
					storageOperationId: 'failed-read',
					message: 'r2-get',
					disposition: 'timeout',
					attempts: 1,
					requestId: 'request',
					traceId: 'trace'
				},
				{
					timestamp: 3,
					storageOperationId: 'old-read',
					message: 'R2 get returned',
					disposition: 'returned',
					attempts: 1,
					requestId: 'request',
					traceId: 'trace'
				}
			]
		});

		expect(
			captured.notes.find((note) => note.title === 'R2 get lifecycle')
		).toStrictEqual({
			title: 'R2 get lifecycle',
			body: noteBody([
				{
					label: 'failed-read · R2 get retrying',
					value:
						'attempt 1 · code 10001 · retry after 50ms · request request · trace trace'
				},
				{
					label: 'failed-read · r2-get',
					value: 'timeout · 1 attempts · request request · trace trace'
				},
				{
					label: 'old-read · R2 get returned',
					value: 'returned · 1 attempts · request request · trace trace'
				}
			])
		});
	});

	it('selects the latest telemetry before limiting displayed records', () => {
		const { ui, captured } = fakeCliUi();
		const ids = [14, ...Array.from({ length: 13 }, (_, index) => index + 1)];
		renderAnalysis(ui, ui.reporter(), 'terminal', {
			...analysis,
			groups: [],
			slowest: [],
			workerInvocations: [
				...ids.map((timestamp) => ({
					timestamp,
					requestId: `request-${String(timestamp)}`,
					traceId: 'trace',
					worker: 'cupboard-tenant',
					outcome: 'canceled',
					wallTimeMs: 30_000
				})),
				{
					timestamp: 15,
					requestId: 'ok',
					traceId: 'trace',
					worker: 'cupboard-tenant',
					outcome: 'ok',
					wallTimeMs: 1
				}
			],
			storageReads: [
				...ids.map((timestamp) => ({
					timestamp,
					storageOperationId: `operation-${String(timestamp)}`,
					message: 'R2 get failed',
					disposition: 'timeout',
					attempts: 1,
					requestId: 'request',
					traceId: 'trace'
				})),
				{
					timestamp: 15,
					storageOperationId: 'started',
					message: 'R2 get started'
				},
				{
					timestamp: 16,
					storageOperationId: 'attempt',
					message: 'R2 get attempt started'
				}
			]
		});
		expect(captured.notes).toStrictEqual([
			{
				title: 'Invocation outcomes',
				body: noteBody(
					Array.from({ length: 12 }, (_, index) => ({
						label: 'cupboard-tenant · canceled',
						value: `Request request-${String(14 - index)} · trace trace · wall time 30.0s`
					}))
				)
			},
			{
				title: 'R2 get lifecycle',
				body: noteBody(
					Array.from({ length: 12 }, (_, index) => ({
						label: `operation-${String(index + 3)} · R2 get failed`,
						value: 'timeout · 1 attempts · request request · trace trace'
					}))
				)
			}
		]);
	});

	it('renders the result card and notes in terminal mode', () => {
		const { ui, captured } = fakeCliUi();

		renderAnalysis(ui, ui.reporter(), 'terminal', analysis);

		expect(captured.data).toStrictEqual([]);
		expect(captured.results).toStrictEqual([
			{
				kind: 'push-diagnostic',
				data: analysis,
				rows: summaryRows(analysis)
			}
		]);
		expect(captured.notes).toStrictEqual([
			{
				title: 'fetch · 400ms · 1 traced (sampled)',
				body: noteBody(operationRows(operations))
			},
			{
				title: 'Slowest invocations (sampled)',
				body: noteBody(slowestRows(analysis))
			}
		]);
	});

	it('marks the trace errors note as sampled', () => {
		const { ui, captured } = fakeCliUi();

		renderAnalysis(ui, ui.reporter(), 'terminal', {
			...analysis,
			traceErrors: [
				{
					bucket: 'PUT /cache/:cache/roots/:name',
					message: 'staging object missing',
					occurrences: 1
				}
			]
		});

		expect(captured.notes.map((note) => note.title)).toStrictEqual([
			'fetch · 400ms · 1 traced (sampled)',
			'Slowest invocations (sampled)',
			'Trace errors (sampled)'
		]);
	});
});

describe('metadata probe diagnostics', () => {
	const attributes = {
		clientTraceId: 'a'.repeat(32),
		clientSpanId: 'b'.repeat(16),
		requestedPaths: 32,
		canonicalReads: 6,
		access: 'public' as const,
		sourcePath: '/t/acme/cache/source/api/v1/path-info',
		foundPaths: 4,
		missingPaths: 0,
		continuation: true,
		pathSetSha256: 'c'.repeat(64),
		outcome: 'continuation' as const
	};
	const spans: SpanEvent[] = [
		{
			traceId: 'native-1',
			spanId: '1',
			parentSpanId: undefined,
			name: 'cache-metadata-probe',
			startMs: 0,
			endMs: 100,
			probe: attributes
		},
		{
			traceId: 'native-2',
			spanId: '2',
			parentSpanId: undefined,
			name: 'cache-metadata-probe',
			startMs: 50,
			endMs: 150,
			probe: attributes
		},
		{
			traceId: 'native-3',
			spanId: '3',
			parentSpanId: undefined,
			name: 'cache-metadata-probe',
			startMs: 160,
			endMs: 200,
			probe: {
				...attributes,
				requestedPaths: 28,
				canonicalReads: 27,
				foundPaths: 27,
				missingPaths: 1,
				continuation: false,
				pathSetSha256: 'd'.repeat(64),
				outcome: 'complete'
			}
		},
		{
			traceId: 'native-4',
			spanId: '4',
			parentSpanId: undefined,
			name: 'narinfo-read',
			startMs: 0,
			endMs: 100,
			probe: attributes
		}
	];

	it('groups page attempts by client trace without counting canonical narinfo spans again', () => {
		const analysis = analyse('worker', { from: 0, to: 200 }, [], [], spans);
		expect(analysis.metadataProbes).toStrictEqual([
			{
				clientTraceId: 'a'.repeat(32),
				clientSpanIds: ['b'.repeat(16)],
				attempts: 3,
				requestedPathAttempts: 92,
				canonicalReadAttempts: 39,
				accessModes: ['public'],
				foundPathResults: 35,
				missingPathResults: 1,
				continuationAttempts: 2,
				summedServerMs: 240,
				observedWallSpanMs: 200,
				outcomes: {
					complete: 1,
					continuation: 2,
					refused: 0,
					error: 0,
					unknown: 0
				},
				pathSets: [
					{
						sourcePath: '/t/acme/cache/source/api/v1/path-info',
						sha256: 'c'.repeat(64),
						attempts: 2,
						requestedPathAttempts: 64,
						canonicalReadAttempts: 12
					},
					{
						sourcePath: '/t/acme/cache/source/api/v1/path-info',
						sha256: 'd'.repeat(64),
						attempts: 1,
						requestedPathAttempts: 28,
						canonicalReadAttempts: 27
					}
				]
			}
		]);
		const { ui, captured } = fakeCliUi();
		renderAnalysis(ui, ui.reporter(), 'json', analysis);
		expect(captured.data).toStrictEqual([JSON.stringify(analysis)]);
	});

	it('separates client traces even when they request the same exact set', () => {
		const other: SpanEvent = {
			traceId: 'native-other',
			spanId: 'other',
			parentSpanId: undefined,
			name: 'cache-metadata-probe',
			startMs: 50,
			endMs: 60,
			probe: {
				...attributes,
				clientTraceId: 'e'.repeat(32),
				clientSpanId: 'f'.repeat(16)
			}
		};
		const first = analyse(
			'worker',
			{ from: 0, to: 200 },
			[],
			[],
			spans
		).metadataProbes;
		const second = analyse(
			'worker',
			{ from: 0, to: 200 },
			[],
			[],
			[other]
		).metadataProbes;
		expect(
			analyse('worker', { from: 0, to: 200 }, [], [], [...spans, other])
				.metadataProbes
		).toStrictEqual([...(first ?? []), ...(second ?? [])]);
	});

	it('renders attempted counts, summed duration, observed wall span and repeated fingerprints', () => {
		const analysis = analyse('worker', { from: 0, to: 200 }, [], [], spans);
		const { ui, captured } = fakeCliUi();
		renderAnalysis(ui, ui.reporter(), 'terminal', analysis);
		expect(captured.notes).toStrictEqual([
			{
				title: `Metadata probes · client trace ${'a'.repeat(32)}`,
				body: [
					`Client span IDs\t${'b'.repeat(16)}`,
					'Page attempts\t3',
					'Canonical read attempts\t39',
					'Access modes\tpublic',
					'Requested path attempts\t92 (unique paths unknown)',
					'Found/missing path results\t35/1',
					'Continuation attempts\t2',
					'Outcomes\tcomplete 1 · continuation 2 · refused 0 · error 0 · unknown 0',
					'Summed server duration\t240ms (overlapping attempts add)',
					'Observed probe wall span\t200ms',
					`Path set ${'c'.repeat(64)} · /t/acme/cache/source/api/v1/path-info\t2 attempts · 64 requested path attempts · 12 canonical read attempts (repeated exact set)`,
					`Path set ${'d'.repeat(64)} · /t/acme/cache/source/api/v1/path-info\t1 attempts · 28 requested path attempts · 27 canonical read attempts`
				].join('\n')
			}
		]);
	});

	it.each(['/t/acme/cache/other/api/v1/path-info', undefined])(
		'keeps repeated fingerprints separate for source %s',
		(sourcePath) => {
			const first = spans[0];
			if (first === undefined) {
				throw new Error('Missing first probe fixture');
			}
			const second = {
				...first,
				spanId: 'other',
				startMs: 50,
				endMs: 150,
				probe: { ...attributes, sourcePath }
			};
			const analysis = analyse(
				'worker',
				{ from: 0, to: 200 },
				[],
				[],
				[first, second]
			);
			expect(analysis.metadataProbes).toStrictEqual([
				{
					clientTraceId: 'a'.repeat(32),
					clientSpanIds: ['b'.repeat(16)],
					attempts: 2,
					requestedPathAttempts: 64,
					canonicalReadAttempts: 12,
					accessModes: ['public'],
					foundPathResults: 8,
					missingPathResults: 0,
					continuationAttempts: 2,
					summedServerMs: 200,
					observedWallSpanMs: 150,
					outcomes: {
						complete: 0,
						continuation: 2,
						refused: 0,
						error: 0,
						unknown: 0
					},
					pathSets: [
						{
							sourcePath: sourcePath ?? 'unknown',
							sha256: 'c'.repeat(64),
							attempts: 1,
							requestedPathAttempts: 32,
							canonicalReadAttempts: 6
						},
						{
							sourcePath: '/t/acme/cache/source/api/v1/path-info',
							sha256: 'c'.repeat(64),
							attempts: 1,
							requestedPathAttempts: 32,
							canonicalReadAttempts: 6
						}
					].toSorted((a, b) => a.sourcePath.localeCompare(b.sourcePath))
				}
			]);
		}
	);

	it('reports incomplete and uncorrelated telemetry without inventing zero counts', () => {
		const analysis = analyse(
			'worker',
			{ from: 0, to: 10 },
			[],
			[],
			[
				{
					traceId: 'native',
					spanId: '1',
					parentSpanId: undefined,
					name: 'cache-metadata-probe',
					startMs: 0,
					endMs: 10,
					probe: { outcome: 'error' }
				}
			]
		);
		expect(analysis.metadataProbes).toStrictEqual([
			{
				clientTraceId: 'uncorrelated',
				clientSpanIds: [],
				attempts: 1,
				requestedPathAttempts: 'unknown',
				canonicalReadAttempts: 'unknown',
				accessModes: [],
				foundPathResults: 'unknown',
				missingPathResults: 'unknown',
				continuationAttempts: 'unknown',
				summedServerMs: 10,
				observedWallSpanMs: 10,
				outcomes: {
					complete: 0,
					continuation: 0,
					refused: 0,
					error: 1,
					unknown: 0
				},
				pathSets: []
			}
		]);
	});
});
