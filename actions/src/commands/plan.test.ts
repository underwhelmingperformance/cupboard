import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
	rootNameMaxLength,
	storeDirectorySchema,
	storePathSchema,
	type StorePathString
} from '@cupboard/nix-store/scalars';
import {
	type Cohort,
	type DocumentVersions,
	joinRoot,
	publishPlanDocumentSchema,
	publishTargetsSchema,
	retainedRoots
} from '@cupboard/protocol/publish-plan';
import { rootSetMaxTargets } from '@cupboard/protocol/retention';
import { type Reporter, type ResultPayload } from '@cupboard/reporter';
import { StatusCodes } from 'http-status-codes';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
	accessKeyAuthorization,
	destinationAccessKey,
	viewAccessKey
} from '../access-key.test-support.ts';
import {
	AccessKeyInvalidError,
	BooleanInputInvalidError,
	CliVersionError,
	CohortFailureToleranceError,
	ComponentRootTargetLimitError,
	MatrixJobLimitError,
	MissingInputError,
	PackCapacityInvalidError,
	PublishRootTargetLimitError,
	RemoteOutputPathUnknownDuringPlanningError,
	RetentionChoiceConflictError,
	RootEnsureCommandError,
	RootEnsureResultInvalidError,
	RootEnsureResultMissingError,
	RootNameInvalidError,
	TargetEvaluationError,
	UrlInputInvalidError
} from '../errors.ts';
import type { Environment } from '../inputs.ts';
import { encryptedDerivationArchiveName } from '../plan-archive.ts';
import { publishReferenceTargets } from '../plan-reference.ts';
import { type NixEvaluator, type TargetEvaluation } from '../publish-plan.ts';
import {
	jobSummaryFile,
	recordingGithubReporter
} from '../reporter-testing.ts';

import {
	cohortPreFilter,
	ensureAvailableTargets,
	type EnsureRunner,
	matrix,
	maximumMatrixJobs,
	packingMeasurer,
	planAction,
	type PlanInputs,
	type PlanOptions,
	resolvePlanInputs,
	validateRemoteOutputPredictability
} from './plan.ts';

// The action checks the CLI's version before it runs the CLI. A test without
// its own version inspector runs against a supported release.
vi.mock('../cupboard-run.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('../cupboard-run.ts')>()),
	inspectCupboardVersion: () => Promise.resolve('v0.0.56')
}));

function storePath(value: string): StorePathString {
	return storePathSchema.parse(value);
}

const targetRootDrvPath = storePath(
	'/nix/store/00000000000000000000000000000000-app.drv'
);

const target = {
	attr: '.#packages.x86_64-linux.app',
	rootDrvPath: targetRootDrvPath,
	system: 'x86_64-linux',
	os: 'ubuntu-latest',
	remote: true,
	rootSuffix: 'x86_64-linux/app'
};

const secondTarget = {
	...target,
	attr: '.#packages.x86_64-linux.app-b',
	rootDrvPath: storePath(`/nix/store/${'3'.repeat(32)}-app-b.drv`),
	rootSuffix: 'x86_64-linux/app-b'
};

// The `nix derivation show` entry of a root derivation with one output.
function derivationNode(basename: string): unknown {
	return {
		env: { out: `/nix/store/${basename}` },
		outputs: { out: { path: basename } }
	};
}

// A released cupboard whose `plan cohort` accepts `--complete-targets`, and
// which the actions accept.
const releasedCupboard = (): Promise<string> => Promise.resolve('v0.0.56');
const completeTargetsOption = (): Promise<ReadonlySet<string>> =>
	Promise.resolve(new Set(['--complete-targets']));

const cohortToleranceEntrySchema = z.object({
	attrs: z.array(z.string()),
	bestEffort: z.boolean()
});
const cohortToleranceSchema = z.object({
	include: z.array(cohortToleranceEntrySchema)
});

async function cohortMatrixTolerance(
	outputFile: string
): Promise<readonly { attrs: readonly string[]; bestEffort: boolean }[]> {
	const outputs = await readFile(outputFile, 'utf8');
	const line = outputs
		.split('\n')
		.find((candidate) => candidate.startsWith('cohort-matrix='));

	if (line === undefined) {
		throw new Error('no cohort-matrix output line was recorded');
	}

	const parsed = cohortToleranceSchema.parse(
		JSON.parse(line.slice('cohort-matrix='.length))
	);

	return parsed.include
		.map((entry) => ({ attrs: entry.attrs, bestEffort: entry.bestEffort }))
		.toSorted((left, right) =>
			left.attrs.join(',').localeCompare(right.attrs.join(','))
		);
}

const baseOptions: PlanOptions = {
	targets: JSON.stringify([target]),
	url: 'https://cupboard.example/t/acme',
	cupboardPath: '/unused/cupboard',
	rootPrefix: 'github:owner/repo/main',
	optimise: 'false'
};

describe('planAction', () => {
	it.each([
		'https://other.example/t/acme',
		'https://cupboard.example/t/other',
		'https://cupboard.example/t/acme/reuse/other'
	])('rejects reference source %s before any I/O', async (referenceSource) => {
		const evaluator = vi.fn(() =>
			Promise.reject(new Error('unexpected evaluation'))
		);
		const runner = vi.fn(() => Promise.resolve({ stdout: '', stderr: '' }));
		const fetcher = vi.fn(() => Promise.resolve(new Response('{}')));
		await expect(
			planAction(
				{
					...baseOptions,
					optimise: 'true',
					referenceSource
				},
				{
					environment: { RUNNER_TEMP: '/tmp', VIEW_ACCESS_KEY: viewAccessKey },
					dependencies: {
						evaluator,
						runner,
						fetcher,
						storeDirectory: storeDirectorySchema.parse('/nix/store'),
						inspectCommandOptions: completeTargetsOption,
						buildSettings: { systems: ['x86_64-linux'], features: [] }
					}
				}
			)
		).rejects.toMatchObject({ name: 'ReferenceSourceInvalidError' });
		expect({
			evaluations: evaluator.mock.calls,
			runs: runner.mock.calls,
			probes: fetcher.mock.calls
		}).toStrictEqual({ evaluations: [], runs: [], probes: [] });
	});

	it.each([
		{ optimise: 'true', remote: true, builders: undefined },
		{ optimise: 'false', remote: true, builders: undefined },
		{ optimise: 'true', remote: false, builders: 'ssh://builder' },
		{ optimise: 'false', remote: false, builders: 'ssh://builder' }
	])(
		'rejects remote dispatch before any planning (optimise=$optimise, remote=$remote, builders=$builders)',
		async ({ optimise, remote, builders }) => {
			const evaluator = vi.fn(() => Promise.resolve({ stdout: '{}' }));
			const runner = vi.fn(() => Promise.resolve({ stdout: '', stderr: '' }));
			await expect(
				planAction(
					{
						...baseOptions,
						build: 'rebuild',
						optimise,
						targets: JSON.stringify([
							{ ...target, remote: false },
							{ ...secondTarget, remote }
						])
					},
					{
						environment: { RUNNER_TEMP: '/tmp' },
						dependencies: {
							evaluator,
							runner,
							buildSettings: {
								systems: ['x86_64-linux'],
								features: [],
								...(builders !== undefined && { builders })
							}
						}
					}
				)
			).rejects.toMatchObject({ name: 'BuildRebuildRemoteDispatchError' });
			expect({
				evaluations: evaluator.mock.calls,
				runs: runner.mock.calls
			}).toStrictEqual({ evaluations: [], runs: [] });
		}
	);

	it.each([
		{
			name: 'refuses a CLI that reads no access key from its environment',
			environment: { VIEW_ACCESS_KEY: viewAccessKey },
			error: { minimumVersion: 'v0.0.56', version: 'v0.0.55' },
			inspected: [['/unused/cupboard', undefined]]
		},
		{
			name: 'refuses a CLI that ignores a reference key set as an environment variable',
			environment: { CUPBOARD_VIEW_ACCESS_KEY: viewAccessKey },
			error: { minimumVersion: 'v0.0.56', version: 'v0.0.55' },
			inspected: [['/unused/cupboard', undefined]]
		},
		{
			name: 'refuses an earlier CLI without a reference key',
			environment: {},
			error: { minimumVersion: 'v0.0.56', version: 'v0.0.55' },
			inspected: [['/unused/cupboard', undefined]]
		},
		{
			name: 'refuses an earlier CLI when the job sets an empty key variable',
			environment: { CUPBOARD_VIEW_ACCESS_KEY: '' },
			error: { minimumVersion: 'v0.0.56', version: 'v0.0.55' },
			inspected: [['/unused/cupboard', undefined]]
		},
		{
			name: 'rejects an access token set as the reference key variable',
			environment: {
				CUPBOARD_VIEW_ACCESS_KEY: 'eyJhbGciOiJFZERTQSJ9.e30.signature'
			},
			error: { source: 'CUPBOARD_VIEW_ACCESS_KEY' },
			inspected: []
		}
	])('$name', async ({ environment, error, inspected }) => {
		const appNode = {
			env: { out: `/nix/store/${'1'.repeat(32)}-app` },
			inputs: { drvs: {} },
			outputs: { out: { path: `${'1'.repeat(32)}-app` } }
		};
		const evaluator: NixEvaluator = () =>
			Promise.resolve({
				stdout: JSON.stringify({
					derivations: { [targetRootDrvPath]: appNode }
				})
			});
		const runner = vi.fn(preFilterRunner({}));
		const inspectVersion = vi.fn(() => Promise.resolve('v0.0.55'));
		let failure: unknown;

		try {
			await planAction(
				{
					...baseOptions,
					optimise: 'true',
					referenceSource: 'https://cupboard.example/t/acme/cache/source'
				},
				{
					environment: { RUNNER_TEMP: '/tmp', ...environment },
					dependencies: {
						evaluator,
						runner,
						fetcher: alwaysAvailableFetcher,
						inspectVersion,
						storeDirectory: storeDirectorySchema.parse('/nix/store'),
						inspectCommandOptions: completeTargetsOption,
						buildSettings: { systems: ['x86_64-linux'], features: [] }
					}
				}
			);
		} catch (error_) {
			failure = error_;
		}

		// The plan first runs the CLI to ensure the target's retention root.
		const refusal =
			failure instanceof RootEnsureCommandError ? failure.cause : failure;

		expect({
			error:
				refusal instanceof CliVersionError
					? {
							minimumVersion: refusal.minimumVersion,
							version: refusal.version
						}
					: refusal instanceof AccessKeyInvalidError
						? { source: refusal.source }
						: refusal,
			inspected: inspectVersion.mock.calls,
			runs: runner.mock.calls
		}).toStrictEqual({ error, inspected, runs: [] });
	});

	it('reads no CLI version when the plan stops before it runs the CLI', async () => {
		const evaluation = new Error('evaluation stops the plan');
		const runner = vi.fn(() => Promise.resolve({ stdout: '', stderr: '' }));
		const inspectVersion = vi.fn(() => Promise.resolve('v0.0.55'));
		let failure: unknown;

		try {
			await planAction(
				{ ...baseOptions, optimise: 'true' },
				{
					environment: { RUNNER_TEMP: '/tmp' },
					dependencies: {
						evaluator: () => Promise.reject(evaluation),
						runner,
						inspectVersion,
						storeDirectory: storeDirectorySchema.parse('/nix/store'),
						buildSettings: { systems: ['x86_64-linux'], features: [] }
					}
				}
			);
		} catch (error) {
			failure = error;
		}

		expect({
			isEvaluationFailure:
				failure instanceof TargetEvaluationError &&
				failure.cause === evaluation,
			inspected: inspectVersion.mock.calls,
			runs: runner.mock.calls
		}).toStrictEqual({ isEvaluationFailure: true, inspected: [], runs: [] });
	});

	it('emits every target directly when optimisation is disabled', async () => {
		const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-plan-'));
		const output = path.join(directory, 'output');

		await planAction(baseOptions, {
			environment: {
				RUNNER_TEMP: directory,
				GITHUB_RUN_ID: '12345',
				GITHUB_OUTPUT: output
			},
			dependencies: { createArtifactName: () => 'cupboard-publish-plan-test' }
		});

		const plan: unknown = JSON.parse(
			await readFile(path.join(directory, 'cupboard-publish-plan.json'), 'utf8')
		);
		const outputs = await readFile(output, 'utf8');
		const expectedPlan = {
			version: 2,
			rootPrefix: 'github:owner/repo/main',
			retained: [],
			targets: [{ ...target, bestEffort: false, outputs: ['out'] }],
			cohorts: [
				{
					key: 'cohort-x86_64-linux-ubuntu-latest-remote-5de0c136a0cc5dfe',
					system: 'x86_64-linux',
					os: 'ubuntu-latest',
					remote: true,
					targets: [{ ...target, bestEffort: false, outputs: ['out'] }],
					installables: ['.#packages.x86_64-linux.app^out']
				}
			],
			cohortPreFilter: [
				{
					key: 'cohort-x86_64-linux-ubuntu-latest-remote-5de0c136a0cc5dfe',
					pruned: false
				}
			]
		};

		expect({
			plan,
			parsed: publishPlanDocumentSchema.parse(plan),
			outputs
		}).toStrictEqual({
			plan: expectedPlan,
			parsed: expectedPlan,
			outputs:
				`plan-file=${path.join(directory, 'cupboard-publish-plan.json')}\n` +
				'plan-artifact-name=cupboard-publish-plan-test\n' +
				'target-matrix={"include":[{"attr":".#packages.x86_64-linux.app","system":"x86_64-linux","os":"ubuntu-latest","remote":true,"bestEffort":false,"rootSuffix":"x86_64-linux/app","outputs":["out"],"root":"github:owner/repo/main/x86_64-linux/app","runsOn":"ubuntu-latest"}]}\n' +
				'cohort-matrix={"include":[{"key":"cohort-x86_64-linux-ubuntu-latest-remote-5de0c136a0cc5dfe","name":"x86_64-linux/app on remote builders","attrs":[".#packages.x86_64-linux.app"],"installables":[".#packages.x86_64-linux.app^out"],"queryInstallables":[null],"expectedPaths":[null],"system":"x86_64-linux","os":"ubuntu-latest","remote":true,"bestEffort":false,"runsOn":"ubuntu-latest","roots":["github:owner/repo/main/x86_64-linux/app"],"mayBuild":true}]}\n' +
				'cohort-count=1\n' +
				'retained-count=0\n' +
				'target-count=1\n'
		});
	});

	it.each([
		{
			name: 'a manifest of best-effort targets',
			targets: [
				{ ...target, bestEffort: true },
				{ ...secondTarget, bestEffort: true }
			],
			expected: [
				{ attrs: [target.attr], bestEffort: true },
				{ attrs: [secondTarget.attr], bestEffort: true }
			]
		},
		{
			name: 'a manifest that declares no tolerance at all',
			targets: [target, secondTarget],
			expected: [
				{ attrs: [target.attr], bestEffort: false },
				{ attrs: [secondTarget.attr], bestEffort: false }
			]
		}
	])(
		'sets bestEffort on each cohort matrix entry for $name',
		async ({ targets, expected }) => {
			const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-plan-'));
			const output = path.join(directory, 'output');

			await planAction(
				{ ...baseOptions, targets: JSON.stringify(targets) },
				{
					environment: {
						RUNNER_TEMP: directory,
						GITHUB_RUN_ID: '12345',
						GITHUB_OUTPUT: output
					},
					dependencies: {
						createArtifactName: () => 'cupboard-publish-plan-test'
					}
				}
			);

			expect(
				await cohortMatrixTolerance(path.join(directory, 'output'))
			).toStrictEqual(expected);
		}
	);

	it('rejects a shared cohort that mixes required and best-effort targets', async () => {
		const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-plan-'));

		await expect(
			planAction(
				{
					...baseOptions,
					targets: JSON.stringify([
						{ ...target, bestEffort: true, cohort: 'group-a' },
						{ ...secondTarget, bestEffort: false, cohort: 'group-a' }
					])
				},
				{
					environment: {
						RUNNER_TEMP: directory,
						GITHUB_RUN_ID: '12345'
					}
				}
			)
		).rejects.toStrictEqual(
			new CohortFailureToleranceError('group-a', target.attr, secondTarget.attr)
		);
	});

	it('rejects an invalid optimisation input', async () => {
		await expect(
			planAction(
				{ ...baseOptions, optimise: 'perhaps' },
				{ environment: { RUNNER_TEMP: '/tmp', GITHUB_RUN_ID: '12345' } }
			)
		).rejects.toThrow(BooleanInputInvalidError);
	});

	it.each(['ACCESS_KEY', 'VIEW_ACCESS_KEY'])(
		'rejects an access token in %s',
		async (variable) => {
			await expect(
				planAction(baseOptions, {
					environment: {
						RUNNER_TEMP: '/tmp',
						GITHUB_RUN_ID: '12345',
						[variable]: 'eyJhbGciOiJFZERTQSJ9.e30.signature'
					}
				})
			).rejects.toThrow(AccessKeyInvalidError);
		}
	);

	it.each([
		{
			name: 'queries the cache once when a cached target may be retained',
			build: 'missing',
			expectedUrls: ['https://cupboard.example/t/acme/api/v1/missing-paths']
		},
		{
			name: 'does not query the cache when the build policy rebuilds every selected target',
			build: 'rebuild',
			expectedUrls: []
		}
	])('$name', async ({ build, expectedUrls }) => {
		const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-plan-'));
		const appStorePath = `/nix/store/${'1'.repeat(32)}-app`;
		const evaluator: NixEvaluator = () =>
			Promise.resolve({
				stdout: JSON.stringify({
					derivations: {
						[targetRootDrvPath]: {
							env: { out: appStorePath },
							inputs: { drvs: {} },
							outputs: { out: { path: `${'1'.repeat(32)}-app` } }
						}
					}
				})
			});
		const probe = recordingFetcher();

		await planAction(
			{
				...baseOptions,
				optimise: 'true',
				build,
				...(build === 'rebuild' && { store: 'ssh-ng://build@example.test' })
			},
			{
				environment: {
					RUNNER_TEMP: directory,
					GITHUB_RUN_ID: '12345',
					GITHUB_OUTPUT: path.join(directory, 'output')
				},
				dependencies: {
					evaluator,
					storeDirectory: storeDirectorySchema.parse('/nix/store'),
					inspectCommandOptions: completeTargetsOption,
					fetcher: probe.fetcher,
					runner: preFilterRunner({})
				}
			}
		);

		expect(probe.requestedUrls).toStrictEqual(expectedUrls);
	});

	it.each([
		{
			name: 'leaves the derivations unexported by default',
			exportDerivations: undefined,
			optimise: 'true',
			exported: false
		},
		{
			name: 'exports the root derivations of the planned cohorts',
			exportDerivations: 'true',
			optimise: 'true',
			exported: true
		},
		{
			name: 'exports nothing for a plan without evaluated targets',
			exportDerivations: 'true',
			optimise: 'false',
			exported: false
		}
	])('$name', async ({ exportDerivations, optimise, exported }) => {
		const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-plan-'));
		const output = path.join(directory, 'output');
		const exportDirectory = path.join(directory, 'cupboard-derivations');
		const archive = path.join(exportDirectory, encryptedDerivationArchiveName);
		const roots = JSON.stringify({
			derivations: {
				[targetRootDrvPath]: derivationNode(`${'1'.repeat(32)}-app`),
				[secondTarget.rootDrvPath]: derivationNode(`${'2'.repeat(32)}-app-b`)
			}
		});
		const evaluator: NixEvaluator = () => Promise.resolve({ stdout: roots });
		const events: string[] = [];

		await planAction(
			{
				...baseOptions,
				targets: JSON.stringify([secondTarget, target]),
				optimise,
				build: 'rebuild',
				store: 'ssh-ng://build@example.test',
				...(exportDerivations !== undefined && { exportDerivations })
			},
			{
				environment: {
					RUNNER_TEMP: directory,
					GITHUB_RUN_ID: '12345',
					GITHUB_OUTPUT: output
				},
				dependencies: {
					evaluator,
					storeDirectory: storeDirectorySchema.parse('/nix/store'),
					fetcher: recordingFetcher().fetcher,
					runner: preFilterRunner({}),
					createDerivationArtifactName: () => 'cupboard-derivations-test',
					withLocalDerivationRoots: async (derivations, use) => {
						events.push(`root ${derivations.join(',')}`);

						const result = await use();

						events.push('unroot');

						return result;
					},
					exportEncryptedDerivations: (derivations, cacheDirectory) => {
						events.push(
							`export ${derivations.join(',')} into ${cacheDirectory}`
						);

						return Promise.resolve({
							archive,
							ticket: 'test-ticket',
							archiveBytes: 1024,
							paths: 2000,
							checkMs: 300,
							copyMs: 1000,
							encryptMs: 10,
							packMs: 500
						});
					}
				}
			}
		);

		const outputs = await readFile(output, 'utf8');
		const rooted = `root ${targetRootDrvPath},${secondTarget.rootDrvPath}`;

		expect({
			events,
			outputs: outputs
				.split('\n')
				.filter((line) => line.startsWith('derivation-'))
		}).toStrictEqual({
			events: [
				...(exportDerivations === undefined ? [] : [rooted]),
				...(exported
					? [
							`export ${targetRootDrvPath},${secondTarget.rootDrvPath} into ${exportDirectory}`
						]
					: []),
				...(exportDerivations === undefined ? [] : ['unroot'])
			],
			outputs: exported
				? [
						'derivation-ticket=test-ticket',
						`derivation-cache-file=${archive}`,
						'derivation-artifact-name=cupboard-derivations-test'
					]
				: []
		});
	});
});

