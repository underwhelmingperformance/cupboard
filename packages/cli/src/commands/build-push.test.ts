import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
	defaultFileTransferSettings,
	defaultSignatureSettings,
	type NixStoreConfig
} from '@cupboard/nix';
import {
	rootNameSchema,
	storeDirectorySchema,
	storePathSchema,
	ttlSecondsSchema
} from '@cupboard/nix-store/scalars';
import {
	buildReceiptV3Schema,
	derivationPathSchema
} from '@cupboard/protocol/build';
import { Command, CommanderError } from 'commander';
import { describe, expect, it, vi } from 'vitest';

import {
	cohortSequenceFailure,
	runCohortSequence
} from '../build-push/cohorts.ts';
import {
	AccessKeyWithGithubOidcError,
	BuildCommandFailedError,
	BuildPublicationFailedError,
	CacheTargetConflictError,
	CliAbortError,
	CohortInputError,
	CohortsFileInvalidError,
	InvalidAccessKeyError,
	InvalidUploadConcurrencyError,
	NoRetainConflictError,
	OidcRetentionChoiceRequiredError,
	RunRootTtlWithoutRunRootError
} from '../errors.ts';
import { BaseCacheInvalidError } from '../plan/destination-probe-errors.ts';
import { destinationAccessKey } from '../test-support.ts';

import {
	aggregateBuildReceipts,
	aggregateCohortTargets,
	betweenCohortCollector,
	createBuildPushDaemon,
	createNarArchiveForStore,
	multiCohortReceiptDocument,
	parseCohortsFile,
	registerBuildPushCommand,
	updateAggregateCohortRoot
} from './build-push.ts';

// The handler tests stop at `runBuildPush`, so they need no Nix store.
const handlerMocks = vi.hoisted(() => ({
	runBuildPush:
		vi.fn<typeof import('../build-push/build-push.ts').runBuildPush>()
}));

vi.mock('../build-push/build-push.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('../build-push/build-push.ts')>()),
	runBuildPush: handlerMocks.runBuildPush
}));

const pushClientMocks = vi.hoisted(() => ({
	options: [] as unknown[]
}));

vi.mock('../push/push-client.ts', async (importOriginal) => {
	const original =
		await importOriginal<typeof import('../push/push-client.ts')>();

	return {
		...original,
		pushClientFor: (
			...arguments_: Parameters<typeof original.pushClientFor>
		) => {
			pushClientMocks.options.push(arguments_[2]);

			return original.pushClientFor(...arguments_);
		}
	};
});

vi.mock('@cupboard/nix', async (importOriginal) => ({
	...(await importOriginal<typeof import('@cupboard/nix')>()),
	Nix: {
		open: () => ({
			storeDirectory: '/nix/store',
			unknownSettings: [],
			storePathOnDisk: (storePath: string) => storePath
		})
	}
}));

const tenantUrl = 'https://cupboard.example.workers.dev/t/acme';
const pathA = storePathSchema.parse(
	'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app'
);
const pathB = storePathSchema.parse(
	'/nix/store/1123456789abcdfghijklmnpqrsvwxyz-lib'
);
const pathC = storePathSchema.parse(
	'/nix/store/2123456789abcdfghijklmnpqrsvwxyz-docs'
);
const root = rootNameSchema.parse('main');
const ttl = ttlSecondsSchema.parse(60);
const nixConfig: NixStoreConfig = {
	storeUri: 'ssh-ng://builder@example.test',
	storeDirectory: storeDirectorySchema.parse('/nix/store'),
	stateDirectory: '/nix/var/nix',
	daemonSocketPath: '/nix/var/nix/daemon-socket/socket',
	daemonSetOptions: {},
	daemonOverrides: {},
	substitution: {
		substitute: true,
		alwaysAllowSubstitutes: false,
		fallback: false,
		substituters: []
	},
	building: { systems: ['x86_64-linux'], features: [] },
	fileTransfer: defaultFileTransferSettings,
	signatures: defaultSignatureSettings,
	unknownSettings: []
};

