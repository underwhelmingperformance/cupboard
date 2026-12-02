import { cacheNameSchema } from '@cupboard/nix-store/scalars';
import { z } from 'zod';

import {
	accessKeyIdSchema,
	githubWebhookKeySlotSchema
} from './access-keys.ts';
import { isoTimestampSchema } from './scalars.ts';

const decimalIdSchema = z.string().regex(/^[1-9][0-9]{0,15}$/u);

/**
What the tenant did with a verified delivery:

- `closed`: the delivery closed the pull request's cache.
- `already-closed`: the cache was already closed, so nothing changed.
- `cache-absent`: no live cache has the pull request's name.
- `superseded`: the cache was created, or a root of it was written, after
  the pull request closed, so the delivery is stale.
- `key-absent`: no webhook key has the id in the URL. Deleting a key, or
  revoking the session above it, removes it.
- `version-stale`: the URL's secret version is older than the key's.
- `repository-mismatch`: the signed repository is not the key's.
- `grant-refused`: the key's templates do not permit closing the cache.
- `rule-refused`: no enabled trust rule still allows the key's creator to
  close the cache.
- `key-deleted`: GitHub reported that the hook was deleted, so the tenant
  deleted the key.
- `hook-mismatch`: GitHub reported the deletion of a hook other than the
  key's, so the tenant kept the key.
- `failed`: processing failed on its last attempt.
*/
export const githubWebhookDeliveryOutcomeSchema = z.enum([
	'closed',
	'already-closed',
	'cache-absent',
	'superseded',
	'key-absent',
	'version-stale',
	'repository-mismatch',
	'grant-refused',
	'rule-refused',
	'key-deleted',
	'hook-mismatch',
	'failed'
]);
export type GithubWebhookDeliveryOutcome = z.output<
	typeof githubWebhookDeliveryOutcomeSchema
>;

/**
The request that received a delivery, so its telemetry can be found from the
delivery log.
*/
export const githubWebhookCorrelationSchema = z.strictObject({
	requestId: z.string().max(128).optional(),
	cfRay: z.string().max(128).optional(),
	traceId: z
		.string()
		.regex(/^[0-9a-f]{32}$/u)
		.optional(),
	spanId: z
		.string()
		.regex(/^[0-9a-f]{16}$/u)
		.optional()
});

/**
One processed delivery. An entry is identified by the SHA-256 of the body and
the webhook key. A redelivery of the same body to the same key replaces the
entry unless the entry closed a cache or deleted the key. `deliveryId` and
`hookId` come from GitHub's unsigned headers.
*/
export const githubWebhookDeliverySchema = z.strictObject({
	payloadSha256: z.string().regex(/^[0-9a-f]{64}$/u),
	deliveryId: z.guid(),
	hookId: decimalIdSchema.optional(),
	accessKeyId: accessKeyIdSchema,
	event: z.enum(['pull_request', 'meta']),
	repositoryId: decimalIdSchema,
	repositoryFullName: z.string().min(1).max(256).optional(),
	pullRequest: z.number().int().positive().optional(),
	merged: z.boolean().optional(),
	closedAt: isoTimestampSchema.optional(),
	receivedAt: isoTimestampSchema,
	processedAt: isoTimestampSchema,
	attempts: z.number().int().positive(),
	keySlot: githubWebhookKeySlotSchema,
	outcome: githubWebhookDeliveryOutcomeSchema,
	cacheName: cacheNameSchema.optional(),
	detail: z.string().max(4096).optional(),
	correlation: githubWebhookCorrelationSchema
});
export type GithubWebhookDelivery = z.output<
	typeof githubWebhookDeliverySchema
>;

export const githubWebhookDeliveryPageSize = 100;

/**
A page of deliveries, newest first. Pass `cursor` from the previous page to
continue it.
*/
export const githubWebhookDeliveryListInputSchema = z
	.strictObject({
		repositoryId: decimalIdSchema.optional(),
		cursor: z
			.string()
			.regex(
				/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\|[0-9a-f]{64}\|[0-9a-f-]{36}$/u
			)
			.optional(),
		limit: z.number().int().min(1).max(githubWebhookDeliveryPageSize).optional()
	})
	.default({});
export type GithubWebhookDeliveryListInput = z.output<
	typeof githubWebhookDeliveryListInputSchema
>;

export const githubWebhookDeliveryListResponseSchema = z.strictObject({
	deliveries: z.array(githubWebhookDeliverySchema),
	cursor: z.string().min(1).optional()
});
export type GithubWebhookDeliveryListResponse = z.output<
	typeof githubWebhookDeliveryListResponseSchema
>;

/**
Asks for a webhook key's hook URL and secret. `rotate` moves the key to its
next secret version first, so the previous URL and secret stop verifying.
`hookId` records the id that GitHub assigned to the hook.
*/
export const githubWebhookConfigureInputSchema = z.strictObject({
	id: accessKeyIdSchema,
	rotate: z.boolean().optional(),
	hookId: decimalIdSchema.optional()
});
export type GithubWebhookConfigureInput = z.output<
	typeof githubWebhookConfigureInputSchema
>;

/**
A hook's URL and secret. The secret is derived from the current deployment
key slot, so a re-run after the operator rotates the deployment key returns
a new secret for the same URL.
*/
export const githubWebhookConfigurationSchema = z.strictObject({
	url: z.url(),
	secret: z.string().regex(/^[0-9a-f]{64}$/u),
	keySlot: githubWebhookKeySlotSchema,
	secretVersion: z.number().int().positive()
});
export type GithubWebhookConfiguration = z.output<
	typeof githubWebhookConfigurationSchema
>;
