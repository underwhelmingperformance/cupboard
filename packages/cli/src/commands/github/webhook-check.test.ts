import { type CliUi } from '@cupboard/cli-ui';
import { capturingReporter, fakeCliUi } from '@cupboard/cli-ui/testing';
import { cacheNameSchema } from '@cupboard/nix-store/scalars';
import {
	type GithubWebhookKeySlot,
	type WebhookAccessKeySummary
} from '@cupboard/protocol/access-keys';
import {
	type GithubWebhookDelivery,
	githubWebhookDeliverySchema
} from '@cupboard/protocol/github-webhooks';
import { type ResultRow } from '@cupboard/reporter';
import { ORPCError } from '@orpc/client';
import { StatusCodes } from 'http-status-codes';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type z } from 'zod';

import { parseWorkerUrl } from '../../client/transport.ts';
import {
	GithubCheckFailedError,
	GithubCheckIncompleteError,
	GithubHookNotFoundError,
	GithubWebhookPermissionError
} from '../../errors.ts';
import { type RepositoryIdentity } from '../oidc-trust/github.ts';

import {
	type DiscoveredPublishingJob,
	type UnverifiedPublishingJob
} from './discovery.ts';
import { type CheckFinding } from './finding.ts';
import {
	FakeWebhookTenant,
	hookUrl,
	keyId,
	otherKeyId,
	plantedWebhookKey,
	type StubDelivery,
	StubGithub,
	type StubHook,
	stubHookBody,
	webhookKey
} from './webhook.test-support.ts';
import { type GithubHooksApi } from './webhook-api.ts';
import {
	checkGithubWebhook,
	GithubWebhookFinding,
	GithubWebhookUnverifiedFinding,
	inspectGithubWebhook,
	isWebhookRepairOffered,
	OrphanedWebhookFinding,
	WebhookDeliveryLogFinding,
	WebhookKeyMissingFinding,
	WebhookKeyStatusFinding,
	withWebhookFindings
} from './webhook-check.ts';
import {
	type PinnedReleaseSupport,
	pullRequestCacheRelease
} from './webhook-setup.ts';

const url = parseWorkerUrl('https://cupboard.example.workers.dev/t/acme');
const identity: RepositoryIdentity = {
	repositoryId: 1234,
	repositoryOwnerId: 5678,
	fullName: 'acme/app',
	defaultBranch: 'main'
};
const keyWithHook = webhookKey({
	actor: {
		kind: 'github-repository-webhook',
		repositoryId: '1234',
		hookId: '7'
	}
});

function hook(fields: Partial<StubHook> = {}): StubHook {
	return { id: 7, name: 'web', ...stubHookBody(1), ...fields };
}

function githubDelivery(
	fields: Partial<Omit<StubDelivery, 'id'>> = {}
): Omit<StubDelivery, 'id'> {
	return {
		guid: 'guid-1',
		delivered_at: '2026-03-01T12:00:00Z',
		redelivery: false,
		status_code: StatusCodes.ACCEPTED,
		event: 'pull_request',
		action: 'closed',
		...fields
	};
}

function logEntry(
	fields: Partial<z.input<typeof githubWebhookDeliverySchema>> = {}
): GithubWebhookDelivery {
	return githubWebhookDeliverySchema.parse({
		payloadSha256: 'a'.repeat(64),
		deliveryId: '72d3162e-cc78-11e3-81ab-4c9367dc0958',
		accessKeyId: keyId,
		event: 'pull_request',
		repositoryId: '1234',
		repositoryFullName: 'acme/app',
		pullRequest: 7,
		merged: true,
		receivedAt: '2026-03-01T12:00:00.000Z',
		processedAt: '2026-03-01T12:00:01.000Z',
		attempts: 1,
		keySlot: 'A',
		outcome: 'closed',
		cacheName: 'gh-1234-pr-7',
		correlation: {},
		...fields
	});
}