describe('createNarArchiveForStore', () => {
	it('reads a logical store path from its physical location', () => {
		const physicalPath =
			'/private/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app';
		const storePathOnDisk = vi.fn(() => physicalPath);
		const archive = createNarArchiveForStore({ storePathOnDisk })(pathA);

		expect({
			archivePath: archive.path,
			mappedPaths: storePathOnDisk.mock.calls
		}).toStrictEqual({
			archivePath: physicalPath,
			mappedPaths: [[pathA]]
		});
	});
});

describe('createBuildPushDaemon', () => {
	it('cancels and closes a pending store operation with the command signal', async () => {
		const controller = new AbortController();
		const reason = new Error('stop build-push');
		let closes = 0;
		const daemon = createBuildPushDaemon(nixConfig, {
			signal: controller.signal,
			connect: () =>
				Promise.resolve({
					write: () => Promise.resolve(),
					read: () => Promise.withResolvers<Uint8Array>().promise,
					close: () => {
						closes += 1;

						return Promise.resolve();
					}
				})
		});

		const query = daemon.queryValidPaths([pathA]);
		await Promise.resolve();
		controller.abort(reason);

		await expect(query).rejects.toBe(reason);
		expect(closes).toBe(1);
	});
});

describe('aggregateCohortTargets', () => {
	it('unions successful cohort targets in stable order', () => {
		expect(
			aggregateCohortTargets([
				[pathB, pathA],
				[pathC, pathA]
			])
		).toStrictEqual([pathA, pathB, pathC]);
	});

	it('replaces the root once with the union after every cohort succeeds', async () => {
		const setRoot = vi.fn(() => Promise.resolve());

		await updateAggregateCohortRoot(
			{
				cohortCount: 2,
				failed: false,
				root,
				settledTargets: new Map([
					[1, [pathA]],
					[2, [pathB]]
				]),
				retention: { kind: 'duration', seconds: ttl }
			},
			setRoot
		);

		expect(setRoot.mock.calls).toStrictEqual([
			[
				root,
				{
					targets: [pathA, pathB],
					retention: { kind: 'duration', seconds: ttl }
				}
			]
		]);
	});

	it('replaces the root with no targets when every cohort settles empty', async () => {
		const setRoot = vi.fn(() => Promise.resolve());

		await updateAggregateCohortRoot(
			{
				cohortCount: 2,
				failed: false,
				root,
				settledTargets: new Map(),
				retention: { kind: 'inherit' }
			},
			setRoot
		);

		expect(setRoot.mock.calls).toStrictEqual([
			[root, { targets: [], retention: { kind: 'inherit' } }]
		]);
	});

	it('does not replace the root when any cohort failed', async () => {
		const setRoot = vi.fn(() => Promise.resolve());

		await updateAggregateCohortRoot(
			{
				cohortCount: 2,
				failed: true,
				root,
				settledTargets: new Map([
					[1, [pathA]],
					[2, [pathB]]
				]),
				retention: { kind: 'inherit' }
			},
			setRoot
		);

		expect(setRoot.mock.calls).toStrictEqual([]);
	});
});