describe('resolvePlanInputs', () => {
	const environment = { RUNNER_TEMP: '/tmp', GITHUB_RUN_ID: '12345' };

	it('accepts publication of requested outputs and observed builds', () => {
		const inputs = resolvePlanInputs(
			{ ...baseOptions, publish: 'built' },
			environment
		);

		expect(inputs.publish).toBe('built');
	});

	it('reads the access keys from the action environment', () => {
		const inputs = resolvePlanInputs(baseOptions, {
			...environment,
			ACCESS_KEY: destinationAccessKey,
			VIEW_ACCESS_KEY: viewAccessKey
		});

		expect({
			accessKey: inputs.accessKey,
			viewAccessKey: inputs.viewAccessKey
		}).toStrictEqual({
			accessKey: destinationAccessKey,
			viewAccessKey
		});
	});

	it('resolves explicit permanent retention', () => {
		const inputs = resolvePlanInputs(
			{ ...baseOptions, permanent: 'true' },
			environment
		);

		expect({ ttl: inputs.ttl, permanent: inputs.permanent }).toStrictEqual({
			ttl: '',
			permanent: true
		});
	});

	it('rejects a TTL with explicit permanent retention', () => {
		expect(() =>
			resolvePlanInputs(
				{ ...baseOptions, ttl: '7d', permanent: 'true' },
				environment
			)
		).toThrow(RetentionChoiceConflictError);
	});

	it('rejects a target whose root may receive too many outputs', () => {
		const outputs = Array.from(
			{ length: rootSetMaxTargets + 1 },
			(_, index) => `output-${String(index)}`
		);
		let failure: unknown;

		try {
			resolvePlanInputs(
				{
					...baseOptions,
					targets: JSON.stringify([{ ...target, outputs }])
				},
				environment
			);
		} catch (error) {
			failure = error;
		}

		expect(failure).toStrictEqual(
			new PublishRootTargetLimitError(
				target.attr,
				rootSetMaxTargets + 1,
				rootSetMaxTargets
			)
		);
	});

	it('rejects an aggregate declaring more components than a retention root accepts', () => {
		const components = Array.from(
			{ length: rootSetMaxTargets + 1 },
			(_, index) => ({ attr: `.#component-${String(index)}` })
		);
		let failure: unknown;

		try {
			resolvePlanInputs(
				{
					...baseOptions,
					targets: JSON.stringify([{ ...target, components }])
				},
				environment
			);
		} catch (error) {
			failure = error;
		}

		expect(failure).toStrictEqual(
			new ComponentRootTargetLimitError(
				target.attr,
				rootSetMaxTargets + 1,
				rootSetMaxTargets
			)
		);
	});

	it('expands a component-publication target before validating and planning', () => {
		const inputs = resolvePlanInputs(
			{
				...baseOptions,
				targets: JSON.stringify([
					{
						...target,
						components: [{ attr: '.#component-a' }, { attr: '.#component-b' }]
					}
				])
			},
			environment
		);

		expect(inputs.targets.map((entry) => entry.attr)).toStrictEqual([
			'.#component-a',
			'.#component-b'
		]);
		expect(
			inputs.targets.every((entry) => entry.rootSuffix === target.rootSuffix)
		).toBe(true);
	});

	it('disables optimisation for a case-exact false', () => {
		expect(
			resolvePlanInputs({ ...baseOptions, optimise: 'false' }, environment)
				.optimise
		).toBe(false);
	});

	it('rejects when optimise is not true or false', () => {
		expect(() =>
			resolvePlanInputs({ ...baseOptions, optimise: 'False' }, environment)
		).toThrow(BooleanInputInvalidError);
	});
	it.each([
		[
			'the prefix contains a control character',
			{
				...baseOptions,
				rootPrefix: 'github:owner/repo/main\nother'
			},
			target.attr
		],
		[
			'a suffix contains a control character',
			{
				...baseOptions,
				targets: JSON.stringify([
					{ ...target, rootSuffix: 'x86_64-linux/app\nother' }
				])
			},
			target.attr
		],
		[
			'a later target makes the combined root too long',
			{
				...baseOptions,
				rootPrefix: 'p'.repeat(rootNameMaxLength - 16),
				targets: JSON.stringify([
					{ ...target, rootSuffix: 'app' },
					{
						...target,
						attr: '.#packages.x86_64-linux.other',
						rootSuffix: 's'.repeat(16)
					}
				])
			},
			'.#packages.x86_64-linux.other'
		]
	] as const)('rejects when %s', (_name, options, _attribute) => {
		expect(() => resolvePlanInputs(options, environment)).toThrow(
			RootNameInvalidError
		);
	});

	it('accepts a combined root at the maximum length', () => {
		const rootPrefix = 'p'.repeat(
			rootNameMaxLength - 1 - target.rootSuffix.length
		);

		expect(
			resolvePlanInputs({ ...baseOptions, rootPrefix }, environment).rootPrefix
		).toBe(rootPrefix);
	});

	it.each([
		['is not an http(s) URL', 'cupboard.example/t/acme'],
		['contains a fragment', 'https://cupboard.example/t/acme#copied']
	])('rejects when url %s', (_name, url) => {
		expect(() =>
			resolvePlanInputs({ ...baseOptions, url }, environment)
		).toThrow(UrlInputInvalidError);
	});

	it('leaves packing disabled and its capacity at zero by default', () => {
		const { enablePacking, packCapacity } = resolvePlanInputs(
			baseOptions,
			environment
		);

		expect({ enablePacking, packCapacity }).toStrictEqual({
			enablePacking: false,
			packCapacity: 0
		});
	});

	it('resolves a positive pack-capacity when packing is enabled', () => {
		const { enablePacking, packCapacity } = resolvePlanInputs(
			{
				...baseOptions,
				enablePacking: 'true',
				packCapacity: '1073741824'
			},
			environment
		);

		expect({ enablePacking, packCapacity }).toStrictEqual({
			enablePacking: true,
			packCapacity: 1_073_741_824
		});
	});

	it('rejects enabling packing without a pack-capacity', () => {
		expect(() =>
			resolvePlanInputs({ ...baseOptions, enablePacking: 'true' }, environment)
		).toThrow(new MissingInputError('pack-capacity'));
	});

	it.each([
		['zero', '0'],
		['negative', '-1'],
		['not an integer', '1.5'],
		['not a number', 'plenty']
	])('rejects a pack-capacity that is %s', (_name, packCapacity) => {
		expect(() =>
			resolvePlanInputs(
				{ ...baseOptions, enablePacking: 'true', packCapacity },
				environment
			)
		).toThrow(PackCapacityInvalidError);
	});
});

describe('validateRemoteOutputPredictability', () => {
	it('rejects a floating selected output before remote publication starts', () => {
		const floating = {
			...evaluation('floating', storePath(`/nix/store/${'4'.repeat(32)}-out`)),
			targetPaths: []
		};

		expect(() => {
			validateRemoteOutputPredictability('ssh-ng://builds.example', [floating]);
		}).toThrow(RemoteOutputPathUnknownDuringPlanningError);
	});

	it('rejects an unevaluated target before creating a remote cohort', () => {
		expect(() => {
			validateRemoteOutputPredictability(
				'ssh-ng://builds.example',
				[],
				['.#unevaluated']
			);
		}).toThrow(RemoteOutputPathUnknownDuringPlanningError);
	});

	it('accepts local publication and remote targets whose selected output paths are known', () => {
		const predictable = {
			...evaluation('multi', storePath(`/nix/store/${'5'.repeat(32)}-out`)),
			target: {
				...evaluation('multi', storePath(`/nix/store/${'5'.repeat(32)}-out`))
					.target,
				outputs: ['out', 'dev']
			},
			targetPaths: [
				storePath(`/nix/store/${'5'.repeat(32)}-out`),
				storePath(`/nix/store/${'6'.repeat(32)}-dev`)
			]
		};

		expect(() => {
			validateRemoteOutputPredictability('ssh-ng://builds.example', [
				predictable
			]);
		}).not.toThrow();
		expect(() => {
			validateRemoteOutputPredictability('', []);
		}).not.toThrow();
	});
});

describe('matrix', () => {
	const entry = { key: 'entry' };

	it.each(['target', 'cohort'])(
		'serialises a %s matrix at the job limit',
		(name) => {
			const entries = Array.from({ length: maximumMatrixJobs }, () => entry);

			expect(JSON.parse(matrix(name, entries))).toStrictEqual({
				include: entries
			});
		}
	);

	it.each(['target', 'cohort'])(
		'refuses a %s matrix beyond the job limit',
		(name) => {
			const entries = Array.from(
				{ length: maximumMatrixJobs + 1 },
				() => entry
			);

			expect(() => matrix(name, entries)).toThrow(MatrixJobLimitError);
		}
	);
});

describe('ensureAvailableTargets', () => {
	let directory: string;

	beforeEach(async () => {
		directory = await mkdtemp(path.join(tmpdir(), 'cupboard-ensure-'));
	});

	it('wraps a runner launch failure in RootEnsureCommandError and preserves its cause', async () => {
		const value = storePath('/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app');
		const failure = new Error('spawn /missing/cupboard ENOENT');
		const runner: EnsureRunner = () => Promise.reject(failure);
		let thrown: unknown;

		try {
			await ensureAvailableTargets(
				planInputs({ temporaryDirectory: directory }),
				[evaluation('app', value)],
				new Set([value]),
				runner
			);
		} catch (error) {
			thrown = error;
		}

		const commandError =
			thrown instanceof RootEnsureCommandError ? thrown : undefined;

		expect({
			isCommandError: thrown instanceof RootEnsureCommandError,
			wasReported: commandError?.wasReported,
			cause: commandError?.cause
		}).toStrictEqual({
			isCommandError: true,
			wasReported: false,
			cause: failure
		});
	});

	it('passes the action signal to every root ensure runner invocation', async () => {
		const value = storePath('/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app');
		const controller = new AbortController();
		const signals: (AbortSignal | undefined)[] = [];
		const runner: EnsureRunner = async (_command, arguments_, signal) => {
			signals.push(signal);
			await writeFile(
				resultFileArgument(arguments_),
				retainedResultLine('github:owner/repo/main/app')
			);

			return { stdout: '', stderr: '' };
		};

		await ensureAvailableTargets(
			planInputs({ temporaryDirectory: directory }),
			[evaluation('app', value)],
			new Set([value]),
			runner,
			controller.signal
		);

		expect(signals).toStrictEqual([controller.signal]);
	});

	it('replays a failed child command and marks its workflow error as reported', async () => {
		const value = storePath('/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app');
		const failure = Object.assign(new Error('cupboard exited 1'), {
			stdout: '::group::Exchange GitHub token\n',
			stderr: '::error title=Tenant refused token::claim mismatch\n'
		});
		const stdout: unknown[] = [];
		const stderr: unknown[] = [];
		const canWriteStdout = vi
			.spyOn(process.stdout, 'write')
			.mockImplementation((chunk: unknown) => {
				stdout.push(chunk);

				return true;
			});
		const canWriteStderr = vi
			.spyOn(process.stderr, 'write')
			.mockImplementation((chunk: unknown) => {
				stderr.push(chunk);

				return true;
			});
		let thrown: unknown;

		try {
			await ensureAvailableTargets(
				planInputs({ temporaryDirectory: directory }),
				[evaluation('app', value)],
				new Set([value]),
				() => Promise.reject(failure)
			);
		} catch (error) {
			thrown = error;
		} finally {
			canWriteStdout.mockRestore();
			canWriteStderr.mockRestore();
		}

		const commandError =
			thrown instanceof RootEnsureCommandError ? thrown : undefined;

		expect({
			stdout,
			stderr,
			wasReported: commandError?.wasReported
		}).toStrictEqual({
			stdout: ['::group::Exchange GitHub token\n'],
			stderr: ['::error title=Tenant refused token::claim mismatch\n'],
			wasReported: true
		});
	});

	it('starts every cached target ensure before any of them resolves', async () => {
		const firstPath = storePath(`/nix/store/${'1'.repeat(32)}-first`);
		const secondPath = storePath(`/nix/store/${'2'.repeat(32)}-second`);
		const started: string[] = [];
		const allStarted = Promise.withResolvers<undefined>();
		const pending = new Map<
			string,
			{ readonly resultFile: string; readonly resolve: () => void }
		>();
		const runner: EnsureRunner = (_command, arguments_) => {
			const root = ensureRootArgument(arguments_);
			started.push(root);

			if (started.length === 2) {
				allStarted.resolve(undefined);
			}

			return new Promise((resolve) => {
				pending.set(root, {
					resultFile: resultFileArgument(arguments_),
					resolve: () => {
						resolve({ stdout: '', stderr: '' });
					}
				});
			});
		};

		const retainedPromise = ensureAvailableTargets(
			planInputs({ temporaryDirectory: directory }),
			[evaluation('first', firstPath), evaluation('second', secondPath)],
			new Set([firstPath, secondPath]),
			runner
		);
		// Both ensures start before either of them is answered.
		await allStarted.promise;

		expect(
			started.toSorted((left, right) => left.localeCompare(right))
		).toStrictEqual([
			'github:owner/repo/main/first',
			'github:owner/repo/main/second'
		]);

		for (const [root, entry] of pending) {
			await writeFile(entry.resultFile, retainedResultLine(root));
			entry.resolve();
		}

		await expect(retainedPromise).resolves.toStrictEqual(
			new Set(['first', 'second'])
		);
	});

	it('returns only root suffixes with a retained ensure result', async () => {
		const retainedPath = storePath(`/nix/store/${'1'.repeat(32)}-first`);
		const buildRequiredPath = storePath(`/nix/store/${'2'.repeat(32)}-second`);
		const runner: EnsureRunner = async (_command, arguments_) => {
			const root = ensureRootArgument(arguments_);

			await writeFile(
				resultFileArgument(arguments_),
				root.endsWith('/first')
					? retainedResultLine(root)
					: buildRequiredResultLine([buildRequiredPath])
			);

			return { stdout: '', stderr: '' };
		};

		const retained = await ensureAvailableTargets(
			planInputs({ temporaryDirectory: directory }),
			[
				evaluation('first', retainedPath),
				evaluation('second', buildRequiredPath)
			],
			new Set([retainedPath, buildRequiredPath]),
			runner
		);

		expect(retained).toStrictEqual(new Set(['first']));
	});

	it('uses the same canonical root for retention and the target matrix', async () => {
		const value = storePath(`/nix/store/${'3'.repeat(32)}-app`);
		const ensured: string[] = [];
		const runner: EnsureRunner = async (_command, arguments_) => {
			const root = ensureRootArgument(arguments_);

			ensured.push(root);
			await writeFile(resultFileArgument(arguments_), retainedResultLine(root));

			return { stdout: '', stderr: '' };
		};

		const [parsed] = publishTargetsSchema.parse([
			{
				attr: '.#app',
				rootDrvPath: targetRootDrvPath,
				system: 'x86_64-linux',
				os: 'ubuntu-latest',
				remote: true,
				rootSuffix: '/app'
			}
		]);

		if (parsed === undefined) {
			throw new Error('the manifest must parse to one target');
		}

		const inputs = planInputs({ temporaryDirectory: directory });

		await ensureAvailableTargets(
			inputs,
			[
				{
					target: parsed,
					rootDrvPath: '/nix/store/app.drv',
					targetPaths: [value]
				}
			],
			new Set([value]),
			runner
		);

		expect({
			ensured,
			matrixRoot: joinRoot(inputs.rootPrefix, parsed.rootSuffix)
		}).toStrictEqual({
			ensured: ['github:owner/repo/main/app'],
			matrixRoot: 'github:owner/repo/main/app'
		});
	});

	it('raises RootEnsureResultMissingError when the runner records no result file', async () => {
		const value = storePath(`/nix/store/${'1'.repeat(32)}-app`);

		await expect(
			ensureAvailableTargets(
				planInputs({ temporaryDirectory: directory }),
				[evaluation('app', value)],
				new Set([value]),
				recordsNoResultRunner
			)
		).rejects.toThrow(RootEnsureResultMissingError);
	});

	it('raises RootEnsureResultMissingError when no root-ensure result is recorded', async () => {
		const value = storePath(`/nix/store/${'1'.repeat(32)}-app`);

		await expect(
			ensureAvailableTargets(
				planInputs({ temporaryDirectory: directory }),
				[evaluation('app', value)],
				new Set([value]),
				recordsOtherKindRunner
			)
		).rejects.toThrow(RootEnsureResultMissingError);
	});

	it.each([
		['the result line is not a result event', 'not a result event'],
		[
			'a retained result omits its root summary',
			JSON.stringify({ kind: 'root-ensure', data: { status: 'retained' } })
		],
		[
			'a build-required result contains no unavailable paths',
			JSON.stringify({
				kind: 'root-ensure',
				data: { status: 'build-required', unavailable: [] }
			})
		]
	])(
		'raises RootEnsureResultInvalidError when %s',
		async (_name, resultLine) => {
			const value = storePath(`/nix/store/${'1'.repeat(32)}-app`);
			const runner: EnsureRunner = async (_command, arguments_) => {
				await writeFile(resultFileArgument(arguments_), `${resultLine}\n`);

				return { stdout: '', stderr: '' };
			};

			await expect(
				ensureAvailableTargets(
					planInputs({ temporaryDirectory: directory }),
					[evaluation('app', value)],
					new Set([value]),
					runner
				)
			).rejects.toThrow(RootEnsureResultInvalidError);
		}
	);

	const componentPath = storePath(`/nix/store/${'1'.repeat(32)}-component-a`);
	const siblingPath = storePath(`/nix/store/${'2'.repeat(32)}-component-b`);
	const component = evaluation('app', componentPath);
	const sibling: TargetEvaluation = {
		...evaluation('app', siblingPath),
		target: { ...component.target, attr: '.#component-b' }
	};
	const unevaluatedSibling = { ...component.target, attr: '.#component-c' };

	it.each([
		{
			name: 'ensures the shared root once with every component when all are served',
			declared: [component.target, sibling.target],
			available: [componentPath, siblingPath],
			expected: {
				ensured: [
					{
						root: 'github:owner/repo/main/app',
						paths: [componentPath, siblingPath]
					}
				],
				retained: new Set(['app'])
			}
		},
		{
			name: 'leaves the shared root to the cohort when one component is not served',
			declared: [component.target, sibling.target],
			available: [componentPath],
			expected: { ensured: [], retained: new Set() }
		},
		{
			name: 'leaves the shared root to the cohort when one component did not evaluate',
			declared: [component.target, sibling.target, unevaluatedSibling],
			available: [componentPath, siblingPath],
			expected: { ensured: [], retained: new Set() }
		}
	])('$name', async ({ declared, available, expected }) => {
		const ensured: { root: string; paths: readonly string[] }[] = [];
		const runner: EnsureRunner = async (_command, arguments_) => {
			const root = ensureRootArgument(arguments_);
			const pathsStart = arguments_.indexOf(root) + 1;
			ensured.push({
				root,
				paths: arguments_.slice(
					pathsStart,
					arguments_.indexOf('--github-oidc', pathsStart)
				)
			});
			await writeFile(resultFileArgument(arguments_), retainedResultLine(root));

			return { stdout: '', stderr: '' };
		};

		const retained = await ensureAvailableTargets(
			planInputs({ temporaryDirectory: directory, targets: declared }),
			[component, sibling],
			new Set(available),
			runner
		);

		expect({ ensured, retained }).toStrictEqual(expected);
	});

	it('ensures every served root through one root ensure of a provisional plan', async () => {
		const toolPath = storePath(`/nix/store/${'3'.repeat(32)}-tool`);
		const tool = evaluation('tool', toolPath);
		const calls: {
			readonly arguments_: readonly string[];
			readonly plan: unknown;
		}[] = [];
		const runner: EnsureRunner = async (_command, arguments_) => {
			const planFile = arguments_[arguments_.indexOf('--plan') + 1] ?? '';
			calls.push({
				arguments_: arguments_.map((argument) =>
					argument === planFile || argument === resultFileArgument(arguments_)
						? path.basename(argument).replace(/-[0-9a-f-]{36}/u, '')
						: argument
				),
				plan: JSON.parse(await readFile(planFile, 'utf8'))
			});
			await writeFile(
				resultFileArgument(arguments_),
				`${JSON.stringify({
					kind: 'root-ensures',
					data: [
						{
							name: 'github:owner/repo/main/app',
							status: 'retained',
							root: {
								name: 'github:owner/repo/main/app',
								expired: false,
								createdAt: '2026-01-01T00:00:00.000Z',
								updatedAt: '2026-01-01T00:00:00.000Z',
								targets: []
							}
						},
						{
							name: 'github:owner/repo/main/tool',
							status: 'build-required',
							unavailable: [toolPath]
						}
					]
				})}\n`
			);

			return { stdout: '', stderr: '' };
		};

		const retained = await ensureAvailableTargets(
			planInputs({
				temporaryDirectory: directory,
				targets: [component.target, sibling.target, tool.target],
				ttl: '7d'
			}),
			[component, sibling, tool],
			new Set([componentPath, siblingPath, toolPath]),
			runner,
			undefined,
			() => Promise.resolve('plan')
		);

		// The CLI parses the provisional plan with the strict document schema.
		expect(
			calls.map((call) => publishPlanDocumentSchema.parse(call.plan))
		).toStrictEqual(calls.map((call) => call.plan));
		expect({ calls, retained }).toStrictEqual({
			calls: [
				{
					arguments_: [
						'--output-mode',
						'github',
						'--no-colour',
						'--result-file',
						'cupboard-root-ensure.jsonl',
						'root',
						'ensure',
						'https://cupboard.example/t/acme',
						'--plan',
						'cupboard-root-ensure-plan.json',
						'--github-oidc',
						'--audience',
						'https://cupboard.example/t/acme',
						'--ttl',
						'7d'
					],
					plan: {
						version: 2,
						rootPrefix: 'github:owner/repo/main',
						retained: [
							{ ...component.target, paths: [componentPath] },
							{ ...sibling.target, paths: [siblingPath] },
							{ ...tool.target, paths: [toolPath] }
						],
						targets: [],
						cohorts: [],
						cohortPreFilter: []
					}
				}
			],
			retained: new Set(['app'])
		});
	});
});

