import { ProgressiveCollectionLimitError } from '@cupboard/shared/collections';
import Cloudflare, { NotFoundError } from 'cloudflare';
import { StatusCodes } from 'http-status-codes';
import { describe, expect, it } from 'vitest';
import { z, ZodError } from 'zod';

import {
	createCloudflareApi,
	D1QueryResultsMissingError,
	maximumCloudflareCollectionPages,
	QueueConsumerIdMissingError
} from './cloudflare-api.ts';
import { parseDeploymentConfig } from './config.ts';
import {
	DeadLetterQueueLoopError,
	readExistingConfig
} from './existing-deployment.ts';
import {
	cloudflareAccountIdSchema,
	databaseIdSchema,
	queueIdSchema,
	scriptNameSchema,
	zoneIdSchema
} from './identifiers.ts';
import { checkPlan } from './plan-checks.ts';

const accountId = () => cloudflareAccountIdSchema.parse('acc-1');
const scriptName = (value: string) => scriptNameSchema.parse(value);
const queueId = () => queueIdSchema.parse('queue-1');

interface Recorded {
	readonly method: string;
	readonly path: string;
}

interface RecordedUploadPart {
	readonly name: string;
	readonly filename?: string;
	readonly type?: string;
	readonly value: string;
}

interface RecordedUpload {
	readonly contentType: string | null;
	readonly parts: readonly RecordedUploadPart[];
}

async function recordWorkerUpload(
	run: (client: Cloudflare) => Promise<void>
): Promise<RecordedUpload | undefined> {
	let upload: RecordedUpload | undefined;

	const fetcher: typeof fetch = async (input, init) => {
		const rawUrl =
			typeof input === 'string'
				? input
				: input instanceof URL
					? input.href
					: input.url;

		if (new URL(rawUrl).protocol === 'data:') {
			return new Response();
		}

		const parts: RecordedUploadPart[] = [];
		const request =
			init?.body instanceof FormData ? new Request(rawUrl, init) : undefined;
		const contentType =
			request?.headers.get('content-type') ??
			new Headers(init?.headers).get('content-type');
		let form: FormData | undefined;

		if (init?.body instanceof FormData) {
			form = init.body;
		} else if (contentType?.startsWith('multipart/form-data; boundary=')) {
			form = await new Response(init?.body, {
				headers: { 'content-type': contentType }
			}).formData();
		}

		if (form !== undefined) {
			for (const [name, value] of form) {
				parts.push(
					typeof value === 'string'
						? { name, value }
						: {
								name,
								filename: value.name,
								type: value.type,
								value: await value.text()
							}
				);
			}
		}

		upload = {
			contentType: contentType?.startsWith('multipart/form-data; boundary=')
				? 'multipart/form-data'
				: contentType,
			parts: parts.toSorted((left, right) =>
				left.name.localeCompare(right.name)
			)
		};

		return Response.json({
			success: true,
			errors: [],
			messages: [],
			result: {}
		});
	};

	await run(new Cloudflare({ apiToken: 'token', fetch: fetcher }));

	return upload;
}

/**
A Cloudflare client whose HTTP layer is a fake: responses are looked up by
`METHOD path` (paths relative to the v4 API root), and every request is
recorded. This exercises the real interface code against the response shapes
the live API actually produces, which the SDK's published types do not always
match.

An array result is the first page of its collection: a later page returns an
empty list, as the live API ends a collection with an empty page. The SDK's
page-based pagination reads until a page comes back empty, so a fake that
returned the same page again would page forever.
*/
function fakeCloudflare(routes: Readonly<Record<string, unknown>>): {
	client: Cloudflare;
	requests: Recorded[];
	bodies: unknown[];
} {
	const requests: Recorded[] = [];
	const bodies: unknown[] = [];

	const fetcher: typeof fetch = (input, init) => {
		let rawUrl: string;

		if (typeof input === 'string') {
			rawUrl = input;
		} else if (input instanceof URL) {
			rawUrl = input.href;
		} else {
			rawUrl = input.url;
		}

		const url = new URL(rawUrl);
		const method = init?.method ?? 'GET';
		const path = url.pathname.replace('/client/v4', '');
		requests.push({ method, path });
		bodies.push(
			typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
		);

		const routeKey = `${method} ${path}`;
		const body = routes[routeKey];

		if (body === undefined) {
			return Promise.resolve(
				Response.json(
					{ success: false, errors: [{ code: 0, message: 'no route' }] },
					{ status: StatusCodes.NOT_FOUND }
				)
			);
		}

		const page = Number(url.searchParams.get('page') ?? '1');
		const result = Array.isArray(body) && page > 1 ? [] : body;

		return Promise.resolve(
			Response.json({
				success: true,
				errors: [],
				messages: [],
				result
			})
		);
	};

	return {
		client: new Cloudflare({ apiToken: 'token', fetch: fetcher }),
		requests,
		bodies
	};
}

function paginatedD1Client(
	itemsForPage: (page: number) => readonly unknown[]
): { client: Cloudflare; pages: number[] } {
	const pages: number[] = [];
	const fetcher: typeof fetch = (input) => {
		const rawUrl =
			typeof input === 'string'
				? input
				: input instanceof URL
					? input.href
					: input.url;
		const url = new URL(rawUrl);
		const page = Number(url.searchParams.get('page') ?? '1');
		pages.push(page);

		return Promise.resolve(
			Response.json({
				success: true,
				errors: [],
				messages: [],
				result: itemsForPage(page),
				result_info: { page, per_page: 1 }
			})
		);
	};

	return {
		client: new Cloudflare({ apiToken: 'token', fetch: fetcher }),
		pages
	};
}

// The live consumers endpoint returns `script`, not the `script_name` the
// published schema claims; this fixture mirrors a real response.
const liveWorkerConsumer = {
	queue_name: 'cupboard-maintenance',
	script: 'cupboard',
	type: 'worker',
	consumer_id: 'consumer-1',
	dead_letter_queue: 'cupboard-maintenance-dlq',
	settings: {
		batch_size: 10,
		max_wait_time_ms: 5000,
		max_retries: 3,
		max_concurrency: 4
	}
};

const desiredSettings = {
	maxBatchSize: 10,
	maxBatchTimeout: 5,
	maxRetries: 3,
	maxConcurrency: 4,
	deadLetterQueue: 'cupboard-maintenance-dlq'
};

const consumersPath = '/accounts/acc-1/queues/queue-1/consumers';

describe('uploadScript', () => {
	it('sends the Worker as Cloudflare multipart upload parts', async () => {
		const upload = await recordWorkerUpload((client) =>
			createCloudflareApi(client, accountId()).uploadScript(
				scriptName('cupboard'),
				{
					main_module: 'worker.js',
					compatibility_date: '2026-07-27',
					cache_options: { enabled: true, cross_version_cache: true },
					exports: {
						CupboardServer: { type: 'durable-object', storage: 'sqlite' }
					}
				},
				{
					mainModule: 'worker.js',
					code: 'export default { fetch: () => new Response("ok") };'
				}
			)
		);

		expect(upload).toStrictEqual({
			contentType: 'multipart/form-data',
			parts: [
				{
					name: 'metadata',
					filename: 'metadata',
					type: 'application/json',
					value: JSON.stringify({
						main_module: 'worker.js',
						compatibility_date: '2026-07-27',
						cache_options: { enabled: true, cross_version_cache: true },
						exports: {
							CupboardServer: {
								type: 'durable-object',
								storage: 'sqlite'
							}
						}
					})
				},
				{
					name: 'worker.js',
					filename: 'worker.js',
					type: 'application/javascript+module',
					value: 'export default { fetch: () => new Response("ok") };'
				}
			]
		});
	});
});

