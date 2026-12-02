import { tenantIdSchema } from '@cupboard/nix-store/scalars';
import {
	accessKeyIdSchema,
	githubWebhookKeySlotSchema
} from '@cupboard/protocol/access-keys';
import { isoTimestampSchema } from '@cupboard/protocol/scalars';
import { z } from 'zod';

import { requestCorrelationSchema } from '../observability/correlation.ts';

const decimalIdSchema = z.string().regex(/^[1-9][0-9]{0,15}$/u);
const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/u);

/**
Ties the processing of a delivery to the request that received it: the
request's correlation fields and the trace and span of the request's root
span. Workers tracing has no links between spans, so the consumer records
these fields as attributes.
*/
export const deliveryCorrelationSchema = requestCorrelationSchema
	.pick({ requestId: true, cfRay: true })
	.extend({
		traceId: z
			.string()
			.regex(/^[0-9a-f]{32}$/u)
			.optional(),
		spanId: z
			.string()
			.regex(/^[0-9a-f]{16}$/u)
			.optional()
	});
export type DeliveryCorrelation = z.infer<typeof deliveryCorrelationSchema>;

const deliveryFields = {
	tenant: tenantIdSchema,
	accessKeyId: accessKeyIdSchema,
	secretVersion: z.number().int().positive(),
	repositoryId: decimalIdSchema,
	deliveryId: z.guid(),
	hookId: decimalIdSchema.optional(),
	payloadSha256: sha256HexSchema,
	keySlot: githubWebhookKeySlotSchema,
	receivedAt: isoTimestampSchema,
	correlation: deliveryCorrelationSchema
};

/**
The queue message for a verified `pull_request` delivery with action
`closed`. The handler enqueues the parts of the signed body that processing
needs, never the body itself, with the webhook key and secret version from
the URL. The GitHub headers are not signed, so `deliveryId` and `hookId` are
recorded for display and correlation only.
*/
export const githubPullRequestClosedMessageSchema = z.strictObject({
	kind: z.literal('github-pull-request-closed'),
	...deliveryFields,
	repositoryOwnerId: decimalIdSchema,
	repositoryFullName: z.string().min(1).max(256),
	pullRequest: z.number().int().positive(),
	merged: z.boolean(),
	closedAt: isoTimestampSchema
});
export type GithubPullRequestClosedMessage = z.infer<
	typeof githubPullRequestClosedMessageSchema
>;

/**
The queue message for a verified `meta` delivery with action `deleted`:
GitHub reports that the hook was deleted, so the tenant deletes its key.
*/
export const githubHookDeletedMessageSchema = z.strictObject({
	kind: z.literal('github-hook-deleted'),
	...deliveryFields,
	// The deleted hook's id, from the signed body.
	hookId: decimalIdSchema
});
export type GithubHookDeletedMessage = z.infer<
	typeof githubHookDeletedMessageSchema
>;

export type GithubWebhookMessage =
	GithubPullRequestClosedMessage | GithubHookDeletedMessage;