function planInputs(overrides: Partial<PlanInputs> = {}): PlanInputs {
	return {
		targets: [],
		url: new URL('https://cupboard.example/t/acme'),
		cache: { kind: 'default' },
		rootPrefix: 'github:owner/repo/main',
		ttl: '',
		permanent: false,
		accessKey: '',
		baseCache: '',
		referenceSource: '',
		viewAccessKey: '',
		audience: 'https://cupboard.example/t/acme',
		cupboardPath: '/unused/cupboard',
		planFile: '/unused/cupboard-publish-plan.json',
		optimise: true,
		temporaryDirectory: tmpdir(),
		enablePacking: false,
		packCapacity: 0,
		maximiseSpace: false,
		store: '',
		builders: '',
		build: 'missing',
		substituter: 'leave',
		publish: 'outputs',
		exportDerivations: false,
		...overrides
	};
}

function evaluation(
	rootSuffix: string,
	storePathValue: StorePathString
): TargetEvaluation {
	return {
		target: {
			attr: `.#${rootSuffix}`,
			rootDrvPath: targetRootDrvPath,
			system: 'x86_64-linux',
			os: 'ubuntu-latest',
			remote: true,
			bestEffort: true,
			rootSuffix,
			outputs: ['out']
		},
		rootDrvPath: `/nix/store/${rootSuffix}.drv`,
		targetPaths: [storePathValue]
	};
}

const recordsNoResultRunner: EnsureRunner = () =>
	Promise.resolve({ stdout: '', stderr: '' });

const recordsOtherKindRunner: EnsureRunner = async (_command, arguments_) => {
	await writeFile(
		resultFileArgument(arguments_),
		`${JSON.stringify({ kind: 'root', data: {} })}\n`
	);

	return { stdout: '', stderr: '' };
};

function ensureRootArgument(arguments_: readonly string[]): string {
	const index = arguments_.indexOf('ensure');
	const root = arguments_.at(index + 2);

	if (root === undefined) {
		throw new Error('the ensure command did not include a root argument');
	}

	return root;
}

function resultFileArgument(arguments_: readonly string[]): string {
	const index = arguments_.indexOf('--result-file');
	const file = arguments_.at(index + 1);

	if (file === undefined) {
		throw new Error(
			'the ensure command did not include a result file argument'
		);
	}

	return file;
}

function retainedResultLine(name: string): string {
	return `${JSON.stringify({
		kind: 'root-ensure',
		data: {
			status: 'retained',
			root: {
				name,
				expired: false,
				createdAt: '2026-01-01T00:00:00.000Z',
				updatedAt: '2026-01-01T00:00:00.000Z',
				targets: [
					{
						storePathHash: '1'.repeat(32),
						storePath: `/nix/store/${'1'.repeat(32)}-app`,
						present: true
					}
				]
			}
		}
	})}\n`;
}

function buildRequiredResultLine(unavailable: readonly string[]): string {
	return `${JSON.stringify({
		kind: 'root-ensure',
		data: { status: 'build-required', unavailable }
	})}\n`;
}

const alwaysAvailableFetcher: typeof fetch = () =>
	Promise.resolve(Response.json({ missingStorePathHashes: [] }));

function recordingFetcher(): {
	readonly requestedUrls: readonly string[];
	readonly fetcher: typeof fetch;
} {
	const requestedUrls: string[] = [];

	return {
		requestedUrls,
		fetcher: (input) => {
			requestedUrls.push(input instanceof Request ? input.url : String(input));

			return Promise.resolve(Response.json({ missingStorePathHashes: [] }));
		}
	};
}

function rootCommandTarget(arguments_: readonly string[]): string {
	const index = arguments_.indexOf(
		arguments_.includes('targets') ? 'targets' : 'ensure'
	);
	const root = arguments_.at(index + 2);

	if (root === undefined) {
		throw new Error('the command did not include a root argument');
	}

	return root;
}

function rootTargetsResultLine(storePaths: readonly StorePathString[]): string {
	return `${JSON.stringify({
		kind: 'root-targets',
		data: storePaths.map((storePathValue, index) => ({
			storePathHash: String(index % 10).repeat(32),
			storePath: storePathValue,
			present: true
		}))
	})}\n`;
}

function preFilterRunner(options: {
	readonly targetsByRoot?: ReadonlyMap<string, readonly StorePathString[]>;
	readonly ensureRetainedRoots?: ReadonlySet<string>;
	readonly failTargetsForRoot?: string;
	readonly failEnsureForRoot?: string;
}): EnsureRunner {
	return async (_command, arguments_) => {
		const root = rootCommandTarget(arguments_);

		if (arguments_.includes('targets')) {
			if (options.failTargetsForRoot === root) {
				throw new Error('root targets failed');
			}

			await writeFile(
				resultFileArgument(arguments_),
				rootTargetsResultLine(options.targetsByRoot?.get(root) ?? [])
			);

			return { stdout: '', stderr: '' };
		}

		if (options.failEnsureForRoot === root) {
			throw new Error('root ensure failed');
		}

		await writeFile(
			resultFileArgument(arguments_),
			options.ensureRetainedRoots?.has(root) === true
				? retainedResultLine(root)
				: buildRequiredResultLine([`/nix/store/${'9'.repeat(32)}-unavailable`])
		);

		return { stdout: '', stderr: '' };
	};
}

function singleCohort(evaluations: readonly TargetEvaluation[]): Cohort {
	const targets = evaluations.map((entry) => entry.target);

	return {
		key: 'cohort-first',
		system: 'x86_64-linux',
		os: 'ubuntu-latest',
		remote: true,
		targets,
		installables: targets.map(
			(target) => `${target.attr}^${target.outputs.join(',')}`
		)
	};
}

describe('cohortPreFilter', () => {
	let directory: string;

	beforeEach(async () => {
		directory = await mkdtemp(
			path.join(tmpdir(), 'cupboard-cohort-prefilter-')
		);
	});

	const outPath = storePath(`/nix/store/${'1'.repeat(32)}-out`);
	const developmentPath = storePath(`/nix/store/${'2'.repeat(32)}-dev`);
	const changedPath = storePath(`/nix/store/${'3'.repeat(32)}-changed`);
	const firstRoot = 'github:owner/repo/main/first';

	it('keeps a duplicate-attribute cohort when one retention root is missing', async () => {
		const first = evaluation('first', outPath);
		const second: TargetEvaluation = {
			...evaluation('second', developmentPath),
			target: { ...first.target, rootSuffix: 'second', outputs: ['dev'] }
		};
		const decisions = await cohortPreFilter(
			planInputs({ temporaryDirectory: directory }),
			{ cohorts: [singleCohort([first, second])] },
			[first, second],
			preFilterRunner({
				targetsByRoot: new Map([
					[firstRoot, []],
					['github:owner/repo/main/second', [developmentPath]]
				]),
				ensureRetainedRoots: new Set(['github:owner/repo/main/second'])
			})
		);
		expect(decisions).toStrictEqual([{ key: 'cohort-first', pruned: false }]);
	});

	it('distinguishes selected outputs of the same component attribute under one root', async () => {
		const initial = evaluation('first', developmentPath);
		const first: TargetEvaluation = {
			...initial,
			target: { ...initial.target, outputs: ['dev'] }
		};
		const second: TargetEvaluation = {
			...evaluation('first', outPath),
			target: { ...first.target, outputs: ['out'] }
		};
		const decisions = await cohortPreFilter(
			planInputs({ temporaryDirectory: directory }),
			{ cohorts: [singleCohort([first, second])] },
			[first, second],
			preFilterRunner({
				targetsByRoot: new Map([[firstRoot, [outPath]]]),
				ensureRetainedRoots: new Set([firstRoot])
			})
		);
		expect(decisions).toStrictEqual([{ key: 'cohort-first', pruned: false }]);
	});

	it('propagates cancellation instead of recording it as an advisory failure', async () => {
		const first = evaluation('first', outPath);
		const controller = new AbortController();
		const reason = new Error('cancel cohort pre-filter');
		const runner: EnsureRunner = (_command, _arguments, signal) => {
			expect(signal).toBe(controller.signal);
			controller.abort(reason);

			return Promise.reject(reason);
		};

		await expect(
			cohortPreFilter(
				planInputs({ temporaryDirectory: directory }),
				{ cohorts: [singleCohort([first])] },
				[first],
				runner,
				controller.signal
			)
		).rejects.toBe(reason);
	});

	it('prunes a cohort whose member is fully covered by its reconciled list, and still refreshes its root', async () => {
		const ensuredRoots: string[] = [];
		const first = evaluation('first', outPath);
		const runner: EnsureRunner = async (_command, arguments_) => {
			if (arguments_.includes('targets')) {
				await writeFile(
					resultFileArgument(arguments_),
					rootTargetsResultLine([outPath])
				);
				return { stdout: '', stderr: '' };
			}

			const root = rootCommandTarget(arguments_);
			ensuredRoots.push(root);
			await writeFile(resultFileArgument(arguments_), retainedResultLine(root));
			return { stdout: '', stderr: '' };
		};

		const decisions = await cohortPreFilter(
			planInputs({ temporaryDirectory: directory }),
			{ cohorts: [singleCohort([first])] },
			[first],
			runner
		);

		expect({ decisions, ensuredRoots }).toStrictEqual({
			decisions: [{ key: 'cohort-first', pruned: true }],
			ensuredRoots: [firstRoot]
		});
	});

	it('does not prune when the reconciled list is no longer fully retained', async () => {
		const first = evaluation('first', outPath);

		const decisions = await cohortPreFilter(
			planInputs({ temporaryDirectory: directory }),
			{ cohorts: [singleCohort([first])] },
			[first],
			preFilterRunner({
				targetsByRoot: new Map([[firstRoot, [outPath]]]),
				ensureRetainedRoots: new Set()
			})
		);

		expect(decisions).toStrictEqual([{ key: 'cohort-first', pruned: false }]);
	});

	it('does not prune, and records a reason, when the ensure call fails', async () => {
		const first = evaluation('first', outPath);

		const decisions = await cohortPreFilter(
			planInputs({ temporaryDirectory: directory }),
			{ cohorts: [singleCohort([first])] },
			[first],
			preFilterRunner({
				targetsByRoot: new Map([[firstRoot, [outPath]]]),
				failEnsureForRoot: firstRoot
			})
		);

		expect(decisions).toStrictEqual([
			{
				key: 'cohort-first',
				pruned: false,
				reason:
					'.#first: Could not ensure retention root github:owner/repo/main/first'
			}
		]);
	});

	it('does not prune, and records a reason, when reading the reconciled list fails', async () => {
		const first = evaluation('first', outPath);

		const decisions = await cohortPreFilter(
			planInputs({ temporaryDirectory: directory }),
			{ cohorts: [singleCohort([first])] },
			[first],
			preFilterRunner({ failTargetsForRoot: firstRoot })
		);

		expect(decisions).toStrictEqual([
			{
				key: 'cohort-first',
				pruned: false,
				reason:
					'.#first: Could not read the reconciled targets of github:owner/repo/main/first'
			}
		]);
	});

	it('does not prune a target whose current output the reconciled list misses', async () => {
		const first = evaluation('first', changedPath);

		const decisions = await cohortPreFilter(
			planInputs({ temporaryDirectory: directory }),
			{ cohorts: [singleCohort([first])] },
			[first],
			preFilterRunner({
				targetsByRoot: new Map([[firstRoot, [outPath]]]),
				ensureRetainedRoots: new Set([firstRoot])
			})
		);

		expect(decisions).toStrictEqual([{ key: 'cohort-first', pruned: false }]);
	});

	it('does not prune, and never ensures, a root with an empty reconciled list', async () => {
		const ensuredRoots: string[] = [];
		const first = evaluation('first', outPath);
		const runner: EnsureRunner = async (_command, arguments_) => {
			if (!arguments_.includes('targets')) {
				ensuredRoots.push(rootCommandTarget(arguments_));
				return { stdout: '', stderr: '' };
			}

			await writeFile(
				resultFileArgument(arguments_),
				rootTargetsResultLine([])
			);

			return { stdout: '', stderr: '' };
		};

		const decisions = await cohortPreFilter(
			planInputs({ temporaryDirectory: directory }),
			{ cohorts: [singleCohort([first])] },
			[first],
			runner
		);

		expect({ decisions, ensuredRoots }).toStrictEqual({
			decisions: [{ key: 'cohort-first', pruned: false }],
			ensuredRoots: []
		});
	});

	it('never reads or ensures a target whose outputs are not all known, and always spawns it', async () => {
		const calls: string[] = [];
		const runner: EnsureRunner = (_command, arguments_) => {
			calls.push(rootCommandTarget(arguments_));
			return Promise.reject(new Error('should not be called'));
		};
		const unknownOutputTarget = {
			attr: '.#unknown',
			rootDrvPath: targetRootDrvPath,
			system: 'x86_64-linux',
			os: 'ubuntu-latest',
			remote: true,
			bestEffort: false,
			rootSuffix: 'unknown',
			outputs: ['out', 'dev']
		};
		const partiallyResolvedEvaluation: TargetEvaluation = {
			target: unknownOutputTarget,
			rootDrvPath: '/nix/store/unknown.drv',
			targetPaths: [outPath]
		};

		const decisions = await cohortPreFilter(
			planInputs({ temporaryDirectory: directory }),
			{ cohorts: [singleCohort([partiallyResolvedEvaluation])] },
			[partiallyResolvedEvaluation],
			runner
		);

		expect({ decisions, calls }).toStrictEqual({
			decisions: [{ key: 'cohort-first', pruned: false }],
			calls: []
		});
	});

	it('always spawns an unevaluated best-effort target', async () => {
		const unevaluatedTarget = {
			attr: '.#broken',
			system: 'x86_64-linux',
			os: 'ubuntu-latest',
			remote: true,
			bestEffort: true,
			rootSuffix: 'broken',
			outputs: ['out']
		};
		const cohort: Cohort = {
			key: 'cohort-broken',
			system: 'x86_64-linux',
			os: 'ubuntu-latest',
			remote: true,
			targets: [unevaluatedTarget],
			installables: ['.#broken^out']
		};

		const decisions = await cohortPreFilter(
			planInputs({ temporaryDirectory: directory }),
			{ cohorts: [cohort] },
			[],
			() => Promise.reject(new Error('should not be called'))
		);

		expect(decisions).toStrictEqual([{ key: 'cohort-broken', pruned: false }]);
	});

	it('prunes a component-publication cohort only once every component is covered by the shared root', async () => {
		const componentA: TargetEvaluation = {
			target: {
				attr: '.#component-a',
				rootDrvPath: targetRootDrvPath,
				system: 'x86_64-linux',
				os: 'ubuntu-latest',
				remote: true,
				bestEffort: true,
				rootSuffix: 'system',
				outputs: ['out']
			},
			rootDrvPath: '/nix/store/component-a.drv',
			targetPaths: [outPath]
		};
		const componentB: TargetEvaluation = {
			target: { ...componentA.target, attr: '.#component-b' },
			rootDrvPath: '/nix/store/component-b.drv',
			targetPaths: [developmentPath]
		};
		const systemRoot = 'github:owner/repo/main/system';
		const cohort = singleCohort([componentA, componentB]);

		const partiallyCovered = await cohortPreFilter(
			planInputs({ temporaryDirectory: directory }),
			{ cohorts: [cohort] },
			[componentA, componentB],
			preFilterRunner({
				targetsByRoot: new Map([[systemRoot, [outPath]]]),
				ensureRetainedRoots: new Set([systemRoot])
			})
		);

		expect(partiallyCovered).toStrictEqual([
			{ key: 'cohort-first', pruned: false }
		]);

		const fullyCovered = await cohortPreFilter(
			planInputs({ temporaryDirectory: directory }),
			{ cohorts: [cohort] },
			[componentA, componentB],
			preFilterRunner({
				targetsByRoot: new Map([[systemRoot, [outPath, developmentPath]]]),
				ensureRetainedRoots: new Set([systemRoot])
			})
		);

		expect(fullyCovered).toStrictEqual([{ key: 'cohort-first', pruned: true }]);
	});
});