describe('listDeployedVersions', () => {
	it.each([
		{
			label: 'the newest deployment with split traffic',
			deployments: [
				{
					created_on: '2026-09-01T00:00:00Z',
					versions: [{ version_id: 'old-version', percentage: 100 }]
				},
				{
					created_on: '2026-10-01T00:00:00Z',
					versions: [
						{ version_id: 'new-version', percentage: 75 },
						{ version_id: 'old-version', percentage: 25 }
					]
				}
			],
			expected: [
				{ versionId: 'new-version', percentage: 75 },
				{ versionId: 'old-version', percentage: 25 }
			]
		},
		{ label: 'an empty deployment list', deployments: [], expected: [] }
	])('reads $label from the API result', async ({ deployments, expected }) => {
		const path = '/accounts/acc-1/workers/scripts/cupboard/deployments';
		const { client, requests } = fakeCloudflare({
			[`GET ${path}`]: { deployments }
		});

		const versions = await createCloudflareApi(
			client,
			accountId()
		).listDeployedVersions(scriptName('cupboard'));

		expect({ versions, requests }).toStrictEqual({
			versions: expected,
			requests: [{ method: 'GET', path }]
		});
	});

	it('returns no versions when the Worker does not exist', async () => {
		const { client } = fakeCloudflare({});

		await expect(
			createCloudflareApi(client, accountId()).listDeployedVersions(
				scriptName('cupboard')
			)
		).resolves.toStrictEqual([]);
	});

	it('rejects a malformed deployment result', async () => {
		const { client } = fakeCloudflare({
			'GET /accounts/acc-1/workers/scripts/cupboard/deployments': {
				deployments: [
					{
						created_on: '2026-10-01T00:00:00Z',
						versions: [{ version_id: 'version', percentage: '100' }]
					}
				]
			}
		});

		await expect(
			createCloudflareApi(client, accountId()).listDeployedVersions(
				scriptName('cupboard')
			)
		).rejects.toBeInstanceOf(ZodError);
	});
});

describe('getScriptConfiguration', () => {
	const path = '/accounts/acc-1/workers/scripts/cupboard/settings';
	const common = {
		annotations: { 'workers/tag': 'build-1' },
		bindings: [{ type: 'plain_text', name: 'A', text: 'b' }],
		cache_options: { enabled: true, cross_version_cache: true }
	};
	const reported = {
		buildVersion: 'build-1',
		bindings: [{ type: 'plain_text', name: 'A', text: 'b' }],
		cacheEnabled: true,
		crossVersionCache: true
	};

	it.each([
		{
			name: 'a log and a trace sampling rate',
			observability: {
				enabled: true,
				logs: {
					enabled: true,
					invocation_logs: false,
					head_sampling_rate: 0.5
				},
				traces: { enabled: true, head_sampling_rate: 0.05 }
			},
			settings: {
				logSamplingRate: 0.5,
				traceSamplingRate: 0.05,
				tracesEnabled: true,
				observabilityEnabled: true,
				logsEnabled: true,
				invocationLogs: false
			}
		},
		{
			name: 'null sampling rates',
			// Cloudflare sends JSON null for a rate that has the default.
			observability: {
				enabled: true,
				// eslint-disable-next-line unicorn/no-null
				logs: { enabled: true, head_sampling_rate: null },
				// eslint-disable-next-line unicorn/no-null
				traces: { enabled: true, head_sampling_rate: null }
			},
			settings: {
				logSamplingRate: 1,
				traceSamplingRate: 1,
				tracesEnabled: true,
				observabilityEnabled: true,
				logsEnabled: true,
				invocationLogs: true
			}
		},
		{
			name: 'disabled traces',
			observability: {
				enabled: true,
				traces: { enabled: false, head_sampling_rate: 0.05 }
			},
			settings: {
				logSamplingRate: 1,
				traceSamplingRate: 0.05,
				tracesEnabled: false,
				observabilityEnabled: true,
				logsEnabled: true,
				invocationLogs: true
			}
		},
		{
			name: 'disabled logs with invocation logs off',
			observability: {
				enabled: true,
				logs: { enabled: false, invocation_logs: false }
			},
			settings: {
				logSamplingRate: 1,
				traceSamplingRate: 1,
				tracesEnabled: false,
				observabilityEnabled: true,
				logsEnabled: false,
				invocationLogs: false
			}
		},
		{
			name: 'observability off with logs on',
			observability: { enabled: false, logs: { enabled: true } },
			settings: {
				logSamplingRate: 1,
				traceSamplingRate: 1,
				tracesEnabled: false,
				observabilityEnabled: false,
				logsEnabled: true,
				invocationLogs: true
			}
		},
		{
			name: 'no observability settings',
			observability: undefined,
			settings: {
				logSamplingRate: 1,
				traceSamplingRate: 1,
				tracesEnabled: false,
				observabilityEnabled: false,
				logsEnabled: false,
				invocationLogs: true
			}
		},
		{
			name: 'the top-level rate as the log sampling rate',
			observability: { enabled: true, head_sampling_rate: 0.2 },
			settings: {
				logSamplingRate: 0.2,
				traceSamplingRate: 1,
				tracesEnabled: false,
				observabilityEnabled: true,
				logsEnabled: true,
				invocationLogs: true
			}
		},
		{
			name: 'a log rate that differs from the top-level rate',
			observability: {
				enabled: true,
				head_sampling_rate: 0.2,
				logs: { enabled: true, head_sampling_rate: 0.5 }
			},
			settings: {
				logSamplingRate: 0.5,
				traceSamplingRate: 1,
				tracesEnabled: false,
				observabilityEnabled: true,
				logsEnabled: true,
				invocationLogs: true
			}
		}
	])('reads $name from the settings', async ({ observability, settings }) => {
		const { client } = fakeCloudflare({
			[`GET ${path}`]: { ...common, observability }
		});

		await expect(
			createCloudflareApi(client, accountId()).getScriptConfiguration(
				scriptName('cupboard')
			)
		).resolves.toStrictEqual({ ...reported, ...settings });
	});
});

describe('rollApiTokenSecret', () => {
	it('rotates the token without a request body and returns its secret', async () => {
		const path = '/accounts/acc-1/tokens/token-1/value';
		const { client, requests, bodies } = fakeCloudflare({
			[`PUT ${path}`]: 'rotated-secret'
		});

		const value = await createCloudflareApi(
			client,
			accountId()
		).rollApiTokenSecret('token-1');

		expect({ value, requests, bodies }).toStrictEqual({
			value: 'rotated-secret',
			requests: [{ method: 'PUT', path }],
			bodies: [undefined]
		});
	});
});

describe('d1QueryBatch', () => {
	it('preserves bound text, number and null values in a mixed batch', async () => {
		const path = '/accounts/acc-1/d1/database/db-1/query';
		const { client, requests, bodies } = fakeCloudflare({
			[`POST ${path}`]: []
		});
		const database = new DatabaseSync(':memory:');
		let parameters: [string, number, null];
		try {
			const row = database
				.prepare(
					"SELECT 'an operator''s value' AS text, 42 AS number, NULL AS missing"
				)
				.get();
			parameters = z
				.tuple([z.string(), z.number(), z.null()])
				.parse(Object.values(row ?? {}));
		} finally {
			database.close();
		}
		const statement = {
			sql: 'INSERT INTO example VALUES (?, ?, ?);',
			params: parameters
		};

		await createCloudflareApi(client, accountId()).d1QueryBatch(
			databaseIdSchema.parse('db-1'),
			[
				'CREATE TABLE example (text TEXT, number INTEGER, missing TEXT);',
				statement
			]
		);

		expect({ requests, bodies }).toStrictEqual({
			requests: [{ method: 'POST', path }],
			bodies: [
				{
					batch: [
						{
							sql: 'CREATE TABLE example (text TEXT, number INTEGER, missing TEXT);'
						},
						statement
					]
				}
			]
		});
	});

	it('sends one transactional batch to the D1 query endpoint', async () => {
		const path = '/accounts/acc-1/d1/database/db-1/query';
		const { client, requests, bodies } = fakeCloudflare({
			[`POST ${path}`]: []
		});

		await createCloudflareApi(client, accountId()).d1QueryBatch(
			databaseIdSchema.parse('db-1'),
			['CREATE TABLE example (id INTEGER);', 'INSERT INTO example VALUES (1);']
		);

		expect({ requests, bodies }).toStrictEqual({
			requests: [{ method: 'POST', path }],
			bodies: [
				{
					batch: [
						{ sql: 'CREATE TABLE example (id INTEGER);' },
						{ sql: 'INSERT INTO example VALUES (1);' }
					]
				}
			]
		});
	});
});

