import { createOctokitClient, hasNextPageLink } from '@cupboard/shared/octokit';
import { StatusCodes } from 'http-status-codes';
import { z } from 'zod';

import { abortReason } from '../../abort.ts';
import {
	GithubHookNotFoundError,
	type GithubWebhookAccess,
	GithubWebhookPermissionError
} from '../../errors.ts';
import {
	GithubRateLimitError,
	githubRequestSignal,
	githubToken,
	isGithubRateLimitResponse,
	isGithubResponseStatus,
	throwIfGithubTemporaryError
} from '../oidc-trust/github.ts';

/**
A repository hook as GitHub lists it. `config.url` is absent for a hook that
is not a web hook. `updatedAt` is when the hook's configuration last changed.
*/
export interface GithubHook {
	readonly id: number;
	readonly active: boolean;
	readonly events: readonly string[];
	readonly updatedAt: string;
	readonly config: {
		readonly url?: string;
		readonly contentType?: string;
		readonly insecureSsl?: string;
	};
}

/**
One attempt to deliver an event to a hook. A redelivery has the `guid` of
the delivery that it repeats. `statusCode` is 0 when GitHub received no HTTP
response.
*/
export interface GithubHookDelivery {
	readonly id: number;
	readonly guid: string;
	readonly deliveredAt: string;
	readonly redelivery: boolean;
	readonly statusCode: number;
	readonly event: string;
	readonly action?: string;
}

/**
Whether GitHub recorded a 2xx response for a delivery.
*/
export function isSuccessfulDelivery(statusCode: number): boolean {
	return statusCode >= 200 && statusCode < 300;
}

/**
The state of a pull request on GitHub now. `unknown` means that GitHub
refused to show the pull request.
*/
export type GithubPullRequestState = 'open' | 'closed' | 'unknown';

/**
The URL and secret of a cupboard webhook.
*/
export interface GithubHookTarget {
	readonly url: string;
	readonly secret: string;
}

/**
The webhook requests that setup and check make for one repository.
`deliveries` returns the newest first. Without `since` it returns the first
page; with `since` it follows pages until it reaches a delivery from before
`since`. `deliveredPullRequest` reads the number of the pull request in a
delivery's payload.

The requests about one hook throw {@link GithubHookNotFoundError} when the
hook no longer exists.
*/
export interface GithubHooksApi {
	list(): Promise<GithubHook[]>;
	create(target: GithubHookTarget): Promise<GithubHook>;
	update(hookId: number, target: GithubHookTarget): Promise<GithubHook>;
	ping(hookId: number): Promise<void>;
	deliveries(
		hookId: number,
		options?: { readonly since?: Date }
	): Promise<GithubHookDelivery[]>;
	redeliver(hookId: number, deliveryId: number): Promise<void>;
	deliveredPullRequest(
		hookId: number,
		deliveryId: number
	): Promise<number | undefined>;
	pullRequestState(number: number): Promise<GithubPullRequestState>;
}

/**
The events that a cupboard webhook subscribes to: `pull_request` closes a
pull request's cache, and `meta` reports the hook's deletion.
*/
export const githubHookEvents: readonly string[] = ['pull_request', 'meta'];

export interface GithubHooksApiOptions {
	/**
	The permission level that a refusal reports. Setup lists hooks before it
	writes them, so it reports `write` for a refused listing. By default a
	refusal reports the level of the refused request.
	*/
	readonly access?: GithubWebhookAccess;
	readonly fetch?: typeof fetch;
	readonly baseUrl?: string;
	readonly signal?: AbortSignal;
	readonly retryBaseDelayMs?: number;
	readonly isThrottled?: boolean;
}

const hooksPerPage = 100;
const maximumHookPages = 10;
const maximumDeliveryPages = 20;

type CupboardOctokit = ReturnType<typeof createOctokitClient>;
type ListedHook = Awaited<
	ReturnType<CupboardOctokit['rest']['repos']['listWebhooks']>
>['data'][number];
type ListedDelivery = Awaited<
	ReturnType<CupboardOctokit['rest']['repos']['listWebhookDeliveries']>
>['data'][number];

function githubHook(hook: ListedHook): GithubHook {
	const { url, content_type, insecure_ssl } = hook.config;

	return {
		id: hook.id,
		active: hook.active,
		events: hook.events,
		updatedAt: hook.updated_at,
		config: {
			...(url !== undefined && { url }),
			...(content_type !== undefined && { contentType: content_type }),
			...(insecure_ssl !== undefined && { insecureSsl: String(insecure_ssl) })
		}
	};
}

function githubHookDelivery(delivery: ListedDelivery): GithubHookDelivery {
	return {
		id: delivery.id,
		guid: delivery.guid,
		deliveredAt: delivery.delivered_at,
		redelivery: delivery.redelivery,
		statusCode: delivery.status_code,
		event: delivery.event,
		...(typeof delivery.action === 'string' && { action: delivery.action })
	};
}

const pullRequestPayloadSchema = z.looseObject({
	pull_request: z.looseObject({ number: z.number().int().positive() })
});

function hookBody(target: GithubHookTarget) {
	// GitHub removes a hook's secret when an update omits it, so every create
	// and update sends the secret.
	return {
		active: true,
		events: [...githubHookEvents],
		config: {
			url: target.url,
			content_type: 'json',
			secret: target.secret,
			insecure_ssl: '0'
		}
	};
}

