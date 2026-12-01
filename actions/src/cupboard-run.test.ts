import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
	buildInputsDocumentVersion,
	cohortRootsVersion,
	dependencyGraphDocumentVersion,
	publishPlanVersion
} from '@cupboard/protocol/publish-plan';
import {
	charactersRead,
	unsafeRegularExpressions
} from '@cupboard/shared/scan-cost.test-support';
import { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { waitForFile } from '../../tests/support/filesystem.ts';

import {
	destinationAccessKey,
	viewAccessKey
} from './access-key.test-support.ts';
import {
	accessKeyInvocation,
	assertCliVersion,
	cliVersionCheck,
	commandOptionsFromHelp,
	cupboardDebugArguments,
	detectCacheSelectionSyntax,
	inspectDocumentVersions,
	resolveAccessKey,
	runAfterVersionCheck,
	runCupboard,
	withoutAccessKey
} from './cupboard-run.ts';
import {
	AccessKeyInvalidError,
	CliVersionError,
	CommandFailedError,
	CupboardReportedError,
	IntelMacOsUnsupportedError,
	MissingInputError
} from './errors.ts';

const credentialVariables = ['CUPBOARD_ACCESS_KEY', 'CUPBOARD_VIEW_ACCESS_KEY'];

interface FakeCupboardOptions {
	readonly results: readonly object[];
	readonly legacyEvents?: readonly object[];
	readonly exitCode: number;
	readonly writeResultFile?: boolean;
	readonly captureArgvFile?: string;
	readonly captureEnvironmentFile?: string;
	readonly holdOpen?: boolean;
	readonly supportsResultFile?: boolean;
	readonly pushHelp?: string;
	readonly attachHelp?: string;
	readonly rootHelp?: string;
	readonly logFileProbe?: { readonly status: number; readonly output: string };
}

async function fakeCupboard(options: FakeCupboardOptions): Promise<string> {
	const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-fake-'));
	const scriptPath = path.join(directory, 'cupboard.cjs');
	const payload = options.results
		.map((result) => `${JSON.stringify(result)}\n`)
		.join('');
	const legacyEvents =
		options.legacyEvents ??
		options.results.map((result) => ({ event: 'result', ...result }));
	const legacyPayload = legacyEvents
		.map((event) => `${JSON.stringify(event)}\n`)
		.join('');
	const captureFile = options.captureArgvFile ?? '';
	const shouldWrite = options.writeResultFile !== false;
	const body = [
		'#!/usr/bin/env node',
		"const fs = require('node:fs');",
		'const argv = process.argv.slice(2);',
		"if (argv.at(-1) === '--log-file') {",
		`  process.stderr.write(${JSON.stringify(options.logFileProbe?.output ?? JSON.stringify({ event: 'error', name: 'CommanderError', code: 'commander.unknownOption', message: "error: unknown option '--log-file'" }))});`,
		`  process.exit(${String(options.logFileProbe?.status ?? 2)});`,
		'}',
		`if (${JSON.stringify(options.captureEnvironmentFile ?? '')}) { fs.writeFileSync(${JSON.stringify(options.captureEnvironmentFile ?? '')}, JSON.stringify({deferred: process.env.CUPBOARD_DEFER_ERROR_ANNOTATIONS ?? '', credentials: Object.fromEntries(${JSON.stringify(credentialVariables)}.filter((name) => name in process.env).map((name) => [name, process.env[name]]))})); }`,
		"if (argv.includes('--help')) {",
		`  if (argv[0] === '--help' && ${JSON.stringify(options.rootHelp ?? '')} !== '') { process.stdout.write(${JSON.stringify(options.rootHelp ?? '')}); process.exit(0); }`,
		`  if (argv[0] === 'push' && ${JSON.stringify(options.pushHelp ?? '')} !== '') { process.stdout.write(${JSON.stringify(options.pushHelp ?? '')}); process.exit(0); }`,
		`  if (argv[0] === 'attest' && argv[1] === 'attach' && ${JSON.stringify(options.attachHelp ?? '')} !== '') { process.stdout.write(${JSON.stringify(options.attachHelp ?? '')}); process.exit(0); }`,
		`  process.stdout.write(${JSON.stringify(options.supportsResultFile === false ? 'Usage: cupboard' : '  --result-file <path>')});`,
		'  process.exit(0);',
		'}',
		`const captureFile = ${JSON.stringify(captureFile)};`,
		'if (captureFile) { fs.writeFileSync(captureFile, JSON.stringify(argv)); }',
		"const resultFileIndex = argv.indexOf('--result-file');",
		'const resultFile = resultFileIndex === -1 ? undefined : argv[resultFileIndex + 1];',
		`const payload = ${JSON.stringify(payload)};`,
		`if (${JSON.stringify(shouldWrite)} && resultFile) {`,
		'  fs.appendFileSync(resultFile, payload);',
		'} else if (!resultFile) {',
		`  process.stderr.write(${JSON.stringify(legacyPayload)});`,
		'}',
		options.holdOpen
			? "require('node:net').createServer().listen(0, '127.0.0.1');"
			: `process.exit(${String(options.exitCode)});`,
		''
	].join('\n');

	await writeFile(scriptPath, body, { mode: 0o755 });

	return scriptPath;
}

async function executable(body: string): Promise<string> {
	const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-versions-'));
	const file = path.join(directory, 'cupboard');

	await writeFile(file, body, { mode: 0o755 });

	return file;
}

describe('inspectDocumentVersions', () => {
	it('reads the versions that the CLI prints', async () => {
		const cli = path.resolve(
			import.meta.dirname,
			'../../packages/cli/src/main.ts'
		);
		const binary = await executable(
			`#!/bin/sh\nexec node --experimental-transform-types --disable-warning=ExperimentalWarning ${JSON.stringify(cli)} "$@"\n`
		);

		expect(await inspectDocumentVersions(binary)).toStrictEqual({
			publishPlan: publishPlanVersion,
			cohortRoots: cohortRootsVersion,
			buildInputs: buildInputsDocumentVersion,
			dependencyGraph: dependencyGraphDocumentVersion
		});
	});

	it.each([
		{
			name: 'a release without the command',
			body: '#!/bin/sh\necho "error: unknown command \'document-versions\'" >&2\nexit 1\n',
			error: CommandFailedError
		},
		{
			name: 'output that is not the versions document',
			body: '#!/bin/sh\necho notice\necho \'{"publishPlan":2}\'\n',
			error: SyntaxError
		}
	])('refuses $name', async ({ body, error }) => {
		await expect(
			inspectDocumentVersions(await executable(body))
		).rejects.toBeInstanceOf(error);
	});
});

describe('commandOptionsFromHelp', () => {
	it.each([
		{
			flags: '--bundles-file, --attestations-file <path>',
			options: ['--bundles-file', '--attestations-file', '--help']
		},
		{
			flags: '--bundle, --attestation <bundle>',
			options: ['--bundle', '--attestation', '--help']
		},
		{
			flags: '--primary, --alias [value]',
			options: ['--primary', '--alias', '--help']
		},
		{
			flags: '--primary, --alias',
			options: ['--primary', '--alias', '--help']
		}
	])('collects both long aliases from $flags', ({ flags, options }) => {
		const command = new Command('cupboard').option(
			flags,
			'accepts a value; see --unsupported for other commands'
		);

		expect([
			...commandOptionsFromHelp(command.helpInformation())
		]).toStrictEqual(options);
	});

	it('collects the long options that commander lists, however they are flagged', () => {
		const help = [
			'Usage: cupboard push [options] <url> [paths...]',
			'',
			'Options:',
			'  --cache <name>            push to a named cache rather than the default',
			'  --ttl <duration>          expire the root after this duration',
			'  --permanent               retain the target root or pins permanently',
			'  --no-retain               push without a retention root',
			'  -h, --help                display help for command',
			''
		].join('\n');

		expect([...commandOptionsFromHelp(help)]).toStrictEqual([
			'--cache',
			'--ttl',
			'--permanent',
			'--no-retain',
			'--help'
		]);
	});

	const lineSeparator = String.fromCodePoint(0x20_28);
	const paragraphSeparator = String.fromCodePoint(0x20_29);

	it.each([
		['an indented option', '  --cache <name>  push', ['--cache']],
		['a tab-indented option', '\t--cache', ['--cache']],
		['an indented option on a later line', 'Options:\n  --cache', ['--cache']],
		['an option after a carriage return', 'Options:\r  --cache', ['--cache']],
		['an option after a CRLF', 'Options:\r\n  --cache\r\n', ['--cache']],
		['an option after blank lines', 'Options:\n\n   \n  --cache', ['--cache']],
		['a short flag and a long alias', '  -h, --help  show help', ['--help']],
		['two long aliases', '  --a, --b <x>', ['--a', '--b']],
		[
			'options on several lines',
			'  --a, --b\n  --c\n  -d, --e',
			['--a', '--b', '--c', '--e']
		],
		['an option with a dash run', '  ---x', ['---x']],
		['an alias without a space', '  --a,--b', ['--a']],
		['an option without indentation', '--cache', []],
		['an option on the first line with indentation', ' --cache', ['--cache']],
		['an option after text on the same line', 'Usage: --cache', []],
		['an option after other text and spaces', 'x  --cache', []],
		['a short flag without a space', '  -h,--help', []],
		['a long short flag', '  -ab, --help', []],
		['a single dash', '  -cache', []],
		['no options', 'Usage: cupboard\n\nOptions:\n', []],
		[
			'an indented option after a line separator',
			`x${lineSeparator}  --cache`,
			['--cache']
		],
		[
			'an indented option after a paragraph separator',
			`x${paragraphSeparator}  --cache`,
			['--cache']
		],
		[
			'an option directly after a line separator',
			`x${lineSeparator}--cache`,
			[]
		],
		['blank lines before text', '\n\n\nx', []],
		['blank lines before an option', '\n\n\n--cache', ['--cache']],
		['blank lines after text, before an option', 'x\n\n\n--cache', ['--cache']],
		['indentation before text', '      x', []],
		['spaces after text, before an option', 'x      --cache', []]
	])('collects %s', (_name, help, expected) => {
		expect([...commandOptionsFromHelp(help)]).toStrictEqual(expected);
	});

	it('executes only regular expressions that recheck proves safe', async () => {
		const unsafe = await unsafeRegularExpressions(() => {
			commandOptionsFromHelp('Usage: x\n\n  -h, --help, --more  show help\n');
		});

		expect(unsafe).toStrictEqual([]);
	});

	it.each([
		['blank lines before text', '\n', 'x'],
		['blank lines before an option', '\n', '--cache'],
		['spaces after text', ' ', '--cache'],
		['indentation before text', '  ', 'x'],
		['indented options', '  --cache\n', '']
	])(
		'reads each character of %s a bounded number of times',
		(_name, unit, suffix) => {
			const readsPerCharacter = [1000, 4000].map((length) => {
				const help = `x${unit.repeat(length / unit.length)}${suffix}`;

				return charactersRead(() => commandOptionsFromHelp(help)) / help.length;
			});

			expect(Math.max(...readsPerCharacter)).toBeLessThanOrEqual(3);
		}
	);
});

describe('detectCacheSelectionSyntax', () => {
	it('recognises the released CLI flag and the current CLI URL', async () => {
		const released = await fakeCupboard({
			results: [],
			exitCode: 0,
			pushHelp:
				'Usage: cupboard push [options] <url> [paths...]\n\nOptions:\n  --cache <name>  push to a named cache rather than the default\n',
			attachHelp:
				'Usage: cupboard attest attach [options] <url> <paths...>\n\nOptions:\n  --cache <name>  attach on a named cache rather than the default\n'
		});
		const current = await fakeCupboard({
			results: [],
			exitCode: 0,
			pushHelp:
				'Usage: cupboard push [options] <url> [paths...]\n\nOptions:\n  --github-oidc  authenticate with GitHub OIDC\n',
			attachHelp:
				'Usage: cupboard attest attach [options] <url> <paths...>\n\nOptions:\n  --github-oidc  authenticate with GitHub OIDC\n'
		});

		expect({
			released: [
				await detectCacheSelectionSyntax(released, ['push']),
				await detectCacheSelectionSyntax(released, ['attest', 'attach'])
			],
			current: [
				await detectCacheSelectionSyntax(current, ['push']),
				await detectCacheSelectionSyntax(current, ['attest', 'attach'])
			]
		}).toStrictEqual({ released: ['flag', 'flag'], current: ['url', 'url'] });
	});

	it('rejects help output that does not describe the requested command', async () => {
		const binary = await fakeCupboard({ results: [], exitCode: 0 });

		await expect(
			detectCacheSelectionSyntax(binary, ['push'])
		).rejects.toBeInstanceOf(CommandFailedError);
	});
});

function rootHelp(options: readonly string[]): string {
	return [
		'Usage: cupboard [options] [command]',
		'',
		'Options:',
		...options.map((option) => `  ${option}  a global option`),
		''
	].join('\n');
}

const currentRootHelp = rootHelp([
	'--output-mode <mode>',
	'--debug',
	'--result-file <path>'
]);
const releasedRootHelp = rootHelp([
	'--output-mode <mode>',
	'--result-file <path>'
]);

describe('cupboardDebugArguments', () => {
	it('refuses an x86_64 macOS host before running the supplied executable', async () => {
		const temporary = await runnerTemporary();
		const captureArgvFile = path.join(temporary, 'executed.json');
		const binary = await fakeCupboard({
			results: [],
			exitCode: 0,
			captureArgvFile
		});

		await expect(
			cupboardDebugArguments(
				binary,
				{ RUNNER_DEBUG: '1' },
				{
					host: {
						platform: 'darwin',
						architecture: 'x64'
					}
				}
			)
		).rejects.toBeInstanceOf(IntelMacOsUnsupportedError);
		await expect(readFile(captureArgvFile, 'utf8')).rejects.toMatchObject({
			code: 'ENOENT'
		});
	});

	it.each([
		{
			supported: true,
			code: 'commander.optionMissingArgument',
			message: 'The parser wording can change.'
		},
		{
			supported: true,
			code: 'commander.optionMissingArgument',
			message: undefined
		},
		{
			supported: false,
			code: 'commander.unknownOption',
			message: "error: option '--log-file <path>' argument missing"
		},
		{
			supported: false,
			code: undefined,
			message: "error: option '--log-file <path>' argument missing"
		}
	])(
		'probes the parser for log file support ($supported)',
		async ({ supported, code, message }) => {
			const temporary = await runnerTemporary();
			const captureArgvFile = path.join(temporary, 'executed.json');
			const binary = await fakeCupboard({
				results: [],
				exitCode: 0,
				captureArgvFile,
				logFileProbe: {
					status: 2,
					output: JSON.stringify({
						event: 'error',
						name: 'CommanderError',
						code,
						message
					})
				}
			});
			const arguments_ = await cupboardDebugArguments(binary, {
				CUPBOARD_LOG_DIRECTORY: temporary
			});

			expect({
				option: arguments_[0],
				directory:
					arguments_[1] === undefined ? undefined : path.dirname(arguments_[1])
			}).toStrictEqual({
				option: supported ? '--log-file' : undefined,
				directory: supported ? temporary : undefined
			});
			await expect(readFile(captureArgvFile, 'utf8')).rejects.toMatchObject({
				code: 'ENOENT'
			});
		}
	);

	it.each([
		{ status: 0, output: '' },
		{
			status: 0,
			output: JSON.stringify({
				event: 'error',
				name: 'CommanderError',
				code: 'commander.optionMissingArgument'
			})
		},
		{ status: 1, output: 'failed to start' },
		{ status: 1, output: "error: unknown option '--output-mode'\n" },
		{ status: 2, output: 'invalid JSON' },
		{
			status: 2,
			output: JSON.stringify({
				event: 'error',
				name: 'CommanderError',
				code: 'commander.unknownOption',
				message: "error: unknown option '--output-mode'"
			})
		},
		{
			status: 2,
			output: JSON.stringify({
				event: 'error',
				name: 'Error',
				code: 'commander.optionMissingArgument',
				message: "error: unknown option '--log-file'"
			})
		},
		{
			status: 2,
			output: JSON.stringify({
				event: 'error',
				name: 'CommanderError',
				message: 'unrelated usage error'
			})
		}
	])(
		'skips log files for an unrecognised parser response: $status $output',
		async (logFileProbe) => {
			const binary = await fakeCupboard({
				results: [],
				exitCode: 0,
				logFileProbe
			});

			expect(
				await cupboardDebugArguments(binary, {
					CUPBOARD_LOG_DIRECTORY: await runnerTemporary()
				})
			).toStrictEqual([]);
		}
	);

	it.each([
		{
			cli: 'a CLI that lists --debug',
			help: currentRootHelp,
			expected: ['--debug']
		},
		{
			cli: 'a CLI released before --debug',
			help: releasedRootHelp,
			expected: []
		}
	])(
		'returns the supported debug arguments for $cli in a debug re-run',
		async ({ help, expected }) => {
			const binary = await fakeCupboard({
				results: [],
				exitCode: 0,
				rootHelp: help
			});

			expect(
				await cupboardDebugArguments(binary, { RUNNER_DEBUG: '1' })
			).toStrictEqual(expected);
		}
	);

	it.each([undefined, '', '0', 'true'])(
		'returns no debug argument without inspecting CLI help when RUNNER_DEBUG is %j',
		async (runnerDebug) => {
			const binary = path.join(tmpdir(), 'cupboard-missing', 'cupboard');

			expect(
				await cupboardDebugArguments(
					binary,
					runnerDebug === undefined ? {} : { RUNNER_DEBUG: runnerDebug }
				)
			).toStrictEqual([]);
		}
	);

	it('rejects root help that does not describe the CLI', async () => {
		const binary = await fakeCupboard({ results: [], exitCode: 0 });

		await expect(
			cupboardDebugArguments(binary, { RUNNER_DEBUG: '1' })
		).rejects.toBeInstanceOf(CommandFailedError);
	});
});

async function runnerTemporary(): Promise<string> {
	return mkdtemp(path.join(tmpdir(), 'cupboard-runner-'));
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;

		return undefined;
	} catch (error: unknown) {
		return error;
	}
}