interface Scenario {
	readonly name: string;
	readonly keys?: WebhookAccessKeySummary[];
	readonly hooks?: StubHook[];
	readonly deliveries?: Omit<StubDelivery, 'id'>[];
	readonly log?: GithubWebhookDelivery[];
	readonly slot?: GithubWebhookKeySlot;
	readonly token?: string;
	readonly refused?: 'accessKeys' | 'deliveries';
	readonly rows: ResultRow[];
}

function refusal(): Promise<never> {
	return Promise.reject(
		new ORPCError('FORBIDDEN', { status: StatusCodes.FORBIDDEN })
	);
}

const webhookKeyUnverified = {
	label: 'webhook key',
	value:
		'unverified: the tenant shows the webhook keys that setup creates, and the delivery log, only to a caller with the wildcard grant; run the check as a tenant administrator with the wildcard grant'
};

const keyOk = {
	label: 'webhook key',
	value: `ok: ${keyId}; the trust rules allow the key's grant`
};
const hookOk = { label: 'GitHub webhook', value: 'ok: hook 7' };
const deliveriesOk = {
	label: 'GitHub webhook deliveries',
	value: 'ok: the latest delivery received HTTP 202'
};
const logOk = {
	label: 'webhook delivery log',
	value: 'ok: latest PR 7 closed'
};