/**
Returns the webhook requests for `repository`, given as `owner/name`. The
requests use `GH_TOKEN`, then `GITHUB_TOKEN`, and never the local HTTP cache
that repository lookups use, because a hook listing must show the hook that
setup has just written. Without a token, every request throws
{@link GithubWebhookPermissionError} without contacting GitHub.
*/
export function githubHooksApi(
	repository: string,
	options: GithubHooksApiOptions = {}
): GithubHooksApi {
	const [owner = '', repository_ = ''] = repository.split('/', 2);
	const token = githubToken();
	const signal = githubRequestSignal(options.signal);
	const client = (replaySafety: 'replay-safe' | 'replay-unsafe') =>
		createOctokitClient({
			replaySafety,
			...(token !== undefined && { auth: token }),
			...(options.baseUrl !== undefined && { baseUrl: options.baseUrl }),
			...(options.retryBaseDelayMs !== undefined && {
				retryBaseDelayMs: options.retryBaseDelayMs
			}),
			...(options.isThrottled !== undefined && {
				isThrottled: options.isThrottled
			}),
			request: {
				...(options.fetch !== undefined && { fetch: options.fetch }),
				...(signal !== undefined && { signal })
			}
		});
	const reads = client('replay-safe');
	const writes = client('replay-unsafe');

	const request = async <T>(
		requestAccess: GithubWebhookAccess,
		send: () => Promise<T>,
		hookId?: number
	): Promise<T> => {
		const access = options.access ?? requestAccess;

		if (token === undefined) {
			throw new GithubWebhookPermissionError(repository, access, false);
		}

		try {
			return await send();
		} catch (error) {
			throwWebhookRequestError(error, {
				repository,
				access,
				signal: options.signal,
				hookId
			});
		}
	};

	return {
		list: () =>
			request('read', async () => {
				const hooks: GithubHook[] = [];

				for (let page = 1; page <= maximumHookPages; page += 1) {
					const response = await reads.rest.repos.listWebhooks({
						owner,
						repo: repository_,
						page,
						per_page: hooksPerPage
					});

					hooks.push(...response.data.map((hook) => githubHook(hook)));

					if (!hasNextPageLink(response.headers.link)) {
						break;
					}
				}

				return hooks;
			}),

		create: (target) =>
			request('write', async () => {
				const response = await writes.rest.repos.createWebhook({
					owner,
					repo: repository_,
					name: 'web',
					...hookBody(target)
				});

				return githubHook(response.data);
			}),

		update: (hookId, target) =>
			request(
				'write',
				async () => {
					const response = await writes.rest.repos.updateWebhook({
						owner,
						repo: repository_,
						hook_id: hookId,
						...hookBody(target)
					});

					return githubHook(response.data);
				},
				hookId
			),

		ping: (hookId) =>
			request(
				'write',
				async () => {
					await writes.rest.repos.pingWebhook({
						owner,
						repo: repository_,
						hook_id: hookId
					});
				},
				hookId
			),

		deliveries: (hookId, deliveryOptions = {}) =>
			request(
				'read',
				async () => {
					const deliveries: GithubHookDelivery[] = [];
					const pages = reads.paginate.iterator(
						reads.rest.repos.listWebhookDeliveries,
						{
							owner,
							repo: repository_,
							hook_id: hookId,
							per_page: hooksPerPage
						}
					);
					let pageCount = 0;

					for await (const page of pages) {
						deliveries.push(
							...page.data.map((delivery) => githubHookDelivery(delivery))
						);
						pageCount += 1;

						const since = deliveryOptions.since;
						const oldest = deliveries.at(-1);

						if (
							since === undefined ||
							oldest === undefined ||
							new Date(oldest.deliveredAt) < since ||
							pageCount >= maximumDeliveryPages
						) {
							break;
						}
					}

					return deliveries;
				},
				hookId
			),

		redeliver: (hookId, deliveryId) =>
			request(
				'write',
				async () => {
					await writes.rest.repos.redeliverWebhookDelivery({
						owner,
						repo: repository_,
						hook_id: hookId,
						delivery_id: deliveryId
					});
				},
				hookId
			),

		deliveredPullRequest: (hookId, deliveryId) =>
			request(
				'read',
				async () => {
					const response = await reads.rest.repos.getWebhookDelivery({
						owner,
						repo: repository_,
						hook_id: hookId,
						delivery_id: deliveryId
					});
					const payload = pullRequestPayloadSchema.safeParse(
						response.data.request.payload
					);

					return payload.success ? payload.data.pull_request.number : undefined;
				},
				hookId
			),

		pullRequestState: async (number) => {
			try {
				return await request('read', async () => {
					const response = await reads.rest.pulls.get({
						owner,
						repo: repository_,
						pull_number: number
					});

					return response.data.state === 'open' ? 'open' : 'closed';
				});
			} catch (error) {
				if (error instanceof GithubWebhookPermissionError) {
					return 'unknown';
				}

				throw error;
			}
		}
	};
}

const permissionStatuses: readonly number[] = [
	StatusCodes.UNAUTHORIZED,
	StatusCodes.FORBIDDEN,
	StatusCodes.NOT_FOUND
];

interface WebhookRequestContext {
	readonly repository: string;
	readonly access: GithubWebhookAccess;
	readonly signal: AbortSignal | undefined;
	readonly hookId: number | undefined;
}

function throwWebhookRequestError(
	error: unknown,
	{ repository, access, signal, hookId }: WebhookRequestContext
): never {
	if (signal?.aborted === true) {
		throw abortReason(signal);
	}

	if (isGithubRateLimitResponse(error)) {
		throw new GithubRateLimitError();
	}

	if (
		hookId !== undefined &&
		isGithubResponseStatus(error, StatusCodes.NOT_FOUND)
	) {
		throw new GithubHookNotFoundError(repository, hookId, { cause: error });
	}

	if (
		permissionStatuses.some((status) => isGithubResponseStatus(error, status))
	) {
		throw new GithubWebhookPermissionError(repository, access, true, {
			cause: error
		});
	}

	throwIfGithubTemporaryError(error, `the webhooks of ${repository}`);
	throw error;
}
