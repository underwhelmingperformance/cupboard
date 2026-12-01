import { type CliUi } from '@cupboard/cli-ui';
import {
	capturingReporter,
	type CliUiScript,
	fakeCliUi
} from '@cupboard/cli-ui/testing';
import {
	CacheInfo,
	servedStoreDirectory
} from '@cupboard/nix-store/cache-info';
import {
	type CacheAccessMode,
	cacheNameSchema,
	cachePrioritySchema,
	type CacheScope
} from '@cupboard/nix-store/scalars';
import { cacheMetadataCapabilityHeader } from '@cupboard/protocol/cache-metadata';
import {
	type OidcTrustAddBodyInput,
	oidcTrustListResponseSchema,
	type OidcTrustSummary,
	oidcTrustSummarySchema,
	trustRuleIdSchema
} from '@cupboard/protocol/oidc';
import {
	reuseViewListResponseSchema,
	type ReuseViewSelectorInput,
	reuseViewSummarySchema
} from '@cupboard/protocol/reuse-views';
import { isoTimestampSchema } from '@cupboard/protocol/scalars';
import type { ResultRow } from '@cupboard/reporter';
import { ORPCError } from '@orpc/client';
import { Command } from 'commander';
import { StatusCodes } from 'http-status-codes';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cliExitCode } from '../cli.ts';
import { parseWorkerUrl } from '../client/transport.ts';
import {
	AdminApiTransientError,
	CacheInfoRateLimitedError,
	CacheInfoServerError,
	CacheInfoTimeoutError,
	CacheInfoUnavailableError,
	CacheInfoUnparsableError,
	CliAbortError,
	GithubCheckOptionError,
	GithubSetupDriftError,
	GithubSetupOwnerRuleConflictError,
	GithubSetupRemovalError,
	InvalidAccessKeyError,
	ScopeForbiddenError,
	SessionRejectedError,
	WorkflowReferenceMutableError
} from '../errors.ts';
import {
	accessKeyAuthorization,
	destinationAccessKey
} from '../test-support.ts';

import {
	cacheAccessFetcher,
	cacheInfoFetcher,
	cacheReadCapabilitiesFetcher,
	type GithubSetupClient,
	type GithubSetupOptions,
	registerGithubCommands,
	runGithubSetup
} from './github.ts';
import { type DiscoveredGithubCheckResult } from './github/discovered-check.ts';
import { RepositoryTrustRuleMissingFinding } from './github/trust-selection.ts';
import {
	githubBranchAddBody,
	githubPrAddBody,
	githubPrCloseAddBody
} from './oidc-trust.ts';
import {
	InvalidRepositoryError,
	type RepositoryIdentity
} from './oidc-trust/github.ts';
import { buildCacheGrant } from './oidc-trust/rule-builder.ts';

const url = parseWorkerUrl('https://cupboard.example.workers.dev/t/acme');

async function rejection(pending: Promise<unknown>): Promise<unknown> {
	try {
		await pending;
	} catch (error) {
		return error;
	}

	return undefined;
}
const identity: RepositoryIdentity = {
	repositoryId: 1234,
	repositoryOwnerId: 5678,
	fullName: 'acme/app',
	defaultBranch: 'main'
};

const pinnedWorkflowReference =
	'underwhelmingperformance/cupboard/.github/workflows/cupboard-flake-publish.yml@refs/tags/v1.2.3';
const previousWorkflowReference =
	'underwhelmingperformance/cupboard/.github/workflows/cupboard-flake-publish.yml@refs/tags/v1.2.2';
const movableWorkflowReference =
	'acme/app/.github/workflows/publish.yml@refs/heads/main';
const ruleCreated = `created: ${pinnedWorkflowReference}`;
const options: GithubSetupOptions = {
	repo: 'acme/app',
	branch: 'main',
	workflowRef: pinnedWorkflowReference,
	trustedContributorReuse: false
};

const prBody = githubPrAddBody(url, identity, {
	repo: options.repo,
	jobWorkflowRef: options.workflowRef
});
const prCloseBody = githubPrCloseAddBody(url, identity, {
	repo: options.repo,
	jobWorkflowRef: options.workflowRef
});
const branchBody = githubBranchAddBody(url, identity, {
	shouldGrantBuildInputs: true,
	repo: options.repo,
	branch: options.branch,
	jobWorkflowRef: options.workflowRef
});
const previousPrBody = githubPrAddBody(url, identity, {
	repo: options.repo,
	jobWorkflowRef: previousWorkflowReference
});
const previousBranchBody = githubBranchAddBody(url, identity, {
	shouldGrantBuildInputs: true,
	repo: options.repo,
	branch: options.branch,
	jobWorkflowRef: previousWorkflowReference
});

// The branch rule that a release before `build-inputs` wrote from the preset's
// earlier allow list, and the grant that setup adds to it.
const earlierBranchBody: OidcTrustAddBodyInput = {
	...branchBody,
	permittedGrants: [
		buildCacheGrant({
			allow: ['push', 'root', 'attach', 'attest'],
			root: 'github:acme/app/main/'
		})
	]
};
const addedBranchGrants = [
	buildCacheGrant({ allow: ['build-inputs'], root: 'github:acme/app/main/' })
];

function storedRule(id: string, body: OidcTrustAddBodyInput) {
	return oidcTrustSummarySchema.parse({ id, ...body, disabled: false });
}

interface Recorded {
	readonly graceAdds: unknown[];
	readonly viewSets: {
		name: string;
		selectors: readonly ReuseViewSelectorInput[];
		priority?: number;
	}[];
	readonly ruleAdds: OidcTrustAddBodyInput[];
	readonly ruleRemoves: string[];
	readonly ruleExtends: OidcTrustExtendInput[];
}

type OidcTrustExtendInput = Parameters<
	GithubSetupClient['oidcTrust']['extend']
>[0];

interface Stored {
	readonly defaultCacheAccess?: CacheAccessMode;
	readonly caches?: readonly {
		readonly scope: CacheScope;
		readonly access: CacheAccessMode;
	}[];
	readonly gracePolicies?: { cachePrefix: string; graceSeconds: number }[];
	readonly views?: {
		readonly access?: CacheAccessMode;
		name: string;
		priority: number;
		selectors: readonly ReuseViewSelectorInput[];
	}[];
	readonly rules?: OidcTrustSummary[];
	// A server from before `build-inputs:record` has no procedure that reads
	// build inputs.
	readonly isEarlierServer?: boolean;
}

function setupClient(stored: Stored): {
	client: GithubSetupClient;
	recorded: Recorded;
} {
	const recorded: Recorded = {
		graceAdds: [],
		viewSets: [],
		ruleAdds: [],
		ruleRemoves: [],
		ruleExtends: []
	};
	const client: GithubSetupClient = {
		caches: {
			get: {
				inDefaultCache: () =>
					Promise.resolve({ access: stored.defaultCacheAccess ?? 'public' })
			},
			list: (options) =>
				Promise.resolve({
					caches: (stored.caches ?? []).filter(
						(cache) =>
							cache.scope.kind === 'named' &&
							cache.scope.name.startsWith(options?.namePrefix ?? '')
					)
				})
		},
		reuseViews: {
			list: () =>
				Promise.resolve(
					reuseViewListResponseSchema.parse({
						views: (stored.views ?? []).map((view, index) => ({
							access: 'public',
							revision: index + 1,
							createdAt: isoTimestampSchema.parse('2026-01-01T00:00:00.000Z'),
							updatedAt: '2026-01-01T00:00:00.000Z',
							...view,
							selectors: [...view.selectors]
						}))
					})
				),
			set(input) {
				recorded.viewSets.push(input);

				return Promise.resolve(
					reuseViewSummarySchema.parse({
						name: input.name,
						access: input.access,
						revision: 1,
						priority: input.priority ?? 50,
						selectors: [...input.selectors],
						createdAt: isoTimestampSchema.parse('2026-01-01T00:00:00.000Z'),
						updatedAt: '2026-01-01T00:00:00.000Z'
					})
				);
			}
		},
		buildInputs: {
			read: {
				inDefaultCache: (input) =>
					stored.isEarlierServer === true
						? Promise.reject(
								// oRPC keeps the raw response of a plain 404 in the error data.
								new ORPCError('NOT_FOUND', {
									status: StatusCodes.NOT_FOUND,
									data: {
										status: StatusCodes.NOT_FOUND,
										headers: {},
										body: 'Not found\n'
									}
								})
							)
						: Promise.resolve({ storePathHash: input.hash, status: 'absent' })
			}
		},
		oidcTrust: {
			list: () =>
				Promise.resolve(
					oidcTrustListResponseSchema.parse({ rules: stored.rules ?? [] })
				),
			add(input) {
				recorded.ruleAdds.push(input);

				return Promise.resolve(storedRule('rule-new', input));
			},
			remove({ id }) {
				recorded.ruleRemoves.push(id);

				return Promise.resolve({
					id: trustRuleIdSchema.parse(id),
					removed: true
				});
			},
			extend(input) {
				recorded.ruleExtends.push(input);

				return Promise.resolve(
					oidcTrustSummarySchema.parse({
						...input.expected,
						permittedGrants: [
							...input.expected.permittedGrants,
							...input.permittedGrants
						]
					})
				);
			}
		}
	};

	return { client, recorded };
}

const dependencies = {
	lookupRepository: () => Promise.resolve(identity),
	fetchCacheInfo: () =>
		Promise.resolve(
			new CacheInfo(servedStoreDirectory, true, cachePrioritySchema.parse(40))
		),
	verifyWorkflowReference: () => Promise.resolve()
};

function reporter(results: ResultRow[][], script: CliUiScript = {}): CliUi {
	const { ui } = fakeCliUi(script);

	return { ...ui, reporter: () => capturingReporter(results) };
}