const summaryEvent = {
	kind: 'push-summary',
	data: { uploadedPaths: 2, reusedBlobs: 1, skipped: 0, uploadedBytes: 4096 }
};

describe('accessKeyInvocation', () => {
	it.each([
		{
			role: 'cache',
			key: destinationAccessKey,
			expected: {
				arguments: [],
				environment: { CUPBOARD_ACCESS_KEY: destinationAccessKey }
			}
		},
		{
			role: 'view',
			key: viewAccessKey,
			expected: {
				arguments: [],
				environment: { CUPBOARD_VIEW_ACCESS_KEY: viewAccessKey }
			}
		},
		{
			role: 'reference-source',
			key: viewAccessKey,
			expected: {
				arguments: [],
				environment: { CUPBOARD_VIEW_ACCESS_KEY: viewAccessKey }
			}
		},
		{
			role: 'cache',
			key: '',
			expected: { arguments: [], environment: {} }
		}
	] as const)('passes the $role key "$key"', ({ role, key, expected }) => {
		expect(accessKeyInvocation(key, role)).toStrictEqual(expected);
	});
});

describe('withoutAccessKey', () => {
	it.each([
		{ role: 'cache', environment: { CUPBOARD_ACCESS_KEY: undefined } },
		{
			role: 'reference-source',
			environment: { CUPBOARD_VIEW_ACCESS_KEY: undefined }
		}
	] as const)('removes the $role variable', ({ role, environment }) => {
		expect(withoutAccessKey(role)).toStrictEqual({
			arguments: [],
			environment
		});
	});
});