describe('inspectGithubWebhook', () => {
	let github: StubGithub;

	beforeEach(async () => {
		vi.stubEnv('GH_TOKEN', 'github-token');
		github = await StubGithub.start();
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await github.close();
	});

	it.each<Scenario>([
		{
			name: 'a configured webhook',
			rows: [keyOk, hookOk, deliveriesOk, logOk]
		},
		{
			name: 'an older key with another template beside the key that setup created',
			keys: [plantedWebhookKey, keyWithHook],
			rows: [
				keyOk,
				{
					label: 'ignored webhook key',
					value: `warning: ${otherKeyId} acts for the repository, but its grant templates differ from the template that setup creates, so setup and this check ignore it; delete it with cupboard access-key delete if nothing uses it`
				},
				hookOk,
				deliveriesOk,
				logOk
			]
		},
		{
			name: 'only a key with another template',
			keys: [plantedWebhookKey],
			hooks: [],
			log: [],
			rows: [
				{
					label: 'webhook key',
					value:
						'failed: the repository has no webhook key; run cupboard github setup'
				},
				{
					label: 'ignored webhook key',
					value: `warning: ${otherKeyId} acts for the repository, but its grant templates differ from the template that setup creates, so setup and this check ignore it; delete it with cupboard access-key delete if nothing uses it`
				},
				{
					label: 'webhook delivery log',
					value: 'ok: the tenant has received no deliveries for the repository'
				}
			]
		},
		{
			name: 'a missing hook',
			hooks: [],
			rows: [
				keyOk,
				{
					label: 'GitHub webhook',
					value:
						"failed: the repository has no hook with the webhook key's URL; run cupboard github setup"
				},
				logOk
			]
		},
		{
			name: 'a delivery that the tenant refused with 403',
			deliveries: [githubDelivery({ status_code: StatusCodes.FORBIDDEN })],
			rows: [
				keyOk,
				hookOk,
				{
					label: 'GitHub webhook deliveries',
					value:
						"failed: the latest delivery received HTTP 403, so the hook's secret does not match or is missing; run cupboard github setup"
				},
				logOk
			]
		},
		{
			name: 'an orphaned hook beside the current hook',
			hooks: [hook(), hook({ id: 8, config: { url: hookUrl(otherKeyId, 2) } })],
			rows: [
				keyOk,
				{
					label: 'orphaned webhook',
					value: `failed: hook 8 uses webhook key ${otherKeyId}, which no longer exists, so the tenant refuses its deliveries; delete the hook in GitHub, because cupboard github setup updates a different hook of the repository`
				},
				hookOk,
				deliveriesOk,
				logOk
			]
		},
		{
			name: 'an orphaned hook after its key was deleted',
			keys: [],
			hooks: [hook({ id: 8, config: { url: hookUrl(otherKeyId, 2) } })],
			log: [],
			rows: [
				{
					label: 'webhook key',
					value:
						'failed: the repository has no webhook key; run cupboard github setup'
				},
				{
					label: 'orphaned webhook',
					value: `failed: hook 8 uses webhook key ${otherKeyId}, which no longer exists, so the tenant refuses its deliveries; revoking the sign-in session that created a key deletes the key; run cupboard github setup to replace the hook`
				},
				{
					label: 'webhook delivery log',
					value: 'ok: the tenant has received no deliveries for the repository'
				}
			]
		},
		{
			name: 'a delivery verified with the previous deployment key',
			slot: 'B',
			log: [logEntry(), logEntry({ pullRequest: 5, keySlot: 'B' })],
			rows: [
				keyOk,
				hookOk,
				deliveriesOk,
				{
					label: 'webhook delivery log',
					value:
						'failed: latest PR 7 closed with the previous deployment key; PR 5 closed; run cupboard github setup'
				}
			]
		},
		{
			name: 'a refusal from before the hook was last updated',
			log: [
				logEntry({
					outcome: 'version-stale',
					receivedAt: '2025-12-01T12:00:00.000Z'
				})
			],
			rows: [
				keyOk,
				hookOk,
				deliveriesOk,
				{
					label: 'webhook delivery log',
					value:
						'ok: latest PR 7 version-stale; GitHub has updated the hook since these deliveries'
				}
			]
		},
		{
			name: 'a refusal that setup does not repair',
			log: [logEntry({ outcome: 'grant-refused' })],
			rows: [
				keyOk,
				hookOk,
				deliveriesOk,
				{
					label: 'webhook delivery log',
					value:
						'failed: latest PR 7 grant-refused; see cupboard github deliveries'
				}
			]
		},
		{
			name: 'a key that no trust rule allows',
			keys: [webhookKey({ ...keyWithHook, status: 'identity-not-allowed' })],
			rows: [
				{
					label: 'webhook key',
					value: `failed: ${keyId}: no enabled trust rule matches the identity that created the key (identity-not-allowed), so the tenant refuses its deliveries; fix the trust rules, or delete the key with cupboard access-key delete and run cupboard github setup`
				},
				hookOk,
				deliveriesOk,
				logOk
			]
		},
		{
			name: 'a token without "Webhooks: read"',
			token: 'refused',
			rows: [
				keyOk,
				{
					label: 'GitHub webhook',
					value:
						'unverified: GitHub refused the token; reading the hook needs the repository permission "Webhooks: read"'
				},
				logOk
			]
		},
		{
			name: 'a refused access key listing',
			refused: 'accessKeys',
			rows: [webhookKeyUnverified]
		},
		{
			name: 'a refused delivery log',
			refused: 'deliveries',
			rows: [webhookKeyUnverified]
		}
	])('reports $name', async (scenario) => {
		const results: ResultRow[][] = [];
		const tenant = new FakeWebhookTenant(
			scenario.keys ?? [keyWithHook],
			scenario.log ?? [logEntry()],
			scenario.slot ?? 'A'
		);
		const deliveries = scenario.deliveries ?? [githubDelivery()];
		github.hooks = scenario.hooks ?? [hook()];
		for (const delivery of deliveries) {
			github.addDelivery(7, delivery);
		}
		if (scenario.token === 'refused') {
			github.refusal = StatusCodes.FORBIDDEN;
		}

		await inspectGithubWebhook(
			url,
			identity,
			capturingReporter(results),
			{
				accessKeys:
					scenario.refused === 'accessKeys'
						? { ...tenant.accessKeys, list: refusal }
						: tenant.accessKeys,
				githubWebhooks:
					scenario.refused === 'deliveries'
						? { ...tenant.githubWebhooks, deliveries: { list: refusal } }
						: tenant.githubWebhooks
			},
			{ hooks: github.api() }
		);

		expect({ results, configured: tenant.configured }).toStrictEqual({
			results: [scenario.rows],
			configured: []
		});
	});
});

