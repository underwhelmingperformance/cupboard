import { StatusCodes } from 'http-status-codes';

import {
	githubWebhookConfigurationSchema,
	githubWebhookConfigureInputSchema,
	githubWebhookDeliveryListInputSchema,
	githubWebhookDeliveryListResponseSchema
} from '../github-webhooks.ts';

import { baseProcedure } from './base.ts';

/**
The tenant's GitHub webhook procedures. `configure` reveals a hook's secret,
so it needs `github-webhook:configure`, which only the wildcard grant
covers.
*/
export const githubWebhooksContract = {
	deliveries: {
		list: baseProcedure
			.meta({
				requires: 'webhook-delivery:list',
				replaySafety: 'replay-safe',
				workBound: 'size'
			})
			.route({ method: 'GET', path: '/github/webhook-deliveries' })
			.input(githubWebhookDeliveryListInputSchema)
			.output(githubWebhookDeliveryListResponseSchema)
	},

	configure: baseProcedure
		.meta({
			requires: 'github-webhook:configure',
			workBound: 'time'
		})
		.route({ method: 'POST', path: '/github/webhook-keys/{id}/configure' })
		.input(githubWebhookConfigureInputSchema)
		.errors({
			GITHUB_WEBHOOK_KEY_NOT_FOUND: { status: StatusCodes.NOT_FOUND },
			GITHUB_WEBHOOK_SECRET_UNAVAILABLE: {
				status: StatusCodes.SERVICE_UNAVAILABLE
			}
		})
		.output(githubWebhookConfigurationSchema)
};