describe('aggregateBuildReceipts', () => {
	it('keeps left-upstream selection without adding signing subjects', () => {
		expect(
			aggregateBuildReceipts([
				{ version: 3, paths: [], subjects: [], leftUpstream: [pathA] },
				{ version: 3, paths: [pathB], subjects: [] }
			])
		).toStrictEqual({
			version: 3,
			paths: [pathB],
			subjects: [],
			uploaded: [],
			failed: [],
			collected: [],
			leftUpstream: [pathA]
		});
	});

	it('preserves successful paths and exact failed targets across a sequence', () => {
		expect(
			aggregateBuildReceipts([
				{
					version: 3,
					paths: [pathA],
					subjects: [],
					childExitStatus: 0
				},
				{
					version: 3,
					paths: [pathB],
					subjects: [],
					childExitStatus: 1,
					terminalFailure: {
						kind: 'target-build',
						failedTargets: ['.#optional'],
						failedDerivations: [
							{
								target: '.#optional',
								derivation: derivationPathSchema.parse(
									'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-dependency.drv'
								)
							}
						]
					}
				}
			])
		).toStrictEqual({
			version: 3,
			paths: [pathA, pathB],
			subjects: [],
			childExitStatus: 1,
			terminalFailure: {
				kind: 'target-build',
				failedTargets: ['.#optional'],
				failedDerivations: [
					{
						target: '.#optional',
						derivation: derivationPathSchema.parse(
							'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-dependency.drv'
						)
					}
				]
			},
			uploaded: [],
			failed: [],
			collected: []
		});
	});

	it.each<{ status: 75 | 77; staleReceipt: boolean }>([
		{ status: 75, staleReceipt: false },
		{ status: 77, staleReceipt: false },
		{ status: 75, staleReceipt: true },
		{ status: 77, staleReceipt: true }
	])(
		'keeps fatal status $status after a target failure with stale receipt $staleReceipt',
		async ({ status, staleReceipt }) => {
			const targetFailure = new BuildCommandFailedError(1, undefined, 1);
			const fatalFailure = new BuildPublicationFailedError([], status);
			const failedReceipt = buildReceiptV3Schema.parse({
				version: 3,
				paths: [],
				subjects: [],
				childExitStatus: 1,
				terminalFailure: {
					kind: 'target-build',
					failedTargets: ['.#optional'],
					failedDerivations: [
						{
							target: '.#optional',
							derivation: derivationPathSchema.parse(
								'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-dependency.drv'
							)
						}
					]
				}
			});
			const sequence = await runCohortSequence(
				{
					cohorts: [1, 2, 3].map(() => ({
						kind: 'command',
						command: ['true']
					})),
					keepGoingCohorts: true
				},
				{
					runCohort: (_invocation, cohort) => {
						if (cohort === 1) {
							return Promise.reject(targetFailure);
						}
						if (cohort === 2) {
							return Promise.reject(fatalFailure);
						}
						return Promise.resolve(
							buildReceiptV3Schema.parse({
								version: 3,
								paths: [pathC],
								subjects: [],
								childExitStatus: 0
							})
						);
					},
					recoverReceipt: (_error, cohort) =>
						Promise.resolve(
							cohort === 1 || (cohort === 2 && staleReceipt)
								? failedReceipt
								: undefined
						)
				}
			);

			expect(cohortSequenceFailure(sequence.failures)?.error).toBe(
				fatalFailure
			);
			expect(aggregateBuildReceipts(sequence.receipts)).toStrictEqual({
				version: 3,
				paths: [pathC],
				subjects: [],
				childExitStatus: 1,
				terminalFailure: { kind: 'command' },
				uploaded: [],
				failed: [],
				collected: []
			});
		}
	);

	it('preserves target failure classification when every failed cohort has matching evidence', async () => {
		const failure = new BuildCommandFailedError(1, undefined, 1);
		const receipt = buildReceiptV3Schema.parse({
			version: 3,
			paths: [pathA],
			subjects: [],
			childExitStatus: 1,
			terminalFailure: { kind: 'target-build', failedTargets: ['.#optional'] }
		});
		const sequence = await runCohortSequence(
			{
				cohorts: [{ kind: 'command', command: ['false'] }],
				keepGoingCohorts: true
			},
			{
				runCohort: () => Promise.reject(failure),
				recoverReceipt: () => Promise.resolve(receipt)
			}
		);

		expect({
			failure: cohortSequenceFailure(sequence.failures),
			receipt: aggregateBuildReceipts(sequence.receipts)
		}).toStrictEqual({
			failure: { cohort: 1, error: failure, kind: 'target-build' },
			receipt: { ...receipt, uploaded: [], failed: [], collected: [] }
		});
	});

	it('keeps the public envelope unless the V3 aggregate is explicit', () => {
		const receipts = [
			{
				version: 3 as const,
				paths: [pathA],
				subjects: [],
				childExitStatus: 0
			},
			{
				version: 3 as const,
				paths: [pathB],
				subjects: [],
				childExitStatus: 0
			}
		];

		expect({
			publicDocument: multiCohortReceiptDocument(receipts, false),
			aggregateDocument: multiCohortReceiptDocument(receipts, true)
		}).toStrictEqual({
			publicDocument: { receipts },
			aggregateDocument: {
				version: 3,
				paths: [pathA, pathB],
				subjects: [],
				uploaded: [],
				failed: [],
				collected: []
			}
		});
	});
});