function confirmingUi(results: ResultRow[][]): CliUi {
	const { ui } = fakeCliUi({ confirm: 'yes' });

	return { ...ui, reporter: () => capturingReporter(results) };
}

describe('checkGithubWebhook with --fix', () => {
	let github: StubGithub;

	beforeEach(async () => {
		vi.stubEnv('GH_TOKEN', 'github-token');
		github = await StubGithub.start();
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await github.close();
	});

	it('updates the hook and redelivers the recent failed closures of closed pull requests', async () => {
		const results: ResultRow[][] = [];
		const tenant = new FakeWebhookTenant(
			[webhookKey({ ...keyWithHook, secretVersion: 2 })],
			[logEntry()]
		);
		github.hooks = [hook()];
		github.addDelivery(
			7,
			githubDelivery({
				guid: 'old',
				delivered_at: '2026-02-20T00:00:00Z',
				status_code: StatusCodes.FORBIDDEN
			})
		);
		github.addDelivery(
			7,
			githubDelivery({ guid: 'retried', status_code: StatusCodes.FORBIDDEN })
		);
		github.addDelivery(
			7,
			githubDelivery({ guid: 'retried', redelivery: true })
		);
		github.addDelivery(
			7,
			githubDelivery({
				guid: 'failed',
				status_code: StatusCodes.FORBIDDEN,
				pullRequest: 7
			})
		);
		github.addDelivery(
			7,
			githubDelivery({
				guid: 'opened',
				action: 'opened',
				status_code: StatusCodes.FORBIDDEN,
				pullRequest: 8
			})
		);
		github.addDelivery(
			7,
			githubDelivery({
				guid: 'reopened-since',
				status_code: StatusCodes.FORBIDDEN,
				pullRequest: 9
			})
		);
		github.addDelivery(
			7,
			githubDelivery({
				guid: 'hidden',
				status_code: StatusCodes.FORBIDDEN,
				pullRequest: 10
			})
		);
		github.pullRequests.set(7, 'closed');
		github.pullRequests.set(8, 'open');
		github.pullRequests.set(9, 'open');
		github.addDelivery(
			7,
			githubDelivery({
				guid: 'ping',
				event: 'ping',
				status_code: StatusCodes.FORBIDDEN
			})
		);
		const failedId = github.deliveries
			.get(7)
			?.find((delivery) => delivery.guid === 'failed')?.id;

		const result = await checkGithubWebhook(
			url,
			identity,
			confirmingUi(results),
			{
				accessKeys: tenant.accessKeys,
				githubWebhooks: tenant.githubWebhooks,
				caches: {
					list: () => Promise.resolve({ caches: [] }),
					update: { inNamedCache: () => Promise.resolve({}) }
				}
			},
			{
				isFixRequested: true,
				pinnedRelease: 'reads-idle-close',
				hooks: (access) => github.api({ access }),
				now: () => new Date('2026-03-02T00:00:00Z'),
				delay: () => Promise.resolve()
			}
		);

		expect({
			results,
			findings: result.findings.map((finding) => finding.status),
			redeliveries: github.requests.filter((request) =>
				request.path.endsWith('/attempts')
			),
			pullRequestReads: github.requests
				.filter((request) => request.path.includes('/pulls/'))
				.map((request) => request.path),
			hooks: github.hooks
		}).toStrictEqual({
			results: [
				[
					keyOk,
					{
						label: 'GitHub webhook',
						value:
							'failed: hook 7 has the URL of an earlier secret version, which the tenant refuses; run cupboard github setup'
					},
					logOk
				],
				[
					{
						label: 'webhook key',
						value: `unchanged: ${keyId}; secret version 2`
					},
					{
						label: 'GitHub webhook',
						value: `updated: hook 7; ${hookUrl(keyId, 2)}`
					},
					{
						label: 'GitHub webhook delivery',
						value: 'verified: the ping received HTTP 204'
					},
					{
						label: 'failed deliveries',
						value:
							'updated: GitHub redelivers 1 pull_request delivery; skipped PR 10 because GitHub did not show its state; the token needs the repository permission "Pull requests: read"; skipped PR 9, which is open now'
					}
				],
				[
					keyOk,
					hookOk,
					{
						label: 'GitHub webhook deliveries',
						value: 'ok: the latest delivery received HTTP 204'
					},
					logOk
				]
			],
			findings: ['ok', 'ok', 'ok', 'ok'],
			redeliveries: [
				{
					method: 'POST',
					path: `/repos/acme/app/hooks/7/deliveries/${String(failedId)}/attempts`
				}
			],
			pullRequestReads: [
				'/repos/acme/app/pulls/10',
				'/repos/acme/app/pulls/9',
				'/repos/acme/app/pulls/7'
			],
			hooks: [{ id: 7, name: 'web', ...stubHookBody(2) }]
		});
	});

	it.each<{ pinnedRelease: PinnedReleaseSupport; detail: string }>([
		{
			pinnedRelease: 'earlier-release',
			detail:
				'a workflow that uses pull-request caches pins a release that cannot read idle lifetimes; update the workflow, then run cupboard github setup again'
		},
		{
			pinnedRelease: 'unknown',
			detail:
				'setup cannot tell which release runs in each workflow that uses pull-request caches; pin each workflow to an exact release, then run cupboard github setup again'
		}
	])(
		'skips the idle lifetime for $pinnedRelease',
		async ({ pinnedRelease, detail }) => {
			const results: ResultRow[][] = [];
			const cacheUpdates: unknown[] = [];
			const tenant = new FakeWebhookTenant(
				[webhookKey({ ...keyWithHook, secretVersion: 2 })],
				[logEntry()]
			);
			github.hooks = [hook()];

			await checkGithubWebhook(
				url,
				identity,
				confirmingUi(results),
				{
					accessKeys: tenant.accessKeys,
					githubWebhooks: tenant.githubWebhooks,
					caches: {
						list: () =>
							Promise.resolve({
								caches: [
									{
										scope: {
											kind: 'named',
											name: cacheNameSchema.parse('gh-1234-pr-3')
										}
									}
								]
							}),
						update: {
							inNamedCache: (input) => {
								cacheUpdates.push(input);

								return Promise.resolve({});
							}
						}
					}
				},
				{
					isFixRequested: true,
					pinnedRelease,
					hooks: (access) => github.api({ access }),
					now: () => new Date('2026-03-02T00:00:00Z'),
					delay: () => Promise.resolve()
				}
			);

			expect({ repair: results[1], cacheUpdates }).toStrictEqual({
				repair: [
					{
						label: 'pull-request cache idle lifetime',
						value: `skipped: ${detail}`
					},
					{
						label: 'webhook key',
						value: `unchanged: ${keyId}; secret version 2`
					},
					{
						label: 'GitHub webhook',
						value: `updated: hook 7; ${hookUrl(keyId, 2)}`
					},
					{
						label: 'GitHub webhook delivery',
						value: 'verified: the ping received HTTP 204'
					},
					{ label: 'failed deliveries', value: 'unchanged' }
				],
				cacheUpdates: []
			});
		}
	);
});