describe('d1QueryRows', () => {
	it('reads the first column whatever the query named it', async () => {
		const path = '/accounts/acc-1/d1/database/db-1/query';
		const { client } = fakeCloudflare({
			[`POST ${path}`]: [
				{
					results: [
						{ "name || ':' || sha256": '0001_first:aaa' },
						{ "name || ':' || sha256": '0002_second:bbb' }
					]
				}
			]
		});

		const rows = await createCloudflareApi(client, accountId()).d1QueryRows(
			databaseIdSchema.parse('db-1'),
			"SELECT name || ':' || sha256 FROM d1_migrations;"
		);

		expect(rows).toStrictEqual(['0001_first:aaa', '0002_second:bbb']);
	});

	it('fails when the response has no results, instead of reading no rows', async () => {
		const path = '/accounts/acc-1/d1/database/db-1/query';
		const { client } = fakeCloudflare({ [`POST ${path}`]: [{}] });

		await expect(
			createCloudflareApi(client, accountId()).d1QueryRows(
				databaseIdSchema.parse('db-1'),
				'SELECT 1;'
			)
		).rejects.toBeInstanceOf(D1QueryResultsMissingError);
	});
});

describe('ensureQueueConsumer', () => {
	it('does not write when the live consumer already matches', async () => {
		const { client, requests } = fakeCloudflare({
			[`GET ${consumersPath}`]: [liveWorkerConsumer]
		});

		await createCloudflareApi(client, accountId()).ensureQueueConsumer(
			queueId(),
			scriptName('cupboard'),
			desiredSettings
		);

		expect(requests).toStrictEqual([{ method: 'GET', path: consumersPath }]);
	});

	it('creates the consumer when none exists for the script', async () => {
		const { client, requests } = fakeCloudflare({
			[`GET ${consumersPath}`]: [],
			[`POST ${consumersPath}`]: {}
		});

		await createCloudflareApi(client, accountId()).ensureQueueConsumer(
			queueId(),
			scriptName('cupboard'),
			desiredSettings
		);

		expect(requests).toStrictEqual([
			{ method: 'GET', path: consumersPath },
			{ method: 'POST', path: consumersPath }
		]);
	});

	it('updates in place when the live settings have drifted', async () => {
		const { client, requests } = fakeCloudflare({
			[`GET ${consumersPath}`]: [
				{
					...liveWorkerConsumer,
					settings: { ...liveWorkerConsumer.settings, batch_size: 1 }
				}
			],
			[`PUT ${consumersPath}/consumer-1`]: {}
		});

		await createCloudflareApi(client, accountId()).ensureQueueConsumer(
			queueId(),
			scriptName('cupboard'),
			desiredSettings
		);

		expect(requests).toStrictEqual([
			{ method: 'GET', path: consumersPath },
			{ method: 'PUT', path: `${consumersPath}/consumer-1` }
		]);
	});

	it('clears live settings that were removed from the deployment', async () => {
		const { client, requests, bodies } = fakeCloudflare({
			[`GET ${consumersPath}`]: [liveWorkerConsumer],
			[`PUT ${consumersPath}/consumer-1`]: {}
		});

		await createCloudflareApi(client, accountId()).ensureQueueConsumer(
			queueId(),
			scriptName('cupboard'),
			{
				maxBatchSize: undefined,
				maxBatchTimeout: undefined,
				maxRetries: undefined,
				maxConcurrency: undefined,
				deadLetterQueue: undefined
			}
		);

		expect({ requests, update: bodies[1] }).toStrictEqual({
			requests: [
				{ method: 'GET', path: consumersPath },
				{ method: 'PUT', path: `${consumersPath}/consumer-1` }
			],
			update: {
				type: 'worker',
				script_name: 'cupboard',
				settings: {}
			}
		});
	});

	it('rejects drift when the live consumer has no addressable id', async () => {
		const { consumer_id: _consumerId, ...withoutId } = liveWorkerConsumer;
		const { client, requests } = fakeCloudflare({
			[`GET ${consumersPath}`]: [
				{
					...withoutId,
					settings: { ...withoutId.settings, batch_size: 1 }
				}
			]
		});
		const api = createCloudflareApi(client, accountId());

		await expect(
			api.ensureQueueConsumer(
				queueId(),
				scriptName('cupboard'),
				desiredSettings
			)
		).rejects.toStrictEqual(
			new QueueConsumerIdMissingError(queueId(), scriptName('cupboard'))
		);
		expect(requests).toStrictEqual([{ method: 'GET', path: consumersPath }]);
	});

	it('matches a consumer answering with script_name as the schema claims', async () => {
		const { script: _script, ...schemaShaped } = liveWorkerConsumer;
		const { client, requests } = fakeCloudflare({
			[`GET ${consumersPath}`]: [{ ...schemaShaped, script_name: 'cupboard' }]
		});

		await createCloudflareApi(client, accountId()).ensureQueueConsumer(
			queueId(),
			scriptName('cupboard'),
			desiredSettings
		);

		expect(requests).toStrictEqual([{ method: 'GET', path: consumersPath }]);
	});
});

describe('ensureSchedules', () => {
	const schedulesPath = '/accounts/acc-1/workers/scripts/cupboard/schedules';

	it('does not write when the live crons already match', async () => {
		const { client, requests } = fakeCloudflare({
			[`GET ${schedulesPath}`]: { schedules: [{ cron: '0 * * * *' }] }
		});

		await createCloudflareApi(client, accountId()).ensureSchedules(
			scriptName('cupboard'),
			['0 * * * *']
		);

		expect(requests).toStrictEqual([{ method: 'GET', path: schedulesPath }]);
	});

	it('replaces the schedule when it differs', async () => {
		const { client, requests } = fakeCloudflare({
			[`GET ${schedulesPath}`]: { schedules: [{ cron: '30 * * * *' }] },
			[`PUT ${schedulesPath}`]: { schedules: [{ cron: '0 * * * *' }] }
		});

		await createCloudflareApi(client, accountId()).ensureSchedules(
			scriptName('cupboard'),
			['0 * * * *']
		);

		expect(requests).toStrictEqual([
			{ method: 'GET', path: schedulesPath },
			{ method: 'PUT', path: schedulesPath }
		]);
	});
});

describe('R2 bucket lookup', () => {
	const bucketPath = '/accounts/acc-1/r2/buckets/cupboard-blobs';
	const bucketsPath = '/accounts/acc-1/r2/buckets';

	it('checks the exact bucket instead of a potentially truncated list', async () => {
		const { client, requests } = fakeCloudflare({
			[`GET ${bucketPath}`]: { name: 'cupboard-blobs' }
		});

		const isPresent = await createCloudflareApi(
			client,
			accountId()
		).r2BucketExists('cupboard-blobs');

		expect({ isPresent, requests }).toStrictEqual({
			isPresent: true,
			requests: [{ method: 'GET', path: bucketPath }]
		});
	});

	it('creates a bucket only after its exact lookup returns 404', async () => {
		const { client, requests } = fakeCloudflare({
			[`POST ${bucketsPath}`]: { name: 'cupboard-blobs' }
		});

		await createCloudflareApi(client, accountId()).ensureR2Bucket(
			'cupboard-blobs'
		);

		expect(requests).toStrictEqual([
			{ method: 'GET', path: bucketPath },
			{ method: 'POST', path: bucketsPath }
		]);
	});
});