function silentProgram(): Command {
	const program = new Command();

	program.exitOverride();
	program.configureOutput({
		writeErr() {
			return;
		},
		writeOut() {
			return;
		}
	});
	registerBuildPushCommand(program);

	return program;
}

async function parseBuildPush(arguments_: readonly string[]): Promise<unknown> {
	try {
		await silentProgram().parseAsync(['build-push', ...arguments_], {
			from: 'user'
		});

		return { kind: 'parsed' as const };
	} catch (error: unknown) {
		return error;
	}
}

describe('registerBuildPushCommand', () => {
	it.each([
		{ arguments: [], enabled: true },
		{ arguments: ['--no-reference-dependencies'], enabled: false }
	])(
		'parses dependency reference publication delegation: $enabled',
		async ({ arguments: arguments_, enabled }) => {
			const command = silentProgram().commands.find(
				(command) => command.name() === 'build-push'
			);
			if (command === undefined) {
				throw new Error('Build-push command is missing');
			}
			const actionReferences: (boolean | undefined)[] = [];
			command.action(
				(
					_url: URL,
					_arguments: string[],
					options: { referenceDependencies?: boolean }
				) => {
					actionReferences.push(options.referenceDependencies);
				}
			);
			await command.parseAsync(
				['https://cache.example/t/acme', ...arguments_],
				{
					from: 'user'
				}
			);
			expect({
				actionReferences,
				referenceDependencies: command.opts<{
					referenceDependencies?: boolean;
				}>().referenceDependencies
			}).toStrictEqual({
				actionReferences: [enabled],
				referenceDependencies: enabled
			});
		}
	);

	it.each([
		{ arguments: [], policy: 'concede' },
		{ arguments: ['--fail-on-divergence'], policy: 'fail' }
	])(
		'passes the $policy divergence policy to the build for $arguments',
		async ({ arguments: arguments_, policy }) => {
			handlerMocks.runBuildPush.mockReset();
			handlerMocks.runBuildPush.mockResolvedValue(
				buildReceiptV3Schema.parse({ version: 3, paths: [], subjects: [] })
			);

			await silentProgram().parseAsync(
				['build-push', tenantUrl, ...arguments_, '--', 'true'],
				{ from: 'user' }
			);

			expect(
				handlerMocks.runBuildPush.mock.calls.map(
					([options]) => options.divergencePolicy
				)
			).toStrictEqual([policy]);
		}
	);

	it.each([
		{ name: 'without a build inputs file', hasFile: false },
		{ name: 'with a build inputs file', hasFile: true }
	])(
		'gives the push client the build inputs to send $name',
		async ({ hasFile }) => {
			handlerMocks.runBuildPush.mockReset();
			handlerMocks.runBuildPush.mockResolvedValue(
				buildReceiptV3Schema.parse({ version: 3, paths: [], subjects: [] })
			);
			pushClientMocks.options.length = 0;
			const directory = await mkdtemp(
				path.join(tmpdir(), 'cupboard-build-push-test-')
			);
			const buildInputsFile = path.join(directory, 'build-inputs.json');
			await writeFile(
				buildInputsFile,
				JSON.stringify({
					version: 1,
					buildInputsVersion: 1,
					paths: { [pathA]: [path.basename(pathC), path.basename(pathB)] }
				})
			);

			try {
				await silentProgram().parseAsync(
					[
						'build-push',
						tenantUrl,
						...(hasFile ? ['--build-inputs-file', buildInputsFile] : []),
						'--',
						'true'
					],
					{ from: 'user' }
				);
			} finally {
				await rm(directory, { recursive: true, force: true });
			}

			expect(
				pushClientMocks.options.map((options) =>
					typeof options === 'object' &&
					options !== null &&
					'buildInputs' in options
						? options.buildInputs
						: undefined
				)
			).toStrictEqual([
				hasFile
					? {
							version: 1,
							buildInputsVersion: 1,
							paths: {
								[pathA]: [path.basename(pathB), path.basename(pathC)]
							}
						}
					: undefined
			]);
		}
	);

	it.each([['--closure'], ['--intermediate-paths-file', 'paths.txt']])(
		'rejects publication scope combined with %s',
		async (...conflict) => {
			const result = await parseBuildPush([
				tenantUrl,
				'--publication-scope',
				'outputs',
				...conflict,
				'--cohorts-file',
				'plan.json'
			]);
			expect(result).toBeInstanceOf(CommanderError);
		}
	);

	it('rejects --closure combined with a base cache', async () => {
		const result = await parseBuildPush([
			`${tenantUrl}/cache/pr`,
			'--base-cache',
			tenantUrl,
			'--closure',
			'--',
			'nix',
			'build'
		]);

		expect(result).toMatchObject({ code: 'commander.conflictingOption' });
	});

	it('refuses a base cache that is the destination', async () => {
		const result = await parseBuildPush([
			tenantUrl,
			'--base-cache',
			tenantUrl,
			'--',
			'nix',
			'build'
		]);

		expect(result).toBeInstanceOf(BaseCacheInvalidError);
	});

	it('recognises a cache name only before the command boundary', async () => {
		const result = await parseBuildPush([
			`${tenantUrl}/cache/release`,
			'builds',
			'--',
			'nix',
			'build'
		]);

		expect(result).toBeInstanceOf(CacheTargetConflictError);
	});

	it('treats the sole positional as a cache in cohorts-file mode', async () => {
		const result = await parseBuildPush([
			`${tenantUrl}/cache/release`,
			'builds',
			'--cohorts-file',
			'plan.json'
		]);

		expect(result).toBeInstanceOf(CacheTargetConflictError);
	});

	it.each([
		{
			name: '--no-retain combined with --root',
			arguments_: [
				tenantUrl,
				'--no-retain',
				'--root',
				'main',
				'--',
				'nix',
				'build'
			],
			error: NoRetainConflictError
		},
		{
			name: '--no-retain combined with --ttl',
			arguments_: [
				tenantUrl,
				'--no-retain',
				'--ttl',
				'7d',
				'--',
				'nix',
				'build'
			],
			error: NoRetainConflictError
		},
		{
			name: '--run-root-ttl without --run-root',
			arguments_: [
				tenantUrl,
				'--root',
				'main',
				'--run-root-ttl',
				'1h',
				'--',
				'nix',
				'build'
			],
			error: RunRootTtlWithoutRunRootError
		},
		{
			name: 'a GitHub OIDC run naming neither --root nor --no-retain',
			arguments_: [tenantUrl, '--github-oidc', '--', 'nix', 'build'],
			error: OidcRetentionChoiceRequiredError
		},
		{
			name: 'a non-numeric --upload-concurrency',
			arguments_: [
				tenantUrl,
				'--upload-concurrency',
				'zero',
				'--',
				'nix',
				'build'
			],
			error: InvalidUploadConcurrencyError
		},
		{
			name: 'a missing build command',
			arguments_: [tenantUrl],
			error: CohortInputError
		},
		{
			name: 'an access key together with --github-oidc',
			arguments_: [
				tenantUrl,
				'--github-oidc',
				'--no-retain',
				'--access-key',
				destinationAccessKey,
				'--',
				'nix',
				'build'
			],
			error: AccessKeyWithGithubOidcError
		},
		{
			name: 'an access token in --access-key',
			arguments_: [
				tenantUrl,
				'--no-retain',
				'--access-key',
				'eyJhbGciOiJFZERTQSJ9.e30.signature',
				'--',
				'nix',
				'build'
			],
			error: InvalidAccessKeyError
		},
		{
			name: 'a build command combined with a cohorts file',
			arguments_: [
				tenantUrl,
				'--cohorts-file',
				'cohorts.json',
				'--',
				'nix',
				'build'
			],
			error: CohortInputError
		}
	])('rejects $name', async ({ arguments_, error }) => {
		const result = await parseBuildPush(arguments_);

		expect(result).toBeInstanceOf(error);
	});
});