describe('pullRequestCacheRelease', () => {
	function publishingJob(
		fields: Partial<DiscoveredPublishingJob> = {}
	): DiscoveredPublishingJob {
		return {
			caller: '.github/workflows/publish.yml',
			job: 'publish',
			kind: 'flake',
			workflowRef:
				'underwhelmingperformance/cupboard/.github/workflows/cupboard-flake-publish.yml@refs/tags/v0.0.35',
			inputs: { url: url.href, preset: 'pull-request-and-branch' },
			triggers: [{ event: 'pull_request', filters: {}, hasPathFilter: false }],
			...fields
		};
	}

	function installableJob(
		fields: Partial<DiscoveredPublishingJob> = {}
	): DiscoveredPublishingJob {
		return publishingJob({
			job: 'installable',
			kind: 'installable',
			workflowRef:
				'underwhelmingperformance/cupboard/.github/workflows/cupboard-publish.yml@refs/tags/v0.0.35',
			inputs: { url: url.href, 'manage-pr-cache': true },
			...fields
		});
	}

	it.each<{
		name: string;
		jobs: DiscoveredPublishingJob[];
		unverified?: UnverifiedPublishingJob[];
		release: PinnedReleaseSupport;
	}>([
		{
			name: 'a preset job whose pinned workflow has the close-cache job',
			jobs: [publishingJob({ doesClosePullRequestCache: true })],
			release: 'earlier-release'
		},
		{
			name: 'a preset job whose pinned workflow lacks the close-cache job',
			jobs: [publishingJob({ doesClosePullRequestCache: false })],
			release: 'reads-idle-close'
		},
		{
			name: 'a preset job whose pinned workflow is unreadable',
			jobs: [publishingJob()],
			release: 'unknown'
		},
		{
			name: 'a current preset job and an installable job of an earlier release',
			jobs: [
				publishingJob({ doesClosePullRequestCache: false }),
				installableJob({ releaseHasCloseCacheJob: true })
			],
			release: 'earlier-release'
		},
		{
			name: 'an installable job of a current release',
			jobs: [installableJob({ releaseHasCloseCacheJob: false })],
			release: 'reads-idle-close'
		},
		{
			name: 'an installable job whose release is unreadable',
			jobs: [installableJob()],
			release: 'unknown'
		},
		{
			name: 'an installable job of an earlier release without manage-pr-cache',
			jobs: [
				installableJob({
					inputs: { url: url.href },
					releaseHasCloseCacheJob: true
				})
			],
			release: 'reads-idle-close'
		},
		{
			name: 'a current preset job and a job that discovery could not model',
			jobs: [publishingJob({ doesClosePullRequestCache: false })],
			unverified: [
				{
					caller: '.github/workflows/other.yml',
					job: 'workflow',
					workflow: 'unknown',
					detail: 'the workflow is not readable'
				}
			],
			release: 'workflows-unreadable'
		}
	])('decides $release for $name', ({ jobs, unverified, release }) => {
		expect(
			pullRequestCacheRelease({ jobs, unverified: unverified ?? [] }, identity)
		).toBe(release);
	});
});