function expectDriftError(
	error: unknown
): asserts error is GithubSetupDriftError {
	expect(error).toBeInstanceOf(GithubSetupDriftError);
}

function expectRemovalError(
	error: unknown
): asserts error is GithubSetupRemovalError {
	expect(error).toBeInstanceOf(GithubSetupRemovalError);
}

describe('runGithubSetup', () => {
	it('cancels stalled workflow verification with the command signal', async () => {
		const controller = new AbortController();
		const reason = new CliAbortError();
		const { promise: started, resolve: markStarted } =
			Promise.withResolvers<true>();
		const { client, recorded } = setupClient({});
		const pending = runGithubSetup(url, options, reporter([]), client, {
			...dependencies,
			signal: controller.signal,
			verifyWorkflowReference: (_reference, lookupOptions) => {
				const signal = lookupOptions?.signal;

				if (signal === undefined) {
					return Promise.reject(new Error('missing command signal'));
				}

				markStarted(true);

				return new Promise<void>((_resolve, reject) => {
					signal.addEventListener(
						'abort',
						() => {
							reject(reason);
						},
						{ once: true }
					);
				});
			}
		});

		await started;
		controller.abort(reason);

		await expect(pending).rejects.toBe(reason);
		expect(recorded).toStrictEqual({
			graceAdds: [],
			viewSets: [],
			ruleAdds: [],
			ruleRemoves: [],
			ruleExtends: []
		});
	});

	it('creates the whole configuration on a fresh tenant', async () => {
		const results: ResultRow[][] = [];
		const { client, recorded } = setupClient({});

		await runGithubSetup(url, options, reporter(results), client, dependencies);

		expect({ recorded, results }).toStrictEqual({
			recorded: {
				graceAdds: [],
				viewSets: [],
				ruleAdds: [
					prBody,
					branchBody,
					githubPrCloseAddBody(url, identity, {
						repo: options.repo,
						jobWorkflowRef: options.workflowRef
					})
				],
				ruleRemoves: [],
				ruleExtends: []
			},
			results: [
				[
					{ label: 'pull-request trust rule', value: ruleCreated },
					{ label: 'main trust rule', value: ruleCreated },
					{
						label: 'merged pull-request closure trust rule',
						value: ruleCreated
					}
				]
			]
		});
	});

	it('does not infer cache visibility from an access key', async () => {
		const { client, recorded } = setupClient({});

		await runGithubSetup(
			url,
			{ ...options, accessKey: destinationAccessKey },
			reporter([]),
			client,
			dependencies
		);

		expect(recorded.viewSets).toStrictEqual([]);
	});

	it('inherits private default-cache access without a static credential', async () => {
		const { client, recorded } = setupClient({ defaultCacheAccess: 'private' });

		await runGithubSetup(url, options, reporter([]), client, dependencies);

		expect({
			views: recorded.viewSets,
			grants: recorded.ruleAdds.map((rule) => rule.permittedGrants)
		}).toStrictEqual({
			views: [],
			grants: [
				githubPrAddBody(url, identity, {
					repo: options.repo,
					jobWorkflowRef: options.workflowRef,
					readCache: true,
					readDefaultCache: true
				}).permittedGrants,
				githubBranchAddBody(url, identity, {
					shouldGrantBuildInputs: true,
					repo: options.repo,
					branch: options.branch,
					jobWorkflowRef: options.workflowRef,
					readCache: true
				}).permittedGrants,
				prCloseBody.permittedGrants
			]
		});
	});

	it('refuses an explicit mode that differs from an existing PR cache', async () => {
		const results: ResultRow[][] = [];
		const { client, recorded } = setupClient({
			caches: [
				{
					scope: {
						kind: 'named',
						name: cacheNameSchema.parse('gh-1234-pr-7')
					},
					access: 'private'
				}
			]
		});
		let failure: unknown;

		try {
			await runGithubSetup(
				url,
				{ ...options, cacheAccessMode: 'public' },
				reporter(results),
				client,
				dependencies
			);
		} catch (error) {
			failure = error;
		}

		expectDriftError(failure);
		expect({ recorded, steps: failure.steps, outcomes: results }).toStrictEqual(
			{
				recorded: {
					graceAdds: [],
					viewSets: [],
					ruleAdds: [],
					ruleRemoves: [],
					ruleExtends: []
				},
				steps: ['pull-request cache access'],
				outcomes: [
					[
						{
							label: 'pull-request cache access',
							value:
								'drift: gh-1234-pr-7 already has access that differs from the selected public mode'
						}
					]
				]
			}
		);
	});

	it('derives the audience from the tenant URL without its trailing slash', async () => {
		const results: ResultRow[][] = [];
		const { client, recorded } = setupClient({
			gracePolicies: [{ cachePrefix: '', graceSeconds: 86_400 }],
			views: [],
			rules: [
				storedRule('previous-pr', previousPrBody),
				storedRule('previous-branch', previousBranchBody)
			]
		});

		await runGithubSetup(
			parseWorkerUrl(`${url}/`),
			options,
			reporter(results),
			client,
			dependencies
		);

		expect({ recorded, outcomes: results[0] }).toStrictEqual({
			recorded: {
				graceAdds: [],
				viewSets: [],
				ruleAdds: [prBody, branchBody, prCloseBody],
				ruleRemoves: [],
				ruleExtends: []
			},
			outcomes: [
				{ label: 'pull-request trust rule', value: ruleCreated },
				{ label: 'main trust rule', value: ruleCreated },
				{ label: 'merged pull-request closure trust rule', value: ruleCreated },
				{
					label: 'superseded trust rule previous-branch',
					value: `retained: main pushes and merged pull requests; ${previousWorkflowReference}`
				},
				{
					label: 'superseded trust rule previous-pr',
					value: `retained: pull requests and main pushes and merged pull requests; ${previousWorkflowReference}`
				}
			]
		});
	});

	it('refuses a mutable workflow ref before writing anything', async () => {
		const { client, recorded } = setupClient({});

		let failure: unknown;
		try {
			await runGithubSetup(
				url,
				{
					...options,
					workflowRef: 'acme/app/.github/workflows/publish.yml@refs/heads/main'
				},
				reporter([]),
				client,
				dependencies
			);
		} catch (error) {
			failure = error;
		}

		expect(failure).toBeInstanceOf(WorkflowReferenceMutableError);
		expect(recorded).toStrictEqual({
			graceAdds: [],
			viewSets: [],
			ruleAdds: [],
			ruleRemoves: [],
			ruleExtends: []
		});
	});

	it('sets up exact branch workflow trust only after explicit opt-in', async () => {
		const { client, recorded } = setupClient({});
		const { ui, captured } = fakeCliUi();
		const beforeVerification: unknown[] = [];
		const verification = vi
			.fn<
				typeof import('./github/workflow-reference.ts').verifyWorkflowReference
			>()
			.mockImplementation(() => {
				beforeVerification.push({
					notes: [...captured.notes],
					writes: [...recorded.ruleAdds]
				});
				return Promise.resolve();
			});
		const results: ResultRow[][] = [];
		await runGithubSetup(
			url,
			{
				...options,
				workflowRef: movableWorkflowReference,
				allowBranchWorkflow: true
			},
			{ ...ui, reporter: () => capturingReporter(results) },
			client,
			{ ...dependencies, verifyWorkflowReference: verification }
		);
		expect({
			beforeVerification,
			verification: verification.mock.calls,
			rules: recorded.ruleAdds.map((rule) => rule.claims.job_workflow_ref),
			consequences: results
				.flat()
				.filter((row) => row.value.includes('future edits'))
		}).toStrictEqual({
			beforeVerification: [
				{
					notes: [
						{
							title: 'Branch workflow trust',
							body: `${movableWorkflowReference}\tTrust rules accept future edits to this branch workflow.`
						}
					],
					writes: []
				}
			],
			verification: [
				[
					{
						reference: movableWorkflowReference,
						owner: 'acme',
						repo: 'app',
						path: '.github/workflows/publish.yml',
						pin: { kind: 'branch', value: 'refs/heads/main', branch: 'main' }
					},
					{ allowBranchWorkflow: true }
				]
			],
			rules: [
				movableWorkflowReference,
				movableWorkflowReference,
				movableWorkflowReference
			],
			consequences: [
				{
					label: 'branch workflow trust',
					value: `unchanged: ${movableWorkflowReference}; trust rules accept future edits to this branch workflow`
				}
			]
		});
	});

	it('performs no writes against converged state', async () => {
		const results: ResultRow[][] = [];
		const { client, recorded } = setupClient({
			gracePolicies: [{ cachePrefix: '', graceSeconds: 86_400 }],
			views: [],
			rules: [
				storedRule('pr', prBody),
				storedRule('branch', branchBody),
				storedRule('pr-close', prCloseBody)
			]
		});

		await runGithubSetup(url, options, reporter(results), client, dependencies);

		expect({ recorded, outcomes: results[0]?.slice(0, 4) }).toStrictEqual({
			recorded: {
				graceAdds: [],
				viewSets: [],
				ruleAdds: [],
				ruleRemoves: [],
				ruleExtends: []
			},
			outcomes: [
				{ label: 'pull-request trust rule', value: 'unchanged' },
				{ label: 'main trust rule', value: 'unchanged' },
				{ label: 'merged pull-request closure trust rule', value: 'unchanged' }
			]
		});
	});

	it('adds the build-inputs grant to a branch rule from an earlier release', async () => {
		const results: ResultRow[][] = [];
		const earlier = storedRule('branch', earlierBranchBody);
		const { client, recorded } = setupClient({
			rules: [
				storedRule('pr', prBody),
				earlier,
				storedRule('pr-close', prCloseBody)
			]
		});

		await runGithubSetup(url, options, reporter(results), client, dependencies);

		expect({ recorded, outcomes: results[0]?.slice(0, 4) }).toStrictEqual({
			recorded: {
				graceAdds: [],
				viewSets: [],
				ruleAdds: [],
				ruleRemoves: [],
				ruleExtends: [
					{
						id: 'branch',
						expected: earlier,
						permittedGrants: addedBranchGrants
					}
				]
			},
			outcomes: [
				{
					label: 'earlier trust rule branch',
					value: 'extended: main pushes; added build-inputs:record'
				},
				{ label: 'pull-request trust rule', value: 'unchanged' },
				{ label: 'main trust rule', value: 'unchanged' },
				{ label: 'merged pull-request closure trust rule', value: 'unchanged' }
			]
		});
	});

	it('treats an extended branch rule from an earlier release as converged', async () => {
		const results: ResultRow[][] = [];
		const { client, recorded } = setupClient({
			rules: [
				storedRule('pr', prBody),
				storedRule('branch', {
					...earlierBranchBody,
					permittedGrants: [
						...earlierBranchBody.permittedGrants,
						...addedBranchGrants
					]
				}),
				storedRule('pr-close', prCloseBody)
			]
		});

		await runGithubSetup(url, options, reporter(results), client, dependencies);

		expect({ recorded, outcomes: results[0]?.slice(0, 3) }).toStrictEqual({
			recorded: {
				graceAdds: [],
				viewSets: [],
				ruleAdds: [],
				ruleRemoves: [],
				ruleExtends: []
			},
			outcomes: [
				{ label: 'pull-request trust rule', value: 'unchanged' },
				{ label: 'main trust rule', value: 'unchanged' },
				{ label: 'merged pull-request closure trust rule', value: 'unchanged' }
			]
		});
	});

	it.each([
		{
			name: 'a fresh tenant',
			rules: [],
			ruleAdds: [prBody, earlierBranchBody, prCloseBody]
		},
		{
			name: 'a branch rule from an earlier release',
			rules: [
				storedRule('pr', prBody),
				storedRule('branch', earlierBranchBody),
				storedRule('pr-close', prCloseBody)
			],
			ruleAdds: []
		}
	])(
		'leaves out the build-inputs grant for a server without it, on $name',
		async ({ rules, ruleAdds }) => {
			const { client, recorded } = setupClient({
				rules,
				isEarlierServer: true
			});

			await runGithubSetup(url, options, reporter([]), client, dependencies);

			expect(recorded).toStrictEqual({
				graceAdds: [],
				viewSets: [],
				ruleAdds,
				ruleRemoves: [],
				ruleExtends: []
			});
		}
	);

	it.each([
		{
			name: 'another branch ref',
			rule: {
				...earlierBranchBody,
				claims: { ...earlierBranchBody.claims, ref: 'refs/heads/other' }
			},
			ruleAdds: [branchBody],
			cancellations: []
		},
		{
			name: 'an extra claim',
			rule: {
				...earlierBranchBody,
				claims: { ...earlierBranchBody.claims, environment: 'production' }
			},
			ruleAdds: [branchBody],
			cancellations: []
		},
		{
			name: 'another workflow reference',
			rule: {
				...earlierBranchBody,
				claims: {
					...earlierBranchBody.claims,
					job_workflow_ref: previousWorkflowReference
				}
			},
			ruleAdds: [branchBody],
			cancellations: []
		},
		{
			name: 'an extra action',
			rule: {
				...earlierBranchBody,
				permittedGrants: [
					buildCacheGrant({
						allow: ['push', 'root', 'attach', 'attest', 'remove'],
						root: 'github:acme/app/main/'
					})
				]
			},
			ruleAdds: [],
			cancellations: ['GitHub setup was left unchanged.']
		},
		{
			name: 'an extra grant',
			rule: {
				...earlierBranchBody,
				permittedGrants: [
					...earlierBranchBody.permittedGrants,
					buildCacheGrant({ allow: ['read'] })
				]
			},
			ruleAdds: [],
			cancellations: ['GitHub setup was left unchanged.']
		}
	])(
		'does not extend an earlier branch rule with $name',
		async ({ rule, ruleAdds, cancellations }) => {
			const { client, recorded } = setupClient({
				rules: [
					storedRule('pr', prBody),
					storedRule('branch', rule),
					storedRule('pr-close', prCloseBody)
				]
			});
			const { ui, captured } = fakeCliUi();

			await runGithubSetup(url, options, ui, client, dependencies);

			expect({
				recorded,
				cancellations: captured.cancellations
			}).toStrictEqual({
				recorded: {
					graceAdds: [],
					viewSets: [],
					ruleAdds,
					ruleRemoves: [],
					ruleExtends: []
				},
				cancellations
			});
		}
	);

	it('does not extend a disabled branch rule from an earlier release', async () => {
		const { client, recorded } = setupClient({
			rules: [
				storedRule('pr', prBody),
				oidcTrustSummarySchema.parse({
					id: 'branch',
					...earlierBranchBody,
					disabled: true
				}),
				storedRule('pr-close', prCloseBody)
			]
		});

		await runGithubSetup(url, options, reporter([]), client, dependencies);

		expect(recorded).toStrictEqual({
			graceAdds: [],
			viewSets: [],
			ruleAdds: [branchBody],
			ruleRemoves: [],
			ruleExtends: []
		});
	});

	it.each([
		{ name: 'the preset rule', current: branchBody },
		{
			name: 'an extended rule from an earlier release',
			current: {
				...earlierBranchBody,
				permittedGrants: [
					...earlierBranchBody.permittedGrants,
					...addedBranchGrants
				]
			}
		}
	])(
		'removes an earlier branch rule as a conflict beside $name',
		async ({ current }) => {
			const { client, recorded } = setupClient({
				rules: [
					storedRule('pr', prBody),
					storedRule('branch', current),
					storedRule('earlier', earlierBranchBody),
					storedRule('pr-close', prCloseBody)
				]
			});

			await runGithubSetup(
				url,
				{ ...options, yes: true },
				reporter([], { confirm: 'yes' }),
				client,
				dependencies
			);

			expect(recorded).toStrictEqual({
				graceAdds: [],
				viewSets: [],
				ruleAdds: [],
				ruleRemoves: ['earlier'],
				ruleExtends: []
			});
		}
	);

	it('extends one of two identical branch rules from an earlier release', async () => {
		const first = storedRule('earlier-a', earlierBranchBody);
		const { client, recorded } = setupClient({
			rules: [
				storedRule('pr', prBody),
				first,
				storedRule('earlier-b', earlierBranchBody),
				storedRule('pr-close', prCloseBody)
			]
		});

		await runGithubSetup(
			url,
			{ ...options, yes: true },
			reporter([], { confirm: 'yes' }),
			client,
			dependencies
		);

		expect(recorded).toStrictEqual({
			graceAdds: [],
			viewSets: [],
			ruleAdds: [],
			ruleRemoves: ['earlier-b'],
			ruleExtends: [
				{
					id: 'earlier-a',
					expected: first,
					permittedGrants: addedBranchGrants
				}
			]
		});
	});

	it('retains safe rules for a previous workflow while adding the new rules', async () => {
		const results: ResultRow[][] = [];
		const verifiedReferences: string[] = [];
		const legacyPrBody: OidcTrustAddBodyInput = {
			...previousPrBody,
			claims: {
				repository_id: String(identity.repositoryId),
				repository_owner_id: String(identity.repositoryOwnerId),
				job_workflow_ref: previousWorkflowReference
			},
			permittedGrants: previousBranchBody.permittedGrants
		};
		const { client, recorded } = setupClient({
			gracePolicies: [{ cachePrefix: '', graceSeconds: 86_400 }],
			views: [],
			rules: [
				storedRule('previous-pr', legacyPrBody),
				storedRule('previous-branch', previousBranchBody)
			]
		});

		await runGithubSetup(url, options, reporter(results), client, {
			...dependencies,
			verifyWorkflowReference({ reference }) {
				verifiedReferences.push(reference);

				return Promise.resolve();
			}
		});

		expect({
			recorded,
			outcomes: results[0],
			verifiedReferences
		}).toStrictEqual({
			recorded: {
				graceAdds: [],
				viewSets: [],
				ruleAdds: [prBody, branchBody, prCloseBody],
				ruleRemoves: [],
				ruleExtends: []
			},
			outcomes: [
				{ label: 'pull-request trust rule', value: ruleCreated },
				{ label: 'main trust rule', value: ruleCreated },
				{ label: 'merged pull-request closure trust rule', value: ruleCreated },
				{
					label: 'superseded trust rule previous-branch',
					value: `retained: main pushes and merged pull requests; ${previousWorkflowReference}`
				},
				{
					label: 'superseded trust rule previous-pr',
					value: `retained: pull requests and main pushes and merged pull requests; ${previousWorkflowReference}`
				}
			],
			verifiedReferences: [pinnedWorkflowReference, previousWorkflowReference]
		});
	});

	it('verifies a previous release before accepting it as an overlap', async () => {
		const { client, recorded } = setupClient({
			rules: [
				storedRule('previous-pr', previousPrBody),
				storedRule('previous-branch', previousBranchBody)
			]
		});

		await expect(
			runGithubSetup(url, options, reporter([]), client, {
				...dependencies,
				verifyWorkflowReference({ reference }) {
					return reference === previousWorkflowReference
						? Promise.reject(
								new WorkflowReferenceMutableError(reference, 'refs/tags/v1.2.2')
							)
						: Promise.resolve();
				}
			})
		).rejects.toBeInstanceOf(WorkflowReferenceMutableError);
		expect(recorded).toStrictEqual({
			graceAdds: [],
			viewSets: [],
			ruleAdds: [],
			ruleRemoves: [],
			ruleExtends: []
		});
	});

	it('offers safe previous-workflow rules for optional removal after applying', async () => {
		const results: ResultRow[][] = [];
		const { ui, captured } = fakeCliUi({
			interactive: true,
			multiSelects: [['previous-pr', 'previous-branch']]
		});
		const { client, recorded } = setupClient({
			gracePolicies: [{ cachePrefix: '', graceSeconds: 86_400 }],
			views: [],
			rules: [
				storedRule('previous-pr', previousPrBody),
				storedRule('previous-branch', previousBranchBody)
			]
		});

		await runGithubSetup(
			url,
			options,
			{ ...ui, reporter: () => capturingReporter(results) },
			client,
			dependencies
		);

		expect({
			recorded,
			prompts: captured.multiSelects,
			outcomes: results[0]
		}).toStrictEqual({
			recorded: {
				graceAdds: [],
				viewSets: [],
				ruleAdds: [prBody, branchBody, prCloseBody],
				ruleRemoves: ['previous-branch', 'previous-pr'],
				ruleExtends: []
			},
			prompts: [
				{
					message: 'Remove superseded trust rules?',
					entries: [
						{
							value: 'previous-branch',
							label: 'main pushes and merged pull requests (previous-branch)',
							hint: previousWorkflowReference
						},
						{
							value: 'previous-pr',
							label:
								'pull requests and main pushes and merged pull requests (previous-pr)',
							hint: previousWorkflowReference
						}
					],
					initialValues: []
				}
			],
			outcomes: [
				{ label: 'pull-request trust rule', value: ruleCreated },
				{ label: 'main trust rule', value: ruleCreated },
				{ label: 'merged pull-request closure trust rule', value: ruleCreated },
				{
					label: 'superseded trust rule previous-branch',
					value: `removed: main pushes and merged pull requests; ${previousWorkflowReference}`
				},
				{
					label: 'superseded trust rule previous-pr',
					value: `removed: pull requests and main pushes and merged pull requests; ${previousWorkflowReference}`
				}
			]
		});
	});

	it('cancels before any write when the conflict confirmation is declined', async () => {
		const conflict = storedRule('conflict', {
			...prBody,
			claims: {
				repository_id: String(identity.repositoryId),
				repository_owner_id: String(identity.repositoryOwnerId),
				ref: 'refs/pull/42/merge',
				job_workflow_ref: pinnedWorkflowReference
			},
			permittedGrants: previousPrBody.permittedGrants
		});
		const { ui, captured } = fakeCliUi({
			interactive: true,
			confirm: 'no'
		});
		const { client, recorded } = setupClient({
			rules: [conflict]
		});

		await runGithubSetup(url, options, ui, client, dependencies);
		expect({
			recorded,
			confirms: captured.confirms,
			multiSelects: captured.multiSelects,
			cancellations: captured.cancellations
		}).toStrictEqual({
			recorded: {
				graceAdds: [],
				viewSets: [],
				ruleAdds: [],
				ruleRemoves: [],
				ruleExtends: []
			},
			confirms: [
				{
					message: 'Remove all conflicting trust rules to continue?',
					detail: `pull requests (conflict): ${pinnedWorkflowReference}`
				}
			],
			multiSelects: [],
			cancellations: ['GitHub setup was left unchanged.']
		});
	});

	it('cancels conflicting-rule removal in a non-interactive run without --yes', async () => {
		const conflict = storedRule('conflict', {
			...branchBody,
			permittedGrants: prBody.permittedGrants
		});
		const { ui, captured } = fakeCliUi({});
		const { client, recorded } = setupClient({ rules: [conflict] });

		await runGithubSetup(url, options, ui, client, dependencies);
		expect({
			recorded,
			confirms: captured.confirms,
			cancellations: captured.cancellations
		}).toStrictEqual({
			recorded: {
				graceAdds: [],
				viewSets: [],
				ruleAdds: [],
				ruleRemoves: [],
				ruleExtends: []
			},
			confirms: [
				{
					message: 'Remove all conflicting trust rules to continue?',
					detail: `main pushes and merged pull requests (conflict): ${pinnedWorkflowReference}`
				}
			],
			cancellations: ['GitHub setup was left unchanged.']
		});
	});

	it('retains a rule pinning claims setup cannot check in an unattended run', async () => {
		const results: ResultRow[][] = [];
		const dispatch = storedRule('dispatch', {
			...branchBody,
			claims: {
				...branchBody.claims,
				event_name: 'workflow_dispatch'
			},
			permittedGrants: prBody.permittedGrants
		});
		const { client, recorded } = setupClient({
			gracePolicies: [{ cachePrefix: '', graceSeconds: 86_400 }],
			views: [],
			rules: [dispatch]
		});

		await runGithubSetup(
			url,
			{ ...options, yes: true },
			reporter(results),
			client,
			dependencies
		);

		expect({ recorded, outcomes: results[0] }).toStrictEqual({
			recorded: {
				graceAdds: [],
				viewSets: [],
				ruleAdds: [prBody, branchBody, prCloseBody],
				ruleRemoves: [],
				ruleExtends: []
			},
			outcomes: [
				{
					label: 'possibly conflicting trust rule dispatch',
					value: `retained: main pushes; ${pinnedWorkflowReference}; setup cannot check event_name`
				},
				{ label: 'pull-request trust rule', value: ruleCreated },
				{ label: 'main trust rule', value: ruleCreated },
				{ label: 'merged pull-request closure trust rule', value: ruleCreated }
			]
		});
	});

	it('offers rules setup cannot check for optional removal interactively', async () => {
		const results: ResultRow[][] = [];
		const dispatch = storedRule('dispatch', {
			...branchBody,
			claims: {
				...branchBody.claims,
				event_name: 'workflow_dispatch'
			},
			permittedGrants: prBody.permittedGrants
		});
		const { ui, captured } = fakeCliUi({
			interactive: true,
			multiSelects: [['dispatch']]
		});
		const { client, recorded } = setupClient({
			gracePolicies: [{ cachePrefix: '', graceSeconds: 86_400 }],
			views: [],
			rules: [dispatch]
		});

		await runGithubSetup(
			url,
			options,
			{ ...ui, reporter: () => capturingReporter(results) },
			client,
			dependencies
		);

		expect({
			recorded,
			prompts: captured.multiSelects,
			outcomes: results[0]
		}).toStrictEqual({
			recorded: {
				graceAdds: [],
				viewSets: [],
				ruleAdds: [prBody, branchBody, prCloseBody],
				ruleRemoves: ['dispatch'],
				ruleExtends: []
			},
			prompts: [
				{
					message: 'Remove trust rules that may also match the new workflow?',
					entries: [
						{
							value: 'dispatch',
							label: 'main pushes (dispatch)',
							hint: `${pinnedWorkflowReference} (setup cannot check event_name)`
						}
					],
					initialValues: []
				}
			],
			outcomes: [
				{
					label: 'possibly conflicting trust rule dispatch',
					value: `removed: main pushes; ${pinnedWorkflowReference}; setup cannot check event_name`
				},
				{ label: 'pull-request trust rule', value: ruleCreated },
				{ label: 'main trust rule', value: ruleCreated },
				{ label: 'merged pull-request closure trust rule', value: ruleCreated }
			]
		});
	});

	it('refuses an immutable owner-rule conflict before writing', async () => {
		const owner = storedRule('owner', {
			...prBody,
			claims: { sub: 'repo:acme/app:pull_request' },
			permittedGrants: [{ type: 'cupboard_wildcard' }]
		});
		const { client, recorded } = setupClient({ rules: [owner] });

		await expect(
			runGithubSetup(url, options, reporter([]), client, dependencies)
		).rejects.toBeInstanceOf(GithubSetupOwnerRuleConflictError);
		expect(recorded).toStrictEqual({
			graceAdds: [],
			viewSets: [],
			ruleAdds: [],
			ruleRemoves: [],
			ruleExtends: []
		});
	});

	it('ignores an owner rule whose subject names a different repository', async () => {
		const results: ResultRow[][] = [];
		const owner = storedRule('owner', {
			...prBody,
			claims: { sub: 'repo:acme/infra:ref:refs/heads/main' },
			permittedGrants: [{ type: 'cupboard_wildcard' }]
		});
		const { client, recorded } = setupClient({ rules: [owner] });

		await runGithubSetup(url, options, reporter(results), client, dependencies);

		expect({ recorded, outcomes: results[0] }).toStrictEqual({
			recorded: {
				graceAdds: [],
				viewSets: [],
				ruleAdds: [prBody, branchBody, prCloseBody],
				ruleRemoves: [],
				ruleExtends: []
			},
			outcomes: [
				{ label: 'pull-request trust rule', value: ruleCreated },
				{ label: 'main trust rule', value: ruleCreated },
				{ label: 'merged pull-request closure trust rule', value: ruleCreated }
			]
		});
	});

	it('does not offer a disjoint immutable owner rule for cleanup', async () => {
		const owner = storedRule('owner', {
			...prBody,
			claims: { job_workflow_ref: previousWorkflowReference },
			permittedGrants: [{ type: 'cupboard_wildcard' }]
		});
		const { ui, captured } = fakeCliUi({
			interactive: true,
			multiSelects: [['owner']]
		});
		const { client, recorded } = setupClient({
			gracePolicies: [{ cachePrefix: '', graceSeconds: 86_400 }],
			views: [],
			rules: [
				owner,
				storedRule('pr', prBody),
				storedRule('branch', branchBody),
				storedRule('pr-close', prCloseBody)
			]
		});

		await runGithubSetup(url, options, ui, client, dependencies);

		expect({ recorded, prompts: captured.multiSelects }).toStrictEqual({
			recorded: {
				graceAdds: [],
				viewSets: [],
				ruleAdds: [],
				ruleRemoves: [],
				ruleExtends: []
			},
			prompts: []
		});
	});

	it('removes every conflict once the confirmation is accepted', async () => {
		const results: ResultRow[][] = [];
		const conflict = storedRule('conflict', {
			...prBody,
			permittedGrants: branchBody.permittedGrants
		});
		const { ui, captured } = fakeCliUi({
			interactive: true,
			confirm: 'yes'
		});
		const { client, recorded } = setupClient({
			gracePolicies: [{ cachePrefix: '', graceSeconds: 86_400 }],
			views: [],
			rules: [conflict, storedRule('branch', branchBody)]
		});

		await runGithubSetup(
			url,
			options,
			{ ...ui, reporter: () => capturingReporter(results) },
			client,
			dependencies
		);

		expect({ recorded, confirms: captured.confirms }).toStrictEqual({
			recorded: {
				graceAdds: [],
				viewSets: [],
				ruleAdds: [prBody, prCloseBody],
				ruleRemoves: ['conflict'],
				ruleExtends: []
			},
			confirms: [
				{
					message: 'Remove all conflicting trust rules to continue?',
					detail: `pull requests and main pushes and merged pull requests (conflict): ${pinnedWorkflowReference}`
				}
			]
		});
	});

	it('leaves the conflicting rule in place when a rule add fails', async () => {
		const failure = new Error('rule add failed');
		const conflict = storedRule('conflict', {
			...prBody,
			permittedGrants: branchBody.permittedGrants
		});
		const { client, recorded } = setupClient({ rules: [conflict] });
		const failingClient: GithubSetupClient = {
			...client,
			oidcTrust: {
				...client.oidcTrust,
				add: () => Promise.reject(failure)
			}
		};

		await expect(
			runGithubSetup(
				url,
				options,
				reporter([], { confirm: 'yes' }),
				failingClient,
				dependencies
			)
		).rejects.toBe(failure);
		expect(recorded).toStrictEqual({
			graceAdds: [],
			viewSets: [],
			ruleAdds: [],
			ruleRemoves: [],
			ruleExtends: []
		});
	});

	it('removes conflicts with --yes, applies new rules and retains safe rules', async () => {
		const results: ResultRow[][] = [];
		const conflict = storedRule('conflict', {
			...prBody,
			claims: {
				repository_id: String(identity.repositoryId),
				repository_owner_id: String(identity.repositoryOwnerId),
				job_workflow_ref: pinnedWorkflowReference
			},
			permittedGrants: previousPrBody.permittedGrants
		});
		const { client, recorded } = setupClient({
			gracePolicies: [{ cachePrefix: '', graceSeconds: 86_400 }],
			views: [],
			rules: [
				conflict,
				storedRule('previous-pr', previousPrBody),
				storedRule('previous-branch', previousBranchBody)
			]
		});

		await runGithubSetup(
			url,
			{ ...options, yes: true },
			reporter(results, { confirm: 'yes' }),
			client,
			dependencies
		);

		expect({
			recorded,
			outcomes: results[0]
		}).toStrictEqual({
			recorded: {
				graceAdds: [],
				viewSets: [],
				ruleAdds: [prBody, branchBody, prCloseBody],
				ruleRemoves: ['conflict'],
				ruleExtends: []
			},
			outcomes: [
				{
					label: 'conflicting trust rule conflict',
					value: `removed: pull requests and main pushes and merged pull requests; ${pinnedWorkflowReference}`
				},
				{ label: 'pull-request trust rule', value: ruleCreated },
				{ label: 'main trust rule', value: ruleCreated },
				{ label: 'merged pull-request closure trust rule', value: ruleCreated },
				{
					label: 'superseded trust rule previous-branch',
					value: `retained: main pushes and merged pull requests; ${previousWorkflowReference}`
				},
				{
					label: 'superseded trust rule previous-pr',
					value: `retained: pull requests and main pushes and merged pull requests; ${previousWorkflowReference}`
				}
			]
		});
	});

	it('warns that a retained rule follows a movable workflow reference', async () => {
		const results: ResultRow[][] = [];
		const verifiedReferences: string[] = [];
		const legacy = storedRule('legacy', {
			...prBody,
			claims: {
				repository_id: String(identity.repositoryId),
				repository_owner_id: String(identity.repositoryOwnerId),
				job_workflow_ref: movableWorkflowReference
			},
			permittedGrants: prBody.permittedGrants
		});
		const { ui, captured } = fakeCliUi({
			interactive: true,
			multiSelects: [[]]
		});
		const { client, recorded } = setupClient({
			gracePolicies: [{ cachePrefix: '', graceSeconds: 86_400 }],
			views: [],
			rules: [legacy]
		});

		await runGithubSetup(
			url,
			options,
			{ ...ui, reporter: () => capturingReporter(results) },
			client,
			{
				...dependencies,
				verifyWorkflowReference({ reference }) {
					verifiedReferences.push(reference);

					return Promise.resolve();
				}
			}
		);

		expect({
			recorded,
			prompts: captured.multiSelects,
			outcomes: results[0],
			verifiedReferences
		}).toStrictEqual({
			recorded: {
				graceAdds: [],
				viewSets: [],
				ruleAdds: [prBody, branchBody, prCloseBody],
				ruleRemoves: [],
				ruleExtends: []
			},
			prompts: [
				{
					message: 'Remove superseded trust rules?',
					entries: [
						{
							value: 'legacy',
							label:
								'pull requests and main pushes and merged pull requests (legacy)',
							hint: `${movableWorkflowReference} (trusts future edits to the workflow)`
						}
					],
					initialValues: []
				}
			],
			outcomes: [
				{ label: 'pull-request trust rule', value: ruleCreated },
				{ label: 'main trust rule', value: ruleCreated },
				{ label: 'merged pull-request closure trust rule', value: ruleCreated },
				{
					label: 'superseded trust rule legacy',
					value: `retained: pull requests and main pushes and merged pull requests; ${movableWorkflowReference}; trusts future edits to the workflow`
				}
			],
			verifiedReferences: [pinnedWorkflowReference]
		});
	});

	it('reports a rule matching other workflow references instead of skipping it', async () => {
		const results: ResultRow[][] = [];
		const verifiedReferences: string[] = [];
		const legacy = oidcTrustSummarySchema.parse({
			id: 'legacy',
			issuer: prBody.issuer,
			audience: prBody.audience,
			claims: {
				repository_id: String(identity.repositoryId),
				repository_owner_id: String(identity.repositoryOwnerId),
				job_workflow_ref: { pattern: '^other/.*$' }
			},
			permittedGrants: prBody.permittedGrants,
			disabled: false
		});
		const { client, recorded } = setupClient({
			gracePolicies: [{ cachePrefix: '', graceSeconds: 86_400 }],
			views: [],
			rules: [legacy]
		});

		await runGithubSetup(url, options, reporter(results), client, {
			...dependencies,
			verifyWorkflowReference({ reference }) {
				verifiedReferences.push(reference);

				return Promise.resolve();
			}
		});

		expect({
			recorded,
			outcomes: results[0],
			verifiedReferences
		}).toStrictEqual({
			recorded: {
				graceAdds: [],
				viewSets: [],
				ruleAdds: [prBody, branchBody, prCloseBody],
				ruleRemoves: [],
				ruleExtends: []
			},
			outcomes: [
				{ label: 'pull-request trust rule', value: ruleCreated },
				{ label: 'main trust rule', value: ruleCreated },
				{ label: 'merged pull-request closure trust rule', value: ruleCreated },
				{
					label: 'superseded trust rule legacy',
					value:
						'retained: pull requests and main pushes and merged pull requests; workflow references matching ^other/.*$'
				}
			],
			verifiedReferences: [pinnedWorkflowReference]
		});
	});

	it.each([
		{
			kind: 'generic',
			removalFailure: new Error('remove failed'),
			earlierFailure: undefined,
			exitCode: 1
		},
		{
			kind: 'temporary',
			removalFailure: new AdminApiTransientError(503, 'SERVICE_UNAVAILABLE'),
			earlierFailure: undefined,
			exitCode: 75
		},
		{
			kind: 'session',
			removalFailure: new SessionRejectedError(),
			earlierFailure: undefined,
			exitCode: 77
		},
		{
			kind: 'scope',
			removalFailure: new ScopeForbiddenError(),
			earlierFailure: undefined,
			exitCode: 77
		},
		{
			kind: 'temporary after generic',
			removalFailure: new AdminApiTransientError(503, 'SERVICE_UNAVAILABLE'),
			earlierFailure: new Error('earlier removal failed'),
			exitCode: 75
		},
		{
			kind: 'scope after generic',
			removalFailure: new ScopeForbiddenError(),
			earlierFailure: new Error('earlier removal failed'),
			exitCode: 77
		},
		{
			kind: 'session after temporary',
			removalFailure: new SessionRejectedError(),
			earlierFailure: new AdminApiTransientError(503, 'SERVICE_UNAVAILABLE'),
			exitCode: 77
		}
	])(
		'reports applied configuration and preserves a $kind removal failure',
		async ({ removalFailure, earlierFailure, exitCode }) => {
			const results: ResultRow[][] = [];
			const { ui } = fakeCliUi({
				interactive: true,
				multiSelects: [['previous-branch', 'previous-pr']]
			});
			const { client, recorded } = setupClient({
				gracePolicies: [{ cachePrefix: '', graceSeconds: 86_400 }],
				views: [],
				rules: [
					storedRule('previous-pr', previousPrBody),
					storedRule('previous-branch', previousBranchBody)
				]
			});
			const failingClient: GithubSetupClient = {
				...client,
				oidcTrust: {
					...client.oidcTrust,
					remove: (input) => {
						if (input.id === 'previous-pr') {
							return Promise.reject(removalFailure);
						}
						if (earlierFailure !== undefined) {
							return Promise.reject(earlierFailure);
						}
						return client.oidcTrust.remove(input);
					}
				}
			};

			let failure: unknown;
			try {
				await runGithubSetup(
					url,
					options,
					{ ...ui, reporter: () => capturingReporter(results) },
					failingClient,
					dependencies
				);
			} catch (error) {
				failure = error;
			}

			expectRemovalError(failure);
			expect({
				ruleIds: failure.ruleIds,
				cause: failure.cause,
				exitCode: cliExitCode(failure, 130),
				recorded,
				outcomes: results[0]
			}).toStrictEqual({
				ruleIds:
					earlierFailure === undefined
						? ['previous-pr']
						: ['previous-branch', 'previous-pr'],
				cause: removalFailure,
				exitCode,
				recorded: {
					graceAdds: [],
					viewSets: [],
					ruleAdds: [prBody, branchBody, prCloseBody],
					ruleRemoves: earlierFailure === undefined ? ['previous-branch'] : [],
					ruleExtends: []
				},
				outcomes: [
					{ label: 'pull-request trust rule', value: ruleCreated },
					{ label: 'main trust rule', value: ruleCreated },
					{
						label: 'merged pull-request closure trust rule',
						value: ruleCreated
					},
					{
						label: 'superseded trust rule previous-branch',
						value:
							earlierFailure === undefined
								? `removed: main pushes and merged pull requests; ${previousWorkflowReference}`
								: `retained: main pushes and merged pull requests; ${previousWorkflowReference}; the removal failed`
					},
					{
						label: 'superseded trust rule previous-pr',
						value: `retained: pull requests and main pushes and merged pull requests; ${previousWorkflowReference}; the removal failed`
					}
				]
			});
		}
	);

	it('replaces an exact rule admitted by a new tag pattern', async () => {
		const patternDetail = String.raw`workflow references matching ^underwhelmingperformance/cupboard/\.github/workflows/cupboard-flake-publish\.yml@refs/tags/v[^/]*$`;
		const patternReference =
			'underwhelmingperformance/cupboard/.github/workflows/cupboard-flake-publish.yml@refs/tags/v*';
		const patternPrBody = githubPrAddBody(url, identity, {
			repo: options.repo,
			jobWorkflowRef: patternReference
		});
		const patternBranchBody = githubBranchAddBody(url, identity, {
			shouldGrantBuildInputs: true,
			repo: options.repo,
			branch: options.branch,
			jobWorkflowRef: patternReference
		});
		const exactRule = storedRule('exact', {
			...prBody,
			permittedGrants: [{ type: 'cupboard_wildcard' }]
		});
		const results: ResultRow[][] = [];
		const { client, recorded } = setupClient({
			gracePolicies: [{ cachePrefix: '', graceSeconds: 86_400 }],
			views: [],
			rules: [exactRule]
		});

		await runGithubSetup(
			url,
			{ ...options, workflowRef: patternReference, yes: true },
			reporter(results, { confirm: 'yes' }),
			client,
			{
				...dependencies,
				verifyWorkflowReference: () =>
					Promise.reject(new Error('pattern verification should not run'))
			}
		);

		expect({ recorded, outcomes: results[0] }).toStrictEqual({
			recorded: {
				graceAdds: [],
				viewSets: [],
				ruleAdds: [
					patternPrBody,
					patternBranchBody,
					githubPrCloseAddBody(url, identity, {
						repo: options.repo,
						jobWorkflowRef: patternReference
					})
				],
				ruleRemoves: ['exact'],
				ruleExtends: []
			},
			outcomes: [
				{
					label: 'conflicting trust rule exact',
					value: `removed: pull requests and main pushes and merged pull requests; ${pinnedWorkflowReference}`
				},
				{
					label: 'pull-request trust rule',
					value: `created: ${patternDetail}`
				},
				{ label: 'main trust rule', value: `created: ${patternDetail}` },
				{
					label: 'merged pull-request closure trust rule',
					value: `created: ${patternDetail}`
				}
			]
		});
	});

	it.each([
		['a broader tag pattern', 'v2*', 'v*', ['previous-pattern']],
		['a narrower tag pattern', 'v*', 'v2*', ['previous-pattern']],
		['a disjoint tag pattern', 'v1*', 'v2*', []]
	])(
		'handles %s deterministically',
		async (_name, previousGlob, desiredGlob, expectedRemovals) => {
			const workflow =
				'underwhelmingperformance/cupboard/.github/workflows/cupboard-flake-publish.yml';
			const previousReference = `${workflow}@refs/tags/${previousGlob}`;
			const desiredReference = `${workflow}@refs/tags/${desiredGlob}`;
			const desiredPrBody = githubPrAddBody(url, identity, {
				repo: options.repo,
				jobWorkflowRef: desiredReference
			});
			const desiredBranchBody = githubBranchAddBody(url, identity, {
				shouldGrantBuildInputs: true,
				repo: options.repo,
				branch: options.branch,
				jobWorkflowRef: desiredReference
			});
			const previousRule = storedRule('previous-pattern', {
				...githubPrAddBody(url, identity, {
					repo: options.repo,
					jobWorkflowRef: previousReference
				}),
				permittedGrants: [{ type: 'cupboard_wildcard' }]
			});
			const { client, recorded } = setupClient({
				gracePolicies: [{ cachePrefix: '', graceSeconds: 86_400 }],
				views: [],
				rules: [previousRule]
			});

			await runGithubSetup(
				url,
				{ ...options, workflowRef: desiredReference, yes: true },
				reporter([], { confirm: 'yes' }),
				client,
				{
					...dependencies,
					verifyWorkflowReference: () =>
						Promise.reject(new Error('pattern verification should not run'))
				}
			);

			expect(recorded).toStrictEqual({
				graceAdds: [],
				viewSets: [],
				ruleAdds: [
					desiredPrBody,
					desiredBranchBody,
					githubPrCloseAddBody(url, identity, {
						repo: options.repo,
						jobWorkflowRef: desiredReference
					})
				],
				ruleRemoves: expectedRemovals,
				ruleExtends: []
			});
		}
	);

	it('stores tag-pattern rules without probing GitHub', async () => {
		const patternReference =
			'underwhelmingperformance/cupboard/.github/workflows/cupboard-flake-publish.yml@refs/tags/v*';
		const patternPrBody = githubPrAddBody(url, identity, {
			repo: options.repo,
			jobWorkflowRef: patternReference
		});
		const patternBranchBody = githubBranchAddBody(url, identity, {
			shouldGrantBuildInputs: true,
			repo: options.repo,
			branch: options.branch,
			jobWorkflowRef: patternReference
		});
		const results: ResultRow[][] = [];
		const { client, recorded } = setupClient({
			gracePolicies: [{ cachePrefix: '', graceSeconds: 86_400 }],
			views: [],
			rules: [
				storedRule('pattern-pr', patternPrBody),
				storedRule('pattern-branch', patternBranchBody),
				storedRule(
					'pattern-close',
					githubPrCloseAddBody(url, identity, {
						repo: options.repo,
						jobWorkflowRef: patternReference
					})
				)
			]
		});

		await runGithubSetup(
			url,
			{ ...options, workflowRef: patternReference },
			reporter(results),
			client,
			{
				...dependencies,
				verifyWorkflowReference: () =>
					Promise.reject(new Error('pattern verification should not run'))
			}
		);

		expect({ recorded, outcomes: results[0] }).toStrictEqual({
			recorded: {
				graceAdds: [],
				viewSets: [],
				ruleAdds: [],
				ruleRemoves: [],
				ruleExtends: []
			},
			outcomes: [
				{ label: 'pull-request trust rule', value: 'unchanged' },
				{ label: 'main trust rule', value: 'unchanged' },
				{ label: 'merged pull-request closure trust rule', value: 'unchanged' }
			]
		});
	});
});

