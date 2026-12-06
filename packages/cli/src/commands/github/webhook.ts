import {
	type AccessKeyId,
	accessKeyIdSchema,
	type WebhookAccessKeySummary,
	type WebhookGrantTemplate,
	webhookGrantTemplateSchema
} from '@cupboard/protocol/access-keys';
import { tenantContract } from '@cupboard/protocol/contract';
import {
	type GithubWebhookConfiguration,
	type GithubWebhookConfigureInput,
	type GithubWebhookDelivery,
	type GithubWebhookDeliveryListInput,
	type GithubWebhookDeliveryListResponse
} from '@cupboard/protocol/github-webhooks';
import { collectProgressively } from '@cupboard/shared/collections';
import { cursorPages } from '@cupboard/shared/paging';

import { listingLimits } from '../../client/listings.ts';
import { type CallOptions, procedureDeadline } from '../../client/orpc.ts';
import { type AccessKeyClient } from '../access-key.ts';

import { pullRequestCacheName } from './convention.ts';
import { isDeepEqual } from './deep-equal.ts';
import { type GithubHook } from './webhook-api.ts';

/**
The tenant procedures that the webhook steps of `github setup` and
`github check` call.
*/
export interface GithubWebhookTenantClient {
	readonly accessKeys: Pick<AccessKeyClient, 'list' | 'create'>;
	readonly githubWebhooks: {
		configure(
			input: GithubWebhookConfigureInput
		): Promise<GithubWebhookConfiguration>;
		readonly deliveries: {
			list(
				input: GithubWebhookDeliveryListInput,
				options?: CallOptions
			): Promise<GithubWebhookDeliveryListResponse>;
		};
	};
}

/**
The grant template of the webhook key that setup creates for a repository:
`cache:close` on `gh-<repository id>-pr-<number>`, where the number is the
signed pull request number of a delivery.
*/
export function pullRequestCloseTemplate(
	repositoryId: number
): WebhookGrantTemplate {
	return webhookGrantTemplateSchema.parse({
		type: 'cupboard_cache',
		actions: ['cache:close'],
		resources: {
			cache: {
				kind: 'named',
				equalsTemplate: pullRequestCacheName(repositoryId, '{pr}'),
				substitutions: {
					pr: {
						claim: 'pull_request_number',
						capture: { pattern: '^(?<pr>[1-9][0-9]*)$', group: 'pr' }
					}
				},
				validate: 'cacheName'
			}
		}
	});
}

/**
Lists the tenant's webhook keys, following every page of `accessKeys.list`.
*/
export async function listWebhookKeys(
	client: Pick<GithubWebhookTenantClient, 'accessKeys'>
): Promise<WebhookAccessKeySummary[]> {
	return collectProgressively(
		await cursorPages<WebhookAccessKeySummary, AccessKeyId>(
			async (cursor, signal) => {
				const page = await client.accessKeys.list(
					{ ...(cursor !== undefined && { cursor }) },
					{ signal }
				);

				return {
					items: page.accessKeys.flatMap((key) => ('kind' in key ? [key] : [])),
					next: page.cursor
				};
			},
			procedureDeadline('accessKeys.list', tenantContract.accessKeys.list)
		),
		listingLimits('The access key listing')
	);
}

function isSetupTemplate(
	key: WebhookAccessKeySummary,
	repositoryId: number
): boolean {
	return isDeepEqual(key.grantTemplates, [
		pullRequestCloseTemplate(repositoryId)
	]);
}

function oldestFirst(
	keys: readonly WebhookAccessKeySummary[]
): WebhookAccessKeySummary[] {
	return keys.toSorted(
		(left, right) =>
			left.createdAt.localeCompare(right.createdAt) ||
			left.id.localeCompare(right.id)
	);
}

/**
Returns the oldest webhook key that acts for the repository and has only
{@link pullRequestCloseTemplate} as its template. Setup creates one such key
for each repository, so there is normally exactly one.

A caller with grants on one cache can create a webhook key with any
repository as its actor, so the actor alone does not identify the key that
setup created.
*/
export function repositoryWebhookKey(
	keys: readonly WebhookAccessKeySummary[],
	repositoryId: number
): WebhookAccessKeySummary | undefined {
	return oldestFirst(
		keys.filter(
			(key) =>
				key.actor.repositoryId === String(repositoryId) &&
				isSetupTemplate(key, repositoryId)
		)
	).at(0);
}

/**
Returns the webhook keys that act for the repository but have other
templates, oldest first. Setup and `github check` ignore them.
*/
export function ignoredWebhookKeys(
	keys: readonly WebhookAccessKeySummary[],
	repositoryId: number
): WebhookAccessKeySummary[] {
	return oldestFirst(
		keys.filter(
			(key) =>
				key.actor.repositoryId === String(repositoryId) &&
				!isSetupTemplate(key, repositoryId)
		)
	);
}

