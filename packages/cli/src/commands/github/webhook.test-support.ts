import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { text } from 'node:stream/consumers';

import {
	type AccessKeyCreateRequest,
	accessKeyIdSchema,
	type GithubWebhookKeySlot,
	type WebhookAccessKeySummary,
	webhookAccessKeySummarySchema,
	webhookGrantTemplateSchema
} from '@cupboard/protocol/access-keys';
import {
	type GithubWebhookConfigureInput,
	type GithubWebhookDelivery
} from '@cupboard/protocol/github-webhooks';
import { isoTimestampSchema } from '@cupboard/protocol/scalars';
import { StatusCodes } from 'http-status-codes';

import {
	type GithubWebhookTenantClient,
	pullRequestCloseTemplate
} from './webhook.ts';
import {
	type GithubHooksApi,
	githubHooksApi,
	type GithubHooksApiOptions
} from './webhook-api.ts';

export const webhookOrigin = 'https://cupboard.example.workers.dev';
export const keyId = accessKeyIdSchema.parse(
	'00000000-0000-4000-8000-000000000001'
);
export const otherKeyId = accessKeyIdSchema.parse(
	'00000000-0000-4000-8000-000000000002'
);

export function hookUrl(id: string, version: number): string {
	return `${webhookOrigin}/github/webhooks/acme/${id}/${String(version)}`;
}

/**
The secret that the fake tenant derives for a key's secret version.
*/
export function hookSecret(version: number): string {
	return String(version).padStart(64, '0');
}

/**
A stored hook of the stub, in the JSON form of the GitHub API.
*/
export interface StubHook {
	id: number;
	name: string;
	active: boolean;
	events: string[];
	config: Record<string, string>;
}

/**
The body that setup sends to create or update the hook for a secret version
of `keyId`.
*/
export function stubHookBody(version: number): Omit<StubHook, 'id' | 'name'> {
	return {
		active: true,
		events: ['pull_request', 'meta'],
		config: {
			url: hookUrl(keyId, version),
			content_type: 'json',
			secret: hookSecret(version),
			insecure_ssl: '0'
		}
	};
}

/**
A webhook key summary. Unless `overrides` sets them, `hookUrl` is the URL
for the key's ID and secret version, and `keySlot` is `A`.
*/
export function webhookKey(
	overrides: Partial<WebhookAccessKeySummary> = {}
): WebhookAccessKeySummary {
	const id = overrides.id ?? keyId;
	const secretVersion = overrides.secretVersion ?? 1;

	return webhookAccessKeySummarySchema.parse({
		kind: 'webhook',
		id,
		actor: { kind: 'github-repository-webhook', repositoryId: '1234' },
		grantTemplates: [pullRequestCloseTemplate(1234)],
		secretVersion,
		status: 'valid',
		hookUrl: hookUrl(id, secretVersion),
		keySlot: 'A',
		rule: 'owner',
		subject: 'owner',
		createdAt: '2026-01-01T00:00:00.000Z',
		...overrides
	});
}

/**
An older webhook key that acts for repository 1234 with a template on the
single cache `gh-1234-pr-7`. Setup does not adopt it.
*/
export const plantedWebhookKey = webhookKey({
	id: otherKeyId,
	grantTemplates: [
		webhookGrantTemplateSchema.parse({
			type: 'cupboard_cache',
			actions: ['cache:close'],
			resources: {
				cache: { kind: 'named', exact: 'gh-1234-pr-7', validate: 'cacheName' }
			}
		})
	],
	createdAt: isoTimestampSchema.parse('2025-12-01T00:00:00.000Z')
});

/**
A tenant with webhook keys and a delivery log. It records the keys that it
creates and every `configure` call. A listed key has the hook URL of its
current secret version and the tenant's `slot`, as the server computes them.
*/
export class FakeWebhookTenant implements GithubWebhookTenantClient {
	readonly created: AccessKeyCreateRequest[] = [];
	readonly configured: GithubWebhookConfigureInput[] = [];

	readonly accessKeys: GithubWebhookTenantClient['accessKeys'] = {
		list: () =>
			Promise.resolve({
				accessKeys: this.keys.map((key) =>
					webhookKey({
						...key,
						hookUrl: hookUrl(key.id, key.secretVersion),
						keySlot: this.slot
					})
				),
				unreadableAccessKeys: []
			}),
		create: (input) => {
			this.created.push(input);
			const key = webhookKey({
				...(input.kind === 'webhook' && {
					grantTemplates: input.grantTemplates
				}),
				createdAt: isoTimestampSchema.parse('2026-02-01T00:00:00.000Z')
			});
			this.keys.push(key);

			return Promise.resolve(key);
		}
	};