interface TargetsEvent {
	readonly kind: string;
	readonly data: readonly unknown[];
}

interface BatchedRootCall {
	readonly command: 'root targets --plan' | 'root ensure --plan';
	readonly roots: readonly {
		readonly name: string;
		readonly paths: readonly StorePathString[];
	}[];
}

// Answers `root targets --plan` and `root ensure --plan` for the roots of the
// plan file that each invocation reads, and records what the file listed.
function batchedPreFilterRunner(
	options: {
		readonly reconciledByRoot?: ReadonlyMap<string, readonly StorePathString[]>;
		readonly retainedRoots?: ReadonlySet<string>;
		readonly failTargets?: boolean;
		readonly failEnsure?: boolean;
		// Replaces the event that `root targets --plan` records.
		readonly targetsEvent?: (event: TargetsEvent) => unknown;
	} = {}
): { readonly runner: EnsureRunner; readonly calls: BatchedRootCall[] } {
	const calls: BatchedRootCall[] = [];
	const runner: EnsureRunner = async (_command, arguments_) => {
		const planFile = arguments_.at(arguments_.indexOf('--plan') + 1);

		if (planFile === undefined) {
			throw new Error('the command did not include a plan file argument');
		}

		const planDocument: unknown = JSON.parse(await readFile(planFile, 'utf8'));
		const roots = retainedRoots(publishPlanDocumentSchema.parse(planDocument));
		const isTargets = arguments_.includes('targets');

		calls.push({
			command: isTargets ? 'root targets --plan' : 'root ensure --plan',
			roots: roots.map((root) => ({ name: root.name, paths: root.targets }))
		});

		if (isTargets ? options.failTargets : options.failEnsure) {
			throw new Error('batched command failed');
		}

		const targetsEvent = {
			kind: 'root-target-listings',
			data: roots.map((root) => ({
				name: root.name,
				targets: (options.reconciledByRoot?.get(root.name) ?? root.targets).map(
					(storePathValue, index) => ({
						storePathHash: String(index % 10).repeat(32),
						storePath: storePathValue,
						present: true
					})
				)
			}))
		};

		await writeFile(
			resultFileArgument(arguments_),
			`${JSON.stringify(
				isTargets
					? (options.targetsEvent?.(targetsEvent) ?? targetsEvent)
					: {
							kind: 'root-ensures',
							data: roots.map((root) =>
								options.retainedRoots === undefined ||
								options.retainedRoots.has(root.name)
									? {
											name: root.name,
											status: 'retained',
											root: {
												name: root.name,
												expired: false,
												createdAt: '2026-01-01T00:00:00.000Z',
												updatedAt: '2026-01-01T00:00:00.000Z',
												targets: []
											}
										}
									: {
											name: root.name,
											status: 'build-required',
											unavailable: [`/nix/store/${'9'.repeat(32)}-unavailable`]
										}
							)
						}
			)}\n`
		);

		return { stdout: '', stderr: '' };
	};

	return { runner, calls };
}

// Counts the invocations of each root subcommand form.
function countingRunner(
	runner: EnsureRunner,
	counts: Record<string, number>
): EnsureRunner {
	return (command, arguments_, signal, environment) => {
		const form = [
			'root',
			arguments_.includes('targets') ? 'targets' : 'ensure',
			...(arguments_.includes('--plan') ? ['--plan'] : [])
		].join(' ');

		counts[form] = (counts[form] ?? 0) + 1;

		return runner(command, arguments_, signal, environment);
	};
}

function rootOf(entry: TargetEvaluation): string {
	return joinRoot('github:owner/repo/main', entry.target.rootSuffix);
}

function cohortOf(entry: TargetEvaluation): Cohort {
	return {
		...singleCohort([entry]),
		key: `cohort-${entry.target.rootSuffix}`
	};
}

describe('cohortPreFilter processes', () => {
	let directory: string;

	beforeEach(async () => {
		directory = await mkdtemp(
			path.join(tmpdir(), 'cupboard-cohort-prefilter-')
		);
	});

	const members = Array.from({ length: 100 }, (_, index) =>
		evaluation(
			`app-${String(index)}`,
			storePath(`/nix/store/${String(index).padStart(32, '0')}-app`)
		)
	);
	it.each([
		{
			name: 'starts two processes for each member of a cohort of 100',
			mode: 'per-target' as const,
			expected: { 'root targets': 100, 'root ensure': 100 }
		},
		{
			name: 'starts two processes for the whole cohort of 100',
			mode: 'batched' as const,
			expected: { 'root targets --plan': 1, 'root ensure --plan': 1 }
		}
	])('$name', async ({ mode, expected }) => {
		const counts: Record<string, number> = {};
		const inner =
			mode === 'batched'
				? batchedPreFilterRunner().runner
				: preFilterRunner({
						targetsByRoot: new Map(
							members.map((entry) => [rootOf(entry), entry.targetPaths])
						),
						ensureRetainedRoots: new Set(members.map((entry) => rootOf(entry)))
					});

		const decisions = await cohortPreFilter(
			planInputs({ temporaryDirectory: directory }),
			{ cohorts: [singleCohort(members)] },
			members,
			countingRunner(inner, counts),
			undefined,
			() => Promise.resolve(mode)
		);

		expect({ decisions, counts }).toStrictEqual({
			decisions: [{ key: 'cohort-first', pruned: true }],
			counts: expected
		});
	});

	const firstPath = storePath(`/nix/store/${'1'.repeat(32)}-a`);
	const secondPath = storePath(`/nix/store/${'2'.repeat(32)}-b`);
	const first = evaluation('first', firstPath);
	const second = evaluation('second', secondPath);
	const third = evaluation(
		'third',
		storePath(`/nix/store/${'3'.repeat(32)}-c`)
	);
	const cohorts = [first, second, third].map((entry) => cohortOf(entry));
	const evaluations = [first, second, third];

	it('prunes only the cohorts whose roots are retained and complete, and ensures only non-empty roots', async () => {
		const { runner, calls } = batchedPreFilterRunner({
			reconciledByRoot: new Map([
				[rootOf(first), first.targetPaths],
				[rootOf(second), first.targetPaths],
				[rootOf(third), []]
			])
		});

		const decisions = await cohortPreFilter(
			planInputs({ temporaryDirectory: directory }),
			{ cohorts },
			evaluations,
			runner,
			undefined,
			() => Promise.resolve('batched')
		);

		expect({ decisions, calls }).toStrictEqual({
			decisions: [
				{ key: 'cohort-first', pruned: true },
				{ key: 'cohort-second', pruned: false },
				{ key: 'cohort-third', pruned: false }
			],
			calls: [
				{
					command: 'root targets --plan',
					roots: [
						{ name: rootOf(first), paths: first.targetPaths },
						{ name: rootOf(second), paths: second.targetPaths },
						{ name: rootOf(third), paths: third.targetPaths }
					]
				},
				{
					command: 'root ensure --plan',
					roots: [
						{ name: rootOf(first), paths: first.targetPaths },
						{ name: rootOf(second), paths: first.targetPaths }
					]
				}
			]
		});
	});

	it('does not prune a cohort whose root the cache cannot serve', async () => {
		const { runner } = batchedPreFilterRunner({
			retainedRoots: new Set([rootOf(first)])
		});

		const decisions = await cohortPreFilter(
			planInputs({ temporaryDirectory: directory }),
			{ cohorts },
			evaluations,
			runner,
			undefined,
			() => Promise.resolve('batched')
		);

		expect(decisions).toStrictEqual([
			{ key: 'cohort-first', pruned: true },
			{ key: 'cohort-second', pruned: false },
			{ key: 'cohort-third', pruned: false }
		]);
	});

	it('reads and ensures a root shared by components once', async () => {
		const componentA = evaluation('system', firstPath);
		const componentB: TargetEvaluation = {
			...evaluation('system', secondPath),
			target: { ...componentA.target, attr: '.#component-b' }
		};
		const { runner, calls } = batchedPreFilterRunner({
			reconciledByRoot: new Map([
				[
					rootOf(componentA),
					[...componentA.targetPaths, ...componentB.targetPaths]
				]
			])
		});

		const decisions = await cohortPreFilter(
			planInputs({ temporaryDirectory: directory }),
			{ cohorts: [singleCohort([componentA, componentB])] },
			[componentA, componentB],
			runner,
			undefined,
			() => Promise.resolve('batched')
		);

		expect({ decisions, calls }).toStrictEqual({
			decisions: [{ key: 'cohort-first', pruned: true }],
			calls: [
				{
					command: 'root targets --plan',
					roots: [
						{
							name: rootOf(componentA),
							paths: [...componentA.targetPaths, ...componentB.targetPaths]
						}
					]
				},
				{
					command: 'root ensure --plan',
					roots: [
						{
							name: rootOf(componentA),
							paths: [...componentA.targetPaths, ...componentB.targetPaths]
						}
					]
				}
			]
		});
	});

	it('starts no process for a target whose outputs are not all known', async () => {
		const partial: TargetEvaluation = {
			...first,
			target: { ...first.target, outputs: ['out', 'dev'] }
		};
		const { runner, calls } = batchedPreFilterRunner();

		const decisions = await cohortPreFilter(
			planInputs({ temporaryDirectory: directory }),
			{ cohorts: [singleCohort([partial])] },
			[partial],
			runner,
			undefined,
			() => Promise.resolve('batched')
		);

		expect({ decisions, calls }).toStrictEqual({
			decisions: [{ key: 'cohort-first', pruned: false }],
			calls: []
		});
	});

	it.each([
		{
			name: 'reading the reconciled lists fails',
			options: { failTargets: true },
			reason: (entry: TargetEvaluation) =>
				`${entry.target.attr}: Could not read the reconciled targets of ${rootOf(first)}, ${rootOf(second)}, ${rootOf(third)}`
		},
		{
			name: 'ensuring the roots fails',
			options: { failEnsure: true },
			reason: (entry: TargetEvaluation) =>
				`${entry.target.attr}: Could not ensure retention root ${rootOf(first)}, ${rootOf(second)}, ${rootOf(third)}`
		}
	])(
		'does not prune, and records a reason for every cohort, when $name',
		async ({ options, reason }) => {
			const { runner } = batchedPreFilterRunner(options);

			const decisions = await cohortPreFilter(
				planInputs({ temporaryDirectory: directory }),
				{ cohorts },
				evaluations,
				runner,
				undefined,
				() => Promise.resolve('batched')
			);

			expect(decisions).toStrictEqual(
				evaluations.map((entry) => ({
					key: `cohort-${entry.target.rootSuffix}`,
					pruned: false,
					reason: reason(entry)
				}))
			);
		}
	);

	const rootDescription = `${rootOf(first)}, ${rootOf(second)}, ${rootOf(third)}`;

	it.each([
		{
			name: 'omits a root',
			targetsEvent: (event: TargetsEvent) => ({
				...event,
				data: event.data.slice(0, 2)
			}),
			reason: `Cupboard recorded no result while reading the targets of ${rootOf(third)}`
		},
		{
			name: 'is not a list of listings',
			targetsEvent: (event: TargetsEvent) => ({
				...event,
				data: 'unreadable'
			}),
			reason: `Cupboard recorded an invalid result while reading the targets of ${rootDescription}`
		},
		{
			name: 'has no root-target-listings event',
			targetsEvent: (event: TargetsEvent) => ({
				...event,
				kind: 'root-targets'
			}),
			reason: `Cupboard recorded no result while reading the targets of ${rootDescription}`
		}
	])(
		'does not prune, and records a reason for every cohort, when the result of root targets --plan $name',
		async ({ targetsEvent, reason }) => {
			const { runner, calls } = batchedPreFilterRunner({ targetsEvent });

			const decisions = await cohortPreFilter(
				planInputs({ temporaryDirectory: directory }),
				{ cohorts },
				evaluations,
				runner,
				undefined,
				() => Promise.resolve('batched')
			);

			expect({
				decisions,
				commands: calls.map((call) => call.command)
			}).toStrictEqual({
				decisions: evaluations.map((entry) => ({
					key: `cohort-${entry.target.rootSuffix}`,
					pruned: false,
					reason: `${entry.target.attr}: ${reason}`
				})),
				commands: ['root targets --plan']
			});
		}
	);

	it('propagates cancellation from a batched command', async () => {
		const controller = new AbortController();
		const reason = new Error('cancel cohort pre-filter');
		const runner: EnsureRunner = (_command, _arguments, signal) => {
			expect(signal).toBe(controller.signal);
			controller.abort(reason);

			return Promise.reject(reason);
		};

		await expect(
			cohortPreFilter(
				planInputs({ temporaryDirectory: directory }),
				{ cohorts },
				evaluations,
				runner,
				controller.signal,
				() => Promise.resolve('batched')
			)
		).rejects.toBe(reason);
	});
});

