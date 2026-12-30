import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { env } from 'node:process';
import { Writable } from 'node:stream';

import {
	ActivityLogReadError,
	type DaemonCommandRunner,
	Nix,
	type NixBuildMode,
	type NixBuildResult,
	type NixDaemonClientOptions,
	NixDaemonStoreClient,
	NixDaemonUnavailableError,
	type NixDerivedPathString,
	type NixValidPathInfo
} from '@cupboard/nix';
import {
	type CachedClosureSource,
	CachedClosureSourceUnavailableError
} from '@cupboard/nix/cache-metadata';
import { Derivation } from '@cupboard/nix-store/derivation';
import { NixSha256Hash } from '@cupboard/nix-store/hash';
import { NarInfo } from '@cupboard/nix-store/narinfo';
import {
	cacheNameSchema,
	type CacheScope,
	storeDirectorySchema,
	storePathBasenameSchema,
	storePathSchema,
	type StorePathString
} from '@cupboard/nix-store/scalars';
import { byCodeUnit, StorePath } from '@cupboard/nix-store/store-path';
import { canonicalHref } from '@cupboard/nix-store/url';
import { accessKeySecretSchema } from '@cupboard/protocol/access-keys';
import { buildReceiptV3Schema } from '@cupboard/protocol/build';
import {
	describeUnknownPathsRefusal,
	unknownPathsCeilingRefusalSchema
} from '@cupboard/protocol/plan';
import {
	type DependencyGraphDocument,
	dependencyGraphDocumentSchema,
	type DocumentVersions
} from '@cupboard/protocol/publish-plan';
import {
	buildSummarySchema,
	dependencyPassResultKind,
	pushSummaryResultKind
} from '@cupboard/protocol/reports';
import { rootSetMaxTargets } from '@cupboard/protocol/retention';
import { referencePublicationManifestSchema } from '@cupboard/protocol/upload';
import type {
	Reporter,
	ReporterResultEvent,
	ResultPayload
} from '@cupboard/reporter';
import {
	type ChildProcessEscalationScheduler,
	terminationGracePeriodMs
} from '@cupboard/shared/child-process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { buildProgram } from '../../../packages/cli/src/cli.ts';
import {
	type BuildInputsRecordOutcome,
	dependencyRecordPlan,
	dependencyWalk
} from '../../../packages/cli/src/plan/dependency-pass.ts';
import { FakeDaemonChild } from '../../../tests/support/fake-daemon-child.ts';
import { FakeDaemonTransport } from '../../../tests/support/fake-daemon-transport.ts';
import {
	destinationAccessKey,
	viewAccessKey
} from '../access-key.test-support.ts';
import { runCupboard } from '../cupboard-run.ts';
import {
	AccessKeyInvalidError,
	BaseCacheInvalidError,
	BuildObservationMissingError,
	BuildRebuildRemoteDispatchError,
	CliVersionError,
	CohortJsonInvalidError,
	CohortJsonSchemaError,
	CohortPlanCommandError,
	CohortPlanRefusedError,
	CohortPlanResultInvalidError,
	CohortPlanResultMissingError,
	CommandFailedError,
	CommandOutputTooLargeError,
	CupboardReportedError,
	DerivationClosureImportError,
	DiskCleanupFailedError,
	FailOnDivergenceUnsupportedError,
	InvalidMaxJobsError,
	LocalBuildExpectedPathMissingError,
	LocalBuildOutputsMissingError,
	LocalBuildOutputsOutsideCohortError,
	MissingInputError,
	PlannedTargetNotDerivationError,
	PublishRootTargetLimitError,
	RemoteBuildOutputPathUnknownError,
	RemoteBuildOutputUndeclaredError,
	RemoteCohortBuildFailedError,
	type RemoteCohortBuildFailure,
	RemoteCohortProtocolError,
	RemotePublicationTargetUnresolvedError,
	RetentionChoiceConflictError
} from '../errors.ts';
import type { Environment } from '../inputs.ts';
import type { NixCopyDependencies } from '../nix-copy.ts';
import {
	jobSummaryFile,
	recordingGithubReporter
} from '../reporter-testing.ts';

import { provenancedSubjects } from './attest.ts';
import {
	assertRootTargetLimits,
	buildAndRootNixResults,
	buildCohortAction as productionBuildCohortAction,
	type BuildCohortDependencies,
	type BuildCohortInputs,
	type BuildCohortOptions,
	buildPushCohortsFile,
	canonicalNixDerivedPath,
	type CapturedNixProcess,
	cohortBuildPushArguments,
	cohortDependencyGraph,
	cohortPublishedPaths,
	cohortPushInvocation,
	cohortReceiptPushArguments,
	dependencyPublicationSupport,
	type LocalDerivationGraph,
	materialiseDerivationGraph,
	mergedCohortPushes,
	nixBuildArguments,
	nixDerivationShowArguments,
	type NixDerivationShowDependencies,
	parseNixDerivationShow,
	type PlannedCohortPush,
	planReprobeInvocation,
	type RemoteBuildPublisher,
	type RemoteBuildSessionOptions,
	remoteBuildSetOptions,
	resolveBuildCohortInputs,
	resolveLocalDerivationGraph,
	rootGroups,
	runNixBuild,
	runNixCopy,
	runNixDerivationShow,
	runWithLocalDerivationRoots,
	withdrawFromPartition,
	type WithLocalDerivationRoots
} from './build-cohort.ts';

// The action checks the CLI's version before it runs the CLI. A test without
// its own version inspector runs against a supported release.
vi.mock('../cupboard-run.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('../cupboard-run.ts')>()),
	inspectCupboardVersion: () => Promise.resolve('v0.0.56')
}));

const appPath = '/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app';
const appQueryInstallable =
	'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv^out';
const libraryQueryInstallable =
	'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv^out';
const floatingQueryInstallable =
	'/nix/store/4123456789abcdfghijklmnpqrsvwxyz-float.drv^out';
const extraQueryInstallable =
	'/nix/store/7123456789abcdfghijklmnpqrsvwxyz-extra.drv^out';
const libraryBuiltPath = '/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib';
const floatingBuiltPath = '/nix/store/4123456789abcdfghijklmnpqrsvwxyz-float';
const floatingDevelopmentPath =
	'/nix/store/8123456789abcdfghijklmnpqrsvwxyz-float-dev';
const referencePath = '/nix/store/5123456789abcdfghijklmnpqrsvwxyz-ref';
const leftUpstreamPath = '/nix/store/6123456789abcdfghijklmnpqrsvwxyz-up';
const defaultCache: CacheScope = { kind: 'default' };
const namedCache = (value: string): CacheScope => ({
	kind: 'named',
	name: cacheNameSchema.parse(value)
});
const buildsCache = namedCache('builds');

function sourceOptions(calls: readonly (readonly string[])[]): readonly {
	readonly command: string | undefined;
	readonly baseCache: string | undefined;
	readonly referenceSource: string | undefined;
}[] {
	return calls
		.filter((call) => call[1] === 'plan' || call[1] === 'build-push')
		.map((call) => ({
			command: call[1] === 'plan' ? `plan ${call[2] ?? ''}` : call[1],
			baseCache: argumentValue(call, '--base-cache'),
			referenceSource: argumentValue(call, '--reference-source')
		}));
}

function argumentValue(
	argv: readonly string[],
	flag: string
): string | undefined {
	const index = argv.indexOf(flag);

	return index === -1 ? undefined : argv[index + 1];
}

async function readJsonFile(file: string): Promise<unknown> {
	return JSON.parse(await readFile(file, 'utf8'));
}

async function readPathManifest(file: string): Promise<readonly string[]> {
	const contents = await readFile(file, 'utf8');
	return contents.trim().split('\n').filter(Boolean);
}

function evaluatedDerivations(
	installables: readonly string[]
): readonly ReturnType<typeof storePathSchema.parse>[] {
	return installables.map((installable) =>
		storePathSchema.parse(
			installable.includes('.app')
				? '/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv'
				: installable.includes('.lib') || installable.includes('.multi')
					? '/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv'
					: '/nix/store/4123456789abcdfghijklmnpqrsvwxyz-float.drv'
		)
	);
}

const withoutLocalDerivationRoots: WithLocalDerivationRoots = (
	_derivations,
	use
) => use();

function buildCohortAction(
	options: BuildCohortOptions,
	injected: {
		environment?: Environment;
		dependencies?: BuildCohortDependencies;
	} = {}
): Promise<void> {
	const environment = injected.environment ?? env;
	const dependencies = injected.dependencies ?? {};
	return productionBuildCohortAction(options, {
		environment,
		dependencies: {
			runNixDerivationShow: (installables) =>
				Promise.resolve(evaluatedDerivations(installables)),
			materialiseDerivationGraph: () => Promise.resolve(),
			resolveLocalDerivationGraph: (derivations) =>
				Promise.resolve({
					closure: derivations,
					floatingOutputs: [],
					substitutableDerivations: [],
					outputs: []
				}),
			withLocalDerivationRoots: withoutLocalDerivationRoots,
			...dependencies
		}
	});
}

function derivedPath(value: string): NixDerivedPathString {
	const selection = value.indexOf('^');

	if (selection === -1) {
		return storePathSchema.parse(value);
	}

	const storePath = storePathSchema.parse(value.slice(0, selection));

	return `${storePath}^${value.slice(selection + 1)}`;
}

function remoteResult(
	kind: 'built' | 'substituted' | 'already-valid',
	target = libraryQueryInstallable,
	output = libraryBuiltPath
): NixBuildResult {
	return {
		...(kind === 'built' && { execution: 'local' as const }),
		target: derivedPath(target),
		outcome: {
			kind,
			outputs: { out: storePathSchema.parse(output) }
		},
		timesBuilt: kind === 'built' ? 1 : 0,
		nonDeterministic: false,
		startTime: 1,
		stopTime: 2
	};
}

function remoteFailure(
	target = libraryQueryInstallable,
	kind: 'permanent-failure' | 'dependency-failed' = 'permanent-failure'
): NixBuildResult {
	return {
		target: derivedPath(target),
		outcome: { kind, message: `could not build ${target}` },
		timesBuilt: 0,
		nonDeterministic: false,
		startTime: 1,
		stopTime: 2
	};
}

function remotePathInfo(
	storePath: string,
	references: readonly string[] = []
): NixValidPathInfo {
	return {
		storePath: storePathSchema.parse(storePath),
		narHash: NixSha256Hash.fromDigest(Buffer.alloc(32)),
		narSize: 0,
		references: references.map((reference) => storePathSchema.parse(reference)),
		signatures: [],
		ultimate: true
	};
}

function ownPathClosure(
	storePaths: readonly StorePathString[]
): Promise<readonly NixValidPathInfo[]> {
	return Promise.resolve(
		storePaths.map((storePath) => remotePathInfo(storePath))
	);
}

async function parsePushWithRealCli(
	arguments_: readonly string[]
): Promise<void> {
	const program = buildProgram();

	program.exitOverride();
	program.configureOutput({
		writeErr() {
			return;
		},
		writeOut() {
			return;
		}
	});
	const push = program.commands.find((command) => command.name() === 'push');

	if (push === undefined) {
		throw new Error('Expected the real CLI to register push');
	}

	push.action(() => {
		return;
	});
	await program.parseAsync(['node', 'cupboard', ...arguments_]);
}

function cacheNarInfo(
	storePath: StorePathString,
	references: readonly StorePathString[] = []
): string {
	return NarInfo.fromFields({
		storePath,
		url: 'nar/fixture.nar.zst',
		compression: 'zstd',
		fileHash: NixSha256Hash.fromDigest(Buffer.alloc(32, 0xaa)).toString(),
		fileSize: 1,
		narHash: NixSha256Hash.fromDigest(Buffer.alloc(32, 0xaa)).toString(),
		narSize: 1,
		references: references.map((reference) => StorePath.basename(reference)),
		sigs: []
	}).render();
}

function remoteDerivation(
	drvPath: string,
	inputDerivations: readonly (
		string | readonly [string, readonly string[]]
	)[] = [],
	declaredOutputs?: readonly (readonly [string, string])[]
): string {
	const outputs =
		declaredOutputs ??
		(drvPath.includes('-float.drv')
			? [
					['out', floatingBuiltPath],
					['dev', floatingDevelopmentPath]
				]
			: [['out', drvPath.includes('-app.drv') ? appPath : libraryBuiltPath]]);

	const inputs = inputDerivations
		.map((input) => {
			const [path, outputNames] =
				typeof input === 'string' ? [input, ['out']] : input;

			return `("${path}",[${outputNames.map((name) => `"${name}"`).join(',')}])`;
		})
		.join(',');

	return `Derive([${outputs.map(([name, output]) => `("${name}","${output}","","")`).join(',')}],[${inputs}],[],"x86_64-linux","/bin/sh",[],[])`;
}

function cohortObject(
	overrides: Record<string, unknown> = {}
): Record<string, unknown> {
	return {
		key: 'cohort-x86_64-linux-ubuntu-latest-remote-abc123',
		attrs: [
			'.#packages.x86_64-linux.app',
			'.#packages.x86_64-linux.lib',
			'.#packages.x86_64-linux.floating'
		],
		installables: [
			'.#packages.x86_64-linux.app^out',
			'.#packages.x86_64-linux.lib^out',
			'.#packages.x86_64-linux.floating^out'
		],
		queryInstallables: [
			appQueryInstallable,
			libraryQueryInstallable,
			undefined
		],
		expectedPaths: [appPath, undefined, undefined],
		roots: [
			'github:owner/repo/main/app',
			'github:owner/repo/main/lib',
			'github:owner/repo/main/floating'
		],
		system: 'x86_64-linux',
		os: 'ubuntu-latest',
		remote: true,
		runsOn: 'ubuntu-latest',
		...overrides
	};
}

function cohortJson(overrides: Record<string, unknown> = {}): string {
	return JSON.stringify(cohortObject(overrides));
}

function remotelyQueryableCohortJson(
	overrides: Record<string, unknown> = {}
): string {
	return cohortJson({
		queryInstallables: [
			appQueryInstallable,
			libraryQueryInstallable,
			floatingQueryInstallable
		],
		...overrides
	});
}

// Where the cohort's out-links land under a given RUNNER_TEMP: the job
// removes exactly this directory to make the built closure collectable.
function outLinkDirectory(runnerTemporary: string): string {
	return path.join(
		runnerTemporary,
		'cupboard-out-links-cohort-x86_64-linux-ubuntu-latest-remote-abc123'
	);
}

function baseOptions(): BuildCohortOptions {
	return {
		cohortJson: cohortJson(),
		url: 'https://cache.example.test/t/acme',
		cupboardPath: '/opt/cupboard/cupboard'
	};
}

const ignoredAccessKey = accessKeySecretSchema.parse(
	`cupboard_ak_00000000-0000-4000-8000-00000000000f_${'f'.repeat(64)}`
);

const credentialInputs = {
	ACCESS_KEY: destinationAccessKey,
	VIEW_ACCESS_KEY: viewAccessKey
};

const credentialSources = [
	{ source: 'the inputs', options: {}, variables: credentialInputs },
	{
		source: 'environment variables',
		options: {},
		variables: {
			CUPBOARD_ACCESS_KEY: destinationAccessKey,
			CUPBOARD_VIEW_ACCESS_KEY: viewAccessKey
		}
	},
	{
		source: 'the inputs over environment variables',
		options: {},
		variables: {
			...credentialInputs,
			CUPBOARD_ACCESS_KEY: ignoredAccessKey,
			CUPBOARD_VIEW_ACCESS_KEY: ignoredAccessKey
		}
	}
];

it.each(['outputs', 'built', 'closure'] as const)(
	'passes the %s publication scope to a local streamed build',
	(publish) => {
		const inputs = resolveBuildCohortInputs(
			{ ...baseOptions(), publish },
			{ RUNNER_TEMP: '/tmp' }
		);

		expect(cohortBuildPushArguments(inputs, '/tmp/cohorts.json')).toStrictEqual(
			[
				'--no-colour',
				'build-push',
				baseOptions().url,
				'--github-oidc',
				'--no-retain',
				'--no-reference-dependencies',
				'--cohorts-file',
				'/tmp/cohorts.json',
				'--receipt-file',
				'/tmp/cupboard-cohort-receipt.json',
				'--aggregate-receipt-v3',
				'--substituter',
				'leave',
				'--publication-scope',
				publish
			]
		);
	}
);

it.each([
	{ name: 'the job OIDC token', variables: {}, credential: ['--github-oidc'] },
	{
		name: 'an access key',
		variables: { ACCESS_KEY: destinationAccessKey },
		credential: []
	},
	{
		name: 'an inherited CUPBOARD_ACCESS_KEY',
		variables: { CUPBOARD_ACCESS_KEY: destinationAccessKey },
		credential: []
	}
])(
	'authenticates a local streamed build with $name',
	({ variables, credential }) => {
		const inputs = resolveBuildCohortInputs(baseOptions(), {
			RUNNER_TEMP: '/tmp',
			...variables
		});

		expect(cohortBuildPushArguments(inputs, '/tmp/cohorts.json')).toStrictEqual(
			[
				'--no-colour',
				'build-push',
				baseOptions().url,
				...credential,
				'--no-retain',
				'--no-reference-dependencies',
				'--cohorts-file',
				'/tmp/cohorts.json',
				'--receipt-file',
				'/tmp/cupboard-cohort-receipt.json',
				'--aggregate-receipt-v3',
				'--substituter',
				'leave'
			]
		);
	}
);

it.each([
	{ failOnDivergence: undefined, strict: [] },
	{ failOnDivergence: 'false', strict: [] },
	{ failOnDivergence: 'true', strict: ['--fail-on-divergence'] }
])(
	'passes the divergence choice $failOnDivergence to a local streamed build',
	({ failOnDivergence, strict }) => {
		const inputs = resolveBuildCohortInputs(
			{
				...baseOptions(),
				...(failOnDivergence !== undefined && { failOnDivergence })
			},
			{ RUNNER_TEMP: '/tmp' }
		);

		expect(cohortBuildPushArguments(inputs, '/tmp/cohorts.json')).toStrictEqual(
			[
				'--no-colour',
				'build-push',
				baseOptions().url,
				'--github-oidc',
				'--no-retain',
				'--no-reference-dependencies',
				'--cohorts-file',
				'/tmp/cohorts.json',
				'--receipt-file',
				'/tmp/cupboard-cohort-receipt.json',
				'--aggregate-receipt-v3',
				'--substituter',
				'leave',
				...strict
			]
		);
	}
);

beforeEach(() => {
	vi.stubEnv('NIX_CONFIG', `${env.NIX_CONFIG ?? ''}\nbuilders =\n`);
});

afterEach(() => {
	vi.unstubAllEnvs();
});

describe('resolveBuildCohortInputs', () => {
	it('parses a cohort-matrix entry into resolved inputs', () => {
		const inputs = resolveBuildCohortInputs(baseOptions(), {
			RUNNER_TEMP: '/tmp'
		});

		expect({
			key: inputs.cohort.key,
			attrs: inputs.cohort.attrs,
			url: inputs.url.href,
			cupboardPath: inputs.cupboardPath,
			cache: inputs.cache,
			reuseView: inputs.reuseView,
			ttl: inputs.ttl,
			permanent: inputs.permanent,
			accessKey: inputs.accessKey,
			viewAccessKey: inputs.viewAccessKey,
			store: inputs.store,
			allBestEffort: inputs.allBestEffort
		}).toStrictEqual({
			key: 'cohort-x86_64-linux-ubuntu-latest-remote-abc123',
			attrs: [
				'.#packages.x86_64-linux.app',
				'.#packages.x86_64-linux.lib',
				'.#packages.x86_64-linux.floating'
			],
			url: 'https://cache.example.test/t/acme',
			cupboardPath: '/opt/cupboard/cupboard',
			cache: defaultCache,
			reuseView: '',
			ttl: '',
			permanent: false,
			accessKey: '',
			viewAccessKey: '',
			store: '',
			allBestEffort: false
		});
	});

	it('reads the access keys from the action environment', () => {
		const inputs = resolveBuildCohortInputs(baseOptions(), {
			RUNNER_TEMP: '/tmp',
			ACCESS_KEY: destinationAccessKey,
			VIEW_ACCESS_KEY: viewAccessKey
		});

		expect({
			accessKey: inputs.accessKey,
			viewAccessKey: inputs.viewAccessKey
		}).toStrictEqual({ accessKey: destinationAccessKey, viewAccessKey });
	});

	it('resolves permanent target and run-root retention', () => {
		const inputs = resolveBuildCohortInputs(
			{
				...baseOptions(),
				permanent: 'true',
				runRoot: 'github:owner/repo/_cupboard-run/1',
				runRootPermanent: 'true'
			},
			{ RUNNER_TEMP: '/tmp' }
		);

		expect({
			permanent: inputs.permanent,
			runRootPermanent: inputs.runRootPermanent
		}).toStrictEqual({ permanent: true, runRootPermanent: true });
	});

	it('rejects conflicting retention choices', () => {
		expect(() =>
			resolveBuildCohortInputs(
				{ ...baseOptions(), ttl: '7d', permanent: 'true' },
				{ RUNNER_TEMP: '/tmp' }
			)
		).toThrow(RetentionChoiceConflictError);
	});

	it('does not publish when the publication scope is none', () => {
		const inputs = resolveBuildCohortInputs(
			{ ...baseOptions(), publish: 'none' },
			{ RUNNER_TEMP: '/tmp' }
		);

		expect({ publish: inputs.publish, push: inputs.push }).toStrictEqual({
			publish: 'none',
			push: false
		});
	});

	it.each([
		{ name: 'no cache input', options: {}, expected: defaultCache },
		{
			name: 'the cache input',
			options: { cache: 'builds' },
			expected: buildsCache
		}
	])('resolves the destination named by $name', ({ options, expected }) => {
		const inputs = resolveBuildCohortInputs(
			{ ...baseOptions(), ...options },
			{
				RUNNER_TEMP: '/tmp'
			}
		);

		expect(inputs.cache).toStrictEqual(expected);
	});

	it('enables the uniform typed build-failure boundary explicitly', () => {
		const inputs = resolveBuildCohortInputs(
			{ ...baseOptions(), bestEffort: 'true' },
			{ RUNNER_TEMP: '/tmp' }
		);

		expect(inputs.allBestEffort).toBe(true);
	});

	it('enables current-invocation provenance rebuilds explicitly', () => {
		const inputs = resolveBuildCohortInputs(
			{ ...baseOptions(), build: 'rebuild' },
			{ RUNNER_TEMP: '/tmp' }
		);

		expect(inputs.build).toBe('rebuild');
	});

	it('rejects built publication for a remote store before starting work', async () => {
		const runCupboard = vi.fn();

		await expect(
			buildCohortAction(
				{
					...baseOptions(),
					publish: 'built',
					store: 'ssh-ng://build@example.test'
				},
				{ environment: { RUNNER_TEMP: '/tmp' }, dependencies: { runCupboard } }
			)
		).rejects.toThrow('cannot observe all build intermediates');
		expect(runCupboard.mock.calls).toStrictEqual([]);
	});

	it('passes the remote store through', () => {
		const inputs = resolveBuildCohortInputs(
			{ ...baseOptions(), store: 'ssh-ng://build@example.test' },
			{ RUNNER_TEMP: '/tmp' }
		);

		expect(inputs.store).toBe('ssh-ng://build@example.test');
	});

	// The composite action always passes the file options, so an unset
	// workflow input arrives as the empty string; both spellings of "not
	// set" must resolve to the RUNNER_TEMP defaults, never to the working
	// directory.
	it.each([
		{ name: 'absent', value: undefined },
		{ name: 'blank', value: '' }
	])(
		'defaults the output files under RUNNER_TEMP for $name inputs',
		({ value }) => {
			const inputs = resolveBuildCohortInputs(
				{
					...baseOptions(),
					receiptFile: value,
					targetPathsFile: value,
					intermediatePathsFile: value,
					referencePathsFile: value,
					leftUpstreamFile: value,
					countsFile: value
				},
				{ RUNNER_TEMP: '/tmp' }
			);

			expect({
				receiptFile: inputs.receiptFile,
				targetPathsFile: inputs.targetPathsFile,
				intermediatePathsFile: inputs.intermediatePathsFile,
				referencePathsFile: inputs.referencePathsFile,
				leftUpstreamFile: inputs.leftUpstreamFile,
				countsFile: inputs.countsFile
			}).toStrictEqual({
				receiptFile: '/tmp/cupboard-cohort-receipt.json',
				targetPathsFile: '/tmp/cupboard-cohort-target-paths.txt',
				intermediatePathsFile: '/tmp/cupboard-cohort-intermediate-paths.txt',
				referencePathsFile: '/tmp/cupboard-cohort-reference-paths.txt',
				leftUpstreamFile: '/tmp/cupboard-cohort-left-upstream.json',
				countsFile: '/tmp/cupboard-cohort-counts.json'
			});
		}
	);

	it('requires cohort-json', () => {
		expect(() =>
			resolveBuildCohortInputs(
				{ ...baseOptions(), cohortJson: undefined },
				{ RUNNER_TEMP: '/tmp' }
			)
		).toThrow(MissingInputError);
	});

	it('rejects cohort-json that is not valid JSON', () => {
		expect(() =>
			resolveBuildCohortInputs(
				{ ...baseOptions(), cohortJson: '{not json' },
				{ RUNNER_TEMP: '/tmp' }
			)
		).toThrow(CohortJsonInvalidError);
	});

	it('rejects a cohort-matrix entry whose member arrays disagree in length', () => {
		const malformed = cohortJson({ roots: ['github:owner/repo/main/app'] });

		expect(() =>
			resolveBuildCohortInputs(
				{ ...baseOptions(), cohortJson: malformed },
				{ RUNNER_TEMP: '/tmp' }
			)
		).toThrow(CohortJsonSchemaError);
	});

	it('requires url', () => {
		expect(() =>
			resolveBuildCohortInputs(
				{ ...baseOptions(), url: undefined },
				{ RUNNER_TEMP: '/tmp' }
			)
		).toThrow(MissingInputError);
	});

	it('requires cupboard-path', () => {
		expect(() =>
			resolveBuildCohortInputs(
				{ ...baseOptions(), cupboardPath: undefined },
				{ RUNNER_TEMP: '/tmp' }
			)
		).toThrow(MissingInputError);
	});

	it.each(['ACCESS_KEY', 'VIEW_ACCESS_KEY'])(
		'rejects an access token in %s',
		(variable) => {
			expect(() =>
				resolveBuildCohortInputs(baseOptions(), {
					RUNNER_TEMP: '/tmp',
					[variable]: 'eyJhbGciOiJFZERTQSJ9.e30.signature'
				})
			).toThrow(AccessKeyInvalidError);
		}
	);

	it.each([
		{ maxJobs: '4294967295', accepted: true },
		{ maxJobs: '4294967296', accepted: false }
	])('bounds max-jobs $maxJobs to uint32', ({ maxJobs, accepted }) => {
		const resolve = (): BuildCohortInputs =>
			resolveBuildCohortInputs(
				{ ...baseOptions(), maxJobs },
				{ RUNNER_TEMP: '/tmp' }
			);

		if (accepted) {
			expect(resolve().maxJobs).toBe(maxJobs);
			return;
		}

		expect(resolve).toThrow(InvalidMaxJobsError);
	});
});

describe('nixBuildArguments', () => {
	const outLinks = '/tmp/cupboard-out-links-cohort';
	const logFile = '/tmp/cupboard-out-links-cohort/activity.jsonl';
	// Every invocation asks for the same activity log, which records the store
	// each copied path was read from.
	const logOptions = ['--option', 'json-log-path', logFile];

	it('keeps the out-links in the directory it is given, with no --no-link', () => {
		expect(
			nixBuildArguments(['.#a^out', '.#b^out'], '', '', outLinks, logFile)
		).toStrictEqual([
			'build',
			'--keep-going',
			'--print-out-paths',
			'--out-link',
			'/tmp/cupboard-out-links-cohort/result',
			...logOptions,
			'--',
			'.#a^out',
			'.#b^out'
		]);
	});

	it('passes an explicit max-jobs value to Nix', () => {
		expect(
			nixBuildArguments(['.#a^out'], '4', '', outLinks, logFile)
		).toStrictEqual([
			'build',
			'--keep-going',
			'--print-out-paths',
			'--out-link',
			'/tmp/cupboard-out-links-cohort/result',
			...logOptions,
			'--max-jobs',
			'4',
			'--',
			'.#a^out'
		]);
	});

	it('builds into the remote store while evaluating on the runner', () => {
		expect(
			nixBuildArguments(
				['.#a^out'],
				'',
				'ssh-ng://build@example.test',
				outLinks,
				logFile
			)
		).toStrictEqual([
			'build',
			'--keep-going',
			'--print-out-paths',
			'--out-link',
			'/tmp/cupboard-out-links-cohort/result',
			...logOptions,
			'--store',
			'ssh-ng://build@example.test',
			'--eval-store',
			'auto',
			'--',
			'.#a^out'
		]);
	});
});

describe('runNixBuild rebuild policy', () => {
	it('rejects a successful check command with no observed build', async () => {
		const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-rebuild-'));
		const derivation = libraryQueryInstallable.slice(0, -4);
		const start = vi.fn((arguments_: readonly string[]) => {
			const process = new ControlledNixProcess();

			setImmediate(() => {
				process.emitStdout(
					arguments_.includes('--rebuild') ? '' : `${libraryBuiltPath}\n`
				);
				process.emitClose(0);
			});

			return process;
		});
		const nix = {
			readDerivation: () =>
				Promise.resolve(Derivation.parse(remoteDerivation(derivation))),
			queryValidPaths: () => Promise.resolve([libraryBuiltPath]),
			queryPathInfo: (storePath: string) =>
				Promise.resolve({
					...remotePathInfo(storePath),
					deriver: derivation
				})
		};

		try {
			await expect(
				runNixBuild([libraryQueryInstallable], '', '', directory, {
					start,
					nix,
					evaluationNix: nix,
					rebuild: true
				})
			).rejects.toStrictEqual(
				new BuildObservationMissingError([libraryBuiltPath])
			);
		} finally {
			await rm(directory, { recursive: true });
		}
	});

	it.each([
		{
			name: 'a fresh local build',
			initiallyValid: [],
			machine: '',
			store: '',
			outputs: [libraryBuiltPath],
			checks: []
		},
		{
			name: 'a fresh delegated build',
			initiallyValid: [],
			machine: 'ssh-ng://builder@example.test',
			store: '',
			outputs: [libraryBuiltPath],
			checks: []
		},
		{
			name: 'a substituted output',
			initiallyValid: [],
			machine: undefined,
			store: '',
			outputs: [libraryBuiltPath],
			checks: [libraryQueryInstallable],
			copyDuringCheck: true
		},
		{
			name: 'an output already in the store',
			initiallyValid: [libraryBuiltPath],
			machine: undefined,
			store: '',
			outputs: [libraryBuiltPath],
			checks: [libraryQueryInstallable]
		},
		{
			name: 'an available remote-store output',
			initiallyValid: [libraryBuiltPath],
			machine: undefined,
			store: 'ssh-ng://build@example.test',
			outputs: [libraryBuiltPath],
			checks: [libraryQueryInstallable]
		}
	])('requires execution for $name', async (scenario) => {
		const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-rebuild-'));
		const derivation = libraryQueryInstallable.slice(0, -4);
		const calls: string[][] = [];
		const start = vi.fn((arguments_: readonly string[]) => {
			const process = new ControlledNixProcess();
			calls.push([...arguments_]);

			setImmediate(() => {
				void (async () => {
					if (
						arguments_.includes('--rebuild') ||
						scenario.machine !== undefined
					) {
						const logFile = argumentValue(arguments_, 'json-log-path');

						if (logFile === undefined) {
							throw new Error('Expected the activity log path');
						}

						await writeFile(
							logFile,
							[
								JSON.stringify({
									action: 'start',
									type: 105,
									fields: [derivation, scenario.machine ?? '']
								}),
								...(arguments_.includes('--rebuild') &&
								scenario.copyDuringCheck === true
									? [
											JSON.stringify({
												action: 'start',
												type: 100,
												fields: [
													referencePath,
													'https://cache.example',
													'local'
												]
											})
										]
									: [])
							].join('\n') + '\n'
						);
					}

					process.emitStdout(`${scenario.outputs.join('\n')}\n`);
					process.emitClose(0);
				})().catch((error: unknown) => {
					process.emitError(
						error instanceof Error ? error : new Error(String(error))
					);
				});
			});

			return process;
		});
		const nix = {
			readDerivation: () =>
				Promise.resolve(Derivation.parse(remoteDerivation(derivation))),
			queryValidPaths: () => Promise.resolve(scenario.initiallyValid),
			queryPathInfo: (storePath: string) =>
				Promise.resolve({
					...remotePathInfo(storePath),
					deriver: derivation
				})
		};

		try {
			const operation = runNixBuild(
				[libraryQueryInstallable],
				'',
				scenario.store,
				directory,
				{ start, nix, evaluationNix: nix, rebuild: true }
			);
			if (scenario.machine !== undefined && scenario.machine !== '') {
				await expect(operation).rejects.toStrictEqual(
					new BuildRebuildRemoteDispatchError()
				);
				expect(
					calls.map((arguments_) => arguments_.includes('--rebuild'))
				).toStrictEqual([false]);
				return;
			}
			const result = await operation;

			expect({
				result,
				commands: calls.map((arguments_) => ({
					rebuild: arguments_.includes('--rebuild'),
					store: argumentValue(arguments_, '--store') ?? '',
					installables: arguments_.slice(arguments_.indexOf('--') + 1)
				}))
			}).toStrictEqual({
				result: {
					paths: scenario.outputs,
					status: 0,
					copiedFrom:
						scenario.copyDuringCheck === true
							? new Map([[referencePath, ['https://cache.example']]])
							: new Map()
				},
				commands: [
					{
						rebuild: false,
						store: scenario.store,
						installables: [libraryQueryInstallable]
					},
					...scenario.checks.map((installable) => ({
						rebuild: true,
						store: scenario.store,
						installables: [installable]
					}))
				]
			});
		} finally {
			await rm(directory, { recursive: true });
		}
	});
});

describe('runNixBuild activity log', () => {
	it('reports an activity log that exists but cannot be read', async () => {
		const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-log-'));
		let logFile = '';
		const start = vi.fn((arguments_: readonly string[]) => {
			const process = new ControlledNixProcess();

			setImmediate(() => {
				void (async () => {
					logFile = argumentValue(arguments_, 'json-log-path') ?? '';
					await mkdir(logFile);
					process.emitClose(0);
				})().catch((error: unknown) => {
					process.emitError(
						error instanceof Error ? error : new Error(String(error))
					);
				});
			});

			return process;
		});

		try {
			const operation = runNixBuild(
				[libraryQueryInstallable],
				'',
				'',
				directory,
				{ start }
			);

			await expect(operation).rejects.toBeInstanceOf(ActivityLogReadError);
			await expect(operation).rejects.toMatchObject({
				logFile,
				cause: { code: 'EISDIR' }
			});
		} finally {
			await rm(directory, { recursive: true });
		}
	});

	it('reports a rebuild activity log that exists but cannot be read', async () => {
		const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-check-'));
		const derivation = libraryQueryInstallable.slice(0, -4);
		let checkLogFile = '';
		const start = vi.fn((arguments_: readonly string[]) => {
			const process = new ControlledNixProcess();

			setImmediate(() => {
				void (async () => {
					if (arguments_.includes('--rebuild')) {
						checkLogFile = argumentValue(arguments_, 'json-log-path') ?? '';
						await mkdir(checkLogFile);
					}

					process.emitStdout(`${libraryBuiltPath}\n`);
					process.emitClose(0);
				})().catch((error: unknown) => {
					process.emitError(
						error instanceof Error ? error : new Error(String(error))
					);
				});
			});

			return process;
		});
		const nix = {
			readDerivation: () =>
				Promise.resolve(Derivation.parse(remoteDerivation(derivation))),
			queryValidPaths: () => Promise.resolve([libraryBuiltPath]),
			queryPathInfo: (storePath: string) =>
				Promise.resolve({
					...remotePathInfo(storePath),
					deriver: derivation
				})
		};

		try {
			const operation = runNixBuild(
				[libraryQueryInstallable],
				'',
				'',
				directory,
				{ start, nix, evaluationNix: nix, rebuild: true }
			);

			await expect(operation).rejects.toBeInstanceOf(ActivityLogReadError);
			await expect(operation).rejects.toMatchObject({
				logFile: checkLogFile,
				cause: { code: 'EISDIR' }
			});
		} finally {
			await rm(directory, { recursive: true });
		}
	});
});

describe('buildPushCohortsFile', () => {
	it('separates ordinary builds from rebuilds', () => {
		expect(
			buildPushCohortsFile(
				[libraryQueryInstallable, floatingQueryInstallable],
				'',
				{
					shouldSeparateTargets: false,
					rebuildInstallables: new Set([floatingQueryInstallable])
				}
			)
		).toStrictEqual({
			cohorts: [
				{
					installables: [libraryQueryInstallable],
					keepGoing: true
				},
				{
					installables: [floatingQueryInstallable],
					rebuild: true,
					keepGoing: true
				}
			]
		});
	});

	it('keeps each best-effort target separate while rebuilding', () => {
		expect(
			buildPushCohortsFile(
				[libraryQueryInstallable, floatingQueryInstallable],
				'',
				{
					shouldSeparateTargets: true,
					rebuildInstallables: new Set([floatingQueryInstallable])
				}
			)
		).toStrictEqual({
			cohorts: [
				{
					installables: [libraryQueryInstallable],
					keepGoing: false
				},
				{
					installables: [floatingQueryInstallable],
					rebuild: true,
					keepGoing: false
				}
			]
		});
	});
});

class ControlledNixProcess implements CapturedNixProcess {
	private errorListener: ((error: Error) => void) | undefined;

	private closeListener:
		| ((status: number | null, signal: NodeJS.Signals | undefined) => void)
		| undefined;

	private stdoutListener: ((chunk: string) => void) | undefined;

	readonly signals: NodeJS.Signals[] = [];
	readonly inputs: string[] = [];
	readonly stdin = new Writable({
		write: (chunk: Uint8Array, _encoding, callback) => {
			this.inputs.push(Buffer.from(chunk).toString('utf8'));
			callback();
		}
	});

	onceError(listener: (error: Error) => void): void {
		this.errorListener = listener;
	}

	onceClose(
		listener: (
			status: number | null,
			signal: NodeJS.Signals | undefined
		) => void
	): void {
		this.closeListener = listener;
	}

	onStdout(listener: (chunk: string) => void): void {
		this.stdoutListener = listener;
	}

	kill(signal: NodeJS.Signals): boolean {
		this.signals.push(signal);

		return true;
	}

	emitError(error: Error): void {
		if (this.errorListener === undefined) {
			throw new Error('Expected the Nix command to observe process errors');
		}

		this.errorListener(error);
	}

	emitClose(status: number | null, signal?: NodeJS.Signals): void {
		if (this.closeListener === undefined) {
			throw new Error('Expected the Nix command to observe process closure');
		}

		this.closeListener(status, signal);
	}

	emitStdout(chunk: string): void {
		if (this.stdoutListener === undefined) {
			throw new Error('Expected the Nix command to observe stdout');
		}

		this.stdoutListener(chunk);
	}
}

interface ControlledEscalation {
	readonly delayMs: number;
	readonly run: () => void;
	cancelled: boolean;
}

class ControlledEscalationScheduler implements ChildProcessEscalationScheduler {
	readonly escalations: ControlledEscalation[] = [];

	schedule(run: () => void, delayMs: number): { cancel(): void } {
		const escalation = { delayMs, run, cancelled: false };

		this.escalations.push(escalation);

		return {
			cancel() {
				escalation.cancelled = true;
			}
		};
	}

	runPending(): void {
		for (const escalation of this.escalations) {
			if (!escalation.cancelled) {
				escalation.run();
			}
		}
	}
}

describe('runNixCopy', () => {
	it('sends a large copy list through stdin with constant arguments', async () => {
		const directory = await mkdtemp(
			path.join(tmpdir(), 'cupboard-copy-stdin-')
		);
		const log = path.join(directory, 'copy.json');
		const executable = path.join(directory, 'nix');
		const paths = Array.from({ length: 40_000 }, (_, index) =>
			storePathSchema.parse(
				`/nix/store/${String(index).padStart(32, '0')}-runtime-dependency`
			)
		);
		await writeFile(
			executable,
			String.raw`#!/usr/bin/env node
const {writeFileSync} = require('node:fs');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
 writeFileSync(process.env.FAKE_NIX_COPY_LOG, JSON.stringify({arguments: process.argv.slice(2), paths: input.split('\n').filter(Boolean)}));
});
`
		);
		await chmod(executable, 0o755);
		vi.stubEnv('PATH', `${directory}:${env.PATH ?? ''}`);
		vi.stubEnv('FAKE_NIX_COPY_LOG', log);
		try {
			await runNixCopy(paths, 'ssh-ng://builder?remote-store=/srv/nix');
			const observed: unknown = JSON.parse(await readFile(log, 'utf8'));
			expect(observed).toStrictEqual({
				arguments: [
					'copy',
					'--to',
					'ssh-ng://builder?remote-store=/srv/nix',
					'--stdin'
				],
				paths
			});
		} finally {
			vi.unstubAllEnvs();
			await rm(directory, { recursive: true, force: true });
		}
	});

	it('waits for process closure before propagating the exact cancellation reason', async () => {
		const process = new ControlledNixProcess();
		const controller = new AbortController();
		const reason = new Error('cancel native copy');
		const settled = vi.fn();
		const start = vi.fn(() => process);
		const copy = runNixCopy(
			[
				storePathSchema.parse(
					'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv'
				)
			],
			'ssh-ng://build@example.test',
			{ signal: controller.signal, dependencies: { start } }
		);

		void copy.then(settled).catch(settled);
		controller.abort(reason);
		process.emitError(new Error('The operation was aborted'));
		await new Promise<void>((resolve) => setImmediate(resolve));

		expect({
			settled: settled.mock.calls,
			signals: process.signals,
			start: start.mock.calls
		}).toStrictEqual({
			settled: [],
			signals: ['SIGTERM'],
			start: [
				[
					['copy', '--to', 'ssh-ng://build@example.test', '--stdin'],
					controller.signal
				]
			]
		});

		process.emitClose(0);

		await expect(copy).rejects.toBe(reason);
	});
});

describe('materialiseDerivationGraph', () => {
	it('evaluates the whole graph in the selected store and reads none of the output', async () => {
		const process = new ControlledNixProcess();
		const start = vi.fn(() => process);
		const materialise = materialiseDerivationGraph(
			['.#packages.x86_64-linux.app^out'],
			{ dependencies: { start, evalStore: 'local?root=/work/store' } }
		);

		process.emitClose(0);

		await materialise;

		// The launcher is given no stdout listener, so this path cannot
		// buffer the graph, however large the closure grows.
		expect(start.mock.calls).toStrictEqual([
			[
				[
					'derivation',
					'show',
					'--recursive',
					'--eval-store',
					'local?root=/work/store',
					'--no-pretty',
					'--',
					'.#packages.x86_64-linux.app^out'
				],
				undefined
			]
		]);
	});

	it('fails when the evaluation exits non-zero', async () => {
		const process = new ControlledNixProcess();
		const materialise = materialiseDerivationGraph(
			['.#packages.x86_64-linux.app^out'],
			{ dependencies: { start: () => process } }
		);

		process.emitClose(1);

		await expect(materialise).rejects.toMatchObject({
			name: 'CommandFailedError',
			command: 'nix derivation show'
		});
	});
});

describe('captured Nix subprocesses', () => {
	it.each([
		{
			command: 'nix derivation show',
			run: (
				_directory: string,
				start: () => CapturedNixProcess,
				scheduler: ChildProcessEscalationScheduler
			) =>
				runNixDerivationShow(['.#package'], {
					isRecursive: true,
					dependencies: {
						start,
						maximumStdoutBytes: 4,
						scheduler
					}
				})
		},
		{
			command: 'nix build',
			run: (
				directory: string,
				start: () => CapturedNixProcess,
				scheduler: ChildProcessEscalationScheduler
			) =>
				runNixBuild(['.#package'], '', '', directory, {
					start,
					maximumStdoutBytes: 4,
					scheduler
				})
		}
	])(
		'terminates $command when its captured stdout exceeds the byte limit',
		async ({ command, run }) => {
			const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-nix-run-'));

			try {
				const process = new ControlledNixProcess();
				const scheduler = new ControlledEscalationScheduler();
				const started = Promise.withResolvers<undefined>();
				const running = run(
					directory,
					() => {
						started.resolve(undefined);

						return process;
					},
					scheduler
				);
				await started.promise;

				process.emitStdout('{}');
				process.emitStdout('€');
				process.emitStdout('not retained after overflow');
				scheduler.runPending();
				process.emitClose(1, 'SIGKILL');
				let error: unknown;

				try {
					await running;
				} catch (error_) {
					error = error_;
				}

				if (!(error instanceof CommandOutputTooLargeError)) {
					throw error;
				}

				expect({
					error: {
						name: error.name,
						command: error.command,
						maximumBytes: error.maximumBytes,
						observedBytes: error.observedBytes
					},
					signals: process.signals,
					escalations: scheduler.escalations.map(({ delayMs, cancelled }) => ({
						delayMs,
						cancelled
					}))
				}).toStrictEqual({
					error: {
						name: 'CommandOutputTooLargeError',
						command,
						maximumBytes: 4,
						observedBytes: 5
					},
					signals: ['SIGTERM', 'SIGKILL'],
					escalations: [{ delayMs: terminationGracePeriodMs, cancelled: true }]
				});
			} finally {
				await rm(directory, { recursive: true });
			}
		}
	);

	it('reports the signal that terminated derivation evaluation', async () => {
		const process = new ControlledNixProcess();
		const evaluation = runNixDerivationShow(['.#package'], {
			isRecursive: true,
			dependencies: {
				start: () => process
			}
		});

		process.emitClose(1, 'SIGKILL');

		await expect(evaluation).rejects.toMatchObject({
			name: 'CommandFailedError',
			command: 'nix derivation show',
			message: 'nix derivation show terminated by SIGKILL',
			signal: 'SIGKILL',
			status: 1
		});
	});

	it.each([
		{
			command: 'derivation evaluation',
			run: (
				_directory: string,
				signal: AbortSignal,
				start: () => CapturedNixProcess
			) =>
				runNixDerivationShow(['.#package'], {
					signal,
					isRecursive: true,
					dependencies: { start }
				})
		},
		{
			command: 'local build',
			run: (
				directory: string,
				signal: AbortSignal,
				start: () => CapturedNixProcess
			) => runNixBuild(['.#package'], '', '', directory, { signal, start })
		}
	])(
		'waits for $command closure before propagating the exact cancellation reason',
		async ({ run }) => {
			const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-nix-run-'));

			try {
				const process = new ControlledNixProcess();
				const controller = new AbortController();
				const reason = new Error('cancel captured Nix command');
				const settled = vi.fn();
				const started = Promise.withResolvers<undefined>();
				const running = run(directory, controller.signal, () => {
					started.resolve(undefined);

					return process;
				});

				void running.then(settled).catch(settled);
				await started.promise;
				controller.abort(reason);
				process.emitError(new Error('The operation was aborted'));
				await new Promise<void>((resolve) => setImmediate(resolve));

				expect({
					settled: settled.mock.calls,
					signals: process.signals
				}).toStrictEqual({ settled: [], signals: ['SIGTERM'] });

				process.emitClose(0);

				await expect(running).rejects.toBe(reason);
			} finally {
				await rm(directory, { recursive: true });
			}
		}
	);
});

describe('runWithLocalDerivationRoots', () => {
	it('uses the system daemon and roots each derivation for the callback', async () => {
		const daemon = new FakeDaemonTransport({}, { expectSetOptions: false });
		const storeDirectory = storeDirectorySchema.parse('/nix/store');
		const nix = Nix.forStore(
			new NixDaemonStoreClient({
				connect: () => Promise.resolve(daemon),
				shouldPreserveDaemonOptions: true,
				storeDirectory
			}),
			{ storeDirectory }
		);
		const controller = new AbortController();
		const opened: NixDaemonClientOptions[] = [];
		const appDerivation = storePathSchema.parse(
			'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv'
		);
		const libraryDerivation = storePathSchema.parse(
			'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv'
		);

		const result = await runWithLocalDerivationRoots(
			[appDerivation, libraryDerivation, appDerivation],
			() => {
				expect({
					temporaryRoots: daemon.temporaryRoots,
					closed: daemon.closed
				}).toStrictEqual({
					temporaryRoots: [appDerivation, libraryDerivation],
					closed: false
				});

				return Promise.resolve('published');
			},
			{
				signal: controller.signal,
				dependencies: {
					runDaemon: () => {
						throw new Error('the scoped daemon must not start');
					},
					openNix: (options) => {
						opened.push(options);

						return nix;
					}
				}
			}
		);

		expect({ result, opened, closed: daemon.closed }).toStrictEqual({
			result: 'published',
			opened: [{ signal: controller.signal, storeUri: 'daemon' }],
			closed: true
		});
	});

	it('falls back to a scoped local daemon only when the system daemon socket is unavailable', async () => {
		const commands: {
			readonly command: string;
			readonly commandArguments: readonly string[];
		}[] = [];
		const opened: NixDaemonClientOptions[] = [];
		const daemons: FakeDaemonTransport[] = [];
		const children: FakeDaemonChild[] = [];
		const runDaemon: DaemonCommandRunner = (command, commandArguments) => {
			commands.push({ command, commandArguments });
			const daemon = new FakeDaemonTransport({}, { expectSetOptions: false });
			const child = new FakeDaemonChild(daemon);
			daemons.push(daemon);
			children.push(child);

			return child;
		};
		const appDerivation = storePathSchema.parse(
			'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv'
		);
		const libraryDerivation = storePathSchema.parse(
			'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv'
		);

		const result = await runWithLocalDerivationRoots(
			[appDerivation, libraryDerivation, appDerivation],
			() => {
				expect({
					temporaryRoots: daemons[0]?.temporaryRoots,
					childrenKilled: children.map((child) => child.killed)
				}).toStrictEqual({
					temporaryRoots: [appDerivation, libraryDerivation],
					childrenKilled: [0]
				});

				return Promise.resolve('published');
			},
			{
				dependencies: {
					runDaemon,
					openNix: (options) => {
						opened.push(options);

						if (options.storeUri === 'daemon') {
							throw new NixDaemonUnavailableError(
								'/nix/var/nix/daemon-socket/socket'
							);
						}

						return Nix.openForAvailability({ ...options });
					}
				}
			}
		);

		expect({
			result,
			opened: opened.map(({ connect, ...options }) => ({
				...options,
				connect: typeof connect
			})),
			commands,
			childrenKilled: children[0]?.killed
		}).toStrictEqual({
			result: 'published',
			opened: [
				{ storeUri: 'daemon', connect: 'undefined' },
				{
					storeUri:
						'ssh-ng://localhost?remote-program=nix%20daemon&remote-store=local',
					connect: 'function'
				}
			],
			commands: [
				{
					command: 'nix',
					commandArguments: ['daemon', '--stdio', '--store', 'local']
				}
			],
			childrenKilled: 1
		});
	});

	it('does not fall back after the system daemon opens but the operation fails', async () => {
		const failure = new Error('system daemon protocol failed');
		const stores: (string | undefined)[] = [];

		await expect(
			runWithLocalDerivationRoots(
				[
					storePathSchema.parse(
						'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv'
					)
				],
				() => Promise.resolve('unused'),
				{
					dependencies: {
						openNix: (options) => {
							stores.push(options.storeUri);

							return {
								withConnection: <T>() => Promise.reject<T>(failure)
							};
						}
					}
				}
			)
		).rejects.toBe(failure);
		expect(stores).toStrictEqual(['daemon']);
	});

	it('closes the scoped local daemon when the operation is aborted', async () => {
		const daemon = new FakeDaemonTransport({}, { expectSetOptions: false });
		const child = new FakeDaemonChild(daemon);
		const controller = new AbortController();
		const entered = Promise.withResolvers<boolean>();
		const blocked = Promise.withResolvers<never>();
		const reason = new Error('cancel local protection');
		const operation = runWithLocalDerivationRoots(
			[
				storePathSchema.parse(
					'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv'
				)
			],
			async () => {
				entered.resolve(true);
				await blocked.promise;
			},
			{
				signal: controller.signal,
				dependencies: {
					runDaemon: () => child,
					openNix: (options) => {
						if (options.storeUri === 'daemon') {
							throw new NixDaemonUnavailableError(
								'/nix/var/nix/daemon-socket/socket'
							);
						}

						return Nix.openForAvailability({ ...options });
					}
				}
			}
		);

		await entered.promise;
		controller.abort(reason);

		await expect(operation).rejects.toBe(reason);
		expect({
			childKilled: child.killed,
			roots: daemon.temporaryRoots
		}).toStrictEqual({
			childKilled: 1,
			roots: ['/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv']
		});
	});
});

describe('nixDerivationShowArguments', () => {
	it('materialises the complete local derivation graph', () => {
		expect(
			nixDerivationShowArguments([
				'.#packages.x86_64-linux.lib^out',
				'.#packages.x86_64-linux.app^out'
			])
		).toStrictEqual([
			'derivation',
			'show',
			'--recursive',
			'--eval-store',
			'auto',
			'--no-pretty',
			'--',
			'.#packages.x86_64-linux.lib^out',
			'.#packages.x86_64-linux.app^out'
		]);
	});

	it('evaluates only the requested root when checking one installable', () => {
		expect(
			nixDerivationShowArguments(
				['.#packages.x86_64-linux.lib^out'],
				false,
				'local?root=/tmp/cupboard-eval-store'
			)
		).toStrictEqual([
			'derivation',
			'show',
			'--eval-store',
			'local?root=/tmp/cupboard-eval-store',
			'--no-pretty',
			'--',
			'.#packages.x86_64-linux.lib^out'
		]);
	});
});

describe('resolveLocalDerivationGraph', () => {
	it('retains every output, records the derivations that permit substitution and lists build inputs', async () => {
		const appDerivation = storePathSchema.parse(
			'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv'
		);
		const libraryDerivation = storePathSchema.parse(
			'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv'
		);
		const derivations = new Map([
			[
				appDerivation,
				Derivation.parse(
					remoteDerivation(appDerivation, [[libraryDerivation, ['out']]])
				)
			],
			[
				libraryDerivation,
				Derivation.parse(
					remoteDerivation(
						libraryDerivation,
						[],
						[
							['out', libraryBuiltPath],
							['dev', '']
						]
					).replace(',[],[])', ',[],[("allowSubstitutes","")])')
				)
			]
		]);

		const graph = await resolveLocalDerivationGraph(
			[appDerivation, libraryDerivation],
			{
				dependencies: {
					openNix: () => ({
						resolveClosure: (paths) =>
							Promise.resolve(paths.map((path) => remotePathInfo(path))),
						readDerivation: (derivation) => {
							const term = derivations.get(storePathSchema.parse(derivation));

							return term === undefined
								? Promise.reject(
										new Error('The derivation is not in the test graph')
									)
								: Promise.resolve(term);
						}
					})
				}
			}
		);

		expect(graph).toStrictEqual({
			dependencyOutputs: [
				{
					storePath: storePathSchema.parse(libraryBuiltPath),
					requiredBy: [appDerivation]
				}
			],
			buildInputs: new Map([
				[storePathSchema.parse(libraryBuiltPath), []],
				[
					storePathSchema.parse(appPath),
					[storePathSchema.parse(libraryBuiltPath)]
				]
			]),
			closure: [appDerivation, libraryDerivation],
			floatingOutputs: [derivedPath(`${libraryDerivation}^dev`)],
			substitutableDerivations: [appDerivation],
			outputs: [
				{
					path: storePathSchema.parse(appPath),
					installable: derivedPath(`${appDerivation}^out`)
				},
				{
					path: storePathSchema.parse(libraryBuiltPath),
					installable: derivedPath(`${libraryDerivation}^out`)
				}
			]
		});
	});
});

describe('parseNixDerivationShow', () => {
	const appDerivation = '/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv';
	const libraryDerivation =
		'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv';

	it('resolves the basename keys in the version 4 derivation envelope', () => {
		expect(
			parseNixDerivationShow(
				JSON.stringify({
					version: 4,
					derivations: {
						'3123456789abcdfghijklmnpqrsvwxyz-lib.drv': {},
						'0123456789abcdfghijklmnpqrsvwxyz-app.drv': {}
					}
				})
			)
		).toStrictEqual([
			storePathBasenameSchema.parse('3123456789abcdfghijklmnpqrsvwxyz-lib.drv'),
			storePathBasenameSchema.parse('0123456789abcdfghijklmnpqrsvwxyz-app.drv')
		]);
	});

	it('retains the legacy flat graph with absolute derivation keys', () => {
		expect(
			parseNixDerivationShow(
				JSON.stringify({
					[appDerivation]: {},
					[libraryDerivation]: {}
				})
			)
		).toStrictEqual([
			storePathSchema.parse(appDerivation),
			storePathSchema.parse(libraryDerivation)
		]);
	});
});

describe('remoteBuildSetOptions', () => {
	it.each([
		{ maxJobs: '', expected: {} },
		{ maxJobs: '0', expected: { maxBuildJobs: 0 } },
		{ maxJobs: '3', expected: { maxBuildJobs: 3 } }
	])('forwards only max-jobs $maxJobs', ({ maxJobs, expected }) => {
		expect(remoteBuildSetOptions(maxJobs)).toStrictEqual(expected);
	});
});

describe('buildAndRootNixResults', () => {
	it('uses daemon check mode only when the selected store already holds every output', async () => {
		const buildCalls: unknown[] = [];

		await buildAndRootNixResults(
			{
				readDerivation: (drvPath) => Promise.resolve(remoteDerivation(drvPath)),
				queryValidPaths: () =>
					Promise.resolve([storePathSchema.parse(libraryBuiltPath)]),
				buildPathsWithResults: (targets, mode) => {
					buildCalls.push({ targets, mode });

					return Promise.resolve([remoteResult('built')]);
				},
				resolveClosure: ownPathClosure,
				addTempRoot: () => Promise.resolve()
			},
			[derivedPath(libraryQueryInstallable)],
			() => Promise.resolve(),
			{
				copyPaths: [],
				rebuild: true,
				copy: () => Promise.resolve()
			}
		);

		expect(buildCalls).toStrictEqual([
			{
				targets: [libraryQueryInstallable],
				mode: 'check'
			}
		]);
	});

	it.each([
		{ initial: undefined, checked: 'local', succeeds: true },
		{ initial: 'remote', checked: 'local', succeeds: true },
		{ initial: undefined, checked: undefined, succeeds: false },
		{ initial: 'remote', checked: 'remote', succeeds: false }
	] as const)(
		'requires selected-store execution after an unproven build: $initial $checked',
		async ({ initial, checked, succeeds }) => {
			const modes: (NixBuildMode | undefined)[] = [];
			const run = buildAndRootNixResults(
				{
					readDerivation: (drvPath) =>
						Promise.resolve(remoteDerivation(drvPath)),
					queryValidPaths: () => Promise.resolve([]),
					buildPathsWithResults: (_targets, mode) => {
						modes.push(mode);
						const { execution: _execution, ...result } = remoteResult('built');
						const execution = mode === 'check' ? checked : initial;
						return Promise.resolve([
							{ ...result, ...(execution !== undefined && { execution }) }
						]);
					},
					resolveClosure: ownPathClosure,
					addTempRoot: () => Promise.resolve()
				},
				[derivedPath(libraryQueryInstallable)],
				() => Promise.resolve(),
				{ copyPaths: [], rebuild: true, copy: () => Promise.resolve() }
			);
			if (succeeds) {
				await run;
			} else {
				await expect(run).rejects.toBeInstanceOf(RemoteCohortBuildFailedError);
			}
			expect(modes).toStrictEqual(['normal', 'check']);
		}
	);

	it('rejects a check result that did not rebuild the selected output', async () => {
		const publications: unknown[] = [];
		const run = buildAndRootNixResults(
			{
				readDerivation: (drvPath) => Promise.resolve(remoteDerivation(drvPath)),
				queryValidPaths: (paths) => Promise.resolve(paths),
				buildPathsWithResults: ([target]) =>
					Promise.resolve([
						target === libraryQueryInstallable
							? remoteResult('already-valid')
							: remoteResult('built', appQueryInstallable, appPath)
					]),
				resolveClosure: ownPathClosure,
				addTempRoot: () => Promise.resolve()
			},
			[derivedPath(libraryQueryInstallable), derivedPath(appQueryInstallable)],
			(results, failures, paths, provenanceRebuilds) => {
				publications.push({ results, failures, paths, provenanceRebuilds });

				return Promise.resolve();
			},
			{
				copyPaths: [],
				rebuild: true,
				copy: () => Promise.resolve()
			}
		);

		await expect(run).rejects.toBeInstanceOf(RemoteCohortBuildFailedError);
		expect(publications).toStrictEqual([
			{
				results: [remoteResult('built', appQueryInstallable, appPath)],
				failures: [
					{
						target: derivedPath(libraryQueryInstallable),
						kind: 'verification',
						outcome: 'not-built',
						message:
							'the rebuild did not prove execution in the selected store (result: already-valid; execution: unobserved)'
					}
				],
				paths: [appPath],
				provenanceRebuilds: new Set([derivedPath(appQueryInstallable)])
			}
		]);
	});

	it('uses normal mode when the destination has an output but the selected store is cold', async () => {
		const buildCalls: unknown[] = [];

		await buildAndRootNixResults(
			{
				readDerivation: (drvPath) => Promise.resolve(remoteDerivation(drvPath)),
				queryValidPaths: () => Promise.resolve([]),
				buildPathsWithResults: (targets, mode) => {
					buildCalls.push({ targets, mode });

					return Promise.resolve([remoteResult('built')]);
				},
				resolveClosure: ownPathClosure,
				addTempRoot: () => Promise.resolve()
			},
			[derivedPath(libraryQueryInstallable)],
			() => Promise.resolve(),
			{
				copyPaths: [],
				rebuild: true,
				copy: () => Promise.resolve()
			}
		);

		expect(buildCalls).toStrictEqual([
			{ targets: [libraryQueryInstallable], mode: 'normal' }
		]);
	});

	it('uses normal mode when only some selected outputs are valid', async () => {
		const target = derivedPath(
			'/nix/store/4123456789abcdfghijklmnpqrsvwxyz-float.drv^*'
		);
		const buildCalls: unknown[] = [];
		const result: NixBuildResult = {
			...remoteResult('built', target, floatingBuiltPath),
			target,
			outcome: {
				kind: 'built',
				outputs: {
					out: storePathSchema.parse(floatingBuiltPath),
					dev: storePathSchema.parse(floatingDevelopmentPath)
				}
			}
		};

		await buildAndRootNixResults(
			{
				readDerivation: (drvPath) => Promise.resolve(remoteDerivation(drvPath)),
				queryValidPaths: () =>
					Promise.resolve([storePathSchema.parse(floatingBuiltPath)]),
				buildPathsWithResults: (targets, mode) => {
					buildCalls.push({ targets, mode });

					return Promise.resolve([result]);
				},
				resolveClosure: ownPathClosure,
				addTempRoot: () => Promise.resolve()
			},
			[target],
			() => Promise.resolve(),
			{
				copyPaths: [],
				rebuild: true,
				copy: () => Promise.resolve()
			}
		);

		expect(buildCalls).toStrictEqual([{ targets: [target], mode: 'normal' }]);
	});

	it('switches to check mode when a cold output becomes valid before its build', async () => {
		const buildCalls: unknown[] = [];

		await buildAndRootNixResults(
			{
				readDerivation: (drvPath) => Promise.resolve(remoteDerivation(drvPath)),
				queryValidPaths: () => Promise.resolve([]),
				buildPathsWithResults: (targets, mode) => {
					buildCalls.push({ targets, mode });

					return Promise.resolve([
						remoteResult(mode === 'normal' ? 'already-valid' : 'built')
					]);
				},
				resolveClosure: ownPathClosure,
				addTempRoot: () => Promise.resolve()
			},
			[derivedPath(libraryQueryInstallable)],
			() => Promise.resolve(),
			{
				copyPaths: [],
				rebuild: true,
				copy: () => Promise.resolve()
			}
		);

		expect(buildCalls).toStrictEqual([
			{ targets: [libraryQueryInstallable], mode: 'normal' },
			{ targets: [libraryQueryInstallable], mode: 'check' }
		]);
	});

	it('uses check and normal modes independently in a mixed selected store', async () => {
		const buildCalls: unknown[] = [];
		const rebuilt: string[] = [];

		await buildAndRootNixResults(
			{
				readDerivation: (drvPath) => Promise.resolve(remoteDerivation(drvPath)),
				queryValidPaths: () =>
					Promise.resolve([storePathSchema.parse(libraryBuiltPath)]),
				buildPathsWithResults: ([target], mode) => {
					buildCalls.push({ targets: [target], mode });

					return Promise.resolve([
						target === libraryQueryInstallable
							? remoteResult('built')
							: remoteResult('built', target, floatingBuiltPath)
					]);
				},
				resolveClosure: ownPathClosure,
				addTempRoot: () => Promise.resolve()
			},
			[
				derivedPath(libraryQueryInstallable),
				derivedPath(floatingQueryInstallable)
			],
			(_results, _failures, _paths, provenanceRebuilds) => {
				rebuilt.push(...provenanceRebuilds);

				return Promise.resolve();
			},
			{
				copyPaths: [],
				rebuild: true,
				copy: () => Promise.resolve()
			}
		);

		expect({ buildCalls, rebuilt }).toStrictEqual({
			buildCalls: [
				{ targets: [libraryQueryInstallable], mode: 'check' },
				{ targets: [floatingQueryInstallable], mode: 'normal' }
			],
			rebuilt: [derivedPath(libraryQueryInstallable)]
		});
	});

	it('publishes the realised closure while preserving exact result ownership', async () => {
		const events: string[] = [];
		const infos = new Map([
			[libraryBuiltPath, remotePathInfo(libraryBuiltPath, [referencePath])],
			[referencePath, remotePathInfo(referencePath)]
		]);
		const published: unknown[][] = [];
		const session = {
			readDerivation: (drvPath: string) =>
				Promise.resolve(remoteDerivation(drvPath)),
			buildPathsWithResults: () => Promise.resolve([remoteResult('built')]),
			addTempRoot: (storePath: string) => {
				events.push(`root ${storePath}`);

				return Promise.resolve();
			},
			resolveClosure: (storePaths: readonly string[]) => {
				const closure = storePaths.flatMap((storePath) => {
					const info = infos.get(storePath);

					if (info === undefined) {
						throw new Error(`No remote path info for ${storePath}`);
					}

					return [info, remotePathInfo(referencePath)];
				});

				events.push(...closure.map((info) => `query ${info.storePath}`));

				return Promise.resolve(closure);
			}
		};

		await buildAndRootNixResults(
			session,
			[derivedPath(libraryQueryInstallable)],
			(...arguments_: unknown[]) => {
				published.push(arguments_);

				return Promise.resolve();
			}
		);

		expect({ events, published }).toStrictEqual({
			events: [
				`root ${libraryBuiltPath}`,
				`root ${libraryBuiltPath}`,
				`query ${libraryBuiltPath}`,
				`query ${referencePath}`
			],
			published: [
				[
					[remoteResult('built')],
					[],
					[referencePath, libraryBuiltPath].toSorted((left, right) =>
						left.localeCompare(right)
					),
					new Set()
				]
			]
		});
	});

	it('roots derivations before copying and confirms output roots after building', async () => {
		const libraryDerivation = storePathSchema.parse(
			'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv'
		);
		const events: string[] = [];

		await buildAndRootNixResults(
			{
				readDerivation: (drvPath) => {
					events.push(`read ${drvPath}`);

					return Promise.resolve(remoteDerivation(drvPath));
				},
				buildPathsWithResults: (targets) => {
					events.push(`build ${targets.join(' ')}`);

					return Promise.resolve([remoteResult('built')]);
				},
				resolveClosure: ownPathClosure,
				addTempRoot: (storePath) => {
					events.push(`root ${storePath}`);

					return Promise.resolve();
				}
			},
			[derivedPath(libraryQueryInstallable)],
			() => {
				events.push('publish');

				return Promise.resolve();
			},
			{
				copyPaths: [libraryDerivation],
				copy: () => {
					events.push('copy');

					return Promise.resolve();
				}
			}
		);

		expect(events).toStrictEqual([
			`root ${libraryDerivation}`,
			'copy',
			`read ${libraryDerivation}`,
			`root ${libraryBuiltPath}`,
			`build ${libraryQueryInstallable}`,
			`root ${libraryBuiltPath}`,
			'publish'
		]);
	});

	it('realises missing dependency outputs after copying and before the targets', async () => {
		const appDerivation = storePathSchema.parse(
			'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv'
		);
		const libraryDerivation = storePathSchema.parse(
			'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv'
		);
		const events: string[] = [];

		await buildAndRootNixResults(
			{
				readDerivation: (drvPath) => {
					events.push(`read ${drvPath}`);

					return Promise.resolve(remoteDerivation(drvPath));
				},
				buildPathsWithResults: ([target]) => {
					if (target === undefined) {
						throw new Error('The test expected one remote build target');
					}

					events.push(`build ${target}`);

					return Promise.resolve([
						target === appQueryInstallable
							? remoteResult('built', appQueryInstallable, appPath)
							: remoteResult('substituted')
					]);
				},
				resolveClosure: ownPathClosure,
				addTempRoot: (storePath) => {
					events.push(`root ${storePath}`);

					return Promise.resolve();
				}
			},
			[derivedPath(libraryQueryInstallable)],
			() => {
				events.push('publish');

				return Promise.resolve();
			},
			{
				copyPaths: [appDerivation, libraryDerivation],
				dependencyBuilds: [
					{
						path: storePathSchema.parse(appPath),
						installables: [derivedPath(appQueryInstallable)]
					}
				],
				onDependencyStarted: (dependency) => {
					events.push(`dependency ${dependency}`);
				},
				copy: () => {
					events.push('copy');

					return Promise.resolve();
				}
			}
		);

		expect(events).toStrictEqual([
			`root ${appDerivation}`,
			`root ${libraryDerivation}`,
			'copy',
			`read ${appDerivation}`,
			`root ${appPath}`,
			`dependency ${appQueryInstallable}`,
			`build ${appQueryInstallable}`,
			`root ${appPath}`,
			`read ${libraryDerivation}`,
			`root ${libraryBuiltPath}`,
			`build ${libraryQueryInstallable}`,
			`root ${libraryBuiltPath}`,
			'publish'
		]);
	});

	it('builds target dependencies in dependency order and reuses their results', async () => {
		const appDerivation = storePathSchema.parse(
			'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv'
		);
		const libraryDerivation = storePathSchema.parse(
			'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv'
		);
		const buildCalls: NixDerivedPathString[] = [];
		const completed: NixDerivedPathString[] = [];
		const published: NixBuildResult[][] = [];

		await buildAndRootNixResults(
			{
				readDerivation: (drvPath) =>
					Promise.resolve(
						remoteDerivation(
							drvPath,
							drvPath === appDerivation ? [libraryDerivation] : []
						)
					),
				buildPathsWithResults: ([target]) => {
					if (target === undefined) {
						throw new Error('The test expected one remote build target');
					}

					buildCalls.push(target);

					return Promise.resolve([
						target === appQueryInstallable
							? remoteResult('substituted', appQueryInstallable, appPath)
							: remoteResult('built')
					]);
				},
				resolveClosure: ownPathClosure,
				addTempRoot: () => Promise.resolve()
			},
			[derivedPath(appQueryInstallable), derivedPath(libraryQueryInstallable)],
			(results) => {
				published.push([...results]);

				return Promise.resolve();
			},
			{
				copyPaths: [appDerivation, libraryDerivation],
				dependencyBuilds: [
					{
						path: storePathSchema.parse(appPath),
						installables: [derivedPath(appQueryInstallable)]
					},
					{
						path: storePathSchema.parse(libraryBuiltPath),
						installables: [derivedPath(libraryQueryInstallable)]
					}
				],
				onTargetCompleted: (target) => {
					completed.push(target);
				},
				copy: () => Promise.resolve()
			}
		);

		expect({ buildCalls, completed, published }).toStrictEqual({
			buildCalls: [libraryQueryInstallable, appQueryInstallable],
			completed: [appQueryInstallable, libraryQueryInstallable],
			published: [
				[
					remoteResult('built'),
					remoteResult('substituted', appQueryInstallable, appPath)
				]
			]
		});
	});

	it('does not block an output on an unused output of the same derivation', async () => {
		const dependencyDerivation = storePathSchema.parse(
			'/nix/store/1123456789abcdfghijklmnpqrsvwxyz-dependency.drv'
		);
		const consumerDerivation = storePathSchema.parse(
			'/nix/store/2123456789abcdfghijklmnpqrsvwxyz-consumer.drv'
		);
		const dependencyOutput = storePathSchema.parse(
			'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-dependency'
		);
		const dependencyDevelopment = storePathSchema.parse(
			'/nix/store/4123456789abcdfghijklmnpqrsvwxyz-dependency-dev'
		);
		const consumerOutput = storePathSchema.parse(
			'/nix/store/5123456789abcdfghijklmnpqrsvwxyz-consumer'
		);
		const dependencyInstallable = derivedPath(`${dependencyDerivation}^out`);
		const developmentInstallable = derivedPath(`${dependencyDerivation}^dev`);
		const consumerInstallable = derivedPath(`${consumerDerivation}^out`);
		const buildCalls: NixDerivedPathString[][] = [];
		const publications: {
			readonly results: readonly NixBuildResult[];
			readonly failures: readonly RemoteCohortBuildFailure[];
		}[] = [];

		const run = buildAndRootNixResults(
			{
				readDerivation: (drvPath) => {
					if (drvPath === dependencyDerivation) {
						return Promise.resolve(
							remoteDerivation(
								dependencyDerivation,
								[],
								[
									['out', dependencyOutput],
									['dev', dependencyDevelopment]
								]
							)
						);
					}

					return Promise.resolve(
						remoteDerivation(
							consumerDerivation,
							[[dependencyDerivation, ['out']]],
							[['out', consumerOutput]]
						)
					);
				},
				buildPathsWithResults: (targets) => {
					buildCalls.push([...targets]);

					return Promise.resolve(
						targets.map((target) => {
							if (target === developmentInstallable) {
								return remoteFailure(target);
							}

							const output =
								target === dependencyInstallable
									? dependencyOutput
									: consumerOutput;

							return remoteResult('built', target, output);
						})
					);
				},
				resolveClosure: ownPathClosure,
				addTempRoot: () => Promise.resolve()
			},
			[],
			(results, failures) => {
				publications.push({ results, failures });

				return Promise.resolve();
			},
			{
				copyPaths: [dependencyDerivation, consumerDerivation],
				dependencyBuilds: [
					{ path: dependencyOutput, installables: [dependencyInstallable] },
					{
						path: dependencyDevelopment,
						installables: [developmentInstallable]
					},
					{ path: consumerOutput, installables: [consumerInstallable] }
				],
				copy: () => Promise.resolve()
			}
		);

		await expect(run).rejects.toBeInstanceOf(RemoteCohortBuildFailedError);
		expect({
			buildCalls,
			publications: publications.map(({ results, failures }) => ({
				results,
				failures: failures.map(({ target, kind, outcome }) => ({
					target,
					kind,
					outcome
				}))
			}))
		}).toStrictEqual({
			buildCalls: [
				[dependencyInstallable, developmentInstallable],
				[consumerInstallable]
			],
			publications: [
				{
					results: [
						remoteResult('built', dependencyInstallable, dependencyOutput),
						remoteResult('built', consumerInstallable, consumerOutput)
					],
					failures: [
						{
							target: developmentInstallable,
							kind: 'dependency',
							outcome: 'permanent-failure'
						}
					]
				}
			]
		});
	});

	it('rebuilds a substituted dependency when its target requires provenance', async () => {
		const libraryDerivation = storePathSchema.parse(
			'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv'
		);
		const buildCalls: unknown[] = [];
		const published: NixBuildResult[][] = [];

		await buildAndRootNixResults(
			{
				readDerivation: (drvPath) => Promise.resolve(remoteDerivation(drvPath)),
				queryValidPaths: (paths) => Promise.resolve(paths),
				buildPathsWithResults: (targets, mode) => {
					buildCalls.push({ targets, mode });

					return Promise.resolve([
						remoteResult(mode === 'check' ? 'built' : 'substituted')
					]);
				},
				resolveClosure: ownPathClosure,
				addTempRoot: () => Promise.resolve()
			},
			[derivedPath(libraryQueryInstallable)],
			(results) => {
				published.push([...results]);

				return Promise.resolve();
			},
			{
				copyPaths: [libraryDerivation],
				dependencyBuilds: [
					{
						path: storePathSchema.parse(libraryBuiltPath),
						installables: [derivedPath(libraryQueryInstallable)]
					}
				],
				rebuild: true,
				copy: () => Promise.resolve()
			}
		);

		expect({ buildCalls, published }).toStrictEqual({
			buildCalls: [
				{ targets: [libraryQueryInstallable], mode: 'normal' },
				{ targets: [libraryQueryInstallable], mode: 'check' }
			],
			published: [[remoteResult('built')]]
		});
	});

	it('uses another producer after a dependency build fails', async () => {
		const primaryDerivation = storePathSchema.parse(
			'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv'
		);
		const alternativeDerivation = storePathSchema.parse(
			'/nix/store/2123456789abcdfghijklmnpqrsvwxyz-fallback-app.drv'
		);
		const alternativeInstallable = derivedPath(`${alternativeDerivation}^out`);
		const buildCalls: NixDerivedPathString[] = [];
		const publications: {
			readonly results: readonly NixBuildResult[];
			readonly failures: readonly RemoteCohortBuildFailure[];
			readonly paths: readonly StorePathString[];
		}[] = [];

		await buildAndRootNixResults(
			{
				readDerivation: (drvPath) => Promise.resolve(remoteDerivation(drvPath)),
				buildPathsWithResults: ([target]) => {
					if (target === undefined) {
						throw new Error('The test expected one dependency target');
					}

					buildCalls.push(target);

					return Promise.resolve([
						target === appQueryInstallable
							? remoteFailure(appQueryInstallable)
							: remoteResult('built', alternativeInstallable, appPath)
					]);
				},
				resolveClosure: ownPathClosure,
				addTempRoot: () => Promise.resolve()
			},
			[],
			(results, failures, paths) => {
				publications.push({ results, failures, paths });

				return Promise.resolve();
			},
			{
				copyPaths: [primaryDerivation, alternativeDerivation],
				dependencyBuilds: [
					{
						path: storePathSchema.parse(appPath),
						installables: [
							derivedPath(appQueryInstallable),
							alternativeInstallable
						]
					}
				],
				copy: () => Promise.resolve()
			}
		);

		expect({ buildCalls, publications }).toStrictEqual({
			buildCalls: [appQueryInstallable, alternativeInstallable],
			publications: [
				{
					results: [remoteResult('built', alternativeInstallable, appPath)],
					failures: [],
					paths: [appPath]
				}
			]
		});
	});

	it('uses a producer after another fallback supplies its dependency', async () => {
		const appDerivation = storePathSchema.parse(
			'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv'
		);
		const appFallbackDerivation = storePathSchema.parse(
			'/nix/store/2123456789abcdfghijklmnpqrsvwxyz-fallback-app.drv'
		);
		const libraryDerivation = storePathSchema.parse(
			'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv'
		);
		const libraryFallbackDerivation = storePathSchema.parse(
			'/nix/store/9123456789abcdfghijklmnpqrsvwxyz-fallback-lib.drv'
		);
		const appFallback = derivedPath(`${appFallbackDerivation}^out`);
		const libraryFallback = derivedPath(`${libraryFallbackDerivation}^out`);
		const buildCalls: (readonly NixDerivedPathString[])[] = [];
		const publications: {
			readonly results: readonly NixBuildResult[];
			readonly failures: readonly RemoteCohortBuildFailure[];
			readonly paths: readonly StorePathString[];
		}[] = [];
		let isLibraryAvailable = false;

		await buildAndRootNixResults(
			{
				readDerivation: (drvPath) =>
					Promise.resolve(
						remoteDerivation(
							drvPath,
							drvPath === appFallbackDerivation ? [libraryDerivation] : []
						)
					),
				buildPathsWithResults: (targets) => {
					buildCalls.push(targets);

					if (targets.length > 1) {
						return Promise.resolve([
							remoteFailure(appQueryInstallable),
							remoteFailure(libraryQueryInstallable)
						]);
					}

					if (targets[0] === libraryFallback) {
						isLibraryAvailable = true;

						return Promise.resolve([
							remoteResult('built', libraryFallback, libraryBuiltPath)
						]);
					}

					return Promise.resolve([
						isLibraryAvailable
							? remoteResult('built', appFallback, appPath)
							: remoteFailure(appFallback, 'dependency-failed')
					]);
				},
				resolveClosure: ownPathClosure,
				addTempRoot: () => Promise.resolve()
			},
			[],
			(results, failures, paths) => {
				publications.push({ results, failures, paths });

				return Promise.resolve();
			},
			{
				copyPaths: [
					appDerivation,
					appFallbackDerivation,
					libraryDerivation,
					libraryFallbackDerivation
				],
				dependencyBuilds: [
					{
						path: storePathSchema.parse(appPath),
						installables: [derivedPath(appQueryInstallable), appFallback]
					},
					{
						path: storePathSchema.parse(libraryBuiltPath),
						installables: [
							derivedPath(libraryQueryInstallable),
							libraryFallback
						]
					}
				],
				copy: () => Promise.resolve()
			}
		);

		expect({ buildCalls, publications }).toStrictEqual({
			buildCalls: [
				[appQueryInstallable, libraryQueryInstallable],
				[libraryFallback],
				[appFallback]
			],
			publications: [
				{
					results: [
						remoteResult('built', libraryFallback, libraryBuiltPath),
						remoteResult('built', appFallback, appPath)
					],
					failures: [],
					paths: [appPath, libraryBuiltPath]
				}
			]
		});
	});

	it('removes a dependency failure after a target provides its output', async () => {
		const libraryDerivation = storePathSchema.parse(
			'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv'
		);
		const buildCalls: NixDerivedPathString[] = [];
		const publications: {
			readonly results: readonly NixBuildResult[];
			readonly failures: readonly RemoteCohortBuildFailure[];
			readonly paths: readonly StorePathString[];
		}[] = [];

		await buildAndRootNixResults(
			{
				readDerivation: (drvPath) => Promise.resolve(remoteDerivation(drvPath)),
				buildPathsWithResults: ([target]) => {
					if (target === undefined) {
						throw new Error('The test expected one remote build target');
					}

					buildCalls.push(target);

					return Promise.resolve([
						buildCalls.length === 1 ? remoteFailure() : remoteResult('built')
					]);
				},
				resolveClosure: ownPathClosure,
				addTempRoot: () => Promise.resolve()
			},
			[derivedPath(libraryQueryInstallable)],
			(results, failures, paths) => {
				publications.push({ results, failures, paths });

				return Promise.resolve();
			},
			{
				copyPaths: [libraryDerivation],
				dependencyBuilds: [
					{
						path: storePathSchema.parse(libraryBuiltPath),
						installables: [derivedPath(libraryQueryInstallable)]
					}
				],
				copy: () => Promise.resolve()
			}
		);

		expect({ buildCalls, publications }).toStrictEqual({
			buildCalls: [libraryQueryInstallable, libraryQueryInstallable],
			publications: [
				{
					results: [remoteResult('built')],
					failures: [],
					paths: [libraryBuiltPath]
				}
			]
		});
	});

	it.each([
		{
			name: 'returns a terminal failure',
			dependencyResults: [remoteFailure()],
			errorType: RemoteCohortBuildFailedError,
			expectedFailure: {
				target: derivedPath(libraryQueryInstallable),
				kind: 'dependency',
				outcome: 'permanent-failure'
			}
		},
		{
			name: 'returns no result',
			dependencyResults: [],
			errorType: RemoteCohortProtocolError,
			expectedFailure: {
				target: derivedPath(libraryQueryInstallable),
				kind: 'dependency-protocol',
				outcome: 'no-result'
			}
		}
	])(
		'publishes successful outputs after a dependency $name',
		async ({ dependencyResults, errorType, expectedFailure }) => {
			const appDerivation = storePathSchema.parse(
				'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv'
			);
			const libraryDerivation = storePathSchema.parse(
				'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv'
			);
			const floatingDerivation = storePathSchema.parse(
				'/nix/store/4123456789abcdfghijklmnpqrsvwxyz-float.drv'
			);
			const buildCalls: unknown[] = [];
			const published: {
				readonly results: readonly NixBuildResult[];
				readonly failures: readonly RemoteCohortBuildFailure[];
				readonly publicationPaths: readonly StorePathString[];
				readonly provenanceRebuilds: ReadonlySet<NixDerivedPathString>;
			}[] = [];
			const run = buildAndRootNixResults(
				{
					readDerivation: (drvPath) =>
						Promise.resolve(
							remoteDerivation(
								drvPath,
								drvPath === appDerivation ? [libraryDerivation] : []
							)
						),
					buildPathsWithResults: (targets, mode) => {
						buildCalls.push({ targets, mode });

						return Promise.resolve(
							targets[0] === libraryQueryInstallable
								? dependencyResults
								: [
										remoteResult(
											'built',
											floatingQueryInstallable,
											floatingBuiltPath
										)
									]
						);
					},
					resolveClosure: ownPathClosure,
					addTempRoot: () => Promise.resolve()
				},
				[derivedPath(floatingQueryInstallable)],
				(results, failures, publicationPaths, provenanceRebuilds) => {
					published.push({
						results,
						failures,
						publicationPaths,
						provenanceRebuilds
					});

					return Promise.resolve();
				},
				{
					copyPaths: [appDerivation, libraryDerivation, floatingDerivation],
					dependencyBuilds: [
						{
							path: storePathSchema.parse(appPath),
							installables: [derivedPath(appQueryInstallable)]
						},
						{
							path: storePathSchema.parse(libraryBuiltPath),
							installables: [derivedPath(libraryQueryInstallable)]
						}
					],
					copy: () => Promise.resolve()
				}
			);

			await expect(run).rejects.toThrow(errorType);
			expect({
				buildCalls,
				published: published.map((publication) => ({
					...publication,
					failures: publication.failures.map(({ target, kind, outcome }) => ({
						target,
						kind,
						outcome
					}))
				}))
			}).toStrictEqual({
				buildCalls: [
					{ targets: [libraryQueryInstallable], mode: 'normal' },
					{ targets: [floatingQueryInstallable], mode: 'normal' }
				],
				published: [
					{
						results: [
							remoteResult('built', floatingQueryInstallable, floatingBuiltPath)
						],
						failures: [expectedFailure],
						publicationPaths: [floatingBuiltPath],
						provenanceRebuilds: new Set()
					}
				]
			});
		}
	);

	it('preserves an unexpected result from a dependency batch', async () => {
		const libraryDerivation = storePathSchema.parse(
			'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv'
		);
		const publications: {
			readonly results: readonly NixBuildResult[];
			readonly failures: readonly RemoteCohortBuildFailure[];
		}[] = [];
		const run = buildAndRootNixResults(
			{
				readDerivation: (drvPath) => Promise.resolve(remoteDerivation(drvPath)),
				buildPathsWithResults: () =>
					Promise.resolve([
						remoteResult('built'),
						remoteResult('built', floatingQueryInstallable, floatingBuiltPath)
					]),
				resolveClosure: ownPathClosure,
				addTempRoot: () => Promise.resolve()
			},
			[],
			(results, failures) => {
				publications.push({ results, failures });

				return Promise.resolve();
			},
			{
				copyPaths: [libraryDerivation],
				dependencyBuilds: [
					{
						path: storePathSchema.parse(libraryBuiltPath),
						installables: [derivedPath(libraryQueryInstallable)]
					}
				],
				copy: () => Promise.resolve()
			}
		);

		await expect(run).rejects.toBeInstanceOf(RemoteCohortProtocolError);
		expect(
			publications.map(({ results, failures }) => ({
				results,
				failures: failures.map(({ target, kind, outcome }) => ({
					target,
					kind,
					outcome
				}))
			}))
		).toStrictEqual([
			{
				results: [remoteResult('built')],
				failures: [
					{
						target: floatingQueryInstallable,
						kind: 'dependency-protocol',
						outcome: 'unexpected-result'
					}
				]
			}
		]);
	});

	it('stops inside the rooted session when copying fails', async () => {
		const libraryDerivation = storePathSchema.parse(
			'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv'
		);
		const reason = new Error('remote copy failed');
		const events: string[] = [];
		const run = buildAndRootNixResults(
			{
				readDerivation: () => {
					events.push('read');

					return Promise.resolve(remoteDerivation(libraryDerivation));
				},
				buildPathsWithResults: () => {
					events.push('build');

					return Promise.resolve([]);
				},
				resolveClosure: ownPathClosure,
				addTempRoot: (storePath) => {
					events.push(`root ${storePath}`);

					return Promise.resolve();
				}
			},
			[derivedPath(libraryQueryInstallable)],
			() => {
				events.push('publish');

				return Promise.resolve();
			},
			{
				copyPaths: [libraryDerivation],
				copy: () => {
					events.push('copy');

					return Promise.reject(reason);
				}
			}
		);

		await expect(run).rejects.toBe(reason);
		expect(events).toStrictEqual([`root ${libraryDerivation}`, 'copy']);
	});

	it('matches named-output selections independently of selector order', async () => {
		const requested = derivedPath(
			'/nix/store/4123456789abcdfghijklmnpqrsvwxyz-float.drv^out,dev'
		);
		const returned = derivedPath(
			'/nix/store/4123456789abcdfghijklmnpqrsvwxyz-float.drv^dev,out'
		);
		const published: (readonly NixBuildResult[])[] = [];
		const result = {
			...remoteResult('built', returned, floatingBuiltPath),
			target: returned,
			outcome: {
				kind: 'built' as const,
				outputs: {
					out: storePathSchema.parse(floatingBuiltPath),
					dev: storePathSchema.parse(floatingDevelopmentPath)
				}
			}
		};

		await buildAndRootNixResults(
			{
				readDerivation: (drvPath) => Promise.resolve(remoteDerivation(drvPath)),
				buildPathsWithResults: () => Promise.resolve([result]),
				resolveClosure: ownPathClosure,
				addTempRoot: () => Promise.resolve()
			},
			[requested],
			(builds) => {
				published.push(builds);

				return Promise.resolve();
			}
		);

		expect({
			canonical: canonicalNixDerivedPath(requested),
			published
		}).toStrictEqual({
			canonical: returned,
			published: [[result]]
		});
	});

	it.each([
		{
			name: 'output name',
			outputs: { dev: libraryBuiltPath }
		},
		{
			name: 'output path',
			outputs: { out: floatingBuiltPath }
		}
	])('rejects a keyed result with the wrong $name', async ({ outputs }) => {
		const result: NixBuildResult = {
			...remoteResult('built'),
			outcome: {
				kind: 'built',
				outputs: Object.fromEntries(
					Object.entries(outputs).map(([name, output]) => [
						name,
						storePathSchema.parse(output)
					])
				)
			}
		};
		const published: (readonly NixBuildResult[])[] = [];
		const completed: NixDerivedPathString[] = [];

		const run = buildAndRootNixResults(
			{
				readDerivation: (drvPath) => Promise.resolve(remoteDerivation(drvPath)),
				buildPathsWithResults: () => Promise.resolve([result]),
				resolveClosure: ownPathClosure,
				addTempRoot: () => Promise.resolve()
			},
			[derivedPath(libraryQueryInstallable)],
			(builds) => {
				published.push(builds);

				return Promise.resolve();
			},
			{
				copyPaths: [],
				copy: () => Promise.resolve(),
				onTargetCompleted: (target) => {
					completed.push(target);
				}
			}
		);

		await expect(run).rejects.toBeInstanceOf(RemoteCohortProtocolError);
		expect({ published, completed }).toStrictEqual({
			published: [[]],
			completed: []
		});
	});

	it('continues after a failed target and publishes later survivors before reporting it', async () => {
		const events: string[] = [];

		const run = buildAndRootNixResults(
			{
				readDerivation: (drvPath) => Promise.resolve(remoteDerivation(drvPath)),
				buildPathsWithResults: (targets) => {
					events.push(`build ${targets.join(' ')}`);

					const [target] = targets;

					if (target === floatingQueryInstallable) {
						return Promise.resolve([
							remoteFailure(target, 'dependency-failed')
						]);
					}

					return Promise.resolve(
						target === libraryQueryInstallable ? [remoteResult('built')] : []
					);
				},
				resolveClosure: ownPathClosure,
				addTempRoot: (storePath) => {
					events.push(`root ${storePath}`);

					return Promise.resolve();
				}
			},
			[
				derivedPath(floatingQueryInstallable),
				derivedPath(libraryQueryInstallable)
			],
			(builds) => {
				events.push(`publish ${builds.map((build) => build.target).join(' ')}`);

				return Promise.resolve();
			},
			{
				copyPaths: [],
				copy: () => Promise.resolve(),
				onTargetStarted: (target) => {
					events.push(`started ${target}`);
				},
				onTargetCompleted: (target) => {
					events.push(`completed ${target}`);
				}
			}
		);

		await expect(run).rejects.toMatchObject({
			name: 'RemoteCohortBuildFailedError',
			failures: [
				{
					target: derivedPath(floatingQueryInstallable),
					outcome: 'dependency-failed'
				}
			]
		});

		expect(events).toStrictEqual([
			`root ${libraryBuiltPath}`,
			`root ${floatingBuiltPath}`,
			`started ${floatingQueryInstallable}`,
			`build ${floatingQueryInstallable}`,
			`completed ${floatingQueryInstallable}`,
			`started ${libraryQueryInstallable}`,
			`build ${libraryQueryInstallable}`,
			`root ${libraryBuiltPath}`,
			`completed ${libraryQueryInstallable}`,
			`publish ${libraryQueryInstallable}`
		]);
	});

	it('excludes duplicate and unexpected keyed results before publication', async () => {
		const results = [
			remoteResult('built'),
			remoteResult('built', floatingQueryInstallable, floatingBuiltPath),
			remoteResult(
				'substituted',
				floatingQueryInstallable,
				floatingDevelopmentPath
			),
			remoteResult('already-valid', appQueryInstallable, appPath)
		];
		const events: string[] = [];
		const run = buildAndRootNixResults(
			{
				readDerivation: (drvPath) => Promise.resolve(remoteDerivation(drvPath)),
				buildPathsWithResults: ([target]) =>
					Promise.resolve(
						target === libraryQueryInstallable
							? [results[0], results[3]].filter(
									(result): result is NixBuildResult => result !== undefined
								)
							: results.slice(1, 3)
					),
				resolveClosure: ownPathClosure,
				addTempRoot: (storePath) => {
					events.push(`root ${storePath}`);

					return Promise.resolve();
				}
			},
			[
				derivedPath(libraryQueryInstallable),
				derivedPath(floatingQueryInstallable)
			],
			(builds) => {
				events.push(`publish ${builds.map((build) => build.target).join(' ')}`);

				return Promise.resolve();
			}
		);

		await expect(run).rejects.toMatchObject({
			name: 'RemoteCohortProtocolError',
			failures: [
				{
					target: derivedPath(appQueryInstallable),
					outcome: 'unexpected-result',
					message: 'the daemon returned a result for an unrequested target'
				},
				{
					target: derivedPath(floatingQueryInstallable),
					outcome: 'duplicate-results',
					message: 'the daemon returned 2 results for this target'
				}
			]
		});
		expect(events).toStrictEqual([
			`root ${libraryBuiltPath}`,
			`root ${floatingBuiltPath}`,
			`root ${libraryBuiltPath}`,
			`publish ${libraryQueryInstallable}`
		]);
	});

	it('refuses an all-failed batch without rooting or publishing', async () => {
		const events: string[] = [];
		const run = buildAndRootNixResults(
			{
				readDerivation: (drvPath) => Promise.resolve(remoteDerivation(drvPath)),
				buildPathsWithResults: ([target]) =>
					Promise.resolve([
						target === floatingQueryInstallable
							? remoteFailure(target, 'dependency-failed')
							: remoteFailure()
					]),
				resolveClosure: ownPathClosure,
				addTempRoot: (storePath) => {
					events.push(`root ${storePath}`);

					return Promise.resolve();
				}
			},
			[
				derivedPath(libraryQueryInstallable),
				derivedPath(floatingQueryInstallable)
			],
			() => {
				events.push('publish');

				return Promise.resolve();
			}
		);

		await expect(run).rejects.toMatchObject({
			name: 'RemoteCohortBuildFailedError',
			failures: [
				{
					target: derivedPath(libraryQueryInstallable),
					outcome: 'permanent-failure',
					message: `could not build ${libraryQueryInstallable}`
				},
				{
					target: derivedPath(floatingQueryInstallable),
					outcome: 'dependency-failed',
					message: `could not build ${floatingQueryInstallable}`
				}
			]
		});
		expect(events).toStrictEqual([
			`root ${libraryBuiltPath}`,
			`root ${floatingBuiltPath}`,
			'publish'
		]);
	});

	it('refuses a floating output before starting the remote build', async () => {
		const events: string[] = [];
		const run = buildAndRootNixResults(
			{
				readDerivation: () =>
					Promise.resolve(
						'Derive([("out","","sha256","")],[],[],"x86_64-linux","/bin/sh",[],[])'
					),
				addTempRoot: () => {
					events.push('root');

					return Promise.resolve();
				},
				resolveClosure: ownPathClosure,
				buildPathsWithResults: () => {
					events.push('build');

					return Promise.resolve([]);
				}
			},
			[derivedPath(floatingQueryInstallable)],
			() => Promise.resolve()
		);

		await expect(run).rejects.toBeInstanceOf(RemoteBuildOutputPathUnknownError);
		expect(events).toStrictEqual([]);
	});

	it('refuses an output that its derivation does not declare', async () => {
		const run = buildAndRootNixResults(
			{
				readDerivation: () =>
					Promise.resolve(
						`Derive([("out","${libraryBuiltPath}","","")],[],[],"x86_64-linux","/bin/sh",[],[])`
					),
				addTempRoot: () => Promise.resolve(),
				resolveClosure: ownPathClosure,
				buildPathsWithResults: () => Promise.resolve([])
			},
			[`${libraryQueryInstallable.slice(0, -3)}dev` as NixDerivedPathString],
			() => Promise.resolve()
		);

		await expect(run).rejects.toBeInstanceOf(RemoteBuildOutputUndeclaredError);
	});
});

function parseJson(text: string): unknown {
	return JSON.parse(text);
}

const measuredCapacity = { available: 1000, capacity: 2000, headroom: 100 };

function planCohortSuccess(
	options: {
		capacity?: unknown;
		buildSet?: readonly string[];
		dependencyBuilds?: readonly {
			readonly path: StorePathString;
			readonly installables: readonly NixDerivedPathString[];
			readonly requiredBy: readonly NixDerivedPathString[];
		}[];
		dependencyCopies?: readonly {
			readonly path: StorePathString;
			readonly requiredBy: readonly NixDerivedPathString[];
		}[];
		rebuildSet?: readonly string[];
		availability?: {
			readonly attachOnly?: readonly string[];
			readonly publishByReference?: readonly string[];
			readonly closureTargets?: readonly string[];
			readonly baseServed?: readonly StorePathString[];
		};
	} = {}
): readonly ReporterResultEvent[] {
	const capacity = options.capacity ?? measuredCapacity;
	const buildSet = options.buildSet ?? [libraryQueryInstallable];
	const dependencyBuilds = options.dependencyBuilds ?? [];
	const dependencyCopies = options.dependencyCopies ?? [];
	const rebuildSet = options.rebuildSet ?? [];
	const availability = options.availability ?? {};
	return [
		{
			kind: 'plan-cohort',
			data: {
				partition: {
					attachOnly: availability.attachOnly ?? [appPath],
					publishByReference: availability.publishByReference ?? [],
					closureTargets: availability.closureTargets ?? [],
					leftUpstream: [leftUpstreamPath, ...(availability.baseServed ?? [])],
					...(availability.baseServed !== undefined && {
						baseServed: availability.baseServed
					}),
					alreadyValid: [appPath],
					buildSet,
					rebuildSet,
					dependencyBuilds,
					dependencyCopies,
					counts: { willBuild: 1, willSubstitute: 0, unknown: 0 },
					downloadSize: 100,
					narSize: 200,
					unknownCount: 0,
					ceiling: { value: 5, source: 'configured' }
				},
				capacity
			}
		}
	];
}

function planReprobeSuccess(
	withdrawn: readonly Record<string, unknown>[] = [],
	buildSet: readonly string[] = [libraryQueryInstallable]
): readonly ReporterResultEvent[] {
	return [{ kind: 'plan-reprobe', data: { buildSet, withdrawn } }];
}

// A cohort that publishes refuses an earlier CLI before it builds. Any other
// cohort refuses it when it first runs the CLI, which is to plan the cohort.
// Returns the version fields of the refusal, or `error` when the action failed
// in another way.
function versionRefusal(error: unknown): unknown {
	const refusal = error instanceof CohortPlanCommandError ? error.cause : error;

	return refusal instanceof CliVersionError
		? { minimumVersion: refusal.minimumVersion, version: refusal.version }
		: error;
}

// Returns independently configured results for the plan and re-probe commands.
function cupboardStub(
	answers: {
		readonly plan?: readonly ReporterResultEvent[];
		readonly reprobe?: readonly ReporterResultEvent[];
	} = {}
): typeof runCupboard {
	return (_binaryPath, arguments_) => {
		if (arguments_[1] !== 'plan') {
			return Promise.resolve([]);
		}

		return Promise.resolve(
			arguments_[2] === 'cohort'
				? (answers.plan ?? planCohortSuccess())
				: (answers.reprobe ?? planReprobeSuccess())
		);
	};
}

function noop(): void {
	// Intentionally empty test callback.
}

interface RecordedProgress {
	readonly total: number;
	completed: number;
}

// Records warnings, informational messages, and progress updates.
function recordingReporter(
	warnings: string[],
	progress: RecordedProgress[] = [],
	information: string[] = [],
	warningMessages: { label: string; message: string | undefined }[] = [],
	phaseFacts?: { phase: string; label: string; value: string }[]
): Reporter {
	return {
		phase: (label, body) =>
			Promise.resolve(
				body({
					fact(factLabel, value) {
						phaseFacts?.push({
							phase: label,
							label: factLabel,
							value: String(value)
						});
					},
					warn: noop,
					result: noop
				})
			),
		progress: (_label, options, body) => {
			const recorded = { total: options.total, completed: 0 };
			progress.push(recorded);

			return Promise.resolve(
				body({
					advance(step = 1) {
						recorded.completed += step;
					},
					fact: noop,
					warn: noop
				})
			);
		},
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
		warn(label, options) {
			warnings.push(label);
			warningMessages.push({ label, message: options?.value });
		},
		info(message) {
			information.push(message);
		},
		success: noop,
		step: noop,
		error: noop
	};
}

describe('buildCohortAction', () => {
	let directory: string;
	let environment: Environment;

	beforeEach(async () => {
		directory = await mkdtemp(path.join(tmpdir(), 'cupboard-build-cohort-'));
		environment = { RUNNER_TEMP: directory, GITHUB_OUTPUT: '' };
	});

	afterEach(async () => {
		await rm(directory, { recursive: true, force: true });
	});

	it.each([
		{ remote: true, builders: undefined },
		{ remote: false, builders: 'ssh-ng://builder x86_64-linux' }
	])(
		'rejects remote dispatch before planning a rebuild: $remote $builders',
		async ({ remote, builders }) => {
			const runCupboardMock = vi.fn<typeof runCupboard>(cupboardStub());
			await expect(
				buildCohortAction(
					{
						...baseOptions(),
						cohortJson: remotelyQueryableCohortJson({ remote }),
						build: 'rebuild'
					},
					{
						environment,
						dependencies: {
							runCupboard: runCupboardMock,
							buildSettings: {
								systems: ['x86_64-linux'],
								features: [],
								...(builders !== undefined && { builders })
							}
						}
					}
				)
			).rejects.toStrictEqual(new BuildRebuildRemoteDispatchError());
			expect(runCupboardMock.mock.calls).toStrictEqual([]);
		}
	);

	it('rejects a planned remote target that is not a derivation', async () => {
		await expect(
			buildCohortAction(
				{
					...baseOptions(),
					cohortJson: cohortJson({
						queryInstallables: [appPath, undefined, undefined]
					}),
					store: 'ssh-ng://build@example.test'
				},
				{ environment }
			)
		).rejects.toBeInstanceOf(PlannedTargetNotDerivationError);
	});

	it.each([
		{ name: 'the local store', store: undefined },
		{
			name: 'a non-publishing remote store',
			store: 'ssh-ng://build@example.test'
		}
	])(
		'materialises planned derivations under temp roots before planning against $name',
		async ({ store }) => {
			const sequence: string[] = [];
			const plan = cupboardStub({
				plan: planCohortSuccess({ capacity: measuredCapacity, buildSet: [] }),
				reprobe: planReprobeSuccess([], [])
			});
			const runCupboardMock = vi.fn<typeof runCupboard>(
				(binaryPath, arguments_, passedEnvironment, dependencies) => {
					sequence.push(`plan ${arguments_[2] ?? ''}`);

					return plan(binaryPath, arguments_, passedEnvironment, dependencies);
				}
			);
			const runNixDerivationShow = vi.fn(
				(
					installables: readonly string[],
					options?: {
						signal?: AbortSignal;
						isRecursive?: boolean;
						dependencies?: NixDerivationShowDependencies;
					}
				) => {
					const isRecursive = options?.isRecursive ?? true;
					sequence.push(
						`evaluate ${isRecursive ? 'recursive' : 'root'} ${installables.join(',')}`
					);

					return Promise.resolve(evaluatedDerivations(installables));
				}
			);
			const materialiseGraph = (
				installables: readonly string[]
			): Promise<void> => {
				sequence.push(`materialise ${installables.join(',')}`);

				return Promise.resolve();
			};
			const withLocalDerivationRoots: WithLocalDerivationRoots = async (
				derivations,
				use
			) => {
				sequence.push(`root ${derivations.join(',')}`);

				const result = await use();

				sequence.push('unroot');

				return result;
			};

			await buildCohortAction(
				{
					...baseOptions(),
					cohortJson: cohortJson({
						attrs: ['.#packages.x86_64-linux.app'],
						installables: ['.#packages.x86_64-linux.app^out'],
						queryInstallables: [appQueryInstallable],
						expectedPaths: [appPath],
						roots: ['github:owner/repo/main/app']
					}),
					...(store !== undefined && { store })
				},
				{
					environment,
					dependencies: {
						runCupboard: runCupboardMock,
						runNixDerivationShow,
						materialiseDerivationGraph: materialiseGraph,
						withLocalDerivationRoots
					}
				}
			);

			// The roots must span planning and the build: a daemon running
			// automatic GC may otherwise collect the materialised derivations
			// before they are used.
			expect(sequence).toStrictEqual([
				'root /nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv',
				'materialise .#packages.x86_64-linux.app^out',
				'evaluate root .#packages.x86_64-linux.app^out',
				'plan cohort',
				'unroot'
			]);
		}
	);

	describe('with the plan job derivations', () => {
		const archive =
			'/runner/temp/cupboard-derivations/cupboard-derivations.tar';
		const appCohortJson = cohortJson({
			attrs: ['.#packages.x86_64-linux.app'],
			installables: ['.#packages.x86_64-linux.app^out'],
			queryInstallables: [appQueryInstallable],
			expectedPaths: [appPath],
			roots: ['github:owner/repo/main/app']
		});

		function recordingDependencies(
			sequence: string[],
			importClosure: BuildCohortDependencies['importEncryptedDerivations']
		): BuildCohortDependencies {
			const plan = cupboardStub({
				plan: planCohortSuccess({ capacity: measuredCapacity, buildSet: [] }),
				reprobe: planReprobeSuccess([], [])
			});

			return {
				runCupboard: vi.fn<typeof runCupboard>(
					(binaryPath, arguments_, passedEnvironment, dependencies) => {
						sequence.push(`plan ${arguments_[2] ?? ''}`);

						return plan(
							binaryPath,
							arguments_,
							passedEnvironment,
							dependencies
						);
					}
				),
				runNixDerivationShow: (installables) => {
					sequence.push(`evaluate ${installables.join(',')}`);

					return Promise.resolve(evaluatedDerivations(installables));
				},
				materialiseDerivationGraph: (installables) => {
					sequence.push(`materialise ${installables.join(',')}`);

					return Promise.resolve();
				},
				withLocalDerivationRoots: async (derivations, use) => {
					sequence.push(`root ${derivations.join(',')}`);

					const result = await use();

					sequence.push('unroot');

					return result;
				},
				...(importClosure !== undefined && {
					importEncryptedDerivations: importClosure
				})
			};
		}

		it.each([
			{ name: 'the local store', store: undefined },
			{
				name: 'a non-publishing remote store',
				store: 'ssh-ng://build@example.test'
			}
		])(
			'imports the planned derivations under temp roots without evaluating them against $name',
			async ({ store }) => {
				const sequence: string[] = [];

				await buildCohortAction(
					{
						...baseOptions(),
						cohortJson: appCohortJson,
						derivationCacheFile: archive,
						...(store !== undefined && { store })
					},
					{
						environment: { ...environment, DERIVATION_TICKET: 'from-plan' },
						dependencies: recordingDependencies(
							sequence,
							(archiveFile, derivations, cacheDirectory, _access, ticket) => {
								expect(ticket).toBe('from-plan');
								sequence.push(
									`import ${archiveFile} ${derivations.join(',')} into ${cacheDirectory}`
								);

								return Promise.resolve({
									archivePaths: 2000,
									decryptMs: 10,
									unpackMs: 1,
									verifyMs: 1,
									copyMs: 2
								});
							}
						)
					}
				);

				expect(sequence).toStrictEqual([
					'root /nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv',
					`import ${archive} /nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv into ${path.join(directory, 'cupboard-derivation-cache-cohort-x86_64-linux-ubuntu-latest-remote-abc123')}`,
					'plan cohort',
					'unroot'
				]);
			}
		);

		it('fails the cohort without evaluating when the import fails', async () => {
			const sequence: string[] = [];
			const failure = new DerivationClosureImportError(archive, {
				cause: new CommandFailedError('nix copy', 1)
			});

			await expect(
				buildCohortAction(
					{
						...baseOptions(),
						cohortJson: appCohortJson,
						derivationCacheFile: archive
					},
					{
						environment,
						dependencies: recordingDependencies(sequence, () => {
							sequence.push('import');

							return Promise.reject(failure);
						})
					}
				)
			).rejects.toBe(failure);
			expect(sequence).toStrictEqual([
				'root /nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv',
				'import'
			]);
		});
	});

	it.each([
		{
			name: 'a destination access key',
			options: {},
			variables: { ACCESS_KEY: destinationAccessKey }
		},
		{
			name: 'a reuse view access key',
			options: { reuseView: 'pr-view' },
			variables: { VIEW_ACCESS_KEY: viewAccessKey }
		},
		{
			name: 'a destination access key set as an environment variable',
			options: {},
			variables: { CUPBOARD_ACCESS_KEY: destinationAccessKey }
		},
		{
			name: 'a reuse view access key set as an environment variable',
			options: { reuseView: 'pr-view' },
			variables: { CUPBOARD_VIEW_ACCESS_KEY: viewAccessKey }
		},
		{
			name: 'a reference source access key set as an environment variable',
			options: {
				referenceSource: 'https://cache.example.test/t/acme/cache/source'
			},
			variables: { CUPBOARD_VIEW_ACCESS_KEY: viewAccessKey }
		},
		{
			name: 'a destination access key and no queryable member',
			options: {
				cohortJson: cohortJson({
					queryInstallables: [undefined, undefined, undefined]
				}),
				publish: 'outputs'
			},
			variables: { ACCESS_KEY: destinationAccessKey }
		},
		{
			name: 'a reuse view key for the dependency pass and no queryable member',
			options: {
				cohortJson: cohortJson({
					queryInstallables: [undefined, undefined, undefined]
				}),
				reuseView: 'pr-view',
				runRoot: 'github:owner/repo/_cupboard-run/1',
				publish: 'outputs'
			},
			variables: { CUPBOARD_VIEW_ACCESS_KEY: viewAccessKey }
		}
	])(
		'refuses a CLI that reads no access key from its environment for $name',
		async ({ options, variables }) => {
			const runCupboardMock = vi.fn<typeof runCupboard>(cupboardStub());
			const inspectVersion = vi.fn(() => Promise.resolve('v0.0.55'));
			let error: unknown;

			try {
				await buildCohortAction(
					{ ...baseOptions(), ...options },
					{
						environment: { ...environment, ...variables },
						dependencies: { runCupboard: runCupboardMock, inspectVersion }
					}
				);
			} catch (error_) {
				error = error_;
			}

			expect({
				error: versionRefusal(error),
				inspected: inspectVersion.mock.calls,
				cupboardCalls: runCupboardMock.mock.calls
			}).toStrictEqual({
				error: { minimumVersion: 'v0.0.56', version: 'v0.0.55' },
				inspected: [['/opt/cupboard/cupboard', undefined]],
				cupboardCalls: []
			});
		}
	);

	it.each([
		{ options: {}, variable: 'CUPBOARD_ACCESS_KEY' },
		{ options: { reuseView: 'pr-view' }, variable: 'CUPBOARD_VIEW_ACCESS_KEY' }
	])(
		'rejects an access token set in $variable',
		async ({ options, variable }) => {
			const runCupboardMock = vi.fn<typeof runCupboard>(cupboardStub());
			const inspectVersion = vi.fn(() => Promise.resolve('v0.0.55'));
			let error: unknown;

			try {
				await buildCohortAction(
					{ ...baseOptions(), ...options },
					{
						environment: {
							...environment,
							[variable]: 'eyJhbGciOiJFZERTQSJ9.e30.signature'
						},
						dependencies: { runCupboard: runCupboardMock, inspectVersion }
					}
				);
			} catch (error_) {
				error = error_;
			}

			expect({
				error:
					error instanceof AccessKeyInvalidError
						? { source: error.source }
						: error,
				inspected: inspectVersion.mock.calls,
				cupboardCalls: runCupboardMock.mock.calls
			}).toStrictEqual({
				error: { source: variable },
				inspected: [],
				cupboardCalls: []
			});
		}
	);

	it.each([
		{
			name: 'a reuse view key without a reuse view',
			options: {},
			variables: { VIEW_ACCESS_KEY: viewAccessKey }
		},
		{
			name: 'a reuse view variable without a reuse view',
			options: {},
			variables: { CUPBOARD_VIEW_ACCESS_KEY: viewAccessKey }
		},
		{
			name: 'empty key variables',
			options: { reuseView: 'pr-view' },
			variables: { CUPBOARD_ACCESS_KEY: '', CUPBOARD_VIEW_ACCESS_KEY: '' }
		}
	])('refuses an earlier CLI with $name', async ({ options, variables }) => {
		const runCupboardMock = vi.fn<typeof runCupboard>(cupboardStub());
		const inspectVersion = vi.fn(() => Promise.resolve('v0.0.55'));
		let error: unknown;

		try {
			await buildCohortAction(
				{ ...baseOptions(), ...options },
				{
					environment: { ...environment, ...variables },
					dependencies: { runCupboard: runCupboardMock, inspectVersion }
				}
			);
		} catch (error_) {
			error = error_;
		}

		expect({
			error: versionRefusal(error),
			inspected: inspectVersion.mock.calls,
			cupboardCalls: runCupboardMock.mock.calls
		}).toStrictEqual({
			error: { minimumVersion: 'v0.0.56', version: 'v0.0.55' },
			inspected: [['/opt/cupboard/cupboard', undefined]],
			cupboardCalls: []
		});
	});

	it.each([
		{
			name: 'with OIDC',
			variables: {},
			credential: ['--github-oidc', '--audience', 'cupboard-aud']
		},
		{
			name: 'with an access key',
			variables: { CUPBOARD_ACCESS_KEY: destinationAccessKey },
			credential: []
		}
	])(
		'passes the audience to plan cohort only once and only $name',
		async ({ variables, credential }) => {
			const runCupboardMock = vi.fn<typeof runCupboard>(cupboardStub());

			await buildCohortAction(
				{ ...baseOptions(), audience: 'cupboard-aud' },
				{
					environment: { ...environment, ...variables },
					dependencies: {
						runCupboard: runCupboardMock,
						runNixBuild: () =>
							Promise.resolve({
								paths: [libraryBuiltPath, floatingBuiltPath],
								status: 0,
								copiedFrom: new Map()
							}),
						inspectVersion: () => Promise.resolve('v0.0.56')
					}
				}
			);

			const [call] = runCupboardMock.mock.calls;
			const arguments_ = call?.[1] ?? [];

			expect(
				arguments_.filter(
					(argument, index) =>
						argument === '--github-oidc' ||
						argument === '--audience' ||
						arguments_[index - 1] === '--audience'
				)
			).toStrictEqual(credential);
		}
	);

	it.each(credentialSources)(
		'drives the partition from a single plan-cohort invocation with the credentials from $source',
		async ({ options, variables }) => {
			const runCupboardMock = vi.fn<typeof runCupboard>(cupboardStub());
			const runNixBuild = vi.fn((_installables: readonly string[]) =>
				Promise.resolve({
					paths: [libraryBuiltPath, floatingBuiltPath],
					status: 0,
					copiedFrom: new Map()
				})
			);

			await buildCohortAction(
				{ ...baseOptions(), reuseView: 'pr-view', ...options },
				{
					environment: { ...environment, ...variables },
					dependencies: {
						runCupboard: runCupboardMock,
						runNixBuild,
						inspectVersion: () => Promise.resolve('v0.0.56')
					}
				}
			);

			expect(runCupboardMock).toHaveBeenCalledTimes(1);

			const call = runCupboardMock.mock.calls[0];

			if (call === undefined) {
				throw new Error('runCupboard was not called');
			}

			const [binaryPath, arguments_, passedEnvironment] = call;
			const targetsFileIndex = arguments_.indexOf('--targets-file');
			const targetsFile = arguments_[targetsFileIndex + 1] ?? '';
			const targetsFileContents = await readFile(targetsFile, 'utf8');

			expect({
				binaryPath,
				passedEnvironment,
				argumentsWithoutFilePaths: arguments_.filter(
					(value) => !value.startsWith(directory)
				),
				targetsFile: parseJson(targetsFileContents)
			}).toStrictEqual({
				binaryPath: '/opt/cupboard/cupboard',
				passedEnvironment: {
					...environment,
					...variables,
					CUPBOARD_VIEW_ACCESS_KEY: viewAccessKey,
					CUPBOARD_ACCESS_KEY: destinationAccessKey
				},
				argumentsWithoutFilePaths: [
					'--no-colour',
					'plan',
					'cohort',
					canonicalHref(new URL('https://cache.example.test/t/acme')),
					'--targets-file',
					'--plan-file',
					'--build',
					'missing',
					'--substituter',
					'leave',
					'--publish',
					'none',
					'--reuse-view',
					'pr-view'
				],
				targetsFile: {
					targets: [
						{
							attr: '.#packages.x86_64-linux.app',
							installable: appQueryInstallable,
							expectedPath: appPath,
							root: 'github:owner/repo/main/app'
						},
						{
							attr: '.#packages.x86_64-linux.lib',
							installable: libraryQueryInstallable,
							root: 'github:owner/repo/main/lib'
						}
					]
				}
			});

			expect(runNixBuild).toHaveBeenCalledExactlyOnceWith(
				[libraryQueryInstallable, '.#packages.x86_64-linux.floating^out'],
				'',
				'',
				outLinkDirectory(directory),
				{ signal: undefined }
			);

			const inputs = resolveBuildCohortInputs(baseOptions(), environment);
			const targetPathsRaw = await readFile(inputs.targetPathsFile, 'utf8');
			const intermediatePathsRaw = await readFile(
				inputs.intermediatePathsFile,
				'utf8'
			);
			const referencePathsRaw = await readFile(
				inputs.referencePathsFile,
				'utf8'
			);
			const leftUpstreamRaw = await readFile(inputs.leftUpstreamFile, 'utf8');
			const countsRaw = await readFile(inputs.countsFile, 'utf8');

			expect({
				targetPaths: targetPathsRaw.trim(),
				intermediatePaths: intermediatePathsRaw,
				referencePaths: referencePathsRaw.trim(),
				leftUpstream: parseJson(leftUpstreamRaw),
				counts: parseJson(countsRaw)
			}).toStrictEqual({
				targetPaths: [appPath, floatingBuiltPath, libraryBuiltPath]
					.toSorted((left, right) => left.localeCompare(right))
					.join('\n'),
				intermediatePaths: '',
				referencePaths: '',
				leftUpstream: { leftUpstream: [leftUpstreamPath] },
				counts: {
					partition: {
						counts: { willBuild: 1, willSubstitute: 0, unknown: 0 },
						downloadSize: 100,
						narSize: 200,
						unknownCount: 0,
						ceiling: { value: 5, source: 'configured' }
					},
					capacity: measuredCapacity
				}
			});
		}
	);

	it('passes the build and substituter choices to the cohort planner', async () => {
		const calls: (readonly string[])[] = [];
		const runCupboardMock = vi.fn<typeof runCupboard>(
			(binaryPath, arguments_, passedEnvironment) => {
				calls.push(arguments_);

				return cupboardStub()(binaryPath, arguments_, passedEnvironment);
			}
		);

		await buildCohortAction(
			{ ...baseOptions(), substituter: 'copy' },
			{
				environment,
				dependencies: {
					runCupboard: runCupboardMock,
					runNixBuild: vi.fn(() =>
						Promise.resolve({
							paths: [libraryBuiltPath],
							status: 0,
							copiedFrom: new Map()
						})
					)
				}
			}
		);

		expect(calls.find((arguments_) => arguments_[1] === 'plan')).toStrictEqual([
			'--no-colour',
			'plan',
			'cohort',
			'https://cache.example.test/t/acme',
			'--targets-file',
			path.join(
				directory,
				'cupboard-plan-cohort-targets-cohort-x86_64-linux-ubuntu-latest-remote-abc123.json'
			),
			'--plan-file',
			path.join(
				directory,
				'cupboard-plan-cohort-cohort-x86_64-linux-ubuntu-latest-remote-abc123.json'
			),
			'--github-oidc',
			'--build',
			'missing',
			'--substituter',
			'copy',
			'--publish',
			'none'
		]);
	});

	it.each([
		{
			name: 'a plan that expected no build',
			cohort: remotelyQueryableCohortJson({ mayBuild: false }),
			completeTargets: true
		},
		{
			name: 'a plan that may build',
			cohort: remotelyQueryableCohortJson({ mayBuild: true }),
			completeTargets: false
		},
		{
			name: 'members that did not evaluate',
			cohort: cohortJson({ mayBuild: false }),
			completeTargets: false
		}
	])(
		'tells the cohort planner that its targets are complete only for $name',
		async ({ cohort, completeTargets }) => {
			const calls: (readonly string[])[] = [];

			await buildCohortAction(
				{ ...baseOptions(), cohortJson: cohort },
				{
					environment,
					dependencies: {
						runCupboard: (binaryPath, arguments_, passedEnvironment) => {
							calls.push(arguments_);

							return cupboardStub()(binaryPath, arguments_, passedEnvironment);
						},
						runNixBuild: () =>
							Promise.resolve({
								paths: [libraryBuiltPath],
								status: 0,
								copiedFrom: new Map()
							}),
						reporter: recordingReporter([])
					}
				}
			);

			expect(
				calls.find((arguments_) => arguments_[1] === 'plan')
			).toStrictEqual([
				'--no-colour',
				'plan',
				'cohort',
				'https://cache.example.test/t/acme',
				'--targets-file',
				path.join(
					directory,
					'cupboard-plan-cohort-targets-cohort-x86_64-linux-ubuntu-latest-remote-abc123.json'
				),
				'--plan-file',
				path.join(
					directory,
					'cupboard-plan-cohort-cohort-x86_64-linux-ubuntu-latest-remote-abc123.json'
				),
				'--github-oidc',
				'--build',
				'missing',
				'--substituter',
				'leave',
				'--publish',
				'none',
				...(completeTargets ? ['--complete-targets'] : [])
			]);
		}
	);

	it('builds only the installables in the plan build set', async () => {
		const runNixBuild = vi.fn((installables: readonly string[]) =>
			Promise.resolve({
				paths: installables.includes(libraryQueryInstallable)
					? [libraryBuiltPath]
					: [],
				status: 0,
				copiedFrom: new Map()
			})
		);

		await buildCohortAction(
			{
				...baseOptions(),
				cohortJson: remotelyQueryableCohortJson(),
				build: 'missing'
			},
			{
				environment,
				dependencies: {
					runCupboard: vi.fn<typeof runCupboard>(cupboardStub()),
					runNixBuild
				}
			}
		);

		const inputs = resolveBuildCohortInputs(baseOptions(), environment);
		const targetPaths = await readFile(inputs.targetPathsFile, 'utf8');

		expect({
			builtInstallables: runNixBuild.mock.calls.map((call) => call[0]),
			targetPaths: targetPaths.trim().split('\n')
		}).toStrictEqual({
			builtInstallables: [[libraryQueryInstallable]],
			targetPaths: [appPath, libraryBuiltPath]
		});
	});

	it.each(['', 'ssh-ng://build@example.test'])(
		'rebuilds a build-only cohort in store %s',
		async (store) => {
			const runNixBuild = vi.fn(() =>
				Promise.resolve({
					paths: [libraryBuiltPath],
					status: 0,
					copiedFrom: new Map()
				})
			);

			await buildCohortAction(
				{
					...baseOptions(),
					cohortJson: remotelyQueryableCohortJson({ remote: store !== '' }),
					publish: 'none',
					build: 'rebuild',
					store
				},
				{
					environment,
					dependencies: {
						runCupboard: vi.fn<typeof runCupboard>(cupboardStub()),
						runNixBuild
					}
				}
			);

			expect(runNixBuild.mock.calls).toStrictEqual([
				[
					[libraryQueryInstallable],
					'',
					store,
					outLinkDirectory(directory),
					{ signal: undefined, rebuild: true }
				]
			]);
		}
	);

	it.each([
		{ name: 'ordinary publication', requireProvenance: false },
		{ name: 'provenance publication', requireProvenance: true }
	])(
		'allows attestation after settling a streamed multi-output survivor during $name',
		async ({ requireProvenance }) => {
			const dependencyPath = storePathSchema.parse(
				'/nix/store/5123456789abcdfghijklmnpqrsvwxyz-dependency'
			);
			const multiOutputInstallable = '.#packages.x86_64-linux.floating^out,dev';
			const multiOutputQueryInstallable =
				'/nix/store/4123456789abcdfghijklmnpqrsvwxyz-float.drv^out,dev';
			const runNixBuild = vi.fn((installables: readonly string[]) => {
				if (installables[0] === multiOutputInstallable) {
					return Promise.resolve({
						paths: [floatingBuiltPath, floatingDevelopmentPath],
						status: 0,
						copiedFrom: new Map()
					});
				}

				return Promise.reject(
					new Error('the failed target must not be rebuilt')
				);
			});
			const calls: (readonly string[])[] = [];
			const progress: RecordedProgress[] = [];
			const failure = new CupboardReportedError(1, [], undefined, true);
			const runCupboardMock = vi.fn<typeof runCupboard>(
				async (binaryPath, arguments_, passedEnvironment) => {
					calls.push(arguments_);

					if (arguments_[1] !== 'build-push') {
						return cupboardStub({
							plan: planCohortSuccess({
								capacity: measuredCapacity,
								buildSet: [libraryQueryInstallable, multiOutputQueryInstallable]
							}),
							reprobe: planReprobeSuccess(
								[],
								[libraryQueryInstallable, multiOutputQueryInstallable]
							)
						})(binaryPath, arguments_, passedEnvironment);
					}

					const receiptFile =
						arguments_[arguments_.indexOf('--receipt-file') + 1] ?? '';
					const subjects = requireProvenance
						? [floatingBuiltPath, floatingDevelopmentPath].map((storePath) => ({
								origin: 'built',
								storePath,
								narHash: 'aa'.repeat(32),
								derivation:
									'/nix/store/4123456789abcdfghijklmnpqrsvwxyz-float.drv',
								buildStore: 'auto',
								verification: 'local'
							}))
						: [
								{
									origin: 'built',
									storePath: dependencyPath,
									narHash: 'bb'.repeat(32),
									derivation:
										'/nix/store/6123456789abcdfghijklmnpqrsvwxyz-dependency.drv',
									buildStore: 'auto',
									verification: 'local'
								}
							];
					await writeFile(
						receiptFile,
						`${JSON.stringify({
							version: 3,
							paths: [
								floatingBuiltPath,
								floatingDevelopmentPath,
								dependencyPath
							],
							subjects,
							childExitStatus: 1,
							terminalFailure: {
								kind: 'target-build',
								failedTargets: [libraryQueryInstallable]
							}
						})}\n`
					);

					throw failure;
				}
			);

			await expect(
				buildCohortAction(
					{
						...baseOptions(),
						cohortJson: remotelyQueryableCohortJson({
							remote: false,
							installables: [
								'.#packages.x86_64-linux.app^out',
								'.#packages.x86_64-linux.lib^out',
								multiOutputInstallable
							],
							queryInstallables: [
								appQueryInstallable,
								libraryQueryInstallable,
								multiOutputQueryInstallable
							]
						}),
						publish: 'outputs',
						bestEffort: 'true',
						...(requireProvenance && { build: 'rebuild' })
					},
					{
						environment,
						dependencies: {
							runCupboard: runCupboardMock,
							runNixBuild,
							reporter: recordingReporter([], progress)
						}
					}
				)
			).resolves.toBeUndefined();
			const inputs = resolveBuildCohortInputs(baseOptions(), environment);
			const targetPaths = await readFile(inputs.targetPathsFile, 'utf8');

			expect({
				runNixBuildInstallables: runNixBuild.mock.calls.map((call) => call[0]),
				commands: calls.map((arguments_) => arguments_[1]),
				rootRetention: calls
					.filter((arguments_) => arguments_[1] === 'push')
					.map((arguments_) =>
						arguments_.includes('--root') ? 'root' : 'no-retain'
					),
				targetPaths: targetPaths.trim().split('\n')
			}).toStrictEqual({
				runNixBuildInstallables: [[multiOutputInstallable]],
				commands: ['plan', 'build-push', 'push', 'push'],
				rootRetention: ['root', 'root'],
				targetPaths: [appPath, floatingBuiltPath, floatingDevelopmentPath]
			});
			expect(progress).toStrictEqual([{ total: 1, completed: 1 }]);

			if (!requireProvenance) {
				return;
			}

			const receipt = buildReceiptV3Schema.parse(
				JSON.parse(await readFile(inputs.receiptFile, 'utf8'))
			);
			const survivors = [floatingBuiltPath, floatingDevelopmentPath].map(
				(storePath) => ({ storePath, sha256: 'aa'.repeat(32) })
			);

			expect(provenancedSubjects(receipt)).toStrictEqual({
				subjects: survivors,
				built: survivors,
				reproduced: [],
				skipped: [dependencyPath]
			});
		}
	);

	it.each([
		{
			name: 'command failure',
			status: 76,
			paths: [],
			expected: {
				name: 'CommandFailedError',
				message: 'nix build failed with status 76'
			}
		},
		{
			name: 'empty result',
			status: 0,
			paths: [],
			expected: { name: 'LocalBuildOutputsMissingError' }
		},
		{
			name: 'unrelated output',
			status: 0,
			paths: [referencePath],
			expected: { name: 'LocalBuildOutputsOutsideCohortError' }
		}
	])(
		'refuses a survivor resolution $name after excluding failed targets',
		async ({ status, paths, expected }) => {
			const failure = new CupboardReportedError(1, [], undefined, true);
			const runCupboardMock = vi.fn<typeof runCupboard>(
				async (binaryPath, arguments_, passedEnvironment) => {
					if (arguments_[1] !== 'build-push') {
						return cupboardStub()(binaryPath, arguments_, passedEnvironment);
					}
					await writeFile(
						argumentValue(arguments_, '--receipt-file') ?? '',
						JSON.stringify({
							version: 3,
							paths: [floatingBuiltPath],
							subjects: [],
							childExitStatus: 1,
							terminalFailure: {
								kind: 'target-build',
								failedTargets: [libraryQueryInstallable]
							}
						})
					);
					throw failure;
				}
			);
			const runNixBuildMock = vi.fn<typeof runNixBuild>(() =>
				Promise.resolve({ paths, status, copiedFrom: new Map() })
			);

			await expect(
				buildCohortAction(
					{ ...baseOptions(), publish: 'outputs', bestEffort: 'true' },
					{
						environment,
						dependencies: {
							runCupboard: runCupboardMock,
							runNixBuild: runNixBuildMock
						}
					}
				)
			).rejects.toMatchObject(expected);
			expect({
				commands: runCupboardMock.mock.calls.map((call) => call[1][1]),
				resolved: runNixBuildMock.mock.calls.map((call) => call[0])
			}).toStrictEqual({
				commands: ['plan', 'build-push'],
				resolved: [['.#packages.x86_64-linux.floating^out']]
			});
		}
	);

	it('passes the access key to a local streamed build in its environment', async () => {
		const stop = new Error('stop after build-push');
		const buildPushCalls: {
			readonly arguments_: readonly string[];
			readonly accessKey: string | undefined;
		}[] = [];
		const runCupboardMock = vi.fn<typeof runCupboard>(
			(binaryPath, arguments_, passedEnvironment) => {
				if (arguments_[1] !== 'build-push') {
					return cupboardStub()(binaryPath, arguments_, passedEnvironment);
				}

				buildPushCalls.push({
					arguments_,
					accessKey: passedEnvironment.CUPBOARD_ACCESS_KEY
				});

				return Promise.reject(stop);
			}
		);

		await expect(
			buildCohortAction(
				{ ...baseOptions(), publish: 'outputs' },
				{
					environment: { ...environment, ACCESS_KEY: destinationAccessKey },
					dependencies: {
						runCupboard: runCupboardMock,
						inspectVersion: () => Promise.resolve('v0.0.56')
					}
				}
			)
		).rejects.toBe(stop);
		expect(
			buildPushCalls.map((call) => ({
				hasGithubOidc: call.arguments_.includes('--github-oidc'),
				accessKey: call.accessKey
			}))
		).toStrictEqual([
			{ hasGithubOidc: false, accessKey: destinationAccessKey }
		]);
	});

	it('reports a typed error when a local build omits its expected output', async () => {
		const plan = planCohortSuccess({
			capacity: measuredCapacity,
			buildSet: [appQueryInstallable]
		});
		const reprobe = planReprobeSuccess([], [appQueryInstallable]);
		const runCupboardMock = vi.fn<typeof runCupboard>(
			cupboardStub({ plan, reprobe })
		);
		const runNixBuild = vi.fn(() =>
			Promise.resolve({
				paths: [libraryBuiltPath],
				status: 0,
				copiedFrom: new Map()
			})
		);
		const run = buildCohortAction(
			{ ...baseOptions(), publish: 'outputs' },
			{
				environment,
				dependencies: {
					runCupboard: runCupboardMock,
					runNixBuild
				}
			}
		);

		await expect(run).rejects.toBeInstanceOf(
			LocalBuildExpectedPathMissingError
		);
	});

	it.each([
		{
			name: 'contains no outputs',
			ownerPaths: [],
			expectedType: LocalBuildOutputsMissingError
		},
		{
			name: 'contains an output from outside the cohort',
			ownerPaths: [referencePath],
			expectedType: LocalBuildOutputsOutsideCohortError
		}
	])(
		'reports a typed error when a local build result $name',
		async ({ ownerPaths, expectedType }) => {
			const runNixBuildMock = vi
				.fn<typeof runNixBuild>()
				.mockResolvedValueOnce({
					paths: [libraryBuiltPath],
					status: 0,
					copiedFrom: new Map()
				})
				.mockResolvedValueOnce({
					paths: ownerPaths,
					status: 0,
					copiedFrom: new Map()
				});
			const run = buildCohortAction(
				{ ...baseOptions(), publish: 'outputs' },
				{
					environment,
					dependencies: {
						runCupboard: vi.fn<typeof runCupboard>(cupboardStub()),
						runNixBuild: runNixBuildMock
					}
				}
			);

			await expect(run).rejects.toBeInstanceOf(expectedType);
		}
	);

	it.each([
		{ name: 'publication', status: 1, failed: [libraryBuiltPath] },
		{ name: 'authentication', status: 77, failed: [] },
		{ name: 'verification', status: 75, failed: [] }
	])(
		'keeps a streamed $name failure fatal after a target build failure',
		async ({ status, failed }) => {
			const failure = new CupboardReportedError(status, [], undefined, true);
			const runCupboardMock = vi.fn<typeof runCupboard>(
				async (binaryPath, arguments_, passedEnvironment) => {
					if (arguments_[1] !== 'build-push') {
						return cupboardStub()(binaryPath, arguments_, passedEnvironment);
					}

					const receiptFile =
						arguments_[arguments_.indexOf('--receipt-file') + 1] ?? '';
					await writeFile(
						receiptFile,
						`${JSON.stringify({
							version: 3,
							paths: [],
							subjects: [],
							childExitStatus: 1,
							failed,
							terminalFailure: {
								kind: 'target-build',
								failedTargets: [libraryQueryInstallable]
							}
						})}\n`
					);

					throw failure;
				}
			);

			await expect(
				buildCohortAction(
					{ ...baseOptions(), publish: 'outputs', bestEffort: 'true' },
					{ environment, dependencies: { runCupboard: runCupboardMock } }
				)
			).rejects.toBe(failure);
			expect(
				runCupboardMock.mock.calls.map((call) => call[1][1])
			).toStrictEqual(['plan', 'build-push']);
		}
	);

	it.each(['outputs', 'built'] as const)(
		'keeps a streamed command failure fatal for best-effort %s publication',
		async (publish) => {
			const runNixBuildMock = vi.fn<typeof runNixBuild>();
			const failure = new CupboardReportedError(1, [], undefined, true);
			const runCupboardMock = vi.fn<typeof runCupboard>(
				async (binaryPath, arguments_, passedEnvironment) => {
					if (arguments_[1] !== 'build-push') {
						return cupboardStub()(binaryPath, arguments_, passedEnvironment);
					}

					const receiptFile =
						arguments_[arguments_.indexOf('--receipt-file') + 1] ?? '';
					await writeFile(
						receiptFile,
						`${JSON.stringify({
							version: 3,
							paths: publish === 'built' ? [referencePath] : [],
							subjects: [],
							childExitStatus: 1,
							terminalFailure: { kind: 'command' }
						})}\n`
					);

					throw failure;
				}
			);

			await expect(
				buildCohortAction(
					{ ...baseOptions(), publish, bestEffort: 'true' },
					{
						environment,
						dependencies: {
							runCupboard: runCupboardMock,
							runNixBuild: runNixBuildMock
						}
					}
				)
			).rejects.toBe(failure);
			expect({
				cupboardCommands: runCupboardMock.mock.calls.map((call) => call[1][1]),
				nixCalls: runNixBuildMock.mock.calls
			}).toStrictEqual({
				cupboardCommands: ['plan', 'build-push'],
				nixCalls: []
			});
		}
	);

	it('records successful local outputs before rejecting a mixed non-publishing build', async () => {
		const inputs = resolveBuildCohortInputs(baseOptions(), environment);
		const runCupboardMock = vi.fn<typeof runCupboard>(cupboardStub());
		const runNixBuild = vi.fn(() =>
			Promise.resolve({
				paths: [libraryBuiltPath],
				status: 1,
				copiedFrom: new Map()
			})
		);

		await expect(
			buildCohortAction(baseOptions(), {
				environment,
				dependencies: {
					runCupboard: runCupboardMock,
					runNixBuild
				}
			})
		).rejects.toMatchObject({
			name: 'CommandFailedError',
			message: 'nix build failed with status 1'
		});

		const targetPaths = await readFile(inputs.targetPathsFile, 'utf8');

		expect(targetPaths.trim().split('\n')).toStrictEqual([
			appPath,
			libraryBuiltPath
		]);
	});

	it('fails a best-effort build-only cohort closed without structured target evidence', async () => {
		const warnings: string[] = [];
		const runNixBuild = vi.fn((_installables: readonly string[]) =>
			Promise.resolve({
				paths: [libraryBuiltPath],
				status: 75,
				copiedFrom: new Map()
			})
		);
		const runCupboardMock = vi.fn<typeof runCupboard>(cupboardStub());

		await expect(
			buildCohortAction(
				{ ...baseOptions(), bestEffort: 'true', publish: 'none' },
				{
					environment,
					dependencies: {
						runCupboard: runCupboardMock,
						runNixBuild,
						reporter: recordingReporter(warnings)
					}
				}
			)
		).rejects.toMatchObject({
			name: 'CommandFailedError',
			message: 'nix build failed with status 75'
		});

		expect({
			installables: runNixBuild.mock.calls.map((call) => call[0]),
			warnings
		}).toStrictEqual({
			installables: [
				[libraryQueryInstallable, '.#packages.x86_64-linux.floating^out']
			],
			warnings: []
		});
	});

	// Every non-publishing cohort materialises the planned derivations in
	// the runner's local store before planning: first the whole graph, with
	// its output discarded, then each root for the drift check. A remote
	// cohort needs them there too, because `nix build` reads the build
	// set's derivations from the local store and copies them to the remote
	// store itself.
	const prePlanMaterialisations = [
		['.#packages.x86_64-linux.app^out', '.#packages.x86_64-linux.lib^out']
	];
	const prePlanEvaluations = [
		{
			installables: ['.#packages.x86_64-linux.app^out'],
			isRecursive: false
		},
		{
			installables: ['.#packages.x86_64-linux.lib^out'],
			isRecursive: false
		}
	];

	it.each([
		{
			name: "no store keeps the plan and the build in this runner's store",
			store: undefined,
			planStoreArguments: [],
			buildStore: '',
			capacity: measuredCapacity
		},
		{
			name: 'a remote store reaches the plan and the build',
			store: 'ssh-ng://build@example.test',
			planStoreArguments: ['--store', 'ssh-ng://build@example.test'],
			buildStore: 'ssh-ng://build@example.test',
			capacity: { skipped: 'remote-store' }
		}
	])('$name', async ({ store, planStoreArguments, buildStore, capacity }) => {
		const runCupboardMock = vi.fn<typeof runCupboard>(
			cupboardStub({ plan: planCohortSuccess({ capacity }) })
		);
		const runNixBuild = vi.fn(() =>
			Promise.resolve({
				paths: [libraryBuiltPath, floatingBuiltPath],
				status: 0,
				copiedFrom: new Map()
			})
		);
		const evaluated: {
			installables: readonly string[];
			isRecursive: boolean;
		}[] = [];
		const runNixDerivationShow = (
			installables: readonly string[],
			options?: {
				signal?: AbortSignal;
				isRecursive?: boolean;
				dependencies?: NixDerivationShowDependencies;
			}
		): Promise<readonly StorePathString[]> => {
			const isRecursive = options?.isRecursive ?? true;
			evaluated.push({ installables, isRecursive });

			return Promise.resolve(evaluatedDerivations(installables));
		};
		const materialised: (readonly string[])[] = [];
		const materialiseGraph = (
			installables: readonly string[]
		): Promise<void> => {
			materialised.push(installables);

			return Promise.resolve();
		};
		const options: BuildCohortOptions = {
			...baseOptions(),
			...(store !== undefined && { store })
		};

		await buildCohortAction(options, {
			environment,
			dependencies: {
				runCupboard: runCupboardMock,
				runNixBuild,
				runNixDerivationShow,
				materialiseDerivationGraph: materialiseGraph,
				runNixCopy: vi.fn(() => Promise.resolve())
			}
		});

		expect({ materialised, evaluated }).toStrictEqual({
			materialised: prePlanMaterialisations,
			evaluated: prePlanEvaluations
		});

		const call = runCupboardMock.mock.calls[0];

		if (call === undefined) {
			throw new Error('runCupboard was not called');
		}

		const [, arguments_] = call;

		expect(
			arguments_.filter((value) => !value.startsWith(directory))
		).toStrictEqual([
			'--no-colour',
			'plan',
			'cohort',
			canonicalHref(new URL('https://cache.example.test/t/acme')),
			'--targets-file',
			'--plan-file',
			'--github-oidc',
			'--build',
			'missing',
			'--substituter',
			'leave',
			'--publish',
			'none',
			...planStoreArguments
		]);
		expect(runNixBuild).toHaveBeenCalledExactlyOnceWith(
			[libraryQueryInstallable, '.#packages.x86_64-linux.floating^out'],
			'',
			buildStore,
			outLinkDirectory(directory),
			{ signal: undefined }
		);

		const inputs = resolveBuildCohortInputs(options, environment);

		expect(JSON.parse(await readFile(inputs.countsFile, 'utf8'))).toStrictEqual(
			{
				partition: {
					counts: { willBuild: 1, willSubstitute: 0, unknown: 0 },
					downloadSize: 100,
					narSize: 200,
					unknownCount: 0,
					ceiling: { value: 5, source: 'configured' }
				},
				capacity
			}
		);
	});

	it('skips the plan-cohort invocation when no member evaluated', async () => {
		const unevaluated = cohortJson({
			queryInstallables: [undefined, undefined, undefined],
			expectedPaths: [undefined, undefined, undefined]
		});
		const runCupboardMock = vi.fn<typeof runCupboard>(cupboardStub());
		const runNixBuild = vi.fn(() =>
			Promise.resolve({ paths: [], status: 0, copiedFrom: new Map() })
		);

		await buildCohortAction(
			{ ...baseOptions(), cohortJson: unevaluated },
			{
				environment,
				dependencies: { runCupboard: runCupboardMock, runNixBuild }
			}
		);

		expect(runCupboardMock).not.toHaveBeenCalled();
		expect(runNixBuild).toHaveBeenCalledExactlyOnceWith(
			[
				'.#packages.x86_64-linux.app^out',
				'.#packages.x86_64-linux.lib^out',
				'.#packages.x86_64-linux.floating^out'
			],
			'',
			'',
			outLinkDirectory(directory),
			{ signal: undefined }
		);
	});

	it('uses the store from a ceiling-refusal event in the CohortPlanRefusedError message', async () => {
		const unknownPath =
			'/nix/store/5123456789abcdfghijklmnpqrsvwxyz-unknown.drv';
		const refusalData = {
			reason: 'unknown-paths-ceiling',
			unknownCount: 1,
			unknownPaths: [
				{
					path: unknownPath,
					cause: { kind: 'missing-derivation' },
					targets: [
						{
							attr: '.#packages.x86_64-linux.app',
							installable: appQueryInstallable
						}
					]
				}
			],
			store: { kind: 'daemon' },
			unreachableSubstituters: [],
			ceiling: { value: 0, source: 'configured' },
			downloadSize: 111,
			narSize: 222
		};
		const refusalEvents: readonly ReporterResultEvent[] = [
			{ kind: 'plan-cohort-refusal', data: refusalData }
		];
		const runCupboardMock = vi.fn<typeof runCupboard>(() =>
			Promise.reject(
				new CupboardReportedError(75, refusalEvents, undefined, true)
			)
		);
		const buildRuns: (readonly string[])[] = [];
		const runNixBuild = (installables: readonly string[]) => {
			buildRuns.push(installables);

			return Promise.resolve({ paths: [], status: 0, copiedFrom: new Map() });
		};

		let error: unknown;

		try {
			await buildCohortAction(baseOptions(), {
				environment,
				dependencies: {
					runCupboard: runCupboardMock,
					runNixBuild
				}
			});
		} catch (error_: unknown) {
			error = error_;
		}

		if (!(error instanceof CohortPlanRefusedError)) {
			expect.unreachable('the refusal must surface as CohortPlanRefusedError');
		}

		expect({
			exitCode: error.exitCode,
			message: error.message,
			buildRuns
		}).toStrictEqual({
			exitCode: 75,
			message: describeUnknownPathsRefusal(
				unknownPathsCeilingRefusalSchema.parse(refusalData)
			),
			buildRuns: []
		});
	});

	it('preserves the transient exit code for an older ceiling-refusal payload', async () => {
		const refusalEvents: readonly ReporterResultEvent[] = [
			{
				kind: 'plan-cohort-refusal',
				data: {
					reason: 'unknown-paths-ceiling',
					unknownCount: 2,
					ceiling: { value: 0, source: 'configured' },
					downloadSize: 111,
					narSize: 222
				}
			}
		];
		const runCupboardMock = vi.fn<typeof runCupboard>(() =>
			Promise.reject(
				new CupboardReportedError(75, refusalEvents, undefined, true)
			)
		);
		const buildRuns: (readonly string[])[] = [];
		const runNixBuild = (installables: readonly string[]) => {
			buildRuns.push(installables);

			return Promise.resolve({ paths: [], status: 0, copiedFrom: new Map() });
		};

		let error: unknown;

		try {
			await buildCohortAction(baseOptions(), {
				environment,
				dependencies: {
					runCupboard: runCupboardMock,
					runNixBuild
				}
			});
		} catch (error_: unknown) {
			error = error_;
		}

		if (!(error instanceof CohortPlanRefusedError)) {
			expect.unreachable('the refusal must surface as CohortPlanRefusedError');
		}

		expect({
			exitCode: error.exitCode,
			message: error.message,
			buildRuns
		}).toStrictEqual({
			exitCode: 75,
			message:
				'Cupboard could not determine whether 2 required store paths are ' +
				'available. The limit is 0. Nix reported 111 download bytes and ' +
				'222 NAR bytes.',
			buildRuns: []
		});
	});

	it.each([
		{
			name: 'finishes',
			cleanupFailure: undefined,
			events: [
				{
					join: { status: '/runner/status', log: '/runner/log' },
					options: {}
				},
				{ cupboard: 'plan cohort' }
			]
		},
		{
			name: 'fails',
			cleanupFailure: new DiskCleanupFailedError({
				status: 1,
				output: 'df output\n'
			}),
			events: [
				{
					join: { status: '/runner/status', log: '/runner/log' },
					options: {}
				}
			]
		}
	])(
		'checks the store capacity only after the background disk cleanup $name',
		async ({ cleanupFailure, events: expectedEvents }) => {
			const events: unknown[] = [];
			const stopped = new Error('stopped after the capacity check');
			const runNixBuild = vi.fn(() =>
				Promise.resolve({ paths: [], status: 0, copiedFrom: new Map() })
			);

			let outcome: unknown;

			try {
				await buildCohortAction(baseOptions(), {
					environment: {
						...environment,
						CUPBOARD_DISK_CLEANUP_STATUS: '/runner/status',
						CUPBOARD_DISK_CLEANUP_LOG: '/runner/log'
					},
					dependencies: {
						joinDiskCleanup: (files, _reporter, options) => {
							events.push({ join: files, options });

							return cleanupFailure === undefined
								? Promise.resolve()
								: Promise.reject(cleanupFailure);
						},
						runCupboard: (_binaryPath, arguments_) => {
							if (arguments_[1] === 'plan' && arguments_[2] === 'cohort') {
								events.push({ cupboard: 'plan cohort' });
							}

							return Promise.reject(stopped);
						},
						runNixBuild
					}
				});
			} catch (error) {
				outcome = error;
			}

			const failure =
				outcome instanceof CohortPlanCommandError ? outcome.cause : outcome;

			expect({ failure, events }).toStrictEqual({
				failure: cleanupFailure ?? stopped,
				events: expectedEvents
			});
		}
	);

	it('includes the measured capacity and headroom in a store-capacity refusal', async () => {
		const refusalEvents: readonly ReporterResultEvent[] = [
			{
				kind: 'plan-cohort-refusal',
				data: {
					reason: 'store-capacity',
					measured: { downloadSize: 5, narSize: 1000, unknownCount: 0 },
					available: 100,
					headroom: 20,
					detected: {
						cohortSplitPossible: false,
						remoteStoreConfigured: false,
						componentPublicationApplicable: false
					}
				}
			}
		];
		const runCupboardMock = vi.fn<typeof runCupboard>(() =>
			Promise.reject(
				new CupboardReportedError(69, refusalEvents, undefined, true)
			)
		);
		const runNixBuild = vi.fn(() =>
			Promise.resolve({ paths: [], status: 0, copiedFrom: new Map() })
		);

		let error: unknown;

		try {
			await buildCohortAction(baseOptions(), {
				environment,
				dependencies: {
					runCupboard: runCupboardMock,
					runNixBuild
				}
			});
		} catch (error_: unknown) {
			error = error_;
		}

		expect(error).toBeInstanceOf(CohortPlanRefusedError);

		if (!(error instanceof CohortPlanRefusedError)) {
			return;
		}

		expect({
			exitCode: error.exitCode,
			message: error.message
		}).toStrictEqual({
			exitCode: 69,
			message:
				'The cohort needs 1000 substitutable NAR bytes, but the store has ' +
				'100 bytes available and must retain 20 bytes of headroom.'
		});
	});

	it.each([
		{ name: 'expected no build', mayBuild: false, store: '', warnings: 1 },
		{ name: 'may build', mayBuild: true, store: '', warnings: 0 },
		{
			name: 'expected no build for a remote store',
			mayBuild: false,
			store: 'ssh-ng://build@example.test',
			warnings: 0
		}
	])(
		'warns about the skipped cleanup on a store-capacity refusal only when the plan $name',
		async ({ mayBuild, store, warnings }) => {
			const refusalEvents: readonly ReporterResultEvent[] = [
				{
					kind: 'plan-cohort-refusal',
					data: {
						reason: 'store-capacity',
						measured: { downloadSize: 5, narSize: 1000, unknownCount: 0 },
						available: 100,
						headroom: 20,
						detected: {
							cohortSplitPossible: false,
							remoteStoreConfigured: false,
							componentPublicationApplicable: false
						}
					}
				}
			];
			const recorded: string[] = [];
			let error: unknown;

			try {
				await buildCohortAction(
					{ ...baseOptions(), cohortJson: cohortJson({ mayBuild }), store },
					{
						environment,
						dependencies: {
							runCupboard: () =>
								Promise.reject(
									new CupboardReportedError(69, refusalEvents, undefined, true)
								),
							runNixBuild: () =>
								Promise.resolve({
									paths: [],
									status: 0,
									copiedFrom: new Map()
								}),
							reporter: recordingReporter(recorded)
						}
					}
				);
			} catch (error_: unknown) {
				error = error_;
			}

			expect({
				refused: error instanceof CohortPlanRefusedError,
				warnings: recorded.length
			}).toStrictEqual({ refused: true, warnings });
		}
	);

	it('wraps a plan-cohort failure with no refusal event as a command error', async () => {
		const runCupboardMock = vi.fn<typeof runCupboard>(() =>
			Promise.reject(new CupboardReportedError(1, [], undefined, true))
		);
		const runNixBuild = vi.fn(() =>
			Promise.resolve({ paths: [], status: 0, copiedFrom: new Map() })
		);

		await expect(
			buildCohortAction(baseOptions(), {
				environment,
				dependencies: {
					runCupboard: runCupboardMock,
					runNixBuild
				}
			})
		).rejects.toBeInstanceOf(CohortPlanCommandError);
	});

	it('fails when cupboard records no plan-cohort result on success', async () => {
		const runCupboardMock = vi.fn<typeof runCupboard>(() =>
			Promise.resolve([])
		);
		const runNixBuild = vi.fn(() =>
			Promise.resolve({ paths: [], status: 0, copiedFrom: new Map() })
		);

		await expect(
			buildCohortAction(baseOptions(), {
				environment,
				dependencies: {
					runCupboard: runCupboardMock,
					runNixBuild
				}
			})
		).rejects.toBeInstanceOf(CohortPlanResultMissingError);
	});

	it('rejects a plan build set entry that is not a Nix derived path', async () => {
		const runCupboardMock = vi.fn<typeof runCupboard>(
			cupboardStub({
				plan: planCohortSuccess({
					capacity: measuredCapacity,
					buildSet: ['.#packages.bad']
				})
			})
		);

		await expect(
			buildCohortAction(baseOptions(), {
				environment,
				dependencies: {
					runCupboard: runCupboardMock,
					runNixBuild: vi.fn(() =>
						Promise.resolve({ paths: [], status: 0, copiedFrom: new Map() })
					)
				}
			})
		).rejects.toBeInstanceOf(CohortPlanResultInvalidError);
	});

	it('rejects a dependency build with no owning target', async () => {
		const dependencyPath = storePathSchema.parse(appPath);
		const dependencyInstallable = derivedPath(appQueryInstallable);
		const runCupboardMock = vi.fn<typeof runCupboard>(
			cupboardStub({
				plan: planCohortSuccess({
					capacity: measuredCapacity,
					buildSet: [libraryQueryInstallable],
					dependencyBuilds: [
						{
							path: dependencyPath,
							installables: [dependencyInstallable],
							requiredBy: []
						}
					]
				})
			})
		);

		await expect(
			buildCohortAction(baseOptions(), {
				environment,
				dependencies: {
					runCupboard: runCupboardMock,
					runNixBuild: vi.fn(() =>
						Promise.resolve({ paths: [], status: 0, copiedFrom: new Map() })
					)
				}
			})
		).rejects.toBeInstanceOf(CohortPlanResultInvalidError);
	});
});

// Both queryable members have expected outputs for the re-probe tests.
function predictableCohort(overrides: Record<string, unknown> = {}): string {
	return cohortJson({
		expectedPaths: [appPath, libraryBuiltPath, undefined],
		...overrides
	});
}

function withdrawal(outcome: string): Record<string, unknown> {
	return {
		installable: libraryQueryInstallable,
		storePath: libraryBuiltPath,
		outcome
	};
}

describe('buildCohortAction availability confirmation', () => {
	let directory: string;
	let environment: Environment;

	beforeEach(async () => {
		directory = await mkdtemp(path.join(tmpdir(), 'cupboard-build-cohort-'));
		environment = { RUNNER_TEMP: directory, GITHUB_OUTPUT: '' };
	});

	afterEach(async () => {
		await rm(directory, { recursive: true, force: true });
	});

	interface ConfirmedRun {
		readonly targetsFile: unknown;
		readonly built: readonly (readonly unknown[])[];
		readonly targetPaths: readonly string[];
		readonly referencePaths: readonly string[];
		readonly leftUpstream: unknown;
		readonly counts: unknown;
		readonly warnings: readonly string[];
	}

	async function runConfirmedCohort(
		reprobe: readonly ReporterResultEvent[] | Error,
		cohortOverrides: Record<string, unknown> = {}
	): Promise<ConfirmedRun> {
		const warnings: string[] = [];
		const runCupboardMock = vi.fn<typeof runCupboard>(
			(binaryPath, arguments_) =>
				reprobe instanceof Error && arguments_[2] === 'reprobe'
					? Promise.reject(reprobe)
					: cupboardStub({
							...(!(reprobe instanceof Error) && { reprobe })
						})(binaryPath, arguments_, environment)
		);
		// Model Nix returning one output path for each remaining installable.
		const builtPathOf = new Map([
			[libraryQueryInstallable, libraryBuiltPath],
			['.#packages.x86_64-linux.floating^out', floatingBuiltPath]
		]);
		const runNixBuild = vi.fn((installables: readonly string[]) =>
			Promise.resolve({
				paths: installables.flatMap((installable) => {
					const built = builtPathOf.get(installable);

					return built ?? [];
				}),
				status: 0,
				copiedFrom: new Map()
			})
		);
		const options: BuildCohortOptions = {
			...baseOptions(),
			cohortJson: predictableCohort(cohortOverrides)
		};

		await buildCohortAction(options, {
			environment,
			dependencies: {
				runCupboard: runCupboardMock,
				runNixBuild,
				reporter: recordingReporter(warnings)
			}
		});

		const inputs = resolveBuildCohortInputs(options, environment);
		const targetsPath = path.join(
			directory,
			`cupboard-plan-reprobe-targets-${inputs.cohort.key}.json`
		);
		let targetsFile: unknown;

		try {
			targetsFile = parseJson(await readFile(targetsPath, 'utf8'));
		} catch {
			targetsFile = undefined;
		}

		const linesIn = async (file: string): Promise<readonly string[]> => {
			const contents = await readFile(file, 'utf8');

			return contents.split('\n').filter((line) => line !== '');
		};

		return {
			targetsFile,
			built: runNixBuild.mock.calls,
			targetPaths: await linesIn(inputs.targetPathsFile),
			referencePaths: await linesIn(inputs.referencePathsFile),
			leftUpstream: parseJson(await readFile(inputs.leftUpstreamFile, 'utf8')),
			counts: parseJson(await readFile(inputs.countsFile, 'utf8')),
			warnings
		};
	}

	it('re-probes only the build-set members with a known output path', async () => {
		const run = await runConfirmedCohort(planReprobeSuccess());

		expect(run.targetsFile).toStrictEqual({
			targets: [
				{
					attr: '.#packages.x86_64-linux.lib',
					installable: libraryQueryInstallable,
					expectedPath: libraryBuiltPath,
					root: 'github:owner/repo/main/lib'
				}
			]
		});
	});

	it.each([
		{
			outcome: 'attachOnly',
			targetPaths: [appPath, floatingBuiltPath, libraryBuiltPath],
			referencePaths: []
		},
		{
			outcome: 'publishByReference',
			targetPaths: [appPath, floatingBuiltPath],
			referencePaths: [libraryBuiltPath]
		}
	])(
		'withdraws a $outcome target from the build set and records it',
		async ({ outcome, targetPaths, referencePaths }) => {
			const run = await runConfirmedCohort(
				planReprobeSuccess([withdrawal(outcome)], [])
			);

			expect({
				built: run.built,
				targetPaths: run.targetPaths.toSorted((left, right) =>
					left.localeCompare(right)
				),
				referencePaths: run.referencePaths,
				leftUpstream: run.leftUpstream,
				withdrawn: run.counts,
				warnings: run.warnings
			}).toStrictEqual({
				built: [
					[
						['.#packages.x86_64-linux.floating^out'],
						'',
						'',
						outLinkDirectory(directory),
						{ signal: undefined }
					]
				],
				targetPaths: targetPaths.toSorted((left, right) =>
					left.localeCompare(right)
				),
				referencePaths,
				leftUpstream: { leftUpstream: [leftUpstreamPath] },
				withdrawn: {
					partition: {
						counts: { willBuild: 1, willSubstitute: 0, unknown: 0 },
						downloadSize: 100,
						narSize: 200,
						unknownCount: 0,
						ceiling: { value: 5, source: 'configured' }
					},
					capacity: measuredCapacity,
					reprobe: { withdrawn: [withdrawal(outcome)] }
				},
				warnings: []
			});
		}
	);

	it.each([
		{
			name: 'the confirmation command fails',
			reprobe: new CupboardReportedError(1, [], undefined, true)
		},
		{ name: 'the confirmation reports no result', reprobe: [] },
		{
			name: 'the confirmation reports a result it cannot read',
			reprobe: [{ kind: 'plan-reprobe', data: { withdrawn: 'all of them' } }]
		},
		{
			// An older cupboard can classify a target as `leftUpstream` during
			// confirmation. This action cannot apply that outcome after planning,
			// so it builds the target instead.
			name: 'the confirmation withdraws a target to an outcome it cannot place',
			reprobe: planReprobeSuccess([withdrawal('leftUpstream')], [])
		}
	] satisfies readonly {
		readonly name: string;
		readonly reprobe: readonly ReporterResultEvent[] | Error;
	}[])('builds the complete build set when $name', async ({ reprobe }) => {
		const run = await runConfirmedCohort(reprobe);

		expect({
			built: run.built,
			counts: run.counts,
			warnings: run.warnings.length
		}).toStrictEqual({
			built: [
				[
					[libraryQueryInstallable, '.#packages.x86_64-linux.floating^out'],
					'',
					'',
					outLinkDirectory(directory),
					{ signal: undefined }
				]
			],
			counts: {
				partition: {
					counts: { willBuild: 1, willSubstitute: 0, unknown: 0 },
					downloadSize: 100,
					narSize: 200,
					unknownCount: 0,
					ceiling: { value: 5, source: 'configured' }
				},
				capacity: measuredCapacity
			},
			warnings: 1
		});
	});

	it.each([
		{
			name: 'expected no build',
			cohortOverrides: { mayBuild: false },
			warnings: 1
		},
		{ name: 'may build', cohortOverrides: { mayBuild: true }, warnings: 0 },
		{ name: 'does not say', cohortOverrides: {}, warnings: 0 }
	])(
		'warns about a build only when the plan $name',
		async ({ cohortOverrides, warnings }) => {
			const run = await runConfirmedCohort(
				planReprobeSuccess(),
				cohortOverrides
			);

			expect({
				built: run.built,
				warnings: run.warnings.length
			}).toStrictEqual({
				built: [
					[
						[libraryQueryInstallable, '.#packages.x86_64-linux.floating^out'],
						'',
						'',
						outLinkDirectory(directory),
						{ signal: undefined }
					]
				],
				warnings
			});
		}
	);
});

describe('planReprobeInvocation', () => {
	const url = new URL('https://cache.example.test/t/acme');

	it.each(credentialSources)(
		'passes the credentials from $source',
		({ options, variables }) => {
			const inputs = resolveBuildCohortInputs(
				{ ...baseOptions(), reuseView: 'pr-view', ...options },
				{ RUNNER_TEMP: '/tmp', ...variables }
			);

			expect(planReprobeInvocation(inputs, '/tmp/targets.json')).toStrictEqual({
				arguments: [
					'--no-colour',
					'plan',
					'reprobe',
					canonicalHref(url),
					'--targets-file',
					'/tmp/targets.json',
					'--reuse-view',
					'pr-view'
				],
				environment: {
					CUPBOARD_VIEW_ACCESS_KEY: viewAccessKey,
					CUPBOARD_ACCESS_KEY: destinationAccessKey
				}
			});
		}
	);

	it.each<{
		readonly name: string;
		readonly inputs: Pick<
			BuildCohortInputs,
			'cache' | 'reuseView' | 'accessKey' | 'viewAccessKey'
		>;
		readonly extra: readonly string[];
		readonly environment: Environment;
	}>([
		{
			name: 'omits the view key when no view is configured',
			inputs: {
				cache: defaultCache,
				reuseView: '',
				accessKey: '',
				viewAccessKey
			},
			extra: [],
			environment: {}
		},
		{
			name: 'passes distinct destination and view keys',
			inputs: {
				cache: buildsCache,
				reuseView: 'pr-view',
				accessKey: destinationAccessKey,
				viewAccessKey
			},
			extra: ['--reuse-view', 'pr-view'],
			environment: {
				CUPBOARD_VIEW_ACCESS_KEY: viewAccessKey,
				CUPBOARD_ACCESS_KEY: destinationAccessKey
			}
		}
	])('$name', ({ inputs, extra, environment }) => {
		const cacheTarget =
			inputs.cache.kind === 'default'
				? canonicalHref(url)
				: `${canonicalHref(url)}/cache/${inputs.cache.name}`;

		expect(
			planReprobeInvocation({ url, ...inputs }, '/tmp/targets.json')
		).toStrictEqual({
			arguments: [
				'--no-colour',
				'plan',
				'reprobe',
				cacheTarget,
				'--targets-file',
				'/tmp/targets.json',
				...extra
			],
			environment
		});
	});
});

describe('cohortReceiptPushArguments', () => {
	const url = new URL('https://cache.example.test/t/acme');
	const pathsFile = '/tmp/publication-paths.txt';

	it.each<{
		readonly name: string;
		readonly inputs: Pick<
			BuildCohortInputs,
			| 'accessKey'
			| 'audience'
			| 'cache'
			| 'runRoot'
			| 'runRootTtl'
			| 'runRootPermanent'
		>;
		readonly buildInputsFile?: string;
		readonly extra: readonly string[];
	}>([
		{
			name: 'the default cache asks for nothing more',
			inputs: {
				accessKey: '',
				audience: '',
				cache: defaultCache,
				runRoot: '',
				runRootTtl: '',
				runRootPermanent: false
			},
			extra: []
		},
		{
			name: 'publication does not infer build claims from path flags',
			inputs: {
				accessKey: '',
				audience: '',
				cache: defaultCache,
				runRoot: '',
				runRootTtl: '',
				runRootPermanent: false
			},
			extra: []
		},
		{
			name: 'the audience, cache and run root all travel',
			inputs: {
				accessKey: '',
				audience: 'https://cache.example.test',
				cache: buildsCache,
				runRoot: 'github:owner/repo/_cupboard-run/1',
				runRootTtl: '2d',
				runRootPermanent: false
			},
			extra: [
				'--run-root',
				'github:owner/repo/_cupboard-run/1',
				'--run-root-ttl',
				'2d'
			]
		},
		{
			name: 'a cupboard that reads build inputs gets them for the rows that the push creates',
			inputs: {
				accessKey: '',
				audience: '',
				cache: defaultCache,
				runRoot: '',
				runRootTtl: '',
				runRootPermanent: false
			},
			buildInputsFile: '/tmp/build-inputs.json',
			extra: ['--build-inputs-file', '/tmp/build-inputs.json']
		}
	])('$name', ({ inputs, buildInputsFile, extra }) => {
		expect(
			cohortReceiptPushArguments(
				{
					url,
					store: 'ssh-ng://build@example.test',
					receiptFile: '/tmp/receipt.json',
					...inputs
				},
				pathsFile,
				'/tmp/observed-copies.json',
				buildInputsFile
			)
		).toStrictEqual([
			'--no-colour',
			'push',
			inputs.cache.kind === 'default'
				? canonicalHref(url)
				: `${canonicalHref(url)}/cache/${inputs.cache.name}`,
			'--paths-file',
			pathsFile,
			'--github-oidc',
			...(inputs.audience === '' ? [] : ['--audience', inputs.audience]),
			'--no-retain',
			'--store',
			'ssh-ng://build@example.test',
			'--receipt-file',
			'/tmp/receipt.json',
			'--copied-from-file',
			'/tmp/observed-copies.json',
			...extra
		]);
	});
});

describe('withdrawFromPartition', () => {
	const partition = {
		attachOnly: [appPath],
		publishByReference: [referencePath],
		leftUpstream: [leftUpstreamPath],
		baseServed: [],
		alreadyValid: [appPath],
		buildSet: [
			derivedPath(libraryQueryInstallable),
			derivedPath(appQueryInstallable)
		],
		rebuildSet: [],
		closureTargets: [],
		dependencyBuilds: [],
		dependencyCopies: [],
		counts: { willBuild: 2, willSubstitute: 0, unknown: 0 },
		downloadSize: 100,
		narSize: 200,
		unknownCount: 0,
		ceiling: { value: 5 as number, source: 'configured' as const }
	};

	it('returns the partition untouched when nothing was withdrawn', () => {
		expect(withdrawFromPartition(partition, [])).toBe(partition);
	});

	it('moves every withdrawn target out of the build set at once', () => {
		expect(
			withdrawFromPartition(partition, [
				{
					installable: libraryQueryInstallable,
					storePath: storePathSchema.parse(libraryBuiltPath),
					outcome: 'attachOnly'
				},
				{
					installable: appQueryInstallable,
					storePath: storePathSchema.parse(floatingBuiltPath),
					outcome: 'publishByReference'
				}
			])
		).toStrictEqual({
			...partition,
			attachOnly: [appPath, libraryBuiltPath],
			publishByReference: [referencePath, floatingBuiltPath],
			buildSet: []
		});
	});

	it('leaves a withdrawn target to the base cache', () => {
		expect(
			withdrawFromPartition(partition, [
				{
					installable: libraryQueryInstallable,
					storePath: storePathSchema.parse(libraryBuiltPath),
					outcome: 'baseServed'
				}
			])
		).toStrictEqual({
			...partition,
			leftUpstream: [leftUpstreamPath, libraryBuiltPath],
			baseServed: [libraryBuiltPath],
			buildSet: [appQueryInstallable]
		});
	});
});

describe('rootGroups', () => {
	const members = [
		{
			attr: 'app',
			installable: '.#app^out',
			expectedPath: appPath,
			root: 'github:owner/repo/main/app'
		},
		{
			attr: 'lib',
			installable: '.#lib^out',
			expectedPath: libraryBuiltPath,
			root: 'github:owner/repo/main/lib'
		},
		{
			attr: 'floating',
			installable: '.#floating^out',
			root: 'github:owner/repo/main/app'
		}
	];

	it.each([
		{
			name: 'assigns each expected path to its own root',
			roots: [
				'github:owner/repo/main/app',
				'github:owner/repo/main/lib',
				'github:owner/repo/main/app'
			],
			targetPaths: [appPath, libraryBuiltPath],
			expected: [
				{
					root: 'github:owner/repo/main/app',
					paths: [appPath],
					referencePaths: [],
					complete: true
				},
				{
					root: 'github:owner/repo/main/lib',
					paths: [libraryBuiltPath],
					referencePaths: [],
					complete: true
				}
			]
		},
		{
			name: 'drops a root with no paths of its own',
			roots: [
				'github:owner/repo/main/app',
				'github:owner/repo/main/lib',
				'github:owner/repo/main/app'
			],
			targetPaths: [appPath],
			expected: [
				{
					root: 'github:owner/repo/main/app',
					paths: [appPath],
					referencePaths: [],
					complete: true
				}
			]
		},
		{
			name: 'yields nothing for an empty cohort',
			roots: [],
			targetPaths: [],
			expected: []
		}
	])('$name', ({ roots, targetPaths, expected }) => {
		expect(rootGroups(members, roots, targetPaths)).toStrictEqual(expected);
	});

	it('keeps a locally resolved floating output with its declared root', () => {
		const ownedMembers = members.map((member) =>
			member.attr === 'floating'
				? { ...member, root: 'github:owner/repo/main/floating' }
				: member
		);

		expect(
			rootGroups(
				ownedMembers,
				[
					'github:owner/repo/main/app',
					'github:owner/repo/main/lib',
					'github:owner/repo/main/floating'
				],
				[appPath, libraryBuiltPath, floatingBuiltPath],
				{
					localBuilds: [
						{
							installable: '.#floating^out',
							outputs: [floatingBuiltPath]
						}
					]
				}
			)
		).toStrictEqual([
			{
				root: 'github:owner/repo/main/app',
				paths: [appPath],
				referencePaths: [],
				complete: true
			},
			{
				root: 'github:owner/repo/main/lib',
				paths: [libraryBuiltPath],
				referencePaths: [],
				complete: true
			},
			{
				root: 'github:owner/repo/main/floating',
				paths: [floatingBuiltPath],
				referencePaths: [],
				complete: true
			}
		]);
	});

	it('keeps all-reference roots and their exact reference paths', () => {
		expect(
			rootGroups(
				members,
				members.map((member) => member.root),
				[appPath, libraryBuiltPath],
				{
					referencePaths: [appPath, libraryBuiltPath]
				}
			)
		).toStrictEqual([
			{
				root: 'github:owner/repo/main/app',
				paths: [appPath],
				referencePaths: [appPath],
				complete: true
			},
			{
				root: 'github:owner/repo/main/lib',
				paths: [libraryBuiltPath],
				referencePaths: [libraryBuiltPath],
				complete: true
			}
		]);
	});

	it('marks a shared root incomplete when one declared member failed', () => {
		const sharedRoot = 'github:owner/repo/main/shared';
		const sharedMembers = members.map((member) => ({
			...member,
			root: sharedRoot
		}));

		expect(
			rootGroups(
				sharedMembers,
				[sharedRoot, sharedRoot, sharedRoot],
				[appPath],
				{
					incompleteRoots: new Set([sharedRoot])
				}
			)
		).toStrictEqual([
			{
				root: sharedRoot,
				paths: [appPath],
				referencePaths: [],
				complete: false
			}
		]);

		const [group] = rootGroups(
			sharedMembers,
			[sharedRoot, sharedRoot, sharedRoot],
			[appPath],
			{ incompleteRoots: new Set([sharedRoot]) }
		);

		if (group === undefined) {
			throw new Error('Expected the surviving shared-root group');
		}
		const inputs = resolveBuildCohortInputs(
			{ ...baseOptions(), publish: 'outputs', ttl: '7d' },
			{ RUNNER_TEMP: '/tmp' }
		);

		expect(
			cohortPushInvocation(inputs, group, {
				intermediatePathsFile: '',
				referencePathsFile: '',
				referenceSource: ''
			})
		).toStrictEqual({
			arguments: [
				'--no-colour',
				'push',
				'https://cache.example.test/t/acme',
				appPath,
				'--github-oidc',
				'--no-retain'
			],
			environment: {}
		});
	});

	it('keeps a complete all-left-upstream root as an empty replacement', () => {
		const upstreamRoot = 'github:owner/repo/main/upstream';
		const upstreamMembers = [
			{
				attr: 'upstream',
				installable: '.#upstream^out',
				expectedPath: leftUpstreamPath,
				root: upstreamRoot
			}
		];

		expect(
			rootGroups(upstreamMembers, [upstreamRoot], [], {
				leftUpstreamPaths: [leftUpstreamPath]
			})
		).toStrictEqual([
			{
				root: upstreamRoot,
				paths: [],
				referencePaths: [],
				complete: true
			}
		]);
	});

	it('keeps only destination paths in a mixed left-upstream root', () => {
		const sharedRoot = 'github:owner/repo/main/shared';
		const sharedMembers = members.slice(0, 2).map((member) => ({
			...member,
			root: sharedRoot
		}));

		expect(
			rootGroups(sharedMembers, [sharedRoot, sharedRoot], [appPath], {
				leftUpstreamPaths: [libraryBuiltPath]
			})
		).toStrictEqual([
			{
				root: sharedRoot,
				paths: [appPath],
				referencePaths: [],
				complete: true
			}
		]);
	});

	it('drops an incomplete all-left-upstream root to preserve its generation', () => {
		const upstreamRoot = 'github:owner/repo/main/upstream';
		const upstreamMembers = [
			{
				attr: 'upstream',
				installable: '.#upstream^out',
				expectedPath: leftUpstreamPath,
				root: upstreamRoot
			}
		];

		expect(
			rootGroups(upstreamMembers, [upstreamRoot], [], {
				leftUpstreamPaths: [leftUpstreamPath],
				incompleteRoots: new Set([upstreamRoot])
			})
		).toStrictEqual([]);
	});

	it('publishes reference-only roots with the destination access key', () => {
		const inputs = resolveBuildCohortInputs(
			{ ...baseOptions(), publish: 'outputs' },
			{ RUNNER_TEMP: '/tmp', ACCESS_KEY: destinationAccessKey }
		);

		const invocation = cohortPushInvocation(
			inputs,
			{
				root: 'github:owner/repo/main/app',
				paths: [appPath],
				referencePaths: [appPath],
				complete: true
			},
			{
				intermediatePathsFile: '',
				referencePathsFile: '/tmp/reference-paths',
				referenceSource: 'https://cache.example.test/t/acme/reuse/private'
			}
		);

		expect(invocation).toStrictEqual({
			arguments: [
				'--no-colour',
				'push',
				'https://cache.example.test/t/acme',
				appPath,
				'--root',
				'github:owner/repo/main/app',
				'--reference-paths-file',
				'/tmp/reference-paths',
				'--reference-source',
				'https://cache.example.test/t/acme/reuse/private'
			],
			environment: {
				CUPBOARD_ACCESS_KEY: destinationAccessKey,
				CUPBOARD_VIEW_ACCESS_KEY: destinationAccessKey
			}
		});
	});

	it.each(
		credentialSources.flatMap(({ source, options, variables }) =>
			[
				{
					name: 'the reuse view',
					referenceSource: 'https://cache.example.test/t/acme/reuse/pr-view',
					key: viewAccessKey
				},
				{
					name: 'a named cache',
					referenceSource: 'https://cache.example.test/t/acme/cache/release',
					key: destinationAccessKey
				},
				{
					name: 'the destination',
					referenceSource: 'https://cache.example.test/t/acme',
					key: destinationAccessKey
				}
			].map((reference) => ({ ...reference, source, options, variables }))
		)
	)(
		'reads a reference from $name with its own access key from $source',
		({ referenceSource, key, options, variables }) => {
			const inputs = resolveBuildCohortInputs(
				{
					...baseOptions(),
					publish: 'outputs',
					reuseView: 'pr-view',
					...options
				},
				{ RUNNER_TEMP: '/tmp', ...variables }
			);

			const invocation = cohortPushInvocation(
				inputs,
				{
					root: 'github:owner/repo/main/app',
					paths: [appPath],
					referencePaths: [appPath],
					complete: true
				},
				{
					intermediatePathsFile: '',
					referencePathsFile: '/tmp/reference-paths',
					referenceSource
				}
			);

			expect(invocation).toStrictEqual({
				arguments: [
					'--no-colour',
					'push',
					'https://cache.example.test/t/acme',
					appPath,
					'--root',
					'github:owner/repo/main/app',
					'--reference-paths-file',
					'/tmp/reference-paths',
					'--reference-source',
					referenceSource
				],
				environment: {
					CUPBOARD_ACCESS_KEY: destinationAccessKey,
					CUPBOARD_VIEW_ACCESS_KEY: key
				}
			});
		}
	);

	it('removes the view variable when a cache without a key is the reference source', () => {
		const inputs = resolveBuildCohortInputs(
			{ ...baseOptions(), publish: 'outputs', reuseView: 'pr-view' },
			{ RUNNER_TEMP: '/tmp', VIEW_ACCESS_KEY: viewAccessKey }
		);

		const invocation = cohortPushInvocation(
			inputs,
			{
				root: 'github:owner/repo/main/app',
				paths: [appPath],
				referencePaths: [appPath],
				complete: true
			},
			{
				intermediatePathsFile: '',
				referencePathsFile: '/tmp/reference-paths',
				referenceSource: 'https://cache.example.test/t/acme'
			}
		);

		expect(invocation).toStrictEqual({
			arguments: [
				'--no-colour',
				'push',
				'https://cache.example.test/t/acme',
				appPath,
				'--github-oidc',
				'--root',
				'github:owner/repo/main/app',
				'--reference-paths-file',
				'/tmp/reference-paths',
				'--reference-source',
				'https://cache.example.test/t/acme'
			],
			environment: {
				CUPBOARD_VIEW_ACCESS_KEY: undefined
			}
		});
	});

	it('keeps floating and multi-output remote paths with their keyed target root', () => {
		const ownedMembers = members.map((member) =>
			member.attr === 'floating'
				? {
						...member,
						queryInstallable: floatingQueryInstallable,
						root: 'github:owner/repo/main/floating'
					}
				: member
		);
		const results: readonly NixBuildResult[] = [
			{
				...remoteResult('built', floatingQueryInstallable, floatingBuiltPath),
				outcome: {
					kind: 'built',
					outputs: {
						out: storePathSchema.parse(floatingBuiltPath),
						dev: storePathSchema.parse(floatingDevelopmentPath)
					}
				}
			}
		];

		expect(
			rootGroups(
				ownedMembers,
				[
					'github:owner/repo/main/app',
					'github:owner/repo/main/lib',
					'github:owner/repo/main/floating'
				],
				[appPath, floatingBuiltPath, floatingDevelopmentPath],
				{ resultBuilds: results }
			)
		).toStrictEqual([
			{
				root: 'github:owner/repo/main/app',
				paths: [appPath],
				referencePaths: [],
				complete: true
			},
			{
				root: 'github:owner/repo/main/floating',
				paths: [floatingBuiltPath, floatingDevelopmentPath],
				referencePaths: [],
				complete: true
			}
		]);
	});

	it('assigns one remote result to every alias root that owns its target', () => {
		const aliases = [
			{
				attr: 'stable',
				installable: '.#lib^out',
				queryInstallable: libraryQueryInstallable,
				root: 'github:owner/repo/stable'
			},
			{
				attr: 'latest',
				installable: '.#lib^out',
				queryInstallable: libraryQueryInstallable,
				root: 'github:owner/repo/latest'
			}
		];

		expect(
			rootGroups(
				aliases,
				aliases.map((member) => member.root),
				[libraryBuiltPath],
				{ resultBuilds: [remoteResult('built')] }
			)
		).toStrictEqual([
			{
				root: 'github:owner/repo/stable',
				paths: [libraryBuiltPath],
				referencePaths: [],
				complete: true
			},
			{
				root: 'github:owner/repo/latest',
				paths: [libraryBuiltPath],
				referencePaths: [],
				complete: true
			}
		]);
	});
});

describe('cohort pushes accepted by the real CLI parser', () => {
	it.each([
		{
			name: 'all-attach-only',
			group: {
				root: 'github:owner/repo/main/app',
				paths: [],
				referencePaths: [],
				complete: true
			},
			referenceSource: canonicalHref(
				new URL('https://cache.example.test/t/acme')
			),
			options: {}
		},
		{
			name: 'mixed-reference pre-push',
			group: {
				root: 'github:owner/repo/main/app',
				paths: [],
				referencePaths: [appPath],
				complete: false
			},
			referenceSource: 'https://cache.example.test/t/acme/reuse/pr-view',
			options: {}
		},
		{
			name: 'named-destination',
			group: {
				root: 'github:owner/repo/main/app',
				paths: [],
				referencePaths: [appPath],
				complete: false
			},
			referenceSource: 'https://cache.example.test/t/acme/cache/release',
			options: { cache: 'release' }
		}
	])(
		'accepts the zero-positional $name form',
		async ({ group, referenceSource, options }) => {
			const inputs = resolveBuildCohortInputs(
				{ ...baseOptions(), publish: 'outputs', ...options },
				{ RUNNER_TEMP: '/tmp' }
			);
			const { arguments: arguments_ } = cohortPushInvocation(inputs, group, {
				intermediatePathsFile: '',
				referencePathsFile: '/tmp/reference-paths',
				referenceSource
			});

			await expect(parsePushWithRealCli(arguments_)).resolves.toBeUndefined();
		}
	);
});

describe('buildCohortAction publication', () => {
	const cohortKey = 'cohort-x86_64-linux-ubuntu-latest-remote-abc123';
	const url = canonicalHref(new URL('https://cache.example.test/t/acme'));
	let directory: string;
	let environment: Environment;

	beforeEach(async () => {
		directory = await mkdtemp(path.join(tmpdir(), 'cupboard-build-cohort-'));
		environment = {
			RUNNER_TEMP: directory,
			GITHUB_OUTPUT: path.join(directory, 'github-output')
		};
	});

	afterEach(async () => {
		await rm(directory, { recursive: true, force: true });
	});

	it('publishes a large remote closure through files with exact per-root targets', async () => {
		const references = Array.from(
			{ length: 40_000 },
			(_, index) =>
				`/nix/store/${index.toString(16).replaceAll('e', 'g').padStart(32, '0')}-dependency`
		);
		const publicationPaths = [libraryBuiltPath, ...references];
		const run = await runPublicationFlow(
			{
				...baseOptions(),
				cohortJson: remotelyQueryableCohortJson(),
				publish: 'closure',
				store: 'ssh-ng://build@example.test'
			},
			{
				builtPaths: [libraryBuiltPath],
				results: [remoteResult('built')],
				plannedBuildSet: [libraryQueryInstallable],
				publicationPaths
			}
		);
		const publication =
			run.calls.find(
				(call) =>
					call.includes('--no-retain') && call.includes('--receipt-file')
			) ?? [];
		const rooted =
			run.calls.find(
				(call) => call.includes('--root') && call.includes('--paths-file')
			) ?? [];
		const executable = path.join(directory, 'manifest-receiver');
		const processLog = path.join(directory, 'manifest-process.json');
		await writeFile(
			executable,
			String.raw`#!/usr/bin/env node
const { readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) {
  process.stdout.write('  --result-file <file>\n');
} else {
  const file = args[args.indexOf('--paths-file') + 1];
  writeFileSync(${JSON.stringify(processLog)}, JSON.stringify({ arguments: args, paths: readFileSync(file, 'utf8').trim().split('\n') }));
  writeFileSync(args[args.indexOf('--result-file') + 1], '');
}
`
		);
		await chmod(executable, 0o755);
		await runCupboard(executable, publication, environment);
		const processResult: unknown = JSON.parse(
			await readFile(processLog, 'utf8')
		);
		expect(processResult).toStrictEqual({
			arguments: [
				'--output-mode',
				'github',
				'--result-file',
				expect.any(String),
				...publication
			],
			paths: publicationPaths.toSorted(byCodeUnit)
		});
		expect({
			publicationTargets: await readPathManifest(
				argumentValue(publication, '--paths-file') ?? ''
			),
			rootTargets: await readPathManifest(
				argumentValue(rooted, '--paths-file') ?? ''
			),
			intermediates: await readPathManifest(
				path.join(directory, 'cupboard-cohort-intermediate-paths.txt')
			),
			inlineTargets: [...publication, ...rooted].filter((argument) =>
				argument.startsWith('/nix/store/')
			),
			obsoleteFlags: [...publication, ...rooted].filter((argument) =>
				[
					'--claimable',
					'--already-held',
					'--no-claimable',
					'--no-already-held'
				].includes(argument)
			)
		}).toStrictEqual({
			publicationTargets: publicationPaths.toSorted(byCodeUnit),
			rootTargets: [libraryBuiltPath],
			intermediates: references.toSorted(byCodeUnit),
			inlineTargets: [],
			obsoleteFlags: []
		});
	});

	interface PublicationRun {
		readonly calls: readonly (readonly string[])[];
		readonly reportedResults: readonly ResultPayload[];
		readonly planInput: unknown;
		readonly receiptLine: string | undefined;
		readonly cohortsFile: unknown;
		readonly nixBuilds: readonly (readonly unknown[])[];
		readonly resultBuilds: readonly (readonly unknown[])[];
		readonly progress: readonly RecordedProgress[];
		readonly informationCount: number;
		readonly warnings: readonly string[];
		readonly warningMessages: readonly {
			label: string;
			message: string | undefined;
		}[];
		readonly actionError: unknown;
		readonly buildError: unknown;
		readonly materialiseCalls: readonly unknown[];
		readonly publicationTenantUrls: readonly (string | undefined)[];
		readonly remoteConnection: {
			readonly signal: AbortSignal;
			readonly lifecycle: readonly string[];
			readonly sequence: readonly string[];
			readonly evaluationCalls: readonly (readonly unknown[])[];
			readonly copyCalls: readonly (readonly unknown[])[];
			readonly didEvaluationReceiveSignal: boolean;
			readonly didCopyReceiveSignal: boolean;
			readonly didBuildReceiveSignal: boolean;
			readonly didProtectionReceiveSignal: boolean;
			readonly cupboardCalls: readonly {
				readonly command: string | undefined;
				readonly open: boolean;
			}[];
		};
	}

	interface PublicationFlowPlan {
		readonly phaseFacts?: { phase: string; label: string; value: string }[];
		readonly inspectDependencySources?: (
			paths: readonly StorePathString[],
			sources: readonly CachedClosureSource[],
			tenantUrl: URL | undefined
		) => void;
		readonly dependencyReferences?: readonly StorePathString[];
		readonly dependencyBuilds?: readonly {
			readonly path: StorePathString;
			readonly installables: readonly NixDerivedPathString[];
			readonly requiredBy: readonly NixDerivedPathString[];
		}[];
		readonly dependencyCopies?: readonly {
			readonly path: StorePathString;
			readonly requiredBy: readonly NixDerivedPathString[];
		}[];
		readonly reprobedBuildSet?: readonly string[];
		readonly withdrawn?: readonly Record<string, unknown>[];
		readonly captureBuildError?: boolean;
		readonly attachOnly?: readonly string[];
		readonly publishByReference?: readonly string[];
		readonly referenceUploaded?: boolean;
		readonly referenceUploadRequired?: boolean;
		readonly closureTargets?: readonly string[];
		readonly referencedClosure?: readonly StorePathString[];
		readonly materialisedClosure?: readonly StorePathString[];
		readonly localStore?: 'daemon' | 'local';
		readonly externallyServed?: readonly string[];
		readonly streamedLeftUpstream?: readonly string[];
		readonly streamedPublicationPaths?: readonly string[];
		readonly streamedFailed?: readonly string[];
		readonly streamedBuilt?: readonly string[];
		readonly receiptPushResults?: readonly ReporterResultEvent[];
		readonly rootPushResults?: readonly ReporterResultEvent[];
		readonly rootPushFailure?: readonly ReporterResultEvent[];
		readonly environment?: Environment;
		readonly documentVersions?: DocumentVersions;
		readonly buildPushOptions?: readonly string[];
		readonly planCohortOptions?: readonly string[];
		/**
		Paths that the base cache serves. The plan classifies them as such, and
		the base cache reports them as available.
		*/
		readonly baseServed?: readonly StorePathString[];
		readonly baseStatus?: number;
		readonly dependencyPass?: Record<string, unknown>;
		readonly metadata?: ReadonlyMap<string, string>;
	}

	async function runPublicationFlow(
		options: BuildCohortOptions,
		flow: {
			builtPaths?: readonly string[];
			results?: readonly NixBuildResult[];
			plannedBuildSet?: readonly string[];
			publicationPaths?: readonly string[];
			observedCopies?: ReadonlyMap<StorePathString, readonly string[]>;
			flowPlan?: PublicationFlowPlan;
		} = {}
	): Promise<PublicationRun> {
		const builtPaths = flow.builtPaths ?? [libraryBuiltPath, floatingBuiltPath];
		const results = flow.results ?? [remoteResult('built')];
		const plannedBuildSet = flow.plannedBuildSet ?? [libraryQueryInstallable];
		const publicationPaths = flow.publicationPaths;
		const observedCopies = flow.observedCopies ?? new Map();
		const flowPlan = flow.flowPlan ?? {};
		const calls: (readonly string[])[] = [];
		const reportedResults: ResultPayload[] = [];
		const lifecycle: string[] = [];
		const sequence: string[] = [];
		const progress: RecordedProgress[] = [];
		const information: string[] = [];
		const warnings: string[] = [];
		const warningMessages: {
			label: string;
			message: string | undefined;
		}[] = [];
		let actionError: unknown;
		const signal = new AbortController().signal;
		const cupboardCalls: {
			readonly command: string | undefined;
			readonly open: boolean;
		}[] = [];
		let isRemoteConnectionOpen = false;
		let buildError: unknown;
		const materialiseCalls: unknown[] = [];
		const publicationTenantUrls: (string | undefined)[] = [];
		let planInput: unknown;
		const runCupboardMock = vi.fn<typeof runCupboard>(
			async (_binaryPath, arguments_) => {
				calls.push(arguments_);
				cupboardCalls.push({
					command: arguments_[1],
					open: isRemoteConnectionOpen
				});

				if (isRemoteConnectionOpen && arguments_[1] === 'push') {
					sequence.push('publish');
				}

				if (arguments_[1] === 'plan' && arguments_[2] === 'dependencies') {
					return [
						{
							kind: dependencyPassResultKind,
							data: flowPlan.dependencyPass ?? {
								status: 'completed',
								record: 'recorded',
								paths: 2,
								copied: 0,
								recorded: 2,
								unchanged: 0,
								blocked: 0,
								attached: 0
							}
						}
					];
				}

				if (arguments_[1] === 'plan') {
					sequence.push('plan');
					const targetsFile =
						arguments_[arguments_.indexOf('--targets-file') + 1];

					if (targetsFile !== undefined) {
						planInput = JSON.parse(await readFile(targetsFile, 'utf8'));
					}
				} else if (arguments_[1] === 'build-push') {
					const leftUpstream = flowPlan.streamedLeftUpstream ?? [];
					const paths =
						flowPlan.streamedPublicationPaths ??
						builtPaths.filter((storePath) => !leftUpstream.includes(storePath));
					await writeFile(
						arguments_[arguments_.indexOf('--receipt-file') + 1] ?? '',
						JSON.stringify({
							version: 3,
							paths,
							subjects: paths.map((storePath) =>
								flowPlan.streamedBuilt?.includes(storePath)
									? {
											origin: 'built',
											storePath,
											narHash: 'aa'.repeat(32),
											derivation: `${storePath}.drv`,
											buildStore: 'auto',
											verification: 'local'
										}
									: {
											origin: 'store-held',
											storePath,
											narHash: 'aa'.repeat(32),
											buildStore: 'auto'
										}
							),
							...(flowPlan.streamedFailed !== undefined && {
								failed: flowPlan.streamedFailed
							}),
							...(leftUpstream.length > 0 && { leftUpstream })
						})
					);
				}
				const receiptIndex = arguments_.indexOf('--receipt-file');
				const referenceReceiptIndex = arguments_.indexOf(
					'--reference-receipt-file'
				);
				const readPaths = async (
					option: string
				): Promise<readonly string[]> => {
					const index = arguments_.indexOf(option);

					if (index === -1) {
						return [];
					}

					const contents = await readFile(arguments_[index + 1] ?? '', 'utf8');

					return contents.split('\n').filter((storePath) => storePath !== '');
				};

				const manifestIndex = arguments_.indexOf('--reference-manifest');
				const manifestEntrySchema = z.object({
					storePath: z.string(),
					source: z.string()
				});
				const manifestSchema = z.object({
					paths: z.array(manifestEntrySchema)
				});
				const manifestText =
					manifestIndex === -1
						? undefined
						: await readFile(arguments_[manifestIndex + 1] ?? '', 'utf8');
				const manifestEntries =
					manifestText === undefined
						? []
						: manifestSchema.parse(JSON.parse(manifestText)).paths;
				const manifestSources = new Map(
					manifestEntries.map((entry) => [entry.storePath, entry.source])
				);
				const referencePaths = [
					...(await readPaths('--reference-paths-file')),
					...manifestEntries.map((entry) => entry.storePath)
				];

				if (
					flowPlan.referenceUploadRequired === true &&
					referencePaths.length > 0
				) {
					throw new CupboardReportedError(
						1,
						[
							{
								kind: pushSummaryResultKind,
								data: {
									uploadedPaths: 0,
									reusedBlobs: 0,
									skipped: 0,
									uploadedBytes: 0,
									failures: referencePaths.map((storePath) => ({
										storePathHash: storePath.slice(
											'/nix/store/'.length,
											'/nix/store/'.length + 32
										),
										storePath,
										stage: 'upload',
										reason: 'the destination demanded an upload'
									})),
									paths: []
								}
							}
						],
						undefined,
						true
					);
				}

				if (referenceReceiptIndex !== -1) {
					const references = [
						...(await readPaths('--reference-paths-file')),
						...manifestEntries.map((entry) => entry.storePath)
					];
					await writeFile(
						arguments_[referenceReceiptIndex + 1] ?? '',
						`${JSON.stringify({
							version: 3,
							paths: references,
							subjects: references.map((storePath) => ({
								origin: 'republished',
								storePath,
								narHash: 'aa'.repeat(32),
								signatures: [],
								metadataSource:
									manifestSources.get(storePath) ??
									arguments_[arguments_.indexOf('--reference-source') + 1]
							})),
							...(flowPlan.referenceUploaded && { uploaded: references })
						})}\n`
					);
				}

				if (receiptIndex !== -1 && arguments_[1] === 'push') {
					const firstOption = arguments_.findIndex(
						(argument, index) => index >= 3 && argument.startsWith('--')
					);
					const receiptFile = arguments_[receiptIndex + 1] ?? '';
					const positionalPaths = [
						...arguments_.slice(
							3,
							firstOption === -1 ? arguments_.length : firstOption
						),
						...(await readPaths('--paths-file'))
					];
					const isRootReceipt =
						/\.\d+\.(?:main|destination|reuse|manifest)(?:\.(?:full|reference))?$/u.test(
							receiptFile
						);
					const references = isRootReceipt
						? [
								...(await readPaths('--reference-paths-file')),
								...manifestEntries.map((entry) => entry.storePath)
							]
						: [];
					const intermediates = isRootReceipt
						? await readPaths('--intermediate-paths-file')
						: [];
					const paths = [
						...new Set([...positionalPaths, ...references, ...intermediates])
					];
					const copiedFromIndex = arguments_.indexOf('--copied-from-file');
					const copiedFrom =
						copiedFromIndex === -1
							? {}
							: z
									.record(z.string(), z.array(z.string()))
									.parse(
										JSON.parse(
											await readFile(
												arguments_[copiedFromIndex + 1] ?? '',
												'utf8'
											)
										)
									);
					const subjects = isRootReceipt
						? paths.map((storePath) =>
								references.includes(storePath)
									? {
											origin: 'republished',
											storePath,
											narHash: 'aa'.repeat(32),
											signatures: [],
											metadataSource:
												manifestSources.get(storePath) ??
												arguments_[arguments_.indexOf('--reference-source') + 1]
										}
									: copiedFrom[storePath] === undefined
										? {
												origin: 'store-held',
												storePath,
												narHash: 'aa'.repeat(32),
												buildStore:
													arguments_[arguments_.indexOf('--store') + 1]
											}
										: {
												origin: 'copied',
												storePath,
												narHash: 'aa'.repeat(32),
												signatures: [],
												copiedFrom: copiedFrom[storePath]
											}
							)
						: positionalPaths.map((storePath) =>
								copiedFrom[storePath] === undefined
									? {
											origin: 'store-held',
											storePath,
											narHash: 'aa'.repeat(32),
											buildStore: arguments_[arguments_.indexOf('--store') + 1]
										}
									: {
											origin: 'copied',
											storePath,
											narHash: 'aa'.repeat(32),
											signatures: [],
											copiedFrom: copiedFrom[storePath]
										}
							);
					await writeFile(
						receiptFile,
						`${JSON.stringify({ version: 3, paths, subjects })}\n`
					);
				}

				if (arguments_[1] === 'push' && arguments_.includes('--roots-file')) {
					if (flowPlan.rootPushFailure !== undefined) {
						throw new CupboardReportedError(1, flowPlan.rootPushFailure);
					}

					if (flowPlan.rootPushResults !== undefined) {
						return flowPlan.rootPushResults;
					}
				}

				if (
					flowPlan.receiptPushResults !== undefined &&
					arguments_[1] === 'push' &&
					arguments_.includes('--store')
				) {
					return flowPlan.receiptPushResults;
				}

				return cupboardStub({
					plan: planCohortSuccess({
						capacity: measuredCapacity,
						buildSet: plannedBuildSet,
						dependencyBuilds: flowPlan.dependencyBuilds,
						dependencyCopies: flowPlan.dependencyCopies,
						rebuildSet: options.build === 'rebuild' ? plannedBuildSet : [],
						availability: flowPlan
					}),
					reprobe: planReprobeSuccess(
						flowPlan.withdrawn,
						flowPlan.reprobedBuildSet ?? plannedBuildSet
					)
				})(_binaryPath, arguments_, environment);
			}
		);
		const localOutputs = new Map<string, readonly string[]>([
			[appQueryInstallable, [appPath]],
			[libraryQueryInstallable, [libraryBuiltPath]],
			[floatingQueryInstallable, [floatingBuiltPath]],
			['.#packages.x86_64-linux.app^out', [appPath]],
			['.#packages.x86_64-linux.lib^out', [libraryBuiltPath]],
			[
				'.#packages.x86_64-linux.multi^out,dev',
				[libraryBuiltPath, referencePath]
			],
			[
				'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv^dev,out',
				[libraryBuiltPath, referencePath]
			],
			['.#packages.x86_64-linux.floating^out', [floatingBuiltPath]]
		]);
		const runNixBuild = vi.fn((installables: readonly string[]) =>
			Promise.resolve({
				paths:
					installables.length === 1
						? [...(localOutputs.get(installables[0] ?? '') ?? [])]
						: [...builtPaths],
				status: 0,
				copiedFrom: new Map()
			})
		);
		let didEvaluationReceiveSignal = false;
		const runNixDerivationShow = vi.fn(
			(
				installables: readonly string[],
				options?: {
					signal?: AbortSignal;
					isRecursive?: boolean;
					dependencies?: NixDerivationShowDependencies;
				}
			) => {
				didEvaluationReceiveSignal = options?.signal === signal;
				sequence.push('evaluate');

				return Promise.resolve(
					installables.map((installable) =>
						storePathSchema.parse(
							installable.includes('.app')
								? '/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv'
								: installable.includes('.lib') || installable.includes('.multi')
									? '/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv'
									: '/nix/store/4123456789abcdfghijklmnpqrsvwxyz-float.drv'
						)
					)
				);
			}
		);
		const materialiseGraph = (
			_installables: readonly string[]
		): Promise<void> => {
			sequence.push('materialise');

			return Promise.resolve();
		};
		const resolveLocalDerivationGraph = (
			derivations: readonly StorePathString[]
		) =>
			Promise.resolve({
				dependencyOutputs: (flowPlan.dependencyReferences ?? []).map(
					(storePath) => ({ storePath, requiredBy: derivations })
				),
				buildInputs: new Map([
					...(flowPlan.dependencyReferences ?? []).map(
						(storePath) => [storePath, []] as const
					),
					[
						storePathSchema.parse(appPath),
						flowPlan.dependencyReferences ?? []
					] as const
				]),
				closure: [...derivations, storePathSchema.parse(referencePath)],
				floatingOutputs: [],
				substitutableDerivations: derivations,
				outputs: [
					{
						path: storePathSchema.parse(appPath),
						installable: derivedPath(appQueryInstallable)
					}
				]
			});
		let didCopyReceiveSignal = false;
		const runNixCopy = vi.fn(
			(
				_installables: readonly string[],
				_store: string,
				options?: {
					signal?: AbortSignal;
					dependencies?: NixCopyDependencies;
				}
			) => {
				didCopyReceiveSignal = options?.signal === signal;
				sequence.push('copy');

				return Promise.resolve();
			}
		);
		let didBuildReceiveSignal = false;
		let didProtectionReceiveSignal = false;
		const withLocalDerivationRoots: WithLocalDerivationRoots = async (
			derivations,
			use,
			receivedSignal
		) => {
			didProtectionReceiveSignal = receivedSignal === signal;
			sequence.push('local session');

			const uniqueDerivations = new Set(derivations);

			for (const derivation of uniqueDerivations) {
				sequence.push(`local root ${derivation}`);
			}

			try {
				return await use();
			} finally {
				sequence.push('local closed');
			}
		};
		const runNixBuildWithResults = vi.fn(
			async (
				installables: readonly NixDerivedPathString[],
				_maxJobs: string,
				_store: string,
				publish: RemoteBuildPublisher,
				options?: RemoteBuildSessionOptions & { signal?: AbortSignal }
			) => {
				didBuildReceiveSignal = options?.signal === signal;
				isRemoteConnectionOpen = true;
				lifecycle.push('opened');
				sequence.push('session');

				const build = buildAndRootNixResults(
					{
						readDerivation: (drvPath) =>
							Promise.resolve(remoteDerivation(drvPath)),
						buildPathsWithResults: (targets) => {
							const requested = new Set(
								targets.map((target) => canonicalNixDerivedPath(target))
							);

							return Promise.resolve(
								results.filter((result) =>
									requested.has(canonicalNixDerivedPath(result.target))
								)
							);
						},
						queryValidPaths: () => Promise.resolve([]),
						resolveClosure: (storePaths) =>
							Promise.resolve(
								(publicationPaths ?? storePaths).map((storePath) =>
									remotePathInfo(storePath)
								)
							),
						addTempRoot: () => Promise.resolve()
					},
					installables,
					(builds, failures, paths, provenanceRebuilds) =>
						publish(
							builds,
							failures,
							paths,
							provenanceRebuilds,
							observedCopies,
							(targets) =>
								Promise.resolve(
									(targets.includes(storePathSchema.parse(appPath))
										? (publicationPaths ?? targets)
										: targets
									).map((storePath) => remotePathInfo(storePath))
								)
						),
					options
				);
				const [result] = await Promise.allSettled([build] as const);

				isRemoteConnectionOpen = false;
				lifecycle.push('closed');
				sequence.push('closed');

				if (result.status !== 'rejected') {
					return;
				}

				if (flowPlan.captureBuildError !== true) {
					throw result.reason;
				}

				buildError = result.reason;
			}
		);

		try {
			await buildCohortAction(options, {
				environment: { ...environment, ...flowPlan.environment },
				dependencies: {
					inspectVersion: () => Promise.resolve('v0.0.56'),
					now: () => 0,
					...(flowPlan.documentVersions !== undefined && {
						inspectDocumentVersions: () =>
							Promise.resolve(flowPlan.documentVersions ?? {})
					}),
					...((flowPlan.buildPushOptions !== undefined ||
						flowPlan.planCohortOptions !== undefined) && {
						inspectCommandOptions: (_binaryPath, command) => {
							const optionsByCommand = new Map([
								['build-push', flowPlan.buildPushOptions],
								['plan cohort', flowPlan.planCohortOptions]
							]);

							const supported = optionsByCommand.get(command.join(' '));

							return Promise.resolve(new Set(supported));
						}
					}),
					fetcher: async (input, init) => {
						const request = new Request(input, init);
						const requestUrl = request.url;

						if (requestUrl === `${url}/api/v1/missing-paths`) {
							if (flowPlan.baseStatus !== undefined) {
								return new Response('forbidden', {
									status: flowPlan.baseStatus
								});
							}
							const { storePathHashes } = z
								.object({ storePathHashes: z.array(z.string()) })
								.parse(await request.json());
							const served = new Set<string>(
								flowPlan.baseServed?.map((storePath) =>
									StorePath.hash(storePath)
								)
							);

							return Response.json({
								missingStorePathHashes: storePathHashes.filter(
									(hash) => !served.has(hash)
								)
							});
						}

						const app = storePathSchema.parse(appPath);
						const source =
							options.referenceSource ??
							`${url}/reuse/${options.reuseView ?? ''}`;
						const info =
							flowPlan.metadata === undefined &&
							requestUrl === `${source}/${StorePath.hash(app)}.narinfo`
								? cacheNarInfo(app)
								: flowPlan.metadata?.get(requestUrl);
						return new Response(info, {
							status: info === undefined ? 404 : 200
						});
					},
					tenantDependencyReferences: (paths, referenceOptions) => {
						flowPlan.inspectDependencySources?.(
							paths,
							referenceOptions.sources,
							referenceOptions.tenantUrl
						);
						referenceOptions.onProgress?.({
							traceId: '0123456789abcdef0123456789abcdef',
							source: 'https://cache.example.test/t/acme',
							mode: 'legacy',
							checked: paths.length,
							total: paths.length,
							found: paths.length,
							requests: 1,
							inFlight: 0,
							elapsedMs: 2500
						});
						return Promise.resolve(
							paths.map((storePath) => ({
								storePath,
								source:
									referenceOptions.sources.at(-1)?.url.href ??
									'https://cache.example.test/t/acme',
								narinfo: cacheNarInfo(storePath),
								kind: 'intermediate' as const
							}))
						);
					},
					selectPublicationPaths: async (candidates, selectionOptions) => {
						publicationTenantUrls.push(selectionOptions.tenantUrl?.href);
						const baseServed =
							(await selectionOptions.baseServed?.(
								candidates.map((candidate) =>
									storePathSchema.parse(candidate.storePath)
								)
							)) ?? [];
						const leftUpstream =
							selectionOptions.substituter === 'leave'
								? [...(flowPlan.externallyServed ?? []), ...baseServed]
										.filter((storePath) =>
											candidates.some(
												(candidate) =>
													candidate.storePath === storePath &&
													candidate.origin !== 'built'
											)
										)
										.map((storePath) => storePathSchema.parse(storePath))
								: [];
						return {
							published: candidates
								.filter(
									(candidate) =>
										!leftUpstream.includes(
											storePathSchema.parse(candidate.storePath)
										)
								)
								.map((candidate) => storePathSchema.parse(candidate.storePath)),
							leftUpstream
						};
					},
					runCupboard: runCupboardMock,
					runNixBuild,
					runNixBuildWithResults,
					runNixDerivationShow,
					materialiseDerivationGraph: materialiseGraph,
					importEncryptedDerivations: (_archive, derivations) => {
						sequence.push('import');

						return Promise.resolve({
							archivePaths: derivations.length,
							decryptMs: 10,
							unpackMs: 0,
							verifyMs: 0,
							copyMs: 0
						});
					},
					resolveLocalDerivationGraph,
					runNixCopy,
					withLocalDerivationRoots,
					withLocalStoreSession: (use) =>
						use(
							{
								addTempRoot: () => Promise.resolve(),
								buildPathsWithResults: () => Promise.resolve([]),
								resolveClosure: () => Promise.resolve([])
							},
							flowPlan.localStore ?? 'daemon'
						),
					materialiseCachedClosure: (closureOptions) => {
						materialiseCalls.push({
							sources: closureOptions.sources,
							store: closureOptions.store,
							localStore: closureOptions.localStore
						});
						for (const source of closureOptions.sources) {
							if (source.paths.length > 0) {
								closureOptions.onReferenced(
									source.url,
									(flowPlan.referencedClosure ?? source.paths).map(
										(storePath) => ({
											storePath,
											narinfo: NarInfo.fromFields({
												storePath,
												url: 'nar/fixture.nar.zst',
												compression: 'zstd',
												fileHash: NixSha256Hash.fromDigest(
													Buffer.alloc(32, 0xaa)
												).toString(),
												fileSize: 1,
												narHash: NixSha256Hash.fromDigest(
													Buffer.alloc(32, 0xaa)
												).toString(),
												narSize: 1,
												references: [],
												sigs: []
											}).render()
										})
									)
								);
							}
						}

						return Promise.resolve(flowPlan.materialisedClosure ?? []);
					},
					reporter: {
						...recordingReporter(
							warnings,
							progress,
							information,
							warningMessages,
							flowPlan.phaseFacts
						),
						result(payload) {
							reportedResults.push(payload);
						}
					},
					signal
				}
			});
		} catch (error: unknown) {
			if (
				flowPlan.referenceUploadRequired !== true &&
				flowPlan.rootPushFailure === undefined
			) {
				throw error;
			}

			actionError = error;
		}

		const outputRaw =
			actionError === undefined
				? await readFile(path.join(directory, 'github-output'), 'utf8')
				: '';
		const cohortsFilePath = path.join(
			directory,
			`cupboard-build-cohorts-${cohortKey}.json`
		);
		let cohortsFile: unknown;
		try {
			cohortsFile = JSON.parse(await readFile(cohortsFilePath, 'utf8'));
		} catch {
			cohortsFile = undefined;
		}

		return {
			calls,
			reportedResults,
			planInput,
			receiptLine: outputRaw
				.split('\n')
				.find((line) => line.startsWith('receipt-file=')),
			cohortsFile,
			nixBuilds: runNixBuild.mock.calls,
			resultBuilds: runNixBuildWithResults.mock.calls.map((call) =>
				call.slice(0, 3)
			),
			progress,
			informationCount: information.length,
			warnings,
			warningMessages,
			actionError,
			buildError,
			materialiseCalls,
			publicationTenantUrls,
			remoteConnection: {
				signal,
				lifecycle,
				sequence,
				evaluationCalls: runNixDerivationShow.mock.calls,
				copyCalls: runNixCopy.mock.calls,
				didEvaluationReceiveSignal,
				didCopyReceiveSignal,
				didBuildReceiveSignal,
				didProtectionReceiveSignal,
				cupboardCalls
			}
		};
	}

	it('lists the paths that a remote-store publication kept from the cache in the job summary', async () => {
		const localNarHash = NixSha256Hash.fromDigest(
			Buffer.alloc(32, 0xaa)
		).toString();
		const cacheNarHash = NixSha256Hash.fromDigest(
			Buffer.alloc(32, 0xbb)
		).toString();
		const run = await runPublicationFlow(
			{
				...baseOptions(),
				cohortJson: remotelyQueryableCohortJson(),
				publish: 'outputs',
				store: 'ssh-ng://build@example.test'
			},
			{
				builtPaths: [libraryBuiltPath],
				results: [remoteResult('built')],
				plannedBuildSet: [libraryQueryInstallable],
				observedCopies: new Map(),
				flowPlan: {
					receiptPushResults: [
						{
							kind: 'divergence-summary',
							data: {
								diverged: [
									{ storePath: libraryBuiltPath, localNarHash, cacheNarHash }
								]
							}
						}
					]
				}
			}
		);

		expect(
			run.reportedResults
				.filter((result) => result.kind === 'cohort-summary')
				.map((result) =>
					result.rows.filter((row) => row.label === "Kept the cache's copy")
				)
		).toStrictEqual([
			[
				{
					label: "Kept the cache's copy",
					value: `${path.basename(libraryBuiltPath)} (local ${localNarHash}, cache ${cacheNarHash})`
				}
			]
		]);
	});

	const multiOutputQueryInstallable =
		'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv^dev,out';

	it.each([
		{
			name: 'by their flake attributes',
			derivationCacheFile: undefined,
			owners: [
				'.#packages.x86_64-linux.multi^out,dev',
				'.#packages.x86_64-linux.floating^out'
			]
		},
		{
			name: "by their planned derivations after importing the plan job's derivations",
			derivationCacheFile:
				'/runner/temp/cupboard-derivations/cupboard-derivations.tar',
			owners: [multiOutputQueryInstallable, floatingQueryInstallable]
		}
	])(
		'rebuilds queryable targets whose output paths cannot be predicted under supervision and resolves them $name',
		async ({ derivationCacheFile, owners }) => {
			const options: BuildCohortOptions = {
				...baseOptions(),
				cohortJson: cohortJson({
					remote: false,
					attrs: [
						'.#packages.x86_64-linux.app',
						'.#packages.x86_64-linux.multi',
						'.#packages.x86_64-linux.floating'
					],
					installables: [
						'.#packages.x86_64-linux.app^out',
						'.#packages.x86_64-linux.multi^out,dev',
						'.#packages.x86_64-linux.floating^out'
					],
					queryInstallables: [
						appQueryInstallable,
						multiOutputQueryInstallable,
						floatingQueryInstallable
					],
					expectedPaths: [appPath, undefined, undefined],
					roots: [
						'github:owner/repo/main/app',
						'github:owner/repo/main/multi',
						'github:owner/repo/main/floating'
					]
				}),
				publish: 'outputs',
				build: 'rebuild',
				...(derivationCacheFile !== undefined && { derivationCacheFile })
			};
			const unpredictableInstallables = [
				multiOutputQueryInstallable,
				floatingQueryInstallable
			];
			const installables = [appQueryInstallable, ...unpredictableInstallables];
			const run = await runPublicationFlow(options, {
				builtPaths: [
					appPath,
					libraryBuiltPath,
					referencePath,
					floatingBuiltPath
				],
				results: [],
				plannedBuildSet: installables
			});

			expect({
				cohortsFile: run.cohortsFile,
				nixBuilds: run.nixBuilds.map((call) => call.slice(0, 4))
			}).toStrictEqual({
				cohortsFile: {
					cohorts: [
						{
							installables,
							rebuild: true,
							keepGoing: true
						}
					]
				},
				nixBuilds: [
					[installables, '', '', outLinkDirectory(directory)],
					...owners.map((owner, index) => [
						[owner],
						'',
						'',
						path.join(outLinkDirectory(directory), 'owners', String(index))
					])
				]
			});
		}
	);

	it.each([
		{
			name: 'the default reference cache',
			cache: 'pr-cache',
			referenceSource: url,
			reuseView: '',
			configured: '',
			selectedSource: url,
			credential: {
				user: 'cupboard',
				password: viewAccessKey
			}
		},
		{
			name: 'the explicit reference cache before a configured duplicate',
			cache: 'pr-cache',
			referenceSource: url,
			reuseView: '',
			configured: url,
			selectedSource: url,
			credential: {
				user: 'cupboard',
				password: viewAccessKey
			}
		},
		{
			name: 'the merged PR reference cache',
			cache: '',
			referenceSource: `${url}/cache/gh-1234-pr-42`,
			reuseView: '',
			configured: '',
			selectedSource: `${url}/cache/gh-1234-pr-42`,
			credential: {
				user: 'cupboard',
				password: viewAccessKey
			}
		},
		{
			name: 'the explicit reuse view',
			cache: '',
			referenceSource: undefined,
			reuseView: 'prs',
			configured: '',
			selectedSource: `${url}/reuse/prs`,
			credential: {
				user: 'cupboard',
				password: viewAccessKey
			}
		},
		{
			name: 'a configured tenant cache',
			cache: '',
			referenceSource: undefined,
			reuseView: '',
			configured: `${url}/cache/configured`,
			selectedSource: `${url}/cache/configured`,
			credential: undefined
		}
	])(
		'uses $name for cached build dependency publication',
		async ({
			cache,
			referenceSource,
			reuseView,
			configured,
			selectedSource,
			credential
		}) => {
			vi.stubEnv('NIX_CONFIG', `builders =\nsubstituters = ${configured}\n`);
			const phaseFacts: { phase: string; label: string; value: string }[] = [];
			const sourceCalls: {
				tenantUrl: string | undefined;
				paths: readonly StorePathString[];
				sources: readonly {
					url: string;
					paths: readonly StorePathString[];
					credential?: { user: string; password: string };
				}[];
			}[] = [];
			const run = await runPublicationFlow(
				{
					...baseOptions(),
					publish: 'built',
					cache,
					reuseView,
					...(referenceSource !== undefined && { referenceSource }),
					cohortJson: remotelyQueryableCohortJson({
						remote: false,
						attrs: ['.#packages.x86_64-linux.app'],
						installables: ['.#packages.x86_64-linux.app^out'],
						queryInstallables: [appQueryInstallable],
						expectedPaths: [appPath],
						roots: ['github:owner/repo/main/app']
					})
				},
				{
					builtPaths: [],
					results: [],
					plannedBuildSet: [],
					observedCopies: new Map(),
					flowPlan: {
						...(configured === ''
							? { publishByReference: [appPath] }
							: { attachOnly: [appPath] }),
						phaseFacts,
						environment: { VIEW_ACCESS_KEY: viewAccessKey },
						dependencyReferences: [storePathSchema.parse(referencePath)],
						inspectDependencySources: (paths, sources, tenantUrl) => {
							sourceCalls.push({
								tenantUrl: tenantUrl?.href,
								paths,
								sources: sources.map(({ url: sourceUrl, ...source }) => ({
									...source,
									url: canonicalHref(sourceUrl)
								}))
							});
						}
					}
				}
			);
			expect({
				sourceCalls,
				phaseFacts: phaseFacts.filter(
					({ phase }) => phase === 'Checking tenant dependency metadata'
				),
				builds: run.nixBuilds,
				error: run.actionError
			}).toStrictEqual({
				sourceCalls: [
					{
						tenantUrl: url,
						paths: [referencePath],
						sources: [
							{ url: cache === '' ? url : `${url}/cache/${cache}`, paths: [] },
							{
								url: selectedSource,
								paths: [],
								...(credential !== undefined && { credential })
							}
						]
					}
				],
				phaseFacts: Object.entries({
					traceId: '0123456789abcdef0123456789abcdef',
					source: 'https://cache.example.test/t/acme',
					mode: 'legacy',
					checked: '1/1',
					found: '1',
					requests: '1',
					inFlight: '0',
					elapsed: '2.5s'
				}).map(([label, value]) => ({
					phase: 'Checking tenant dependency metadata',
					label,
					value
				})),
				builds: [],
				error: undefined
			});
		}
	);

	it.each(['destination', 'reuse', 'reprobe', 'build'] as const)(
		'publishes tenant build dependencies by reference for a %s target',
		async (source) => {
			const probePaths: (readonly StorePathString[])[] = [];
			const options = {
				...baseOptions(),
				publish: 'built',
				reuseView: 'prs',
				runRoot: 'github:owner/repo/run/1',
				cohortJson: remotelyQueryableCohortJson({
					remote: false,
					attrs: ['.#packages.x86_64-linux.app'],
					installables: ['.#packages.x86_64-linux.app^out'],
					queryInstallables: [appQueryInstallable],
					expectedPaths: [appPath],
					roots: ['github:owner/repo/main/app']
				})
			};
			const run = await runPublicationFlow(options, {
				builtPaths: source === 'build' ? [appPath] : [],
				results: [],
				plannedBuildSet:
					source === 'build' || source === 'reprobe'
						? [appQueryInstallable]
						: [],
				observedCopies: new Map(),
				flowPlan: {
					attachOnly: source === 'destination' ? [appPath] : [],
					publishByReference: source === 'reuse' ? [appPath] : [],
					...(source === 'reprobe' && {
						reprobedBuildSet: [],
						withdrawn: [
							{
								installable: appQueryInstallable,
								storePath: appPath,
								outcome: 'publishByReference'
							}
						]
					}),
					dependencyReferences: [storePathSchema.parse(referencePath)],
					inspectDependencySources: (paths) => {
						probePaths.push(paths);
					},
					...(source === 'build' && { streamedBuilt: [appPath] })
				}
			});
			const receiptContents = await readFile(
				path.join(directory, 'cupboard-cohort-receipt.json'),
				'utf8'
			);
			const receipt = buildReceiptV3Schema.parse(JSON.parse(receiptContents));
			const referencePushes = run.calls.filter((call) =>
				call.includes('--reference-manifest')
			);
			const intermediates = await Promise.all(
				referencePushes.map(async (call) => {
					const contents = await readFile(
						argumentValue(call, '--reference-manifest') ?? '',
						'utf8'
					);
					const manifest = referencePublicationManifestSchema.parse(
						JSON.parse(contents)
					);
					return manifest.paths
						.filter((entry) => entry.kind === 'intermediate')
						.map((entry) => entry.storePath);
				})
			);
			const localIntermediates = await Promise.all(
				run.calls
					.filter((call) => call.includes('--intermediate-paths-file'))
					.map((call) =>
						readPathManifest(
							argumentValue(call, '--intermediate-paths-file') ?? ''
						)
					)
			);
			expect({
				probePaths,
				localIntermediates: localIntermediates.flat(),
				delegation: run.calls
					.filter((call) => call[1] === 'build-push')
					.map((call) => call.includes('--no-reference-dependencies')),
				intermediates: intermediates.flat(),
				paths: receipt.paths,
				targetOrigins: receipt.subjects
					.filter((subject) => subject.storePath === appPath)
					.map((subject) => subject.origin),
				origins: receipt.subjects
					.filter((subject) => subject.storePath === referencePath)
					.map((subject) => subject.origin),
				runtimeWalks: run.materialiseCalls,
				builds: run.nixBuilds.length,
				runRoots: referencePushes.map((call) =>
					argumentValue(call, '--run-root')
				)
			}).toStrictEqual({
				probePaths: [[storePathSchema.parse(referencePath)]],
				localIntermediates: [],
				delegation: source === 'build' ? [true] : [],
				intermediates: [referencePath],
				paths:
					source === 'destination' ? [referencePath] : [appPath, referencePath],
				targetOrigins:
					source === 'destination'
						? []
						: [source === 'build' ? 'built' : 'republished'],
				origins: ['republished'],
				runtimeWalks: [],
				builds: source === 'build' ? 1 : 0,
				runRoots: referencePushes.map(() => 'github:owner/repo/run/1')
			});
		}
	);
	describe('with a base cache', () => {
		const runRoot = 'github:owner/repo/run/1';
		const layeredOptions = (
			overrides: Partial<BuildCohortOptions> = {}
		): BuildCohortOptions => ({
			...baseOptions(),
			publish: 'built',
			cache: 'pr-1',
			referenceSource: url,
			baseCache: url,
			runRoot,
			cohortJson: remotelyQueryableCohortJson({
				remote: false,
				attrs: ['.#packages.x86_64-linux.app', '.#packages.x86_64-linux.lib'],
				installables: [
					'.#packages.x86_64-linux.app^out',
					'.#packages.x86_64-linux.lib^out'
				],
				queryInstallables: [appQueryInstallable, libraryQueryInstallable],
				expectedPaths: [appPath, libraryBuiltPath],
				roots: ['github:owner/repo/main/app', 'github:owner/repo/main/lib']
			}),
			...overrides
		});

		it('publishes only the target that the base cache does not serve', async () => {
			const run = await runPublicationFlow(layeredOptions(), {
				builtPaths: [libraryBuiltPath],
				results: [],
				plannedBuildSet: [libraryQueryInstallable],
				flowPlan: {
					attachOnly: [],
					baseServed: [storePathSchema.parse(appPath)],
					planCohortOptions: ['--base-cache'],
					documentVersions: {
						buildInputs: 1,
						dependencyGraph: 1,
						cohortRoots: 1
					},
					dependencyReferences: [storePathSchema.parse(referencePath)],
					streamedBuilt: [libraryBuiltPath]
				}
			});
			const rootsFile = run.calls
				.map((call) => argumentValue(call, '--roots-file'))
				.find((file) => file !== undefined);

			expect({
				error: run.actionError,
				sources: sourceOptions(run.calls),
				roots: await readJsonFile(rootsFile ?? ''),
				referencePushes: run.calls.filter(
					(call) =>
						call.includes('--reference-paths-file') ||
						call.includes('--reference-manifest')
				),
				summary: run.reportedResults.map((result) => result.data)
			}).toStrictEqual({
				error: undefined,
				sources: [
					'plan cohort',
					'plan reprobe',
					'build-push',
					'plan dependencies'
				].map((command) => ({
					command,
					baseCache: url,
					referenceSource: undefined
				})),
				roots: {
					version: 1,
					roots: [
						{ action: 'set', name: 'github:owner/repo/main/app', targets: [] },
						{
							action: 'set',
							name: 'github:owner/repo/main/lib',
							targets: [libraryBuiltPath]
						}
					]
				},
				referencePushes: [],
				summary: [
					{
						durationMs: 0,
						roots: [
							{
								attrs: ['.#packages.x86_64-linux.app'],
								outcomes: ['base-served'],
								retention: { kind: 'cache' },
								root: 'github:owner/repo/main/app'
							},
							{
								attrs: ['.#packages.x86_64-linux.lib'],
								outcomes: ['built'],
								retention: { kind: 'cache' },
								root: 'github:owner/repo/main/lib'
							}
						]
					}
				]
			});
		});

		it('publishes by reference with a cupboard without base cache support', async () => {
			const run = await runPublicationFlow(layeredOptions(), {
				builtPaths: [libraryBuiltPath],
				results: [],
				plannedBuildSet: [libraryQueryInstallable],
				flowPlan: {
					attachOnly: [],
					publishByReference: [appPath],
					planCohortOptions: [],
					documentVersions: {
						buildInputs: 1,
						dependencyGraph: 1,
						cohortRoots: 1
					},
					dependencyReferences: [storePathSchema.parse(referencePath)],
					streamedBuilt: [libraryBuiltPath]
				}
			});

			expect({
				error: run.actionError,
				sources: sourceOptions(run.calls)
			}).toStrictEqual({
				error: undefined,
				sources: [
					{
						command: 'plan cohort',
						baseCache: undefined,
						referenceSource: url
					},
					{
						command: 'plan reprobe',
						baseCache: undefined,
						referenceSource: url
					},
					{
						command: 'build-push',
						baseCache: undefined,
						referenceSource: undefined
					},
					{
						command: 'plan dependencies',
						baseCache: undefined,
						referenceSource: url
					}
				]
			});
		});

		it.each([
			{ name: 'serves', baseServed: [referencePath], probes: [] },
			{ name: 'does not serve', baseServed: [], probes: [[referencePath]] }
		])(
			'without the dependency pass, keeps only a build dependency that the base cache does not serve (the base cache $name it)',
			async ({ baseServed, probes }) => {
				const probed: (readonly StorePathString[])[] = [];
				const run = await runPublicationFlow(layeredOptions({ runRoot: '' }), {
					builtPaths: [libraryBuiltPath],
					results: [],
					plannedBuildSet: [libraryQueryInstallable],
					flowPlan: {
						attachOnly: [appPath],
						baseServed: baseServed.map((storePath) =>
							storePathSchema.parse(storePath)
						),
						planCohortOptions: ['--base-cache'],
						dependencyReferences: [storePathSchema.parse(referencePath)],
						inspectDependencySources: (paths) => {
							probed.push(paths);
						},
						streamedBuilt: [libraryBuiltPath]
					}
				});

				expect({ error: run.actionError, probed }).toStrictEqual({
					error: undefined,
					probed: probes
				});
			}
		);

		it('does not push a remote store output that the base cache serves', async () => {
			const run = await runPublicationFlow(
				{
					...baseOptions(),
					store: 'ssh-ng://builder',
					publish: 'outputs',
					cache: 'pr-1',
					baseCache: url,
					cohortJson: remotelyQueryableCohortJson()
				},
				{
					results: [remoteResult('substituted')],
					flowPlan: {
						attachOnly: [],
						baseServed: [storePathSchema.parse(libraryBuiltPath)],
						planCohortOptions: ['--base-cache']
					}
				}
			);

			expect({
				error: run.actionError,
				left: await readJsonFile(
					path.join(directory, 'cupboard-cohort-left-upstream.json')
				),
				targets: await readPathManifest(
					path.join(directory, 'cupboard-cohort-target-paths.txt')
				)
			}).toStrictEqual({
				error: undefined,
				left: { leftUpstream: [leftUpstreamPath, libraryBuiltPath] },
				targets: []
			});
		});

		it('publishes remote store outputs and warns when the base cache returns 403', async () => {
			const run = await runPublicationFlow(
				{
					...baseOptions(),
					store: 'ssh-ng://builder',
					publish: 'outputs',
					cache: 'pr-1',
					baseCache: url,
					cohortJson: remotelyQueryableCohortJson()
				},
				{
					results: [remoteResult('substituted')],
					flowPlan: {
						attachOnly: [],
						baseStatus: 403,
						planCohortOptions: ['--base-cache']
					}
				}
			);

			expect({
				error: run.actionError,
				targets: await readPathManifest(
					path.join(directory, 'cupboard-cohort-target-paths.txt')
				),
				warned: run.warnings.some((line) =>
					line.includes(`Could not check the base cache ${url}`)
				)
			}).toStrictEqual({
				error: undefined,
				targets: [libraryBuiltPath],
				warned: true
			});
		});
	});

	describe('with plan dependencies', () => {
		const passVersions: DocumentVersions = {
			buildInputs: 1,
			dependencyGraph: 1
		};
		const runRoot = 'github:owner/repo/run/1';
		const destination = 'https://cache.example.test/t/acme';
		const cohortOptions = (
			overrides: Partial<BuildCohortOptions> = {}
		): BuildCohortOptions => ({
			...baseOptions(),
			publish: 'built',
			reuseView: 'prs',
			runRoot,
			cohortJson: remotelyQueryableCohortJson({
				remote: false,
				attrs: ['.#packages.x86_64-linux.app'],
				installables: ['.#packages.x86_64-linux.app^out'],
				queryInstallables: [appQueryInstallable],
				expectedPaths: [appPath],
				roots: ['github:owner/repo/main/app']
			}),
			...overrides
		});

		async function runWithPass(
			source: 'destination' | 'reuse' | 'build',
			options: BuildCohortOptions,
			flowPlan: {
				readonly documentVersions?: DocumentVersions;
				readonly buildPushOptions?: readonly string[];
				readonly dependencyPass?: Record<string, unknown>;
				readonly metadata?: ReadonlyMap<string, string>;
				readonly streamedLeftUpstream?: readonly string[];
				readonly environment?: Environment;
			}
		): Promise<{
			readonly run: PublicationRun;
			readonly probePaths: readonly (readonly StorePathString[])[];
		}> {
			const probePaths: (readonly StorePathString[])[] = [];
			const run = await runPublicationFlow(options, {
				builtPaths: source === 'build' ? [appPath] : [],
				results: [],
				plannedBuildSet: source === 'build' ? [appQueryInstallable] : [],
				observedCopies: new Map(),
				flowPlan: {
					attachOnly: source === 'destination' ? [appPath] : [],
					publishByReference: source === 'reuse' ? [appPath] : [],
					dependencyReferences: [storePathSchema.parse(referencePath)],
					inspectDependencySources: (paths) => {
						probePaths.push(paths);
					},
					...(source === 'build' && { streamedBuilt: [appPath] }),
					environment: { VIEW_ACCESS_KEY: viewAccessKey },
					...flowPlan
				}
			});

			return { run, probePaths };
		}

		it.each([destination, `${destination}/reuse/prs`])(
			'publishes the target snapshot from %s and its runtime-only sibling',
			async (targetSource) => {
				const source = `${destination}/reuse/prs`;
				const app = storePathSchema.parse(appPath);
				const library = storePathSchema.parse(referencePath);
				const sibling = storePathSchema.parse(libraryBuiltPath);
				const upstream = storePathSchema.parse(floatingBuiltPath);
				const siblingInfo = cacheNarInfo(sibling, [library, upstream]);
				const targetInfo = cacheNarInfo(app, [library]);
				const metadata = new Map([
					[`${targetSource}/${StorePath.hash(app)}.narinfo`, targetInfo],
					[
						`${destination}/${StorePath.hash(library)}.narinfo`,
						cacheNarInfo(library, [sibling])
					],
					[
						`${source}/${StorePath.hash(library)}.narinfo`,
						cacheNarInfo(library)
					],
					[`${source}/${StorePath.hash(sibling)}.narinfo`, siblingInfo]
				]);
				const { run } = await runWithPass('reuse', cohortOptions(), {
					documentVersions: passVersions,
					metadata
				});
				expect(run.actionError).toBeUndefined();
				const receipt = buildReceiptV3Schema.parse(
					await readJsonFile(
						path.join(directory, 'cupboard-cohort-receipt.json')
					)
				);
				const manifests = await Promise.all(
					run.calls
						.filter((call) => call.includes('--reference-manifest'))
						.map(async (call) =>
							referencePublicationManifestSchema.parse(
								await readJsonFile(
									argumentValue(call, '--reference-manifest') ?? ''
								)
							)
						)
				);
				expect({
					paths: receipt.paths,
					manifests,
					builds: run.nixBuilds,
					localIntermediates: await readPathManifest(
						path.join(directory, 'cupboard-cohort-intermediate-paths.txt')
					)
				}).toStrictEqual({
					paths: [app, sibling],
					manifests: [
						{
							version: 1,
							paths: [
								{
									storePath: sibling,
									source,
									narinfo: siblingInfo,
									kind: 'intermediate'
								}
							]
						},
						{
							version: 1,
							paths: [
								{
									storePath: app,
									source: targetSource,
									narinfo: targetInfo,
									kind: 'target'
								}
							]
						}
					],
					builds: [],
					localIntermediates: []
				});
			}
		);

		it('fails if neither cache still serves the planned reference target', async () => {
			await expect(
				runWithPass('reuse', cohortOptions(), {
					documentVersions: passVersions,
					metadata: new Map()
				})
			).rejects.toBeInstanceOf(CachedClosureSourceUnavailableError);
		});

		it('keeps destination targets remote when they share a root with a captured target', async () => {
			const root = 'github:owner/repo/main';
			const probes: (readonly StorePathString[])[] = [];
			const run = await runPublicationFlow(
				cohortOptions({
					cohortJson: remotelyQueryableCohortJson({
						remote: false,
						expectedPaths: [appPath, libraryBuiltPath, floatingBuiltPath],
						roots: [root, root, root]
					})
				}),
				{
					builtPaths: [],
					results: [],
					plannedBuildSet: [],
					flowPlan: {
						dependencyReferences: [storePathSchema.parse(appPath)],
						inspectDependencySources(paths) {
							probes.push(paths);
						},
						publishByReference: [appPath],
						attachOnly: [libraryBuiltPath, floatingBuiltPath]
					}
				}
			);
			const push =
				run.calls.find((call) => call.includes('--reference-manifest')) ?? [];
			const file = argumentValue(push, '--reference-paths-file');
			expect({
				error: run.actionError,
				probes,
				local: argumentValue(push, '--paths-file'),
				source: argumentValue(push, '--reference-source'),
				paths: file === undefined ? [] : await readPathManifest(file)
			}).toStrictEqual({
				error: undefined,
				probes: [],
				local: undefined,
				source: destination,
				paths: [libraryBuiltPath, floatingBuiltPath]
			});
		});

		it.each([
			{ source: 'destination', record: 'false' },
			{ source: 'reuse', record: 'true' },
			{ source: 'build', record: 'true' }
		] as const)(
			'keeps the build dependencies of a $source target without the reference probe (record $record)',
			async ({ source, record }) => {
				const { run, probePaths } = await runWithPass(
					source,
					cohortOptions({ recordBuildInputs: record }),
					{ documentVersions: passVersions }
				);
				const passCalls = run.calls.filter(
					(call) => call[1] === 'plan' && call[2] === 'dependencies'
				);
				const graphFile = argumentValue(passCalls[0] ?? [], '--graph-file');
				const program = buildProgram();
				program.exitOverride();
				program.configureOutput({
					writeErr() {
						return;
					},
					writeOut() {
						return;
					}
				});
				const passCommand = program.commands
					.find((command) => command.name() === 'plan')
					?.commands.find((command) => command.name() === 'dependencies');
				passCommand?.action(() => {
					return;
				});
				await program.parseAsync(['node', 'cupboard', ...(passCalls[0] ?? [])]);

				expect({
					passCalls,
					graph: await readJsonFile(graphFile ?? ''),
					probePaths,
					manifestPushes: run.calls.filter((call) =>
						call.includes('--reference-manifest')
					).length,
					error: run.actionError
				}).toStrictEqual({
					passCalls: [
						[
							'--no-colour',
							'plan',
							'dependencies',
							destination,
							'--graph-file',
							graphFile,
							'--run-root',
							runRoot,
							...(record === 'true' ? ['--record-build-inputs'] : []),
							'--reference-source',
							`${destination}/reuse/prs`,
							'--github-oidc'
						]
					],
					graph: {
						version: 1,
						buildInputsVersion: 1,
						paths: [
							{ storePath: referencePath, kind: 'dependency', buildInputs: [] },
							{
								storePath: appPath,
								// The cohort publishes a reused or built target itself.
								kind: source === 'destination' ? 'target' : 'published',
								buildInputs: [path.basename(referencePath)]
							}
						]
					},
					probePaths: [],
					manifestPushes: source === 'reuse' ? 1 : 0,
					error: undefined
				});
			}
		);

		it.each([
			{
				name: 'a server without dependency status',
				versions: passVersions,
				dependencyPass: { status: 'unsupported' },
				runRootOption: runRoot,
				passCalls: 1
			},
			{
				name: 'a cupboard without the dependency graph document',
				versions: { buildInputs: 1 },
				dependencyPass: undefined,
				runRootOption: runRoot,
				passCalls: 0
			},
			{
				name: 'a cohort without a run root',
				versions: passVersions,
				dependencyPass: undefined,
				runRootOption: '',
				passCalls: 0
			}
		])(
			'keeps build dependencies through the reference probe for $name',
			async ({ versions, dependencyPass, runRootOption, passCalls }) => {
				const { run, probePaths } = await runWithPass(
					'destination',
					cohortOptions({ runRoot: runRootOption }),
					{
						documentVersions: versions,
						...(dependencyPass !== undefined && { dependencyPass })
					}
				);

				expect({
					passCalls: run.calls.filter(
						(call) => call[1] === 'plan' && call[2] === 'dependencies'
					).length,
					probePaths,
					manifestPushes: run.calls.filter((call) =>
						call.includes('--reference-manifest')
					).length
				}).toStrictEqual({
					passCalls,
					probePaths: [[storePathSchema.parse(referencePath)]],
					manifestPushes: 1
				});
			}
		);

		it.each([
			{
				name: 'a cupboard whose push and build-push read build inputs',
				versions: passVersions,
				buildPushOptions: ['--build-inputs-file'],
				isPushSending: true,
				isBuildPushSending: true
			},
			{
				name: 'a cupboard whose build-push does not read build inputs',
				versions: passVersions,
				buildPushOptions: [],
				isPushSending: true,
				isBuildPushSending: false
			},
			{
				name: 'a cupboard that reads no build inputs',
				versions: {},
				buildPushOptions: ['--build-inputs-file'],
				isPushSending: false,
				isBuildPushSending: false
			}
		])(
			'sends build inputs with each publication for $name',
			async ({
				versions,
				buildPushOptions,
				isPushSending,
				isBuildPushSending
			}) => {
				const { run } = await runWithPass('build', cohortOptions(), {
					documentVersions: versions,
					buildPushOptions
				});
				const publications = run.calls.filter(
					(call) => call[1] === 'push' || call[1] === 'build-push'
				);
				const files = [
					...new Set(
						publications.flatMap(
							(call) => argumentValue(call, '--build-inputs-file') ?? []
						)
					)
				];

				expect({
					commands: [...new Set(publications.map((call) => call[1]))],
					sending: publications.map((call) => [
						call[1],
						call.includes('--build-inputs-file')
					]),
					documents: await Promise.all(files.map((file) => readJsonFile(file)))
				}).toStrictEqual({
					commands: ['build-push', 'push'],
					sending: publications.map((call) => [
						call[1],
						call[1] === 'build-push' ? isBuildPushSending : isPushSending
					]),
					documents:
						isPushSending || isBuildPushSending
							? [
									{
										version: 1,
										buildInputsVersion: 1,
										paths: {
											[referencePath]: [],
											[appPath]: [path.basename(referencePath)]
										}
									}
								]
							: []
				});
			}
		);

		it('copies from the tenant read caches of a job without a reuse view', async () => {
			vi.stubEnv(
				'NIX_CONFIG',
				`builders =\nsubstituters = ${destination}/cache/shared https://cache.nixos.org\n`
			);
			const { run } = await runWithPass(
				'destination',
				cohortOptions({ reuseView: '' }),
				{ documentVersions: passVersions, environment: {} }
			);

			expect(
				run.calls
					.filter((call) => call[1] === 'plan' && call[2] === 'dependencies')
					.map((call) => call.slice(5))
			).toStrictEqual([
				[
					argumentValue(
						run.calls.find((call) => call[2] === 'dependencies') ?? [],
						'--graph-file'
					),
					'--run-root',
					runRoot,
					'--read-cache',
					`${destination}/cache/shared`,
					'--github-oidc'
				]
			]);
		});

		async function passDocument(
			run: PublicationRun
		): Promise<DependencyGraphDocument | undefined> {
			const passCall = run.calls.find(
				(call) => call[1] === 'plan' && call[2] === 'dependencies'
			);

			return passCall === undefined
				? undefined
				: dependencyGraphDocumentSchema.parse(
						await readJsonFile(argumentValue(passCall, '--graph-file') ?? '')
					);
		}

		// The destination already has every path, and no row lists build
		// inputs, as after a run of an earlier release.
		it.each([
			{ record: 'true', attached: [] },
			{ record: 'false', attached: [referencePath] }
		] as const)(
			'records or attaches the inputs of a rebuilt target that the destination already has (record $record)',
			async ({ record, attached }) => {
				const { run } = await runWithPass(
					'build',
					cohortOptions({ build: 'rebuild', recordBuildInputs: record }),
					{ documentVersions: passVersions }
				);
				const document = await passDocument(run);
				const nodes = document?.paths ?? [];
				const statuses = new Map(
					nodes.map(({ storePath }) => [
						StorePath.hash(storePath),
						{
							storePathHash: StorePath.hash(storePath),
							state: 'present' as const
						}
					])
				);
				const plan = dependencyRecordPlan(nodes, statuses, new Set(), 1);
				const outcome: BuildInputsRecordOutcome =
					record === 'true'
						? {
								kind: 'recorded',
								results: plan.records.map(({ storePath }) => ({
									storePath,
									status: 'recorded'
								}))
							}
						: { kind: 'not-requested' };

				expect({
					error: run.actionError,
					kinds: nodes.map(({ storePath, kind }) => [storePath, kind]),
					records: plan.records.map(({ storePath }) => storePath),
					attached: dependencyWalk(nodes, statuses, new Set(), outcome, 1)
						.attached
				}).toStrictEqual({
					error: undefined,
					kinds: [
						[referencePath, 'dependency'],
						[appPath, 'published']
					],
					records: [referencePath, appPath],
					attached
				});
			}
		);

		// `lib` is a member that the cohort builds but leaves upstream, and a
		// build input of `app`, which the cohort publishes.
		it('marks the paths that the cohort publishes, and not one that it leaves upstream, in the graph document', async () => {
			const run = await runPublicationFlow(
				cohortOptions({
					cohortJson: remotelyQueryableCohortJson({
						remote: false,
						attrs: [
							'.#packages.x86_64-linux.app',
							'.#packages.x86_64-linux.lib'
						],
						installables: [
							'.#packages.x86_64-linux.app^out',
							'.#packages.x86_64-linux.lib^out'
						],
						queryInstallables: [appQueryInstallable, libraryQueryInstallable],
						expectedPaths: [appPath, libraryBuiltPath],
						roots: ['github:owner/repo/main/app', 'github:owner/repo/main/lib']
					})
				}),
				{
					builtPaths: [appPath, libraryBuiltPath],
					results: [],
					plannedBuildSet: [appQueryInstallable, libraryQueryInstallable],
					observedCopies: new Map(),
					flowPlan: {
						attachOnly: [],
						publishByReference: [],
						dependencyReferences: [storePathSchema.parse(libraryBuiltPath)],
						streamedBuilt: [appPath],
						streamedLeftUpstream: [libraryBuiltPath],
						documentVersions: passVersions
					}
				}
			);
			const document = await passDocument(run);

			expect({
				error: run.actionError,
				kinds: document?.paths.map(({ storePath, kind }) => [storePath, kind])
			}).toStrictEqual({
				error: undefined,
				kinds: [
					[libraryBuiltPath, 'dependency'],
					[appPath, 'published']
				]
			});
		});

		it('accepts a summary with fields that a later cupboard adds', async () => {
			const { run } = await runWithPass('destination', cohortOptions(), {
				documentVersions: passVersions,
				dependencyPass: {
					status: 'completed',
					record: 'recorded',
					paths: 2,
					copied: 0,
					recorded: 2,
					unchanged: 0,
					blocked: 0,
					attached: 0,
					skipped: 1
				}
			});

			expect({
				error: run.actionError,
				manifestPushes: run.calls.filter((call) =>
					call.includes('--reference-manifest')
				)
			}).toStrictEqual({ error: undefined, manifestPushes: [] });
		});
	});

	it('does not count a target that the cohort leaves upstream as published', () => {
		expect([
			...cohortPublishedPaths([appPath, referencePath, appPath], [appPath])
		]).toStrictEqual([referencePath]);
	});

	describe('cohortDependencyGraph', () => {
		const appDerivation = storePathSchema.parse(
			'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv'
		);
		const developmentOutput = storePathSchema.parse(
			'/nix/store/7123456789abcdfghijklmnpqrsvwxyz-app-dev'
		);
		const reference = storePathSchema.parse(referencePath);
		const app = storePathSchema.parse(appPath);
		const graph: LocalDerivationGraph = {
			dependencyOutputs: [
				{ storePath: reference, requiredBy: [appDerivation] }
			],
			buildInputs: new Map([
				[reference, []],
				[app, [reference]],
				[developmentOutput, [reference]]
			]),
			closure: [appDerivation],
			floatingOutputs: [],
			substitutableDerivations: [],
			outputs: [
				{ path: app, installable: derivedPath(`${appDerivation}^out`) },
				{
					path: developmentOutput,
					installable: derivedPath(`${appDerivation}^dev`)
				}
			]
		};

		it.each([
			{ name: 'a retained target', published: [], kind: 'target' },
			{
				name: 'a target that the cohort publishes',
				published: [app],
				kind: 'published'
			}
		] as const)(
			'lists only the selected outputs of $name',
			({ published, kind }) => {
				expect(
					cohortDependencyGraph(
						graph,
						[derivedPath(`${appDerivation}^out`)],
						new Set(published)
					)
				).toStrictEqual({
					version: 1,
					buildInputsVersion: 1,
					paths: [
						{ storePath: reference, kind: 'dependency', buildInputs: [] },
						{
							storePath: app,
							kind,
							buildInputs: [path.basename(referencePath)]
						}
					]
				});
			}
		);

		it.each([
			{ name: 'every output', selection: `${appDerivation}^*` },
			{
				name: 'a derivation path without an output selection',
				selection: appDerivation
			}
		])('lists every output of $name as a target', ({ selection }) => {
			expect(
				cohortDependencyGraph(graph, [derivedPath(selection)], new Set())
			).toStrictEqual({
				version: 1,
				buildInputsVersion: 1,
				paths: [
					{ storePath: reference, kind: 'dependency', buildInputs: [] },
					{
						storePath: app,
						kind: 'target',
						buildInputs: [path.basename(referencePath)]
					},
					{
						storePath: developmentOutput,
						kind: 'target',
						buildInputs: [path.basename(referencePath)]
					}
				]
			});
		});
	});

	it('reports a build-push that cannot list its options and publishes without build inputs there', async () => {
		const information: string[] = [];
		const support = await dependencyPublicationSupport(
			{ cupboardPath: '/opt/cupboard/cupboard' },
			{
				inspectDocumentVersions: () =>
					Promise.resolve({ buildInputs: 1, dependencyGraph: 1 }),
				inspectCommandOptions: () =>
					Promise.reject(new Error('build-push --help failed'))
			},
			recordingReporter([], [], information)
		);

		expect({ support, information }).toStrictEqual({
			support: {
				isPushReading: true,
				isBuildPushReading: false,
				isPassAvailable: true
			},
			information: [
				'Publishing without build inputs from build-push, because cupboard could not report the options of build-push: build-push --help failed'
			]
		});
	});

	it('publishes cached dependencies alongside a streamed target without retaining dependency roots', async () => {
		const run = await runPublicationFlow(
			{
				...baseOptions(),
				publish: 'closure',
				cohortJson: remotelyQueryableCohortJson({
					remote: false,
					attrs: ['.#packages.x86_64-linux.app', '.#packages.x86_64-linux.lib'],
					installables: [
						'.#packages.x86_64-linux.app^out',
						'.#packages.x86_64-linux.lib^out'
					],
					queryInstallables: [appQueryInstallable, libraryQueryInstallable],
					expectedPaths: [appPath, libraryBuiltPath],
					roots: ['github:owner/repo/main/app', 'github:owner/repo/main/lib']
				})
			},
			{
				builtPaths: [libraryBuiltPath],
				results: [remoteResult('built')],
				plannedBuildSet: [libraryQueryInstallable],
				observedCopies: new Map(),
				flowPlan: {
					closureTargets: [appPath],
					referencedClosure: [appPath, referencePath].map((storePath) =>
						storePathSchema.parse(storePath)
					),
					materialisedClosure: [appPath, referencePath].map((storePath) =>
						storePathSchema.parse(storePath)
					),
					streamedPublicationPaths: [libraryBuiltPath, floatingBuiltPath]
				}
			}
		);
		const roots = await Promise.all(
			run.calls
				.filter((call) => call[1] === 'push' && call.includes('--root'))
				.map(async (call) => ({
					root: argumentValue(call, '--root'),
					targets: call.includes('--paths-file')
						? await readPathManifest(argumentValue(call, '--paths-file') ?? '')
						: [],
					intermediates: call.includes('--intermediate-paths-file')
						? await readPathManifest(
								argumentValue(call, '--intermediate-paths-file') ?? ''
							)
						: []
				}))
		);
		const receiptText = await readFile(
			path.join(directory, 'cupboard-cohort-receipt.json'),
			'utf8'
		);
		const receipt = buildReceiptV3Schema.parse(JSON.parse(receiptText));

		expect({
			targets: await readPathManifest(
				path.join(directory, 'cupboard-cohort-target-paths.txt')
			),
			intermediates: await readPathManifest(
				path.join(directory, 'cupboard-cohort-intermediate-paths.txt')
			),
			roots,
			published: receipt.paths
		}).toStrictEqual({
			targets: [appPath, libraryBuiltPath],
			intermediates: [floatingBuiltPath],
			published: [appPath, libraryBuiltPath, floatingBuiltPath, referencePath],
			roots: [
				{
					root: 'github:owner/repo/main/app',
					targets: [],
					intermediates: [floatingBuiltPath]
				},
				{
					root: 'github:owner/repo/main/lib',
					targets: [libraryBuiltPath],
					intermediates: []
				}
			]
		});
	});

	it.each(['', '/cache/release'])(
		'uses the tenant boundary for remote publication selection with destination suffix %s',
		async (suffix) => {
			const run = await runPublicationFlow(
				{
					...baseOptions(),
					url: `${url}${suffix}`,
					store: 'ssh-ng://build@example.test',
					publish: 'outputs',
					cohortJson: remotelyQueryableCohortJson()
				},
				{
					builtPaths: [libraryBuiltPath],
					results: [remoteResult('substituted')]
				}
			);

			expect(run.publicationTenantUrls).toStrictEqual([url]);
		}
	);

	it.each([
		{ store: '', publish: 'outputs' },
		{ store: '', publish: 'closure' },
		{ store: 'ssh-ng://build@example.test', publish: 'outputs' },
		{ store: 'ssh-ng://build@example.test', publish: 'closure' }
	])(
		'leaves a cold substituted target upstream before cohort publication ($store, $publish)',
		async ({ store, publish }) => {
			const options = {
				...baseOptions(),
				store,
				publish,
				cohortJson: remotelyQueryableCohortJson({
					remote: store !== '',
					attrs: ['.#packages.x86_64-linux.app', '.#packages.x86_64-linux.lib'],
					installables: [
						'.#packages.x86_64-linux.app^out',
						'.#packages.x86_64-linux.lib^out'
					],
					queryInstallables: [appQueryInstallable, libraryQueryInstallable],
					expectedPaths: [appPath, libraryBuiltPath],
					roots: ['github:owner/repo/main/app', 'github:owner/repo/main/lib']
				})
			};
			const run = await runPublicationFlow(options, {
				builtPaths: [libraryBuiltPath],
				results: [remoteResult('substituted')],
				plannedBuildSet: [libraryQueryInstallable],
				publicationPaths: [libraryBuiltPath, referencePath],
				observedCopies: new Map(),
				flowPlan: {
					externallyServed: [libraryBuiltPath],
					streamedLeftUpstream: [libraryBuiltPath]
				}
			});
			const pushes = run.calls.filter((call) => call[1] === 'push');
			const leftText = await readFile(
				path.join(directory, 'cupboard-cohort-left-upstream.json'),
				'utf8'
			);
			const left: unknown = JSON.parse(leftText);
			expect({
				targets: await readFile(
					path.join(directory, 'cupboard-cohort-target-paths.txt'),
					'utf8'
				),
				intermediates: await readFile(
					path.join(directory, 'cupboard-cohort-intermediate-paths.txt'),
					'utf8'
				),
				left,
				roots: pushes.map((call) => call[call.indexOf('--root') + 1]),
				bytePushes: pushes.filter((call) => call.includes('--no-retain'))
			}).toStrictEqual({
				targets: `${appPath}\n`,
				intermediates: '',
				left: { leftUpstream: [leftUpstreamPath, libraryBuiltPath] },
				roots: ['github:owner/repo/main/app', 'github:owner/repo/main/lib'],
				bytePushes: []
			});
			if (store !== '') {
				return;
			}
			const receiptText = await readFile(
				path.join(directory, 'cupboard-cohort-receipt.json'),
				'utf8'
			);
			const receiptJson: unknown = JSON.parse(receiptText);
			const receipt = buildReceiptV3Schema.parse(receiptJson);
			expect({
				paths: receipt.paths,
				subjects: receipt.subjects,
				left: receipt.leftUpstream
			}).toStrictEqual({ paths: [], subjects: [], left: [libraryBuiltPath] });
		}
	);

	it.each(['', 'ssh-ng://build@example.test'])(
		'publishes a retained target closure without retaining an excluded target root (%s)',
		async (store) => {
			const options = {
				...baseOptions(),
				store,
				publish: 'closure',
				cohortJson: remotelyQueryableCohortJson({
					remote: store !== '',
					attrs: ['.#packages.x86_64-linux.app', '.#packages.x86_64-linux.lib'],
					installables: [
						'.#packages.x86_64-linux.app^out',
						'.#packages.x86_64-linux.lib^out'
					],
					queryInstallables: [appQueryInstallable, libraryQueryInstallable],
					expectedPaths: [appPath, libraryBuiltPath],
					roots: ['github:owner/repo/main/app', 'github:owner/repo/main/lib']
				})
			};
			const run = await runPublicationFlow(options, {
				builtPaths: [appPath, libraryBuiltPath],
				results: [
					remoteResult('built', appQueryInstallable, appPath),
					remoteResult('substituted')
				],
				plannedBuildSet: [appQueryInstallable, libraryQueryInstallable],
				publicationPaths: [appPath, libraryBuiltPath],
				observedCopies: new Map(),
				flowPlan: {
					attachOnly: [],
					externallyServed: [libraryBuiltPath],
					streamedLeftUpstream: [libraryBuiltPath],
					streamedPublicationPaths: [appPath, libraryBuiltPath]
				}
			});
			const roots = await Promise.all(
				run.calls
					.filter((call) => call[1] === 'push' && call.includes('--root'))
					.map(async (call) => ({
						root: call[call.indexOf('--root') + 1],
						targets: call.includes('--paths-file')
							? await readPathManifest(
									argumentValue(call, '--paths-file') ?? ''
								)
							: []
					}))
			);
			expect({
				targets: await readFile(
					path.join(directory, 'cupboard-cohort-target-paths.txt'),
					'utf8'
				),
				intermediates: await readFile(
					path.join(directory, 'cupboard-cohort-intermediate-paths.txt'),
					'utf8'
				),
				roots
			}).toStrictEqual({
				targets: `${appPath}\n`,
				intermediates: `${libraryBuiltPath}\n`,
				roots: [
					{ root: 'github:owner/repo/main/app', targets: [appPath] },
					{ root: 'github:owner/repo/main/lib', targets: [] }
				]
			});
		}
	);

	it.each([
		{ name: 'a foreign output', left: [referencePath], failed: [], built: [] },
		{
			name: 'a failed output',
			left: [libraryBuiltPath],
			failed: [libraryBuiltPath],
			built: []
		},
		{
			name: 'an observed build',
			left: [libraryBuiltPath],
			failed: [],
			built: [libraryBuiltPath]
		}
	])(
		'rejects left-upstream receipt entries for $name',
		async ({ left, failed, built }) => {
			await expect(
				runPublicationFlow(
					{ ...baseOptions(), publish: 'outputs' },
					{
						builtPaths: [libraryBuiltPath, floatingBuiltPath],
						results: [],
						plannedBuildSet: [libraryQueryInstallable],
						observedCopies: new Map(),
						flowPlan: {
							streamedLeftUpstream: left,
							streamedPublicationPaths: [libraryBuiltPath],
							streamedFailed: failed,
							streamedBuilt: built
						}
					}
				)
			).rejects.toThrow(
				'The build receipt excludes a path that is not a successfully realised selected output'
			);
		}
	);

	it('replaces every complete all-left-upstream root with an empty target list', async () => {
		const upstreamPaths = [appPath, libraryBuiltPath, floatingBuiltPath];
		const plan: readonly ReporterResultEvent[] = [
			{
				kind: 'plan-cohort',
				data: {
					partition: {
						attachOnly: [],
						publishByReference: [],
						leftUpstream: upstreamPaths,
						alreadyValid: upstreamPaths,
						buildSet: [],
						counts: { willBuild: 0, willSubstitute: 0, unknown: 0 },
						downloadSize: 0,
						narSize: 0,
						unknownCount: 0,
						ceiling: { value: 5, source: 'configured' }
					},
					capacity: measuredCapacity
				}
			}
		];
		const runCupboardMock = vi.fn<typeof runCupboard>(
			cupboardStub({
				plan,
				reprobe: planReprobeSuccess([], [])
			})
		);
		const options: BuildCohortOptions = {
			...baseOptions(),
			cohortJson: remotelyQueryableCohortJson({
				expectedPaths: upstreamPaths
			}),
			publish: 'outputs'
		};

		await buildCohortAction(options, {
			environment,
			dependencies: {
				runCupboard: runCupboardMock,
				runNixBuild: vi.fn(() =>
					Promise.resolve({ paths: [], status: 0, copiedFrom: new Map() })
				)
			}
		});

		const pushCalls = runCupboardMock.mock.calls
			.map((call) => call[1])
			.filter((arguments_) => arguments_[1] === 'push');

		expect(pushCalls).toStrictEqual(
			[
				'github:owner/repo/main/app',
				'github:owner/repo/main/lib',
				'github:owner/repo/main/floating'
			].map((root) => [
				'--no-colour',
				'push',
				url,
				'--github-oidc',
				'--root',
				root
			])
		);
	});

	it('streams the build through build-push, then sets each root with one push per group', async () => {
		const runRoot = 'github:owner/repo/_cupboard-run/1';
		const run = await runPublicationFlow({
			...baseOptions(),
			cohortJson: cohortJson({
				expectedPaths: [appPath, libraryBuiltPath, undefined]
			}),
			publish: 'outputs',
			gcBetweenCohorts: 'true',
			reuseView: 'pr-view',
			cache: 'builds',
			ttl: '7d',
			runRoot,
			runRootTtl: '2d',
			maxJobs: '0'
		});

		const receiptFile = path.join(directory, 'cupboard-cohort-receipt.json');
		const cohortsFile = path.join(
			directory,
			`cupboard-build-cohorts-${cohortKey}.json`
		);
		const [plan, reprobe, ...publication] = run.calls;
		const cacheUrl = `${url}/cache/builds`;

		expect({
			planCommand: plan?.slice(1, 3),
			reprobe,
			publication,
			cohortsFile: run.cohortsFile,
			nixBuilds: run.nixBuilds,
			receiptLine: run.receiptLine
		}).toStrictEqual({
			planCommand: ['plan', 'cohort'],
			reprobe: [
				'--no-colour',
				'plan',
				'reprobe',
				cacheUrl,
				'--targets-file',
				path.join(directory, `cupboard-plan-reprobe-targets-${cohortKey}.json`),
				'--reuse-view',
				'pr-view'
			],
			publication: [
				[
					'--no-colour',
					'build-push',
					cacheUrl,
					'--github-oidc',
					'--no-retain',
					'--no-reference-dependencies',
					'--cohorts-file',
					cohortsFile,
					'--receipt-file',
					receiptFile,
					'--aggregate-receipt-v3',
					'--substituter',
					'leave',
					'--publication-scope',
					'outputs',
					'--gc-between-cohorts',
					'--run-root',
					runRoot,
					'--run-root-ttl',
					'2d'
				],
				[
					'--no-colour',
					'push',
					cacheUrl,
					'--github-oidc',
					'--root',
					'github:owner/repo/main/app',
					'--ttl',
					'7d',
					'--reference-paths-file',
					`${path.join(directory, 'cupboard-cohort-reference-paths.txt')}.destination.0`,
					'--reference-source',
					`${url}/cache/builds`,
					'--run-root',
					runRoot,
					'--run-root-ttl',
					'2d'
				],
				[
					'--no-colour',
					'push',
					cacheUrl,
					'--paths-file',
					`${path.join(directory, 'cupboard-cohort-target-paths.txt')}.1`,
					'--github-oidc',
					'--root',
					'github:owner/repo/main/lib',
					'--ttl',
					'7d',
					'--run-root',
					runRoot,
					'--run-root-ttl',
					'2d'
				],
				[
					'--no-colour',
					'push',
					cacheUrl,
					'--paths-file',
					`${path.join(directory, 'cupboard-cohort-target-paths.txt')}.2`,
					'--github-oidc',
					'--root',
					'github:owner/repo/main/floating',
					'--ttl',
					'7d',
					'--run-root',
					runRoot,
					'--run-root-ttl',
					'2d'
				]
			],
			cohortsFile: {
				cohorts: [
					{
						installables: [
							libraryQueryInstallable,
							'.#packages.x86_64-linux.floating^out'
						],
						keepGoing: true,
						maxJobs: 0
					}
				]
			},
			nixBuilds: [
				[
					[libraryQueryInstallable, '.#packages.x86_64-linux.floating^out'],
					'0',
					'',
					outLinkDirectory(directory),
					{ signal: run.remoteConnection.signal }
				],
				[
					['.#packages.x86_64-linux.floating^out'],
					'0',
					'',
					path.join(outLinkDirectory(directory), 'owners', '0'),
					{ signal: run.remoteConnection.signal }
				]
			],
			receiptLine: `receipt-file=${receiptFile}`
		});
	});

	it('streams the build through build-push, then sets the roots of each kind of push with one push', async () => {
		const runRoot = 'github:owner/repo/_cupboard-run/1';
		const run = await runPublicationFlow(
			{
				...baseOptions(),
				cohortJson: cohortJson({
					expectedPaths: [appPath, libraryBuiltPath, undefined]
				}),
				publish: 'outputs',
				gcBetweenCohorts: 'true',
				reuseView: 'pr-view',
				cache: 'builds',
				ttl: '7d',
				runRoot,
				runRootTtl: '2d',
				maxJobs: '0'
			},
			{ flowPlan: { documentVersions: { publishPlan: 2, cohortRoots: 1 } } }
		);

		const targetPaths = path.join(
			directory,
			'cupboard-cohort-target-paths.txt'
		);
		const referencePaths = path.join(
			directory,
			'cupboard-cohort-reference-paths.txt'
		);
		const pushes = run.calls.slice(3);
		const cacheUrl = `${url}/cache/builds`;

		expect({
			pushes,
			mainPaths: await readPathManifest(`${targetPaths}.0.main.none`),
			mainRoots: await readJsonFile(`${targetPaths}.0.main.none.roots.json`),
			destinationPaths: await readPathManifest(
				`${referencePaths}.1.destination.none`
			),
			destinationRoots: await readJsonFile(
				`${targetPaths}.1.destination.none.roots.json`
			)
		}).toStrictEqual({
			pushes: [
				[
					'--no-colour',
					'push',
					cacheUrl,
					'--paths-file',
					`${targetPaths}.0.main.none`,
					'--github-oidc',
					'--roots-file',
					`${targetPaths}.0.main.none.roots.json`,
					'--ttl',
					'7d',
					'--run-root',
					runRoot,
					'--run-root-ttl',
					'2d'
				],
				[
					'--no-colour',
					'push',
					cacheUrl,
					'--github-oidc',
					'--roots-file',
					`${targetPaths}.1.destination.none.roots.json`,
					'--ttl',
					'7d',
					'--reference-paths-file',
					`${referencePaths}.1.destination.none`,
					'--reference-source',
					cacheUrl,
					'--run-root',
					runRoot,
					'--run-root-ttl',
					'2d'
				]
			],
			mainPaths: [libraryBuiltPath, floatingBuiltPath],
			mainRoots: {
				version: 1,
				roots: [
					{
						action: 'set',
						name: 'github:owner/repo/main/lib',
						targets: [libraryBuiltPath]
					},
					{
						action: 'set',
						name: 'github:owner/repo/main/floating',
						targets: [floatingBuiltPath]
					}
				]
			},
			destinationPaths: [appPath],
			destinationRoots: {
				version: 1,
				roots: [
					{
						action: 'set',
						name: 'github:owner/repo/main/app',
						targets: [appPath]
					}
				]
			}
		});
	});

	it('publishes a cached target that two roots own once, and keeps it in both roots', async () => {
		const run = await runPublicationFlow(
			{
				...baseOptions(),
				publish: 'closure',
				cohortJson: remotelyQueryableCohortJson({
					remote: false,
					attrs: [
						'.#packages.x86_64-linux.app',
						'.#packages.x86_64-linux.app',
						'.#packages.x86_64-linux.lib'
					],
					installables: [
						'.#packages.x86_64-linux.app^out',
						'.#packages.x86_64-linux.app^out',
						'.#packages.x86_64-linux.lib^out'
					],
					queryInstallables: [
						appQueryInstallable,
						appQueryInstallable,
						libraryQueryInstallable
					],
					expectedPaths: [appPath, appPath, libraryBuiltPath],
					roots: [
						'github:owner/repo/main/app',
						'github:owner/repo/main/default',
						'github:owner/repo/main/lib'
					]
				})
			},
			{
				builtPaths: [libraryBuiltPath],
				results: [remoteResult('built')],
				plannedBuildSet: [libraryQueryInstallable],
				observedCopies: new Map(),
				flowPlan: {
					closureTargets: [appPath],
					referencedClosure: [appPath, referencePath].map((storePath) =>
						storePathSchema.parse(storePath)
					),
					materialisedClosure: [appPath, referencePath].map((storePath) =>
						storePathSchema.parse(storePath)
					),
					streamedPublicationPaths: [libraryBuiltPath, floatingBuiltPath],
					documentVersions: { publishPlan: 2, cohortRoots: 1 }
				}
			}
		);
		const manifestPush =
			run.calls.find(
				(call) =>
					call[1] === 'push' &&
					call.includes('--reference-manifest') &&
					call.includes('--roots-file')
			) ?? [];
		const manifest = referencePublicationManifestSchema.parse(
			await readJsonFile(
				argumentValue(manifestPush, '--reference-manifest') ?? ''
			)
		);

		expect({
			actionError: run.actionError,
			targets: manifest.paths
				.filter((entry) => entry.kind === 'target')
				.map((entry) => entry.storePath),
			roots: await readJsonFile(
				argumentValue(manifestPush, '--roots-file') ?? ''
			)
		}).toStrictEqual({
			actionError: undefined,
			targets: [appPath],
			roots: {
				version: 1,
				roots: [
					{
						action: 'set',
						name: 'github:owner/repo/main/app',
						targets: [appPath]
					},
					{
						action: 'set',
						name: 'github:owner/repo/main/default',
						targets: [appPath]
					}
				]
			}
		});
	});

	const twoSourceCohort = (): BuildCohortOptions => ({
		...baseOptions(),
		publish: 'closure',
		reuseView: 'pr-view',
		cohortJson: remotelyQueryableCohortJson({
			remote: false,
			attrs: ['.#packages.x86_64-linux.lib', '.#packages.x86_64-linux.app'],
			installables: [
				'.#packages.x86_64-linux.lib^out',
				'.#packages.x86_64-linux.app^out'
			],
			queryInstallables: [libraryQueryInstallable, appQueryInstallable],
			expectedPaths: [libraryBuiltPath, appPath],
			roots: ['github:owner/repo/main/lib', 'github:owner/repo/main/app']
		})
	});

	it('keeps the receipt of every merged push that reads from its own source', async () => {
		const run = await runPublicationFlow(twoSourceCohort(), {
			builtPaths: [libraryBuiltPath],
			results: [remoteResult('built')],
			plannedBuildSet: [libraryQueryInstallable],
			observedCopies: new Map(),
			flowPlan: {
				attachOnly: [],
				publishByReference: [appPath],
				documentVersions: { publishPlan: 2, cohortRoots: 1 }
			}
		});
		const receipt = buildReceiptV3Schema.parse(
			await readJsonFile(path.join(directory, 'cupboard-cohort-receipt.json'))
		);

		expect({
			actionError: run.actionError,
			paths: receipt.paths.filter((storePath) =>
				[libraryBuiltPath, appPath].includes(storePath)
			)
		}).toStrictEqual({
			actionError: undefined,
			paths: [appPath, libraryBuiltPath]
		});
	});

	it('writes the cohort summary with the roots that a failed push set', async () => {
		const run = await runPublicationFlow(twoSourceCohort(), {
			builtPaths: [libraryBuiltPath],
			results: [remoteResult('built')],
			plannedBuildSet: [libraryQueryInstallable],
			observedCopies: new Map(),
			flowPlan: {
				attachOnly: [],
				publishByReference: [appPath],
				documentVersions: { publishPlan: 2, cohortRoots: 1 },
				rootPushFailure: [
					mergedPushSummary(['github:owner/repo/main/lib'], {
						paths: 1,
						bytes: 7
					})
				]
			}
		});
		const summary = run.reportedResults.find(
			(result) => result.kind === 'cohort-summary'
		);
		const { roots } = summaryRootsSchema.parse(summary?.data);

		expect({
			failed: run.actionError instanceof CupboardReportedError,
			recorded: roots
				.filter((root) => root.recordedRetention !== undefined)
				.map((root) => ({ root: root.root, uploads: root.uploads }))
		}).toStrictEqual({
			failed: true,
			recorded: [
				{
					root: 'github:owner/repo/main/lib',
					uploads: { paths: 1, bytes: 7 }
				}
			]
		});
	});

	it('counts the uploads of a push for several roots in the cohort total', async () => {
		const run = await runPublicationFlow(
			{
				...baseOptions(),
				publish: 'outputs',
				cohortJson: remotelyQueryableCohortJson({
					remote: false,
					attrs: ['.#packages.x86_64-linux.lib', '.#packages.x86_64-linux.app'],
					installables: [
						'.#packages.x86_64-linux.lib^out',
						'.#packages.x86_64-linux.app^out'
					],
					queryInstallables: [libraryQueryInstallable, appQueryInstallable],
					expectedPaths: [libraryBuiltPath, appPath],
					roots: ['github:owner/repo/main/lib', 'github:owner/repo/main/app']
				})
			},
			{
				builtPaths: [libraryBuiltPath, appPath],
				results: [remoteResult('built')],
				plannedBuildSet: [libraryQueryInstallable, appQueryInstallable],
				observedCopies: new Map(),
				flowPlan: {
					attachOnly: [],
					documentVersions: { publishPlan: 2, cohortRoots: 1 },
					rootPushResults: [
						mergedPushSummary(
							['github:owner/repo/main/lib', 'github:owner/repo/main/app'],
							{ paths: 2, bytes: 40 }
						)
					]
				}
			}
		);
		const summary = run.reportedResults.find(
			(result) => result.kind === 'cohort-summary'
		);

		expect({
			actionError: run.actionError,
			buildUploads: z
				.looseObject({ buildUploads: z.unknown() })
				.parse(summary?.data).buildUploads
		}).toStrictEqual({
			actionError: undefined,
			buildUploads: { paths: 2, bytes: 40 }
		});
	});

	it('addresses a named cache in every cupboard invocation', async () => {
		const run = await runPublicationFlow({
			...baseOptions(),
			cohortJson: cohortJson({
				expectedPaths: [appPath, libraryBuiltPath, undefined]
			}),
			publish: 'outputs',
			reuseView: 'pr-view',
			cache: 'release',
			ttl: '7d',
			runRoot: 'github:owner/repo/_cupboard-run/1',
			runRootTtl: '2d',
			maxJobs: '0'
		});

		expect(
			run.calls.map((call) => ({
				invocation: call.slice(1, 3),
				cacheTarget: call.find((argument) => argument.startsWith(url)),
				referenceSource: argumentValue(call, '--reference-source')
			}))
		).toStrictEqual(
			[
				{ invocation: ['plan', 'cohort'], referenceSource: undefined },
				{ invocation: ['plan', 'reprobe'], referenceSource: undefined },
				{
					invocation: ['build-push', `${url}/cache/release`],
					referenceSource: undefined
				},
				{
					invocation: ['push', `${url}/cache/release`],
					referenceSource: `${url}/cache/release`
				},
				{
					invocation: ['push', `${url}/cache/release`],
					referenceSource: undefined
				},
				{
					invocation: ['push', `${url}/cache/release`],
					referenceSource: undefined
				}
			].map((call) => ({
				...call,
				cacheTarget: `${url}/cache/release`
			}))
		);
	});

	it.each([
		{ publish: 'outputs' as const, isRefused: false },
		{ publish: 'built' as const, isRefused: false },
		{ publish: 'built' as const, isRefused: true }
	])(
		'observes known producers for $publish publication before their streamed target (refused=$isRefused)',
		async ({ publish, isRefused }) => {
			const dependencyPath = storePathSchema.parse(referencePath);
			const dependencyInstallable = derivedPath(appQueryInstallable);
			const targetInstallable = derivedPath(libraryQueryInstallable);
			let targetsFileContents: unknown;
			let cohortsFileContents: unknown;
			const refusal = new CupboardReportedError(2, [], undefined, true);
			const stub = cupboardStub({
				plan: [
					{
						kind: 'plan-cohort',
						data: {
							partition: {
								attachOnly: [],
								publishByReference: [],
								leftUpstream: [],
								alreadyValid: [],
								buildSet: [targetInstallable],
								dependencyBuilds: [
									{
										path: dependencyPath,
										installables: [dependencyInstallable],
										requiredBy: [targetInstallable]
									}
								],
								dependencyCopies: [],
								counts: { willBuild: 1, willSubstitute: 0, unknown: 1 },
								downloadSize: 0,
								narSize: 0,
								unknownCount: 1,
								ceiling: { value: 5, source: 'configured' }
							},
							capacity: measuredCapacity
						}
					}
				],
				reprobe: planReprobeSuccess([], [targetInstallable])
			});
			const runCupboardMock = vi.fn<typeof runCupboard>(
				async (binaryPath, arguments_, passedEnvironment, dependencies) => {
					if (arguments_[1] === 'plan' && arguments_[2] === 'cohort') {
						const targetsFile =
							arguments_[arguments_.indexOf('--targets-file') + 1];

						if (targetsFile === undefined) {
							throw new Error('plan cohort targets file is missing');
						}

						targetsFileContents = JSON.parse(
							await readFile(targetsFile, 'utf8')
						);
					} else if (arguments_[1] === 'build-push') {
						if (isRefused) {
							throw refusal;
						}
						cohortsFileContents = JSON.parse(
							await readFile(
								arguments_[arguments_.indexOf('--cohorts-file') + 1] ?? '',
								'utf8'
							)
						);
						await writeFile(
							arguments_[arguments_.indexOf('--receipt-file') + 1] ?? '',
							JSON.stringify({
								version: 3,
								paths:
									publish === 'built'
										? [libraryBuiltPath, dependencyPath, appPath]
										: [libraryBuiltPath],
								subjects: []
							})
						);
					}
					return stub(binaryPath, arguments_, passedEnvironment, dependencies);
				}
			);
			const runNixBuild = vi.fn((installables: readonly string[]) =>
				Promise.resolve({
					paths: [
						installables[0] === dependencyInstallable
							? dependencyPath
							: libraryBuiltPath
					],
					status: 0,
					copiedFrom: new Map()
				})
			);

			let outcome: unknown;
			try {
				await buildCohortAction(
					{
						...baseOptions(),
						cohortJson: cohortJson({
							attrs: ['.#packages.x86_64-linux.lib'],
							installables: ['.#packages.x86_64-linux.lib^out'],
							queryInstallables: [libraryQueryInstallable],
							expectedPaths: [libraryBuiltPath],
							roots: ['github:owner/repo/main/lib']
						}),
						publish
					},
					{
						environment,
						dependencies: {
							runCupboard: runCupboardMock,
							runNixBuild,
							resolveLocalDerivationGraph: (derivations) =>
								Promise.resolve({
									closure: [
										...derivations,
										storePathSchema.parse(
											'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv'
										)
									],
									floatingOutputs: [],
									substitutableDerivations: [],
									outputs: [
										{
											path: dependencyPath,
											installable: dependencyInstallable
										}
									]
								})
						}
					}
				);
			} catch (error) {
				outcome = error;
			}

			if (isRefused) {
				expect({ outcome, builds: runNixBuild.mock.calls }).toStrictEqual({
					outcome: refusal,
					builds: []
				});
				return;
			}

			expect({
				outcome,
				targetsFileContents,
				cohortsFileContents,
				targetPaths: await readFile(
					path.join(directory, 'cupboard-cohort-target-paths.txt'),
					'utf8'
				),
				intermediatePaths: await readFile(
					path.join(directory, 'cupboard-cohort-intermediate-paths.txt'),
					'utf8'
				),
				builds: runNixBuild.mock.calls.map(([installables]) => installables)
			}).toStrictEqual({
				outcome: undefined,
				targetsFileContents: {
					targets: [
						{
							attr: '.#packages.x86_64-linux.lib',
							installable: libraryQueryInstallable,
							plannedLocalDerivation:
								'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv',
							expectedPath: libraryBuiltPath,
							root: 'github:owner/repo/main/lib'
						}
					],
					plannedLocalClosure: [
						'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv',
						'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv'
					],
					plannedLocalOutputs: [
						{
							path: dependencyPath,
							installable: dependencyInstallable
						}
					]
				},
				cohortsFileContents: {
					cohorts: [
						{
							installables: [targetInstallable],
							keepGoing: true,
							...(publish === 'built' && {
								dependencyBuilds: [
									{
										path: dependencyPath,
										installables: [dependencyInstallable]
									}
								]
							})
						}
					]
				},
				targetPaths: `${libraryBuiltPath}\n`,
				intermediatePaths:
					publish === 'built' ? `${appPath}\n${dependencyPath}\n` : '',
				builds:
					publish === 'built'
						? [[targetInstallable]]
						: [[dependencyInstallable], [targetInstallable]]
			});
		}
	);

	it('refuses remote publication when planning left a target without a derived path', async () => {
		const runCupboardMock = vi.fn<typeof runCupboard>(cupboardStub());

		await expect(
			buildCohortAction(
				{
					...baseOptions(),
					publish: 'outputs',
					store: 'ssh-ng://build@example.test'
				},
				{ environment, dependencies: { runCupboard: runCupboardMock } }
			)
		).rejects.toBeInstanceOf(RemotePublicationTargetUnresolvedError);
		expect(runCupboardMock).not.toHaveBeenCalled();
	});

	it('resolves the local derivation graph without opening the remote store when no targets need building', async () => {
		const runNixDerivationShow = vi.fn((installables: readonly string[]) =>
			Promise.resolve(evaluatedDerivations(installables))
		);
		const materialiseGraphMock = vi.fn(() => Promise.resolve());
		const resolveLocalDerivationGraph = vi.fn(
			(derivations: readonly StorePathString[]) =>
				Promise.resolve({
					closure: derivations,
					floatingOutputs: [],
					substitutableDerivations: [],
					outputs: []
				})
		);
		const runNixCopy = vi.fn(() => Promise.resolve());
		const runNixBuildWithResults = vi.fn(() => Promise.resolve());
		const runCupboardMock = vi.fn<typeof runCupboard>(
			cupboardStub({
				plan: planCohortSuccess({ capacity: measuredCapacity, buildSet: [] }),
				reprobe: planReprobeSuccess([], [])
			})
		);

		await buildCohortAction(
			{
				...baseOptions(),
				cohortJson: remotelyQueryableCohortJson(),
				publish: 'outputs',
				store: 'ssh-ng://build@example.test'
			},
			{
				environment,
				dependencies: {
					runCupboard: runCupboardMock,
					runNixDerivationShow,
					materialiseDerivationGraph: materialiseGraphMock,
					resolveLocalDerivationGraph,
					runNixCopy,
					runNixBuildWithResults,
					withLocalDerivationRoots: withoutLocalDerivationRoots
				}
			}
		);

		expect({
			materialiseCalls: materialiseGraphMock.mock.calls,
			evaluationCalls: runNixDerivationShow.mock.calls,
			closureCalls: resolveLocalDerivationGraph.mock.calls,
			copyCalls: runNixCopy.mock.calls,
			buildCalls: runNixBuildWithResults.mock.calls
		}).toStrictEqual({
			materialiseCalls: [
				[
					[
						'.#packages.x86_64-linux.app^out',
						'.#packages.x86_64-linux.lib^out',
						'.#packages.x86_64-linux.floating^out'
					],
					{ signal: undefined }
				]
			],
			evaluationCalls: [
				[
					['.#packages.x86_64-linux.app^out'],
					{ isRecursive: false, signal: undefined }
				],
				[
					['.#packages.x86_64-linux.lib^out'],
					{ isRecursive: false, signal: undefined }
				],
				[
					['.#packages.x86_64-linux.floating^out'],
					{ isRecursive: false, signal: undefined }
				]
			],
			closureCalls: [
				[
					[
						'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv',
						'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv',
						'/nix/store/4123456789abcdfghijklmnpqrsvwxyz-float.drv'
					],
					{ signal: undefined }
				]
			],
			copyCalls: [],
			buildCalls: []
		});
	});

	it.each([{ publish: 'outputs' }, { publish: 'none' }])(
		'writes the local derivation graph into the plan only when publication is enabled (publish=$publish)',
		async ({ publish }) => {
			let targetsFileContents: unknown;
			const stub = cupboardStub({
				plan: planCohortSuccess({ capacity: measuredCapacity, buildSet: [] }),
				reprobe: planReprobeSuccess([], [])
			});
			const runCupboardMock = vi.fn<typeof runCupboard>(
				async (binaryPath, arguments_, passedEnvironment, dependencies) => {
					if (arguments_[1] === 'plan' && arguments_[2] === 'cohort') {
						const targetsFile =
							arguments_[arguments_.indexOf('--targets-file') + 1];

						if (targetsFile === undefined) {
							throw new Error('plan cohort targets file is missing');
						}

						targetsFileContents = JSON.parse(
							await readFile(targetsFile, 'utf8')
						);
					}

					return stub(binaryPath, arguments_, passedEnvironment, dependencies);
				}
			);

			await buildCohortAction(
				{
					...baseOptions(),
					cohortJson: remotelyQueryableCohortJson(),
					publish,
					store: 'ssh-ng://build@example.test'
				},
				{
					environment,
					dependencies: {
						runCupboard: runCupboardMock,
						resolveLocalDerivationGraph: (derivations) =>
							Promise.resolve({
								closure: [...derivations, storePathSchema.parse(referencePath)],
								floatingOutputs: [],
								substitutableDerivations: [],
								outputs: []
							}),
						runNixBuild: vi.fn(() =>
							Promise.resolve({ paths: [], status: 0, copiedFrom: new Map() })
						)
					}
				}
			);

			expect(targetsFileContents).toStrictEqual({
				targets: [
					{
						attr: '.#packages.x86_64-linux.app',
						installable: appQueryInstallable,
						plannedLocalDerivation:
							'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv',
						expectedPath: appPath,
						root: 'github:owner/repo/main/app'
					},
					{
						attr: '.#packages.x86_64-linux.lib',
						installable: libraryQueryInstallable,
						plannedLocalDerivation:
							'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv',
						root: 'github:owner/repo/main/lib'
					},
					{
						attr: '.#packages.x86_64-linux.floating',
						installable: floatingQueryInstallable,
						plannedLocalDerivation:
							'/nix/store/4123456789abcdfghijklmnpqrsvwxyz-float.drv',
						root: 'github:owner/repo/main/floating'
					}
				],
				...(publish !== 'none' && {
					plannedLocalClosure: [
						'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv',
						'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv',
						'/nix/store/4123456789abcdfghijklmnpqrsvwxyz-float.drv',
						referencePath
					]
				})
			});
		}
	);

	it('propagates cancellation before evaluating or opening the build session', async () => {
		const controller = new AbortController();
		const reason = new Error('cancel remote cohort');
		controller.abort(reason);
		const runNixDerivationShow = vi.fn(() =>
			Promise.resolve([
				storePathSchema.parse(
					'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv'
				)
			])
		);
		const materialiseGraphMock = vi.fn(() => Promise.resolve());
		const runNixCopy = vi.fn(() => Promise.reject(reason));
		const runNixBuildWithResults = vi.fn(() => Promise.resolve());
		const runCupboardMock = vi.fn<typeof runCupboard>(cupboardStub());

		await expect(
			buildCohortAction(
				{
					...baseOptions(),
					cohortJson: remotelyQueryableCohortJson(),
					publish: 'outputs',
					store: 'ssh-ng://build@example.test'
				},
				{
					environment,
					dependencies: {
						runCupboard: runCupboardMock,
						runNixDerivationShow,
						materialiseDerivationGraph: materialiseGraphMock,
						runNixCopy,
						runNixBuildWithResults,
						withLocalDerivationRoots: withoutLocalDerivationRoots,
						signal: controller.signal
					}
				}
			)
		).rejects.toBe(reason);
		expect({
			materialiseCalls: materialiseGraphMock.mock.calls,
			evaluationCalls: runNixDerivationShow.mock.calls,
			copyCalls: runNixCopy.mock.calls,
			buildCalls: runNixBuildWithResults.mock.calls
		}).toStrictEqual({
			materialiseCalls: [],
			evaluationCalls: [],
			copyCalls: [],
			buildCalls: []
		});
	});

	it('refuses evaluation drift before copying or opening a build session', async () => {
		const evaluated = storePathSchema.parse(
			'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-other.drv'
		);
		const runNixDerivationShow = vi.fn(() => Promise.resolve([evaluated]));
		const materialiseGraphMock = vi.fn(() => Promise.resolve());
		const runNixCopy = vi.fn(() => Promise.resolve());
		const runNixBuildWithResults = vi.fn(() => Promise.resolve());
		const runCupboardMock = vi.fn<typeof runCupboard>(cupboardStub());

		await expect(
			buildCohortAction(
				{
					...baseOptions(),
					cohortJson: remotelyQueryableCohortJson(),
					publish: 'outputs',
					store: 'ssh-ng://build@example.test'
				},
				{
					environment,
					dependencies: {
						runCupboard: runCupboardMock,
						runNixDerivationShow,
						materialiseDerivationGraph: materialiseGraphMock,
						runNixCopy,
						runNixBuildWithResults,
						withLocalDerivationRoots: withoutLocalDerivationRoots
					}
				}
			)
		).rejects.toMatchObject({
			name: 'CohortEvaluationDriftError',
			missing: [
				'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv',
				'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv',
				'/nix/store/4123456789abcdfghijklmnpqrsvwxyz-float.drv'
			],
			evaluated: [evaluated]
		});
		expect({
			materialiseCalls: materialiseGraphMock.mock.calls,
			evaluationCalls: runNixDerivationShow.mock.calls,
			copyCalls: runNixCopy.mock.calls,
			buildCalls: runNixBuildWithResults.mock.calls
		}).toStrictEqual({
			materialiseCalls: [
				[
					[
						'.#packages.x86_64-linux.app^out',
						'.#packages.x86_64-linux.lib^out',
						'.#packages.x86_64-linux.floating^out'
					],
					{ signal: undefined }
				]
			],
			evaluationCalls: [
				[
					['.#packages.x86_64-linux.app^out'],
					{ isRecursive: false, signal: undefined }
				],
				[
					['.#packages.x86_64-linux.lib^out'],
					{ isRecursive: false, signal: undefined }
				],
				[
					['.#packages.x86_64-linux.floating^out'],
					{ isRecursive: false, signal: undefined }
				]
			],
			copyCalls: [],
			buildCalls: []
		});
	});

	it('refuses drift from every installable alias of one remote target', async () => {
		const stableInstallable = '.#packages.x86_64-linux.stable^out';
		const latestInstallable = '.#packages.x86_64-linux.latest^out';
		const planned = storePathSchema.parse(
			'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv'
		);
		const drifted = storePathSchema.parse(
			'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-other.drv'
		);
		const runCupboardMock = vi.fn<typeof runCupboard>(
			cupboardStub({
				plan: planCohortSuccess({
					capacity: measuredCapacity,
					buildSet: [libraryQueryInstallable]
				}),
				reprobe: planReprobeSuccess([], [libraryQueryInstallable])
			})
		);
		const runNixDerivationShow = vi.fn((installables: readonly string[]) =>
			Promise.resolve(
				installables.map((installable) =>
					installable === latestInstallable ? drifted : planned
				)
			)
		);
		const materialiseGraphMock = vi.fn(() => Promise.resolve());
		const runNixCopy = vi.fn(() => Promise.resolve());
		const runNixBuildWithResults = vi.fn(() => Promise.resolve());

		await expect(
			buildCohortAction(
				{
					...baseOptions(),
					cohortJson: remotelyQueryableCohortJson({
						attrs: ['stable', 'latest'],
						installables: [stableInstallable, latestInstallable],
						queryInstallables: [
							libraryQueryInstallable,
							libraryQueryInstallable
						],
						expectedPaths: [undefined, undefined],
						roots: ['github:owner/repo/stable', 'github:owner/repo/latest']
					}),
					publish: 'outputs',
					store: 'ssh-ng://build@example.test'
				},
				{
					environment,
					dependencies: {
						runCupboard: runCupboardMock,
						runNixDerivationShow,
						materialiseDerivationGraph: materialiseGraphMock,
						runNixCopy,
						runNixBuildWithResults,
						withLocalDerivationRoots: withoutLocalDerivationRoots
					}
				}
			)
		).rejects.toMatchObject({
			name: 'CohortEvaluationDriftError',
			mismatches: [
				{
					installable: latestInstallable,
					planned,
					evaluated: [drifted]
				}
			]
		});
		expect({
			materialiseCalls: materialiseGraphMock.mock.calls,
			evaluationCalls: runNixDerivationShow.mock.calls,
			copyCalls: runNixCopy.mock.calls,
			buildCalls: runNixBuildWithResults.mock.calls
		}).toStrictEqual({
			materialiseCalls: [
				[[stableInstallable, latestInstallable], { signal: undefined }]
			],
			evaluationCalls: [
				[[stableInstallable], { isRecursive: false, signal: undefined }],
				[[latestInstallable], { isRecursive: false, signal: undefined }]
			],
			copyCalls: [],
			buildCalls: []
		});
	});

	it.each([
		{
			name: 'swapped installable roots',
			rootFor: (installable: string) =>
				storePathSchema.parse(
					installable.includes('.floating')
						? '/nix/store/4123456789abcdfghijklmnpqrsvwxyz-float.drv'
						: installable.includes('.app')
							? '/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv'
							: '/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv'
				),
			expected: [
				{
					installable: '.#packages.x86_64-linux.app^out',
					planned: '/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv',
					evaluated: ['/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv']
				},
				{
					installable: '.#packages.x86_64-linux.lib^out',
					planned: '/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv',
					evaluated: ['/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv']
				}
			]
		},
		{
			name: 'a planned derivation present only in the recursive dependency graph',
			rootFor: (installable: string) =>
				storePathSchema.parse(
					installable.includes('.floating')
						? '/nix/store/4123456789abcdfghijklmnpqrsvwxyz-float.drv'
						: installable.includes('.app')
							? extraQueryInstallable.slice(
									0,
									extraQueryInstallable.indexOf('^')
								)
							: '/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv'
				),
			expected: [
				{
					installable: '.#packages.x86_64-linux.app^out',
					planned: '/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv',
					evaluated: ['/nix/store/7123456789abcdfghijklmnpqrsvwxyz-extra.drv']
				}
			]
		}
	])('refuses $name one-to-one', async ({ rootFor, expected }) => {
		const targets = [appQueryInstallable, libraryQueryInstallable];
		const runCupboardMock = vi.fn<typeof runCupboard>(
			cupboardStub({
				plan: planCohortSuccess({
					capacity: measuredCapacity,
					buildSet: targets
				}),
				reprobe: planReprobeSuccess([], targets)
			})
		);
		const runNixDerivationShow = vi.fn((installables: readonly string[]) =>
			Promise.resolve(installables.map((installable) => rootFor(installable)))
		);
		const materialiseGraphMock = vi.fn(() => Promise.resolve());
		const runNixCopy = vi.fn(() => Promise.resolve());
		const runNixBuildWithResults = vi.fn(() => Promise.resolve());

		await expect(
			buildCohortAction(
				{
					...baseOptions(),
					cohortJson: remotelyQueryableCohortJson(),
					publish: 'outputs',
					store: 'ssh-ng://build@example.test'
				},
				{
					environment,
					dependencies: {
						runCupboard: runCupboardMock,
						runNixDerivationShow,
						materialiseDerivationGraph: materialiseGraphMock,
						runNixCopy,
						runNixBuildWithResults,
						withLocalDerivationRoots: withoutLocalDerivationRoots
					}
				}
			)
		).rejects.toMatchObject({
			name: 'CohortEvaluationDriftError',
			mismatches: expected
		});
		expect({
			materialiseCalls: materialiseGraphMock.mock.calls,
			evaluationCalls: runNixDerivationShow.mock.calls,
			copyCalls: runNixCopy.mock.calls,
			buildCalls: runNixBuildWithResults.mock.calls
		}).toStrictEqual({
			materialiseCalls: [
				[
					[
						'.#packages.x86_64-linux.app^out',
						'.#packages.x86_64-linux.lib^out',
						'.#packages.x86_64-linux.floating^out'
					],
					{ signal: undefined }
				]
			],
			evaluationCalls: [
				[
					['.#packages.x86_64-linux.app^out'],
					{ isRecursive: false, signal: undefined }
				],
				[
					['.#packages.x86_64-linux.lib^out'],
					{ isRecursive: false, signal: undefined }
				],
				[
					['.#packages.x86_64-linux.floating^out'],
					{ isRecursive: false, signal: undefined }
				]
			],
			copyCalls: [],
			buildCalls: []
		});
	});

	it.each([
		'built',
		'substituted',
		'already-valid',
		'delegated-rebuild',
		'rebuild-mismatch'
	] as const)(
		'keeps remote %s result validation fatal under best-effort policy',
		async (kind) => {
			const isMismatch = kind === 'rebuild-mismatch';
			const isVerification = kind === 'delegated-rebuild' || isMismatch;
			const result: NixBuildResult = isMismatch
				? {
						...remoteFailure(),
						outcome: {
							kind: 'not-deterministic',
							message: 'rebuild output differs'
						}
					}
				: kind === 'delegated-rebuild'
					? { ...remoteResult('built'), execution: 'remote' }
					: { ...remoteResult(kind), outcome: { kind, outputs: {} } };
			const run = await runPublicationFlow(
				{
					...baseOptions(),
					cohortJson: remotelyQueryableCohortJson(),
					publish: 'outputs',
					bestEffort: 'true',
					store: 'ssh-ng://build@example.test',
					...(isVerification && { build: 'rebuild' })
				},
				{
					builtPaths: [],
					results: [result],
					plannedBuildSet: [libraryQueryInstallable],
					observedCopies: new Map(),
					flowPlan: { captureBuildError: true, attachOnly: [] }
				}
			);
			const error = run.buildError;
			const receipt: unknown = JSON.parse(
				await readFile(
					path.join(directory, 'cupboard-cohort-receipt.json'),
					'utf8'
				)
			);

			expect({
				fatal:
					error instanceof
					(isVerification
						? RemoteCohortBuildFailedError
						: RemoteCohortProtocolError),
				failures:
					error instanceof RemoteCohortBuildFailedError ||
					error instanceof RemoteCohortProtocolError
						? error.failures
						: undefined,
				receipt,
				pushes: run.calls.filter((call) => call[1] === 'push')
			}).toStrictEqual({
				fatal: true,
				pushes: [],
				failures: [
					{
						target: libraryQueryInstallable,
						kind: isVerification ? 'verification' : 'protocol',
						outcome: isMismatch
							? 'not-deterministic'
							: isVerification
								? 'not-built'
								: 'invalid-outputs',
						message: isMismatch
							? 'rebuild output differs'
							: isVerification
								? 'the rebuild did not prove execution in the selected store (result: built; execution: remote)'
								: `the daemon reported no outputs; expected out=${libraryBuiltPath}`
					}
				],
				receipt: {
					version: 3,
					paths: [],
					subjects: [],
					terminalFailure: { kind: 'command' }
				}
			});
		}
	);

	it('keeps dependency reproducibility failures fatal after an identified target failure', async () => {
		const [outcome] = await Promise.allSettled([
			runPublicationFlow(
				{
					...baseOptions(),
					cohortJson: remotelyQueryableCohortJson(),
					publish: 'outputs',
					bestEffort: 'true',
					store: 'ssh-ng://build@example.test'
				},
				{
					builtPaths: [],
					results: [
						{
							...remoteFailure(appQueryInstallable),
							outcome: {
								kind: 'not-deterministic',
								message: 'dependency output differs'
							}
						},
						remoteFailure(libraryQueryInstallable)
					],
					plannedBuildSet: [libraryQueryInstallable],
					observedCopies: new Map(),
					flowPlan: {
						dependencyBuilds: [
							{
								path: storePathSchema.parse(appPath),
								installables: [derivedPath(appQueryInstallable)],
								requiredBy: [derivedPath(libraryQueryInstallable)]
							}
						]
					}
				}
			)
		] as const);
		const error: unknown =
			outcome.status === 'rejected' ? outcome.reason : undefined;
		const receipt: unknown = JSON.parse(
			await readFile(
				path.join(directory, 'cupboard-cohort-receipt.json'),
				'utf8'
			)
		);

		expect({
			fatal: error instanceof RemoteCohortBuildFailedError,
			failures:
				error instanceof RemoteCohortBuildFailedError
					? error.failures
					: undefined,
			receipt
		}).toStrictEqual({
			fatal: true,
			failures: [
				{
					target: appQueryInstallable,
					kind: 'verification',
					outcome: 'not-deterministic',
					message: 'dependency output differs'
				},
				{
					target: libraryQueryInstallable,
					kind: 'target',
					outcome: 'permanent-failure',
					message: `could not build ${libraryQueryInstallable}`
				}
			],
			receipt: {
				version: 3,
				paths: [],
				subjects: [],
				terminalFailure: { kind: 'command' }
			}
		});
	});

	it('fails a remote-store cohort whose result batch contains no outputs', async () => {
		await expect(
			runPublicationFlow(
				{
					...baseOptions(),
					cohortJson: remotelyQueryableCohortJson(),
					publish: 'outputs',
					store: 'ssh-ng://build@example.test'
				},
				{ builtPaths: [], results: [] }
			)
		).rejects.toBeInstanceOf(RemoteCohortProtocolError);
	});

	it('does not replace a shared root after one target has a protocol failure', async () => {
		const run = await runPublicationFlow(
			{
				...baseOptions(),
				cohortJson: remotelyQueryableCohortJson({
					expectedPaths: [appPath, libraryBuiltPath, floatingBuiltPath],
					roots: [
						'github:owner/repo/main/app',
						'github:owner/repo/main/shared',
						'github:owner/repo/main/shared'
					]
				}),
				publish: 'outputs',
				store: 'ssh-ng://build@example.test'
			},
			{
				builtPaths: [libraryBuiltPath],
				results: [remoteResult('built')],
				plannedBuildSet: [libraryQueryInstallable, floatingQueryInstallable],
				observedCopies: new Map(),
				flowPlan: { captureBuildError: true }
			}
		);
		const rootPush = run.calls.find(
			(arguments_) =>
				arguments_[1] === 'push' &&
				!arguments_.includes('--receipt-file') &&
				arguments_.includes('--paths-file')
		);

		const isProtocolError = run.buildError instanceof RemoteCohortProtocolError;

		expect({ isProtocolError, rootPush }).toStrictEqual({
			isProtocolError: true,
			rootPush: [
				'--no-colour',
				'push',
				url,
				'--paths-file',
				`${path.join(directory, 'cupboard-cohort-target-paths.txt')}.1`,
				'--github-oidc',
				'--no-retain',
				'--store',
				'ssh-ng://build@example.test'
			]
		});
	});

	it('replaces a shared root when only a dependency of its targets fails', async () => {
		const sharedRoot = 'github:owner/repo/main/shared';
		const run = await runPublicationFlow(
			{
				...baseOptions(),
				cohortJson: remotelyQueryableCohortJson({
					expectedPaths: [appPath, libraryBuiltPath, floatingBuiltPath],
					roots: [sharedRoot, sharedRoot, 'github:owner/repo/main/floating']
				}),
				publish: 'outputs',
				store: 'ssh-ng://build@example.test'
			},
			{
				builtPaths: [],
				results: [remoteFailure(appQueryInstallable), remoteResult('built')],
				plannedBuildSet: [libraryQueryInstallable],
				observedCopies: new Map(),
				flowPlan: {
					dependencyBuilds: [
						{
							path: storePathSchema.parse(appPath),
							installables: [derivedPath(appQueryInstallable)],
							requiredBy: [derivedPath(libraryQueryInstallable)]
						}
					],
					captureBuildError: true
				}
			}
		);
		const rootPush = run.calls.find(
			(arguments_) =>
				arguments_[1] === 'push' &&
				!arguments_.includes('--receipt-file') &&
				arguments_.includes('--paths-file')
		);

		expect({
			isBuildFailure: run.buildError instanceof RemoteCohortBuildFailedError,
			rootPush
		}).toStrictEqual({
			isBuildFailure: true,
			rootPush: [
				'--no-colour',
				'push',
				url,
				'--paths-file',
				`${path.join(directory, 'cupboard-cohort-target-paths.txt')}.0`,
				'--github-oidc',
				'--root',
				sharedRoot,
				'--store',
				'ssh-ng://build@example.test',
				'--reference-paths-file',
				`${path.join(directory, 'cupboard-cohort-reference-paths.txt')}.destination.0`,
				'--reference-source',
				url
			]
		});
	});

	it('records a strict remote target failure alongside surviving outputs', async () => {
		const receiptFile = path.join(directory, 'cupboard-cohort-receipt.json');

		await expect(
			runPublicationFlow(
				{
					...baseOptions(),
					cohortJson: remotelyQueryableCohortJson(),
					publish: 'outputs',
					store: 'ssh-ng://build@example.test'
				},
				{
					builtPaths: [],
					results: [
						remoteResult('substituted'),
						remoteFailure(floatingQueryInstallable)
					],
					plannedBuildSet: [libraryQueryInstallable, floatingQueryInstallable]
				}
			)
		).rejects.toBeInstanceOf(RemoteCohortBuildFailedError);

		expect(JSON.parse(await readFile(receiptFile, 'utf8'))).toStrictEqual({
			version: 3,
			paths: [libraryBuiltPath],
			subjects: [
				{
					origin: 'store-held',
					storePath: libraryBuiltPath,
					narHash: 'aa'.repeat(32),
					buildStore: 'ssh-ng://build@example.test'
				}
			],
			terminalFailure: {
				kind: 'target-build',
				failedTargets: [floatingQueryInstallable]
			}
		});
	});

	it('keeps remote protocol corruption fatal for a best-effort cohort', async () => {
		const receiptFile = path.join(directory, 'cupboard-cohort-receipt.json');

		await expect(
			runPublicationFlow(
				{
					...baseOptions(),
					cohortJson: remotelyQueryableCohortJson(),
					publish: 'outputs',
					bestEffort: 'true',
					store: 'ssh-ng://build@example.test'
				},
				{ builtPaths: [], results: [] }
			)
		).rejects.toMatchObject({ name: 'RemoteCohortProtocolError' });

		expect(JSON.parse(await readFile(receiptFile, 'utf8'))).toStrictEqual({
			version: 3,
			paths: [],
			subjects: [],
			terminalFailure: { kind: 'command' }
		});
	});

	it('succeeds with an empty receipt after an all-failed best-effort remote cohort', async () => {
		const receiptFile = path.join(directory, 'cupboard-cohort-receipt.json');

		await expect(
			runPublicationFlow(
				{
					...baseOptions(),
					cohortJson: remotelyQueryableCohortJson(),
					publish: 'outputs',
					bestEffort: 'true',
					store: 'ssh-ng://build@example.test'
				},
				{ builtPaths: [], results: [remoteFailure()] }
			)
		).resolves.toBeDefined();

		expect(JSON.parse(await readFile(receiptFile, 'utf8'))).toStrictEqual({
			version: 3,
			paths: [],
			subjects: [],
			terminalFailure: {
				kind: 'target-build',
				failedTargets: [libraryQueryInstallable]
			}
		});
	});

	it('succeeds with a published dependency when every best-effort target fails', async () => {
		const receiptFile = path.join(directory, 'cupboard-cohort-receipt.json');

		await expect(
			runPublicationFlow(
				{
					...baseOptions(),
					cohortJson: remotelyQueryableCohortJson(),
					publish: 'closure',
					bestEffort: 'true',
					store: 'ssh-ng://build@example.test'
				},
				{
					builtPaths: [],
					results: [
						remoteResult('built', appQueryInstallable, appPath),
						remoteFailure()
					],
					plannedBuildSet: [libraryQueryInstallable],
					observedCopies: new Map(),
					flowPlan: {
						dependencyBuilds: [
							{
								path: storePathSchema.parse(appPath),
								installables: [derivedPath(appQueryInstallable)],
								requiredBy: [derivedPath(libraryQueryInstallable)]
							}
						]
					}
				}
			)
		).resolves.toBeDefined();

		expect(JSON.parse(await readFile(receiptFile, 'utf8'))).toStrictEqual({
			version: 3,
			paths: [appPath],
			subjects: [
				{
					origin: 'store-held',
					storePath: appPath,
					narHash: 'aa'.repeat(32),
					buildStore: 'ssh-ng://build@example.test'
				}
			],
			terminalFailure: {
				kind: 'target-build',
				failedTargets: [libraryQueryInstallable]
			}
		});
	});

	it('tolerates a dependency failure attributed to a best-effort target', async () => {
		const receiptFile = path.join(directory, 'cupboard-cohort-receipt.json');

		await expect(
			runPublicationFlow(
				{
					...baseOptions(),
					cohortJson: remotelyQueryableCohortJson(),
					publish: 'outputs',
					bestEffort: 'true',
					store: 'ssh-ng://build@example.test'
				},
				{
					builtPaths: [],
					results: [
						remoteFailure(appQueryInstallable),
						remoteFailure(libraryQueryInstallable),
						remoteResult('built', floatingQueryInstallable, floatingBuiltPath)
					],
					plannedBuildSet: [libraryQueryInstallable, floatingQueryInstallable],
					observedCopies: new Map(),
					flowPlan: {
						dependencyBuilds: [
							{
								path: storePathSchema.parse(appPath),
								installables: [derivedPath(appQueryInstallable)],
								requiredBy: [derivedPath(libraryQueryInstallable)]
							}
						]
					}
				}
			)
		).resolves.toBeDefined();

		expect(JSON.parse(await readFile(receiptFile, 'utf8'))).toStrictEqual({
			version: 3,
			paths: [floatingBuiltPath],
			subjects: [
				{
					origin: 'store-held',
					storePath: floatingBuiltPath,
					narHash: 'aa'.repeat(32),
					buildStore: 'ssh-ng://build@example.test'
				}
			],
			terminalFailure: {
				kind: 'target-build',
				failedTargets: [libraryQueryInstallable]
			}
		});
	});

	it('reports a command failure when a dependency fails and its target does not', async () => {
		const receiptFile = path.join(directory, 'cupboard-cohort-receipt.json');

		await expect(
			runPublicationFlow(
				{
					...baseOptions(),
					cohortJson: remotelyQueryableCohortJson(),
					publish: 'outputs',
					bestEffort: 'true',
					store: 'ssh-ng://build@example.test'
				},
				{
					builtPaths: [],
					results: [remoteFailure(appQueryInstallable), remoteResult('built')],
					plannedBuildSet: [libraryQueryInstallable],
					observedCopies: new Map(),
					flowPlan: {
						dependencyBuilds: [
							{
								path: storePathSchema.parse(appPath),
								installables: [derivedPath(appQueryInstallable)],
								requiredBy: [derivedPath(libraryQueryInstallable)]
							}
						]
					}
				}
			)
		).rejects.toBeInstanceOf(RemoteCohortBuildFailedError);

		expect(JSON.parse(await readFile(receiptFile, 'utf8'))).toStrictEqual({
			version: 3,
			paths: [libraryBuiltPath],
			subjects: [
				{
					origin: 'store-held',
					storePath: libraryBuiltPath,
					narHash: 'aa'.repeat(32),
					buildStore: 'ssh-ng://build@example.test'
				}
			],
			terminalFailure: { kind: 'command' }
		});
	});

	it('removes withdrawn targets from shared dependency ownership', async () => {
		const receiptFile = path.join(directory, 'cupboard-cohort-receipt.json');

		const run = await runPublicationFlow(
			{
				...baseOptions(),
				cohortJson: remotelyQueryableCohortJson({
					expectedPaths: [appPath, libraryBuiltPath, floatingBuiltPath]
				}),
				publish: 'outputs',
				bestEffort: 'true',
				store: 'ssh-ng://build@example.test'
			},
			{
				builtPaths: [],
				results: [
					remoteFailure(appQueryInstallable),
					remoteFailure(libraryQueryInstallable)
				],
				plannedBuildSet: [libraryQueryInstallable, floatingQueryInstallable],
				observedCopies: new Map(),
				flowPlan: {
					dependencyBuilds: [
						{
							path: storePathSchema.parse(appPath),
							installables: [derivedPath(appQueryInstallable)],
							requiredBy: [
								derivedPath(libraryQueryInstallable),
								derivedPath(floatingQueryInstallable)
							]
						}
					],
					reprobedBuildSet: [libraryQueryInstallable],
					withdrawn: [
						{
							installable: floatingQueryInstallable,
							storePath: floatingBuiltPath,
							outcome: 'attachOnly'
						}
					],
					captureBuildError: true
				}
			}
		);

		expect(run.buildError).toBeInstanceOf(RemoteCohortBuildFailedError);

		expect(JSON.parse(await readFile(receiptFile, 'utf8'))).toStrictEqual({
			version: 3,
			paths: [],
			subjects: [],
			terminalFailure: {
				kind: 'target-build',
				failedTargets: [libraryQueryInstallable]
			}
		});
	});

	it('succeeds with exact failed targets alongside surviving best-effort remote outputs', async () => {
		const receiptFile = path.join(directory, 'cupboard-cohort-receipt.json');

		await expect(
			runPublicationFlow(
				{
					...baseOptions(),
					cohortJson: remotelyQueryableCohortJson(),
					publish: 'outputs',
					bestEffort: 'true',
					store: 'ssh-ng://build@example.test'
				},
				{
					builtPaths: [],
					results: [
						remoteFailure(floatingQueryInstallable),
						remoteResult('substituted')
					],
					plannedBuildSet: [libraryQueryInstallable, floatingQueryInstallable]
				}
			)
		).resolves.toBeDefined();

		expect(JSON.parse(await readFile(receiptFile, 'utf8'))).toStrictEqual({
			version: 3,
			paths: [libraryBuiltPath],
			subjects: [
				{
					origin: 'store-held',
					storePath: libraryBuiltPath,
					narHash: 'aa'.repeat(32),
					buildStore: 'ssh-ng://build@example.test'
				}
			],
			terminalFailure: {
				kind: 'target-build',
				failedTargets: [floatingQueryInstallable]
			}
		});
	});

	it('closes the remote build connection when root publication fails', async () => {
		const failure = new Error('root publication failed');
		const lifecycle: string[] = [];
		let pushes = 0;
		const runCupboardMock = vi.fn<typeof runCupboard>(
			(binaryPath, arguments_) => {
				if (arguments_[1] === 'push') {
					pushes += 1;

					if (pushes === 2) {
						return Promise.reject(failure);
					}
				}

				return cupboardStub()(binaryPath, arguments_, environment);
			}
		);
		const runNixBuildWithResults = vi.fn(
			async (
				_installables: readonly NixDerivedPathString[],
				_maxJobs: string,
				_store: string,
				publish?: (
					builds: readonly NixBuildResult[],
					failures: readonly RemoteCohortBuildFailure[],
					publicationPaths: readonly StorePathString[],
					provenanceRebuilds: ReadonlySet<NixDerivedPathString>,
					copiedFrom: ReadonlyMap<StorePathString, readonly string[]>
				) => Promise<void>
			) => {
				if (publish === undefined) {
					throw new Error('Remote build publication callback is missing');
				}

				lifecycle.push('opened');

				try {
					await publish(
						[remoteResult('built')],
						[],
						[storePathSchema.parse(libraryBuiltPath)],
						new Set(),
						new Map()
					);
				} finally {
					lifecycle.push('closed');
				}
			}
		);

		await expect(
			buildCohortAction(
				{
					...baseOptions(),
					cohortJson: remotelyQueryableCohortJson({
						roots: [
							'github:owner/repo/main',
							'github:owner/repo/main',
							'github:owner/repo/main'
						]
					}),
					publish: 'outputs',
					bestEffort: 'true',
					store: 'ssh-ng://build@example.test'
				},
				{
					environment,
					dependencies: {
						runCupboard: runCupboardMock,
						runNixDerivationShow: vi.fn((installables: readonly string[]) =>
							Promise.resolve(evaluatedDerivations(installables))
						),
						resolveLocalDerivationGraph: (derivations) =>
							Promise.resolve({
								closure: derivations,
								floatingOutputs: [],
								substitutableDerivations: [],
								outputs: []
							}),
						runNixCopy: vi.fn(() => Promise.resolve()),
						runNixBuildWithResults,
						withLocalDerivationRoots: withoutLocalDerivationRoots
					}
				}
			)
		).rejects.toBe(failure);
		expect({ lifecycle, pushes }).toStrictEqual({
			lifecycle: ['opened', 'closed'],
			pushes: 2
		});
	});

	it('publishes a single-root cohort with one push, no reference source without a reuse view', async () => {
		const run = await runPublicationFlow({
			...baseOptions(),
			cohortJson: cohortJson({
				roots: [
					'github:owner/repo/main',
					'github:owner/repo/main',
					'github:owner/repo/main'
				]
			}),
			publish: 'outputs'
		});

		expect(run.calls.map((call) => call[1])).toStrictEqual([
			'plan',
			'build-push',
			'push'
		]);
		expect(run.calls[1]).toStrictEqual([
			'--no-colour',
			'build-push',
			url,
			'--github-oidc',
			'--no-retain',
			'--no-reference-dependencies',
			'--cohorts-file',
			path.join(directory, `cupboard-build-cohorts-${cohortKey}.json`),
			'--receipt-file',
			path.join(directory, 'cupboard-cohort-receipt.json'),
			'--aggregate-receipt-v3',
			'--substituter',
			'leave',
			'--publication-scope',
			'outputs'
		]);
		expect(run.calls[2]).toStrictEqual([
			'--no-colour',
			'push',
			url,
			'--paths-file',
			`${path.join(directory, 'cupboard-cohort-target-paths.txt')}.0`,
			'--github-oidc',
			'--root',
			'github:owner/repo/main',
			'--reference-paths-file',
			`${path.join(directory, 'cupboard-cohort-reference-paths.txt')}.destination.0`,
			'--reference-source',
			url
		]);
	});

	it('publishes a remote output closure without assigning references to its root', async () => {
		const run = await runPublicationFlow(
			{
				...baseOptions(),
				cohortJson: remotelyQueryableCohortJson({
					roots: [
						'github:owner/repo/main',
						'github:owner/repo/main',
						'github:owner/repo/main'
					]
				}),
				publish: 'closure',
				store: 'ssh-ng://build@example.test'
			},
			{
				builtPaths: [libraryBuiltPath],
				results: [remoteResult('built')],
				plannedBuildSet: [libraryQueryInstallable],
				publicationPaths: [libraryBuiltPath, referencePath]
			}
		);
		const receiptFile = path.join(directory, 'cupboard-cohort-receipt.json');
		const receipt: unknown = JSON.parse(await readFile(receiptFile, 'utf8'));

		expect({
			receiptPush: run.calls[1],
			rootPush: run.calls[2],
			receipt
		}).toStrictEqual({
			receiptPush: [
				'--no-colour',
				'push',
				url,
				'--paths-file',
				`${path.join(directory, 'cupboard-cohort-target-paths.txt')}.publication`,
				'--github-oidc',
				'--no-retain',
				'--store',
				'ssh-ng://build@example.test',
				'--receipt-file',
				receiptFile,
				'--copied-from-file',
				path.join(directory, 'observed-copies.json')
			],
			rootPush: [
				'--no-colour',
				'push',
				url,
				'--paths-file',
				`${path.join(directory, 'cupboard-cohort-target-paths.txt')}.0`,
				'--github-oidc',
				'--root',
				'github:owner/repo/main',
				'--store',
				'ssh-ng://build@example.test',
				'--closure',
				'--intermediate-paths-file',
				path.join(directory, 'cupboard-cohort-intermediate-paths.txt'),
				'--reference-paths-file',
				`${path.join(directory, 'cupboard-cohort-reference-paths.txt')}.destination.0`,
				'--reference-source',
				url
			],
			receipt: {
				version: 3,
				paths: [libraryBuiltPath, referencePath],
				subjects: [
					{
						origin: 'store-held',
						storePath: libraryBuiltPath,
						narHash: 'aa'.repeat(32),
						buildStore: 'ssh-ng://build@example.test'
					},
					{
						origin: 'store-held',
						storePath: referencePath,
						narHash: 'aa'.repeat(32),
						buildStore: 'ssh-ng://build@example.test'
					}
				]
			}
		});
	});

	it('publishes a cached destination closure by reference without materialising it', async () => {
		const run = await runPublicationFlow(
			{
				...baseOptions(),
				cohortJson: remotelyQueryableCohortJson(),
				publish: 'closure'
			},
			{
				builtPaths: [],
				results: [],
				plannedBuildSet: [],
				observedCopies: new Map(),
				flowPlan: {
					environment: { ACCESS_KEY: destinationAccessKey },
					closureTargets: [appPath],
					referencedClosure: [
						storePathSchema.parse(appPath),
						storePathSchema.parse(referencePath)
					]
				}
			}
		);
		const receiptFile = path.join(directory, 'cupboard-cohort-receipt.json');
		const receipt: unknown = JSON.parse(await readFile(receiptFile, 'utf8'));

		expect({
			materialiseCalls: run.materialiseCalls,
			intermediates: await readPathManifest(
				path.join(directory, 'cupboard-cohort-intermediate-paths.txt')
			),
			receipt
		}).toStrictEqual({
			intermediates: [],
			materialiseCalls: [
				{
					sources: [
						{
							url: new URL(url),
							paths: [appPath],
							credential: {
								user: 'cupboard',
								password: destinationAccessKey
							}
						}
					],
					store: '',
					localStore: 'daemon'
				}
			],
			receipt: {
				version: 3,
				paths: [appPath, referencePath],
				subjects: [
					{
						origin: 'republished',
						storePath: appPath,
						narHash: 'aa'.repeat(32),
						signatures: [],
						metadataSource: url
					},
					{
						origin: 'republished',
						storePath: referencePath,
						narHash: 'aa'.repeat(32),
						signatures: [],
						metadataSource: url
					}
				],
				uploaded: []
			}
		});
	});

	it.each([
		{
			role: 'destination',
			options: {},
			variables: { CUPBOARD_ACCESS_KEY: destinationAccessKey },
			flow: { closureTargets: [appPath] },
			sources: [
				{
					url: new URL(url),
					paths: [appPath],
					credential: { user: 'cupboard', password: destinationAccessKey }
				}
			]
		},
		{
			role: 'reuse view',
			options: { reuseView: 'release' },
			variables: { CUPBOARD_VIEW_ACCESS_KEY: viewAccessKey },
			flow: {
				closureTargets: [appPath],
				attachOnly: [],
				publishByReference: [appPath],
				reprobedBuildSet: []
			},
			sources: [
				{ url: new URL(url), paths: [] },
				{
					url: new URL(`${url}/reuse/release`),
					paths: [appPath],
					credential: { user: 'cupboard', password: viewAccessKey }
				}
			]
		}
	])(
		'materialises a cached closure with the $role access key set as an environment variable',
		async ({ options, variables, flow, sources }) => {
			environment = { ...environment, ...variables };

			const run = await runPublicationFlow(
				{
					...baseOptions(),
					cohortJson: remotelyQueryableCohortJson(),
					publish: 'closure',
					...options
				},
				{
					builtPaths: [],
					results: [],
					plannedBuildSet: [],
					observedCopies: new Map(),
					flowPlan: {
						...flow,
						referencedClosure: [
							storePathSchema.parse(appPath),
							storePathSchema.parse(referencePath)
						]
					}
				}
			);

			expect(run.materialiseCalls).toStrictEqual([
				{ sources, store: '', localStore: 'daemon' }
			]);
		}
	);

	it('warns for each manifest path when the destination requests an upload', async () => {
		const run = await runPublicationFlow(
			{
				...baseOptions(),
				cohortJson: remotelyQueryableCohortJson(),
				publish: 'closure'
			},
			{
				builtPaths: [],
				results: [],
				plannedBuildSet: [],
				observedCopies: new Map(),
				flowPlan: {
					closureTargets: [appPath],
					referencedClosure: [
						storePathSchema.parse(appPath),
						storePathSchema.parse(referencePath)
					],
					referenceUploadRequired: true
				}
			}
		);

		expect({
			error: run.actionError instanceof CupboardReportedError,
			warnings: run.warningMessages
		}).toStrictEqual({
			error: true,
			warnings: [
				{
					label: 'cannot publish by reference',
					message: `${referencePath} from ${url}: the destination requested an upload, but this run has no bytes for the path. Check the push token's read access to the source and whether the tenant still stores the NAR.`
				}
			]
		});
	});

	it('warns for each reference target when the destination requests an upload', async () => {
		const run = await runPublicationFlow(
			{
				...baseOptions(),
				cohortJson: remotelyQueryableCohortJson(),
				publish: 'outputs',
				reuseView: 'release'
			},
			{
				builtPaths: [],
				results: [],
				plannedBuildSet: [],
				observedCopies: new Map(),
				flowPlan: {
					attachOnly: [],
					publishByReference: [appPath],
					referenceUploadRequired: true,
					reprobedBuildSet: []
				}
			}
		);

		expect({
			error: run.actionError instanceof CupboardReportedError,
			warnings: run.warningMessages
		}).toStrictEqual({
			error: true,
			warnings: [
				{
					label: 'cannot publish by reference',
					message: `.#packages.x86_64-linux.app (${appPath}) from ${url}/reuse/release: the destination requested an upload, but this run has no bytes for the path. Check the push token's read access to the source and whether the tenant still stores the NAR.`
				}
			]
		});
	});

	it('records a reference-only publication when publishing outputs', async () => {
		const run = await runPublicationFlow(
			{
				...baseOptions(),
				cohortJson: remotelyQueryableCohortJson(),
				publish: 'outputs',
				reuseView: 'release'
			},
			{
				builtPaths: [],
				results: [],
				plannedBuildSet: [],
				observedCopies: new Map(),
				flowPlan: {
					attachOnly: [],
					publishByReference: [appPath],
					referenceUploaded: true,
					reprobedBuildSet: []
				}
			}
		);
		const receiptFile = path.join(directory, 'cupboard-cohort-receipt.json');
		const receipt: unknown = JSON.parse(await readFile(receiptFile, 'utf8'));

		expect({ receiptLine: run.receiptLine, receipt }).toStrictEqual({
			receiptLine: `receipt-file=${receiptFile}`,
			receipt: {
				version: 3,
				paths: [appPath],
				subjects: [
					{
						origin: 'republished',
						storePath: appPath,
						narHash: 'aa'.repeat(32),
						signatures: [],
						metadataSource: `${url}/reuse/release`
					}
				],
				uploaded: [appPath]
			}
		});
	});

	it('keeps reference publications alongside remote build evidence', async () => {
		const run = await runPublicationFlow(
			{
				...baseOptions(),
				cohortJson: remotelyQueryableCohortJson(),
				publish: 'outputs',
				reuseView: 'release',
				store: 'ssh-ng://build@example.test'
			},
			{
				builtPaths: [libraryBuiltPath],
				results: [remoteResult('built')],
				plannedBuildSet: [libraryQueryInstallable],
				observedCopies: new Map(),
				flowPlan: {
					attachOnly: [],
					publishByReference: [appPath],
					referenceUploaded: true
				}
			}
		);
		const receiptFile = path.join(directory, 'cupboard-cohort-receipt.json');
		const receipt: unknown = JSON.parse(await readFile(receiptFile, 'utf8'));

		expect({ receiptLine: run.receiptLine, receipt }).toStrictEqual({
			receiptLine: `receipt-file=${receiptFile}`,
			receipt: {
				version: 3,
				paths: [appPath, libraryBuiltPath],
				subjects: [
					{
						origin: 'republished',
						storePath: appPath,
						narHash: 'aa'.repeat(32),
						signatures: [],
						metadataSource: `${url}/reuse/release`
					},
					{
						origin: 'store-held',
						storePath: libraryBuiltPath,
						narHash: 'aa'.repeat(32),
						buildStore: 'ssh-ng://build@example.test'
					}
				],
				uploaded: [appPath]
			}
		});
	});

	it('publishes a reuse-view closure by reference without staging it in the remote store', async () => {
		const run = await runPublicationFlow(
			{
				...baseOptions(),
				cohortJson: remotelyQueryableCohortJson(),
				publish: 'closure',
				store: 'ssh-ng://build@example.test',
				reuseView: 'release'
			},
			{
				builtPaths: [],
				results: [],
				plannedBuildSet: [],
				observedCopies: new Map(),
				flowPlan: {
					environment: { VIEW_ACCESS_KEY: viewAccessKey },
					attachOnly: [],
					publishByReference: [appPath],
					closureTargets: [appPath],
					referencedClosure: [
						storePathSchema.parse(appPath),
						storePathSchema.parse(referencePath)
					],
					localStore: 'local'
				}
			}
		);
		const receipt: unknown = JSON.parse(
			await readFile(
				path.join(directory, 'cupboard-cohort-receipt.json'),
				'utf8'
			)
		);

		expect({ materialiseCalls: run.materialiseCalls, receipt }).toStrictEqual({
			materialiseCalls: [
				{
					sources: [
						{ url: new URL(url), paths: [] },
						{
							url: new URL(`${url}/reuse/release`),
							paths: [appPath],
							credential: {
								user: 'cupboard',
								password: viewAccessKey
							}
						}
					],
					store: 'ssh-ng://build@example.test',
					localStore: 'local'
				}
			],
			receipt: {
				version: 3,
				paths: [appPath, referencePath],
				subjects: [
					{
						origin: 'republished',
						storePath: appPath,
						narHash: 'aa'.repeat(32),
						signatures: [],
						metadataSource: `${url}/reuse/release`
					},
					{
						origin: 'republished',
						storePath: referencePath,
						narHash: 'aa'.repeat(32),
						signatures: [],
						metadataSource: `${url}/reuse/release`
					}
				],
				uploaded: []
			}
		});
		expect(run.resultBuilds).toStrictEqual([
			[[], '', 'ssh-ng://build@example.test']
		]);
	});

	// The destination already holds an attestation for an attached target, so a
	// provenance run publishes it with no receipt subject.
	it('publishes an attached target alongside a remote build', async () => {
		const run = await runPublicationFlow(
			{
				...baseOptions(),
				cohortJson: remotelyQueryableCohortJson(),
				publish: 'outputs',
				build: 'rebuild',
				store: 'ssh-ng://build@example.test'
			},
			{
				builtPaths: [libraryBuiltPath],
				results: [remoteResult('built')],
				plannedBuildSet: [libraryQueryInstallable]
			}
		);
		const receiptFile = path.join(directory, 'cupboard-cohort-receipt.json');
		const receipt: unknown = JSON.parse(await readFile(receiptFile, 'utf8'));
		const inputs = resolveBuildCohortInputs(baseOptions(), environment);
		const targetPaths = await readFile(inputs.targetPathsFile, 'utf8');

		expect({
			invocations: run.calls.map((call) => call[1]),
			receipt,
			targetPaths: targetPaths.trim().split('\n')
		}).toStrictEqual({
			invocations: ['plan', 'push', 'push', 'push'],
			receipt: {
				version: 3,
				paths: [libraryBuiltPath],
				subjects: [
					{
						origin: 'store-held',
						storePath: libraryBuiltPath,
						narHash: 'aa'.repeat(32),
						buildStore: 'ssh-ng://build@example.test'
					}
				]
			},
			targetPaths: [appPath, libraryBuiltPath]
		});
	});

	it('writes the copies the remote build session watched beside the receipt', async () => {
		await runPublicationFlow(
			{
				...baseOptions(),
				cohortJson: remotelyQueryableCohortJson(),
				publish: 'outputs',
				store: 'ssh-ng://build@example.test'
			},
			{
				builtPaths: [libraryBuiltPath],
				results: [remoteResult('built')],
				plannedBuildSet: [libraryQueryInstallable],
				observedCopies: new Map([
					[storePathSchema.parse(appPath), ['https://cache.example.test']]
				])
			}
		);
		const observed: unknown = JSON.parse(
			await readFile(path.join(directory, 'observed-copies.json'), 'utf8')
		);

		expect(observed).toStrictEqual({
			[appPath]: ['https://cache.example.test']
		});
	});

	it('omits dependencies owned only by a target withdrawn before the build', async () => {
		const floatingDerivation = storePathSchema.parse(
			'/nix/store/4123456789abcdfghijklmnpqrsvwxyz-float.drv'
		);
		const run = await runPublicationFlow(
			{
				...baseOptions(),
				cohortJson: remotelyQueryableCohortJson({
					expectedPaths: [appPath, libraryBuiltPath, floatingBuiltPath]
				}),
				publish: 'outputs',
				store: 'ssh-ng://build@example.test'
			},
			{
				builtPaths: [floatingBuiltPath],
				results: [
					remoteResult('built', floatingQueryInstallable, floatingBuiltPath)
				],
				plannedBuildSet: [libraryQueryInstallable, floatingQueryInstallable],
				observedCopies: new Map(),
				flowPlan: {
					dependencyBuilds: [
						{
							path: storePathSchema.parse(appPath),
							installables: [derivedPath(appQueryInstallable)],
							requiredBy: [derivedPath(libraryQueryInstallable)]
						}
					],
					dependencyCopies: [
						{
							path: storePathSchema.parse(referencePath),
							requiredBy: [derivedPath(libraryQueryInstallable)]
						}
					],
					reprobedBuildSet: [floatingQueryInstallable],
					withdrawn: [withdrawal('attachOnly')]
				}
			}
		);

		expect({
			copyCalls: run.remoteConnection.copyCalls.map((call) => call.slice(0, 2)),
			informationCount: run.informationCount,
			resultBuilds: run.resultBuilds
		}).toStrictEqual({
			copyCalls: [[[floatingDerivation], 'ssh-ng://build@example.test']],
			informationCount: 2,
			resultBuilds: [
				[[floatingQueryInstallable], '', 'ssh-ng://build@example.test']
			]
		});
	});

	it('copies the selected producer for a retained target dependency', async () => {
		const appDerivation = storePathSchema.parse(
			'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv'
		);
		const floatingDerivation = storePathSchema.parse(
			'/nix/store/4123456789abcdfghijklmnpqrsvwxyz-float.drv'
		);
		const run = await runPublicationFlow(
			{
				...baseOptions(),
				cohortJson: remotelyQueryableCohortJson(),
				publish: 'outputs',
				store: 'ssh-ng://build@example.test'
			},
			{
				builtPaths: [appPath, floatingBuiltPath],
				results: [
					remoteResult('built', appQueryInstallable, appPath),
					remoteResult('built', floatingQueryInstallable, floatingBuiltPath)
				],
				plannedBuildSet: [floatingQueryInstallable],
				observedCopies: new Map(),
				flowPlan: {
					dependencyBuilds: [
						{
							path: storePathSchema.parse(appPath),
							installables: [derivedPath(appQueryInstallable)],
							requiredBy: [derivedPath(floatingQueryInstallable)]
						}
					],
					dependencyCopies: [
						{
							path: storePathSchema.parse(referencePath),
							requiredBy: [derivedPath(floatingQueryInstallable)]
						}
					]
				}
			}
		);

		expect({
			copyCalls: run.remoteConnection.copyCalls.map((call) => call.slice(0, 2)),
			informationCount: run.informationCount,
			resultBuilds: run.resultBuilds
		}).toStrictEqual({
			copyCalls: [
				[
					[
						floatingDerivation,
						appDerivation,
						storePathSchema.parse(referencePath)
					],
					'ssh-ng://build@example.test'
				]
			],
			informationCount: 3,
			resultBuilds: [
				[[floatingQueryInstallable], '', 'ssh-ng://build@example.test']
			]
		});
	});

	it('copies every candidate producer of a target dependency', async () => {
		const appDerivation = storePathSchema.parse(
			'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv'
		);
		const alternativeDerivation = storePathSchema.parse(
			'/nix/store/2123456789abcdfghijklmnpqrsvwxyz-fallback-app.drv'
		);
		const floatingDerivation = storePathSchema.parse(
			'/nix/store/4123456789abcdfghijklmnpqrsvwxyz-float.drv'
		);
		const run = await runPublicationFlow(
			{
				...baseOptions(),
				cohortJson: remotelyQueryableCohortJson(),
				publish: 'outputs',
				store: 'ssh-ng://build@example.test'
			},
			{
				builtPaths: [appPath, floatingBuiltPath],
				results: [
					remoteResult('built', appQueryInstallable, appPath),
					remoteResult('built', floatingQueryInstallable, floatingBuiltPath)
				],
				plannedBuildSet: [floatingQueryInstallable],
				observedCopies: new Map(),
				flowPlan: {
					dependencyBuilds: [
						{
							path: storePathSchema.parse(appPath),
							installables: [
								derivedPath(appQueryInstallable),
								derivedPath(`${alternativeDerivation}^out`)
							],
							requiredBy: [derivedPath(floatingQueryInstallable)]
						}
					]
				}
			}
		);

		expect({
			copyCalls: run.remoteConnection.copyCalls.map((call) => call.slice(0, 2)),
			resultBuilds: run.resultBuilds
		}).toStrictEqual({
			copyCalls: [
				[
					[floatingDerivation, appDerivation, alternativeDerivation],
					'ssh-ng://build@example.test'
				]
			],
			resultBuilds: [
				[[floatingQueryInstallable], '', 'ssh-ng://build@example.test']
			]
		});
	});

	it('imports the planned derivations for a remote-store publication without evaluating them', async () => {
		const run = await runPublicationFlow({
			...baseOptions(),
			cohortJson: remotelyQueryableCohortJson({
				roots: [
					'github:owner/repo/main',
					'github:owner/repo/main',
					'github:owner/repo/main'
				]
			}),
			publish: 'outputs',
			maxJobs: '0',
			store: 'ssh-ng://build@example.test',
			derivationCacheFile:
				'/runner/temp/cupboard-derivations/cupboard-derivations.tar'
		});

		expect({
			sequence: run.remoteConnection.sequence,
			evaluationCalls: run.remoteConnection.evaluationCalls,
			copyCalls: run.remoteConnection.copyCalls
		}).toStrictEqual({
			sequence: [
				'local session',
				'local root /nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv',
				'local root /nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv',
				'local root /nix/store/4123456789abcdfghijklmnpqrsvwxyz-float.drv',
				'import',
				'plan',
				'session',
				'copy',
				'publish',
				'publish',
				'closed',
				'local closed'
			],
			evaluationCalls: [],
			copyCalls: [
				[
					['/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv'],
					'ssh-ng://build@example.test',
					{ signal: run.remoteConnection.signal }
				]
			]
		});
	});

	it('publishes queryable remote outputs without runner-local build claims', async () => {
		const run = await runPublicationFlow({
			...baseOptions(),
			cohortJson: remotelyQueryableCohortJson({
				roots: [
					'github:owner/repo/main',
					'github:owner/repo/main',
					'github:owner/repo/main'
				]
			}),
			publish: 'outputs',
			maxJobs: '0',
			store: 'ssh-ng://build@example.test'
		});

		const receiptFile = path.join(directory, 'cupboard-cohort-receipt.json');

		expect({
			invocations: run.calls.map((call) => call[1]),
			planInput: run.planInput,
			receiptPush: run.calls[1],
			rootPush: run.calls[2],
			cohortsFile: run.cohortsFile,
			nixBuilds: run.nixBuilds,
			resultBuilds: run.resultBuilds,
			progress: run.progress,
			informationCount: run.informationCount,
			remoteConnection: {
				lifecycle: run.remoteConnection.lifecycle,
				sequence: run.remoteConnection.sequence,
				evaluationCalls: run.remoteConnection.evaluationCalls.map((call) =>
					call.slice(0, 1)
				),
				copyCalls: run.remoteConnection.copyCalls.map((call) =>
					call.slice(0, 2)
				),
				didEvaluationReceiveSignal:
					run.remoteConnection.didEvaluationReceiveSignal,
				didCopyReceiveSignal: run.remoteConnection.didCopyReceiveSignal,
				didBuildReceiveSignal: run.remoteConnection.didBuildReceiveSignal,
				didProtectionReceiveSignal:
					run.remoteConnection.didProtectionReceiveSignal,
				pushesOpen: run.remoteConnection.cupboardCalls
					.filter((call) => call.command === 'push')
					.map((call) => call.open)
			},
			receiptLine: run.receiptLine
		}).toStrictEqual({
			invocations: ['plan', 'push', 'push'],
			planInput: {
				targets: [
					{
						attr: '.#packages.x86_64-linux.app',
						installable: appQueryInstallable,
						plannedLocalDerivation:
							'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv',
						expectedPath: appPath,
						root: 'github:owner/repo/main'
					},
					{
						attr: '.#packages.x86_64-linux.lib',
						installable: libraryQueryInstallable,
						plannedLocalDerivation:
							'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv',
						root: 'github:owner/repo/main'
					},
					{
						attr: '.#packages.x86_64-linux.floating',
						installable: floatingQueryInstallable,
						plannedLocalDerivation:
							'/nix/store/4123456789abcdfghijklmnpqrsvwxyz-float.drv',
						root: 'github:owner/repo/main'
					}
				],
				plannedLocalClosure: [
					'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv',
					'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv',
					'/nix/store/4123456789abcdfghijklmnpqrsvwxyz-float.drv',
					referencePath
				],
				plannedSubstitutableDerivations: [
					'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv',
					'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv',
					'/nix/store/4123456789abcdfghijklmnpqrsvwxyz-float.drv'
				],
				plannedLocalOutputs: [
					{
						path: appPath,
						installable: appQueryInstallable
					}
				]
			},
			receiptPush: [
				'--no-colour',
				'push',
				url,
				'--paths-file',
				`${path.join(directory, 'cupboard-cohort-target-paths.txt')}.publication`,
				'--github-oidc',
				'--no-retain',
				'--store',
				'ssh-ng://build@example.test',
				'--receipt-file',
				receiptFile,
				'--copied-from-file',
				path.join(directory, 'observed-copies.json')
			],
			rootPush: [
				'--no-colour',
				'push',
				url,
				'--paths-file',
				`${path.join(directory, 'cupboard-cohort-target-paths.txt')}.0`,
				'--github-oidc',
				'--root',
				'github:owner/repo/main',
				'--store',
				'ssh-ng://build@example.test',
				'--reference-paths-file',
				`${path.join(directory, 'cupboard-cohort-reference-paths.txt')}.destination.0`,
				'--reference-source',
				url
			],
			cohortsFile: undefined,
			nixBuilds: [],
			resultBuilds: [
				[[libraryQueryInstallable], '0', 'ssh-ng://build@example.test']
			],
			progress: [{ total: 1, completed: 1 }],
			informationCount: 2,
			remoteConnection: {
				lifecycle: ['opened', 'closed'],
				sequence: [
					'local session',
					'local root /nix/store/0123456789abcdfghijklmnpqrsvwxyz-app.drv',
					'local root /nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv',
					'local root /nix/store/4123456789abcdfghijklmnpqrsvwxyz-float.drv',
					'materialise',
					'evaluate',
					'evaluate',
					'evaluate',
					'plan',
					'session',
					'copy',
					'publish',
					'publish',
					'closed',
					'local closed'
				],
				evaluationCalls: [
					[['.#packages.x86_64-linux.app^out']],
					[['.#packages.x86_64-linux.lib^out']],
					[['.#packages.x86_64-linux.floating^out']]
				],
				copyCalls: [
					[
						['/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib.drv'],
						'ssh-ng://build@example.test'
					]
				],
				didEvaluationReceiveSignal: true,
				didCopyReceiveSignal: true,
				didBuildReceiveSignal: true,
				didProtectionReceiveSignal: true,
				pushesOpen: [true, true]
			},
			receiptLine: `receipt-file=${receiptFile}`
		});
	});

	it.each(['already-valid', 'substituted'] as const)(
		'publishes a remote %s output without claiming it',
		async (kind) => {
			const run = await runPublicationFlow(
				{
					...baseOptions(),
					cohortJson: remotelyQueryableCohortJson({
						roots: [
							'github:owner/repo/main',
							'github:owner/repo/main',
							'github:owner/repo/main'
						]
					}),
					publish: 'outputs',
					store: 'ssh-ng://build@example.test'
				},
				{
					builtPaths: [libraryBuiltPath, floatingBuiltPath],
					results: [remoteResult(kind)]
				}
			);

			expect({
				receiptPush: run.calls[1],
				resultBuilds: run.resultBuilds,
				nixBuilds: run.nixBuilds
			}).toStrictEqual({
				receiptPush: [
					'--no-colour',
					'push',
					url,
					'--paths-file',
					`${path.join(directory, 'cupboard-cohort-target-paths.txt')}.publication`,
					'--github-oidc',
					'--no-retain',
					'--store',
					'ssh-ng://build@example.test',
					'--receipt-file',
					path.join(directory, 'cupboard-cohort-receipt.json'),
					'--copied-from-file',
					path.join(directory, 'observed-copies.json')
				],
				resultBuilds: [
					[[libraryQueryInstallable], '', 'ssh-ng://build@example.test']
				],
				nixBuilds: []
			});
		}
	);
});

function cohortSummaryText(
	targetRows: readonly string[],
	uploaded = '1,968 paths',
	divergedRows: readonly string[] = []
): string {
	return [
		'### Targets',
		'',
		'|  |  |',
		'| --- | --- |',
		'| Duration | 12m 34.0s |',
		`| Uploaded before the roots were set | ${uploaded} |`,
		...divergedRows,
		'',
		'| Target | Root | Outcome | Uploaded paths | Uploaded bytes | Root expiry |',
		'| --- | --- | --- | --- | --- | --- |',
		...targetRows,
		'',
		'Duration is for the shared cohort. Root rows include uploads with one established owner and subsequent root pushes. Shared uploads and paths with incomplete ownership remain in the cohort total.',
		'',
		''
	].join('\n');
}

describe('cohort job summary', () => {
	const libraryInstallable = '.#packages.x86_64-linux.lib^out';
	const multiOutputInstallable = '.#packages.x86_64-linux.floating^out,dev';
	const multiOutputQueryInstallable =
		'/nix/store/4123456789abcdfghijklmnpqrsvwxyz-float.drv^out,dev';
	const uploadsByRoot: ReadonlyMap<string, readonly [number, number]> = new Map(
		[
			['github:owner/repo/main/app', [0, 0]],
			['github:owner/repo/main/lib', [1, 2048]],
			['github:owner/repo/main/floating', [2, 1_500_000]]
		]
	);
	let directory: string;
	let environment: Environment;

	beforeEach(async () => {
		directory = await mkdtemp(path.join(tmpdir(), 'cupboard-cohort-summary-'));
		environment = {
			RUNNER_TEMP: directory,
			GITHUB_OUTPUT: path.join(directory, 'github-output')
		};
	});

	afterEach(async () => {
		await rm(directory, { recursive: true, force: true });
	});

	function pushSummary(
		root: string | undefined,
		shouldIncludeRootExpiry = false,
		hasUploads = true
	): ReporterResultEvent[] {
		const [uploadedPaths, uploadedBytes] = hasUploads
			? (uploadsByRoot.get(root ?? '') ?? [0, 0])
			: [0, 0];

		return [
			{
				kind: 'push-summary',
				data: {
					uploadedPaths,
					reusedBlobs: 0,
					skipped: 0,
					uploadedBytes,
					failures: [],
					paths: [],
					...(shouldIncludeRootExpiry &&
						root !== undefined && {
							roots: [
								{
									name: root,
									targets: [],
									createdAt: '2026-10-09T10:00:00.000Z',
									updatedAt: '2026-10-09T10:00:00.000Z',
									expiresAt: '2026-10-16T10:00:00.000Z',
									expired: false
								}
							]
						})
				}
			}
		];
	}

	const buildSummary: ReporterResultEvent = {
		kind: 'build-summary',
		data: {
			mode: 'streamed',
			store: '/nix/store',
			targetPaths: 3,
			intermediatePaths: 1965,
			queueDepth: 4,
			uploadedPaths: 1968,
			skipped: 0,
			childExitStatus: 0,
			unconfirmedPaths: []
		}
	};

	async function summarise(
		failedTargets: readonly string[],
		options: {
			readonly shouldIncludeRootExpiry?: boolean;
			readonly shouldIncludeLog?: boolean;
			readonly buildSummary?: ReporterResultEvent;
			readonly divergenceSummary?: ReporterResultEvent;
			readonly hasRootUploads?: boolean;
			readonly failOnDivergence?: {
				readonly cliOptions: ReadonlySet<string>;
			};
		} = {}
	): Promise<{
		readonly summary: readonly unknown[];
		readonly log?: string;
		readonly buildPushArguments?: readonly (readonly string[])[];
	}> {
		const shouldIncludeRootExpiry = options.shouldIncludeRootExpiry ?? false;
		const shouldIncludeLog = options.shouldIncludeLog ?? false;
		const buildPushArguments: (readonly string[])[] = [];
		const builtPaths = [
			...(failedTargets.includes(libraryQueryInstallable)
				? []
				: [libraryBuiltPath]),
			floatingBuiltPath,
			floatingDevelopmentPath
		];
		const outputs = new Map<string, readonly string[]>([
			[libraryInstallable, [libraryBuiltPath]],
			[multiOutputInstallable, [floatingBuiltPath, floatingDevelopmentPath]]
		]);
		const runNixBuild = vi.fn((installables: readonly string[]) =>
			Promise.resolve({
				paths: [
					...(installables.length === 1
						? (outputs.get(installables[0] ?? '') ?? [])
						: builtPaths)
				],
				status: 0,
				copiedFrom: new Map()
			})
		);
		const runCupboardMock = vi.fn<typeof runCupboard>(
			async (binaryPath, arguments_, passedEnvironment) => {
				if (arguments_[1] === 'push') {
					return pushSummary(
						argumentValue(arguments_, '--root'),
						shouldIncludeRootExpiry,
						options.hasRootUploads ?? true
					);
				}

				if (arguments_[1] !== 'build-push') {
					return cupboardStub({
						plan: planCohortSuccess({
							capacity: measuredCapacity,
							buildSet: [libraryQueryInstallable, multiOutputQueryInstallable]
						}),
						reprobe: planReprobeSuccess(
							[],
							[libraryQueryInstallable, multiOutputQueryInstallable]
						)
					})(binaryPath, arguments_, passedEnvironment);
				}

				await writeFile(
					argumentValue(arguments_, '--receipt-file') ?? '',
					`${JSON.stringify({
						version: 3,
						paths: builtPaths,
						subjects: [],
						...(failedTargets.length > 0 && {
							childExitStatus: 1,
							terminalFailure: {
								kind: 'target-build',
								failedTargets,
								...(shouldIncludeLog && {
									failedDerivations: [
										{
											target: libraryQueryInstallable,
											derivation:
												'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-dependency.drv'
										}
									]
								})
							}
						})
					})}\n`
				);

				buildPushArguments.push(arguments_);
				const results = [
					options.buildSummary ?? buildSummary,
					...(options.divergenceSummary === undefined
						? []
						: [options.divergenceSummary])
				];

				if (failedTargets.length > 0) {
					throw new CupboardReportedError(1, results, undefined, true);
				}

				return results;
			}
		);
		const times = [1000, 755_000];
		const { reporter, summary, log } = recordingGithubReporter();

		await buildCohortAction(
			{
				...baseOptions(),
				cohortJson: remotelyQueryableCohortJson({
					remote: false,
					installables: [
						'.#packages.x86_64-linux.app^out',
						libraryInstallable,
						multiOutputInstallable
					],
					queryInstallables: [
						appQueryInstallable,
						libraryQueryInstallable,
						multiOutputQueryInstallable
					]
				}),
				publish: 'outputs',
				bestEffort: 'true',
				ttl: '7d',
				...(options.failOnDivergence !== undefined && {
					failOnDivergence: 'true'
				})
			},
			{
				environment,
				dependencies: {
					runCupboard: runCupboardMock,
					runNixBuild,
					reporter,
					now: () => times.shift() ?? 755_000,
					...(options.failOnDivergence !== undefined && {
						inspectCommandOptions: () =>
							Promise.resolve(options.failOnDivergence?.cliOptions ?? new Set())
					})
				}
			}
		);

		return {
			summary,
			...(shouldIncludeLog && { log: log() }),
			...(options.failOnDivergence !== undefined && { buildPushArguments })
		};
	}

	it('groups the materialisation and drift evaluation of cohort targets', async () => {
		const run = await summarise([], {
			shouldIncludeRootExpiry: false,
			shouldIncludeLog: true
		});
		expect(
			run.log
				?.split('\n')
				.filter((line) => line === '::group::Evaluating cohort targets')
		).toStrictEqual(['::group::Evaluating cohort targets']);
	});

	it('warns once with the failed attribute, root and first failed builder', async () => {
		const run = await summarise([libraryQueryInstallable], {
			shouldIncludeRootExpiry: false,
			shouldIncludeLog: true
		});
		expect(
			run.log
				?.split('\n')
				.filter(
					(line) =>
						line.startsWith('::warning::') || line.startsWith('::error::')
				)
		).toStrictEqual([
			'::warning::Target build failed: .#packages.x86_64-linux.lib (root github:owner/repo/main/lib); first failing derivation: /nix/store/0123456789abcdfghijklmnpqrsvwxyz-dependency.drv; nix log /nix/store/0123456789abcdfghijklmnpqrsvwxyz-dependency.drv'
		]);
	});

	it('includes streamed uploads with established root ownership in target rows', async () => {
		const data = buildSummarySchema.parse(buildSummary.data);
		const summary: ReporterResultEvent = {
			kind: 'build-summary',
			data: {
				...data,
				uploadedPaths: 3,
				uploadedBytes: 1_502_048,
				uploads: [
					{ storePath: libraryBuiltPath, uploadedBytes: 2048 },
					{ storePath: floatingBuiltPath, uploadedBytes: 1_200_000 },
					{ storePath: floatingDevelopmentPath, uploadedBytes: 300_000 }
				],
				pathReferences: [
					appPath,
					libraryBuiltPath,
					floatingBuiltPath,
					floatingDevelopmentPath
				].map((storePath) => ({ storePath, references: [] }))
			}
		};
		expect(
			await summarise([], {
				shouldIncludeRootExpiry: true,
				shouldIncludeLog: false,
				buildSummary: summary,
				hasRootUploads: false
			})
		).toStrictEqual({
			summary: [
				{
					path: jobSummaryFile,
					text: cohortSummaryText(
						[
							String.raw`| .#packages.x86\_64-linux.app | github:owner/repo/main/app | Already served | 0 | 0 B | 2026-10-16T10:00:00.000Z |`,
							String.raw`| .#packages.x86\_64-linux.lib | github:owner/repo/main/lib | Built | 1 | 2.05 kB | 2026-10-16T10:00:00.000Z |`,
							String.raw`| .#packages.x86\_64-linux.floating | github:owner/repo/main/floating | Built | 2 | 1.5 MB | 2026-10-16T10:00:00.000Z |`
						],
						'3 paths, 1.5 MB'
					)
				}
			]
		});
	});

	it('lists each diverged path once with both NAR hashes', async () => {
		const localNarHash = NixSha256Hash.fromDigest(
			Buffer.alloc(32, 0xaa)
		).toString();
		const cacheNarHash = NixSha256Hash.fromDigest(
			Buffer.alloc(32, 0xbb)
		).toString();
		const diverged = [floatingBuiltPath, libraryBuiltPath].map((storePath) => ({
			storePath,
			localNarHash,
			cacheNarHash
		}));

		expect(
			await summarise([], {
				shouldIncludeRootExpiry: false,
				shouldIncludeLog: false,
				divergenceSummary: {
					kind: 'divergence-summary',
					data: { diverged: [...diverged, ...diverged] }
				}
			})
		).toStrictEqual({
			summary: [
				{
					path: jobSummaryFile,
					text: cohortSummaryText(
						[
							String.raw`| .#packages.x86\_64-linux.app | github:owner/repo/main/app | Already served | 0 | 0 B | 7d after this run |`,
							String.raw`| .#packages.x86\_64-linux.lib | github:owner/repo/main/lib | Built | 1 | 2.05 kB | 7d after this run |`,
							String.raw`| .#packages.x86\_64-linux.floating | github:owner/repo/main/floating | Built | 2 | 1.5 MB | 7d after this run |`
						],
						'1,968 paths',
						[floatingBuiltPath, libraryBuiltPath].map(
							(storePath) =>
								`| Kept the cache's copy | ${path.basename(storePath)} (local ${localNarHash}, cache ${cacheNarHash}) |`
						)
					)
				}
			]
		});
	});

	it('passes --fail-on-divergence to a CLI that supports it', async () => {
		const run = await summarise([], {
			shouldIncludeRootExpiry: false,
			shouldIncludeLog: false,
			failOnDivergence: { cliOptions: new Set(['--fail-on-divergence']) }
		});

		expect(
			run.buildPushArguments?.map((arguments_) =>
				arguments_.filter((argument) => argument === '--fail-on-divergence')
			)
		).toStrictEqual([['--fail-on-divergence']]);
	});

	it('refuses fail-on-divergence before building with a CLI that lacks the option', async () => {
		let error: unknown;

		try {
			await summarise([], {
				shouldIncludeRootExpiry: false,
				shouldIncludeLog: false,
				failOnDivergence: { cliOptions: new Set() }
			});
		} catch (error_) {
			error = error_;
		}

		expect(
			error instanceof FailOnDivergenceUnsupportedError
				? { name: error.name, minimumTag: error.minimumTag }
				: error
		).toStrictEqual({
			name: 'FailOnDivergenceUnsupportedError',
			minimumTag: 'v0.0.50'
		});
	});

	it('reports expiry returned by the root update', async () => {
		expect(
			await summarise([], { shouldIncludeRootExpiry: true })
		).toStrictEqual({
			summary: [
				{
					path: jobSummaryFile,
					text: cohortSummaryText([
						String.raw`| .#packages.x86\_64-linux.app | github:owner/repo/main/app | Already served | 0 | 0 B | 2026-10-16T10:00:00.000Z |`,
						String.raw`| .#packages.x86\_64-linux.lib | github:owner/repo/main/lib | Built | 1 | 2.05 kB | 2026-10-16T10:00:00.000Z |`,
						String.raw`| .#packages.x86\_64-linux.floating | github:owner/repo/main/floating | Built | 2 | 1.5 MB | 2026-10-16T10:00:00.000Z |`
					])
				}
			]
		});
	});

	it.each([
		{
			name: 'each target of a successful cohort',
			failedTargets: [],
			rows: [
				String.raw`| .#packages.x86\_64-linux.app | github:owner/repo/main/app | Already served | 0 | 0 B | 7d after this run |`,
				String.raw`| .#packages.x86\_64-linux.lib | github:owner/repo/main/lib | Built | 1 | 2.05 kB | 7d after this run |`,
				String.raw`| .#packages.x86\_64-linux.floating | github:owner/repo/main/floating | Built | 2 | 1.5 MB | 7d after this run |`
			]
		},
		{
			name: 'a failed best-effort target with the targets that survived',
			failedTargets: [libraryQueryInstallable],
			rows: [
				String.raw`| .#packages.x86\_64-linux.app | github:owner/repo/main/app | Already served | 0 | 0 B | 7d after this run |`,
				String.raw`| .#packages.x86\_64-linux.lib | github:owner/repo/main/lib | Failed | - | - | Not set |`,
				String.raw`| .#packages.x86\_64-linux.floating | github:owner/repo/main/floating | Built | 2 | 1.5 MB | 7d after this run |`
			]
		}
	])('writes one row for $name', async ({ failedTargets, rows }) => {
		expect(await summarise(failedTargets)).toStrictEqual({
			summary: [{ path: jobSummaryFile, text: cohortSummaryText(rows) }]
		});
	});
});

describe('the base cache of a cohort', () => {
	const url = 'https://cache.example.test/t/acme';

	it.each([
		{
			name: 'in another tenant',
			options: { baseCache: 'https://cache.example.test/t/other' }
		},
		{
			name: 'equal to the destination',
			options: { baseCache: `${url}/cache/pr-1` }
		},
		{
			name: 'combined with a reuse view',
			options: { baseCache: url, reuseView: 'prs' }
		}
	])('rejects a base cache $name', ({ options }) => {
		expect(() =>
			resolveBuildCohortInputs(
				{ ...baseOptions(), cache: 'pr-1', publish: 'built', ...options },
				{ RUNNER_TEMP: '/tmp' }
			)
		).toThrow(BaseCacheInvalidError);
	});

	it.each([
		{ publish: 'none', baseCache: undefined },
		{ publish: 'outputs', baseCache: url },
		{ publish: 'built', baseCache: url },
		{ publish: 'closure', baseCache: undefined }
	])(
		'uses the base cache $baseCache with publish=$publish',
		({ publish, baseCache }) => {
			expect(
				resolveBuildCohortInputs(
					{ ...baseOptions(), cache: 'pr-1', publish, baseCache: url },
					{ RUNNER_TEMP: '/tmp' }
				).baseCache
			).toBe(baseCache);
		}
	);
});

it('passes a cache reference source to the availability reprobe with its own credential', () => {
	const url = 'https://cache.example.test/t/acme';
	const environment = {
		RUNNER_TEMP: '/tmp',
		GITHUB_OUTPUT: '/tmp/output',
		VIEW_ACCESS_KEY: viewAccessKey
	};
	const inputs = resolveBuildCohortInputs(
		{ ...baseOptions(), referenceSource: url },
		environment
	);
	expect(planReprobeInvocation(inputs, '/tmp/targets.json')).toStrictEqual({
		arguments: [
			'--no-colour',
			'plan',
			'reprobe',
			url,
			'--targets-file',
			'/tmp/targets.json',
			'--reference-source',
			url
		],
		environment: { CUPBOARD_VIEW_ACCESS_KEY: viewAccessKey }
	});
});

function plannedMainPush(
	index: number,
	referenceSource: string
): PlannedCohortPush {
	const referencePaths = referenceSource === '' ? [] : [appPath];

	return {
		kind: 'main',
		index,
		group: {
			root: `github:owner/repo/main/${String(index)}`,
			paths: [appPath],
			referencePaths,
			complete: true
		},
		localPaths: referenceSource === '' ? [appPath] : [],
		hasIntermediates: false,
		referencePaths,
		referenceSource,
		manifest: [],
		receipt: 'full',
		sources: new Map()
	};
}

describe('assertRootTargetLimits', () => {
	it('refuses a root with more targets than one root update accepts', () => {
		const paths = Array.from(
			{ length: rootSetMaxTargets + 1 },
			(_, index) =>
				`/nix/store/${String(index).padStart(32, '0')}-target-${String(index)}`
		);
		const oversized: PlannedCohortPush = {
			kind: 'main',
			index: 1,
			hasIntermediates: false,
			referencePaths: [],
			referenceSource: '',
			manifest: [],
			receipt: 'full',
			sources: new Map(),
			group: {
				root: 'github:owner/repo/main/checks',
				paths,
				referencePaths: [],
				complete: true
			},
			localPaths: paths
		};
		let failure: unknown;

		try {
			assertRootTargetLimits(
				mergedCohortPushes([plannedMainPush(0, ''), oversized])
			);
		} catch (error) {
			failure = error;
		}

		expect(failure).toBeInstanceOf(PublishRootTargetLimitError);
		expect(
			failure instanceof PublishRootTargetLimitError
				? {
						identifier: failure.identifier,
						count: failure.count,
						limit: failure.limit
					}
				: undefined
		).toStrictEqual({
			identifier: 'github:owner/repo/main/checks',
			count: rootSetMaxTargets + 1,
			limit: rootSetMaxTargets
		});
	});
});

describe('mergedCohortPushes', () => {
	it('keeps pushes that read references from different sources apart', () => {
		const viewSource = 'https://cache.example.test/t/acme/reuse/view';
		const merged = mergedCohortPushes([
			plannedMainPush(0, ''),
			plannedMainPush(1, viewSource),
			plannedMainPush(2, '')
		]);

		expect(
			merged.map((push) => ({
				kind: push.kind,
				receipt: push.receipt,
				indices: push.pushes.map((entry) => entry.index)
			}))
		).toStrictEqual([
			{ kind: 'main', receipt: 'full', indices: [0, 2] },
			{ kind: 'main', receipt: 'full', indices: [1] }
		]);
	});
});

const summaryRootSchema = z.looseObject({
	root: z.string(),
	recordedRetention: z.unknown().optional(),
	uploads: z.unknown().optional()
});
const summaryRootsSchema = z.looseObject({
	roots: z.array(summaryRootSchema)
});

function mergedPushSummary(
	roots: readonly string[],
	uploads: { readonly paths: number; readonly bytes: number }
): ReporterResultEvent {
	return {
		kind: pushSummaryResultKind,
		data: {
			uploadedPaths: uploads.paths,
			reusedBlobs: 0,
			skipped: 0,
			uploadedBytes: uploads.bytes,
			failures: [],
			paths: [],
			roots: roots.map((name) => ({
				name,
				expired: false,
				createdAt: '2026-01-01T00:00:00.000Z',
				updatedAt: '2026-01-01T00:00:00.000Z',
				targets: []
			}))
		}
	};
}
