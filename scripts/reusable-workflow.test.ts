import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { z } from 'zod';

import { nativeEvaluationMain } from '../actions/src/evaluate-targets/native.ts';
import { encryptedDerivationArchiveName } from '../actions/src/plan-archive.ts';
import {
	type NixSystem,
	nixSystemRunners,
	nixSystemRunnerSchema
} from '../packages/nix/src/nix-systems.ts';

const flakeWorkflow = new URL(
	'../.github/workflows/cupboard-flake-publish.yml',
	import.meta.url
);
const publishWorkflow = new URL(
	'../.github/workflows/cupboard-publish.yml',
	import.meta.url
);
const releaseCacheWorkflow = new URL(
	'../.github/workflows/release-cache.yml',
	import.meta.url
);
const releaseWorkflow = new URL(
	'../.github/workflows/release.yml',
	import.meta.url
);
const cachePublishWorkflow = new URL(
	'../.github/workflows/cache-publish.yml',
	import.meta.url
);
const ciWorkflow = new URL('../.github/workflows/ci.yml', import.meta.url);
const prepareAction = new URL('../actions/prepare/action.yml', import.meta.url);
const legacyPublishCaller = new URL(
	'../tests/fixtures/github-actions/cupboard-publish-legacy-caller.yml',
	import.meta.url
);
const remoteStoreDockerfile = new URL(
	'../tests/fixtures/nix-ssh-store/Dockerfile',
	import.meta.url
);

const checkoutAction = 'actions/checkout';
const nixClientVersion = '2.34.7';
const cloudGuardStep = 'Require GitHub Cloud workflow identity';
const reservationStep = 'Reserve the cupboard workflow checkout';
const workflowCheckoutPath = '.cupboard-workflow';
const sourceCheckoutDirectory = '${{ github.workspace }}/.cupboard-workflow';
const cupboardActionPrefix = '$/actions/';

const cupboardAction = (name: string) => `${cupboardActionPrefix}${name}`;
const nixInstaller = cupboardAction('install-nix');

/**
The scalar forms GitHub accepts for a step input or an environment value.
*/
const scalarSchema = z.union([z.string(), z.boolean(), z.number()]);
const scalarMapSchema = z.record(z.string(), scalarSchema);

const stepSchema = z.looseObject({
	name: z.string().optional(),
	id: z.string().optional(),
	uses: z.string().optional(),
	if: z.string().optional(),
	run: z.string().optional(),
	env: scalarMapSchema.optional(),
	with: scalarMapSchema.optional()
});

const strategySchema = z.looseObject({
	'fail-fast': z.boolean().optional(),
	matrix: z.unknown()
});
const needsSchema = z.union([z.string(), z.array(z.string())]);
const permissionsSchema = z.record(z.string(), z.string());
const stepsSchema = z.array(stepSchema).default([]);

const jobSchema = z.looseObject({
	name: z.string().optional(),
	if: z.string().optional(),
	uses: z.string().optional(),
	needs: needsSchema.optional(),
	outputs: scalarMapSchema.optional(),
	steps: stepsSchema,
	strategy: strategySchema.optional(),
	permissions: permissionsSchema.optional(),
	with: scalarMapSchema.optional(),
	'continue-on-error': scalarSchema.optional()
});

const workflowInputSchema = z.looseObject({
	description: z.string(),
	required: z.boolean().optional(),
	default: scalarSchema.optional(),
	type: z.string().optional()
});

const secretSchema = z.looseObject({ description: z.string().optional() });
const workflowInputsSchema = z.record(z.string(), workflowInputSchema);
const secretsSchema = z.record(z.string(), secretSchema);
const workflowCallSchema = z.looseObject({
	inputs: workflowInputsSchema.default({}),
	secrets: secretsSchema.default({})
});
const triggersSchema = z.looseObject({
	workflow_call: workflowCallSchema.optional()
});
const jobsSchema = z.record(z.string(), jobSchema);

const workflowSchema = z.looseObject({
	name: z.string(),
	on: triggersSchema,
	env: scalarMapSchema.optional(),
	jobs: jobsSchema,
	concurrency: z
		.strictObject({
			group: z.string(),
			'cancel-in-progress': scalarSchema.optional()
		})
		.optional()
});

type Workflow = z.output<typeof workflowSchema>;
type Step = z.output<typeof stepSchema>;

const releaseCacheMatrixSchema = z.strictObject({
	include: z.array(nixSystemRunnerSchema)
});

const releaseAssetSchema = z.strictObject({
	'asset-platform': z.enum(['linux', 'macos']),
	'asset-arch': z.enum(['x64', 'arm64'])
});

const releaseBinaryBuildSchema = releaseAssetSchema.extend({
	runner: z.string()
});

const releaseBinaryMatrixSchema = z.strictObject({
	include: z.array(releaseBinaryBuildSchema)
});

const releaseAssetBySystem: Record<
	NixSystem,
	z.infer<typeof releaseAssetSchema>
> = {
	'x86_64-linux': { 'asset-platform': 'linux', 'asset-arch': 'x64' },
	'aarch64-linux': { 'asset-platform': 'linux', 'asset-arch': 'arm64' },
	'aarch64-darwin': { 'asset-platform': 'macos', 'asset-arch': 'arm64' }
};

async function loadWorkflow(file: URL): Promise<Workflow> {
	const document: unknown = parse(await readFile(file, 'utf8'));

	return workflowSchema.parse(document);
}

/**
Every step of every job, in document order, tagged with its job name.
*/
function allSteps(
	workflow: Workflow
): { job: string; index: number; step: Step }[] {
	return Object.entries(workflow.jobs).flatMap(([job, definition]) =>
		definition.steps.map((step, index) => ({ job, index, step }))
	);
}

function stepsUsing(workflow: Workflow, uses: string) {
	return allSteps(workflow).filter(
		(entry) => entry.step.uses?.split('@', 1)[0] === uses
	);
}

function inputsOf(workflow: Workflow, uses: string) {
	return stepsUsing(workflow, uses).map((entry) => entry.step.with);
}

/**
The `run` body of one named step, which the tests read as shell source.
*/
function shellOf(workflow: Workflow, job: string, name: string): string {
	const step = workflow.jobs[job]?.steps.find(
		(candidate) => candidate.name === name
	);

	if (step?.uses === cupboardAction('workflow-inputs')) {
		return readFileSync(
			new URL(
				`../actions/workflow-inputs/${String(step.with?.mode)}.sh`,
				import.meta.url
			),
			'utf8'
		);
	}
	if (step?.run === undefined) {
		throw new Error(`${job} has no step named "${name}" that runs a script`);
	}
	return step.run;
}

function jobNeeds(workflow: Workflow, job: string): string[] {
	const needs = workflow.jobs[job]?.needs;

	if (needs === undefined) {
		return [];
	}

	return typeof needs === 'string' ? [needs] : needs;
}

const reusableWorkflows = [
	{ name: 'flake publish', file: flakeWorkflow, entryJob: 'configure' },
	{ name: 'publish', file: publishWorkflow, entryJob: 'configure' }
];

describe('diagnostic artifacts', () => {
	it.each(reusableWorkflows)(
		'lets a caller of the $name workflow turn off the diagnostic artifact',
		async ({ file }) => {
			const workflow = await loadWorkflow(file);
			const input = workflow.on.workflow_call?.inputs['diagnostics-artifact'];

			expect({
				type: input?.type,
				default: input?.default,
				environment: workflow.env?.CUPBOARD_DIAGNOSTICS_ARTIFACT
			}).toStrictEqual({
				type: 'boolean',
				default: true,
				environment: '${{ inputs.diagnostics-artifact }}'
			});
		}
	);
});

it('passes the same read caches to the build jobs and the closure check', async () => {
	const workflow = await loadWorkflow(flakeWorkflow);
	expect({
		input: workflow.on.workflow_call?.inputs['read-caches']?.type,
		closureInput:
			workflow.on.workflow_call?.inputs['closure-check-read-caches'],
		setups: stepsUsing(workflow, cupboardAction('setup')).map(
			({ job, step }) => ({ job, readCaches: step.with?.['read-caches'] })
		)
	}).toStrictEqual({
		input: 'string',
		closureInput: undefined,
		setups: [
			{ job: 'plan', readCaches: '${{ inputs.read-caches }}' },
			{ job: 'cohort', readCaches: '${{ inputs.read-caches }}' },
			{ job: 'closure-record', readCaches: '${{ inputs.read-caches }}' },
			{
				job: 'closure-check',
				readCaches: '${{ inputs.read-caches }}'
			}
		]
	});
});

it('gives every reading job of the flake workflow the same base cache', async () => {
	const workflow = await loadWorkflow(flakeWorkflow);
	const configured = '${{ needs.configure.outputs.base-cache }}';
	const usable = '${{ steps.setup.outputs.base-cache }}';

	expect({
		configured: workflow.jobs.configure?.outputs?.['base-cache'],
		setups: stepsUsing(workflow, cupboardAction('setup')).map(
			({ job, step }) => ({ job, baseCache: step.with?.['base-cache'] })
		),
		plan: inputsOf(workflow, cupboardAction('plan')).map(
			(inputs) => inputs?.['base-cache']
		),
		cohort: inputsOf(workflow, cupboardAction('build-cohort')).map(
			(inputs) => inputs?.['base-cache']
		)
	}).toStrictEqual({
		configured: '${{ steps.resolve.outputs.base-cache }}',
		setups: ['plan', 'cohort', 'closure-record', 'closure-check'].map(
			(job) => ({ job, baseCache: configured })
		),
		plan: [usable],
		cohort: [usable]
	});
});

it('reads the default cache as the base of a managed pull-request cache', async () => {
	const workflow = await loadWorkflow(publishWorkflow);
	const setup = workflow.jobs.publish?.steps.find(
		(step) => step.uses === cupboardAction('setup')
	);
	const build = workflow.jobs.publish?.steps.find(
		(step) => step.uses === cupboardAction('build-paths')
	);

	expect({
		includeDefaultCache: setup?.with?.['include-default-cache'],
		setupBaseCache: setup?.with?.['base-cache'],
		buildBaseCache: build?.with?.['base-cache']
	}).toStrictEqual({
		includeDefaultCache: "${{ inputs.manage-pr-cache && inputs.cache != '' }}",
		setupBaseCache:
			"${{ inputs.manage-pr-cache && inputs.cache != '' && inputs.url || '' }}",
		buildBaseCache:
			"${{ github.event_name == 'pull_request' && steps.setup.outputs.base-cache || '' }}"
	});
});

describe('workflow action references', () => {
	it.each(reusableWorkflows)(
		'resolves its own actions from the called revision in $name',
		async ({ file }) => {
			const workflow = await loadWorkflow(file);
			const uses = allSteps(workflow).flatMap(({ step }) => step.uses ?? []);

			expect({
				referencesItsOwnActions: uses.some((spec) =>
					spec.startsWith(cupboardActionPrefix)
				),
				// Earlier releases checked cupboard's actions out and referenced
				// them through the workspace.
				workspaceRelativeActions: uses.filter((spec) => spec.startsWith('./'))
			}).toStrictEqual({
				referencesItsOwnActions: true,
				workspaceRelativeActions: []
			});
		}
	);

	it.each(reusableWorkflows)(
		'checks its own source out only for a source acquisition in $name',
		async ({ file }) => {
			const workflow = await loadWorkflow(file);
			const checkouts = stepsUsing(workflow, checkoutAction);
			const callerCheckouts = checkouts.filter(
				({ step }) => step.with?.repository === undefined
			);
			const workflowSource = checkouts.filter(
				({ step }) => step.with?.repository !== undefined
			);
			// The source build is the checkout's one reader.
			const sourceGates = allSteps(workflow)
				.filter(({ step }) => step.uses === cupboardAction('setup'))
				.map(({ step }) => step.with?.['checkout-dir']);

			expect({
				workflowSource: workflowSource.map(({ step }) => step.with),
				callerCheckouts: callerCheckouts.map(({ step }) => step.with),
				sourceGates,
				reservedFirst: workflowSource.map(({ job, index }) => ({
					job,
					precedingStep: workflow.jobs[job]?.steps[index - 1]?.name
				}))
			}).toStrictEqual({
				workflowSource: workflowSource.map(() => ({
					repository: '${{ job.workflow_repository }}',
					ref: '${{ job.workflow_sha }}',
					path: workflowCheckoutPath,
					'persist-credentials': false
				})),
				callerCheckouts: callerCheckouts.map(() => ({
					'persist-credentials': false
				})),
				sourceGates: sourceGates.map(() => sourceCheckoutDirectory),
				reservedFirst: workflowSource.map(({ job }) => ({
					job,
					precedingStep: reservationStep
				}))
			});
		}
	);

	it.each(reusableWorkflows)(
		'gates the source checkout on the resolved coordinate in $name',
		async ({ file }) => {
			const workflow = await loadWorkflow(file);
			const gated = allSteps(workflow).filter(
				({ step }) =>
					step.name === reservationStep ||
					step.with?.path === workflowCheckoutPath
			);

			expect(
				gated.map(({ job, step }) => ({ job, gate: step.if }))
			).toStrictEqual(
				gated.map(({ job }) => ({
					job,
					// The coordinate comes from the resolver step in the job that runs
					// it, and from the configure job's output everywhere else.
					gate: workflow.jobs[job]?.steps.some(
						(step) => step.uses === cupboardAction('resolve-cupboard')
					)
						? "${{ fromJSON(steps.resolve-cupboard.outputs.cupboard).kind == 'source' }}"
						: "${{ fromJSON(needs.configure.outputs.cupboard).kind == 'source' }}"
				}))
			);
		}
	);

	it.each(reusableWorkflows)(
		'refuses to replace caller content at the checkout path in $name',
		async ({ file }) => {
			const workflow = await loadWorkflow(file);
			const guards = allSteps(workflow).filter(
				({ step }) => step.name === reservationStep
			);

			// The guard is an inline script, so its conditions are read as text.
			expect(
				guards.map(({ job, step }) => ({
					job,
					checksOrdinaryPaths: step.run?.includes(
						'[ -e "${CUPBOARD_WORKFLOW_CHECKOUT}" ]'
					),
					checksSymlinks: step.run?.includes(
						'[ -L "${CUPBOARD_WORKFLOW_CHECKOUT}" ]'
					),
					failsClosed: step.run?.includes('exit 1')
				}))
			).toStrictEqual(
				guards.map(({ job }) => ({
					job,
					checksOrdinaryPaths: true,
					checksSymlinks: true,
					failsClosed: true
				}))
			);
		}
	);

	it.each(reusableWorkflows)(
		'requires GitHub Cloud before any job reads the workflow identity in $name',
		async ({ file, entryJob }) => {
			const workflow = await loadWorkflow(file);
			const guards = allSteps(workflow).filter(
				({ step }) => step.name === cloudGuardStep
			);

			expect({
				guards: guards.map(({ job, index }) => ({ job, index })),
				// Every other job runs after the guarded one, so the guard covers the
				// identity fields those jobs read.
				laterJobsDependOnTheGuardedJob: Object.keys(workflow.jobs)
					.filter((job) => job !== entryJob)
					.map((job) => jobNeeds(workflow, job).includes(entryJob))
			}).toStrictEqual({
				guards: [{ job: entryJob, index: 0 }],
				laterJobsDependOnTheGuardedJob: Object.keys(workflow.jobs)
					.filter((job) => job !== entryJob)
					.map(() => true)
			});
		}
	);
});