describe('cohort-matrix output', () => {
	it('plans 260 targets in three cohort jobs', async () => {
		const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-plan-'));
		const output = path.join(directory, 'output');
		const targets = Array.from({ length: 260 }, (_, index) => ({
			...target,
			attr: `.#packages.x86_64-linux.app-${String(index)}`,
			rootSuffix: `x86_64-linux/app-${String(index)}`,
			cohort: `group-${String(index % 3)}`
		}));

		await planAction(
			{ ...baseOptions, targets: JSON.stringify(targets) },
			{
				environment: { RUNNER_TEMP: directory, GITHUB_OUTPUT: output },
				reporter: recordingGithubReporter().reporter
			}
		);

		const outputs = await readFile(output, 'utf8');
		const targetMatrixLine = outputs
			.split('\n')
			.find((line) => line.startsWith('target-matrix='));
		const targetMatrix: unknown = JSON.parse(
			targetMatrixLine?.slice('target-matrix='.length) ?? '{}'
		);

		expect(targetMatrix).toStrictEqual({
			include: targets.map((entry) => ({
				attr: entry.attr,
				system: entry.system,
				os: entry.os,
				remote: entry.remote,
				bestEffort: false,
				rootSuffix: entry.rootSuffix,
				outputs: ['out'],
				root: `github:owner/repo/main/${entry.rootSuffix}`,
				runsOn: entry.os
			}))
		});

		expect(await cohortMatrixTolerance(output)).toStrictEqual(
			['group-0', 'group-1', 'group-2'].map((cohort) => ({
				attrs: targets
					.filter((entry) => entry.cohort === cohort)
					.map((entry) => entry.attr),
				bestEffort: false
			}))
		);
	});

	it('rejects more than 256 cohort jobs', async () => {
		const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-plan-'));
		const targets = Array.from(
			{ length: maximumMatrixJobs + 1 },
			(_, index) => ({
				...target,
				attr: `.#packages.x86_64-linux.app-${String(index)}`,
				rootSuffix: `x86_64-linux/app-${String(index)}`
			})
		);

		await expect(
			planAction(
				{ ...baseOptions, targets: JSON.stringify(targets) },
				{
					environment: {
						RUNNER_TEMP: directory,
						GITHUB_OUTPUT: path.join(directory, 'output')
					},
					reporter: recordingGithubReporter().reporter
				}
			)
		).rejects.toThrow(
			new MatrixJobLimitError('cohort', targets.length, maximumMatrixJobs)
		);
	});

	it.each([
		{
			reason: 'selected targets are rebuilt',
			options: { build: 'rebuild' }
		},
		{
			reason: 'their runtime closure must be published',
			options: { publish: 'closure' }
		}
	])('keeps a cached target in the plan when $reason', async ({ options }) => {
		const planDirectory = await mkdtemp(path.join(tmpdir(), 'cupboard-plan-'));
		const appStorePath = `/nix/store/${'1'.repeat(32)}-app`;
		const appNode = {
			env: { out: appStorePath },
			inputs: { drvs: {} },
			outputs: { out: { path: `${'1'.repeat(32)}-app` } }
		};
		const evaluator: NixEvaluator = () =>
			Promise.resolve({
				stdout: JSON.stringify({
					derivations: { [targetRootDrvPath]: appNode }
				})
			});
		const recordedCalls: string[][] = [];
		const runner: EnsureRunner = async (_command, arguments_) => {
			recordedCalls.push([...arguments_]);

			if (!arguments_.includes('targets')) {
				throw new Error('a cached target must remain in the plan');
			}

			await writeFile(
				resultFileArgument(arguments_),
				rootTargetsResultLine([])
			);

			return { stdout: '', stderr: '' };
		};

		await planAction(
			{
				...baseOptions,
				optimise: 'true',
				...options,
				...(options.build === 'rebuild' && {
					store: 'ssh-ng://build@example.test'
				})
			},
			{
				environment: {
					GITHUB_RUN_ID: '12345',
					RUNNER_TEMP: planDirectory,
					GITHUB_OUTPUT: path.join(planDirectory, 'output')
				},
				dependencies: {
					evaluator,
					storeDirectory: storeDirectorySchema.parse('/nix/store'),
					inspectCommandOptions: completeTargetsOption,
					fetcher: alwaysAvailableFetcher,
					runner
				}
			}
		);

		const outputs = await readFile(path.join(planDirectory, 'output'), 'utf8');

		expect({
			rootCommands: recordedCalls.map((arguments_) =>
				arguments_.includes('targets') ? 'targets' : 'ensure'
			),
			targetRetained: outputs.includes('target-matrix={"include":[]}'),
			cohortCount: outputs.includes('cohort-count=1\n')
		}).toStrictEqual({
			rootCommands: [],
			targetRetained: false,
			cohortCount: true
		});
	});

	it('skips a cached target when publishing selected outputs', async () => {
		const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-plan-'));
		const appStorePath = `/nix/store/${'1'.repeat(32)}-app`;
		const evaluator: NixEvaluator = () =>
			Promise.resolve({
				stdout: JSON.stringify({
					derivations: {
						[targetRootDrvPath]: {
							env: { out: appStorePath },
							inputs: { drvs: {} },
							outputs: { out: { path: `${'1'.repeat(32)}-app` } }
						}
					}
				})
			});
		const calls: string[][] = [];
		const runner: EnsureRunner = async (_command, arguments_) => {
			calls.push([...arguments_]);

			if (arguments_.includes('targets')) {
				await writeFile(
					resultFileArgument(arguments_),
					rootTargetsResultLine([storePath(appStorePath)])
				);

				return { stdout: '', stderr: '' };
			}

			const root = rootCommandTarget(arguments_);
			await writeFile(resultFileArgument(arguments_), retainedResultLine(root));

			return { stdout: '', stderr: '' };
		};

		await planAction(
			{ ...baseOptions, optimise: 'true', publish: 'outputs' },
			{
				environment: {
					GITHUB_RUN_ID: '12345',
					RUNNER_TEMP: directory,
					GITHUB_OUTPUT: path.join(directory, 'output')
				},
				dependencies: {
					evaluator,
					storeDirectory: storeDirectorySchema.parse('/nix/store'),
					inspectCommandOptions: completeTargetsOption,
					fetcher: alwaysAvailableFetcher,
					runner
				}
			}
		);

		const outputs = await readFile(path.join(directory, 'output'), 'utf8');

		expect({
			rootCommands: calls.map((arguments_) =>
				arguments_.includes('targets') ? 'targets' : 'ensure'
			),
			targetRetained: outputs.includes('target-matrix={"include":[]}'),
			cohortCount: outputs.includes('cohort-count=0\n')
		}).toStrictEqual({
			rootCommands: ['ensure', 'targets', 'ensure'],
			targetRetained: true,
			cohortCount: true
		});
	});

	it.each([
		{
			name: 'the job OIDC token',
			variables: {},
			credential: { oidc: true, key: undefined }
		},
		{
			name: 'the destination access key',
			variables: { ACCESS_KEY: destinationAccessKey },
			credential: { oidc: false, key: destinationAccessKey }
		}
	])(
		'runs root ensure and root targets with $name',
		async ({ variables, credential }) => {
			const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-plan-'));
			const appStorePath = `/nix/store/${'1'.repeat(32)}-app`;
			const evaluator: NixEvaluator = () =>
				Promise.resolve({
					stdout: JSON.stringify({
						derivations: {
							[targetRootDrvPath]: {
								env: { out: appStorePath },
								inputs: { drvs: {} },
								outputs: { out: { path: `${'1'.repeat(32)}-app` } }
							}
						}
					})
				});
			const calls: {
				readonly command: string;
				readonly oidc: boolean;
				readonly key: string | undefined;
			}[] = [];
			const runner: EnsureRunner = async (
				_command,
				arguments_,
				_signal,
				commandEnvironment
			) => {
				calls.push({
					command: arguments_.includes('targets') ? 'targets' : 'ensure',
					oidc: arguments_.includes('--github-oidc'),
					key: commandEnvironment?.CUPBOARD_ACCESS_KEY
				});

				if (arguments_.includes('targets')) {
					await writeFile(
						resultFileArgument(arguments_),
						rootTargetsResultLine([storePath(appStorePath)])
					);

					return { stdout: '', stderr: '' };
				}

				const root = rootCommandTarget(arguments_);
				await writeFile(
					resultFileArgument(arguments_),
					retainedResultLine(root)
				);

				return { stdout: '', stderr: '' };
			};

			await planAction(
				{ ...baseOptions, optimise: 'true', publish: 'outputs' },
				{
					environment: {
						GITHUB_RUN_ID: '12345',
						RUNNER_TEMP: directory,
						GITHUB_OUTPUT: path.join(directory, 'output'),
						...variables
					},
					dependencies: {
						evaluator,
						storeDirectory: storeDirectorySchema.parse('/nix/store'),
						inspectCommandOptions: completeTargetsOption,
						fetcher: alwaysAvailableFetcher,
						inspectVersion: () => Promise.resolve('v0.0.56'),
						runner
					}
				}
			);

			expect(calls).toStrictEqual(
				['ensure', 'targets', 'ensure'].map((command) => ({
					command,
					...credential
				}))
			);
		}
	);

	it.each(['outputs', 'built'] as const)(
		'prunes root-covered cohorts only with outputs publication, scope %s',
		async (publish) => {
			const planDirectory = await mkdtemp(
				path.join(tmpdir(), 'cupboard-plan-')
			);
			const appStorePath = `/nix/store/${'1'.repeat(32)}-app`;
			const appNode = {
				env: { out: appStorePath },
				inputs: { drvs: {} },
				outputs: { out: { path: `${'1'.repeat(32)}-app` } }
			};
			const evaluator: NixEvaluator = () =>
				Promise.resolve({
					stdout: JSON.stringify({
						derivations: { [targetRootDrvPath]: appNode }
					})
				});
			const runner: EnsureRunner = async (_command, arguments_) => {
				if (arguments_.includes('targets')) {
					await writeFile(
						resultFileArgument(arguments_),
						rootTargetsResultLine([storePath(appStorePath)])
					);
					return { stdout: '', stderr: '' };
				}

				const root = rootCommandTarget(arguments_);
				await writeFile(
					resultFileArgument(arguments_),
					retainedResultLine(root)
				);
				return { stdout: '', stderr: '' };
			};

			await planAction(
				{ ...baseOptions, optimise: 'true', publish },
				{
					environment: {
						GITHUB_RUN_ID: '12345',
						RUNNER_TEMP: planDirectory,
						GITHUB_OUTPUT: path.join(planDirectory, 'output')
					},
					dependencies: {
						evaluator,
						storeDirectory: storeDirectorySchema.parse('/nix/store'),
						inspectCommandOptions: completeTargetsOption,
						fetcher: alwaysAvailableFetcher,
						runner
					}
				}
			);

			const outputs = await readFile(
				path.join(planDirectory, 'output'),
				'utf8'
			);

			expect(outputs).toContain('target-matrix={"include":[]}\n');
			expect({
				emptyMatrix: outputs.includes('cohort-matrix={"include":[]}\n'),
				count: outputs
					.split('\n')
					.find((line) => line.startsWith('cohort-count='))
			}).toStrictEqual({
				emptyMatrix: publish === 'outputs',
				count: `cohort-count=${publish === 'outputs' ? '0' : '1'}`
			});
		}
	);

	it('includes the evaluated expected path and derived installable in a surviving cohort', async () => {
		const planDirectory = await mkdtemp(path.join(tmpdir(), 'cupboard-plan-'));
		const appStorePath = `/nix/store/${'1'.repeat(32)}-app`;
		const appNode = {
			env: { out: appStorePath },
			inputs: { drvs: {} },
			outputs: { out: { path: `${'1'.repeat(32)}-app` } }
		};
		const evaluator: NixEvaluator = () =>
			Promise.resolve({
				stdout: JSON.stringify({
					derivations: { [targetRootDrvPath]: appNode }
				})
			});
		await planAction(
			{ ...baseOptions, optimise: 'true' },
			{
				environment: {
					GITHUB_RUN_ID: '12345',
					RUNNER_TEMP: planDirectory,
					GITHUB_OUTPUT: path.join(planDirectory, 'output')
				},
				dependencies: {
					evaluator,
					storeDirectory: storeDirectorySchema.parse('/nix/store'),
					inspectCommandOptions: completeTargetsOption,
					fetcher: alwaysAvailableFetcher,
					runner: preFilterRunner({})
				}
			}
		);

		const outputs = await readFile(path.join(planDirectory, 'output'), 'utf8');

		expect(outputs).toContain(
			'cohort-matrix={"include":[{"key":"cohort-x86_64-linux-ubuntu-latest-remote-5de0c136a0cc5dfe",' +
				'"name":"x86_64-linux/app on remote builders",' +
				'"attrs":[".#packages.x86_64-linux.app"],' +
				'"installables":[".#packages.x86_64-linux.app^out"],' +
				`"queryInstallables":["${targetRootDrvPath}^out"],` +
				`"expectedPaths":["${appStorePath}"],` +
				'"system":"x86_64-linux","os":"ubuntu-latest","remote":true,"bestEffort":false,"runsOn":"ubuntu-latest",' +
				'"roots":["github:owner/repo/main/x86_64-linux/app"],"mayBuild":true}]}\n'
		);
		expect(outputs).toContain('cohort-count=1\n');
	});

	it('sets mayBuild to false only for a cohort whose outputs the destination serves', async () => {
		const cachedPath = storePath(`/nix/store/${'1'.repeat(32)}-app`);
		const missingPath = storePath(`/nix/store/${'2'.repeat(32)}-app-b`);
		const sharedCachedPath = storePath(`/nix/store/${'4'.repeat(32)}-app-c`);
		const missingTarget = { ...secondTarget, cohort: 'shared' };
		const sharedCachedTarget = {
			...target,
			attr: '.#packages.x86_64-linux.app-c',
			rootDrvPath: storePath(`/nix/store/${'4'.repeat(32)}-app-c.drv`),
			rootSuffix: 'x86_64-linux/app-c',
			cohort: 'shared'
		};

		const planned = await plannedCohorts(
			{
				publish: 'built',
				targets: JSON.stringify([target, missingTarget, sharedCachedTarget])
			},
			{
				[target.rootDrvPath]: {
					env: { out: cachedPath },
					inputs: { drvs: {} },
					outputs: { out: { path: `${'1'.repeat(32)}-app` } }
				},
				[missingTarget.rootDrvPath]: {
					env: { out: missingPath },
					inputs: { drvs: {} },
					outputs: { out: { path: `${'2'.repeat(32)}-app-b` } }
				},
				[sharedCachedTarget.rootDrvPath]: {
					env: { out: sharedCachedPath },
					inputs: { drvs: {} },
					outputs: { out: { path: `${'4'.repeat(32)}-app-c` } }
				}
			},
			{
				fetcher: () =>
					Promise.resolve(
						Response.json({ missingStorePathHashes: ['2'.repeat(32)] })
					),
				runner: preFilterRunner({
					ensureRetainedRoots: new Set([
						'github:owner/repo/main/x86_64-linux/app',
						'github:owner/repo/main/x86_64-linux/app-c'
					])
				})
			}
		);

		expect(planned.matrix).toStrictEqual({
			include: [
				{
					key: 'cohort-x86_64-linux-ubuntu-latest-remote-5de0c136a0cc5dfe',
					name: 'x86_64-linux/app on remote builders',
					attrs: [target.attr],
					installables: [`${target.attr}^out`],
					queryInstallables: [`${target.rootDrvPath}^out`],
					expectedPaths: [cachedPath],
					...cohortMatrixCommon,
					roots: ['github:owner/repo/main/x86_64-linux/app'],
					mayBuild: false
				},
				{
					key: 'cohort-x86_64-linux-ubuntu-latest-remote-c89c3e6e58188252',
					name: 'x86_64-linux on remote builders (2 targets)',
					attrs: [missingTarget.attr, sharedCachedTarget.attr],
					installables: [
						`${missingTarget.attr}^out`,
						`${sharedCachedTarget.attr}^out`
					],
					queryInstallables: [
						`${missingTarget.rootDrvPath}^out`,
						`${sharedCachedTarget.rootDrvPath}^out`
					],
					expectedPaths: [missingPath, sharedCachedPath],
					...cohortMatrixCommon,
					roots: [
						'github:owner/repo/main/x86_64-linux/app-b',
						'github:owner/repo/main/x86_64-linux/app-c'
					],
					mayBuild: true
				}
			]
		});
	});

	it('keeps mayBuild for a retained target with several outputs', async () => {
		const outPath = storePath(`/nix/store/${'1'.repeat(32)}-app`);
		const developmentPath = storePath(`/nix/store/${'2'.repeat(32)}-app-dev`);

		const planned = await plannedCohorts(
			{
				publish: 'built',
				targets: JSON.stringify([{ ...target, outputs: ['out', 'dev'] }])
			},
			{
				[target.rootDrvPath]: {
					env: { out: outPath, dev: developmentPath },
					inputs: { drvs: {} },
					outputs: {
						out: { path: `${'1'.repeat(32)}-app` },
						dev: { path: `${'2'.repeat(32)}-app-dev` }
					}
				}
			},
			{
				fetcher: alwaysAvailableFetcher,
				runner: preFilterRunner({
					ensureRetainedRoots: new Set([
						'github:owner/repo/main/x86_64-linux/app'
					])
				})
			}
		);

		expect(planned.matrix).toStrictEqual({
			include: [
				{
					key: 'cohort-x86_64-linux-ubuntu-latest-remote-5de0c136a0cc5dfe',
					name: 'x86_64-linux/app on remote builders',
					attrs: [target.attr],
					installables: [`${target.attr}^out,dev`],
					queryInstallables: [`${target.rootDrvPath}^out,dev`],
					expectedPaths: [missingExpectedPath],
					...cohortMatrixCommon,
					roots: ['github:owner/repo/main/x86_64-linux/app'],
					mayBuild: true
				}
			]
		});
	});

	it.each([
		{
			name: 'cupboard is a release with --complete-targets',
			maximiseSpace: 'true',
			version: 'v0.0.56',
			options: ['--complete-targets'],
			mayBuild: false,
			inspections: { versions: 2, helps: 1 }
		},
		{
			name: 'cupboard is a release without --complete-targets',
			maximiseSpace: 'true',
			version: 'v0.0.56',
			options: [],
			mayBuild: true,
			inspections: { versions: 2, helps: 1 }
		},
		{
			name: 'cupboard is built from source',
			maximiseSpace: 'true',
			version: '5fd164a',
			options: ['--complete-targets'],
			mayBuild: true,
			inspections: { versions: 2, helps: 0 }
		},
		{
			name: 'cupboard is a development build',
			maximiseSpace: 'true',
			version: '0.0.0',
			options: ['--complete-targets'],
			mayBuild: true,
			inspections: { versions: 2, helps: 0 }
		},
		{
			name: 'the cohorts do not free disk space',
			maximiseSpace: 'false',
			version: 'v0.0.56',
			options: ['--complete-targets'],
			mayBuild: true,
			inspections: { versions: 1, helps: 0 }
		}
	])(
		'keeps mayBuild for a served cohort when $name',
		async ({ maximiseSpace, version, options, mayBuild, inspections }) => {
			const cachedPath = storePath(`/nix/store/${'1'.repeat(32)}-app`);
			const inspectVersion = vi.fn(() => Promise.resolve(version));
			const inspectCommandOptions = vi.fn(
				(_binaryPath: string, _command: readonly string[]) =>
					Promise.resolve(new Set(options))
			);

			const planned = await plannedCohorts(
				{ publish: 'built', maximiseSpace },
				{
					[target.rootDrvPath]: {
						env: { out: cachedPath },
						inputs: { drvs: {} },
						outputs: { out: { path: `${'1'.repeat(32)}-app` } }
					}
				},
				{
					fetcher: alwaysAvailableFetcher,
					runner: preFilterRunner({
						ensureRetainedRoots: new Set([
							'github:owner/repo/main/x86_64-linux/app'
						])
					}),
					inspectVersion,
					inspectCommandOptions
				}
			);

			expect({
				matrix: planned.matrix,
				inspections: {
					versions: inspectVersion.mock.calls.length,
					helps: inspectCommandOptions.mock.calls.filter(
						([, command]) => command.join(' ') === 'plan cohort'
					).length
				}
			}).toStrictEqual({
				inspections,
				matrix: {
					include: [
						{
							key: 'cohort-x86_64-linux-ubuntu-latest-remote-5de0c136a0cc5dfe',
							name: 'x86_64-linux/app on remote builders',
							attrs: [target.attr],
							installables: [`${target.attr}^out`],
							queryInstallables: [`${target.rootDrvPath}^out`],
							expectedPaths: [cachedPath],
							...cohortMatrixCommon,
							roots: ['github:owner/repo/main/x86_64-linux/app'],
							mayBuild
						}
					]
				}
			});
		}
	);

	it.each([
		{
			name: 'leaves a target to the base cache',
			options: ['--complete-targets', '--base-cache'],
			decision: 'cohort-base',
			pushes: 0
		},
		{
			name: 'publishes a target by reference when cupboard has no base cache option',
			options: ['--complete-targets'],
			decision: 'reference',
			pushes: 1
		}
	])('with publish=outputs, $name', async ({ options, decision, pushes }) => {
		const servedPath = storePath(`/nix/store/${'1'.repeat(32)}-app`);
		const base = 'https://cupboard.example/t/acme';
		const pushed: (readonly string[])[] = [];
		const planned = await plannedCohorts(
			{
				publish: 'outputs',
				cache: 'pr-1',
				referenceSource: base,
				baseCache: base
			},
			{
				[target.rootDrvPath]: {
					env: { out: servedPath },
					inputs: { drvs: {} },
					outputs: { out: { path: `${'1'.repeat(32)}-app` } }
				}
			},
			{
				fetcher: (input) => {
					const url = input instanceof Request ? input.url : String(input);

					return Promise.resolve(
						Response.json({
							missingStorePathHashes: url.includes('/cache/pr-1/')
								? ['1'.repeat(32)]
								: []
						})
					);
				},
				runner: async (_binaryPath, arguments_) => {
					if (arguments_.includes('push')) {
						pushed.push(arguments_);
						await writeFile(
							arguments_[arguments_.indexOf('--result-file') + 1] ?? '',
							`${JSON.stringify({
								kind: 'push-summary',
								data: {
									uploadedPaths: 0,
									reusedBlobs: 1,
									skipped: 0,
									uploadedBytes: 0,
									failures: [],
									paths: [
										{
											storePathHash: '1'.repeat(32),
											storePath: servedPath,
											outcome: 'committed'
										}
									]
								}
							})}\n`
						);
					}

					return { stdout: '', stderr: '' };
				},
				inspectCommandOptions: () => Promise.resolve(new Set(options))
			}
		);

		expect({ summary: planned.summary, pushes: pushed.length }).toStrictEqual({
			summary: [
				{
					job:
						decision === 'reference'
							? 'None'
							: 'x86_64-linux/app on remote builders',
					attr: target.attr,
					system: 'x86_64-linux',
					runner: 'ubuntu-latest',
					builder: 'remote builders',
					bestEffort: false,
					decision
				}
			],
			pushes
		});
	});

	it.each([
		{
			name: 'serves the output',
			referenceResponse: () =>
				Response.json({ missingStorePathHashes: ['2'.repeat(32)] }),
			mayBuild: false,
			decision: 'cohort-reference',
			warningCount: 0
		},
		{
			name: 'does not exist',
			referenceResponse: () =>
				new Response('not found', { status: StatusCodes.NOT_FOUND }),
			mayBuild: true,
			decision: 'cohort',
			warningCount: 0
		},
		{
			name: 'refuses the read',
			referenceResponse: () =>
				new Response('forbidden', { status: StatusCodes.FORBIDDEN }),
			mayBuild: true,
			decision: 'cohort',
			warningCount: 1
		}
	])(
		'with publish=built, uses the reference source when it $name',
		async ({ referenceResponse, mayBuild, decision, warningCount }) => {
			const referencePath = storePath(`/nix/store/${'1'.repeat(32)}-app`);
			const developmentPath = storePath(`/nix/store/${'5'.repeat(32)}-app-dev`);
			const missingPath = storePath(`/nix/store/${'2'.repeat(32)}-app-b`);
			const destinationPath = storePath(`/nix/store/${'4'.repeat(32)}-app-c`);
			// This target shares `referencePath` but selects two outputs, so its
			// cohort has no expected path for it and builds it.
			const allOutputsTarget = {
				...target,
				attr: '.#packages.x86_64-linux.app-all',
				rootSuffix: 'x86_64-linux/app-all',
				outputs: ['out', 'dev']
			};
			// The destination serves this target's output, although its root is
			// not retained, so the reference source is not asked about it.
			const destinationTarget = {
				...target,
				attr: '.#packages.x86_64-linux.app-c',
				rootDrvPath: storePath(`/nix/store/${'4'.repeat(32)}-app-c.drv`),
				rootSuffix: 'x86_64-linux/app-c'
			};
			const referenceRequests: unknown[] = [];

			const planned = await plannedCohorts(
				{
					publish: 'built',
					referenceSource: 'https://cupboard.example/t/acme/cache/pr-1',
					maximiseSpace: 'true',
					targets: JSON.stringify([
						target,
						secondTarget,
						allOutputsTarget,
						destinationTarget
					])
				},
				{
					[target.rootDrvPath]: {
						env: { out: referencePath, dev: developmentPath },
						inputs: { drvs: {} },
						outputs: {
							out: { path: `${'1'.repeat(32)}-app` },
							dev: { path: `${'5'.repeat(32)}-app-dev` }
						}
					},
					[secondTarget.rootDrvPath]: {
						env: { out: missingPath },
						inputs: { drvs: {} },
						outputs: { out: { path: `${'2'.repeat(32)}-app-b` } }
					},
					[destinationTarget.rootDrvPath]: {
						env: { out: destinationPath },
						inputs: { drvs: {} },
						outputs: { out: { path: `${'4'.repeat(32)}-app-c` } }
					}
				},
				{
					fetcher: (input, init) => {
						const url = input instanceof Request ? input.url : String(input);

						if (!url.includes('/cache/pr-1/')) {
							return Promise.resolve(
								Response.json({
									missingStorePathHashes: [
										'1'.repeat(32),
										'2'.repeat(32),
										'5'.repeat(32)
									]
								})
							);
						}

						referenceRequests.push(
							JSON.parse(typeof init?.body === 'string' ? init.body : '{}')
						);
						return Promise.resolve(referenceResponse());
					},
					runner: preFilterRunner({})
				}
			);
			const summaryCommon = {
				system: 'x86_64-linux',
				runner: 'ubuntu-latest',
				builder: 'remote builders',
				bestEffort: false
			};

			expect({
				matrix: planned.matrix,
				summary: planned.summary,
				warningCount: planned.warnings.length,
				referenceRequests
			}).toStrictEqual({
				matrix: {
					include: [
						{
							key: 'cohort-x86_64-linux-ubuntu-latest-remote-4e8ff7447a64d438',
							name: 'x86_64-linux/app-all on remote builders',
							attrs: [allOutputsTarget.attr],
							installables: [`${allOutputsTarget.attr}^out,dev`],
							queryInstallables: [`${target.rootDrvPath}^out,dev`],
							expectedPaths: [missingExpectedPath],
							...cohortMatrixCommon,
							roots: ['github:owner/repo/main/x86_64-linux/app-all'],
							mayBuild: true
						},
						{
							key: 'cohort-x86_64-linux-ubuntu-latest-remote-5de0c136a0cc5dfe',
							name: 'x86_64-linux/app on remote builders',
							attrs: [target.attr],
							installables: [`${target.attr}^out`],
							queryInstallables: [`${target.rootDrvPath}^out`],
							expectedPaths: [referencePath],
							...cohortMatrixCommon,
							roots: ['github:owner/repo/main/x86_64-linux/app'],
							mayBuild
						},
						{
							key: 'cohort-x86_64-linux-ubuntu-latest-remote-9c16529494b65bfc',
							name: 'x86_64-linux/app-c on remote builders',
							attrs: [destinationTarget.attr],
							installables: [`${destinationTarget.attr}^out`],
							queryInstallables: [`${destinationTarget.rootDrvPath}^out`],
							expectedPaths: [destinationPath],
							...cohortMatrixCommon,
							roots: ['github:owner/repo/main/x86_64-linux/app-c'],
							mayBuild: false
						},
						{
							key: 'cohort-x86_64-linux-ubuntu-latest-remote-d7949960f4a27d8d',
							name: 'x86_64-linux/app-b on remote builders',
							attrs: [secondTarget.attr],
							installables: [`${secondTarget.attr}^out`],
							queryInstallables: [`${secondTarget.rootDrvPath}^out`],
							expectedPaths: [missingPath],
							...cohortMatrixCommon,
							roots: ['github:owner/repo/main/x86_64-linux/app-b'],
							mayBuild: true
						}
					]
				},
				summary: [
					{
						...summaryCommon,
						job: 'x86_64-linux/app-all on remote builders',
						attr: allOutputsTarget.attr,
						decision: 'cohort'
					},
					{
						...summaryCommon,
						job: 'x86_64-linux/app on remote builders',
						attr: target.attr,
						decision
					},
					{
						...summaryCommon,
						job: 'x86_64-linux/app-c on remote builders',
						attr: destinationTarget.attr,
						decision: 'cohort'
					},
					{
						...summaryCommon,
						job: 'x86_64-linux/app-b on remote builders',
						attr: secondTarget.attr,
						decision: 'cohort'
					}
				],
				warningCount,
				referenceRequests: [
					{ storePathHashes: ['1'.repeat(32), '2'.repeat(32)] }
				]
			});
		}
	);

	it('with publish=built, does not ask the reference source when the cohorts keep their preinstalled software', async () => {
		const missingPath = storePath(`/nix/store/${'1'.repeat(32)}-app`);
		const requestedUrls: string[] = [];

		const planned = await plannedCohorts(
			{
				publish: 'built',
				referenceSource: 'https://cupboard.example/t/acme/cache/pr-1',
				maximiseSpace: 'false'
			},
			{
				[target.rootDrvPath]: {
					env: { out: missingPath },
					inputs: { drvs: {} },
					outputs: { out: { path: `${'1'.repeat(32)}-app` } }
				}
			},
			{
				fetcher: (input) => {
					requestedUrls.push(
						input instanceof Request ? input.url : String(input)
					);
					return Promise.resolve(
						Response.json({ missingStorePathHashes: ['1'.repeat(32)] })
					);
				},
				runner: preFilterRunner({})
			}
		);

		expect({
			matrix: planned.matrix,
			warnings: planned.warnings,
			requestedUrls
		}).toStrictEqual({
			matrix: {
				include: [
					{
						key: 'cohort-x86_64-linux-ubuntu-latest-remote-5de0c136a0cc5dfe',
						name: 'x86_64-linux/app on remote builders',
						attrs: [target.attr],
						installables: [`${target.attr}^out`],
						queryInstallables: [`${target.rootDrvPath}^out`],
						expectedPaths: [missingPath],
						...cohortMatrixCommon,
						roots: ['github:owner/repo/main/x86_64-linux/app'],
						mayBuild: true
					}
				]
			},
			warnings: [],
			requestedUrls: ['https://cupboard.example/t/acme/api/v1/missing-paths']
		});
	});

	it('with publish=built, does not ask the reference source when the destination serves every target', async () => {
		const destinationPath = storePath(`/nix/store/${'1'.repeat(32)}-app`);
		const requestedUrls: string[] = [];

		const planned = await plannedCohorts(
			{
				publish: 'built',
				referenceSource: 'https://cupboard.example/t/acme/cache/pr-1',
				maximiseSpace: 'true'
			},
			{
				[target.rootDrvPath]: {
					env: { out: destinationPath },
					inputs: { drvs: {} },
					outputs: { out: { path: `${'1'.repeat(32)}-app` } }
				}
			},
			{
				fetcher: (input) => {
					requestedUrls.push(
						input instanceof Request ? input.url : String(input)
					);
					return Promise.resolve(Response.json({ missingStorePathHashes: [] }));
				},
				runner: preFilterRunner({})
			}
		);

		expect({
			matrix: planned.matrix,
			requestedUrls
		}).toStrictEqual({
			matrix: {
				include: [
					{
						key: 'cohort-x86_64-linux-ubuntu-latest-remote-5de0c136a0cc5dfe',
						name: 'x86_64-linux/app on remote builders',
						attrs: [target.attr],
						installables: [`${target.attr}^out`],
						queryInstallables: [`${target.rootDrvPath}^out`],
						expectedPaths: [destinationPath],
						...cohortMatrixCommon,
						roots: ['github:owner/repo/main/x86_64-linux/app'],
						mayBuild: false
					}
				]
			},
			requestedUrls: ['https://cupboard.example/t/acme/api/v1/missing-paths']
		});
	});
});

