import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
	access,
	chmod,
	mkdir,
	readFile,
	rename,
	rm,
	writeFile
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { bestEffort, discardResponseBody } from '@cupboard/shared/cleanup';
import {
	CodedError,
	formatErrorWithCauses,
	genericExitCode,
	UsageError
} from '@cupboard/shared/errors';

// To move to another wrapscallion release, change `wrapscallionVersion` and the
// action pin in .github/workflows/commit-messages.yml together. Copy each
// target's digest from the release's SHA256SUMS:
//
//   gh release download vX.Y.Z -R underwhelmingperformance/wrapscallion \
//     -p SHA256SUMS -O -
//
// SHA256SUMS protects the binaries only because the release is immutable, so
// check that first with `gh release view vX.Y.Z --json isImmutable`.
export const wrapscallionVersion = '0.2.2';

const releaseTargets: readonly ReleaseTarget[] = [
	{
		platform: 'darwin',
		architecture: 'arm64',
		target: 'aarch64-apple-darwin',
		sha256: '42e7985ebe1defbff580453825d16239113d4e3240fc24995c407500061ca84f'
	},
	{
		platform: 'darwin',
		architecture: 'x64',
		target: 'x86_64-apple-darwin',
		sha256: '381b8ae2dfd9531cb5c8bafe18f657d1331e670aa89b4f57078772622117069c'
	},
	{
		platform: 'linux',
		architecture: 'arm64',
		target: 'aarch64-unknown-linux-gnu',
		sha256: 'c0441cc4f503a1fb6b46b752d039fa3d5b1ca4ceef9a9e5f2b5f16e0a8a70e2b',
		interpreter: '/lib/ld-linux-aarch64.so.1'
	},
	{
		platform: 'linux',
		architecture: 'x64',
		target: 'x86_64-unknown-linux-gnu',
		sha256: '49da8c0f6985718bb7493c7bba9ac8d57a5722c46274a741ab309d7453488580',
		interpreter: '/lib64/ld-linux-x86-64.so.2'
	},
	{
		platform: 'win32',
		architecture: 'x64',
		target: 'x86_64-pc-windows-msvc.exe',
		sha256: '1b4cd87ae44acc01f71d230a8d9ffbad94357dd53d54d9527893c1ac86ee4018'
	}
];

const releaseUrl = `https://github.com/underwhelmingperformance/wrapscallion/releases/download/v${wrapscallionVersion}`;

const wrapscallionArguments = ['--output-format', 'terminal', '--edit'];

interface ReleaseTarget {
	readonly platform: NodeJS.Platform;
	readonly architecture: string;
	readonly target: string;
	readonly sha256: string;
	readonly interpreter?: string;
}

/**
The file name of a wrapscallion release binary and its SHA-256 digest in
hexadecimal. For a Linux binary, which is dynamically linked, `interpreter` is
the path of the ELF interpreter that it needs.
*/
export interface ReleaseAsset {
	readonly name: string;
	readonly sha256: string;
	readonly interpreter?: string;
}

/**
The machine-dependent operations of the hook. `cacheDirectory` is the user's
cache directory, such as `~/.cache`.
*/
export interface WrapscallionHost {
	readonly cacheDirectory: string;
	readonly environment: Readonly<Record<string, string | undefined>>;
	hasFile(file: string): Promise<boolean>;
	download(url: string): Promise<Uint8Array>;
	run(executable: string, commandArguments: readonly string[]): Promise<number>;
}

export class UnsupportedPlatformError extends CodedError {
	constructor(
		public readonly platform: string,
		public readonly architecture: string
	) {
		super(
			`wrapscallion ${wrapscallionVersion} has no release binary for ` +
				`${platform} on ${architecture}`
		);
		this.name = 'UnsupportedPlatformError';
	}
}

/**
Why the machine cannot run a Linux release binary: it has no glibc ELF
interpreter, or it runs NixOS without nix-ld.
*/
export type MissingInterpreterReason = 'missing' | 'nixos-without-nix-ld';