describe('findQueue across a run', () => {
	const queuesPath = '/accounts/acc-1/queues';
	const manyQueues = Array.from({ length: 20 }, (_unused, index) => ({
		queue_name: `other-${String(index)}`,
		queue_id: `other-${String(index)}`
	}));

	it('lists the queues once and reads no consumers for missing queues', async () => {
		const { client, requests } = fakeCloudflare({
			[`GET ${queuesPath}`]: manyQueues
		});
		const api = createCloudflareApi(client, accountId());

		const found = [
			await api.findQueue('staging-maintenance'),
			await api.findQueue('staging-maintenance-dlq')
		];

		// One listing across both lookups: the first page and the empty page
		// that ends it.
		expect({
			found,
			requests: requests.map((request) => request.path)
		}).toStrictEqual({
			found: [undefined, undefined],
			requests: [queuesPath, queuesPath]
		});
	});

	it('ignores an unrelated queue whose consumers cannot be read', async () => {
		const { client } = fakeCloudflare({
			[`GET ${queuesPath}`]: [
				{ queue_name: 'staging-maintenance-dlq', queue_id: 'queue-1' },
				{ queue_name: 'deleted', queue_id: 'queue-2' },
				{ queue_name: 'production-maintenance', queue_id: 'queue-3' }
			],
			[`GET ${queuesPath}/queue-1/consumers`]: [],
			[`GET ${queuesPath}/queue-3/consumers`]: [
				{
					...liveWorkerConsumer,
					script_name: 'production',
					dead_letter_queue: 'staging-maintenance-dlq'
				}
			]
		});

		expect(
			await createCloudflareApi(client, accountId()).findQueue(
				'staging-maintenance-dlq'
			)
		).toStrictEqual({ isUsed: false, deadLetterOf: ['production'] });
	});

	it("reads each queue's consumers once across checks of the same queue", async () => {
		const { client, requests } = fakeCloudflare({
			[`GET ${queuesPath}`]: [
				{ queue_name: 'staging-maintenance', queue_id: 'queue-1' },
				{ queue_name: 'production-maintenance', queue_id: 'queue-2' }
			],
			[`GET ${queuesPath}/queue-1/consumers`]: [],
			[`GET ${queuesPath}/queue-2/consumers`]: []
		});
		const api = createCloudflareApi(client, accountId());

		await api.findQueue('staging-maintenance');
		await api.findQueue('staging-maintenance');

		// One listing across both lookups: the first page and the empty page
		// that ends it, then each queue's consumers once.
		expect(requests.map((request) => request.path)).toStrictEqual([
			queuesPath,
			queuesPath,
			`${queuesPath}/queue-1/consumers`,
			`${queuesPath}/queue-2/consumers`
		]);
	});

	it('reports a queue as absent when reading its consumers returns 404', async () => {
		const { client } = fakeCloudflare({
			[`GET ${queuesPath}`]: [
				{ queue_name: 'staging-maintenance', queue_id: 'queue-1' }
			]
		});

		expect(
			await createCloudflareApi(client, accountId()).findQueue(
				'staging-maintenance'
			)
		).toBeUndefined();
	});

	it('lists the queues again after a failed list', async () => {
		let lists = 0;
		const fetcher: typeof fetch = () => {
			lists += 1;

			return Promise.resolve(
				lists === 1
					? Response.json(
							{ success: false, errors: [{ code: 10_000, message: 'denied' }] },
							{ status: StatusCodes.FORBIDDEN }
						)
					: Response.json({
							success: true,
							errors: [],
							messages: [],
							result: []
						})
			);
		};
		const api = createCloudflareApi(
			new Cloudflare({ apiToken: 'token', fetch: fetcher, maxRetries: 0 }),
			accountId()
		);

		await expect(api.findQueue('staging-maintenance')).rejects.toBeInstanceOf(
			Cloudflare.PermissionDeniedError
		);
		expect({
			found: await api.findQueue('staging-maintenance'),
			lists
		}).toStrictEqual({ found: undefined, lists: 2 });
	});
});

describe('findZoneId', () => {
	it('asks for and accepts only the zones of the deployment account', async () => {
		const accountIds: (string | null)[] = [];
		// The response includes a zone of another account even for a scoped
		// request, so the test also covers the client-side account filter.
		const fetcher: typeof fetch = (input) => {
			const rawUrl =
				typeof input === 'string'
					? input
					: input instanceof URL
						? input.href
						: input.url;
			const url = new URL(rawUrl);
			const page = Number(url.searchParams.get('page') ?? '1');
			accountIds.push(url.searchParams.get('account.id'));

			return Promise.resolve(
				Response.json({
					success: true,
					errors: [],
					messages: [],
					result:
						page === 1
							? [
									{
										id: 'zone-elsewhere',
										name: 'example.com',
										account: { id: 'acc-2' }
									}
								]
							: [],
					result_info: {
						page,
						per_page: 20,
						count: page === 1 ? 1 : 0,
						total_count: 1
					}
				})
			);
		};

		const zone = await createCloudflareApi(
			new Cloudflare({ apiToken: 'token', fetch: fetcher }),
			accountId()
		).findZoneId('example.com');

		expect({ zone, accountIds: [...new Set(accountIds)] }).toStrictEqual({
			zone: undefined,
			accountIds: ['acc-1']
		});
	});
});

describe('listScriptNames', () => {
	it('lists every Worker script on the account', async () => {
		const { client } = fakeCloudflare({
			'GET /accounts/acc-1/workers/scripts': [
				{ id: 'cupboard' },
				{ id: 'other' }
			]
		});

		expect(
			await createCloudflareApi(client, accountId()).listScriptNames()
		).toStrictEqual(['cupboard', 'other']);
	});
});