describe('resolveAccessKey', () => {
	it.each([
		{
			name: 'the input in preference to the variable',
			input: destinationAccessKey,
			environment: { CUPBOARD_ACCESS_KEY: viewAccessKey },
			expected: destinationAccessKey
		},
		{
			name: 'the variable without an input',
			input: '',
			environment: { CUPBOARD_ACCESS_KEY: viewAccessKey },
			expected: viewAccessKey
		},
		{
			name: 'no key for an empty variable',
			input: '',
			environment: { CUPBOARD_ACCESS_KEY: '' },
			expected: ''
		}
	] as const)('returns $name', ({ input, environment, expected }) => {
		expect(resolveAccessKey(input, environment, 'cache')).toBe(expected);
	});

	it('refuses an access token in the variable', () => {
		expect(() =>
			resolveAccessKey(
				'',
				{ CUPBOARD_VIEW_ACCESS_KEY: 'eyJhbGciOiJFZERTQSJ9.e30.signature' },
				'view'
			)
		).toThrow(AccessKeyInvalidError);
	});
});

describe('assertCliVersion', () => {
	it.each([
		'v0.0.56',
		'v0.1.0',
		'1.0.0',
		'0.0.0',
		'v0.0.0-ci',
		'1a2b3c4',
		'dev'
	])('accepts a CLI that reports %s', (version) => {
		expect(() => {
			assertCliVersion(version);
		}).not.toThrow();
	});

	it.each(['v0.0.55', '0.0.19'])(
		'rejects a release older than v0.0.56: %s',
		(version) => {
			let error: unknown;

			try {
				assertCliVersion(version);
			} catch (error_) {
				error = error_;
			}

			expect({
				isTyped: error instanceof CliVersionError,
				fields:
					error instanceof CliVersionError
						? {
								minimumVersion: error.minimumVersion,
								version: error.version
							}
						: undefined
			}).toStrictEqual({
				isTyped: true,
				fields: { minimumVersion: 'v0.0.56', version }
			});
		}
	);
});