export class MissingInterpreterError extends CodedError {
	constructor(
		public readonly interpreter: string,
		public readonly reason: MissingInterpreterReason
	) {
		super(
			reason === 'missing'
				? `the wrapscallion ${wrapscallionVersion} release binary needs ` +
						`glibc's ELF interpreter ${interpreter}, which this machine ` +
						'does not have.'
				: `the wrapscallion ${wrapscallionVersion} release binary needs ` +
						`glibc's ELF interpreter ${interpreter}, which NixOS ` +
						'provides only through nix-ld. Enable programs.nix-ld.'
		);
		this.name = 'MissingInterpreterError';
	}
}

export class DigestMismatchError extends CodedError {
	constructor(
		public readonly asset: string,
		public readonly expected: string,
		public readonly actual: string
	) {
		super(
			`the downloaded ${asset} has SHA-256 ${actual}, but ` +
				`scripts/wrapscallion-hook.ts pins ${expected}. The file was ` +
				'not cached or run.'
		);
		this.name = 'DigestMismatchError';
	}
}

export class DownloadFailedError extends CodedError {
	constructor(
		public readonly url: string,
		public readonly status: number | undefined,
		options?: ErrorOptions
	) {
		super(
			status === undefined
				? `could not download ${url}`
				: `downloading ${url} returned HTTP ${String(status)}`,
			options
		);
		this.name = 'DownloadFailedError';
	}
}

export class MessagePathArgumentError extends UsageError {
	constructor(public readonly received: readonly string[]) {
		super(
			'expected exactly one argument, the path of the commit message file, ' +
				`but received ${String(received.length)}`
		);
		this.name = 'MessagePathArgumentError';
	}
}

/**
Returns the release asset for a Node.js platform and architecture, or throws
`UnsupportedPlatformError` when the release has no binary for them.
*/
export function selectReleaseAsset(
	platform: NodeJS.Platform,
	architecture: string
): ReleaseAsset {
	const release = releaseTargets.find(
		(candidate) =>
			candidate.platform === platform && candidate.architecture === architecture
	);

	if (release === undefined) {
		throw new UnsupportedPlatformError(platform, architecture);
	}

	return {
		name: `wrapscallion-${wrapscallionVersion}-${release.target}`,
		sha256: release.sha256,
		...(release.interpreter !== undefined && {
			interpreter: release.interpreter
		})
	};
}

/**
Returns the user's cache directory. An absolute `XDG_CACHE_HOME` takes
precedence on every platform. The XDG specification says to ignore a relative
value.
*/
export function userCacheDirectory(
	platform: NodeJS.Platform,
	environment: Readonly<Record<string, string | undefined>>,
	home: string
): string {
	const paths = platform === 'win32' ? path.win32 : path.posix;
	const xdgCacheHome = environment.XDG_CACHE_HOME;

	if (xdgCacheHome !== undefined && paths.isAbsolute(xdgCacheHome)) {
		return xdgCacheHome;
	}

	if (platform === 'win32') {
		return environment.LOCALAPPDATA ?? paths.join(home, 'AppData', 'Local');
	}

	if (platform === 'darwin') {
		return paths.join(home, 'Library', 'Caches');
	}

	return paths.join(home, '.cache');
}

/**
Runs wrapscallion on a commit message file and returns its exit status. The
binary is downloaded on first use and kept in the user's cache directory. Its
digest is checked against `asset` on every run. When the machine lacks the
binary's ELF interpreter, the hook throws `MissingInterpreterError` before it
downloads anything.
*/
export async function runWrapscallion(
	asset: ReleaseAsset,
	host: WrapscallionHost,
	messagePath: string
): Promise<number> {
	if (asset.interpreter !== undefined) {
		const reason = await missingInterpreterReason(asset.interpreter, host);

		if (reason !== undefined) {
			throw new MissingInterpreterError(asset.interpreter, reason);
		}
	}

	const executable = await installReleaseAsset(asset, host);

	return host.run(executable, [...wrapscallionArguments, messagePath]);
}