describe('registerGithubCommands', () => {
	it.each(['setup', 'check'])(
		'validates repository syntax before the %s handler',
		async (commandName) => {
			const program = new Command();
			registerGithubCommands(program);
			const command = program.commands
				.find((entry) => entry.name() === 'github')
				?.commands.find((entry) => entry.name() === commandName);
			if (command === undefined) {
				throw new Error(`Missing github ${commandName} command`);
			}
			const handlers: string[] = [];
			command.action(() => {
				handlers.push(commandName);
			});
			let result: { exitCode: number; message: string } | undefined;
			try {
				await program.parseAsync(
					[
						'github',
						commandName,
						url.href,
						'--repo',
						'owner/repo/extra',
						'--workflow-ref',
						`acme/app/.github/workflows/publish.yml@${'a'.repeat(40)}`
					],
					{ from: 'user' }
				);
			} catch (error) {
				if (!(error instanceof InvalidRepositoryError)) {
					throw error;
				}
				result = { exitCode: error.exitCode, message: error.message };
			}
			expect({ handlers, result }).toStrictEqual({
				handlers: [],
				result: {
					exitCode: 2,
					message: "--repo must be <owner>/<name>, got 'owner/repo/extra'."
				}
			});
		}
	);

	it.each([
		{
			command: 'setup',
			workflowFlag: '--workflow-ref',
			accessFlag: '--cache-access-mode'
		},
		{
			command: 'setup',
			workflowFlag: '--job-workflow-ref',
			accessFlag: '--access'
		},
		{ command: 'check', workflowFlag: '--workflow-ref', accessFlag: undefined },
		{
			command: 'check',
			workflowFlag: '--job-workflow-ref',
			accessFlag: undefined
		}
	])(
		'parses compatible vocabulary for $command with $workflowFlag',
		async ({ command, workflowFlag, accessFlag }) => {
			const program = new Command().exitOverride();
			registerGithubCommands(program);
			const selected = program.commands[0]?.commands.find(
				(candidate) => candidate.name() === command
			);
			let parsed: unknown;
			selected?.action((_url: URL, options: unknown) => {
				parsed = options;
			});
			const workflowReference = `acme/app/.github/workflows/publish.yml@${'a'.repeat(40)}`;
			await program.parseAsync(
				[
					'github',
					command,
					url.href,
					'--repo',
					'acme/app',
					workflowFlag,
					workflowReference,
					...(accessFlag === undefined ? [] : [accessFlag, 'private'])
				],
				{ from: 'user' }
			);
			expect(parsed).toStrictEqual({
				repo: 'acme/app',
				workflowRef: workflowReference,
				...(command === 'setup' && {
					branch: 'main',
					cacheAccessMode: 'private'
				})
			});
		}
	);

	it('offers generic conflict confirmation without a retirement flag', () => {
		const program = new Command();
		registerGithubCommands(program);
		const github = program.commands.find(
			(command) => command.name() === 'github'
		);
		const setup = github?.commands.find(
			(command) => command.name() === 'setup'
		);

		expect(setup?.options.map((option) => option.flags)).toStrictEqual([
			'--repo <owner/name>',
			'--branch <name>',
			'--job-workflow-ref, --workflow-ref <owner/repo/path@ref>',
			'--allow-branch-workflow',
			'-y, --yes',
			'--access-key <key>',
			'--trusted-contributor-reuse',
			'--access, --cache-access-mode <mode>'
		]);
	});

	it('refuses setup without --workflow-ref', async () => {
		const stderr: string[] = [];
		const program = new Command();
		program.exitOverride();
		program.configureOutput({
			writeErr: (message) => {
				stderr.push(message);
			}
		});
		registerGithubCommands(program);

		await expect(
			program.parseAsync(['github', 'setup', url.href, '--repo', 'acme/app'], {
				from: 'user'
			})
		).rejects.toMatchObject({
			code: 'commander.missingMandatoryOptionValue'
		});
		expect(stderr).toHaveLength(1);
	});

	it('uses workflow discovery when --workflow-ref is absent', () => {
		const program = new Command();
		registerGithubCommands(program);
		const github = program.commands.find(
			(command) => command.name() === 'github'
		);
		const check = github?.commands.find(
			(command) => command.name() === 'check'
		);

		expect(
			check?.options.map((option) => ({
				flags: option.flags,
				mandatory: option.mandatory
			}))
		).toStrictEqual([
			{ flags: '--repo <owner/name>', mandatory: true },
			{ flags: '--branch <name>', mandatory: false },
			{
				flags: '--job-workflow-ref, --workflow-ref <owner/repo/path@ref>',
				mandatory: false
			},
			{ flags: '--fix', mandatory: false },
			{ flags: '--allow-branch-workflow', mandatory: false },
			{ flags: '-y, --yes', mandatory: false },
			{ flags: '--trust-scope <scope>', mandatory: false },
			{ flags: '--tag-pattern <glob>', mandatory: false },
			{ flags: '--root-prefix <value>', mandatory: false },
			{ flags: '--access-key <key>', mandatory: false }
		]);
	});

	it('rejects repair options with an explicit workflow reference', async () => {
		const program = new Command();
		registerGithubCommands(program);

		await expect(
			program.parseAsync(
				[
					'github',
					'check',
					url.href,
					'--repo',
					'acme/app',
					'--workflow-ref',
					pinnedWorkflowReference,
					'--fix'
				],
				{ from: 'user' }
			)
		).rejects.toBeInstanceOf(GithubCheckOptionError);
	});

	it('validates trust scope before running the check', async () => {
		const program = new Command();
		registerGithubCommands(program);
		const check = program.commands
			.find((command) => command.name() === 'github')
			?.commands.find((command) => command.name() === 'check');
		const stderr: string[] = [];
		check?.exitOverride();
		check?.configureOutput({
			writeErr: (message) => {
				stderr.push(message);
			}
		});

		await expect(
			program.parseAsync(
				[
					'github',
					'check',
					url.href,
					'--repo',
					'acme/app',
					'--fix',
					'--trust-scope',
					'unknown'
				],
				{ from: 'user' }
			)
		).rejects.toMatchObject({ code: 'commander.invalidArgument' });
		expect(stderr).toHaveLength(1);
	});

	it('passes --fix and the selected trust scope to the discovered repair', async () => {
		const result: DiscoveredGithubCheckResult = {
			discovery: { revision: 'a'.repeat(40), jobs: [], unverified: [] },
			identity,
			branch: 'main',
			repairableJobs: [],
			verifiedWorkflowReferences: new Set(),
			jobs: [
				{
					caller: '.github/workflows/publish.yml',
					job: 'publish',
					status: 'failed',
					findings: [
						{
							trigger: 'push',
							finding: new RepositoryTrustRuleMissingFinding('trust rule')
						}
					]
				}
			]
		};
		const inspected: unknown[] = [];
		const repaired: unknown[] = [];
		const program = new Command();
		registerGithubCommands(program, {
			inspectDiscoveredGithubCheck: (_url, options) => {
				inspected.push(options);

				return Promise.resolve(result);
			},
			runDiscoveredGithubRepair: (_url, options) => {
				repaired.push(options);

				return Promise.resolve();
			}
		});

		await program.parseAsync(
			[
				'github',
				'check',
				url.href,
				'--repo',
				'acme/app',
				'--fix',
				'--allow-branch-workflow',
				'--trust-scope',
				'exact'
			],
			{ from: 'user' }
		);

		expect({ inspected, repaired }).toStrictEqual({
			inspected: [{ repo: 'acme/app', isFixRequested: true }],
			repaired: [
				{
					repo: 'acme/app',
					fix: true,
					trustScope: 'exact',
					allowBranchWorkflow: true
				}
			]
		});
	});

	it('rejects --root-prefix in discovery mode with a check usage error', async () => {
		const program = new Command();
		registerGithubCommands(program);

		await expect(
			program.parseAsync(
				[
					'github',
					'check',
					url.href,
					'--repo',
					'acme/app',
					'--root-prefix',
					'github:acme/app/main'
				],
				{ from: 'user' }
			)
		).rejects.toBeInstanceOf(GithubCheckOptionError);
	});
});