describe('runAfterVersionCheck', () => {
	it.each([
		{ runs: 0, version: 'v0.0.55', expected: { inspected: [], runs: [] } },
		{
			runs: 2,
			version: 'v0.0.56',
			expected: {
				inspected: [['/opt/cupboard/cupboard', undefined]],
				runs: [['first'], ['second']]
			}
		}
	])(
		'reads the version once for $runs runs',
		async ({ runs, version, expected }) => {
			const inspectVersion = vi.fn(() => Promise.resolve(version));
			const run = vi.fn((argument: string) => Promise.resolve(argument));
			const checked = runAfterVersionCheck(
				run,
				cliVersionCheck('/opt/cupboard/cupboard', inspectVersion)
			);

			for (const argument of ['first', 'second'].slice(0, runs)) {
				await checked(argument);
			}

			expect({
				inspected: inspectVersion.mock.calls,
				runs: run.mock.calls
			}).toStrictEqual(expected);
		}
	);

	it('refuses an earlier CLI before the first run', async () => {
		const run = vi.fn(() => Promise.resolve());
		const checked = runAfterVersionCheck(
			run,
			cliVersionCheck('/opt/cupboard/cupboard', () =>
				Promise.resolve('v0.0.55')
			)
		);
		let error: unknown;

		try {
			await checked();
		} catch (error_) {
			error = error_;
		}

		expect({
			error:
				error instanceof CliVersionError
					? { minimumVersion: error.minimumVersion, version: error.version }
					: error,
			runs: run.mock.calls
		}).toStrictEqual({
			error: { minimumVersion: 'v0.0.56', version: 'v0.0.55' },
			runs: []
		});
	});
});