describe('account resource lookups', () => {
	const bucketPath = '/accounts/acc-1/r2/buckets/staging-blobs';
	const namespacesPath = '/accounts/acc-1/storage/kv/namespaces';
	const queuesPath = '/accounts/acc-1/queues';

	it.each<[string, Readonly<Record<string, unknown>>, unknown]>([
		['finds no bucket', {}, undefined],
		[
			'finds an empty bucket',
			{
				[`GET ${bucketPath}`]: { name: 'staging-blobs' },
				[`GET ${bucketPath}/objects`]: []
			},
			{ isUsed: false }
		],
		[
			'finds a bucket with objects',
			{
				[`GET ${bucketPath}`]: { name: 'staging-blobs' },
				[`GET ${bucketPath}/objects`]: [{ key: 'staging/photo.jpg' }]
			},
			{ isUsed: true }
		]
	])('%s', async (_name, routes, expected) => {
		const { client } = fakeCloudflare(routes);

		expect(
			await createCloudflareApi(client, accountId()).findR2Bucket(
				'staging-blobs'
			)
		).toStrictEqual(expected);
	});

	it.each<[string, readonly unknown[], unknown]>([
		['finds no KV namespace', [], undefined],
		['finds an empty KV namespace', [], { id: 'kv-1', isUsed: false }],
		[
			'finds a KV namespace with keys',
			[{ name: 'session' }],
			{ id: 'kv-1', isUsed: true }
		]
	])('%s', async (name, keys, expected) => {
		const { client } = fakeCloudflare({
			[`GET ${namespacesPath}`]:
				name === 'finds no KV namespace'
					? []
					: [{ id: 'kv-1', title: 'staging-cron-state' }],
			[`GET ${namespacesPath}/kv-1/keys`]: keys
		});

		expect(
			await createCloudflareApi(client, accountId()).findKvNamespace(
				'staging-cron-state'
			)
		).toStrictEqual(expected);
	});

	it.each<[string, readonly unknown[], readonly unknown[], unknown]>([
		['finds no queue', [], [], undefined],
		[
			'finds a queue without consumers',
			[{ queue_name: 'staging-maintenance', queue_id: 'queue-1' }],
			[],
			{ isUsed: false, deadLetterOf: [] }
		],
		[
			'finds a queue that another Worker produces to',
			[
				{
					queue_name: 'staging-maintenance',
					queue_id: 'queue-1',
					producers: [{ type: 'worker', script: 'other' }],
					producers_total_count: 1
				}
			],
			[],
			{ isUsed: true, deadLetterOf: [] }
		],
		[
			'finds a producer without a producer count',
			[
				{
					queue_name: 'staging-maintenance',
					queue_id: 'queue-1',
					producers: [{ type: 'worker', script: 'other' }]
				}
			],
			[],
			{ isUsed: true, deadLetterOf: [] }
		],
		[
			'finds a queue that another Worker consumes',
			[{ queue_name: 'staging-maintenance', queue_id: 'queue-1' }],
			[{ ...liveWorkerConsumer, script_name: 'other' }],
			{ isUsed: true, deadLetterOf: [] }
		],
		[
			"finds the Workers that use a queue as their consumer's dead-letter queue",
			[
				{ queue_name: 'staging-maintenance', queue_id: 'queue-1' },
				{ queue_name: 'production-maintenance', queue_id: 'queue-2' }
			],
			[],
			{ isUsed: false, deadLetterOf: ['production'] }
		]
	])('%s', async (_name, queues, consumers, expected) => {
		const { client } = fakeCloudflare({
			[`GET ${queuesPath}`]: queues,
			[`GET ${consumersPath}`]: consumers,
			[`GET ${queuesPath}/queue-2/consumers`]: [
				{
					...liveWorkerConsumer,
					script_name: 'production',
					dead_letter_queue: 'staging-maintenance'
				}
			]
		});

		expect(
			await createCloudflareApi(client, accountId()).findQueue(
				'staging-maintenance'
			)
		).toStrictEqual(expected);
	});
});

describe('ensureStagingLifecycleRule', () => {
	const lifecyclePath = '/accounts/acc-1/r2/buckets/cupboard-blobs/lifecycle';

	const stagingRule = {
		id: 'cupboard-staging-reclaim',
		enabled: true,
		conditions: { prefix: 'staging/' },
		deleteObjectsTransition: {
			condition: { type: 'Age', maxAge: 86_400 }
		},
		abortMultipartUploadsTransition: {
			condition: { type: 'Age', maxAge: 86_400 }
		}
	};

	const publicationRule = {
		id: 'cupboard-publication-staging-reclaim',
		enabled: true,
		conditions: { prefix: 'staging-v2/' },
		deleteObjectsTransition: { condition: { type: 'Age', maxAge: 604_800 } },
		abortMultipartUploadsTransition: {
			condition: { type: 'Age', maxAge: 172_800 }
		}
	};
	it.each(['', undefined, 'staging-v2/', 'staging-v2/acme/'])(
		'rejects an early expiry overlapping %s',
		async (prefix) => {
			const { client, requests } = fakeCloudflare({
				[`GET ${lifecyclePath}`]: {
					rules: [
						{
							id: 'early',
							enabled: true,
							conditions: { ...(prefix !== undefined && { prefix }) },
							deleteObjectsTransition: {
								condition: { type: 'Age', maxAge: 86_400 }
							}
						}
					]
				}
			});
			await expect(
				createCloudflareApi(client, accountId()).ensureStagingLifecycleRule(
					'cupboard-blobs'
				)
			).rejects.toThrow('early');
			expect(requests).toStrictEqual([{ method: 'GET', path: lifecyclePath }]);
		}
	);

	it('writes the staging rule when the bucket has none', async () => {
		const { client, requests, bodies } = fakeCloudflare({
			[`GET ${lifecyclePath}`]: { rules: [] },
			[`PUT ${lifecyclePath}`]: {}
		});

		await createCloudflareApi(client, accountId()).ensureStagingLifecycleRule(
			'cupboard-blobs'
		);

		expect({ requests, putBody: bodies[1] }).toStrictEqual({
			requests: [
				{ method: 'GET', path: lifecyclePath },
				{ method: 'PUT', path: lifecyclePath }
			],
			putBody: { rules: [stagingRule, publicationRule] }
		});
	});

	it('does not write when the staging rule already matches', async () => {
		const { client, requests } = fakeCloudflare({
			[`GET ${lifecyclePath}`]: { rules: [stagingRule, publicationRule] }
		});

		await createCloudflareApi(client, accountId()).ensureStagingLifecycleRule(
			'cupboard-blobs'
		);

		expect(requests).toStrictEqual([{ method: 'GET', path: lifecyclePath }]);
	});

	it('does not re-write when R2 echoes extra fields it did not set', async () => {
		const { client, requests } = fakeCloudflare({
			[`GET ${lifecyclePath}`]: {
				rules: [
					{ ...stagingRule, storageClassTransitions: [] },
					publicationRule
				]
			}
		});

		await createCloudflareApi(client, accountId()).ensureStagingLifecycleRule(
			'cupboard-blobs'
		);

		expect(requests).toStrictEqual([{ method: 'GET', path: lifecyclePath }]);
	});

	it('keeps unrelated rules and replaces a drifted staging rule', async () => {
		const otherRule = {
			id: 'keep-me',
			enabled: true,
			conditions: { prefix: 'nar/' },
			deleteObjectsTransition: { condition: { type: 'Age', maxAge: 2_592_000 } }
		};
		const { client, requests, bodies } = fakeCloudflare({
			[`GET ${lifecyclePath}`]: {
				rules: [
					otherRule,
					{
						...stagingRule,
						deleteObjectsTransition: {
							condition: { type: 'Age', maxAge: 604_800 }
						}
					}
				]
			},
			[`PUT ${lifecyclePath}`]: {}
		});

		await createCloudflareApi(client, accountId()).ensureStagingLifecycleRule(
			'cupboard-blobs'
		);

		expect({ requests, putBody: bodies[1] }).toStrictEqual({
			requests: [
				{ method: 'GET', path: lifecyclePath },
				{ method: 'PUT', path: lifecyclePath }
			],
			putBody: { rules: [otherRule, stagingRule, publicationRule] }
		});
	});
});

describe('bounded Cloudflare pagination', () => {
	it('stops requesting pages when it finds the database', async () => {
		const { client, pages } = paginatedD1Client((page) => {
			const name = page === 1 ? 'other' : 'cupboard';

			return [{ name, uuid: `db-${name}` }];
		});

		const found = await createCloudflareApi(
			client,
			accountId()
		).ensureD1Database('cupboard');

		expect({ found, pages }).toStrictEqual({
			found: 'db-cupboard',
			pages: [1, 2]
		});
	});

	it('does not request a page beyond the collection limit', async () => {
		const { client, pages } = paginatedD1Client((page) => [
			{ name: `other-${String(page)}`, uuid: `db-${String(page)}` }
		]);

		await expect(
			createCloudflareApi(client, accountId()).ensureD1Database('cupboard')
		).rejects.toBeInstanceOf(ProgressiveCollectionLimitError);
		expect(pages).toStrictEqual(
			Array.from(
				{ length: maximumCloudflareCollectionPages },
				(_value, index) => index + 1
			)
		);
	});
});