describe('cupboard acquisition', () => {
	const resolverInputs = {
		'cupboard-version': '${{ inputs.cupboard-version }}',
		'workflow-repository': '${{ job.workflow_repository }}',
		'workflow-ref': '${{ job.workflow_ref }}',
		'workflow-sha': '${{ job.workflow_sha }}',
		'github-token': '${{ github.token }}',
		'github-api-url': '${{ github.api_url }}',
		'github-graphql-url': '${{ github.graphql_url }}'
	};

	it.each(reusableWorkflows)(
		'resolves one release coordinate from the called commit in $name',
		async ({ file }) => {
			const workflow = await loadWorkflow(file);

			expect(
				inputsOf(workflow, cupboardAction('resolve-cupboard'))
			).toStrictEqual([resolverInputs]);
		}
	);

	it.each(reusableWorkflows)(
		'leaves the release tag optional and undefaulted in $name',
		async ({ file }) => {
			const workflow = await loadWorkflow(file);
			const version = workflow.on.workflow_call?.inputs['cupboard-version'];

			expect({
				required: version?.required,
				default: version?.default,
				type: version?.type,
				// The workflow resolves a source commit itself; a caller never names one.
				sourceCommitInput:
					workflow.on.workflow_call?.inputs['cupboard-source-commit']
			}).toStrictEqual({
				required: false,
				default: undefined,
				type: 'string',
				sourceCommitInput: undefined
			});
		}
	);

	const provisionInputNames = new Set([
		'provision-cache',
		'cache-access-mode',
		'provision-cache-ttl',
		'provision-cache-idle-close'
	]);

	type StepInputs = Record<string, string | number | boolean> | undefined;

	function selectInputs(
		inputs: StepInputs,
		isKept: (name: string) => boolean
	): Record<string, string | number | boolean> {
		return Object.fromEntries(
			Object.entries(inputs ?? {}).filter(([name]) => isKept(name))
		);
	}

	it('gives every publishing flake job the coordinate configure resolved', async () => {
		const workflow = await loadWorkflow(flakeWorkflow);
		const publishingSetup = allSteps(workflow).filter(
			(entry) =>
				['plan', 'cohort'].includes(entry.job) &&
				entry.step.uses === cupboardAction('setup')
		);
		const setupInputs = publishingSetup.map(({ step }) =>
			selectInputs(step.with, (name) => !provisionInputNames.has(name))
		);

		expect({
			jobs: publishingSetup.map(({ job }) => job),
			callerCheckouts: allSteps(workflow)
				.filter(
					({ step }) =>
						step.uses?.startsWith('actions/checkout@') === true &&
						step.with?.repository === undefined
				)
				.map(({ job, step }) => ({ job, condition: step.if })),
			configureOutput: workflow.jobs.configure?.steps.find(
				(step) => step.uses === cupboardAction('resolve-cupboard')
			)?.id,
			setupInputs
		}).toStrictEqual({
			jobs: ['plan', 'cohort'],
			callerCheckouts: [
				{ job: 'plan', condition: undefined },
				{ job: 'cohort', condition: undefined },
				{ job: 'closure-record', condition: undefined }
			],
			configureOutput: 'resolve-cupboard',
			setupInputs: setupInputs.map(() => ({
				'read-caches': '${{ inputs.read-caches }}',
				'reference-source': '${{ needs.configure.outputs.reference-source }}',
				'base-cache': '${{ needs.configure.outputs.base-cache }}',
				'cache-url': '${{ inputs.url }}',
				audience: '${{ inputs.audience }}',
				cache: '${{ needs.configure.outputs.cache }}',
				cupboard: '${{ needs.configure.outputs.cupboard }}',
				'trusted-public-key': '${{ inputs.trusted-public-key }}',
				'access-key': '${{ secrets.access_key }}',
				'private-substituters': '${{ secrets.private_substituters }}',
				'reuse-view': '${{ needs.configure.outputs.reuse-view }}',
				'checkout-dir': sourceCheckoutDirectory
			}))
		});
	});

	it('passes the complete manifest evaluation inputs to the packaged action', async () => {
		const workflow = await loadWorkflow(flakeWorkflow);
		const evaluation = {
			targets: '${{ inputs.targets }}',
			publish: '${{ needs.configure.outputs.publish }}',
			'cupboard-path': '${{ steps.setup.outputs.cupboard-path }}',
			'read-session-target': '${{ steps.setup.outputs.read-session-target }}',
			audience: '${{ steps.setup.outputs.read-session-audience }}',
			'read-session-caches': '${{ steps.setup.outputs.read-session-caches }}',
			'read-session-view': '${{ steps.setup.outputs.read-session-view }}'
		};

		expect(
			stepsUsing(workflow, cupboardAction('evaluate-targets')).map(
				({ job, step }) => ({ job, with: step.with })
			)
		).toStrictEqual([
			{ job: 'plan', with: evaluation },
			{ job: 'closure-record', with: evaluation }
		]);
	});

	it('creates the pull-request cache from the plan job alone', async () => {
		const workflow = await loadWorkflow(flakeWorkflow);
		const provisioning = inputsOf(workflow, cupboardAction('setup'))
			.map((inputs) =>
				selectInputs(inputs, (name) => provisionInputNames.has(name))
			)
			.filter((inputs) => inputs['provision-cache'] !== undefined);
		const accessModes = inputsOf(workflow, cupboardAction('setup'))
			.map((inputs) => inputs?.['cache-access-mode'])
			.filter((mode) => mode !== undefined);
		const policy = workflow.on.workflow_call?.inputs['cache-access-mode'];

		expect({
			configuredAccessMode:
				workflow.jobs.configure?.outputs?.['cache-access-mode'],
			accessBeforeWork: ['plan', 'cohort'].map((job) => {
				const steps = workflow.jobs[job]?.steps ?? [];
				const setup = steps.findIndex(
					(step) => step.uses === cupboardAction('setup')
				);
				const work = steps.findIndex(
					(step) =>
						step.name === 'Evaluate target manifest' ||
						step.uses === cupboardAction('build-cohort')
				);
				return { job, beforeWork: setup !== -1 && work > setup };
			}),
			policy: {
				required: policy?.required,
				default: policy?.default,
				type: policy?.type,
				description: typeof policy?.description
			},
			provisioning,
			accessModes
		}).toStrictEqual({
			configuredAccessMode: '${{ steps.resolve.outputs.cache-access-mode }}',
			accessBeforeWork: [
				{ job: 'plan', beforeWork: true },
				{ job: 'cohort', beforeWork: true }
			],
			policy: {
				required: false,
				default: '',
				type: 'string',
				description: 'string'
			},
			provisioning: [
				{
					'provision-cache': '${{ needs.configure.outputs.provision-cache }}',
					'cache-access-mode':
						'${{ needs.configure.outputs.cache-access-mode }}',
					'provision-cache-ttl':
						'${{ needs.configure.outputs.provision-cache-ttl }}',
					'provision-cache-idle-close':
						'${{ needs.configure.outputs.provision-cache-idle-close }}'
				}
			],
			accessModes: [
				'${{ needs.configure.outputs.cache-access-mode }}',
				'${{ needs.configure.outputs.cache-access-mode }}',
				'${{ needs.configure.outputs.cache-access-mode }}'
			]
		});
	});

	it('passes the independent build and substituter choices to the simple build action', async () => {
		const workflow = await loadWorkflow(publishWorkflow);

		expect(inputsOf(workflow, cupboardAction('build-paths'))).toStrictEqual([
			{
				installables: '${{ inputs.installable }}',
				'inline-paths': false,
				'publication-url': '${{ inputs.url }}',
				build: '${{ inputs.build }}',
				publish: '${{ inputs.publish }}',
				substituter: '${{ inputs.substituter }}',
				'base-cache':
					"${{ github.event_name == 'pull_request' && steps.setup.outputs.base-cache || '' }}",
				'cupboard-path': '${{ steps.setup.outputs.cupboard-path }}',
				'read-session-target': '${{ steps.setup.outputs.read-session-target }}',
				'read-session-view': '${{ steps.setup.outputs.read-session-view }}',
				'read-session-caches': '${{ steps.setup.outputs.read-session-caches }}',
				audience: '${{ steps.setup.outputs.read-session-audience }}'
			}
		]);
	});

	it('validates the four simple workflow choices', async () => {
		const workflow = await loadWorkflow(publishWorkflow);
		const validation = [
			shellOf(workflow, 'configure', 'Resolve cache operation'),
			shellOf(workflow, 'configure', 'Validate publication options')
		].join('\n');

		expect(validation).toContain('missing|rebuild)');
		expect(validation).toContain('leave|copy)');
		expect(validation).toContain('none|outputs|built|closure)');
		expect(validation).toContain('true|false)');
	});

	it('reuses one acquisition across setup and push in the publish workflow', async () => {
		const workflow = await loadWorkflow(publishWorkflow);

		expect({
			setup: inputsOf(workflow, cupboardAction('setup')),
			pushBinary: inputsOf(workflow, cupboardAction('push')).map(
				(inputs) => inputs?.['cupboard-path']
			)
		}).toStrictEqual({
			setup: [
				{
					'cache-url': '${{ inputs.url }}',
					audience: '${{ inputs.audience }}',
					cache: '${{ inputs.cache }}',
					'trusted-public-key': '${{ inputs.trusted-public-key }}',
					cupboard: '${{ needs.configure.outputs.cupboard }}',
					'checkout-dir': sourceCheckoutDirectory,
					'provision-cache':
						"${{ inputs.manage-pr-cache && github.event_name == 'pull_request' && inputs.publish != 'none' && inputs.cache || '' }}",
					'provision-cache-ttl': '${{ inputs.ttl }}',
					'include-default-cache':
						"${{ inputs.manage-pr-cache && inputs.cache != '' }}",
					'base-cache':
						"${{ inputs.manage-pr-cache && inputs.cache != '' && inputs.url || '' }}"
				},
				{
					cupboard: '${{ needs.configure.outputs.cupboard }}',
					'checkout-dir': sourceCheckoutDirectory,
					audience: '${{ inputs.audience }}'
				}
			],
			pushBinary: ['${{ steps.setup.outputs.cupboard-path }}']
		});
	});

	it('lets a publish workflow TTL override its permanent default', async () => {
		const workflow = await loadWorkflow(publishWorkflow);
		expect(
			inputsOf(workflow, cupboardAction('push')).map((inputs) => ({
				ttl: inputs?.ttl,
				permanent: inputs?.permanent
			}))
		).toStrictEqual([
			{
				ttl: '${{ inputs.ttl }}',
				permanent: "${{ inputs.ttl == '' && inputs.permanent }}"
			}
		]);
	});

	it('resolves a release for a caller that names no version', async () => {
		const caller = await readFile(legacyPublishCaller, 'utf8');
		const callerWorkflow = workflowSchema.parse(parse(caller));

		expect(
			Object.values(callerWorkflow.jobs).map((job) => ({
				workflow: job.uses,
				version: job.with?.['cupboard-version']
			}))
		).toStrictEqual([
			{
				workflow:
					'underwhelmingperformance/cupboard/.github/workflows/cupboard-publish.yml@main',
				version: undefined
			}
		]);
	});
});