describe('parseCohortsFile', () => {
	it('parses command and constructed cohorts in order', () => {
		const contents = JSON.stringify({
			cohorts: [
				{ command: ['nix', 'build', '--no-link', '.#app'] },
				{
					installables: ['.#lib'],
					dependencyBuilds: [{ path: pathA, installables: ['.#producer'] }],
					attempts: 2,
					rebuild: true,
					requireProvenance: true,
					keepGoing: true,
					maxJobs: 4
				},
				{ installables: ['.#docs'] }
			]
		});

		expect(parseCohortsFile(contents)).toStrictEqual([
			{ kind: 'command', command: ['nix', 'build', '--no-link', '.#app'] },
			{
				kind: 'constructed',
				build: {
					installables: ['.#lib'],
					dependencyBuilds: [{ path: pathA, installables: ['.#producer'] }],
					attempts: 2,
					rebuild: true,
					requireProvenance: true,
					keepGoing: true,
					maxJobs: 4
				}
			},
			{ kind: 'constructed', build: { installables: ['.#docs'] } }
		]);
	});

	it('accepts a remote-builders-only cohort with zero local build jobs', () => {
		const contents = JSON.stringify({
			cohorts: [{ installables: ['.#app'], maxJobs: 0 }]
		});

		expect(parseCohortsFile(contents)).toStrictEqual([
			{ kind: 'constructed', build: { installables: ['.#app'], maxJobs: 0 } }
		]);
	});

	it.each([
		{
			name: 'an invalid dependency path',
			contents: JSON.stringify({
				cohorts: [
					{
						installables: ['.#app'],
						dependencyBuilds: [
							{ path: 'invalid', installables: ['.#producer'] }
						]
					}
				]
			})
		},
		{
			name: 'a dependency without producers',
			contents: JSON.stringify({
				cohorts: [
					{
						installables: ['.#app'],
						dependencyBuilds: [{ path: pathA, installables: [] }]
					}
				]
			})
		},
		{ name: 'a body that is not JSON', contents: 'not json' },
		{ name: 'a body with no cohorts', contents: '{"cohorts": []}' },
		{
			name: 'a cohort with an empty command',
			contents: '{"cohorts": [{"command": []}]}'
		},
		{
			name: 'a cohort naming both forms',
			contents: '{"cohorts": [{"command": ["nix"], "installables": [".#app"]}]}'
		},
		{
			name: 'a cohort with an unknown key',
			contents: '{"cohorts": [{"installables": [".#app"], "surprise": 1}]}'
		}
	])('refuses $name', ({ contents }) => {
		let error: unknown;
		try {
			parseCohortsFile(contents);
		} catch (error_: unknown) {
			error = error_;
		}

		expect(error).toBeInstanceOf(CohortsFileInvalidError);
	});
});