it.each([
	{ status: 200, access: 'public' },
	{ status: 401, access: 'private' }
] as const)(
	'probes $access cache access without credentials',
	async ({ status, access }) => {
		const requests: { url: string; authorization: string | undefined }[] = [];
		const probe = cacheAccessFetcher({
			fetch: (input, init) => {
				const url =
					input instanceof URL
						? input.href
						: typeof input === 'string'
							? input
							: input.url;
				requests.push({
					url,
					authorization:
						new Headers(init?.headers).get('authorization') ?? undefined
				});

				const body =
					status === 200
						? new CacheInfo(
								servedStoreDirectory,
								true,
								cachePrioritySchema.parse(40)
							).render()
						: undefined;

				return Promise.resolve(new Response(body, { status }));
			}
		});

		expect({
			access: await probe(new URL('https://cupboard.example/t/acme')),
			requests
		}).toStrictEqual({
			access,
			requests: [
				{
					url: 'https://cupboard.example/t/acme/nix-cache-info',
					authorization: undefined
				}
			]
		});
	}
);

it.each([
	{
		response: 'a public cache',
		status: StatusCodes.OK,
		header: 'path-info-v1 dependency-sources-v1',
		capabilities: ['path-info-v1', 'dependency-sources-v1']
	},
	{
		response: 'the refusal of a private cache',
		status: StatusCodes.UNAUTHORIZED,
		header: 'path-info-v1 dependency-sources-v1',
		capabilities: ['path-info-v1', 'dependency-sources-v1']
	},
	{
		response: 'a cache that does not exist yet',
		status: StatusCodes.NOT_FOUND,
		header: 'path-info-v1 dependency-sources-v1',
		capabilities: ['path-info-v1', 'dependency-sources-v1']
	},
	{
		response: 'an older server',
		status: StatusCodes.UNAUTHORIZED,
		header: undefined,
		capabilities: []
	}
])(
	'reads the read capabilities that $response lists without credentials',
	async ({ status, header, capabilities }) => {
		const requests: { url: string; authorization: string | undefined }[] = [];
		const probe = cacheReadCapabilitiesFetcher({
			fetch: (input, init) => {
				requests.push({
					url: new Request(input).url,
					authorization:
						new Headers(init?.headers).get('authorization') ?? undefined
				});

				return Promise.resolve(
					new Response(undefined, {
						status,
						headers:
							header === undefined
								? {}
								: { [cacheMetadataCapabilityHeader]: header }
					})
				);
			}
		});

		expect({
			capabilities: [
				...(await probe(new URL('https://cupboard.example/t/acme/cache/ci')))
			],
			requests
		}).toStrictEqual({
			capabilities,
			requests: [
				{
					url: 'https://cupboard.example/t/acme/cache/ci/nix-cache-info',
					authorization: undefined
				}
			]
		});
	}
);

