import { capturingReporter } from '@cupboard/cli-ui/testing';
import {
	type GithubWebhookDelivery,
	githubWebhookDeliverySchema
} from '@cupboard/protocol/github-webhooks';
import { type Reporter, type ResultPayload } from '@cupboard/reporter';
import { describe, expect, it } from 'vitest';
import { type z } from 'zod';

import { type RepositoryIdentity } from '../oidc-trust/github.ts';

import { runGithubDeliveries } from './deliveries.ts';
import { FakeWebhookTenant, keyId } from './webhook.test-support.ts';

const identity: RepositoryIdentity = {
	repositoryId: 1234,
	repositoryOwnerId: 5678,
	fullName: 'acme/app',
	defaultBranch: 'main'
};

function delivery(
	fields: Partial<z.input<typeof githubWebhookDeliverySchema>>
): GithubWebhookDelivery {
	return githubWebhookDeliverySchema.parse({
		payloadSha256: 'a'.repeat(64),
		deliveryId: '72d3162e-cc78-11e3-81ab-4c9367dc0958',
		accessKeyId: keyId,
		event: 'pull_request',
		repositoryId: '1234',
		repositoryFullName: 'acme/app',
		receivedAt: '2026-12-01T14:03:11.000Z',
		processedAt: '2026-12-01T14:03:12.000Z',
		attempts: 1,
		keySlot: 'A',
		outcome: 'closed',
		correlation: {},
		...fields
	});
}

const deliveries = [
	delivery({
		pullRequest: 7,
		merged: true,
		cacheName: 'gh-1234-pr-7'
	}),
	delivery({
		receivedAt: '2026-12-01T09:40:52.000Z',
		pullRequest: 5,
		merged: false,
		outcome: 'superseded',
		cacheName: 'gh-1234-pr-5',
		keySlot: 'B'
	}),
	delivery({
		event: 'meta',
		repositoryId: '99',
		repositoryFullName: undefined,
		receivedAt: '2026-11-30T08:00:00.000Z',
		outcome: 'key-deleted'
	})
];

function recordingReporter(): {
	reporter: Reporter;
	results: ResultPayload[];
	stdout: string[];
} {
	const results: ResultPayload[] = [];
	const stdout: string[] = [];

	return {
		reporter: {
			...capturingReporter([]),
			result: (payload) => {
				results.push(payload);
			},
			data: (text) => {
				stdout.push(text);
			}
		},
		results,
		stdout
	};
}

describe('runGithubDeliveries', () => {
	it('lists every delivery as a table, newest first', async () => {
		const { reporter, results, stdout } = recordingReporter();

		await runGithubDeliveries(
			{},
			reporter,
			new FakeWebhookTenant([], deliveries)
		);

		expect({
			results: results.map((result) => ({
				kind: result.kind,
				title: result.title,
				data: result.data,
				table: result.table?.lines()
			})),
			stdout
		}).toStrictEqual({
			results: [
				{
					kind: 'github-webhook-deliveries',
					title: 'GitHub webhook deliveries',
					data: { deliveries },
					table: [
						'Received              Repository  PR  Closed        Outcome      Cache         Key slot',
						'2026-12-01 14:03 UTC  acme/app    7   merged        closed       gh-1234-pr-7  A',
						'2026-12-01 09:40 UTC  acme/app    5   not merged    superseded   gh-1234-pr-5  B',
						'2026-11-30 08:00 UTC  99          -   hook deleted  key-deleted  -             A'
					]
				}
			],
			stdout: []
		});
	});

	it('prints the deliveries of one repository as JSON', async () => {
		const { reporter, results, stdout } = recordingReporter();
		const lookups: string[] = [];

		await runGithubDeliveries(
			{ repo: 'acme/app', json: true },
			reporter,
			new FakeWebhookTenant([], deliveries),
			{
				lookupRepository: (repository) => {
					lookups.push(repository);

					return Promise.resolve(identity);
				}
			}
		);

		expect({ results, stdout, lookups }).toStrictEqual({
			results: [],
			stdout: [JSON.stringify(deliveries.slice(0, 2))],
			lookups: ['acme/app']
		});
	});
});
