import { type Logger } from '@cupboard/logger';
import { type CacheName, cacheNameSchema } from '@cupboard/nix-store/scalars';
import {
	type AccessKeyStatus,
	type WebhookKeyState
} from '@cupboard/protocol/access-keys';
import { type AuthorizationDetail } from '@cupboard/protocol/grants';

import * as schema from '../db/schema.ts';
import { StoredOidcTrustInvalidError } from '../errors.ts';
import { currentGithubWebhookKey } from '../github/webhook-keys.ts';

import { type StoredWebhookKey } from './access-key-store.ts';
import { type ServerContext } from './context.ts';
import { type OidcTrustService } from './oidc-trust-service.ts';

/**
The cache of a pull request in a repository, which a webhook key's
deliveries close: `gh-<repository id>-pr-<number>`.
*/
export function pullRequestCacheName(
	repositoryId: string,
	pullRequest: number
): CacheName {
	return cacheNameSchema.parse(`gh-${repositoryId}-pr-${String(pullRequest)}`);
}

/**
The grant that a delivery for a pull request needs: `cache:close` on the
pull request's cache.
*/
export function pullRequestCloseGrant(
	repositoryId: string,
	pullRequest: number
): AuthorizationDetail {
	return {
		type: 'cupboard_cache',
		actions: ['cache:close'],
		cache: {
			kind: 'named',
			name: pullRequestCacheName(repositoryId, pullRequest)
		}
	};
}

/**
Computes the state of webhook keys for one listing or delivery. The trust
service keeps the parsed rules while their revision stays the same, so each
key costs the same rows to check.
*/
export class WebhookKeyStates {
	// The tenant URL's origin, read once for each instance.
	private origin: string | undefined;
	readonly #context: ServerContext;
	readonly #oidcTrust: OidcTrustService;
	readonly #logger: Logger;

	constructor(
		context: ServerContext,
		oidcTrust: OidcTrustService,
		logger: Logger
	) {
		this.#context = context;
		this.#oidcTrust = oidcTrust;
		this.#logger = logger;
	}

	private tenantOrigin(): string {
		if (this.origin !== undefined) {
			return this.origin;
		}

		const identity = this.#context.db
			.select({ audience: schema.tenantIdentity.audience })
			.from(schema.tenantIdentity)
			.get();
		this.origin = new URL(identity?.audience ?? '').origin;

		return this.origin;
	}

	/**
	Whether an enabled trust rule grants `grant` to the identity at the root of
	the key's lineage. Every delivery checks its grant this way.
	*/
	chainStatus(
		key: StoredWebhookKey,
		grant: AuthorizationDetail
	): AccessKeyStatus {
		try {
			const selection = this.#oidcTrust.currentSelection(
				this.#logger,
				key.rootIdentity,
				[grant]
			);

			switch (selection.outcome) {
				case 'selected': {
					return 'valid';
				}
				case 'identity-unmatched': {
					return 'identity-not-allowed';
				}
				case 'authority-unmatched': {
					return 'grants-not-covered';
				}
				case 'ambiguous': {
					return 'rules-ambiguous';
				}
				default: {
					const unknown: never = selection;

					throw new Error(
						`unknown OIDC trust selection outcome: ${JSON.stringify(unknown)}`
					);
				}
			}
		} catch (error) {
			if (error instanceof StoredOidcTrustInvalidError) {
				return 'rule-unreadable';
			}

			throw error;
		}
	}

	/**
	The key's status for the grant to close the cache of pull request 1, the
	hook URL for its current secret version, and the current deployment key
	slot.
	*/
	describe(key: StoredWebhookKey): WebhookKeyState {
		const tenant = this.#context.requireTenant();
		const slot = currentGithubWebhookKey(this.#context.env)?.slot;

		return {
			status: this.chainStatus(
				key,
				pullRequestCloseGrant(key.actor.repositoryId, 1)
			),
			hookUrl: `${this.tenantOrigin()}/github/webhooks/${tenant}/${key.id}/${String(key.secretVersion)}`,
			...(slot !== undefined && { keySlot: slot })
		};
	}
}