// NixOS installs a stub at the interpreter path by default, so the file
// exists although the binary cannot start. nix-ld replaces the stub and sets
// NIX_LD in every session.
async function missingInterpreterReason(
	interpreter: string,
	host: WrapscallionHost
): Promise<MissingInterpreterReason | undefined> {
	if (await host.hasFile('/etc/NIXOS')) {
		return host.environment.NIX_LD === undefined
			? 'nixos-without-nix-ld'
			: undefined;
	}

	return (await host.hasFile(interpreter)) ? undefined : 'missing';
}

async function installReleaseAsset(
	asset: ReleaseAsset,
	host: WrapscallionHost
): Promise<string> {
	const directory = path.join(host.cacheDirectory, 'cupboard', 'wrapscallion');
	const destination = path.join(directory, asset.name);
	const cached = await readExistingFile(destination);

	if (cached !== undefined && sha256(cached) === asset.sha256) {
		await chmod(destination, 0o755);

		return destination;
	}

	const bytes = await host.download(`${releaseUrl}/${asset.name}`);
	const actual = sha256(bytes);

	if (actual !== asset.sha256) {
		throw new DigestMismatchError(asset.name, asset.sha256, actual);
	}

	// Commits in other worktrees can run the hook at the same time. Write to a
	// temporary file and rename it so another hook never runs a partial file.
	await mkdir(directory, { recursive: true });
	const temporary = path.join(directory, `.${asset.name}.${randomUUID()}`);

	try {
		await writeFile(temporary, bytes, { flag: 'wx' });
		await chmod(temporary, 0o755);
		await rename(temporary, destination);
	} catch (error) {
		await bestEffort(() => rm(temporary, { force: true }));
		throw error;
	}

	return destination;
}

async function readExistingFile(file: string): Promise<Uint8Array | undefined> {
	try {
		return await readFile(file);
	} catch (error) {
		if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
			return undefined;
		}

		throw error;
	}
}

async function hasFile(file: string): Promise<boolean> {
	try {
		await access(file);

		return true;
	} catch (error) {
		if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
			return false;
		}

		throw error;
	}
}

function sha256(bytes: Uint8Array): string {
	return createHash('sha256').update(bytes).digest('hex');
}

async function download(url: string): Promise<Uint8Array> {
	let response: Response;

	try {
		response = await fetch(url);
	} catch (error) {
		throw new DownloadFailedError(url, undefined, { cause: error });
	}

	if (!response.ok) {
		await discardResponseBody(response);
		throw new DownloadFailedError(url, response.status);
	}

	return new Uint8Array(await response.arrayBuffer());
}

function run(
	executable: string,
	commandArguments: readonly string[]
): Promise<number> {
	return new Promise((resolve, reject) => {
		const child = spawn(executable, commandArguments, { stdio: 'inherit' });

		child.on('error', reject);
		child.on('close', (status) => {
			resolve(status ?? genericExitCode);
		});
	});
}

async function runMain(commandArguments: readonly string[]): Promise<number> {
	const [messagePath, ...rest] = commandArguments;

	if (messagePath === undefined || rest.length > 0) {
		throw new MessagePathArgumentError(commandArguments);
	}

	const host: WrapscallionHost = {
		cacheDirectory: userCacheDirectory(
			process.platform,
			process.env,
			os.homedir()
		),
		environment: process.env,
		hasFile,
		download,
		run
	};

	return runWrapscallion(
		selectReleaseAsset(process.platform, process.arch),
		host,
		messagePath
	);
}

async function main(): Promise<void> {
	try {
		process.exitCode = await runMain(process.argv.slice(2));
	} catch (error: unknown) {
		console.error(`wrapscallion hook: ${formatErrorWithCauses(error)}`);
		process.exitCode =
			error instanceof CodedError ? error.exitCode : genericExitCode;
	}
}

if (
	process.argv[1] !== undefined &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	await main();
}