describe('SSH credential isolation', () => {
	it('passes builder credentials only for a remote group with no direct store', async () => {
		const workflow = await loadWorkflow(flakeWorkflow);
		const [planPrepare, cohortPrepare] = inputsOf(
			workflow,
			cupboardAction('prepare')
		);
		const storeCredentials = {
			store: '${{ inputs.store }}',
			'store-ssh-key':
				"${{ inputs.store != '' && secrets.store_ssh_key || '' }}",
			'store-ssh-config':
				"${{ inputs.store != '' && secrets.store_ssh_config || '' }}",
			'store-known-hosts':
				"${{ inputs.store != '' && inputs.store-known-hosts || '' }}",
			'store-ambient-identity':
				"${{ inputs.store != '' && inputs.store-ambient-identity || false }}"
		};

		expect({ planPrepare, cohortPrepare }).toStrictEqual({
			// Evaluating a closure root can realise derivations, so the plan job
			// takes the builders the caller configured.
			planPrepare: {
				'ssh-key': '${{ secrets.input_ssh_key }}',
				'input-known-hosts': '${{ inputs.input-known-hosts }}',
				'nix-config': '${{ inputs.nix-config }}',
				'flake-input-cache': '${{ inputs.flake-input-cache }}',
				remote: "${{ inputs.builders != '' && inputs.store == '' }}",
				builders: "${{ inputs.store == '' && inputs.builders || '' }}",
				'builder-ssh-key':
					"${{ inputs.builders != '' && inputs.store == '' && secrets.builder_ssh_key || '' }}",
				'builder-ssh-config':
					"${{ inputs.builders != '' && inputs.store == '' && secrets.builder_ssh_config || '' }}",
				'builder-known-hosts':
					"${{ inputs.builders != '' && inputs.store == '' && inputs.builder-known-hosts || '' }}",
				...storeCredentials
			},
			// A cohort job takes them only when its own target group is remote.
			// It frees disk space unless the plan says the cohort builds nothing.
			cohortPrepare: {
				'ssh-key': '${{ secrets.input_ssh_key }}',
				'input-known-hosts': '${{ inputs.input-known-hosts }}',
				'nix-config': '${{ inputs.nix-config }}',
				'flake-input-cache': '${{ inputs.flake-input-cache }}',
				'maximise-space':
					"${{ inputs.maximise-space && toJSON(matrix.mayBuild) != 'false' }}",
				remote: "${{ matrix.remote && inputs.store == '' }}",
				builders:
					"${{ matrix.remote && inputs.store == '' && inputs.builders || '' }}",
				'builder-ssh-key':
					"${{ matrix.remote && inputs.store == '' && secrets.builder_ssh_key || '' }}",
				'builder-ssh-config':
					"${{ matrix.remote && inputs.store == '' && secrets.builder_ssh_config || '' }}",
				'builder-known-hosts':
					"${{ matrix.remote && inputs.store == '' && inputs.builder-known-hosts || '' }}",
				...storeCredentials
			}
		});
	});

	it('declares every secret the prepare steps read', async () => {
		const workflow = await loadWorkflow(flakeWorkflow);

		// Declaration order, so a new secret has to be added here deliberately.
		expect(Object.keys(workflow.on.workflow_call?.secrets ?? {})).toStrictEqual(
			[
				'builder_ssh_key',
				'builder_ssh_config',
				'store_ssh_key',
				'store_ssh_config',
				'input_ssh_key',
				'access_key',
				'view_access_key',
				'private_substituters'
			]
		);
	});

	it('runs the transport script for validation and configuration', async () => {
		const contents = await readFile(prepareAction, 'utf8');

		expect(
			contents.match(
				/ssh-transport\.sh" (?:validate|configure-input|configure)/gu
			)
		).toStrictEqual([
			'ssh-transport.sh" validate',
			'ssh-transport.sh" configure-input',
			'ssh-transport.sh" configure'
		]);
	});
});

describe('cohort planning and publication', () => {
	it('runs one cohort job for each planned cohort', async () => {
		const workflow = await loadWorkflow(flakeWorkflow);
		const cohort = workflow.jobs.cohort;

		expect({
			// The plan gives each matrix entry a readable name. The key remains the
			// cohort's identity for artifacts, receipts and cohort selection.
			name: cohort?.name,
			if: cohort?.if,
			strategy: cohort?.strategy,
			// A tolerated target failure is the action's decision, so neither the job
			// nor the step may swallow the outcome.
			toleratedFailures: [
				cohort?.['continue-on-error'],
				...(cohort?.steps ?? []).map((step) => step['continue-on-error'])
			].filter((value) => value !== undefined)
		}).toStrictEqual({
			name: '${{ matrix.name }}',
			if: "${{ needs.plan.outputs.cohort-count != '0' }}",
			strategy: {
				'fail-fast': false,
				matrix: '${{ fromJSON(needs.plan.outputs.cohort-matrix) }}'
			},
			toleratedFailures: []
		});
	});

	it('passes the resolved publication settings to the plan', async () => {
		const workflow = await loadWorkflow(flakeWorkflow);

		expect(inputsOf(workflow, cupboardAction('plan'))).toStrictEqual([
			{
				targets: '${{ steps.targets.outputs.manifest }}',
				url: '${{ inputs.url }}',
				'cupboard-path': '${{ steps.setup.outputs.cupboard-path }}',
				'read-session-target': '${{ steps.setup.outputs.read-session-target }}',
				'read-session-view': '${{ steps.setup.outputs.read-session-view }}',
				'read-session-caches': '${{ steps.setup.outputs.read-session-caches }}',
				audience: '${{ steps.setup.outputs.read-session-audience }}',
				'reference-source': '${{ steps.setup.outputs.reference-source }}',
				'base-cache': '${{ steps.setup.outputs.base-cache }}',
				'view-access-key': '${{ secrets.view_access_key }}',
				cache: '${{ needs.configure.outputs.cache }}',
				'root-prefix': '${{ needs.configure.outputs.root-prefix }}',
				ttl: '${{ needs.configure.outputs.ttl }}',
				permanent: '${{ needs.configure.outputs.permanent }}',
				optimise: "${{ needs.configure.outputs.publish != 'none' }}",
				publish: '${{ needs.configure.outputs.publish }}',
				build: '${{ inputs.build }}',
				substituter: '${{ inputs.substituter }}',
				'access-key': '${{ secrets.access_key }}',
				'enable-packing': '${{ inputs.enable-packing }}',
				'pack-capacity': '${{ inputs.pack-capacity }}',
				'maximise-space': '${{ inputs.maximise-space }}',
				store: '${{ inputs.store }}',
				builders: "${{ inputs.store == '' && inputs.builders || '' }}",
				'export-derivations': '${{ inputs.reuse-plan-derivations }}'
			}
		]);
	});

	it('reports the settings that the configure job resolved', async () => {
		const workflow = await loadWorkflow(flakeWorkflow);

		expect({
			jobs: stepsUsing(workflow, cupboardAction('publication-settings')).map(
				({ job }) => job
			),
			inputs: inputsOf(workflow, cupboardAction('publication-settings'))
		}).toStrictEqual({
			jobs: ['configure'],
			inputs: [
				{
					url: '${{ inputs.url }}',
					cupboard: '${{ steps.resolve-cupboard.outputs.cupboard }}',
					publish: '${{ steps.resolve.outputs.publish }}',
					cache: '${{ steps.resolve.outputs.cache }}',
					'cache-access-mode': '${{ steps.resolve.outputs.cache-access-mode }}',
					'root-prefix': '${{ steps.resolve.outputs.root-prefix }}',
					ttl: '${{ steps.resolve.outputs.ttl }}',
					permanent: '${{ steps.resolve.outputs.permanent }}',
					'reuse-view': '${{ steps.resolve.outputs.reuse-view }}',
					'trusted-public-key': '${{ inputs.trusted-public-key }}'
				}
			]
		});
	});

	it('plans once and fans out only over cohorts', async () => {
		const workflow = await loadWorkflow(flakeWorkflow);

		expect(Object.keys(workflow.jobs)).toStrictEqual([
			'configure',
			'plan',
			'cohort',
			'closure-record',
			'closure-check'
		]);
	});

	it('checks the published closures after every cohort and fails only a run with permanent roots', async () => {
		const workflow = await loadWorkflow(flakeWorkflow);
		const job = workflow.jobs['closure-check'];
		const step = (jobName: string, uses: string) => {
			const found = workflow.jobs[jobName]?.steps.find(
				(candidate) => candidate.uses?.split('@', 1)[0] === uses
			);

			return {
				if: found?.if,
				continueOnError: found?.['continue-on-error'],
				with: found?.with
			};
		};

		const recordJob = workflow.jobs['closure-record'];
		const permissions = {
			attestations: 'read',
			contents: 'read',
			'id-token': 'write'
		};
		const permanentOnly = "${{ needs.configure.outputs.permanent != 'true' }}";

		expect({
			planSteps: workflow.jobs.plan?.steps.filter(
				(candidate) => candidate.uses === cupboardAction('closure-check')
			),
			recordJob: {
				needs: jobNeeds(workflow, 'closure-record'),
				if: recordJob?.if,
				continueOnError: recordJob?.['continue-on-error'],
				permissions: recordJob?.permissions,
				outputs: recordJob?.outputs
			},
			record: step('closure-record', cupboardAction('closure-check')),
			upload: step('closure-record', 'actions/upload-artifact'),
			needs: jobNeeds(workflow, 'closure-check'),
			if: job?.if,
			continueOnError: job?.['continue-on-error'],
			permissions: job?.permissions,
			download: step('closure-check', 'actions/download-artifact'),
			check: step('closure-check', cupboardAction('closure-check')),
			report: step('closure-check', 'actions/upload-artifact'),
			link: workflow.jobs['closure-check']?.steps.find(
				(candidate) => candidate.name === 'Link the closure check report'
			)
		}).toStrictEqual({
			planSteps: [],
			recordJob: {
				needs: ['configure', 'plan'],
				if: "${{ inputs.preset != '' && (needs.configure.outputs.publish == 'built' || needs.configure.outputs.publish == 'closure') }}",
				continueOnError: permanentOnly,
				permissions,
				outputs: { 'artifact-id': '${{ steps.upload.outputs.artifact-id }}' }
			},
			record: {
				if: undefined,
				continueOnError: undefined,
				with: {
					mode: 'record',
					url: '${{ inputs.url }}',
					targets: '${{ steps.targets.outputs.manifest }}',
					'root-prefix': '${{ needs.configure.outputs.root-prefix }}'
				}
			},
			upload: {
				if: undefined,
				continueOnError: undefined,
				with: {
					name: '${{ steps.record.outputs.artifact-name }}',
					path: '${{ steps.record.outputs.record-file }}',
					'retention-days': 1,
					'if-no-files-found': 'error'
				}
			},
			needs: ['configure', 'cohort', 'closure-record'],
			if: "${{ !cancelled() && needs.closure-record.result == 'success' && needs.closure-record.outputs.artifact-id != '' && (needs.cohort.result == 'success' || needs.cohort.result == 'skipped') }}",
			continueOnError: permanentOnly,
			permissions,
			download: {
				if: undefined,
				continueOnError: undefined,
				with: {
					'artifact-ids': '${{ needs.closure-record.outputs.artifact-id }}',
					path: '${{ runner.temp }}/closure'
				}
			},
			check: {
				if: undefined,
				continueOnError: undefined,
				with: {
					mode: 'check',
					url: '${{ inputs.url }}',
					cache: '${{ needs.configure.outputs.cache }}',
					'read-caches':
						'${{ inputs.read-caches }}\n${{ steps.setup.outputs.base-cache }}\n',
					'record-file':
						'${{ runner.temp }}/closure/cupboard-closure-record.json',
					enforce: "${{ needs.configure.outputs.permanent == 'true' }}",
					'cupboard-path': '${{ steps.setup.outputs.cupboard-path }}',
					'read-session-target':
						'${{ steps.setup.outputs.read-session-target }}',
					'read-session-view': '${{ steps.setup.outputs.read-session-view }}',
					'read-session-caches':
						'${{ steps.setup.outputs.read-session-caches }}',
					audience: '${{ steps.setup.outputs.read-session-audience }}',
					'access-key': '${{ secrets.access_key }}'
				}
			},
			report: {
				if: "${{ !cancelled() && steps.check.outputs.result-file != '' }}",
				continueOnError: undefined,
				with: {
					name: '${{ steps.check.outputs.artifact-name }}',
					path: '${{ steps.check.outputs.result-file }}',
					'retention-days': 5,
					'if-no-files-found': 'error'
				}
			},
			link: {
				name: 'Link the closure check report',
				if: "${{ !cancelled() && steps.report.outputs.artifact-url != '' }}",
				env: { ARTIFACT_URL: '${{ steps.report.outputs.artifact-url }}' },
				run: 'echo "[Download the closure check report](${ARTIFACT_URL})" >> "${GITHUB_STEP_SUMMARY}"\n'
			}
		});
	});

	it('passes the derivations from the plan job to each cohort only by artifact ID', async () => {
		const workflow = await loadWorkflow(flakeWorkflow);
		const steps = (uses: string) =>
			stepsUsing(workflow, uses).map(({ job, step }) => ({
				job,
				id: step.id,
				if: step.if,
				with: step.with
			}));

		expect({
			output: workflow.jobs.plan?.outputs?.['derivation-artifact-id'],
			uploads: steps('actions/upload-artifact').filter(
				({ job }) => job === 'plan'
			),
			downloads: steps('actions/download-artifact')
		}).toStrictEqual({
			output: '${{ steps.derivations.outputs.artifact-id }}',
			uploads: [
				{
					job: 'plan',
					id: 'derivations',
					if: "${{ steps.plan.outputs.derivation-cache-file != '' }}",
					with: {
						name: '${{ steps.plan.outputs.derivation-artifact-name }}',
						path: '${{ steps.plan.outputs.derivation-cache-file }}',
						'retention-days': 1,
						'compression-level': 0,
						'if-no-files-found': 'error'
					}
				}
			],
			downloads: [
				{
					job: 'cohort',
					id: undefined,
					if: "${{ needs.plan.outputs.derivation-artifact-id != '' }}",
					with: {
						'artifact-ids': '${{ needs.plan.outputs.derivation-artifact-id }}',
						path: '${{ runner.temp }}/cupboard-derivations'
					}
				},
				{
					job: 'closure-check',
					id: undefined,
					if: undefined,
					with: {
						'artifact-ids': '${{ needs.closure-record.outputs.artifact-id }}',
						path: '${{ runner.temp }}/closure'
					}
				}
			]
		});
	});

	it('builds and publishes a cohort through one action', async () => {
		const workflow = await loadWorkflow(flakeWorkflow);
		const cupboardActions = allSteps(workflow)
			.map(({ step }) => step.uses)
			.filter((uses) => uses?.startsWith(cupboardActionPrefix));

		expect({
			cupboardActions
		}).toStrictEqual({
			cupboardActions: [
				cupboardAction('resolve-cupboard'),
				cupboardAction('workflow-inputs'),
				cupboardAction('publication-settings'),
				cupboardAction('prepare'),
				cupboardAction('setup'),
				cupboardAction('evaluate-targets'),
				cupboardAction('plan'),
				cupboardAction('prepare'),
				cupboardAction('setup'),
				cupboardAction('build-cohort'),
				cupboardAction('attest'),
				cupboardAction('attest-attach'),
				cupboardAction('prepare'),
				cupboardAction('setup'),
				cupboardAction('evaluate-targets'),
				cupboardAction('closure-check'),
				cupboardAction('prepare'),
				cupboardAction('setup'),
				cupboardAction('closure-check')
			]
		});
	});

	it.each([
		{
			file: flakeWorkflow,
			job: 'cohort',
			artifact: 'cupboard-publication-${{ matrix.key }}'
		},
		{ file: publishWorkflow, job: 'publish', artifact: 'cupboard-publication' }
	])(
		'saves complete publication results from $job, including failed jobs',
		async ({ file, job, artifact }) => {
			const workflow = await loadWorkflow(file);
			const definition = workflow.jobs[job];

			expect({
				environment: scalarMapSchema.parse(definition?.env),
				artifacts: definition?.steps
					.filter(
						(step) => step.uses?.split('@', 1)[0] === 'actions/upload-artifact'
					)
					.map((step) => ({ if: step.if, with: step.with }))
			}).toStrictEqual({
				environment: { CUPBOARD_RESULT_ARTIFACT: artifact },
				artifacts: [
					{
						if: '${{ !cancelled() }}',
						with: {
							name: '${{ env.CUPBOARD_RESULT_ARTIFACT }}',
							path: '${{ runner.temp }}/cupboard-result-*.jsonl',
							'if-no-files-found': 'ignore'
						}
					}
				]
			});
		}
	);

	it('leaves build concurrency to the Nix configuration', async () => {
		const workflow = await loadWorkflow(flakeWorkflow);

		expect(inputsOf(workflow, cupboardAction('build-cohort'))).toStrictEqual([
			{
				'cohort-json': '${{ toJSON(matrix) }}',
				'best-effort': '${{ matrix.bestEffort }}',
				url: '${{ inputs.url }}',
				'cupboard-path': '${{ steps.setup.outputs.cupboard-path }}',
				'read-session-target': '${{ steps.setup.outputs.read-session-target }}',
				'read-session-view': '${{ steps.setup.outputs.read-session-view }}',
				'read-session-caches': '${{ steps.setup.outputs.read-session-caches }}',
				audience: '${{ steps.setup.outputs.read-session-audience }}',
				cache: '${{ needs.configure.outputs.cache }}',
				'reuse-view': '${{ needs.configure.outputs.reuse-view }}',
				'reference-source': '${{ steps.setup.outputs.reference-source }}',
				'base-cache': '${{ steps.setup.outputs.base-cache }}',
				ttl: '${{ needs.configure.outputs.ttl }}',
				permanent: '${{ needs.configure.outputs.permanent }}',
				'access-key': '${{ secrets.access_key }}',
				'view-access-key': '${{ secrets.view_access_key }}',
				// No `max-jobs`. Passing 0 would send every derivation to the builders,
				// including one that sets `preferLocalBuild`; a caller that wants that
				// policy sets `max-jobs` through `nix-config`.
				store: '${{ inputs.store }}',
				publish: '${{ needs.configure.outputs.publish }}',
				build: '${{ inputs.build }}',
				substituter: '${{ inputs.substituter }}',
				'gc-between-cohorts':
					"${{ inputs.gc-between-cohorts && runner.environment == 'github-hosted' && inputs.store == '' }}",
				'run-root':
					"${{ format('{0}/_cupboard-run/{1}', needs.configure.outputs.root-prefix, github.run_id) }}",
				'run-root-ttl': '${{ inputs.run-root-ttl }}',
				'run-root-permanent': '${{ inputs.run-root-permanent }}',
				'record-build-inputs': "${{ github.event_name != 'pull_request' }}",
				'fail-on-divergence': '${{ inputs.fail-on-divergence }}',
				'derivation-ticket': '${{ needs.plan.outputs.derivation-ticket }}',
				'derivation-cache-file':
					"${{ needs.plan.outputs.derivation-artifact-id != '' && format('{0}/cupboard-derivations/" +
					encryptedDerivationArchiveName +
					"', runner.temp) || '' }}"
			}
		]);
	});
});