const cohortMatrixCommon = {
	system: 'x86_64-linux',
	os: 'ubuntu-latest',
	remote: true,
	bestEffort: false,
	runsOn: 'ubuntu-latest'
};

// The cohort matrix records a target without an expected path as JSON null.
const missingExpectedPath: unknown = JSON.parse('null');

async function plannedCohorts(
	options: Partial<PlanOptions>,
	derivations: Readonly<Record<string, unknown>>,
	dependencies: {
		readonly fetcher: typeof fetch;
		readonly runner: EnsureRunner;
		readonly inspectVersion?: () => Promise<string>;
		readonly inspectCommandOptions?: (
			binaryPath: string,
			command: readonly string[]
		) => Promise<ReadonlySet<string>>;
		readonly inspectDocumentVersions?: () => Promise<DocumentVersions>;
		readonly signal?: AbortSignal;
	}
): Promise<{
	readonly matrix: unknown;
	readonly summary: unknown;
	readonly warnings: readonly string[];
	readonly infos: readonly string[];
}> {
	const planDirectory = await mkdtemp(path.join(tmpdir(), 'cupboard-plan-'));
	const output = path.join(planDirectory, 'output');
	const warnings: string[] = [];
	const infos: string[] = [];
	const results: ResultPayload[] = [];

	await planAction(
		{ ...baseOptions, optimise: 'true', maximiseSpace: 'true', ...options },
		{
			environment: {
				GITHUB_RUN_ID: '12345',
				RUNNER_TEMP: planDirectory,
				GITHUB_OUTPUT: output
			},
			reporter: {
				...warningReporter(warnings),
				info: (message: string) => {
					infos.push(message);
				},
				result: (payload: ResultPayload) => {
					results.push(payload);
				}
			},
			dependencies: {
				evaluator: () =>
					Promise.resolve({ stdout: JSON.stringify({ derivations }) }),
				storeDirectory: storeDirectorySchema.parse('/nix/store'),
				inspectVersion: releasedCupboard,
				inspectCommandOptions: completeTargetsOption,
				...dependencies
			}
		}
	);

	const outputs = await readFile(output, 'utf8');
	const matrixLine = outputs
		.split('\n')
		.find((line) => line.startsWith('cohort-matrix='));
	const matrix: unknown = JSON.parse(
		matrixLine?.slice('cohort-matrix='.length) ?? '{}'
	);

	return {
		matrix,
		summary: results.find((result) => result.kind === 'publication-plan')?.data,
		warnings,
		infos
	};
}

describe('root ensure mode', () => {
	const cachedPath = storePath(`/nix/store/${'1'.repeat(32)}-app`);
	const root = 'github:owner/repo/main/x86_64-linux/app';

	it.each([
		{
			name: 'reads the plan version that the action writes',
			versions: { publishPlan: 2 },
			expected: ['plan']
		},
		{
			name: 'reads another plan version',
			versions: { publishPlan: 3 },
			expected: ['per-root']
		},
		{
			name: 'cannot report the document versions that it reads',
			versions: undefined,
			expected: ['per-root']
		}
	])(
		'ensures the served roots with $expected when the installed cupboard $name',
		async ({ versions, expected }) => {
			const forms: string[] = [];
			const runner: EnsureRunner = async (_command, arguments_) => {
				const isPlan = arguments_.includes('--plan');
				forms.push(isPlan ? 'plan' : 'per-root');
				await writeFile(
					resultFileArgument(arguments_),
					isPlan
						? `${JSON.stringify({
								kind: 'root-ensures',
								data: [
									{
										name: root,
										status: 'build-required',
										unavailable: [cachedPath]
									}
								]
							})}\n`
						: buildRequiredResultLine([cachedPath])
				);

				return { stdout: '', stderr: '' };
			};

			await plannedCohorts(
				{ publish: 'built' },
				{
					[target.rootDrvPath]: {
						env: { out: cachedPath },
						inputs: { drvs: {} },
						outputs: { out: { path: `${'1'.repeat(32)}-app` } }
					}
				},
				{
					fetcher: alwaysAvailableFetcher,
					runner,
					inspectCommandOptions: () =>
						Promise.resolve(new Set(['--complete-targets', '--plan'])),
					inspectDocumentVersions: () =>
						versions === undefined
							? Promise.reject(new Error('unknown command'))
							: Promise.resolve(versions)
				}
			);

			expect(forms).toStrictEqual(expected);
		}
	);
});

const fallbackInfo = (reason: string): string =>
	`Checking the retention root of each cohort target with its own root targets and root ensure commands, because ${reason}`;

const planVersion2 = (): Promise<DocumentVersions> =>
	Promise.resolve({ publishPlan: 2 });

// The destination does not serve the first target's output, so the target's
// cohort stays in the plan and the pre-filter checks its root. It serves every
// other output.
const firstOutputMissing = (): Promise<Response> =>
	Promise.resolve(Response.json({ missingStorePathHashes: ['1'.repeat(32)] }));

describe('cohort pre-filter mode', () => {
	const outputPath = storePath(`/nix/store/${'1'.repeat(32)}-app`);
	const root = 'github:owner/repo/main/x86_64-linux/app';
	const batchedCounts = { 'root targets --plan': 1, 'root ensure --plan': 1 };
	const perTargetCounts = { 'root targets': 1, 'root ensure': 1 };
	const withPlanOption = ['--complete-targets', '--plan'];
	const outputDerivations = {
		[target.rootDrvPath]: {
			env: { out: outputPath },
			inputs: { drvs: {} },
			outputs: { out: { path: `${'1'.repeat(32)}-app` } }
		}
	};

	function dispatchingRunner(counts: Record<string, number>): EnsureRunner {
		const batched = batchedPreFilterRunner().runner;
		const perTarget = preFilterRunner({
			targetsByRoot: new Map([[root, [outputPath]]]),
			ensureRetainedRoots: new Set([root])
		});

		return countingRunner(
			(command, arguments_, signal, environment) =>
				arguments_.includes('--plan')
					? batched(command, arguments_, signal, environment)
					: perTarget(command, arguments_, signal, environment),
			counts
		);
	}

	it.each([
		{
			name: 'two batched commands when the installed cupboard reads the plan version and has root targets --plan',
			versions: planVersion2,
			options: () => Promise.resolve(new Set(withPlanOption)),
			expected: { counts: batchedCounts, infos: [] }
		},
		{
			name: 'a command pair per target when the installed cupboard has no root targets --plan',
			versions: planVersion2,
			options: () => Promise.resolve(new Set(['--complete-targets'])),
			expected: {
				counts: perTargetCounts,
				infos: [
					fallbackInfo('the installed cupboard has no root targets --plan')
				]
			}
		},
		{
			name: 'a command pair per target when the installed cupboard reads another plan version',
			versions: () => Promise.resolve({ publishPlan: 3 }),
			options: () => Promise.resolve(new Set(withPlanOption)),
			expected: {
				counts: perTargetCounts,
				infos: [fallbackInfo('cupboard reads publish plan version 3, not 2')]
			}
		},
		{
			name: 'a command pair per target when the installed cupboard cannot report its document versions',
			versions: () => Promise.reject(new Error('no document-versions')),
			options: () => Promise.resolve(new Set(withPlanOption)),
			expected: {
				counts: perTargetCounts,
				infos: [
					fallbackInfo(
						'cupboard could not report the document versions that it reads: no document-versions'
					)
				]
			}
		},
		{
			name: 'a command pair per target when the installed cupboard cannot report the options of root targets',
			versions: planVersion2,
			options: (command: readonly string[]) =>
				command.includes('targets')
					? Promise.reject(new Error('no root targets help'))
					: Promise.resolve(new Set(withPlanOption)),
			expected: {
				counts: perTargetCounts,
				infos: [
					fallbackInfo(
						'cupboard could not report the options of root targets: no root targets help'
					)
				]
			}
		}
	])('starts $name', async ({ versions, options, expected }) => {
		const counts: Record<string, number> = {};

		const { infos } = await plannedCohorts({}, outputDerivations, {
			fetcher: firstOutputMissing,
			runner: dispatchingRunner(counts),
			inspectCommandOptions: (_binaryPath, command) => options(command),
			inspectDocumentVersions: versions
		});

		expect({ counts, infos }).toStrictEqual(expected);
	});

	it('stops the plan when the options of root targets cannot be read because of a cancellation', async () => {
		const controller = new AbortController();
		const reason = new Error('cancel the plan');

		await expect(
			plannedCohorts({}, outputDerivations, {
				fetcher: firstOutputMissing,
				runner: dispatchingRunner({}),
				inspectCommandOptions: (_binaryPath, command) => {
					if (!command.includes('targets')) {
						return Promise.resolve(new Set(withPlanOption));
					}

					controller.abort(reason);

					return Promise.reject(new Error('no root targets help'));
				},
				inspectDocumentVersions: planVersion2,
				signal: controller.signal
			})
		).rejects.toBe(reason);
	});

	it('reads the document versions once for the ensure of served roots and the pre-filter', async () => {
		const counts: Record<string, number> = {};
		const documentVersionReads: number[] = [];
		const servedPath = storePath(`/nix/store/${'2'.repeat(32)}-app-b`);

		await plannedCohorts(
			{ targets: JSON.stringify([target, secondTarget]) },
			{
				...outputDerivations,
				[secondTarget.rootDrvPath]: {
					env: { out: servedPath },
					inputs: { drvs: {} },
					outputs: { out: { path: `${'2'.repeat(32)}-app-b` } }
				}
			},
			{
				// The destination serves the second target, so its root is ensured,
				// and not the first, so the pre-filter checks the first one.
				fetcher: firstOutputMissing,
				runner: countingRunner(batchedPreFilterRunner().runner, counts),
				inspectCommandOptions: () => Promise.resolve(new Set(withPlanOption)),
				inspectDocumentVersions: () => {
					documentVersionReads.push(documentVersionReads.length);

					return planVersion2();
				}
			}
		);

		expect({ counts, documentVersionReads }).toStrictEqual({
			counts: { 'root ensure --plan': 2, 'root targets --plan': 1 },
			documentVersionReads: [0]
		});
	});
});

