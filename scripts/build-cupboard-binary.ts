import { spawnSync } from 'node:child_process';
import { chmod, copyFile, mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { arch, env, platform } from 'node:process';
import { pathToFileURL } from 'node:url';

import {
	CodedError,
	genericExitCode,
	UsageError
} from '@cupboard/shared/errors';
import { build } from 'esbuild';

import { buildEmbeddedPayload } from '../packages/cli/src/deploy/artifact.ts';
import { createEsbuildBundler } from '../packages/cli/src/deploy/bundle.ts';
import { embeddedAssetKey } from '../packages/cli/src/deploy/embedded.ts';

interface Options {
	readonly outputDirectory: string;
	readonly version: string;
}

interface RunOptions {
	readonly cwd?: string;
	readonly optional?: boolean;
}

const releaseAssetSuffixes = new Map([
	['linux-x64', 'linux-x64'],
	['linux-arm64', 'linux-arm64'],
	['darwin-arm64', 'macos-arm64']
]);

const sentinelFuse = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

export const hookHelperSourcePath =
	'packages/cli/hook-helper/cupboard-hook-relay.c';
export const hookHelperBinaryName = 'cupboard-hook-relay';

export const binaryCliEntrySource = [
	"import { configureConnectionAttempts } from '@cupboard/shared/connection-attempts';",
	"import { initialiseTracing } from '@cupboard/shared/node-tracing';",
	"import { runCli } from './packages/cli/src/run.ts';",
	'configureConnectionAttempts();',
	'initialiseTracing();',
	'void (async () => {',
	'\tprocess.exitCode = await runCli();',
	'})();'
].join('\n');

export async function generateSeaPreparationBlob(
	workDirectory: string
): Promise<string> {
	const bundlePath = path.join(workDirectory, 'cupboard.cjs');
	const blobPath = path.join(workDirectory, 'cupboard.blob');
	const configurationPath = path.join(workDirectory, 'sea-config.json');
	const embeddedPayloadPath = path.join(workDirectory, embeddedAssetKey);

	await writeFile(
		configurationPath,
		JSON.stringify(
			{
				main: path.basename(bundlePath),
				output: path.basename(blobPath),
				assets: {
					[embeddedAssetKey]: path.basename(embeddedPayloadPath)
				},
				disableExperimentalSEAWarning: true,
				useCodeCache: false,
				useSnapshot: false
			},
			undefined,
			2
		)
	);

	run(
		process.execPath,
		['--experimental-sea-config', path.basename(configurationPath)],
		{ cwd: workDirectory }
	);

	return blobPath;
}

export type CommandRunner = (
	command: string,
	arguments_: readonly string[]
) => void;

/**
The CLI resolves the post-build hook helper beside its own binary. Compile
the helper there with the Nix-provided compiler or the host `cc`.
*/
export function compileHookHelper(options: {
	readonly binaryDirectory: string;
	readonly runCommand: CommandRunner;
	readonly compiler?: string;
}): string {
	const compiler = options.compiler ?? env.CC ?? 'cc';
	const outputPath = path.join(options.binaryDirectory, hookHelperBinaryName);

	options.runCommand(compiler, ['-O2', '-o', outputPath, hookHelperSourcePath]);

	return outputPath;
}

export function releaseArchiveArguments(
	assetPath: string,
	binaryDirectory: string
): string[] {
	return [
		'-czf',
		assetPath,
		'-C',
		binaryDirectory,
		'cupboard',
		hookHelperBinaryName
	];
}

class UnsupportedPlatformError extends CodedError {
	public readonly runtimePlatform: string;
	public readonly runtimeArch: string;
	constructor(runtimePlatform: string, runtimeArch: string) {
		super(`unsupported release platform: ${runtimePlatform}-${runtimeArch}`);
		this.runtimePlatform = runtimePlatform;
		this.runtimeArch = runtimeArch;
		this.name = 'UnsupportedPlatformError';
	}
}

class CommandFailedError extends CodedError {
	public readonly command: string;
	public readonly status: number | null;
	constructor(command: string, status: number | null) {
		super(`${command} failed with status ${String(status)}`);
		this.command = command;
		this.status = status;
		this.name = 'CommandFailedError';
	}
}

class UnknownArgumentError extends UsageError {
	public readonly argument: string;
	constructor(argument: string) {
		super(`unknown or incomplete argument: ${argument}`);
		this.argument = argument;
		this.name = 'UnknownArgumentError';
	}
}

class MissingOptionError extends UsageError {
	public readonly option: string;
	constructor(option: string) {
		super(`${option} is required`);
		this.option = option;
		this.name = 'MissingOptionError';
	}
}

async function main(): Promise<void> {
	try {
		await runMain();
	} catch (error: unknown) {
		if (error instanceof CodedError) {
			console.error(error.message);
			process.exitCode = error.exitCode;
		} else {
			console.error(error);
			process.exitCode = genericExitCode;
		}
	}
}

async function runMain(): Promise<void> {
	const options = parseOptions(process.argv.slice(2));
	const assetName = releaseAssetNameFor(platform, arch);

	const require = createRequire(import.meta.url);
	const postjectCliPath = require.resolve('postject/dist/cli.js');

	const outputDirectory = path.resolve(options.outputDirectory);
	const workDirectory = path.join(outputDirectory, 'work');
	const embeddedPayloadPath = path.join(workDirectory, embeddedAssetKey);
	const binaryDirectory = path.join(outputDirectory, 'package');
	const binaryPath = path.join(binaryDirectory, 'cupboard');
	const assetPath = path.join(outputDirectory, assetName);

	await mkdir(workDirectory, { recursive: true });
	await mkdir(binaryDirectory, { recursive: true });

	const payload = await buildEmbeddedPayload(
		process.cwd(),
		createEsbuildBundler()
	);
	await writeFile(embeddedPayloadPath, JSON.stringify(payload));

	await buildSea();
	compileHookHelper({ binaryDirectory, runCommand: run });
	run('tar', releaseArchiveArguments(assetPath, binaryDirectory));

	if (process.env.GITHUB_OUTPUT !== undefined) {
		await writeFile(
			process.env.GITHUB_OUTPUT,
			[
				`asset-name=${assetName}`,
				`asset-path=${assetPath}`,
				`version=${options.version}`,
				''
			].join('\n'),
			{
				flag: 'a'
			}
		);
	}

	async function buildSea(): Promise<void> {
		const bundlePath = path.join(workDirectory, 'cupboard.cjs');

		await build({
			// The single-executable runs the bundle through the bare `node` binary, so
			// the `--disable-warning` shebang in `main.ts` never applies and SEA takes no
			// node CLI flags. Silence deprecation warnings here, as `--no-deprecation`
			// would, to keep transitive dependencies' noise (such as the `punycode`
			// DEP0040 warning) out of the released binary's output, and drop the
			// `node:sqlite` experimental-feature warning the local store loads.
			banner: {
				js: [
					'process.noDeprecation = true;',
					'{',
					'  const emitWarning = process.emitWarning.bind(process);',
					'  process.emitWarning = (warning, ...rest) => {',
					'    const options = rest[0];',
					"    const type = typeof options === 'object' && options !== null ? options.type : options;",
					"    if (type === 'ExperimentalWarning' && String(warning).includes('SQLite')) return;",
					'    return emitWarning(warning, ...rest);',
					'  };',
					'}'
				].join('\n')
			},
			bundle: true,
			define: {
				CUPBOARD_VERSION: JSON.stringify(options.version)
			},
			stdin: {
				contents: binaryCliEntrySource,
				loader: 'ts',
				resolveDir: process.cwd(),
				sourcefile: 'cupboard-cjs-entry.ts'
			},
			format: 'cjs',
			outfile: bundlePath,
			platform: 'node',
			conditions: ['require'],
			sourcemap: true,
			target: 'node24'
		});

		const blobPath = await generateSeaPreparationBlob(workDirectory);
		await copyFile(process.execPath, binaryPath);
		await chmod(binaryPath, 0o755);

		if (platform === 'darwin') {
			run('codesign', ['--remove-signature', binaryPath], { optional: true });
		}

		run(process.execPath, [
			postjectCliPath,
			binaryPath,
			'NODE_SEA_BLOB',
			blobPath,
			'--sentinel-fuse',
			sentinelFuse,
			'--overwrite',
			...(platform === 'darwin' ? ['--macho-segment-name', 'NODE_SEA'] : [])
		]);

		if (platform === 'darwin') {
			run('codesign', ['--sign', '-', binaryPath]);
		}

		run(binaryPath, ['--version']);
		run(binaryPath, ['push', '--help']);
		run(binaryPath, [
			'--no-colour',
			'config',
			'https://cache.example.invalid/t/acme',
			'cupboard-1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8='
		]);
	}
}

function run(
	command: string,
	arguments_: readonly string[],
	options: RunOptions = {}
): void {
	const result = spawnSync(command, [...arguments_], {
		cwd: options.cwd,
		stdio: 'inherit'
	});

	if (result.status === 0 || options.optional === true) {
		return;
	}

	throw new CommandFailedError(command, result.status);
}

function parseOptions(arguments_: readonly string[]): Options {
	const parsed: { version?: string; outputDirectory?: string } = {};

	for (let index = 0; index < arguments_.length; index += 1) {
		const argument = arguments_[index];

		if (argument === '--') {
			continue;
		}

		const value = arguments_[index + 1];

		if (argument === '--version' && value !== undefined) {
			parsed.version = value;
			index += 1;
			continue;
		}

		if (argument === '--out-dir' && value !== undefined) {
			parsed.outputDirectory = value;
			index += 1;
			continue;
		}

		throw new UnknownArgumentError(argument ?? '');
	}

	if (parsed.version === undefined || parsed.version.trim() === '') {
		throw new MissingOptionError('--version');
	}

	if (parsed.outputDirectory === undefined || parsed.outputDirectory === '') {
		throw new MissingOptionError('--out-dir');
	}

	return {
		version: normaliseBuildVersion(parsed.version),
		outputDirectory: parsed.outputDirectory
	};
}

export function normaliseBuildVersion(version: string): string {
	return version.trim();
}

export function releaseAssetNameFor(
	runtimePlatform: string,
	runtimeArchitecture: string
): string {
	const suffix = releaseAssetSuffixes.get(
		`${runtimePlatform}-${runtimeArchitecture}`
	);

	if (suffix === undefined) {
		throw new UnsupportedPlatformError(runtimePlatform, runtimeArchitecture);
	}

	return `cupboard-${suffix}.tar.gz`;
}

if (
	process.argv[1] !== undefined &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	await main();
}