describe('withWebhookFindings', () => {
	const failed = { findings: [new WebhookKeyMissingFinding()] };
	const unverified = { findings: [new GithubWebhookUnverifiedFinding(true)] };
	const jobFailure = new GithubCheckFailedError(['acme/app, publish']);
	const jobIncomplete = new GithubCheckIncompleteError(['acme/app, publish']);
	const other = new Error('network');

	it.each([
		{
			name: 'a failed job and a failed webhook',
			error: jobFailure,
			result: failed,
			expected: new GithubCheckFailedError(['acme/app, publish', 'webhook key'])
		},
		{
			name: 'an incomplete job and a failed webhook',
			error: jobIncomplete,
			result: failed,
			expected: new GithubCheckFailedError(
				['webhook key'],
				['acme/app, publish']
			)
		},
		{
			name: 'a failed job and an unverified webhook',
			error: jobFailure,
			result: unverified,
			expected: new GithubCheckFailedError(
				['acme/app, publish'],
				['GitHub webhook']
			)
		},
		{
			name: 'an incomplete job and an unverified webhook',
			error: jobIncomplete,
			result: unverified,
			expected: new GithubCheckIncompleteError([
				'acme/app, publish',
				'GitHub webhook'
			])
		},
		{
			name: 'another error',
			error: other,
			result: failed,
			expected: other
		}
	])('combines $name', ({ error, result, expected }) => {
		const combined = withWebhookFindings(error, result);

		expect(checkErrorFields(combined)).toStrictEqual(
			checkErrorFields(expected)
		);
	});
});