it.each([
	{ response: 'a server error', status: StatusCodes.INTERNAL_SERVER_ERROR },
	{ response: 'an edge error page', status: 520 }
])(
	'refuses $response in place of the read capabilities',
	async ({ status }) => {
		const probe = cacheReadCapabilitiesFetcher({
			fetch: () =>
				Promise.resolve(
					new Response('<html>Error</html>', {
						status,
						headers: { [cacheMetadataCapabilityHeader]: 'path-info-v1' }
					})
				)
		});
		const target = new URL(
			'https://cupboard.example/t/acme/cache/ci/nix-cache-info'
		);
		const failure = await rejection(
			probe(new URL('https://cupboard.example/t/acme/cache/ci'))
		);

		expect({
			isUnavailable: failure instanceof CacheInfoUnavailableError,
			fields:
				failure instanceof CacheInfoUnavailableError
					? { target: failure.target.href, status: failure.status }
					: undefined
		}).toStrictEqual({
			isUnavailable: true,
			fields: { target: target.href, status }
		});
	}
);

it('refuses a read-capability probe that does not answer before its deadline', async () => {
	const probe = cacheReadCapabilitiesFetcher({
		timeoutMs: 1,
		fetch: (_input, init) =>
			new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener('abort', () => {
					reject(new Error('aborted', { cause: init.signal?.reason }));
				});
			})
	});
	const failure = await rejection(
		probe(new URL('https://cupboard.example/t/acme/cache/ci'))
	);

	expect({
		isTimeout: failure instanceof CacheInfoTimeoutError,
		fields:
			failure instanceof CacheInfoTimeoutError
				? { target: failure.target.href, timeoutMs: failure.timeoutMs }
				: undefined
	}).toStrictEqual({
		isTimeout: true,
		fields: {
			target: 'https://cupboard.example/t/acme/cache/ci/nix-cache-info',
			timeoutMs: 1
		}
	});
});