describe('cohort packing', () => {
	const appAStorePath = storePath(`/nix/store/${'1'.repeat(32)}-app`);
	const targetB = {
		...target,
		attr: '.#packages.x86_64-linux.app-b',
		rootDrvPath: storePath(`/nix/store/${'2'.repeat(32)}-app-b.drv`),
		rootSuffix: 'x86_64-linux/app-b'
	};
	const appBStorePath = storePath(`/nix/store/${'2'.repeat(32)}-app-b`);

	const twoTargetEvaluator: NixEvaluator = () =>
		Promise.resolve({
			stdout: JSON.stringify({
				derivations: {
					[targetRootDrvPath]: {
						env: { out: appAStorePath },
						inputs: { drvs: {} },
						outputs: { out: { path: `${'1'.repeat(32)}-app` } }
					},
					[targetB.rootDrvPath]: {
						env: { out: appBStorePath },
						inputs: { drvs: {} },
						outputs: { out: { path: `${'2'.repeat(32)}-app-b` } }
					}
				}
			})
		});

	async function cohortAttributeGroups(
		planDirectory: string,
		options: Partial<PlanOptions>,
		measurer?: (
			cohorts: readonly Cohort[],
			evaluations: readonly TargetEvaluation[]
		) => Promise<ReadonlyMap<string, number>>,
		runner: EnsureRunner = preFilterRunner({})
	): Promise<readonly (readonly string[])[]> {
		await planAction(
			{
				...baseOptions,
				optimise: 'true',
				targets: JSON.stringify([target, targetB]),
				...options
			},
			{
				environment: {
					GITHUB_RUN_ID: '12345',
					RUNNER_TEMP: planDirectory,
					GITHUB_OUTPUT: path.join(planDirectory, 'output')
				},
				dependencies: {
					evaluator: twoTargetEvaluator,
					storeDirectory: storeDirectorySchema.parse('/nix/store'),
					inspectCommandOptions: completeTargetsOption,
					fetcher: alwaysAvailableFetcher,
					runner,
					...(measurer !== undefined && { measurer })
				}
			}
		);

		const outputs = await readFile(path.join(planDirectory, 'output'), 'utf8');
		const cohortMatrixLine = outputs
			.split('\n')
			.find((line) => line.startsWith('cohort-matrix='));

		if (cohortMatrixLine === undefined) {
			throw new Error('no cohort-matrix output line was recorded');
		}

		const parsed = JSON.parse(
			cohortMatrixLine.slice('cohort-matrix='.length)
		) as { include: { attrs: readonly string[] }[] };

		return parsed.include.map((entry) =>
			entry.attrs.toSorted((left, right) => left.localeCompare(right))
		);
	}

	it('packs both surviving cohorts into one job when enabled and measured', async () => {
		const planDirectory = await mkdtemp(path.join(tmpdir(), 'cupboard-plan-'));
		const packCapacity = String(6 * 1024 ** 3);

		const groups = await cohortAttributeGroups(
			planDirectory,
			{ enablePacking: 'true', packCapacity },
			() =>
				Promise.resolve(
					new Map([
						[target.attr, 100],
						[targetB.attr, 200]
					])
				)
		);

		expect(groups).toStrictEqual([
			[target.attr, targetB.attr].toSorted((left, right) =>
				left.localeCompare(right)
			)
		]);
	});

	it('keeps the cohorts from the manifest when packing has no measurements', async () => {
		const planDirectory = await mkdtemp(path.join(tmpdir(), 'cupboard-plan-'));

		const groups = await cohortAttributeGroups(planDirectory, {
			enablePacking: 'true',
			packCapacity: '1000'
		});

		expect(groups).toStrictEqual([[target.attr], [targetB.attr]]);
	});

	it('does not call the measurer and keeps the cohorts from the manifest when packing is disabled', async () => {
		const planDirectory = await mkdtemp(path.join(tmpdir(), 'cupboard-plan-'));
		const measurer = vi.fn(() => Promise.resolve(new Map<string, number>()));

		const groups = await cohortAttributeGroups(planDirectory, {}, measurer);

		expect(measurer).not.toHaveBeenCalled();
		expect(groups).toStrictEqual([[target.attr], [targetB.attr]]);
	});

	it('uses the NAR sizes from plan measure when packing cohorts', async () => {
		const planDirectory = await mkdtemp(path.join(tmpdir(), 'cupboard-plan-'));
		const packCapacity = String(6 * 1024 ** 3);

		const groups = await cohortAttributeGroups(
			planDirectory,
			{ enablePacking: 'true', packCapacity },
			undefined,
			packingRunner({
				measurements: {
					[target.attr]: { downloadSize: 10, narSize: 100 },
					[targetB.attr]: { downloadSize: 20, narSize: 200 }
				}
			})
		);

		expect(groups).toStrictEqual([
			[target.attr, targetB.attr].toSorted((left, right) =>
				left.localeCompare(right)
			)
		]);
	});

	it('keeps the cohorts from the manifest and succeeds when measurement fails', async () => {
		const planDirectory = await mkdtemp(path.join(tmpdir(), 'cupboard-plan-'));

		const groups = await cohortAttributeGroups(
			planDirectory,
			{ enablePacking: 'true', packCapacity: String(6 * 1024 ** 3) },
			undefined,
			packingRunner({ failMeasure: true })
		);

		expect(groups).toStrictEqual([[target.attr], [targetB.attr]]);
	});
});

function measureResultLine(
	measurements: Readonly<
		Record<string, { downloadSize: number; narSize: number }>
	>
): string {
	return `${JSON.stringify({ kind: 'plan-measure', data: { measurements } })}\n`;
}

function packingRunner(options: {
	readonly measurements?: Readonly<
		Record<string, { downloadSize: number; narSize: number }>
	>;
	readonly failMeasure?: boolean;
}): EnsureRunner {
	const preFilter = preFilterRunner({});

	return async (command, arguments_) => {
		if (!arguments_.includes('measure')) {
			return preFilter(command, arguments_);
		}

		if (options.failMeasure === true) {
			throw new Error('cupboard exited 1');
		}

		await writeFile(
			resultFileArgument(arguments_),
			measureResultLine(options.measurements ?? {})
		);

		return { stdout: '', stderr: '' };
	};
}

function noop(): void {
	// Intentionally empty test callback.
}

const neverMeasuresRunner: EnsureRunner = () =>
	Promise.reject(new Error('the measure command must not run here'));

function warningReporter(warnings: string[]): Reporter {
	return {
		phase: (_label, body) =>
			Promise.resolve(body({ fact: noop, warn: noop, result: noop })),
		progress: (_label, _options, body) =>
			Promise.resolve(body({ advance: noop, fact: noop, warn: noop })),
		steps: (_label, body) =>
			Promise.resolve(
				body({
					message: noop,
					group: () => ({ message: noop, success: noop, error: noop }),
					warn: noop
				})
			),
		result: noop,
		data: noop,
		warn(label) {
			warnings.push(label);
		},
		info: noop,
		success: noop,
		step: noop,
		error: noop
	};
}

function argumentAfter(arguments_: readonly string[], flag: string): string {
	const value = arguments_.at(arguments_.indexOf(flag) + 1);

	if (value === undefined) {
		throw new Error(`the command did not include a ${flag} argument`);
	}

	return value;
}

describe('packingMeasurer', () => {
	let directory: string;

	beforeEach(async () => {
		directory = await mkdtemp(path.join(tmpdir(), 'cupboard-measure-'));
	});

	const outPath = storePath(`/nix/store/${'1'.repeat(32)}-out`);
	const developmentPath = storePath(`/nix/store/${'2'.repeat(32)}-dev`);

	it('propagates cancellation instead of treating it as a best-effort measurement failure', async () => {
		const first = evaluation('first', outPath);
		const warnings: string[] = [];
		const controller = new AbortController();
		const reason = new Error('cancel packing measurement');
		const runner: EnsureRunner = (_command, _arguments, signal) => {
			expect(signal).toBe(controller.signal);
			controller.abort(reason);

			return Promise.reject(reason);
		};
		const measurer = packingMeasurer(
			planInputs({ temporaryDirectory: directory }),
			warningReporter(warnings),
			runner,
			controller.signal
		);

		await expect(measurer([singleCohort([first])], [first])).rejects.toBe(
			reason
		);
		expect(warnings).toStrictEqual([]);
	});

	it.each([
		{ name: "this runner's own store", store: '', storeArguments: [] },
		{
			name: 'the selected build store',
			store: 'ssh-ng://builds.example',
			storeArguments: ['--store', 'ssh-ng://builds.example']
		}
	])(
		'invokes plan measure for each evaluated target against $name and returns NAR sizes keyed by attr',
		async ({ store, storeArguments }) => {
			const first = evaluation('first', outPath);
			const second = evaluation('second', developmentPath);
			let recorded: string[] = [];
			const runner: EnsureRunner = async (command, arguments_) => {
				recorded = [command, ...arguments_];
				await writeFile(
					resultFileArgument(arguments_),
					measureResultLine({
						'.#first': { downloadSize: 10, narSize: 100 },
						'.#second': { downloadSize: 20, narSize: 200 }
					})
				);

				return { stdout: '', stderr: '' };
			};
			const measurer = packingMeasurer(
				planInputs({ temporaryDirectory: directory, store }),
				warningReporter([]),
				runner
			);

			const measurements = await measurer(
				[singleCohort([first]), singleCohort([second])],
				[first, second]
			);

			expect(measurements).toStrictEqual(
				new Map([
					['.#first', 100],
					['.#second', 200]
				])
			);
			expect(recorded).toStrictEqual([
				'/unused/cupboard',
				'--output-mode',
				'github',
				'--no-colour',
				'--result-file',
				resultFileArgument(recorded.slice(1)),
				'plan',
				'measure',
				'--targets-file',
				argumentAfter(recorded, '--targets-file'),
				'--measure-file',
				argumentAfter(recorded, '--measure-file'),
				...storeArguments
			]);
			const writtenTargets = await readFile(
				argumentAfter(recorded, '--targets-file'),
				'utf8'
			);

			expect(JSON.parse(writtenTargets)).toStrictEqual({
				targets: [
					{ attr: '.#first', installable: '/nix/store/first.drv^out' },
					{ attr: '.#second', installable: '/nix/store/second.drv^out' }
				]
			});
		}
	);

	it.each([true, false])(
		'skips ambiguous packing measurements for targets with the same attribute when both evaluated=%s',
		async (bothEvaluated) => {
			const first = evaluation('first', outPath);
			const second: TargetEvaluation = {
				...evaluation('second', developmentPath),
				target: { ...first.target, rootSuffix: 'second', outputs: ['dev'] }
			};
			const runner = vi.fn(() => Promise.resolve({ stdout: '', stderr: '' }));
			const warnings: string[] = [];
			const measurer = packingMeasurer(
				planInputs({ temporaryDirectory: directory }),
				warningReporter(warnings),
				runner
			);
			const measurements = await measurer(
				[singleCohort([first, second])],
				bothEvaluated ? [first, second] : [first]
			);
			expect({
				measurements,
				calls: runner.mock.calls,
				warnings
			}).toStrictEqual({
				measurements: new Map(),
				calls: [],
				warnings: [
					'Packing measurement skipped because multiple targets use the same attribute'
				]
			});
		}
	);

	it('never runs the command when no cohort target has an evaluated installable', async () => {
		const first = evaluation('first', outPath);
		const measurer = packingMeasurer(
			planInputs({ temporaryDirectory: directory }),
			warningReporter([]),
			neverMeasuresRunner
		);

		const measurements = await measurer([singleCohort([first])], []);

		expect(measurements).toStrictEqual(new Map());
	});

	it.each([
		[
			'the command fails',
			(() =>
				Promise.reject(new Error('cupboard exited 1'))) satisfies EnsureRunner
		],
		[
			'the run records no result',
			((_command: string, _arguments: readonly string[]) =>
				Promise.resolve({ stdout: '', stderr: '' })) satisfies EnsureRunner
		],
		[
			'the recorded result is invalid',
			(async (_command: string, arguments_: readonly string[]) => {
				await writeFile(resultFileArgument(arguments_), 'not a result event\n');

				return { stdout: '', stderr: '' };
			}) satisfies EnsureRunner
		]
	])('yields no sizes, and warns, when %s', async (_name, runner) => {
		const first = evaluation('first', outPath);
		const warnings: string[] = [];
		const measurer = packingMeasurer(
			planInputs({ temporaryDirectory: directory }),
			warningReporter(warnings),
			runner
		);

		const measurements = await measurer([singleCohort([first])], [first]);

		expect({ measurements, warningCount: warnings.length }).toStrictEqual({
			measurements: new Map(),
			warningCount: 1
		});
	});
});