function checkErrorFields(error: unknown): unknown {
	if (error instanceof GithubCheckFailedError) {
		return {
			type: error.constructor,
			checks: error.checks,
			unverified: error.unverified
		};
	}

	if (error instanceof GithubCheckIncompleteError) {
		return { type: error.constructor, checks: error.checks };
	}

	return error;
}

describe('isWebhookRepairOffered', () => {
	it.each<{ name: string; finding: CheckFinding; isOffered: boolean }>([
		{
			name: 'a missing key',
			finding: new WebhookKeyMissingFinding(),
			isOffered: true
		},
		{
			name: 'a key that no trust rule allows',
			finding: new WebhookKeyStatusFinding(keyId, 'grants-not-covered'),
			isOffered: false
		},
		{
			name: 'an orphaned hook that setup replaces',
			finding: new OrphanedWebhookFinding(8, otherKeyId, true),
			isOffered: true
		},
		{
			name: 'an orphaned hook that setup does not replace',
			finding: new OrphanedWebhookFinding(8, otherKeyId, false),
			isOffered: false
		},
		{
			name: 'a refusal that setup repairs',
			finding: new WebhookDeliveryLogFinding('failed', [], 'setup'),
			isOffered: true
		},
		{
			name: 'a refusal that setup does not repair',
			finding: new WebhookDeliveryLogFinding('failed', [], 'deliveries'),
			isOffered: false
		}
	])('offers a repair for $name: $isOffered', ({ finding, isOffered }) => {
		expect(
			isWebhookRepairOffered({
				findings: [new GithubWebhookFinding(7), finding]
			})
		).toBe(isOffered);
	});
});

describe('githubHooksApi', () => {
	let github: StubGithub;

	beforeEach(async () => {
		vi.stubEnv('GH_TOKEN', 'github-token');
		github = await StubGithub.start();
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await github.close();
	});

	it.each([
		{
			name: 'update',
			request: (api: GithubHooksApi) =>
				api.update(9, { url: hookUrl(keyId, 1), secret: 'secret' })
		},
		{ name: 'ping', request: (api: GithubHooksApi) => api.ping(9) },
		{ name: 'deliveries', request: (api: GithubHooksApi) => api.deliveries(9) },
		{ name: 'redeliver', request: (api: GithubHooksApi) => api.redeliver(9, 1) }
	])('reports a 404 for $name as a deleted hook', async ({ request }) => {
		const failure = await rejection(request(github.api()));

		expect(hookErrorFields(failure)).toStrictEqual({
			type: GithubHookNotFoundError,
			repository: 'acme/app',
			hookId: 9
		});
	});

	it('reports a 404 for the hook listing as a missing permission', async () => {
		github.refusal = StatusCodes.NOT_FOUND;

		const failure = await rejection(github.api().list());

		expect(hookErrorFields(failure)).toStrictEqual({
			type: GithubWebhookPermissionError,
			repository: 'acme/app',
			access: 'read',
			isTokenSet: true
		});
	});
});

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}

	return undefined;
}

function hookErrorFields(error: unknown): unknown {
	if (error instanceof GithubHookNotFoundError) {
		return {
			type: error.constructor,
			repository: error.repository,
			hookId: error.hookId
		};
	}

	if (error instanceof GithubWebhookPermissionError) {
		return {
			type: error.constructor,
			repository: error.repository,
			access: error.access,
			isTokenSet: error.isTokenSet
		};
	}

	return error;
}