describe('betweenCohortCollector', () => {
	interface CollectorRun {
		readonly commands: readonly (readonly string[])[];
		readonly warnings: readonly { label: string; value?: string }[];
	}

	async function runCollector(exitStatus: number): Promise<CollectorRun> {
		const commands: (readonly string[])[] = [];
		const warnings: { label: string; value?: string }[] = [];
		const collect = betweenCohortCollector(
			{
				warn(label, options) {
					warnings.push({ label, value: options?.value });
				}
			},
			{
				runCollector: (options) => {
					commands.push(options.command);

					return Promise.resolve({ status: exitStatus, signal: undefined });
				}
			}
		);

		await collect();

		return { commands, warnings };
	}

	it('collects with nix store gc, silently on success', async () => {
		expect(await runCollector(0)).toStrictEqual({
			commands: [['nix', 'store', 'gc']],
			warnings: []
		});
	});

	it('surfaces a failed collection as a warning and carries on', async () => {
		expect(await runCollector(5)).toStrictEqual({
			commands: [['nix', 'store', 'gc']],
			warnings: [
				{
					label: 'collection failed',
					value:
						'nix store gc exited 5; the next cohort builds with the store as it stands'
				}
			]
		});
	});

	it('continues the sequence after an ordinary failed collection', async () => {
		const events: string[] = [];
		const warnings: string[] = [];
		const collect = betweenCohortCollector(
			{
				warn(label) {
					warnings.push(label);
				}
			},
			{
				runCollector: () => {
					events.push('collect');

					return Promise.resolve({ status: 5, signal: undefined });
				}
			}
		);
		const receipt = aggregateBuildReceipts([]);

		await runCohortSequence(
			{
				cohorts: [
					{ kind: 'command', command: ['true'] },
					{ kind: 'command', command: ['true'] }
				],
				collectBetweenCohorts: true
			},
			{
				runCohort: (_invocation, cohort) => {
					events.push(`cohort:${String(cohort)}`);

					return Promise.resolve(receipt);
				},
				collect
			}
		);

		expect({ events, warnings }).toStrictEqual({
			events: ['cohort:1', 'collect', 'cohort:2'],
			warnings: ['collection failed']
		});
	});

	it.each([
		{ signal: 'SIGINT' as const, exitCode: 130 },
		{ signal: 'SIGTERM' as const, exitCode: 143 }
	])(
		'surfaces a collection killed by $signal as typed cancellation',
		async ({ signal, exitCode }) => {
			const collect = betweenCohortCollector(
				{ warn: vi.fn() },
				{
					runCollector: () => Promise.resolve({ status: undefined, signal })
				}
			);
			let error: unknown;

			try {
				await collect();
			} catch (error_: unknown) {
				error = error_;
			}

			expect({
				isTyped: error instanceof BuildCommandFailedError,
				status:
					error instanceof BuildCommandFailedError ? error.status : undefined,
				signal:
					error instanceof BuildCommandFailedError ? error.signal : undefined,
				exitCode:
					error instanceof BuildCommandFailedError ? error.exitCode : undefined
			}).toStrictEqual({
				isTyped: true,
				status: undefined,
				signal,
				exitCode
			});
		}
	);

	it.each([
		{ signal: 'SIGINT' as const, exitCode: 130 },
		{ signal: 'SIGTERM' as const, exitCode: 143 }
	])(
		'surfaces a collection that translates $signal to status $exitCode as typed cancellation',
		async ({ signal, exitCode }) => {
			const warnings: string[] = [];
			const collect = betweenCohortCollector(
				{
					warn: (label) => {
						warnings.push(label);
					}
				},
				{
					runCollector: () =>
						Promise.resolve({ status: exitCode, signal: undefined })
				}
			);
			let error: unknown;

			try {
				await collect();
			} catch (error_: unknown) {
				error = error_;
			}

			expect({ error, warnings }).toStrictEqual({
				error: new BuildCommandFailedError(exitCode, signal, exitCode),
				warnings: []
			});
		}
	);

	it.each(['before', 'after'] as const)(
		'stops on an abort $phase the collector without warning or further work',
		async (phase) => {
			const controller = new AbortController();
			const reason = new CliAbortError();
			const events: string[] = [];
			const warnings: string[] = [];

			if (phase === 'before') {
				controller.abort(reason);
			}

			const collect = betweenCohortCollector(
				{
					warn: (label) => {
						warnings.push(label);
					}
				},
				{
					signal: controller.signal,
					runCollector: () => {
						events.push('collect');

						if (phase === 'after') {
							controller.abort(reason);
						}

						return Promise.resolve({ status: 0, signal: undefined });
					}
				}
			);

			await expect(collect()).rejects.toBe(reason);
			expect({ events, warnings }).toStrictEqual({
				events: phase === 'before' ? [] : ['collect'],
				warnings: []
			});
		}
	);

	it('forwards an in-flight abort to the collector child', async () => {
		const controller = new AbortController();
		const reason = new CliAbortError();
		const started = Promise.withResolvers<undefined>();
		let receivedSignal: AbortSignal | undefined;
		const collect = betweenCohortCollector(
			{ warn: vi.fn() },
			{
				signal: controller.signal,
				runCollector: (options) => {
					const signal = options.signal;

					receivedSignal = signal;
					started.resolve(undefined);

					if (signal === undefined) {
						return Promise.resolve({ status: 0, signal: undefined });
					}

					return new Promise((resolve) => {
						signal.addEventListener(
							'abort',
							() => {
								resolve({ status: undefined, signal: 'SIGTERM' });
							},
							{ once: true }
						);
					});
				}
			}
		);
		const collecting = collect();

		await started.promise;
		expect(receivedSignal).toBe(controller.signal);
		controller.abort(reason);

		await expect(collecting).rejects.toBe(reason);
	});
});
