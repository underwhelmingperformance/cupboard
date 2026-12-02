import { type GithubWebhookDelivery } from '@cupboard/protocol/github-webhooks';
import {
	formatTimestamp,
	type Reporter,
	type ResultColumn,
	ResultTable
} from '@cupboard/reporter';

import { lookupRepository } from '../oidc-trust/github.ts';

import {
	type GithubWebhookTenantClient,
	listWebhookDeliveries
} from './webhook.ts';

export interface GithubDeliveriesOptions {
	readonly repo?: string;
	readonly json?: boolean;
}

export interface GithubDeliveriesDependencies {
	readonly lookupRepository?: typeof lookupRepository;
	readonly signal?: AbortSignal;
}

type DeliveryColumn =
	| 'received'
	| 'repository'
	| 'pullRequest'
	| 'closed'
	| 'outcome'
	| 'cache'
	| 'keySlot';

const deliveryColumns: readonly ResultColumn<DeliveryColumn>[] = [
	{ key: 'received', label: 'Received' },
	{ key: 'repository', label: 'Repository' },
	{ key: 'pullRequest', label: 'PR' },
	{ key: 'closed', label: 'Closed' },
	{ key: 'outcome', label: 'Outcome' },
	{ key: 'cache', label: 'Cache' },
	{ key: 'keySlot', label: 'Key slot' }
];

const absent = '-';

function closure(delivery: GithubWebhookDelivery): string {
	if (delivery.event === 'meta') {
		return 'hook deleted';
	}

	if (delivery.merged === undefined) {
		return absent;
	}

	return delivery.merged ? 'merged' : 'not merged';
}

function deliveryRow(
	delivery: GithubWebhookDelivery
): Record<DeliveryColumn, string> {
	return {
		received: formatTimestamp(delivery.receivedAt),
		repository: delivery.repositoryFullName ?? delivery.repositoryId,
		pullRequest:
			delivery.pullRequest === undefined
				? absent
				: String(delivery.pullRequest),
		closed: closure(delivery),
		outcome: delivery.outcome,
		cache: delivery.cacheName ?? absent,
		keySlot: delivery.keySlot
	};
}

/**
Lists the tenant's webhook delivery log, newest first, following every
page. `repo` limits the listing to one repository, and the command reads
that repository's id from GitHub. With `json`, the command writes the
deliveries to standard output as a JSON array.

The key slot is the slot of the deployment key that verified the delivery.
*/
export async function runGithubDeliveries(
	options: GithubDeliveriesOptions,
	reporter: Reporter,
	client: Pick<GithubWebhookTenantClient, 'githubWebhooks'>,
	dependencies: GithubDeliveriesDependencies = {}
): Promise<void> {
	const { repo } = options;
	const lookupOptions =
		dependencies.signal === undefined ? {} : { signal: dependencies.signal };
	const identity =
		repo === undefined
			? undefined
			: await reporter.phase('Reading repository identity from GitHub', () =>
					(dependencies.lookupRepository ?? lookupRepository)(
						repo,
						lookupOptions
					)
				);
	const deliveries = await reporter.phase(
		'Reading the webhook delivery log',
		() =>
			listWebhookDeliveries(client, {
				...(identity !== undefined && { repositoryId: identity.repositoryId })
			})
	);

	if (options.json === true) {
		reporter.data(JSON.stringify(deliveries));
		return;
	}

	reporter.result({
		kind: 'github-webhook-deliveries',
		title: 'GitHub webhook deliveries',
		data: { deliveries },
		rows: [],
		...(deliveries.length > 0 && {
			table: ResultTable.of(
				deliveryColumns,
				deliveries.map((delivery) => deliveryRow(delivery))
			)
		}),
		empty: 'No webhook deliveries.'
	});
}