describe('findCustomDomain', () => {
	const domainsPath = '/accounts/acc-1/workers/domains';

	it('returns the hostname routed to the script', async () => {
		const { client } = fakeCloudflare({
			[`GET ${domainsPath}`]: [
				{ hostname: 'other.example.com', service: 'other-worker' },
				{ hostname: 'cupboard.supply', service: 'cupboard' }
			]
		});

		const hostname = await createCloudflareApi(
			client,
			accountId()
		).findCustomDomain(scriptName('cupboard'));

		expect(hostname).toBe('cupboard.supply');
	});

	it('returns undefined when no domain is routed to the script', async () => {
		const { client } = fakeCloudflare({
			[`GET ${domainsPath}`]: [
				{ hostname: 'other.example.com', service: 'other-worker' }
			]
		});

		const hostname = await createCloudflareApi(
			client,
			accountId()
		).findCustomDomain(scriptName('cupboard'));

		expect(hostname).toBeUndefined();
	});
});

describe('findHostnameWorkers', () => {
	const domainsPath = 'GET /accounts/acc-1/workers/domains';
	const routesPath = 'GET /zones/zone-1/workers/routes';

	it.each<[string, string, Readonly<Record<string, unknown>>, unknown]>([
		[
			'finds the Worker of a custom domain',
			'cache.example.com',
			{
				[domainsPath]: [
					{ hostname: 'cache.example.com', service: 'production' },
					{ hostname: 'other.example.com', service: 'other' }
				],
				[routesPath]: []
			},
			{ customDomain: 'production', routes: [] }
		],
		[
			'compares a mixed-case hostname in lower case',
			'CACHE.Example.com',
			{
				[domainsPath]: [
					{ hostname: 'cache.example.com', service: 'production' }
				],
				[routesPath]: [
					{ id: 'r1', pattern: 'Cache.Example.com/*', script: 'logger' }
				]
			},
			{ customDomain: 'production', routes: ['logger'] }
		],
		[
			'finds the Workers of exact, wildcard and catch-all routes',
			'cache.example.com',
			{
				[domainsPath]: [],
				[routesPath]: [
					{ id: 'r1', pattern: 'cache.example.com/*', script: 'production' },
					{ id: 'r2', pattern: '*.example.com/api/*', script: 'api' },
					{ id: 'r3', pattern: 'other.example.com/*', script: 'other' },
					{ id: 'r4', pattern: 'cache.example.com/static/*' },
					{ id: 'r5', pattern: '*/*', script: 'router' }
				]
			},
			{ customDomain: undefined, routes: ['production', 'api', 'router'] }
		],
		[
			'finds no Worker for a hostname that nothing serves',
			'cache.example.com',
			{
				[domainsPath]: [{ hostname: 'other.example.com', service: 'other' }],
				[routesPath]: [{ id: 'r1', pattern: 'example.com/*', script: 'apex' }]
			},
			{ customDomain: undefined, routes: [] }
		]
	])('%s', async (_name, hostname, routes, expected) => {
		const { client } = fakeCloudflare(routes);

		const workers = await createCloudflareApi(
			client,
			accountId()
		).findHostnameWorkers(hostname, zoneIdSchema.parse('zone-1'));

		expect(workers).toStrictEqual(expected);
	});
});

const refusal = {
	success: false,
	errors: [{ code: 10_000, message: 'Authentication error' }]
};

/**
A client that answers the custom-domain list with `domains` and the
zone's route list with `routes`, each as a status and a body.
*/
function routesClient(
	domains: { readonly status: number; readonly body: unknown },
	routes: { readonly status: number; readonly body: unknown }
): Cloudflare {
	const fetcher: typeof fetch = (input) => {
		const rawUrl =
			typeof input === 'string'
				? input
				: input instanceof URL
					? input.href
					: input.url;
		const response = new URL(rawUrl).pathname.endsWith('/workers/routes')
			? routes
			: domains;

		return Promise.resolve(
			Response.json(response.body, { status: response.status })
		);
	};

	return new Cloudflare({ apiToken: 'token', fetch: fetcher, maxRetries: 0 });
}

const listed = (result: unknown) => ({
	status: StatusCodes.OK,
	body: { success: true, errors: [], messages: [], result }
});

describe('findHostnameWorkers with a token that may not list everything', () => {
	it('reports the routes as unknown when the token may not list them', async () => {
		const api = createCloudflareApi(
			routesClient(
				listed([{ hostname: 'cache.example.com', service: 'production' }]),
				{ status: StatusCodes.FORBIDDEN, body: refusal }
			),
			accountId()
		);

		expect(
			await api.findHostnameWorkers(
				'cache.example.com',
				zoneIdSchema.parse('zone-1')
			)
		).toStrictEqual({
			customDomain: 'production',
			routes: { kind: 'permission-denied' }
		});
	});

	it('reports the routes as unknown when the token cannot see the zone', async () => {
		const api = createCloudflareApi(
			routesClient(
				listed([{ hostname: 'cache.example.com', service: 'production' }]),
				listed([{ id: 'r1', pattern: 'cache.example.com/*', script: 'other' }])
			),
			accountId()
		);

		expect(
			await api.findHostnameWorkers('cache.example.com', undefined)
		).toStrictEqual({
			customDomain: 'production',
			routes: { kind: 'zone-unavailable' }
		});
	});

	it('fails when the token may not list the custom domains', async () => {
		const api = createCloudflareApi(
			routesClient(
				{ status: StatusCodes.FORBIDDEN, body: refusal },
				listed([])
			),
			accountId()
		);

		await expect(
			api.findHostnameWorkers('cache.example.com', zoneIdSchema.parse('zone-1'))
		).rejects.toBeInstanceOf(Cloudflare.PermissionDeniedError);
	});
});

describe('route Workers in front of the domain', () => {
	it('do not block the plan in a zone with a */* route', async () => {
		const { client } = fakeCloudflare({
			'GET /accounts/acc-1/workers/domains': [
				{ hostname: 'cache.example.com', service: 'cupboard' }
			],
			'GET /zones/zone-1/workers/routes': [
				{ id: 'r1', pattern: '*/*', script: 'router' }
			]
		});
		const config = parseDeploymentConfig(
			'{ "name": "cupboard", "compatibility_date": "2026-05-15" }',
			'{ "name": "cupboard-tenant", "compatibility_date": "2026-05-15" }'
		);

		const api = createCloudflareApi(client, accountId());

		expect(
			await checkPlan(
				{
					getScriptConfiguration: () => Promise.resolve(undefined),
					findD1Database: () => Promise.resolve(undefined),
					d1QueryRows: () => Promise.resolve([]),
					findR2Bucket: () => Promise.resolve(undefined),
					findQueue: () => Promise.resolve(undefined),
					findKvNamespace: () => Promise.resolve(undefined),
					findConsumerDeadLetterQueue: () => Promise.resolve(undefined),
					accountWorkers: () =>
						Promise.resolve({ kind: 'read' as const, bindings: new Map() }),
					findZoneId: () => Promise.resolve(zoneIdSchema.parse('zone-1')),
					findHostnameWorkers: (hostname, zoneId) =>
						api.findHostnameWorkers(hostname, zoneId)
				},
				{ config, d1Migrations: [] },
				'cache.example.com',
				undefined
			)
		).toStrictEqual({ refusal: undefined, routeWorkers: ['router'] });
	});
});

describe('listCustomDomains', () => {
	it('returns every hostname routed to the script', async () => {
		const { client } = fakeCloudflare({
			'GET /accounts/acc-1/workers/domains': [
				{ hostname: 'cache.example.com', service: 'cupboard' },
				{ hostname: 'other.example.com', service: 'other-worker' },
				{ hostname: 'new.example.com', service: 'cupboard' }
			]
		});

		const hostnames = await createCloudflareApi(
			client,
			accountId()
		).listCustomDomains(scriptName('cupboard'));

		expect(hostnames).toStrictEqual(['cache.example.com', 'new.example.com']);
	});
});