	readonly githubWebhooks: GithubWebhookTenantClient['githubWebhooks'] = {
		configure: (input) => {
			this.configured.push(input);
			const index = this.keys.findIndex((key) => key.id === input.id);
			const key = this.keys[index];

			if (key === undefined) {
				return Promise.reject(new Error(`no webhook key ${input.id}`));
			}

			const updated = webhookKey({
				...key,
				secretVersion: key.secretVersion + (input.rotate === true ? 1 : 0),
				actor: {
					...key.actor,
					...(input.hookId !== undefined && { hookId: input.hookId })
				}
			});
			this.keys[index] = updated;

			return Promise.resolve({
				url: hookUrl(updated.id, updated.secretVersion),
				secret: hookSecret(updated.secretVersion),
				keySlot: this.slot,
				secretVersion: updated.secretVersion
			});
		},
		deliveries: {
			list: (input) =>
				Promise.resolve({
					deliveries: this.deliveryLog.filter(
						(delivery) =>
							input.repositoryId === undefined ||
							delivery.repositoryId === input.repositoryId
					)
				})
		}
	};
	public keys: WebhookAccessKeySummary[];
	public deliveryLog: GithubWebhookDelivery[];
	public slot: GithubWebhookKeySlot;

	constructor(
		keys: WebhookAccessKeySummary[] = [],
		deliveryLog: GithubWebhookDelivery[] = [],
		slot: GithubWebhookKeySlot = 'A'
	) {
		this.keys = keys;
		this.deliveryLog = deliveryLog;
		this.slot = slot;
	}
}

export interface StubDelivery {
	readonly id: number;
	readonly guid: string;
	readonly delivered_at: string;
	readonly redelivery: boolean;
	readonly status_code: number;
	readonly event: string;
	readonly action?: string;
	readonly pullRequest?: number;
}

export interface RecordedGithubRequest {
	readonly method: string;
	readonly path: string;
	readonly body?: unknown;
}

interface StubAnswer {
	readonly status: number;
	readonly body?: unknown;
}

const hooksPath = '/repos/acme/app/hooks';
const notFound: StubAnswer = {
	status: StatusCodes.NOT_FOUND,
	body: { message: 'Not Found' }
};

/**
A stub of GitHub's repository hook API for `acme/app` on 127.0.0.1. A ping
adds a `ping` delivery with `pingStatus` once the hook's deliveries have
been listed `pingDelay` more times. `refusal` answers every request with
that status. `writeRefusal` answers each hook creation, update and
redelivery with that status, as GitHub does for a token with only "Webhooks:
read". Such a token can list hooks and deliveries and ping a hook. A created
or updated hook gets `now` as its update time, and every other hook has
`hookUpdatedAt`. `pullRequests` contains the state of each pull request, and
`pullRequestRefusal` answers pull request reads with that status.
*/
export class StubGithub {
	static async start(): Promise<StubGithub> {
		const server = createServer();
		const stub = new StubGithub(server);

		server.on('request', (request, response) => {
			void stub.answer(request).then(({ status, body }) => {
				response.writeHead(status, { 'content-type': 'application/json' });
				response.end(body === undefined ? undefined : JSON.stringify(body));
			});
		});
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');

		return stub;
	}

	private nextId = 100;
	private pendingPing: { hookId: number; listingsLeft: number } | undefined;
	private readonly hookUpdates = new Map<number, string>();
	readonly #server: Server;
	readonly requests: RecordedGithubRequest[] = [];
	readonly deliveries = new Map<number, StubDelivery[]>();
	hooks: StubHook[] = [];
	pingStatus = 204;
	pingDelay = 0;
	refusal: number | undefined;
	writeRefusal: number | undefined;
	now = '2026-03-01T00:00:00Z';
	hookUpdatedAt = '2026-01-01T00:00:00Z';
	readonly pullRequests = new Map<number, 'open' | 'closed'>();
	pullRequestRefusal: number | undefined;

	private constructor(server: Server) {
		this.#server = server;
	}

	private baseUrl(): string {
		const address = this.#server.address();

		if (address === null || typeof address === 'string') {
			throw new Error('The stub GitHub server is not listening on a port.');
		}

		return `http://127.0.0.1:${String(address.port)}`;
	}

	private async answer(request: IncomingMessage): Promise<StubAnswer> {
		const received = await text(request);
		const body: unknown = received === '' ? undefined : JSON.parse(received);
		const method = request.method ?? 'GET';
		const path = new URL(request.url ?? '/', this.baseUrl()).pathname;

		this.requests.push({
			method,
			path,
			...(body !== undefined && { body })
		});

		if (this.refusal !== undefined) {
			return { status: this.refusal, body: { message: 'refused' } };
		}

		if (this.writeRefusal !== undefined && isHookWrite(method, path)) {
			return { status: this.writeRefusal, body: { message: 'refused' } };
		}

		if (path === hooksPath) {
			return this.answerHooks(method, body);
		}

		const pull = /^\/repos\/acme\/app\/pulls\/(\d+)$/u.exec(path);

		if (pull !== null) {
			return this.answerPull(Number(pull[1]));
		}

		return this.answerHook(method, path, body);
	}