describe('runCupboard access-key variables', () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it.each([
		{ protocol: 'result-file', supportsResultFile: true },
		{ protocol: 'legacy stderr', supportsResultFile: false }
	])(
		'passes a job-level key for a role without one and removes a stripped one ($protocol)',
		async ({ supportsResultFile }) => {
			const temporary = await runnerTemporary();
			const captureEnvironmentFile = path.join(temporary, 'environment.json');
			const binary = await fakeCupboard({
				results: [summaryEvent],
				exitCode: 0,
				captureEnvironmentFile,
				supportsResultFile
			});

			for (const variable of credentialVariables) {
				vi.stubEnv(variable, `job-${variable}`);
			}

			await runCupboard(binary, ['plan'], {
				RUNNER_TEMP: temporary,
				...accessKeyInvocation('', 'cache').environment,
				...withoutAccessKey('view').environment
			});
			const childEnvironment = z
				.object({ credentials: z.record(z.string(), z.string()) })
				.parse(JSON.parse(await readFile(captureEnvironmentFile, 'utf8')));

			expect(childEnvironment.credentials).toStrictEqual({
				CUPBOARD_ACCESS_KEY: 'job-CUPBOARD_ACCESS_KEY'
			});
		}
	);
});

describe('runCupboard', () => {
	it('passes GitHub output and result-file arguments under RUNNER_TEMP', async () => {
		const temporary = await runnerTemporary();
		const captureArgvFile = path.join(temporary, 'argv.json');
		const binary = await fakeCupboard({
			results: [summaryEvent],
			exitCode: 0,
			captureArgvFile
		});

		const results = await runCupboard(binary, ['--no-colour', 'push', 'url'], {
			RUNNER_TEMP: temporary
		});
		const argv = z
			.array(z.string())
			.parse(JSON.parse(await readFile(captureArgvFile, 'utf8')));

		expect({
			results,
			leading: argv.slice(0, 3),
			resultFileDirectory: path.dirname(argv[3] ?? ''),
			trailing: argv.slice(4)
		}).toStrictEqual({
			results: [summaryEvent],
			leading: ['--output-mode', 'github', '--result-file'],
			resultFileDirectory: temporary,
			trailing: ['--no-colour', 'push', 'url']
		});
	});

	it('passes --debug before the other arguments in a debug re-run', async () => {
		const temporary = await runnerTemporary();
		const captureArgvFile = path.join(temporary, 'argv.json');
		const binary = await fakeCupboard({
			results: [summaryEvent],
			exitCode: 0,
			captureArgvFile,
			rootHelp: currentRootHelp
		});

		await runCupboard(binary, ['push', 'url'], {
			RUNNER_TEMP: temporary,
			RUNNER_DEBUG: '1'
		});
		const argv = z
			.array(z.string())
			.parse(JSON.parse(await readFile(captureArgvFile, 'utf8')));

		expect({
			leading: argv.slice(0, 4),
			trailing: argv.slice(5)
		}).toStrictEqual({
			leading: ['--debug', '--output-mode', 'github', '--result-file'],
			trailing: ['push', 'url']
		});
	});

	it.each([false, true])(
		'reads legacy results with diagnostic capture enabled: %s',
		async (captureLogs) => {
			const temporary = await runnerTemporary();
			const captureArgvFile = path.join(temporary, 'argv.json');
			const binary = await fakeCupboard({
				results: [summaryEvent],
				exitCode: 0,
				captureArgvFile,
				supportsResultFile: false,
				logFileProbe: { status: 1, output: 'unrecognised option\n' }
			});

			const results = await runCupboard(
				binary,
				['--no-colour', 'push', 'url'],
				{
					RUNNER_TEMP: temporary,
					...(captureLogs && { CUPBOARD_LOG_DIRECTORY: temporary })
				}
			);
			const argv = z
				.array(z.string())
				.parse(JSON.parse(await readFile(captureArgvFile, 'utf8')));

			expect({ results, argv }).toStrictEqual({
				results: [summaryEvent],
				argv: ['--output-mode', 'json', '--no-colour', 'push', 'url']
			});
		}
	);

	it('turns warnings from an older release into workflow warnings', async () => {
		const temporary = await runnerTemporary();
		const warnings: string[] = [];
		const binary = await fakeCupboard({
			results: [summaryEvent],
			legacyEvents: [
				{ event: 'warn', label: 'upload failed', value: 'abc: timeout' },
				{ event: 'result', ...summaryEvent }
			],
			exitCode: 0,
			supportsResultFile: false
		});

		const results = await runCupboard(
			binary,
			[],
			{ RUNNER_TEMP: temporary },
			{
				legacyCommands: {
					warning(message) {
						warnings.push(message);
					}
				}
			}
		);

		expect({ results, warnings }).toStrictEqual({
			results: [summaryEvent],
			warnings: ['upload failed: abc: timeout']
		});
	});

	it('surfaces the failure message reported by an older release', async () => {
		const temporary = await runnerTemporary();
		const binary = await fakeCupboard({
			results: [],
			legacyEvents: [
				{ event: 'error', name: 'Error', message: 'tenant denied the push' }
			],
			exitCode: 3,
			supportsResultFile: false
		});

		const error = await rejectionOf(
			runCupboard(binary, [], { RUNNER_TEMP: temporary })
		);

		expect(error).toBeInstanceOf(CupboardReportedError);

		if (!(error instanceof CupboardReportedError)) {
			throw error;
		}

		expect({
			wasReported: error.wasReported,
			message: error.message,
			status: error.status,
			exitCode: error.exitCode,
			results: error.results
		}).toStrictEqual({
			wasReported: false,
			message: 'tenant denied the push',
			status: 3,
			exitCode: 3,
			results: []
		});
	});

	it.each([false, true])(
		'includes recorded results and defers annotations: %s',
		async (deferErrorAnnotations) => {
			const temporary = await runnerTemporary();
			const captureEnvironmentFile = path.join(temporary, 'environment.json');
			const binary = await fakeCupboard({
				results: [summaryEvent],
				exitCode: 3,
				captureEnvironmentFile
			});

			const error = await rejectionOf(
				runCupboard(
					binary,
					[],
					{ RUNNER_TEMP: temporary },
					{ deferErrorAnnotations }
				)
			);

			expect(error).toBeInstanceOf(CupboardReportedError);

			if (!(error instanceof CupboardReportedError)) {
				throw error;
			}

			const childEnvironmentSchema = z.object({ deferred: z.string() });
			const childEnvironment = childEnvironmentSchema.parse(
				JSON.parse(await readFile(captureEnvironmentFile, 'utf8'))
			);

			expect({
				environment: childEnvironment,
				wasReported: error.wasReported,
				status: error.status,
				exitCode: error.exitCode,
				results: error.results
			}).toStrictEqual({
				environment: { deferred: deferErrorAnnotations ? '1' : '' },
				wasReported: !deferErrorAnnotations,
				status: 3,
				exitCode: 3,
				results: [summaryEvent]
			});
		}
	);

	it('reports the failed exit when the binary creates no result file', async () => {
		const temporary = await runnerTemporary();
		const binary = await fakeCupboard({
			results: [],
			exitCode: 2,
			writeResultFile: false
		});

		const error = await rejectionOf(
			runCupboard(binary, [], { RUNNER_TEMP: temporary })
		);

		expect(error).toBeInstanceOf(CupboardReportedError);

		if (!(error instanceof CupboardReportedError)) {
			throw error;
		}

		expect({
			status: error.status,
			results: error.results
		}).toStrictEqual({ status: 2, results: [] });
	});

	it('throws CommandFailedError when the binary cannot start', async () => {
		const temporary = await runnerTemporary();

		const error = await rejectionOf(
			runCupboard(path.join(temporary, 'missing-cupboard'), [], {
				RUNNER_TEMP: temporary
			})
		);

		expect(error).toBeInstanceOf(CommandFailedError);
	});

	it.each([
		{ protocol: 'result-file', supportsResultFile: true },
		{ protocol: 'legacy stderr', supportsResultFile: false }
	])(
		'aborts a running $protocol cupboard subprocess through the command signal',
		async ({ supportsResultFile }) => {
			const temporary = await runnerTemporary();
			const captureArgvFile = path.join(temporary, 'argv.json');
			const binary = await fakeCupboard({
				results: [],
				exitCode: 0,
				captureArgvFile,
				holdOpen: true,
				supportsResultFile
			});
			const controller = new AbortController();
			const running = runCupboard(
				binary,
				[],
				{ RUNNER_TEMP: temporary },
				{ signal: controller.signal }
			);

			await waitForFile(captureArgvFile);
			const reason = new Error('cancel real command');
			controller.abort(reason);

			expect(await rejectionOf(running)).toBe(reason);
		}
	);

	it('requires RUNNER_TEMP to place the result file', async () => {
		const binary = await fakeCupboard({ results: [], exitCode: 0 });

		await expect(runCupboard(binary, [], {})).rejects.toBeInstanceOf(
			MissingInputError
		);
	});
});