describe('setCustomDomain', () => {
	const domainsPath = '/accounts/acc-1/workers/domains';

	it('detaches every domain routed to the script when none is configured', async () => {
		const { client, requests } = fakeCloudflare({
			[`GET ${domainsPath}`]: [
				{ id: 'keep', hostname: 'other.example.com', service: 'other-worker' },
				{ id: 'old-a', hostname: 'old-a.example.com', service: 'cupboard' },
				{ id: 'old-b', hostname: 'old-b.example.com', service: 'cupboard' }
			],
			[`DELETE ${domainsPath}/old-a`]: { success: true },
			[`DELETE ${domainsPath}/old-b`]: { success: true }
		});

		await createCloudflareApi(client, accountId()).setCustomDomain(
			scriptName('cupboard'),
			undefined
		);

		expect(requests).toStrictEqual([
			{ method: 'GET', path: domainsPath },
			{ method: 'DELETE', path: `${domainsPath}/old-a` },
			{ method: 'DELETE', path: `${domainsPath}/old-b` }
		]);
	});

	it('removes the other domains without a zone when it keeps an attached domain', async () => {
		const { client, requests } = fakeCloudflare({
			[`GET ${domainsPath}`]: [
				{ id: 'kept', hostname: 'a.example.com', service: 'cupboard' },
				{ id: 'old', hostname: 'b.example.net', service: 'cupboard' }
			],
			[`DELETE ${domainsPath}/old`]: { success: true }
		});

		const outcome = await createCloudflareApi(
			client,
			accountId()
		).setCustomDomain(scriptName('cupboard'), {
			hostname: 'a.example.com',
			zoneId: undefined
		});

		expect({ outcome, requests }).toStrictEqual({
			outcome: 'set',
			requests: [
				{ method: 'GET', path: domainsPath },
				{ method: 'DELETE', path: `${domainsPath}/old` }
			]
		});
	});

	it('changes nothing when the script does not have the domain and no zone is given', async () => {
		const { client, requests } = fakeCloudflare({
			[`GET ${domainsPath}`]: [
				{ id: 'old', hostname: 'b.example.net', service: 'cupboard' }
			]
		});

		const outcome = await createCloudflareApi(
			client,
			accountId()
		).setCustomDomain(scriptName('cupboard'), {
			hostname: 'a.example.com',
			zoneId: undefined
		});

		expect({ outcome, requests }).toStrictEqual({
			outcome: 'zone-missing',
			requests: [{ method: 'GET', path: domainsPath }]
		});
	});

	it('attaches the configured domain before detaching an old domain', async () => {
		const { client, requests, bodies } = fakeCloudflare({
			[`GET ${domainsPath}`]: [
				{ id: 'old', hostname: 'old.example.com', service: 'cupboard' }
			],
			[`PUT ${domainsPath}`]: {
				id: 'new',
				hostname: 'new.example.com',
				service: 'cupboard'
			},
			[`DELETE ${domainsPath}/old`]: { success: true }
		});

		await createCloudflareApi(client, accountId()).setCustomDomain(
			scriptName('cupboard'),
			{
				hostname: 'new.example.com',
				zoneId: zoneIdSchema.parse('zone-1')
			}
		);

		expect(requests).toStrictEqual([
			{ method: 'GET', path: domainsPath },
			{ method: 'PUT', path: domainsPath },
			{ method: 'DELETE', path: `${domainsPath}/old` }
		]);
		expect(bodies).toStrictEqual([
			undefined,
			{
				hostname: 'new.example.com',
				zone_id: 'zone-1',
				service: 'cupboard'
			},
			undefined
		]);
	});
});

describe('findD1DatabaseName', () => {
	const databasePath = '/accounts/acc-1/d1/database/db-1';

	it('returns the name of the database with the id', async () => {
		const { client } = fakeCloudflare({
			[`GET ${databasePath}`]: { uuid: 'db-1', name: 'my-database' }
		});

		const name = await createCloudflareApi(
			client,
			accountId()
		).findD1DatabaseName(databaseIdSchema.parse('db-1'));

		expect(name).toBe('my-database');
	});

	it('returns undefined when Cloudflare reports the database as not found', async () => {
		const { client } = fakeCloudflare({});

		const name = await createCloudflareApi(
			client,
			accountId()
		).findD1DatabaseName(databaseIdSchema.parse('db-1'));

		expect(name).toBeUndefined();
	});
});

describe('listSchedules', () => {
	const schedulesPath = '/accounts/acc-1/workers/scripts/cupboard/schedules';

	it('returns the cron triggers in the order that Cloudflare reports them', async () => {
		const { client } = fakeCloudflare({
			[`GET ${schedulesPath}`]: {
				schedules: [{ cron: '30 2 * * *' }, { cron: '0 * * * *' }]
			}
		});

		const crons = await createCloudflareApi(client, accountId()).listSchedules(
			scriptName('cupboard')
		);

		expect(crons).toStrictEqual(['30 2 * * *', '0 * * * *']);
	});

	it('returns an empty list when Cloudflare reports the script as not found', async () => {
		const { client } = fakeCloudflare({});

		const crons = await createCloudflareApi(client, accountId()).listSchedules(
			scriptName('cupboard')
		);

		expect(crons).toStrictEqual([]);
	});
});

describe('findConsumerDeadLetterQueue', () => {
	const queuesPath = '/accounts/acc-1/queues';
	const maintenanceQueue = {
		queue_name: 'cupboard-maintenance',
		queue_id: 'queue-1'
	};

	it('does not list consumers when no queue has the name', async () => {
		const { client, requests } = fakeCloudflare({
			[`GET ${queuesPath}`]: [{ queue_name: 'other', queue_id: 'queue-2' }]
		});

		const deadLetterQueue = await createCloudflareApi(
			client,
			accountId()
		).findConsumerDeadLetterQueue(
			'cupboard-maintenance',
			scriptName('cupboard')
		);

		expect({ deadLetterQueue, requests }).toStrictEqual({
			deadLetterQueue: undefined,
			// The listing is the first page and the empty page that ends it.
			requests: [
				{ method: 'GET', path: queuesPath },
				{ method: 'GET', path: queuesPath }
			]
		});
	});

	it.each<[string, readonly unknown[], string | undefined]>([
		['returns undefined when the queue has no consumers', [], undefined],
		[
			'returns undefined when the only consumer belongs to another script',
			[{ ...liveWorkerConsumer, script: 'other-worker' }],
			undefined
		],
		[
			"returns undefined when the script's consumer has no dead-letter queue",
			[{ ...liveWorkerConsumer, dead_letter_queue: undefined }],
			undefined
		],
		[
			"returns undefined when the script's consumer reports an empty dead-letter queue",
			[{ ...liveWorkerConsumer, dead_letter_queue: '' }],
			undefined
		],
		[
			"returns the dead-letter queue of the script's consumer",
			[
				{
					...liveWorkerConsumer,
					script: 'other-worker',
					dead_letter_queue: 'x'
				},
				liveWorkerConsumer
			],
			'cupboard-maintenance-dlq'
		]
	])('%s', async (_name, consumers, expected) => {
		const { client } = fakeCloudflare({
			[`GET ${queuesPath}`]: [maintenanceQueue],
			[`GET ${consumersPath}`]: consumers
		});

		const deadLetterQueue = await createCloudflareApi(
			client,
			accountId()
		).findConsumerDeadLetterQueue(
			'cupboard-maintenance',
			scriptName('cupboard')
		);

		expect(deadLetterQueue).toBe(expected);
	});
});

/**
A fake Cloudflare account whose control Worker produces to `producerQueue`.
The consumer of that queue reports an empty dead-letter queue name, which is
how Cloudflare reports a consumer without a dead-letter queue.
*/
function existingDeployment(producerQueue: string): Cloudflare {
	return fakeCloudflare({
		'GET /accounts/acc-1/workers/scripts/cupboard/settings': {
			bindings: [
				{
					type: 'queue',
					name: 'MAINTENANCE_QUEUE',
					queue_name: producerQueue
				}
			]
		},
		'GET /accounts/acc-1/queues': [
			{ queue_name: producerQueue, queue_id: 'queue-1' }
		],
		[`GET ${consumersPath}`]: [
			{ ...liveWorkerConsumer, dead_letter_queue: '' }
		],
		'GET /accounts/acc-1/workers/scripts/cupboard/schedules': {
			schedules: [{ cron: '0 * * * *' }]
		}
	}).client;
}