/**
Lists the delivery log newest first, following every page. With
`repositoryId`, it lists only that repository's deliveries.
*/
export async function listWebhookDeliveries(
	client: Pick<GithubWebhookTenantClient, 'githubWebhooks'>,
	{ repositoryId }: { readonly repositoryId?: number } = {}
): Promise<GithubWebhookDelivery[]> {
	return collectProgressively(
		await cursorPages<GithubWebhookDelivery, string>(
			async (cursor, signal) => {
				const page = await client.githubWebhooks.deliveries.list(
					{
						...(repositoryId !== undefined && {
							repositoryId: String(repositoryId)
						}),
						...(cursor !== undefined && { cursor })
					},
					{ signal }
				);

				return { items: page.deliveries, next: page.cursor };
			},
			procedureDeadline(
				'githubWebhooks.deliveries.list',
				tenantContract.githubWebhooks.deliveries.list
			)
		),
		listingLimits('The webhook delivery listing')
	);
}

/**
The tenant's webhook route: hook URLs have the form
`<origin>/github/webhooks/<tenant>/<key id>/<secret version>`.
*/
export class GithubWebhookRoute {
	/**
	The route of a tenant URL such as `https://cupboard.example.workers.dev/t/acme`.
	The server builds hook URLs from the tenant's audience, which can have
	another origin, so prefer {@link GithubWebhookRoute.ofHookUrl} with a
	webhook key's `hookUrl` when one is available.
	*/
	static ofTenantUrl(tenantUrl: URL): GithubWebhookRoute {
		const tenant = tenantUrl.pathname
			.split('/')
			.findLast((part) => part !== '');

		return new GithubWebhookRoute(
			tenantUrl.origin,
			decodeURIComponent(tenant ?? '')
		);
	}

	static ofHookUrl(url: string): GithubWebhookRoute | undefined {
		const parsed = parseHookUrl(url);

		return parsed === undefined
			? undefined
			: new GithubWebhookRoute(parsed.origin, parsed.tenant);
	}
	public readonly origin: string;
	public readonly tenant: string;

	constructor(origin: string, tenant: string) {
		this.origin = origin;
		this.tenant = tenant;
	}

	/**
	The key id in a hook URL of this route, or undefined for any other URL.
	*/
	keyIdOf(url: string | undefined): AccessKeyId | undefined {
		if (url === undefined) {
			return undefined;
		}

		const parsed = parseHookUrl(url);

		if (parsed?.origin !== this.origin || parsed.tenant !== this.tenant) {
			return undefined;
		}

		return parsed.keyId;
	}
}

interface ParsedHookUrl {
	readonly origin: string;
	readonly tenant: string;
	readonly keyId: AccessKeyId;
}

function parseHookUrl(value: string): ParsedHookUrl | undefined {
	if (!URL.canParse(value)) {
		return undefined;
	}

	const url = new URL(value);
	const match = /^\/github\/webhooks\/([^/]+)\/([^/]+)\/[1-9][0-9]*$/u.exec(
		url.pathname
	);
	const keyId = accessKeyIdSchema.safeParse(match?.[2]);

	if (match?.[1] === undefined || !keyId.success) {
		return undefined;
	}

	return {
		origin: url.origin,
		tenant: decodeURIComponent(match[1]),
		keyId: keyId.data
	};
}

/**
How a hook relates to a webhook key: it has the key's current URL, the URL
of an earlier secret version of the key, or the URL of a key that no longer
exists.
*/
export type HookMatch =
	| { readonly kind: 'current'; readonly hook: GithubHook }
	| { readonly kind: 'earlier-version'; readonly hook: GithubHook }
	| {
			readonly kind: 'orphaned';
			readonly hook: GithubHook;
			readonly keyId: AccessKeyId;
	  };

/**
The hooks of the route whose key no longer exists. Their deliveries fail
because the tenant refuses a key that it does not have.
*/
export function orphanedHooks(
	hooks: readonly GithubHook[],
	route: GithubWebhookRoute,
	keys: readonly WebhookAccessKeySummary[]
): Extract<HookMatch, { kind: 'orphaned' }>[] {
	const keyIds = new Set<string>(keys.map((key) => key.id));

	return hooks.flatMap((hook) => {
		const keyId = route.keyIdOf(hook.config.url);

		if (keyId === undefined || keyIds.has(keyId)) {
			return [];
		}

		const orphaned: Extract<HookMatch, { kind: 'orphaned' }> = {
			kind: 'orphaned',
			hook,
			keyId
		};

		return orphaned;
	});
}

/**
Finds the hook that setup updates for `key`, whose current URL is `hookUrl`:
the hook with the current URL, then a hook with an earlier version of the
key's URL, then the first orphaned hook of the same route.
*/
export function hookForKey(
	hooks: readonly GithubHook[],
	hookUrl: string,
	key: Pick<WebhookAccessKeySummary, 'id'>,
	keys: readonly WebhookAccessKeySummary[]
): HookMatch | undefined {
	const current = hooks.find((hook) => hook.config.url === hookUrl);

	if (current !== undefined) {
		return { kind: 'current', hook: current };
	}

	const route = GithubWebhookRoute.ofHookUrl(hookUrl);

	if (route === undefined) {
		return undefined;
	}

	const earlier = hooks.find(
		(hook) => route.keyIdOf(hook.config.url) === key.id
	);

	if (earlier !== undefined) {
		return { kind: 'earlier-version', hook: earlier };
	}

	return orphanedHooks(hooks, route, keys).at(0);
}