it('does not classify an HTML login response as a public cache', async () => {
	const probe = cacheAccessFetcher({
		fetch: () => Promise.resolve(new Response('<html>Sign in</html>'))
	});

	await expect(probe(url)).rejects.toBeInstanceOf(CacheInfoUnparsableError);
});

describe('cacheInfoFetcher', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.spyOn(AbortSignal, 'timeout').mockImplementation((milliseconds) => {
			const controller = new AbortController();
			setTimeout(() => {
				controller.abort(new DOMException('Timed out', 'TimeoutError'));
			}, milliseconds);
			return controller.signal;
		});
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	const info = new CacheInfo(
		servedStoreDirectory,
		true,
		cachePrioritySchema.parse(40)
	).render();

	it('presents the access key and parses the answer', async () => {
		const requests: { url: string; authorization: string | undefined }[] = [];
		const fetch = cacheInfoFetcher(
			{ accessKey: destinationAccessKey },
			{
				fetch: (input, init) => {
					requests.push({
						url:
							typeof input === 'string'
								? input
								: input instanceof URL
									? input.href
									: input.url,
						authorization:
							new Headers(init?.headers).get('authorization') ?? undefined
					});

					return Promise.resolve(new Response(info));
				}
			}
		);

		const fetched = await fetch(new URL('https://cupboard.example/t/acme/'));

		expect({ priority: fetched.priority, requests }).toStrictEqual({
			priority: 40,
			requests: [
				{
					url: 'https://cupboard.example/t/acme/nix-cache-info',
					authorization: accessKeyAuthorization(destinationAccessKey)
				}
			]
		});
	});

	it('refreshes an owner token once when a private cache refuses it', async () => {
		const authorizations: (string | undefined)[] = [];
		const fetch = cacheInfoFetcher(
			{},
			{
				ownerCredential: {
					get: () => Promise.resolve('old'),
					refresh: () => Promise.resolve('new')
				},
				fetch: (_input, init) => {
					const authorization =
						new Headers(init?.headers).get('authorization') ?? undefined;
					authorizations.push(authorization);

					return Promise.resolve(
						authorization === 'Bearer new'
							? new Response(info)
							: new Response(undefined, { status: 401 })
					);
				}
			}
		);

		const result = await fetch(new URL('https://cupboard.example/t/acme'));

		expect({ priority: result.priority, authorizations }).toStrictEqual({
			priority: 40,
			authorizations: ['Bearer old', 'Bearer new']
		});
	});

	it('sends no credential when none is supplied', async () => {
		const authorizations: (string | undefined)[] = [];
		const fetch = cacheInfoFetcher(
			{},
			{
				fetch: (_input, init) => {
					authorizations.push(
						new Headers(init?.headers).get('authorization') ?? undefined
					);

					return Promise.resolve(new Response(info));
				}
			}
		);

		await fetch(new URL('https://cupboard.example/t/acme'));

		expect(authorizations).toStrictEqual([undefined]);
	});

	it('surfaces a refused read with the response status', async () => {
		const fetch = cacheInfoFetcher(
			{},
			{
				fetch: () =>
					Promise.resolve(
						new Response(undefined, { status: StatusCodes.UNAUTHORIZED })
					)
			}
		);

		let failure: unknown;
		try {
			await fetch(new URL('https://cupboard.example/t/acme'));
		} catch (error) {
			failure = error;
		}

		expect(failure).toBeInstanceOf(CacheInfoUnavailableError);
	});

	it.each([
		{
			status: StatusCodes.TOO_MANY_REQUESTS,
			error: CacheInfoRateLimitedError
		},
		{ status: StatusCodes.BAD_GATEWAY, error: CacheInfoServerError }
	])(
		'classifies an HTTP $status cache-info response',
		async ({ status, error }) => {
			const fetch = cacheInfoFetcher(
				{},
				{
					fetch: () =>
						Promise.resolve(
							new Response(undefined, {
								status,
								headers: { 'retry-after': '1' }
							})
						)
				}
			);

			const rejection = expect(
				fetch(new URL('https://cupboard.example/t/acme'))
			).rejects.toBeInstanceOf(error);
			await vi.advanceTimersByTimeAsync(5000);
			await rejection;
		}
	);

	it('refuses an access token in CUPBOARD_ACCESS_KEY before any request', () => {
		vi.stubEnv('CUPBOARD_ACCESS_KEY', 'eyJhbGciOiJFZERTQSJ9.e30.signature');

		try {
			expect(() => cacheInfoFetcher({})).toThrow(InvalidAccessKeyError);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it('retries a transient response before parsing the answer', async () => {
		let attempts = 0;
		const fetch = cacheInfoFetcher(
			{},
			{
				fetch: () => {
					attempts += 1;

					return Promise.resolve(
						attempts === 1
							? new Response(undefined, {
									status: StatusCodes.SERVICE_UNAVAILABLE,
									headers: { 'retry-after': '1' }
								})
							: new Response(info)
					);
				}
			}
		);

		const pending = fetch(new URL('https://cupboard.example/t/acme'));
		await vi.advanceTimersByTimeAsync(999);
		expect(attempts).toBe(1);
		await vi.advanceTimersByTimeAsync(1);
		const fetched = await pending;

		expect({ attempts, priority: fetched.priority }).toStrictEqual({
			attempts: 2,
			priority: 40
		});
	});

	it('bounds a cache-info probe with a deadline', async () => {
		const fetch = cacheInfoFetcher(
			{},
			{
				fetch: (_input, init) =>
					new Promise<Response>((_resolve, reject) => {
						init?.signal?.addEventListener(
							'abort',
							() => {
								reject(new Error('request aborted'));
							},
							{ once: true }
						);
					}),
				timeoutMs: 1000
			}
		);

		const rejection = expect(
			fetch(new URL('https://cupboard.example/t/acme'))
		).rejects.toBeInstanceOf(CacheInfoTimeoutError);
		await vi.advanceTimersByTimeAsync(1000);
		await rejection;
	});

	it('translates a stalled cache-info body into a timeout', async () => {
		const signals: AbortSignal[] = [];
		const fetch = cacheInfoFetcher(
			{},
			{
				fetch: (_input, init) => {
					const signal = init?.signal;

					if (signal === undefined || signal === null) {
						throw new Error('expected an abort signal');
					}

					signals.push(signal);
					const body = new ReadableStream({
						start(controller) {
							signal.addEventListener(
								'abort',
								() => {
									controller.error(new Error('response body aborted'));
								},
								{ once: true }
							);
						}
					});

					return Promise.resolve(new Response(body));
				},
				timeoutMs: 1000
			}
		);

		const rejection = expect(
			fetch(new URL('https://cupboard.example/t/acme'))
		).rejects.toBeInstanceOf(CacheInfoTimeoutError);
		await vi.advanceTimersByTimeAsync(1000);
		await rejection;
		expect(signals.map(({ aborted }) => aborted)).toStrictEqual([true]);
	});

	it('propagates the command abort reason to the request', async () => {
		const controller = new AbortController();
		const reason = new CliAbortError();
		const fetch = cacheInfoFetcher(
			{ signal: controller.signal },
			{
				fetch: (_input, init) => {
					controller.abort(reason);
					expect(init?.signal?.reason).toBe(reason);

					return Promise.reject(reason);
				}
			}
		);

		await expect(
			fetch(new URL('https://cupboard.example/t/acme'))
		).rejects.toBe(reason);
	});
});

it('sets private trusted reuse grants on the core workflow without creating a prefix view', async () => {
	const { client, recorded } = setupClient({ defaultCacheAccess: 'private' });
	await runGithubSetup(
		url,
		{ ...options, trustedContributorReuse: true },
		reporter([]),
		client,
		dependencies
	);
	expect(recorded).toStrictEqual({
		graceAdds: [],
		viewSets: [],
		ruleRemoves: [],
		ruleExtends: [],
		ruleAdds: [
			githubPrAddBody(url, identity, {
				repo: options.repo,
				jobWorkflowRef: pinnedWorkflowReference,
				readCache: true,
				readDefaultCache: true
			}),
			githubBranchAddBody(url, identity, {
				shouldGrantBuildInputs: true,
				repo: options.repo,
				branch: options.branch,
				jobWorkflowRef: pinnedWorkflowReference,
				readCache: true,
				readPullRequestCaches: true
			}),
			prCloseBody
		]
	});
});