	private answerPull(number: number): StubAnswer {
		if (this.pullRequestRefusal !== undefined) {
			return { status: this.pullRequestRefusal, body: { message: 'refused' } };
		}

		const state = this.pullRequests.get(number);

		return state === undefined
			? notFound
			: { status: StatusCodes.OK, body: { number, state } };
	}

	private withUpdateTime(hook: StubHook): StubHook & { updated_at: string } {
		return {
			...hook,
			updated_at: this.hookUpdates.get(hook.id) ?? this.hookUpdatedAt
		};
	}

	private answerHooks(method: string, body: unknown): StubAnswer {
		if (method === 'GET') {
			return {
				status: StatusCodes.OK,
				body: this.hooks.map((hook) => this.withUpdateTime(hook))
			};
		}

		if (method !== 'POST' || !isHookBody(body)) {
			return notFound;
		}

		const hook = { id: this.nextId, name: 'web', ...body };
		this.nextId += 1;
		this.hooks.push(hook);
		this.hookUpdates.set(hook.id, this.now);

		return { status: StatusCodes.CREATED, body: this.withUpdateTime(hook) };
	}

	private answerHook(method: string, path: string, body: unknown): StubAnswer {
		const match = /^\/repos\/acme\/app\/hooks\/(\d+)(\/.*)?$/u.exec(path);
		const hook = this.hooks.find(
			(candidate) => candidate.id === Number(match?.[1])
		);

		if (hook === undefined) {
			return notFound;
		}

		const route = `${method} ${match?.[2] ?? ''}`;

		if (route === 'PATCH ' && isHookBody(body)) {
			Object.assign(hook, body);
			this.hookUpdates.set(hook.id, this.now);

			return { status: StatusCodes.OK, body: this.withUpdateTime(hook) };
		}

		if (route === 'POST /pings') {
			this.pendingPing = { hookId: hook.id, listingsLeft: this.pingDelay };

			return { status: StatusCodes.NO_CONTENT };
		}

		if (route === 'GET /deliveries') {
			this.advancePing(hook.id);

			return {
				status: StatusCodes.OK,
				body: this.deliveries.get(hook.id) ?? []
			};
		}

		if (/^POST \/deliveries\/\d+\/attempts$/u.test(route)) {
			return { status: StatusCodes.ACCEPTED, body: {} };
		}

		const delivery = /^GET \/deliveries\/(\d+)$/u.exec(route);

		if (delivery !== null) {
			return this.answerDelivery(hook.id, Number(delivery[1]));
		}

		return notFound;
	}

	private answerDelivery(hookId: number, deliveryId: number): StubAnswer {
		const found = this.deliveries
			.get(hookId)
			?.find((candidate) => candidate.id === deliveryId);

		if (found === undefined) {
			return notFound;
		}

		const { pullRequest, ...listed } = found;

		return {
			status: StatusCodes.OK,
			body: {
				...listed,
				request: {
					headers: {},
					payload:
						pullRequest === undefined
							? {}
							: { action: listed.action, pull_request: { number: pullRequest } }
				},
				response: { headers: {}, payload: '' }
			}
		};
	}

	private advancePing(hookId: number): void {
		const pending = this.pendingPing;

		if (pending?.hookId !== hookId) {
			return;
		}

		if (pending.listingsLeft > 0) {
			pending.listingsLeft -= 1;
			return;
		}

		this.pendingPing = undefined;
		this.addDelivery(hookId, {
			guid: `ping-${String(this.nextId)}`,
			delivered_at: '2026-03-01T00:00:00Z',
			redelivery: false,
			status_code: this.pingStatus,
			event: 'ping'
		});
	}

	api(options: Pick<GithubHooksApiOptions, 'access'> = {}): GithubHooksApi {
		return githubHooksApi('acme/app', {
			...options,
			baseUrl: this.baseUrl(),
			retryBaseDelayMs: 0,
			isThrottled: false
		});
	}

	async close(): Promise<void> {
		this.#server.close();
		this.#server.closeAllConnections();
		await once(this.#server, 'close');
	}

	addDelivery(hookId: number, delivery: Omit<StubDelivery, 'id'>): void {
		const id = this.nextId;
		this.nextId += 1;
		this.deliveries.set(hookId, [
			{ id, ...delivery },
			...(this.deliveries.get(hookId) ?? [])
		]);
	}
}

function isHookWrite(method: string, path: string): boolean {
	return method === 'PATCH' || (method === 'POST' && !path.endsWith('/pings'));
}

function isHookBody(
	body: unknown
): body is Pick<StubHook, 'active' | 'events' | 'config'> {
	return typeof body === 'object' && body !== null && 'config' in body;
}