describe('attestation', () => {
	it.each([false, true])(
		'preserves successive step manifests with shared input directory %s',
		async (sharedDirectory) => {
			const source: unknown = parse(
				await readFile(
					new URL('../actions/attest/action.yml', import.meta.url),
					'utf8'
				)
			);
			const action = z
				.object({ runs: z.object({ steps: stepsSchema }) })
				.parse(source);
			const sign = action.runs.steps.find((step) => step.id === 'attest');
			if (sign?.run === undefined) {
				throw new Error('The attestation action has no signing script');
			}
			const directory = await mkdtemp(
				path.join(tmpdir(), 'cupboard-manifests-')
			);
			const manifests: string[] = [];

			try {
				for (const step of ['first step', 'second step']) {
					const subjectsDirectory = path.join(
						directory,
						sharedDirectory ? 'inputs' : step
					);
					await mkdir(subjectsDirectory, { recursive: true });
					const result = await execFileAsync(
						'bash',
						[
							'-c',
							String.raw`
node() {
  while (( $# )); do
    if [[ "$1" == --bundles-file ]]; then
      mkdir -p "$(dirname "$2")"
      printf '%s\n' "$MARKER" > "$2"
      printf '%s\n' "$2"
      break
    fi
    shift
  done
}
${sign.run}`
						],
						{
							env: {
								...process.env,
								...Object.fromEntries(
									Object.keys(sign.env ?? {}).map((key) => [key, ''])
								),
								GITHUB_ACTION_PATH: directory,
								RUNNER_TEMP: directory,
								CHECKSUMS_FILE: path.join(subjectsDirectory, `${step}.txt`),
								MARKER: step
							}
						}
					);
					manifests.push(result.stdout.trim());
				}
				const contents = await Promise.all(
					manifests.map((manifest) => readFile(manifest, 'utf8'))
				);
				expect({
					distinctManifests: new Set(manifests).size,
					contents
				}).toStrictEqual({
					distinctManifests: 2,
					contents: ['first step\n', 'second step\n']
				});
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		}
	);

	it('passes the resolver build checksums to the signer', async () => {
		const source: unknown = parse(
			await readFile(
				new URL('../actions/attest/action.yml', import.meta.url),
				'utf8'
			)
		);
		const action = z
			.object({ runs: z.object({ steps: stepsSchema }) })
			.parse(source);
		const sign = action.runs.steps.find((step) => step.id === 'attest');
		expect({
			builtChecksums: sign?.env?.BUILT_CHECKSUMS_FILE,
			suppliedToSigner: sign?.run?.includes(
				'--built-checksums-file "$BUILT_CHECKSUMS_FILE"'
			)
		}).toStrictEqual({
			builtChecksums: '${{ steps.subjects.outputs.built-checksums-file }}',
			suppliedToSigner: true
		});
	});

	it('checks the built subjects in the read session and signs outside it', async () => {
		const source: unknown = parse(
			await readFile(
				new URL('../actions/attest/action.yml', import.meta.url),
				'utf8'
			)
		);
		const action = z
			.object({ runs: z.object({ steps: stepsSchema }) })
			.parse(source);
		const steps = action.runs.steps;
		const checkIndex = steps.findIndex((step) => step.id === 'check');
		const signIndex = steps.findIndex((step) => step.id === 'attest');
		const check = steps[checkIndex];
		const sign = steps[signIndex];

		expect({
			checkBeforeSign: checkIndex !== -1 && checkIndex < signIndex,
			check: {
				if: check?.if,
				checkedFile: check?.env?.BUILT_CHECKSUMS_FILE,
				inReadSession: check?.run?.includes('run_with_read_session'),
				checksBuiltSubjects: check?.run?.includes(
					'--checksums-file "$BUILT_CHECKSUMS_FILE"'
				)
			},
			sign: {
				verifiedFile: sign?.env?.VERIFIED_CHECKSUMS_FILE,
				inReadSession: sign?.run?.includes('run_with_read_session'),
				credentials: Object.keys(sign?.env ?? {}).filter((key) =>
					/^READ_|ACCESS_KEY/u.test(key)
				)
			}
		}).toStrictEqual({
			checkBeforeSign: true,
			check: {
				if: "${{ steps.subjects.outputs.subject-count != '0' && steps.subjects.outputs.built-subject-count != '0' }}",
				checkedFile: '${{ steps.subjects.outputs.built-checksums-file }}',
				inReadSession: true,
				checksBuiltSubjects: true
			},
			sign: {
				verifiedFile: '${{ steps.check.outputs.verified-checksums-file }}',
				inReadSession: false,
				credentials: []
			}
		});
	});

	it.each([
		{
			name: 'an empty list when nothing was built',
			builtCount: '0',
			checked: '',
			expected: { isTemporary: true, contents: '' }
		},
		{
			name: 'the checked list when subjects were built',
			builtCount: '1',
			checked: 'checked',
			expected: { isTemporary: false, contents: 'checked subjects\n' }
		},
		{
			name: 'no list when the check did not run for built subjects',
			builtCount: '1',
			checked: '',
			expected: { isTemporary: false, contents: undefined }
		}
	])(
		'passes $name to the signer',
		async ({ builtCount, checked, expected }) => {
			const source: unknown = parse(
				await readFile(
					new URL('../actions/attest/action.yml', import.meta.url),
					'utf8'
				)
			);
			const action = z
				.object({ runs: z.object({ steps: stepsSchema }) })
				.parse(source);
			const sign = action.runs.steps.find((step) => step.id === 'attest');
			if (sign?.run === undefined) {
				throw new Error('The attestation action has no signing script');
			}
			const directory = await mkdtemp(
				path.join(tmpdir(), 'cupboard-verified-')
			);
			const checkedFile =
				checked === '' ? '' : path.join(directory, 'checked-subjects.txt');

			try {
				if (checkedFile !== '') {
					await writeFile(checkedFile, 'checked subjects\n');
				}
				const result = await execFileAsync(
					'bash',
					[
						'-c',
						`
node() {
  while (( $# )); do
    if [[ "$1" == --verified-checksums-file ]]; then
      printf '%s' "$2"
      return
    fi
    shift
  done
}
${sign.run}`
					],
					{
						env: {
							...process.env,
							...Object.fromEntries(
								Object.keys(sign.env ?? {}).map((key) => [key, ''])
							),
							GITHUB_ACTION_PATH: directory,
							RUNNER_TEMP: directory,
							BUILT_SUBJECT_COUNT: builtCount,
							VERIFIED_CHECKSUMS_FILE: checkedFile
						}
					}
				);
				const passed = result.stdout;

				expect({
					isTemporary:
						passed.startsWith(`${directory}/cupboard-attest.`) &&
						passed !== checkedFile,
					contents: passed === '' ? undefined : await readFile(passed, 'utf8')
				}).toStrictEqual(expected);
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		}
	);

	it.each([publishWorkflow, flakeWorkflow])(
		'uses the Boolean build-provenance switch in %s',
		async (file) => {
			const workflow = await loadWorkflow(file);
			const input = workflow.on.workflow_call?.inputs.attest;
			expect({ type: input?.type, default: input?.default }).toStrictEqual({
				type: 'boolean',
				default: true
			});
		}
	);

	it('publishes observed builds by default in the flake workflow', async () => {
		const workflow = await loadWorkflow(flakeWorkflow);
		expect(workflow.on.workflow_call?.inputs.publish?.default).toBe('built');
	});

	it('publishes observed builds and retains every published path in the simple workflow', async () => {
		const workflow = await loadWorkflow(publishWorkflow);
		const push = allSteps(workflow).find(
			({ step }) => step.uses === cupboardAction('push')
		)?.step;
		const inputs = workflow.on.workflow_call?.inputs;

		expect({
			defaults: {
				build: inputs?.build?.default,
				substituter: inputs?.substituter?.default,
				publish: inputs?.publish?.default,
				attest: inputs?.attest?.default,
				'run-root-ttl': inputs?.['run-root-ttl']?.default,
				'run-root-permanent': inputs?.['run-root-permanent']?.default
			},
			pathsFile: push?.with?.['paths-file'],
			intermediates: push?.with?.['intermediate-paths-file'],
			runRoot: push?.with?.['run-root'],
			runRootTtl: push?.with?.['run-root-ttl'],
			runRootPermanent: push?.with?.['run-root-permanent'],
			closure: push?.with?.closure,
			buildReceipt: push?.with?.['build-receipt-file'],
			if: push?.if
		}).toStrictEqual({
			defaults: {
				build: 'missing',
				substituter: 'copy',
				publish: 'built',
				attest: true,
				'run-root-ttl': '24h',
				'run-root-permanent': false
			},
			pathsFile: '${{ steps.build.outputs.publish-paths-file }}',
			intermediates: '${{ steps.build.outputs.intermediate-paths-file }}',
			runRoot:
				"${{ format('{0}/_cupboard-run/{1}', steps.root.outputs.root || format('github:{0}/{1}', github.repository, github.ref_name), github.run_id) }}",
			runRootTtl: '${{ inputs.run-root-ttl }}',
			runRootPermanent: '${{ inputs.run-root-permanent }}',
			closure: "${{ inputs.publish == 'closure' }}",
			buildReceipt: '${{ steps.build.outputs.receipt-file }}',
			if: "${{ inputs.publish != 'none' }}"
		});
	});

	it('signs the receipt after publication and attaches the bundle after signing', async () => {
		const workflows = await Promise.all(
			reusableWorkflows.map(async ({ name, file }) => ({
				name,
				workflow: await loadWorkflow(file)
			}))
		);

		expect(
			workflows.map(({ name, workflow }) => {
				const order = allSteps(workflow).map(({ step }) => step.uses);

				return {
					name,
					publishesBeforeSigning:
						Math.max(
							order.indexOf(cupboardAction('push')),
							order.indexOf(cupboardAction('build-cohort'))
						) < order.indexOf(cupboardAction('attest')),
					signsBeforeAttaching:
						order.indexOf(cupboardAction('attest')) <
						order.indexOf(cupboardAction('attest-attach')),
					// An unsigned bundle must never reach the push.
					pushAttestations: inputsOf(workflow, cupboardAction('push')).map(
						(inputs) => inputs?.attestations
					)
				};
			})
		).toStrictEqual([
			{
				name: 'flake publish',
				publishesBeforeSigning: true,
				signsBeforeAttaching: true,
				pushAttestations: []
			},
			{
				name: 'publish',
				publishesBeforeSigning: true,
				signsBeforeAttaching: true,
				pushAttestations: [undefined]
			}
		]);
	});

	it('verifies every subject against the destination it published to', async () => {
		const [flake, publish] = await Promise.all([
			loadWorkflow(flakeWorkflow),
			loadWorkflow(publishWorkflow)
		]);

		expect({
			flake: inputsOf(flake, cupboardAction('attest')),
			publish: inputsOf(publish, cupboardAction('attest'))
		}).toStrictEqual({
			flake: [
				{
					'inline-bundles': false,
					'receipt-file': '${{ steps.build-cohort.outputs.receipt-file }}',
					url: '${{ inputs.url }}',
					cache: '${{ needs.configure.outputs.cache }}',
					'cupboard-path': '${{ steps.setup.outputs.cupboard-path }}',
					'read-session-target':
						'${{ steps.setup.outputs.read-session-target }}',
					'read-session-view': '${{ steps.setup.outputs.read-session-view }}',
					'read-session-caches':
						'${{ steps.setup.outputs.read-session-caches }}',
					audience: '${{ steps.setup.outputs.read-session-audience }}',
					'access-key': '${{ secrets.access_key }}'
				}
			],
			publish: [
				{
					'inline-bundles': false,
					'receipt-file': '${{ steps.push.outputs.receipt-file }}',
					url: '${{ inputs.url }}',
					cache: '${{ inputs.cache }}',
					'cupboard-path': '${{ steps.setup.outputs.cupboard-path }}',
					'read-session-target':
						'${{ steps.setup.outputs.read-session-target }}',
					'read-session-view': '${{ steps.setup.outputs.read-session-view }}',
					'read-session-caches':
						'${{ steps.setup.outputs.read-session-caches }}',
					audience: '${{ steps.setup.outputs.read-session-audience }}'
				}
			]
		});
	});

	it.each([
		{
			name: 'cupboard-flake-publish.yml',
			file: flakeWorkflow,
			gated: [
				{
					uses: cupboardAction('attest'),
					if: "${{ inputs.attest && needs.configure.outputs.publish != 'none' && steps.build-cohort.outputs.receipt-file != '' }}"
				},
				{
					uses: cupboardAction('attest-attach'),
					if: "${{ inputs.attest && needs.configure.outputs.publish != 'none' && steps.build-cohort.outputs.receipt-file != '' && steps.attest.outputs.bundles-file != '' }}"
				}
			],
			attach: [
				{
					url: '${{ inputs.url }}',
					'cupboard-path': '${{ steps.setup.outputs.cupboard-path }}',
					'read-session-target':
						'${{ steps.setup.outputs.read-session-target }}',
					'read-session-view': '${{ steps.setup.outputs.read-session-view }}',
					'read-session-caches':
						'${{ steps.setup.outputs.read-session-caches }}',
					audience: '${{ steps.setup.outputs.read-session-audience }}',
					cache: '${{ needs.configure.outputs.cache }}',
					'access-key': '${{ secrets.access_key }}',
					'receipt-file': '${{ steps.build-cohort.outputs.receipt-file }}',
					'checksums-file': '${{ steps.attest.outputs.checksums-file }}',
					'bundles-file': '${{ steps.attest.outputs.bundles-file }}'
				}
			]
		},
		{
			name: 'cupboard-publish.yml',
			file: publishWorkflow,
			gated: [
				{
					uses: cupboardAction('attest'),
					if: "${{ inputs.attest && steps.push.outcome == 'success' }}"
				},
				{
					uses: cupboardAction('attest-attach'),
					if: "${{ inputs.attest && steps.attest.outputs.bundles-file != '' }}"
				}
			],
			attach: [
				{
					url: '${{ inputs.url }}',
					'cupboard-path': '${{ steps.setup.outputs.cupboard-path }}',
					'read-session-target':
						'${{ steps.setup.outputs.read-session-target }}',
					'read-session-view': '${{ steps.setup.outputs.read-session-view }}',
					'read-session-caches':
						'${{ steps.setup.outputs.read-session-caches }}',
					audience: '${{ steps.setup.outputs.read-session-audience }}',
					cache: '${{ inputs.cache }}',
					'receipt-file': '${{ steps.push.outputs.receipt-file }}',
					'checksums-file': '${{ steps.attest.outputs.checksums-file }}',
					'bundles-file': '${{ steps.attest.outputs.bundles-file }}'
				}
			]
		}
	])(
		'attaches every signed bundle when signing produced any, in $name',
		async ({ file, gated, attach }) => {
			const workflow = await loadWorkflow(file);

			expect({
				gated: allSteps(workflow)
					.filter(({ step }) =>
						[
							cupboardAction('attest'),
							cupboardAction('attest-attach')
						].includes(step.uses ?? '')
					)
					.map(({ step }) => ({ uses: step.uses, if: step.if })),
				attach: inputsOf(workflow, cupboardAction('attest-attach'))
			}).toStrictEqual({ gated, attach });
		}
	);
});

describe('PR cache closure ordering', () => {
	it.each([
		{
			event: 'opened',
			number: '7',
			ref: 'refs/pull/7/merge',
			cancel: true,
			group: 'cupboard-cache publish-7'
		},
		{
			event: 'synchronize',
			number: '7',
			ref: 'refs/pull/7/merge',
			cancel: true,
			group: 'cupboard-cache publish-7'
		},
		{
			event: 'reopened',
			number: '7',
			ref: 'refs/pull/7/merge',
			cancel: true,
			group: 'cupboard-cache publish-7'
		},
		{
			event: 'closed',
			number: '7',
			ref: 'refs/pull/7/merge',
			cancel: false,
			group: 'cupboard-cache publish-7'
		},
		{
			event: 'closed',
			number: '7',
			ref: 'refs/heads/main',
			cancel: false,
			group: 'cupboard-cache publish-7'
		},
		{
			event: 'synchronize',
			number: '8',
			ref: 'refs/pull/8/merge',
			cancel: true,
			group: 'cupboard-cache publish-8'
		},
		{
			event: 'push',
			number: '',
			ref: 'refs/heads/main',
			cancel: false,
			group: 'cupboard-cache publish-refs/heads/main'
		}
	])(
		'queues $event with PR=$number and ref=$ref',
		async ({ event, number, ref, cancel, group }) => {
			const workflow = await loadWorkflow(cachePublishWorkflow);
			const quickstart = await readFile(
				new URL('../docs/ci/quickstart.md', import.meta.url),
				'utf8'
			);
			const document = /```yaml\n(name: cupboard[\s\S]*?)\n```/.exec(
				quickstart
			);

			if (document?.[1] === undefined) {
				throw new Error('The quickstart must include its caller workflow');
			}

			const example = workflowSchema.parse(parse(document[1]));
			const results = [];
			// The quickstart caller does not run for closed pull requests.
			const callers = event === 'closed' ? [workflow] : [workflow, example];

			for (const caller of callers) {
				const concurrency = caller.concurrency;

				if (
					concurrency === undefined ||
					typeof concurrency['cancel-in-progress'] !== 'string'
				) {
					throw new Error('The caller must configure conditional concurrency');
				}

				const values: Record<string, string> = {
					'github.workflow': caller.name,
					'github.event.pull_request.number': number,
					'github.ref': ref
				};
				const resolvedGroup = concurrency.group.replaceAll(
					/\$\{\{(.*?)\}\}/g,
					(_match, expression: string) =>
						expression
							.split('||')
							.map((term) => values[term.trim()])
							.find(Boolean) ?? ''
				);
				const condition = concurrency['cancel-in-progress']
					.replaceAll(/^\$\{\{|\}\}$/g, '')
					.replaceAll('github.event_name', '"$EVENT_NAME"')
					.replaceAll('github.event.action', '"$EVENT_ACTION"');
				const { stdout } = await execFileAsync(
					'bash',
					[
						'-c',
						`if [[ ${condition} ]]; then printf true; else printf false; fi`
					],
					{
						env: {
							...process.env,
							EVENT_NAME: number === '' ? 'push' : 'pull_request',
							EVENT_ACTION: event
						}
					}
				);
				results.push({ group: resolvedGroup, cancel: stdout === 'true' });
			}

			expect(results).toStrictEqual([
				{ group, cancel },
				...(event === 'closed'
					? []
					: [{ group: group.replace('cache publish', 'cupboard'), cancel }])
			]);
		}
	);
});

describe('publication attestation reporting', () => {
	it.each([
		{ name: 'cupboard-publish.yml', file: publishWorkflow },
		{ name: 'cupboard-flake-publish.yml', file: flakeWorkflow }
	])(
		'reports only the signing and attachment of this run in $name',
		async ({ file }) => {
			const steps = allSteps(await loadWorkflow(file))
				.map(({ step }) => step)
				.filter((step) => step.uses?.startsWith(cupboardAction('attest')))
				.map((step) => ({
					uses: step.uses,
					continueOnError: step['continue-on-error']
				}));

			expect(steps).toStrictEqual([
				{ uses: cupboardAction('attest'), continueOnError: undefined },
				{ uses: cupboardAction('attest-attach'), continueOnError: undefined }
			]);
		}
	);
});

describe('local store collection', () => {
	it('explains a skipped collection, and gates the collection between cohorts', async () => {
		const workflow = await loadWorkflow(flakeWorkflow);
		const steps = workflow.jobs.cohort?.steps ?? [];
		const explain = steps.findIndex(
			(step) => step.name === 'Explain skipped local store collection'
		);

		expect({
			order:
				steps.findIndex(
					(step) => step.uses === cupboardAction('attest-attach')
				) < explain,
			explain: steps[explain]?.if,
			// The action's own collection between cohorts uses the same gate.
			internal: inputsOf(workflow, cupboardAction('build-cohort'))[0]?.[
				'gc-between-cohorts'
			]
		}).toStrictEqual({
			order: true,
			explain:
				"${{ !cancelled() && inputs.gc-between-cohorts && (runner.environment != 'github-hosted' || inputs.store != '') }}",
			internal:
				"${{ inputs.gc-between-cohorts && runner.environment == 'github-hosted' && inputs.store == '' }}"
		});
	});

	it('runs no collection after the last cohort of the job', async () => {
		const workflow = await loadWorkflow(flakeWorkflow);
		const steps = workflow.jobs.cohort?.steps ?? [];

		// GitHub discards a hosted runner when its job ends, so a collection
		// after the job's last cohort frees space that no build uses.
		expect(
			steps.filter(
				(step) =>
					step.name === 'Collect the local store' ||
					step.run?.includes('nix store gc') === true
			)
		).toStrictEqual([]);
	});
});

describe('resolved publication inputs', () => {
	it('rejects a line break in every resolved value before writing an output', async () => {
		const workflow = await loadWorkflow(flakeWorkflow);
		const resolve = shellOf(workflow, 'configure', 'Resolve inputs');
		const validation =
			'for name in URL PRESET CACHE ROOT_PREFIX TTL REUSE_VIEW BRANCH CACHE_ACCESS_MODE; do';

		expect({
			validation: resolve.includes(validation),
			lineFeed: resolve.includes(`"\${!name}" == *$'\\n'*`),
			carriageReturn: resolve.includes(`"\${!name}" == *$'\\r'*`),
			buildersValidation: resolve.includes(
				`if [[ "\${BUILDERS}" == *$'\\n'* || "\${BUILDERS}" == *$'\\r'* ]]; then`
			),
			beforeOutputs:
				resolve.indexOf(validation) < resolve.indexOf('echo "cache=${CACHE}"')
		}).toStrictEqual({
			validation: true,
			lineFeed: true,
			carriageReturn: true,
			buildersValidation: true,
			beforeOutputs: true
		});
	});

	it('resolves the destination cache selection once for every later job', async () => {
		const workflow = await loadWorkflow(flakeWorkflow);
		const resolve = shellOf(workflow, 'configure', 'Resolve inputs');

		expect({
			defaultCache: workflow.on.workflow_call?.inputs.cache?.default,
			output: workflow.jobs.configure?.outputs?.cache,
			written: resolve.includes('echo "cache=${CACHE}"')
		}).toStrictEqual({
			defaultCache: '',
			output: '${{ steps.resolve.outputs.cache }}',
			written: true
		});
	});

	it('refuses a pull request from a fork before deriving anything', async () => {
		const workflow = await loadWorkflow(flakeWorkflow);
		const resolve = shellOf(workflow, 'configure', 'Resolve inputs');
		const refusal =
			'if [ -z "${HEAD_REPOSITORY_ID}" ] || [ "${HEAD_REPOSITORY_ID}" != "${REPOSITORY_ID}" ]; then';

		expect({
			headRepositoryId: workflow.jobs.configure?.steps.find(
				(step) => step.name === 'Resolve inputs'
			)?.env?.HEAD_REPOSITORY_ID,
			refuses: resolve.includes(refusal),
			beforeTheCacheName:
				resolve.indexOf(refusal) <
				resolve.indexOf('pr_cache="gh-${REPOSITORY_ID}-pr-${PR_NUMBER}"')
		}).toStrictEqual({
			headRepositoryId: '${{ github.event.pull_request.head.repo.id }}',
			refuses: true,
			beforeTheCacheName: true
		});
	});

	it('accepts a non-pull-request run only from the trusted branch', async () => {
		const workflow = await loadWorkflow(flakeWorkflow);
		const resolve = shellOf(workflow, 'configure', 'Resolve inputs');

		expect({
			branchInput: workflow.on.workflow_call?.inputs.branch?.default,
			trustedRef: resolve.includes(
				'elif [ "${REF}" = "refs/heads/${BRANCH}" ]; then'
			),
			refusesOtherRefs: resolve.includes('exit 1')
		}).toStrictEqual({
			branchInput: 'main',
			trustedRef: true,
			refusesOtherRefs: true
		});
	});

	// The conditions come from an inline script, so each one is read as text.
	// `scripts/prepare-ssh-transport.test.ts` runs the equivalent guards in
	// actions/prepare against real inputs.
	it.each([
		{
			name: 'a preset alongside an explicit cache selection',
			condition:
				'if [ -n "${CACHE}${ROOT_PREFIX}${TTL}" ] || [ "${PERMANENT}" = true ]; then'
		},
		{
			name: 'a direct store together with classic builders',
			condition: 'if [ -n "${STORE}" ] && [ -n "${BUILDERS}" ]; then'
		},
		{
			name: 'an ambient store identity without a store',
			condition:
				'if [ "${STORE_AMBIENT_IDENTITY}" = true ] && [ -z "${STORE}" ]; then'
		},
		{
			name: 'builders whose host keys are not pinned',
			condition:
				'if [ -n "${BUILDERS}" ] && [[ ! "${BUILDER_KNOWN_HOSTS}" =~ [^[:space:]] ]]; then'
		},
		{
			name: 'a store whose host key is pinned nowhere',
			condition: 'if [ "${store_uri_has_host_key}" != true ]; then'
		},
		{
			name: 'URI-only host-key pinning on a nonstandard port',
			condition: 'if [ "${store_uri_uses_default_ssh_port}" != true ]; then'
		}
	])('refuses $name before planning', async ({ condition }) => {
		const workflow = await loadWorkflow(flakeWorkflow);
		const resolve = shellOf(workflow, 'configure', 'Resolve inputs');

		expect(resolve.includes(condition)).toBe(true);
	});
});

describe('pinned Nix client', () => {
	it('installs one Nix version everywhere it installs Nix', async () => {
		const [workflows, action, versions, dockerfile] = await Promise.all([
			Promise.all(
				[
					ciWorkflow,
					publishWorkflow,
					releaseCacheWorkflow,
					releaseWorkflow
				].map((file) => loadWorkflow(file))
			),
			readFile(prepareAction, 'utf8'),
			readFile(
				new URL('../actions/install-nix/versions.env', import.meta.url),
				'utf8'
			),
			readFile(remoteStoreDockerfile, 'utf8')
		]);
		const installs = workflows.flatMap((workflow) =>
			stepsUsing(workflow, nixInstaller).map(({ step }) => step.with)
		);
		const digest: unknown = expect.stringMatching(/^[0-9a-f]{64}$/u);

		expect({
			installs,
			prepareInstalls: action.includes(`uses: ${nixInstaller}`),
			versions: Object.fromEntries(
				versions
					.split('\n')
					.filter(Boolean)
					.map((line) => [
						line.slice(0, line.indexOf('=')),
						line.slice(line.indexOf('=') + 1)
					])
			),
			otherInstallers: workflows.flatMap((workflow) =>
				allSteps(workflow)
					.map(({ step }) => step.uses)
					.filter(
						(uses) =>
							uses !== undefined &&
							(uses.includes('nix-installer-action') ||
								uses.includes('nix-quick-install-action'))
					)
			),
			// The e2e daemon image is the matching release of the same series.
			remoteDaemon: dockerfile.includes('FROM nixos/nix:2.34.8@sha256:')
		}).toStrictEqual({
			installs: Array.from({ length: 14 }),
			prepareInstalls: true,
			versions: {
				nix_version: nixClientVersion,
				archive_release: 'v35',
				sha256_x86_64_linux: digest,
				sha256_aarch64_linux: digest,
				sha256_aarch64_darwin: digest
			},
			otherInstallers: [],
			remoteDaemon: true
		});
	});
});

describe('release cache publication', () => {
	it('publishes a release binary for every supported Nix system', async () => {
		const workflow = await loadWorkflow(releaseCacheWorkflow);
		const publish = workflow.jobs.publish;

		expect({
			uses: publish?.uses,
			matrix: releaseCacheMatrixSchema.parse(publish?.strategy?.matrix).include,
			with: publish?.with,
			failFast: publish?.strategy?.['fail-fast'],
			// A failed platform must fail the release rather than pass quietly.
			tolerance: publish?.['continue-on-error'],
			flakehubNeedsPublish: jobNeeds(workflow, 'flakehub')
		}).toStrictEqual({
			uses: 'underwhelmingperformance/cupboard/.github/workflows/cupboard-publish.yml@main',
			matrix: nixSystemRunners,
			with: {
				'runs-on': '${{ matrix.runner }}',
				url: 'https://cupboard.supply/t/cupboard',
				build: 'rebuild',
				cache: 'releases',
				'trusted-public-key':
					'cupboard-1:tiaTSFvY6LqLUwbjsNcig64LnxZ+T5EQgW5Cr4XjXqU=',
				root: 'github:${{ github.repository }}/${{ github.event.release.tag_name }}'
			},
			failFast: false,
			tolerance: undefined,
			flakehubNeedsPublish: ['publish']
		});
	});
});

describe('binary release', () => {
	it('checks the entered version before any platform builds begin', async () => {
		const workflow = await loadWorkflow(releaseWorkflow);
		const validate = workflow.jobs.validate;
		const steps = validate?.steps ?? [];
		expect({
			versionEnvironment: steps[0]?.env,
			validatesCanonicalVersion:
				steps[0]?.run?.includes(
					String.raw`^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`
				) ?? false,
			preparationSteps: steps.filter((step) =>
				step.run?.includes('check-preparation')
			),
			draftCheckout: stepsUsing(workflow, checkoutAction)
				.filter(({ job }) => job === 'draft')
				.map(({ step }) => step.with),
			buildNeeds: jobNeeds(workflow, 'build')
		}).toStrictEqual({
			versionEnvironment: { INPUT_VERSION: '${{ inputs.version }}' },
			validatesCanonicalVersion: true,
			preparationSteps: [],
			draftCheckout: [{ 'persist-credentials': false, 'fetch-depth': 0 }],
			buildNeeds: ['validate']
		});
	});

	it('builds a release binary on the runner for every supported Nix system', async () => {
		const workflow = await loadWorkflow(releaseWorkflow);
		const build = workflow.jobs.build;

		expect({
			matrix: releaseBinaryMatrixSchema.parse(build?.strategy?.matrix).include,
			failFast: build?.strategy?.['fail-fast']
		}).toStrictEqual({
			matrix: nixSystemRunners.map(({ system, runner }) => ({
				runner,
				...releaseAssetBySystem[system]
			})),
			failFast: false
		});
	});
});

describe('repository cache publishing', () => {
	it.each([
		{ workflow: cachePublishWorkflow, jobs: ['publish-pr', 'publish-main'] },
		{ workflow: releaseCacheWorkflow, jobs: ['publish'] }
	])(
		'requests fresh build evidence from $workflow',
		async ({ workflow, jobs }) => {
			const definition = await loadWorkflow(workflow);
			expect(
				jobs.map((job) => ({ job, build: definition.jobs[job]?.with?.build }))
			).toStrictEqual(jobs.map((job) => ({ job, build: 'rebuild' })));
		}
	);

	it('resolves the CLI from the called workflow revision and pins the public key', async () => {
		const workflow = await loadWorkflow(cachePublishWorkflow);
		const jobs = Object.values(workflow.jobs);

		expect({
			versions: jobs.map((job) => job.with?.['cupboard-version']),
			trustedPublicKeys: jobs.map((job) => job.with?.['trusted-public-key']),
			workflows: jobs.map((job) => job.uses)
		}).toStrictEqual({
			versions: [undefined, undefined],
			trustedPublicKeys: Array.from(
				{ length: jobs.length },
				() => 'cupboard-1:tiaTSFvY6LqLUwbjsNcig64LnxZ+T5EQgW5Cr4XjXqU='
			),
			workflows: Array.from(
				{ length: jobs.length },
				() =>
					'underwhelmingperformance/cupboard/.github/workflows/cupboard-publish.yml@main'
			)
		});
	});
});

const execFileAsync = promisify(execFile);

interface SimplePublicationEvent {
	readonly eventName?: string;
	readonly action?: string;
	readonly merged?: boolean;
	readonly headRepositoryId?: string;
	readonly managed?: boolean;
	readonly publish?: string;
	readonly cache?: string;
	readonly onOutput?: (stdout: string) => void;
}

async function resolveSimplePublicationEvent(
	event: SimplePublicationEvent
): Promise<Record<string, string>> {
	const workflow = await loadWorkflow(publishWorkflow);
	const script = shellOf(workflow, 'configure', 'Resolve cache operation');

	const directory = await mkdtemp(
		path.join(tmpdir(), 'cupboard-cache-operation-')
	);
	const output = path.join(directory, 'output');

	try {
		const { stdout } = await execFileAsync('bash', ['-c', script], {
			env: {
				...process.env,
				EVENT_NAME: event.eventName ?? 'pull_request',
				EVENT_ACTION: event.action ?? 'opened',
				MERGED: String(event.merged ?? false),
				REPOSITORY_ID: '1234',
				HEAD_REPOSITORY_ID: event.headRepositoryId ?? '1234',
				MANAGE_PR_CACHE: String(event.managed ?? true),
				PUBLISH:
					event.publish ??
					String(workflow.on.workflow_call?.inputs.publish?.default),
				CACHE: event.cache ?? 'pr-7',
				GITHUB_OUTPUT: output
			}
		});
		event.onOutput?.(stdout);
		const written = await readFile(output, 'utf8');

		return Object.fromEntries(
			written
				.trimEnd()
				.split('\n')
				.map((line) => {
					const separator = line.indexOf('=');
					return [line.slice(0, separator), line.slice(separator + 1)];
				})
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

describe('simple publication cache lifecycle', () => {
	it.each([
		{ event: {}, operation: 'publish' },
		{ event: { action: 'synchronize' }, operation: 'publish' },
		{ event: { action: 'reopened' }, operation: 'publish' },
		{ event: { publish: 'none', cache: '' }, operation: 'publish' },
		{ event: { action: 'closed' }, operation: 'close' },
		{ event: { action: 'closed', merged: true }, operation: 'close' },
		{ event: { action: 'closed', managed: false }, operation: 'skip' },
		{
			event: { action: 'closed', publish: 'none' as const, cache: '' },
			operation: 'skip'
		},
		{ event: { headRepositoryId: '5678' }, operation: 'skip' },
		{
			event: { action: 'closed', headRepositoryId: '5678' },
			operation: 'skip'
		},
		{ event: { eventName: 'push' }, operation: 'publish' },
		{ event: { eventName: 'release' }, operation: 'publish' }
	])('selects $operation for $event', async ({ event, operation }) => {
		expect(await resolveSimplePublicationEvent(event)).toStrictEqual({
			operation
		});
	});

	it.each([
		{ event: {}, log: 'Cache operation: publish\n' },
		{ event: { action: 'closed' }, log: 'Cache operation: close\n' },
		{
			event: { action: 'closed', managed: false },
			log: 'Cache operation: skip, because the pull request is closed\n'
		},
		{
			event: { headRepositoryId: '5678' },
			log: 'Cache operation: skip, because the pull request comes from a fork\n'
		}
	])(
		'prints the operation that it selects for $event',
		async ({ event, log }) => {
			let printed = '';

			await resolveSimplePublicationEvent({
				...event,
				onOutput: (stdout) => {
					printed = stdout;
				}
			});

			expect(printed).toBe(log);
		}
	);

	it.each(['nnoe', 'wrong', ''])(
		'rejects publication mode %j before closed-request closure',
		async (publish) => {
			await expect(
				resolveSimplePublicationEvent({ action: 'closed', publish })
			).rejects.toMatchObject({
				code: 2,
				stderr: '::error::publish must be none, outputs, built, or closure\n'
			});
		}
	);

	it.each(['opened', 'reopened', 'closed'])(
		'rejects managed-cache event %s without a named cache before setup',
		async (action) => {
			await expect(
				resolveSimplePublicationEvent({ action, cache: '' })
			).rejects.toMatchObject({
				code: 2,
				stderr: '::error::manage-pr-cache requires a named cache input\n'
			});
		}
	);

	it('validates publication choices before authenticated release lookup', async () => {
		const workflow = await loadWorkflow(publishWorkflow);
		expect({
			configuration: workflow.jobs.configure?.steps.map(
				(step) => step.name ?? step.uses
			),
			validationCondition: workflow.jobs.configure?.steps.find(
				(step) => step.name === 'Validate publication options'
			)?.if,
			resolutionCondition: workflow.jobs.configure?.steps.find(
				(step) => step.uses === cupboardAction('resolve-cupboard')
			)?.if
		}).toStrictEqual({
			configuration: [
				cloudGuardStep,
				'Resolve cache operation',
				'Validate publication options',
				cupboardAction('resolve-cupboard')
			],
			validationCondition: "steps.operation.outputs.operation == 'publish'",
			resolutionCondition: "steps.operation.outputs.operation != 'skip'"
		});
	});

	it.each([
		{ command: 'close', audience: '', status: 0, audienceArguments: [] },
		{ command: 'reopen', audience: '', status: 0, audienceArguments: [] },
		{
			command: 'reopen',
			audience: 'cupboard-ci-client',
			status: 75,
			audienceArguments: ['--audience', 'cupboard-ci-client']
		},
		{
			command: 'close',
			audience: 'cupboard-ci-client',
			status: 75,
			audienceArguments: ['--audience', 'cupboard-ci-client']
		}
	])(
		'passes $command authority and preserves child status $status',
		async ({ command, audience, status, audienceArguments }) => {
			const workflow = await loadWorkflow(publishWorkflow);
			const script = shellOf(
				workflow,
				command === 'close' ? 'close-cache' : 'publish',
				command === 'close' ? 'Close the cache' : 'Reopen the cache'
			);
			const directory = await mkdtemp(
				path.join(tmpdir(), 'cupboard-cache-closure-')
			);
			const binary = path.join(directory, 'cupboard');
			const argumentsFile = path.join(directory, 'arguments');

			try {
				await writeFile(
					binary,
					'#!/usr/bin/env bash\nprintf "%s\\n" "$@" > "$ARGUMENT_FILE"\nexit "$CHILD_STATUS"\n',
					{ mode: 0o700 }
				);
				let actualStatus = 0;
				try {
					await execFileAsync('bash', ['-c', script], {
						env: {
							...process.env,
							AUDIENCE: audience,
							CUPBOARD_PATH: binary,
							URL: 'https://cupboard.example.workers.dev/t/acme',
							CACHE: 'pr-7',
							ARGUMENT_FILE: argumentsFile,
							CHILD_STATUS: String(status)
						}
					});
				} catch (error) {
					if (
						!(error instanceof Error) ||
						!('code' in error) ||
						typeof error.code !== 'number'
					) {
						throw error;
					}
					actualStatus = error.code;
				}
				const recordedArguments = await readFile(argumentsFile, 'utf8');

				expect({
					status: actualStatus,
					arguments: recordedArguments.trimEnd().split('\n')
				}).toStrictEqual({
					status,
					arguments: [
						'cache',
						command,
						'https://cupboard.example.workers.dev/t/acme',
						'pr-7',
						'--github-oidc',
						...audienceArguments
					]
				});
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		}
	);

	it('provisions before reopening and building the PR cache', async () => {
		const workflow = await loadWorkflow(publishWorkflow);
		const steps = workflow.jobs.publish?.steps ?? [];
		const lifecycleSteps = steps.filter(
			(step) =>
				step.uses === cupboardAction('setup') ||
				step.name === 'Reopen the cache' ||
				step.uses === cupboardAction('build-paths')
		);
		expect(
			lifecycleSteps.map((step) => ({
				step: step.name ?? step.uses,
				condition: step.if,
				provision: step.with?.['provision-cache'],
				env: step.env
			}))
		).toStrictEqual([
			{
				step: cupboardAction('setup'),
				condition: undefined,
				provision:
					"${{ inputs.manage-pr-cache && github.event_name == 'pull_request' && inputs.publish != 'none' && inputs.cache || '' }}",
				env: undefined
			},
			{
				step: 'Reopen the cache',
				condition:
					"${{ inputs.manage-pr-cache && inputs.publish != 'none' && github.event_name == 'pull_request' && github.event.action == 'reopened' }}",
				provision: undefined,
				env: {
					AUDIENCE: '${{ steps.setup.outputs.read-session-audience }}',
					CUPBOARD_PATH: '${{ steps.setup.outputs.cupboard-path }}',
					URL: '${{ inputs.url }}',
					CACHE: '${{ inputs.cache }}'
				}
			},
			{
				step: cupboardAction('build-paths'),
				condition: undefined,
				provision: undefined,
				env: undefined
			}
		]);
	});

	it('separates publication from OIDC closure and enables the caller close event', async () => {
		const workflow = await loadWorkflow(publishWorkflow);
		const caller = await loadWorkflow(cachePublishWorkflow);
		expect({
			lifecycleInput: workflow.on.workflow_call?.inputs['manage-pr-cache'],
			publication: {
				needs: jobNeeds(workflow, 'publish'),
				if: workflow.jobs.publish?.if
			},
			closure: {
				needs: jobNeeds(workflow, 'close-cache'),
				if: workflow.jobs['close-cache']?.if,
				permissions: workflow.jobs['close-cache']?.permissions,
				setup: workflow.jobs['close-cache']?.steps.find(
					(step) => step.uses === cupboardAction('setup')
				)?.with,
				buildActions: workflow.jobs['close-cache']?.steps.filter(
					(step) => step.uses === cupboardAction('build-paths')
				)
			},
			callerLifecycle: caller.jobs['publish-pr']?.with?.['manage-pr-cache'],
			callerEvents: caller.on.pull_request,
			callerGuard: caller.jobs['publish-pr']?.if
		}).toStrictEqual({
			lifecycleInput: {
				description:
					"Create the named cache for pull requests from this repository, reopen it when the pull request reopens, and close it through its configured grace when the pull request closes. Requires cache. Closed pull requests skip publication. Each job also reads the tenant's default cache. With `publish: outputs` or `publish: built`, a pull-request run leaves the paths that the default cache serves out of the named cache, so consumers must configure both caches. When the default cache is private and the named cache is public, the run publishes complete contents to the named cache.",
				required: false,
				type: 'boolean',
				default: false
			},
			publication: {
				needs: ['configure'],
				if: "needs.configure.outputs.operation == 'publish'"
			},
			closure: {
				needs: ['configure'],
				if: "needs.configure.outputs.operation == 'close'",
				permissions: {
					attestations: 'read',
					contents: 'read',
					'id-token': 'write'
				},
				setup: {
					cupboard: '${{ needs.configure.outputs.cupboard }}',
					'checkout-dir': '${{ github.workspace }}/.cupboard-workflow',
					audience: '${{ inputs.audience }}'
				},
				buildActions: []
			},
			callerLifecycle: true,
			callerEvents: { types: ['opened', 'synchronize', 'reopened', 'closed'] },
			callerGuard:
				"github.event_name == 'pull_request' && github.event.pull_request.head.repo.id == github.repository_id"
		});
	});
});

async function resolvePublicationEvent(event: {
	readonly action: string;
	readonly merged: boolean;
	readonly eventName?: string;
	readonly preset?: string;
	readonly cache?: string;
	readonly cacheAccessMode?: string;
	readonly reuseView?: string;
	readonly publish?: 'none' | 'outputs' | 'built' | 'closure';
	readonly mergedPullRequest?: string;
	readonly push?: boolean;
	readonly onOutput?: (stdout: string) => void;
}): Promise<Record<string, string>> {
	const workflow = await loadWorkflow(flakeWorkflow);
	const step = workflow.jobs.configure?.steps.find(
		(candidate) => candidate.name === 'Resolve inputs'
	);

	if (step === undefined) {
		throw new Error('The publication workflow has no input-resolution step');
	}
	const script = shellOf(workflow, 'configure', 'Resolve inputs');
	const directory = await mkdtemp(
		path.join(tmpdir(), 'cupboard-publication-event-')
	);
	const output = path.join(directory, 'output');

	try {
		const { stdout } = await execFileAsync('bash', ['-c', script], {
			env: {
				...Object.fromEntries(
					Object.keys(step.env ?? {}).map((key) => [key, ''])
				),
				URL: 'https://cupboard.example.workers.dev/t/acme',
				PRESET: event.preset ?? 'pull-request-and-branch',
				CACHE: event.cache ?? '',
				CACHE_ACCESS_MODE: event.cacheAccessMode ?? '',
				REUSE_VIEW: event.reuseView ?? '',
				ROOT_PREFIX: event.preset === '' ? 'release' : '',
				BUILD: 'missing',
				SUBSTITUTER: 'copy',
				PUBLISH:
					event.publish ??
					String(workflow.on.workflow_call?.inputs.publish?.default),
				PUSH: String(event.push ?? true),
				ATTEST: 'true',
				PERMANENT: 'false',
				EVENT_NAME: event.eventName ?? 'pull_request',
				EVENT_ACTION: event.action,
				MERGED: String(event.merged),
				PR_NUMBER: '7',
				REPOSITORY: 'acme/infra',
				REPOSITORY_ID: '1234',
				HEAD_REPOSITORY_ID: '1234',
				MERGED_PULL_REQUEST: event.mergedPullRequest ?? '',
				REF:
					event.merged ||
					(event.eventName !== undefined && event.eventName !== 'pull_request')
						? 'refs/heads/main'
						: 'refs/pull/7/merge',
				BRANCH: 'main',
				GITHUB_OUTPUT: output
			}
		});
		event.onOutput?.(stdout);
		const written = await readFile(output, 'utf8');

		return Object.fromEntries(
			written
				.trimEnd()
				.split('\n')
				.map((line) => {
					const separator = line.indexOf('=');

					return [line.slice(0, separator), line.slice(separator + 1)];
				})
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

describe('pull-request cache lifecycle', () => {
	it.each(
		['pull_request', 'push', 'workflow_dispatch', 'schedule'].flatMap(
			(eventName) =>
				['public', 'private'].map((cacheAccessMode) => ({
					eventName,
					cacheAccessMode
				}))
		)
	)(
		'checks explicit cache access on $eventName: $cacheAccessMode',
		async ({ eventName, cacheAccessMode }) => {
			expect(
				await resolvePublicationEvent({
					action: 'opened',
					merged: false,
					eventName,
					preset: '',
					cache: 'release',
					cacheAccessMode
				})
			).toStrictEqual({
				publish: 'built',
				cache: 'release',
				'cache-access-mode': cacheAccessMode,
				'root-prefix': 'release',
				ttl: '',
				permanent: 'false',
				'reuse-view': '',
				'reference-source': '',
				'base-cache': '',
				'provision-cache': '',
				'provision-cache-ttl': '',
				'provision-cache-idle-close': ''
			});
		}
	);

	it.each([
		{
			eventName: 'pull_request',
			publish: 'outputs',
			access: 'private',
			cache: 'gh-1234-pr-7',
			root: 'github:acme/infra/pr-7',
			ttl: '14d',
			idleClose: '14d',
			permanent: 'false',
			view: ''
		},
		{
			eventName: 'pull_request',
			publish: 'none',
			access: '',
			cache: '',
			root: 'github:acme/infra/pr-7',
			ttl: '14d',
			idleClose: '',
			permanent: 'false',
			view: ''
		},
		...['push', 'workflow_dispatch', 'schedule'].flatMap((eventName) =>
			(['outputs', 'none'] as const).map((publish) => ({
				eventName,
				publish,
				access: '',
				cache: '',
				root: 'github:acme/infra/main',
				ttl: '',
				idleClose: '',
				permanent: 'true',
				view: ''
			}))
		)
	] as const)(
		'keeps preset access selection scoped to the PR cache: %j',
		async (selection) => {
			expect(
				await resolvePublicationEvent({
					action: 'opened',
					merged: false,
					eventName: selection.eventName,
					publish: selection.publish,
					cacheAccessMode: 'private'
				})
			).toStrictEqual({
				publish: selection.publish,
				cache: selection.cache,
				'cache-access-mode': selection.access,
				'root-prefix': selection.root,
				ttl: selection.ttl,
				permanent: selection.permanent,
				'reuse-view': selection.view,
				'reference-source':
					selection.eventName === 'pull_request'
						? 'https://cupboard.example.workers.dev/t/acme'
						: '',
				'base-cache':
					selection.eventName === 'pull_request' && selection.publish !== 'none'
						? 'https://cupboard.example.workers.dev/t/acme'
						: '',
				'provision-cache': selection.cache,
				'provision-cache-ttl': selection.ttl,
				'provision-cache-idle-close': selection.idleClose
			});
		}
	);

	it('drops a reuse view on a pull-request run without printing anything', async () => {
		let diagnostics: string | undefined;
		const outputs = await resolvePublicationEvent({
			action: 'opened',
			merged: false,
			reuseView: 'pull-requests-1234',
			onOutput: (stdout) => {
				diagnostics = stdout;
			}
		});

		expect({ reuseView: outputs['reuse-view'], diagnostics }).toStrictEqual({
			reuseView: '',
			diagnostics: ''
		});
	});

	it.each([{ publish: 'none' as const }, { push: false }])(
		'uses the default cache without provisioning for read-only input %s',
		async (selection) => {
			expect(
				await resolvePublicationEvent({
					action: 'closed',
					merged: false,
					...selection
				})
			).toStrictEqual({
				publish: 'none',
				cache: '',
				'cache-access-mode': '',
				'root-prefix': 'github:acme/infra/pr-7',
				ttl: '14d',
				permanent: 'false',
				'reuse-view': '',
				'reference-source': 'https://cupboard.example.workers.dev/t/acme',
				'base-cache': '',
				'provision-cache': '',
				'provision-cache-ttl': '14d',
				'provision-cache-idle-close': ''
			});
		}
	);

	it.each([
		{ action: 'opened', merged: false },
		{ action: 'closed', merged: false },
		{ action: 'closed', merged: true }
	])(
		'resolves a $action pull request with merged=$merged',
		async ({ action, merged }) => {
			expect(await resolvePublicationEvent({ action, merged })).toStrictEqual({
				publish: 'built',
				cache: 'gh-1234-pr-7',
				'cache-access-mode': '',
				'root-prefix': 'github:acme/infra/pr-7',
				ttl: '14d',
				permanent: 'false',
				'reuse-view': '',
				'reference-source': 'https://cupboard.example.workers.dev/t/acme',
				'base-cache': 'https://cupboard.example.workers.dev/t/acme',
				'provision-cache': 'gh-1234-pr-7',
				'provision-cache-ttl': '14d',
				'provision-cache-idle-close': '14d'
			});
		}
	);

	it('keeps closed events out of planning', async () => {
		const workflow = await loadWorkflow(flakeWorkflow);
		expect({
			merged: workflow.jobs.configure?.steps.find(
				(step) => step.name === 'Resolve inputs'
			)?.env?.MERGED,
			planCondition: workflow.jobs.plan?.if
		}).toStrictEqual({
			merged: '${{ github.event.pull_request.merged }}',
			planCondition:
				"github.event_name != 'pull_request' || github.event.action != 'closed'"
		});
	});
});

it.each([{ expected: '' }, { expected: 'custom-audience' }])(
	'passes the setup audience to native evaluation: $expected',
	async ({ expected }) => {
		const workflow = await loadWorkflow(flakeWorkflow);
		const evaluate = workflow.jobs.plan?.steps.find(
			(step) => step.name === 'Evaluate target manifest'
		);
		if (evaluate?.uses !== cupboardAction('evaluate-targets')) {
			throw new Error('The flake workflow must have a native evaluation step');
		}
		const setup = workflow.jobs.plan?.steps.find((step) => step.id === 'setup');
		const directory = await mkdtemp(
			path.join(tmpdir(), 'cupboard-workflow-audience-')
		);
		const binary = path.join(directory, 'cupboard');
		const capture = path.join(directory, 'arguments.json');
		try {
			await writeFile(
				binary,
				`#!${process.execPath}\nrequire('node:fs').writeFileSync(process.env.ARGUMENTS_FILE, JSON.stringify(process.argv.slice(2))); process.stdout.write('[{"attr":".#package","system":"x86_64-linux","os":"ubuntu-latest","rootSuffix":"/package/"}]');\n`,
				{ mode: 0o700 }
			);
			await nativeEvaluationMain(
				{
					...process.env,
					INPUT_TARGETS: '.#targets',
					INPUT_PUBLISH: 'outputs',
					'INPUT_CUPBOARD-PATH': binary,
					'INPUT_READ-SESSION-TARGET':
						'https://cache.example.test/t/acme/cache/builds',
					INPUT_AUDIENCE: expected,
					'INPUT_READ-SESSION-CACHES':
						'["https://cache.example.test/t/acme/cache/extra"]',
					'INPUT_READ-SESSION-VIEW': 'prior',
					ARGUMENTS_FILE: capture,
					GITHUB_OUTPUT: path.join(directory, 'output')
				},
				{ dependencies: { workerPath: path.join(directory, 'worker.cjs') } }
			);
			const evaluationArguments: unknown = JSON.parse(
				await readFile(capture, 'utf8')
			);
			expect({
				setupAudience: setup?.with?.audience,
				evaluationArguments
			}).toStrictEqual({
				setupAudience: '${{ inputs.audience }}',
				evaluationArguments: [
					'run',
					'https://cache.example.test/t/acme/cache/builds',
					'--github-oidc',
					...(expected === '' ? [] : ['--audience', expected]),
					'--read-cache',
					'https://cache.example.test/t/acme/cache/extra',
					'--reuse-view',
					'prior',
					'--',
					process.execPath,
					path.join(directory, 'worker.cjs')
				]
			});
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}
);

it.each([flakeWorkflow, publishWorkflow])(
	'passes setup audience output to all downstream calls in %s',
	async (file) => {
		const workflow = await loadWorkflow(file);
		const bindings = Object.entries(workflow.jobs).flatMap(
			([job, definition]) =>
				definition.steps
					.filter(
						(step) =>
							step.uses?.startsWith(cupboardActionPrefix) === true &&
							step.with?.audience !== undefined
					)
					.map((step) => ({
						job,
						action: step.uses,
						audience: step.with?.audience,
						setup: definition.steps.find(
							(candidate) => candidate.id === 'setup'
						)?.uses
					}))
		);
		expect(bindings).toStrictEqual(
			bindings.map((binding) => ({
				...binding,
				audience:
					binding.action === cupboardAction('setup')
						? '${{ inputs.audience }}'
						: '${{ steps.setup.outputs.read-session-audience }}',
				setup: cupboardAction('setup')
			}))
		);
	}
);

it.each([
	{ publish: 'none', baseCache: '' },
	{
		publish: 'outputs',
		baseCache: 'https://cupboard.example.workers.dev/t/acme'
	},
	{
		publish: 'built',
		baseCache: 'https://cupboard.example.workers.dev/t/acme'
	},
	{ publish: 'closure', baseCache: '' }
] as const)(
	'selects the base cache $baseCache for a PR run with publish=$publish',
	async ({ publish, baseCache }) => {
		const outputs = await resolvePublicationEvent({
			action: 'opened',
			merged: false,
			publish
		});

		expect(outputs['base-cache']).toBe(baseCache);
	}
);

it('copies a merged pull request into the default cache without a base cache', async () => {
	const outputs = await resolvePublicationEvent({
		action: 'opened',
		merged: false,
		eventName: 'push',
		mergedPullRequest: '7'
	});

	expect({
		cache: outputs.cache,
		referenceSource: outputs['reference-source'],
		baseCache: outputs['base-cache']
	}).toStrictEqual({
		cache: '',
		referenceSource:
			'https://cupboard.example.workers.dev/t/acme/cache/gh-1234-pr-7',
		baseCache: ''
	});
});

it('uses the default cache as the PR reference source and does not reuse PR outputs on branch runs', async () => {
	const pr = await resolvePublicationEvent({ action: 'opened', merged: false });
	const branch = await resolvePublicationEvent({
		action: 'opened',
		merged: false,
		eventName: 'push'
	});
	expect({
		pr: pr['reference-source'],
		branch: branch['reference-source'],
		view: branch['reuse-view']
	}).toStrictEqual({
		pr: 'https://cupboard.example.workers.dev/t/acme',
		branch: '',
		view: ''
	});
});

it.each<{
	kind: string;
	patches: readonly Record<string, unknown>[];
	expected: string;
	isApiFailure?: boolean;
	hasInvalidResponse?: boolean;
}>([
	{ kind: 'matching merged PR', patches: [{}], expected: '7' },
	{ kind: 'API failure', patches: [], expected: '', isApiFailure: true },
	{
		kind: 'invalid API response',
		patches: [],
		expected: '',
		hasInvalidResponse: true
	},
	{ kind: 'duplicate pagination results', patches: [{}, {}], expected: '7' },
	{ kind: 'direct branch push', patches: [], expected: '' },
	{ kind: 'unmerged PR', patches: [{ merged_at: undefined }], expected: '' },
	{
		kind: 'different commit',
		patches: [{ merge_commit_sha: 'other' }],
		expected: ''
	},
	{
		kind: 'fork PR',
		patches: [{ head: { repo: { id: 9999 } } }],
		expected: ''
	},
	{
		kind: 'different base branch',
		patches: [{ base: { repo: { id: 1234 }, ref: 'other' } }],
		expected: ''
	},
	{ kind: 'ambiguous merged PRs', patches: [{}, { number: 8 }], expected: '' }
])(
	'uses only the merged PR cache for $kind',
	async ({ patches, expected, isApiFailure = false, hasInvalidResponse }) => {
		const workflow = await loadWorkflow(
			new URL(
				'../.github/workflows/cupboard-flake-publish-trusted.yml',
				import.meta.url
			)
		);
		const lookup = shellOf(
			workflow,
			'lookup',
			'Resolve the merged pull request'
		);
		const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-merged-pr-'));
		const output = path.join(directory, 'output');
		try {
			await writeFile(
				path.join(directory, 'gh'),
				`#!/bin/sh\nif [ "$API_FAILURE" = true ]; then exit 1; fi\nprintf '%s' "$PULLS"\n`,
				{ mode: 0o755 }
			);
			await execFileAsync('bash', ['-c', lookup], {
				env: {
					...process.env,
					PATH: `${directory}:${process.env.PATH ?? ''}`,
					PRESET: 'pull-request-and-branch',
					EVENT_NAME: 'push',
					REF: 'refs/heads/main',
					BRANCH: 'main',
					REPOSITORY: 'acme/infra',
					REPOSITORY_ID: '1234',
					SHA: 'matching',
					GITHUB_OUTPUT: output,
					API_FAILURE: String(isApiFailure),
					PULLS:
						hasInvalidResponse === true
							? 'invalid'
							: JSON.stringify([
									patches.map((patch) => ({
										number: 7,
										merged_at: '2026-10-09',
										merge_commit_sha: 'matching',
										head: { repo: { id: 1234 } },
										base: { repo: { id: 1234 }, ref: 'main' },
										...patch
									}))
								])
				}
			});
			expect(await readFile(output, 'utf8')).toBe(`pull-request=${expected}\n`);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}
);

it('restricts pull request lookup permission to callers of the trusted wrapper', async () => {
	const normal = await loadWorkflow(flakeWorkflow);
	const trusted = await loadWorkflow(
		new URL(
			'../.github/workflows/cupboard-flake-publish-trusted.yml',
			import.meta.url
		)
	);
	expect({
		normal: normal.jobs.configure?.permissions,
		lookup: trusted.jobs.lookup?.permissions
	}).toStrictEqual({
		normal: { contents: 'read' },
		lookup: { 'pull-requests': 'read' }
	});
});

it('forwards every public input and secret through the trusted wrapper', async () => {
	const normal = await loadWorkflow(flakeWorkflow);
	const trusted = await loadWorkflow(
		new URL(
			'../.github/workflows/cupboard-flake-publish-trusted.yml',
			import.meta.url
		)
	);
	const coreInputs = normal.on.workflow_call?.inputs ?? {};
	const { 'merged-pull-request': _resolved, ...publicInputs } = coreInputs;
	const secrets = normal.on.workflow_call?.secrets ?? {};
	expect({
		uses: trusted.jobs.publication?.uses,
		inputs: trusted.on.workflow_call?.inputs,
		secrets: trusted.on.workflow_call?.secrets,
		forwarding: trusted.jobs.publication?.with,
		secretForwarding: trusted.jobs.publication?.secrets
	}).toStrictEqual({
		uses: '$/.github/workflows/cupboard-flake-publish.yml',
		inputs: publicInputs,
		secrets,
		forwarding: {
			...Object.fromEntries(
				Object.keys(publicInputs).map((key) => [
					key,
					'${{ inputs.' + key + ' }}'
				])
			),
			'merged-pull-request': '${{ needs.lookup.outputs.pull-request }}'
		},
		secretForwarding: Object.fromEntries(
			Object.keys(secrets).map((key) => [key, '${{ secrets.' + key + ' }}'])
		)
	});
});