describe('reading the existing deployment through the API', () => {
	const defaults = parseDeploymentConfig(
		`{
			"name": "cupboard",
			"compatibility_date": "2026-05-15",
			"queues": {
				"producers": [
					{ "binding": "MAINTENANCE_QUEUE", "queue": "cupboard-maintenance" }
				],
				"consumers": [
					{
						"queue": "cupboard-maintenance",
						"dead_letter_queue": "cupboard-maintenance-dlq"
					}
				]
			},
			"triggers": { "crons": ["0 * * * *"] }
		}`,
		`{ "name": "cupboard-tenant", "compatibility_date": "2026-05-15" }`
	);

	it('keeps the default dead-letter queue when the consumer reports an empty one', async () => {
		const api = createCloudflareApi(
			existingDeployment('cupboard-maintenance'),
			accountId()
		);

		await expect(readExistingConfig(api, defaults)).resolves.toStrictEqual(
			defaults
		);
	});

	it('rejects a plan that would make the maintenance queue its own dead-letter queue', async () => {
		const api = createCloudflareApi(
			existingDeployment('cupboard-maintenance-dlq'),
			accountId()
		);

		await expect(readExistingConfig(api, defaults)).rejects.toStrictEqual(
			new DeadLetterQueueLoopError('cupboard-maintenance-dlq')
		);
	});
});

describe('setWorkersDevRoutes', () => {
	it('sets the workers.dev and preview URL states independently', async () => {
		const path = '/accounts/acc-1/workers/scripts/cupboard-tenant/subdomain';
		const { client, requests, bodies } = fakeCloudflare({
			[`POST ${path}`]: { enabled: false, previews_enabled: false }
		});

		await createCloudflareApi(client, accountId()).setWorkersDevRoutes(
			scriptName('cupboard-tenant'),
			{
				workersDev: false,
				previewUrls: true
			}
		);

		expect({ requests, bodies }).toStrictEqual({
			requests: [{ method: 'POST', path }],
			bodies: [{ enabled: false, previews_enabled: true }]
		});
	});

	it('reports a missing script to the caller', async () => {
		const { client } = fakeCloudflare({});

		await expect(
			createCloudflareApi(client, accountId()).setWorkersDevRoutes(
				scriptName('cupboard-tenant'),
				{ workersDev: false, previewUrls: false }
			)
		).rejects.toBeInstanceOf(NotFoundError);
	});
});

describe('deleteSecret', () => {
	const path =
		'/accounts/acc-1/workers/scripts/cupboard/secrets/CUPBOARD_SIGNUP_SECRET';

	it('deletes the named secret from the script', async () => {
		const { client, requests } = fakeCloudflare({ [`DELETE ${path}`]: {} });

		await createCloudflareApi(client, accountId()).deleteSecret(
			scriptName('cupboard'),
			'CUPBOARD_SIGNUP_SECRET'
		);

		expect(requests).toStrictEqual([{ method: 'DELETE', path }]);
	});

	it('treats a secret that is already gone as deleted', async () => {
		const { client, requests } = fakeCloudflare({});

		await createCloudflareApi(client, accountId()).deleteSecret(
			scriptName('cupboard'),
			'CUPBOARD_SIGNUP_SECRET'
		);

		expect(requests).toStrictEqual([{ method: 'DELETE', path }]);
	});
});

/**
A Cloudflare client whose account subscriptions endpoint answers with one
prepared response, or rejects with `fault`. Every other path answers 404.
*/
function subscriptionsClient(
	response:
		| { readonly status: number; readonly body: unknown }
		| { readonly fault: Error }
): Cloudflare {
	const fetcher: typeof fetch = (input) => {
		const rawUrl =
			typeof input === 'string'
				? input
				: input instanceof URL
					? input.href
					: input.url;

		if (!new URL(rawUrl).pathname.endsWith('/subscriptions')) {
			return Promise.resolve(
				Response.json(
					{ success: false, errors: [{ code: 0, message: 'no route' }] },
					{ status: StatusCodes.NOT_FOUND }
				)
			);
		}

		return 'fault' in response
			? Promise.reject(response.fault)
			: Promise.resolve(
					Response.json(response.body, { status: response.status })
				);
	};

	return new Cloudflare({
		apiToken: 'token',
		fetch: fetcher,
		maxRetries: 0
	});
}

function succeeding(result: unknown): { status: number; body: unknown } {
	return {
		status: StatusCodes.OK,
		body: { success: true, errors: [], messages: [], result }
	};
}

describe('listAccountSubscriptions', () => {
	it('reads the rate plan of each subscription as a string', async () => {
		const client = subscriptionsClient(
			succeeding([
				{
					state: 'Paid',
					// A rate plan id the published schema's zone enum never lists.
					rate_plan: { id: 'workers_ent_contract', scope: 'account' }
				},
				{ state: 'Provisioned', rate_plan: { id: 'pro' } }
			])
		);

		await expect(
			createCloudflareApi(client, accountId()).listAccountSubscriptions()
		).resolves.toStrictEqual({
			kind: 'listed',
			subscriptions: [
				{ state: 'Paid', ratePlanId: 'workers_ent_contract' },
				{ state: 'Provisioned', ratePlanId: 'pro' }
			]
		});
	});

	it('reports a token that may not read the subscriptions', async () => {
		const client = subscriptionsClient({
			status: StatusCodes.FORBIDDEN,
			body: {
				success: false,
				errors: [
					{ code: 9109, message: 'Unauthorized to access requested resource' }
				]
			}
		});

		await expect(
			createCloudflareApi(client, accountId()).listAccountSubscriptions()
		).resolves.toStrictEqual({ kind: 'unreadable' });
	});

	it.each([
		{
			name: 'a server fault',
			response: {
				status: StatusCodes.INTERNAL_SERVER_ERROR,
				body: {
					success: false,
					errors: [{ code: 0, message: 'Internal server error' }]
				}
			}
		},
		{
			name: 'a rate limit',
			response: {
				status: StatusCodes.TOO_MANY_REQUESTS,
				body: { success: false, errors: [{ code: 0, message: 'slow down' }] }
			}
		},
		{
			name: 'a connection failure',
			response: { fault: new TypeError('fetch failed') }
		}
	])(
		'reports subscriptions it could not reach after $name',
		async ({ response }) => {
			const client = subscriptionsClient(response);

			await expect(
				createCloudflareApi(client, accountId()).listAccountSubscriptions()
			).resolves.toStrictEqual({ kind: 'unavailable' });
		}
	);

	// A cancelled run is the operator stopping, not an answer about the account,
	// so it must not read as a plan this build could not establish.
	it('lets a cancelled request through rather than reporting it', async () => {
		const client = subscriptionsClient(succeeding([]));
		const cancelled = new AbortController();
		cancelled.abort();

		await expect(
			createCloudflareApi(client, accountId()).listAccountSubscriptions(
				cancelled.signal
			)
		).rejects.toBeInstanceOf(Cloudflare.APIUserAbortError);
	});

	it('reports a response whose subscriptions it cannot read', async () => {
		const client = subscriptionsClient(
			succeeding([{ state: 7, rate_plan: { id: ['workers_paid'] } }])
		);

		await expect(
			createCloudflareApi(client, accountId()).listAccountSubscriptions()
		).resolves.toStrictEqual({ kind: 'unparsed' });
	});
});
import { DatabaseSync } from 'node:sqlite';