describe('plan-job reference publication', () => {
	it.each([
		{
			name: 'missing reference cache',
			available: false,
			fails: false,
			status: 'unavailable',
			fetchStatus: 404
		},
		{
			name: 'served target',
			available: true,
			fails: false,
			status: 'published'
		},
		{
			name: 'missing target',
			available: false,
			fails: false,
			status: 'unavailable'
		},
		{
			name: 'failed publication',
			available: true,
			fails: true,
			status: 'failed'
		}
	])(
		'keeps an advisory receipt for $name',
		async ({ available, fails, status, fetchStatus = 200 }) => {
			const directory = await mkdtemp(
				path.join(tmpdir(), 'cupboard-plan-reference-')
			);
			const outputPath = storePath(`/nix/store/${'1'.repeat(32)}-app`);
			const inputs: PlanInputs = {
				...resolvePlanInputs(baseOptions, { RUNNER_TEMP: directory }),
				targets: [evaluation('app', outputPath).target],
				referenceSource: 'https://cupboard.example/t/acme',
				viewAccessKey: ''
			};
			const calls: {
				root: string | undefined;
				source: string | undefined;
				paths: string;
			}[] = [];
			const runner: EnsureRunner = async (_command, arguments_) => {
				calls.push({
					root: arguments_[arguments_.indexOf('--root') + 1],
					source: arguments_[arguments_.indexOf('--reference-source') + 1],
					paths: await readFile(
						arguments_[arguments_.indexOf('--reference-paths-file') + 1] ?? '',
						'utf8'
					)
				});
				if (fails) {
					throw new Error('source changed');
				}
				const resultFile = arguments_[arguments_.indexOf('--result-file') + 1];
				if (resultFile === undefined) {
					throw new Error('result file missing');
				}
				await writeFile(
					resultFile,
					JSON.stringify({
						kind: 'push-summary',
						data: {
							uploadedPaths: 0,
							reusedBlobs: 1,
							skipped: 0,
							uploadedBytes: 0,
							failures: [],
							paths: [
								{
									storePathHash: '1'.repeat(32),
									storePath: outputPath,
									outcome: 'committed'
								}
							]
						}
					}) + '\n'
				);
				return { stdout: '', stderr: '' };
			};
			const outcomes = await publishReferenceTargets(
				inputs,
				[evaluation('app', outputPath)],
				{
					runner,
					fetcher: () =>
						Promise.resolve(
							Response.json(
								{ missingStorePathHashes: available ? [] : ['1'.repeat(32)] },
								{ status: fetchStatus }
							)
						)
				}
			);
			expect({ outcomes, calls }).toStrictEqual({
				outcomes: [
					{
						attr: '.#app',
						root: 'github:owner/repo/main/app',
						source: inputs.referenceSource,
						paths: [outputPath],
						status,
						...(fails && { reason: 'source changed' })
					}
				],
				calls: available
					? [
							{
								root: 'github:owner/repo/main/app',
								source: inputs.referenceSource,
								paths: outputPath + '\n'
							}
						]
					: []
			});
		}
	);

	it.each([
		{
			source: 'the input',
			variables: { VIEW_ACCESS_KEY: viewAccessKey },
			environment: { CUPBOARD_VIEW_ACCESS_KEY: viewAccessKey }
		},
		{
			source: 'the environment variable',
			variables: { CUPBOARD_VIEW_ACCESS_KEY: viewAccessKey },
			environment: { CUPBOARD_VIEW_ACCESS_KEY: viewAccessKey }
		},
		{
			source: 'the input over the environment variable',
			variables: {
				VIEW_ACCESS_KEY: viewAccessKey,
				CUPBOARD_VIEW_ACCESS_KEY: destinationAccessKey
			},
			environment: { CUPBOARD_VIEW_ACCESS_KEY: viewAccessKey }
		},
		{
			source: 'neither the input nor the environment variable',
			variables: {},
			environment: {}
		}
	])(
		'passes the reference key from $source to push',
		async ({ variables, environment }) => {
			const directory = await mkdtemp(
				path.join(tmpdir(), 'cupboard-plan-reference-')
			);
			const outputPath = storePath(`/nix/store/${'1'.repeat(32)}-app`);
			const inputs: PlanInputs = {
				...resolvePlanInputs(
					{
						...baseOptions,
						referenceSource: 'https://cupboard.example/t/acme'
					},
					{ RUNNER_TEMP: directory, ...variables }
				),
				targets: [evaluation('app', outputPath).target]
			};
			const calls: {
				arguments: readonly string[];
				environment: Environment | undefined;
			}[] = [];
			const runner: EnsureRunner = async (
				_command,
				arguments_,
				_signal,
				commandEnvironment
			) => {
				calls.push({
					arguments: arguments_.filter(
						(argument) => !argument.startsWith(directory)
					),
					environment: commandEnvironment
				});
				const resultFile = arguments_[arguments_.indexOf('--result-file') + 1];
				await writeFile(
					resultFile ?? '',
					`${JSON.stringify({
						kind: 'push-summary',
						data: {
							uploadedPaths: 0,
							reusedBlobs: 1,
							skipped: 0,
							uploadedBytes: 0,
							failures: [],
							paths: [
								{
									storePathHash: '1'.repeat(32),
									storePath: outputPath,
									outcome: 'committed'
								}
							]
						}
					})}\n`
				);
				return { stdout: '', stderr: '' };
			};

			try {
				await publishReferenceTargets(inputs, [evaluation('app', outputPath)], {
					runner,
					fetcher: () =>
						Promise.resolve(Response.json({ missingStorePathHashes: [] }))
				});

				expect(calls).toStrictEqual([
					{
						arguments: [
							'--output-mode',
							'json',
							'--no-colour',
							'--result-file',
							'push',
							'https://cupboard.example/t/acme',
							'--reference-paths-file',
							'--reference-source',
							'https://cupboard.example/t/acme',
							'--github-oidc',
							'--root',
							'github:owner/repo/main/app'
						],
						environment
					}
				]);
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		}
	);

	it.each([
		{ build: 'rebuild', publish: 'outputs' },
		{ build: 'missing', publish: 'built' },
		{ build: 'missing', publish: 'closure' },
		{ build: 'missing', publish: 'none' }
	] as const)(
		'does not prune with build=$build, publish=$publish',
		async ({ build, publish }) => {
			const runner = vi.fn(() => Promise.resolve({ stdout: '', stderr: '' }));
			const fetcher = vi.fn(() => Promise.resolve(new Response('{}')));
			const outputPath = storePath(`/nix/store/${'1'.repeat(32)}-app`);
			const inputs: PlanInputs = {
				...resolvePlanInputs(baseOptions, { RUNNER_TEMP: '/tmp' }),
				targets: [evaluation('app', outputPath).target],
				referenceSource: 'https://cupboard.example/t/acme',
				viewAccessKey: '',
				build,
				publish
			};
			const outcomes = await publishReferenceTargets(
				inputs,
				[evaluation('app', outputPath)],
				{ runner, fetcher }
			);
			expect({
				outcomes,
				calls: runner.mock.calls,
				probes: fetcher.mock.calls
			}).toStrictEqual({ outcomes: [], calls: [], probes: [] });
		}
	);
});

it('keeps all components of a root when one component did not evaluate', async () => {
	const pathValue = storePath(`/nix/store/${'1'.repeat(32)}-app`);
	const first = evaluation('app', pathValue);
	const sibling = { ...first.target, attr: '.#other-component' };
	const inputs = planInputs({
		targets: [first.target, sibling],
		referenceSource: 'https://cupboard.example/t/acme'
	});
	const runner = vi.fn(() => Promise.resolve({ stdout: '', stderr: '' }));
	const fetcher = vi.fn(() =>
		Promise.resolve(Response.json({ missingStorePathHashes: [] }))
	);
	const outcomes = await publishReferenceTargets(inputs, [first], {
		runner,
		fetcher
	});
	expect({
		outcomes,
		calls: runner.mock.calls,
		probes: fetcher.mock.calls
	}).toStrictEqual({ outcomes: [], calls: [], probes: [] });
});

it.each([
	{ name: 'all targets served', duplicate: false, missingSecond: false },
	{
		name: 'same attribute with a missing output',
		duplicate: true,
		missingSecond: true
	}
])(
	'prunes only successful reference targets from the matrix: $name',
	async ({ duplicate, missingSecond }) => {
		const directory = await mkdtemp(
			path.join(tmpdir(), 'cupboard-plan-reference-integration-')
		);
		const firstPath = storePath(`/nix/store/${'1'.repeat(32)}-app`);
		const secondPath = storePath(`/nix/store/${'2'.repeat(32)}-dev`);
		const targets = [
			{ ...target, rootSuffix: 'app/out', outputs: ['out'] },
			{
				...target,
				attr: duplicate ? target.attr : secondTarget.attr,
				rootSuffix: 'app/dev',
				outputs: ['dev']
			}
		];
		const evaluator: NixEvaluator = () =>
			Promise.resolve({
				stdout: JSON.stringify({
					derivations: {
						[targetRootDrvPath]: {
							env: { out: firstPath, dev: secondPath },
							inputs: { drvs: {} },
							outputs: {
								out: { path: firstPath },
								dev: { path: secondPath }
							}
						}
					}
				})
			});
		const results: ResultPayload[] = [];
		const reporter = {
			...warningReporter([]),
			result: (payload: ResultPayload) => {
				results.push(payload);
			}
		};
		const runner: EnsureRunner = async (_command, arguments_) => {
			const resultFile = resultFileArgument(arguments_);
			if (!arguments_.includes('push')) {
				await writeFile(resultFile, rootTargetsResultLine([]));
				return { stdout: '', stderr: '' };
			}
			const file = arguments_[arguments_.indexOf('--reference-paths-file') + 1];
			if (file === undefined) {
				throw new Error('reference paths file missing');
			}
			const pathText = await readFile(file, 'utf8');
			const paths = pathText.trim().split('\n');
			await writeFile(
				resultFile,
				JSON.stringify({
					kind: 'push-summary',
					data: {
						uploadedPaths: 0,
						uploadedBytes: 0,
						reusedBlobs: paths.length,
						skipped: 0,
						failures: [],
						paths: paths.map((storePathValue) => ({
							storePathHash: storePathValue.split('/').at(-1)?.slice(0, 32),
							storePath: storePathValue,
							outcome: 'committed'
						}))
					}
				}) + '\n'
			);
			return { stdout: '', stderr: '' };
		};
		const output = path.join(directory, 'output');
		await planAction(
			{
				...baseOptions,
				targets: JSON.stringify(targets),
				cache: 'pr-cache',
				optimise: 'true',
				referenceSource: 'https://cupboard.example/t/acme'
			},
			{
				environment: { RUNNER_TEMP: directory, GITHUB_OUTPUT: output },
				reporter,
				dependencies: {
					storeDirectory: storeDirectorySchema.parse('/nix/store'),
					inspectCommandOptions: completeTargetsOption,
					evaluator,
					runner,
					fetcher: (url) =>
						Promise.resolve(
							Response.json({
								missingStorePathHashes: (typeof url === 'string'
									? url
									: url instanceof URL
										? url.href
										: url.url
								).includes('/cache/pr-cache/')
									? ['1'.repeat(32), '2'.repeat(32)]
									: missingSecond
										? ['2'.repeat(32)]
										: []
							})
						),
					createArtifactName: () => 'reference-plan-test'
				}
			}
		);
		const recorded = await readFile(output, 'utf8');
		const matrixLine = recorded
			.split('\n')
			.find((line) => line.startsWith('cohort-matrix='));
		const matrixValue: unknown = JSON.parse(
			matrixLine?.slice('cohort-matrix='.length) ?? '{}'
		);
		const summary = results.find(
			(result) => result.kind === 'publication-plan'
		);
		const summaryCommon = {
			system: 'x86_64-linux',
			runner: 'ubuntu-latest',
			builder: 'remote builders',
			bestEffort: false
		};
		expect({ matrix: matrixValue, summary: summary?.data }).toStrictEqual({
			matrix: {
				include: missingSecond
					? [
							{
								key: 'cohort-x86_64-linux-ubuntu-latest-remote-5de0c136a0cc5dfe',
								name: 'app/dev on remote builders',
								attrs: [target.attr],
								installables: [`${target.attr}^dev`],
								queryInstallables: [`${targetRootDrvPath}^dev`],
								expectedPaths: [secondPath],
								system: 'x86_64-linux',
								os: 'ubuntu-latest',
								remote: true,
								bestEffort: false,
								runsOn: 'ubuntu-latest',
								roots: ['github:owner/repo/main/app/dev'],
								mayBuild: true
							}
						]
					: []
			},
			summary: missingSecond
				? [
						{
							...summaryCommon,
							job: 'app/dev on remote builders',
							attr: target.attr,
							decision: 'cohort'
						},
						{
							...summaryCommon,
							job: 'None',
							attr: target.attr,
							decision: 'reference'
						}
					]
				: [
						{
							...summaryCommon,
							job: 'None',
							attr: target.attr,
							decision: 'reference'
						},
						{
							...summaryCommon,
							job: 'None',
							attr: secondTarget.attr,
							decision: 'reference'
						}
					]
		});
	}
);

it.each(['outputs', 'built'] as const)(
	'keeps cached dependency publication in the cohort with publish=%s',
	async (publish) => {
		const directory = await mkdtemp(
			path.join(tmpdir(), 'cupboard-plan-cached-dependencies-')
		);
		const appPath = storePath(`/nix/store/${'1'.repeat(32)}-app`);
		const toolDrvPath = storePath(`/nix/store/${'2'.repeat(32)}-tool.drv`);
		const toolPath = storePath(`/nix/store/${'2'.repeat(32)}-tool`);
		const referencePushes: string[][] = [];
		const runner: EnsureRunner = async (_command, arguments_) => {
			if (!arguments_.includes('push')) {
				await writeFile(
					resultFileArgument(arguments_),
					rootTargetsResultLine([])
				);
				return { stdout: '', stderr: '' };
			}
			referencePushes.push([
				argumentAfter(arguments_, '--reference-source'),
				await readFile(
					argumentAfter(arguments_, '--reference-paths-file'),
					'utf8'
				)
			]);
			await writeFile(
				resultFileArgument(arguments_),
				JSON.stringify({
					kind: 'push-summary',
					data: {
						uploadedPaths: 0,
						uploadedBytes: 0,
						reusedBlobs: 1,
						skipped: 0,
						failures: [],
						paths: [
							{
								storePathHash: '1'.repeat(32),
								storePath: appPath,
								outcome: 'committed'
							}
						]
					}
				}) + '\n'
			);
			return { stdout: '', stderr: '' };
		};
		const output = path.join(directory, 'output');
		await planAction(
			{
				...baseOptions,
				cache: 'pr-cache',
				optimise: 'true',
				publish,
				referenceSource: 'https://cupboard.example/t/acme',
				maximiseSpace: 'true'
			},
			{
				environment: { RUNNER_TEMP: directory, GITHUB_OUTPUT: output },
				reporter: warningReporter([]),
				dependencies: {
					storeDirectory: storeDirectorySchema.parse('/nix/store'),
					inspectVersion: releasedCupboard,
					inspectCommandOptions: completeTargetsOption,
					runner,
					evaluator: () =>
						Promise.resolve({
							stdout: JSON.stringify({
								derivations: {
									[targetRootDrvPath]: {
										env: { out: appPath },
										inputs: {
											drvs: {
												[toolDrvPath]: { dynamicOutputs: {}, outputs: ['out'] }
											}
										},
										outputs: { out: { path: appPath } }
									},
									[toolDrvPath]: {
										env: { out: toolPath },
										inputs: { drvs: {} },
										outputs: { out: { path: toolPath } }
									}
								}
							})
						}),
					fetcher: (input) => {
						const url = input instanceof Request ? input.url : String(input);

						return Promise.resolve(
							Response.json({
								missingStorePathHashes: url.includes('/cache/pr-cache/')
									? ['1'.repeat(32)]
									: []
							})
						);
					},
					createArtifactName: () => 'cached-dependency-plan-test'
				}
			}
		);
		const recorded = await readFile(output, 'utf8');
		const matrix: unknown = JSON.parse(
			recorded
				.split('\n')
				.find((line) => line.startsWith('cohort-matrix='))
				?.slice('cohort-matrix='.length) ?? '{}'
		);
		expect({ matrix, referencePushes }).toStrictEqual({
			matrix: {
				include:
					publish === 'outputs'
						? []
						: [
								{
									key: 'cohort-x86_64-linux-ubuntu-latest-remote-5de0c136a0cc5dfe',
									name: 'x86_64-linux/app on remote builders',
									attrs: [target.attr],
									installables: [`${target.attr}^out`],
									queryInstallables: [`${targetRootDrvPath}^out`],
									expectedPaths: [appPath],
									system: 'x86_64-linux',
									os: 'ubuntu-latest',
									remote: true,
									bestEffort: false,
									runsOn: 'ubuntu-latest',
									roots: ['github:owner/repo/main/x86_64-linux/app'],
									mayBuild: false
								}
							]
			},
			referencePushes:
				publish === 'outputs'
					? [['https://cupboard.example/t/acme', `${appPath}\n`]]
					: []
		});
	}
);

it.each([
	{
		role: 'destination',
		variables: { CUPBOARD_ACCESS_KEY: destinationAccessKey },
		destination: accessKeyAuthorization(destinationAccessKey),
		reference: undefined
	},
	{
		role: 'reference source',
		variables: { CUPBOARD_VIEW_ACCESS_KEY: viewAccessKey },
		destination: undefined,
		reference: accessKeyAuthorization(viewAccessKey)
	}
])(
	'sends the $role access key set as an environment variable with its availability probe',
	async ({ variables, destination, reference }) => {
		const directory = await mkdtemp(
			path.join(tmpdir(), 'cupboard-plan-job-credential-')
		);
		const appPath = storePath(`/nix/store/${'1'.repeat(32)}-app`);
		const probes: { url: string; authorization: string | undefined }[] = [];
		const runner: EnsureRunner = async (_command, arguments_) => {
			if (!arguments_.includes('push')) {
				await writeFile(
					resultFileArgument(arguments_),
					rootTargetsResultLine([])
				);
				return { stdout: '', stderr: '' };
			}
			await writeFile(
				resultFileArgument(arguments_),
				JSON.stringify({
					kind: 'push-summary',
					data: {
						uploadedPaths: 0,
						uploadedBytes: 0,
						reusedBlobs: 1,
						skipped: 0,
						failures: [],
						paths: [
							{
								storePathHash: '1'.repeat(32),
								storePath: appPath,
								outcome: 'committed'
							}
						]
					}
				}) + '\n'
			);
			return { stdout: '', stderr: '' };
		};

		try {
			await planAction(
				{
					...baseOptions,
					cache: 'pr-cache',
					optimise: 'true',
					referenceSource: 'https://cupboard.example/t/acme/cache/source'
				},
				{
					environment: {
						RUNNER_TEMP: directory,
						GITHUB_OUTPUT: path.join(directory, 'output'),
						...variables
					},
					reporter: warningReporter([]),
					dependencies: {
						storeDirectory: storeDirectorySchema.parse('/nix/store'),
						inspectCommandOptions: completeTargetsOption,
						runner,
						inspectVersion: () => Promise.resolve('v0.0.56'),
						evaluator: () =>
							Promise.resolve({
								stdout: JSON.stringify({
									derivations: {
										[targetRootDrvPath]: {
											env: { out: appPath },
											inputs: { drvs: {} },
											outputs: { out: { path: appPath } }
										}
									}
								})
							}),
						fetcher: (input, init) => {
							const request = new Request(input, init);
							probes.push({
								url: request.url,
								authorization: request.headers.get('authorization') ?? undefined
							});

							return Promise.resolve(
								Response.json({
									missingStorePathHashes: request.url.includes(
										'/cache/pr-cache/'
									)
										? ['1'.repeat(32)]
										: []
								})
							);
						},
						createArtifactName: () => 'job-credential-plan-test'
					}
				}
			);

			expect(probes).toStrictEqual([
				{
					url: 'https://cupboard.example/t/acme/cache/pr-cache/api/v1/missing-paths',
					authorization: destination
				},
				{
					url: 'https://cupboard.example/t/acme/cache/source/api/v1/missing-paths',
					authorization: reference
				}
			]);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}
);

it('keeps duplicate-attribute output paths when reference publication is unavailable', async () => {
	const directory = await mkdtemp(
		path.join(tmpdir(), 'cupboard-plan-identity-')
	);
	const outPath = storePath(`/nix/store/${'1'.repeat(32)}-app`);
	const developmentPath = storePath(`/nix/store/${'2'.repeat(32)}-dev`);
	const targets = ['out', 'dev'].map((output) => ({
		...target,
		remote: false,
		cohort: 'shared',
		rootSuffix: `app/${output}`,
		outputs: [output]
	}));
	const evaluator: NixEvaluator = () =>
		Promise.resolve({
			stdout: JSON.stringify({
				derivations: {
					[targetRootDrvPath]: {
						env: { out: outPath, dev: developmentPath },
						inputs: { drvs: {} },
						outputs: { out: { path: outPath }, dev: { path: developmentPath } }
					}
				}
			})
		});
	const output = path.join(directory, 'output');
	await planAction(
		{
			...baseOptions,
			targets: JSON.stringify(targets),
			cache: 'pr-cache',
			optimise: 'true',
			referenceSource: 'https://cupboard.example/t/acme'
		},
		{
			environment: { RUNNER_TEMP: directory, GITHUB_OUTPUT: output },
			reporter: warningReporter([]),
			dependencies: {
				storeDirectory: storeDirectorySchema.parse('/nix/store'),
				inspectCommandOptions: completeTargetsOption,
				evaluator,
				runner: preFilterRunner({
					targetsByRoot: new Map([
						['github:owner/repo/main/app/dev', [developmentPath]]
					]),
					ensureRetainedRoots: new Set(['github:owner/repo/main/app/dev'])
				}),
				fetcher: () =>
					Promise.resolve(
						Response.json({ missingStorePathHashes: ['1'.repeat(32)] })
					)
			}
		}
	);
	const recorded = await readFile(output, 'utf8');
	const line = recorded
		.split('\n')
		.find((value) => value.startsWith('cohort-matrix='));
	const matrix: unknown = JSON.parse(
		line?.slice('cohort-matrix='.length) ?? '{}'
	);
	expect(matrix).toStrictEqual({
		include: [
			{
				key: 'cohort-x86_64-linux-ubuntu-latest-local-87cfdb0b48babb63',
				name: 'x86_64-linux on ubuntu-latest (2 targets)',
				attrs: [target.attr, target.attr],
				installables: [`${target.attr}^out`, `${target.attr}^dev`],
				queryInstallables: [
					`${targetRootDrvPath}^out`,
					`${targetRootDrvPath}^dev`
				],
				expectedPaths: [outPath, developmentPath],
				system: 'x86_64-linux',
				os: 'ubuntu-latest',
				remote: false,
				bestEffort: false,
				runsOn: 'ubuntu-latest',
				roots: [
					'github:owner/repo/main/app/out',
					'github:owner/repo/main/app/dev'
				],
				mayBuild: true
			}
		]
	});
});

describe('plan job summary', () => {
	const hashes: Readonly<Record<string, string>> = {
		app: '1',
		appb: '2',
		tool: '3',
		manual: '4'
	};
	const derivationPath = (name: string): StorePathString =>
		storePath(`/nix/store/${(hashes[name] ?? '0').repeat(32)}-${name}.drv`);
	const outputPath = (name: string): StorePathString =>
		storePath(`/nix/store/${(hashes[name] ?? '0').repeat(31)}9-${name}`);
	const planTarget = (
		name: string,
		overrides: Record<string, unknown> = {}
	): Record<string, unknown> => ({
		attr: `.#packages.x86_64-linux.${name}`,
		rootDrvPath: derivationPath(name),
		system: 'x86_64-linux',
		os: 'ubuntu-latest',
		remote: false,
		rootSuffix: `x86_64-linux/${name}`,
		...overrides
	});
	const derivation = (name: string) => ({
		env: { out: outputPath(name) },
		inputs: { drvs: {} },
		outputs: { out: { path: outputPath(name) } }
	});
	const matrixEntrySchema = z.object({ name: z.string().optional() });
	const matrixSchema = z.object({ include: z.array(matrixEntrySchema) });

	it('lists each cohort job, its targets and what the plan decided for each', async () => {
		const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-plan-'));
		const targets = [
			planTarget('app', { cohort: 'apps' }),
			planTarget('appb', { cohort: 'apps' }),
			planTarget('tool', {
				attr: '.#packages.aarch64-linux.tool',
				system: 'aarch64-linux',
				os: 'ubuntu-24.04-arm',
				remote: true,
				bestEffort: true,
				rootSuffix: 'aarch64-linux/tool'
			}),
			planTarget('manual')
		];
		const derivations = Object.fromEntries(
			['app', 'appb', 'tool', 'manual'].map((name) => [
				derivationPath(name),
				derivation(name)
			])
		);
		const evaluator: NixEvaluator = () =>
			Promise.resolve({ stdout: JSON.stringify({ derivations }) });
		const appRoot = 'github:owner/repo/main/x86_64-linux/app';
		const manualRoot = 'github:owner/repo/main/x86_64-linux/manual';
		const runner = preFilterRunner({
			targetsByRoot: new Map([
				[appRoot, [outputPath('app')]],
				[manualRoot, [outputPath('manual')]]
			]),
			ensureRetainedRoots: new Set([appRoot, manualRoot])
		});
		const { reporter, summary } = recordingGithubReporter();

		await planAction(
			{
				...baseOptions,
				optimise: 'true',
				targets: JSON.stringify(targets),
				builders:
					'ssh://ci@eu.nixbuild.net aarch64-linux - 8 1 big-parallel; ssh://ci@x86.example.test x86_64-linux'
			},
			{
				environment: {
					GITHUB_RUN_ID: '12345',
					RUNNER_TEMP: directory,
					GITHUB_OUTPUT: path.join(directory, 'output')
				},
				reporter,
				dependencies: {
					evaluator,
					storeDirectory: storeDirectorySchema.parse('/nix/store'),
					inspectCommandOptions: completeTargetsOption,
					fetcher: alwaysAvailableFetcher,
					runner
				}
			}
		);

		const outputs = await readFile(path.join(directory, 'output'), 'utf8');
		const matrixLine = outputs
			.split('\n')
			.find((line) => line.startsWith('cohort-matrix='));
		const jobNames = matrixSchema
			.parse(JSON.parse(matrixLine?.slice('cohort-matrix='.length) ?? '{}'))
			.include.map((entry) => entry.name);

		expect({ jobNames, summary }).toStrictEqual({
			jobNames: [
				'aarch64-linux/tool on eu.nixbuild.net',
				'x86_64-linux on ubuntu-latest (2 targets)'
			],
			summary: [
				{
					path: jobSummaryFile,
					text: [
						'### Publication plan',
						'',
						'| Job | Target | System | Runner | Builder | Best effort | Decision |',
						'| --- | --- | --- | --- | --- | --- | --- |',
						'| aarch64-linux/tool on eu.nixbuild.net | .#packages.aarch64-linux.tool | aarch64-linux | ubuntu-24.04-arm | eu.nixbuild.net | yes | Checked by the cohort |',
						String.raw`| x86\_64-linux on ubuntu-latest (2 targets) | .#packages.x86\_64-linux.app | x86\_64-linux | ubuntu-latest | local | no | Retained without building |`,
						String.raw`| x86\_64-linux on ubuntu-latest (2 targets) | .#packages.x86\_64-linux.appb | x86\_64-linux | ubuntu-latest | local | no | Checked by the cohort |`,
						String.raw`| None | .#packages.x86\_64-linux.manual | x86\_64-linux | ubuntu-latest | local | no | Retained without building |`,
						'',
						''
					].join('\n')
				}
			]
		});
	});
});
