import { tenantIdSchema } from '@cupboard/nix-store/scalars';
import { githubWebhookKeySlotSchema } from '@cupboard/protocol/access-keys';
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

/**
The queue message for a verified `pull_request` delivery with action
`closed`. The handler enqueues the parts of the signed body that processing
needs, never the body itself. The GitHub headers are not signed, so
`deliveryId` and `hookId` are recorded for display and correlation only.
*/
export const githubPullRequestClosedMessageSchema = z.strictObject({
	kind: z.literal('github-pull-request-closed'),
	tenant: tenantIdSchema,
	repositoryId: decimalIdSchema,
	repositoryOwnerId: decimalIdSchema,
	repositoryFullName: z.string().min(1).max(256),
	pullRequest: z.number().int().positive(),
	merged: z.boolean(),
	closedAt: isoTimestampSchema,
	deliveryId: z.guid(),
	hookId: decimalIdSchema.optional(),
	payloadSha256: sha256HexSchema,
	keySlot: githubWebhookKeySlotSchema,
	receivedAt: isoTimestampSchema,
	correlation: deliveryCorrelationSchema
});
export type GithubPullRequestClosedMessage = z.infer<
	typeof githubPullRequestClosedMessageSchema
>;
