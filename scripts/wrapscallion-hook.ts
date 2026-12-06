import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
	access,
	chmod,
	mkdir,
	readFile,
	realpath,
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
		linux: {
			interpreter: '/lib/ld-linux-aarch64.so.1',
			nixSystem: 'aarch64-linux'
		}
	},
	{
		platform: 'linux',
		architecture: 'x64',
		target: 'x86_64-unknown-linux-gnu',
		sha256: '49da8c0f6985718bb7493c7bba9ac8d57a5722c46274a741ab309d7453488580',
		linux: {
			interpreter: '/lib64/ld-linux-x86-64.so.2',
			nixSystem: 'x86_64-linux'
		}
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
	readonly linux?: LinuxRuntime;
}

/**
The properties of a dynamically linked Linux release binary that decide
whether this machine can start it. `interpreter` is the path of glibc's ELF
interpreter. `nixSystem` is the binary's Nix system, such as `x86_64-linux`,
and decides which nix-ld variable applies.
*/
export interface LinuxRuntime {
	readonly interpreter: string;
	readonly nixSystem: string;
}

/**
The file name of a wrapscallion release binary and its SHA-256 digest in
hexadecimal. A Linux binary also has `linux`.
*/
export interface ReleaseAsset {
	readonly name: string;
	readonly sha256: string;
	readonly linux?: LinuxRuntime;
}

/**
The machine-dependent operations of the hook. `cacheDirectory` is the user's
cache directory, such as `~/.cache`. `realPath` resolves every symbolic link
in a path and returns `undefined` when the file does not exist.
*/
export interface WrapscallionHost {
	readonly cacheDirectory: string;
	readonly environment: Readonly<Record<string, string | undefined>>;
	hasFile(file: string): Promise<boolean>;
	realPath(file: string): Promise<string | undefined>;
	rename(source: string, destination: string): Promise<void>;
	download(url: string): Promise<Uint8Array>;
	run(executable: string, commandArguments: readonly string[]): Promise<number>;
}

export class UnsupportedPlatformError extends CodedError {
	public readonly platform: string;
	public readonly architecture: string;
	constructor(platform: string, architecture: string) {
		super(
			`wrapscallion ${wrapscallionVersion} has no release binary for ` +
				`${platform} on ${architecture}`
		);
		this.platform = platform;
		this.architecture = architecture;
		this.name = 'UnsupportedPlatformError';
	}
}

/**
Why the machine cannot run a Linux release binary. With `missing`, the machine
has no glibc ELF interpreter. With `nixos-without-nix-ld`, the machine runs
NixOS and the interpreter path is missing or links to the stub from
`environment.stub-ld`.
*/
export type MissingInterpreterReason = 'missing' | 'nixos-without-nix-ld';

export class MissingInterpreterError extends CodedError {
	public readonly interpreter: string;
	public readonly reason: MissingInterpreterReason;
	constructor(interpreter: string, reason: MissingInterpreterReason) {
		super(
			reason === 'missing'
				? `the wrapscallion ${wrapscallionVersion} release binary needs ` +
						`glibc's ELF interpreter ${interpreter}, which this machine ` +
						'does not have.'
				: `the wrapscallion ${wrapscallionVersion} release binary needs ` +
						`glibc's ELF interpreter ${interpreter}. On this NixOS system ` +
						'that path is missing or links to the stub from ' +
						'environment.stub-ld, which cannot start the binary. Enable ' +
						'programs.nix-ld.'
		);
		this.interpreter = interpreter;
		this.reason = reason;
		this.name = 'MissingInterpreterError';
	}
}

/**
nix-ld would start a Linux release binary with a loader that does not exist.
`variable` is the environment variable that nix-ld reads. `isDefaultLoader` is
true when that variable is unset or empty, so nix-ld would use its default
loader.
*/
export class NixLdLoaderMissingError extends CodedError {
	public readonly loader: string;
	public readonly variable: string;
	public readonly isDefaultLoader: boolean;
	constructor(loader: string, variable: string, isDefaultLoader: boolean) {
		super(
			isDefaultLoader
				? `nix-ld would start the wrapscallion ${wrapscallionVersion} ` +
						`release binary with nix-ld's default loader ${loader} ` +
						`because ${variable} is unset or empty, but ${loader} does ` +
						`not exist. Set ${variable} to the path of glibc's ld.so.`
				: `nix-ld would start the wrapscallion ${wrapscallionVersion} ` +
						`release binary with the loader ${loader} from ${variable}, ` +
						`which does not exist. Set ${variable} to the path of glibc's ` +
						'ld.so.'
		);
		this.loader = loader;
		this.variable = variable;
		this.isDefaultLoader = isDefaultLoader;
		this.name = 'NixLdLoaderMissingError';
	}
}

export class DigestMismatchError extends CodedError {
	public readonly asset: string;
	public readonly expected: string;
	public readonly actual: string;
	constructor(asset: string, expected: string, actual: string) {
		super(
			`the downloaded ${asset} has SHA-256 ${actual}, but ` +
				`scripts/wrapscallion-hook.ts pins ${expected}. The file was ` +
				'not cached or run.'
		);
		this.asset = asset;
		this.expected = expected;
		this.actual = actual;
		this.name = 'DigestMismatchError';
	}
}

export class DownloadFailedError extends CodedError {
	public readonly url: string;
	public readonly status: number | undefined;
	constructor(url: string, status: number | undefined, options?: ErrorOptions) {
		super(
			status === undefined
				? `could not download ${url}`
				: `downloading ${url} returned HTTP ${String(status)}`,
			options
		);
		this.url = url;
		this.status = status;
		this.name = 'DownloadFailedError';
	}
}

export class MessagePathArgumentError extends UsageError {
	public readonly received: readonly string[];
	constructor(received: readonly string[]) {
		super(
			'expected exactly one argument, the path of the commit message file, ' +
				`but received ${String(received.length)}`
		);
		this.received = received;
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
		...(release.linux !== undefined && { linux: release.linux })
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
digest is checked against `asset` on every run. When the machine cannot start
the binary because its ELF interpreter or nix-ld's loader is missing, the hook
throws `MissingInterpreterError` or `NixLdLoaderMissingError` before it
downloads anything.
*/
export async function runWrapscallion(
	asset: ReleaseAsset,
	host: WrapscallionHost,
	messagePath: string
): Promise<number> {
	if (asset.linux !== undefined) {
		await checkInterpreter(asset.linux, host);
	}

	const executable = await installReleaseAsset(asset, host);

	return host.run(executable, [...wrapscallionArguments, messagePath]);
}

async function checkInterpreter(
	linux: LinuxRuntime,
	host: WrapscallionHost
): Promise<void> {
	if (await host.hasFile('/etc/NIXOS')) {
		return checkNixOSInterpreter(linux, host);
	}

	if (!(await host.hasFile(linux.interpreter))) {
		throw new MissingInterpreterError(linux.interpreter, 'missing');
	}
}

// By default NixOS links the interpreter path to the stub from
// environment.stub-ld, so the file exists although the binary cannot start.
// The stub is built with pkgsStatic, which cross-compiles for a static musl
// platform. nixpkgs appends the host platform's config triple to the name of a
// cross-compiled derivation, so the stub's store path is named like
// `<hash>-stub-ld-x86_64-unknown-linux-musl`. programs.nix-ld links the
// interpreter path to nix-ld's libexec/nix-ld instead, which links to its
// bin/nix-ld. Any other target, such as glibc's loader, is a working
// interpreter.
const stubLoaderName = /^[\da-z]{32}-stub-ld-[\w-]+$/;

async function checkNixOSInterpreter(
	linux: LinuxRuntime,
	host: WrapscallionHost
): Promise<void> {
	const target = await host.realPath(linux.interpreter);
	const targetName =
		target === undefined ? undefined : path.posix.basename(target);

	if (targetName === undefined || stubLoaderName.test(targetName)) {
		throw new MissingInterpreterError(
			linux.interpreter,
			'nixos-without-nix-ld'
		);
	}

	if (targetName !== 'nix-ld') {
		return;
	}

	const loader = nixLdLoader(linux.nixSystem, host.environment);

	if (!(await host.hasFile(loader.path))) {
		throw new NixLdLoaderMissingError(
			loader.path,
			loader.variable,
			loader.isDefaultLoader
		);
	}
}

interface NixLdLoader {
	readonly path: string;
	readonly variable: string;
	readonly isDefaultLoader: boolean;
}

// nix-ld's compiled-in default. Its build can replace the default, but nixpkgs
// does not.
const defaultNixLdLoader = '/run/current-system/sw/share/nix-ld/lib/ld.so';

// nix-ld prefers NIX_LD_<system> to NIX_LD whenever the first is set, even to
// an empty string. It uses its default loader when the variable that it
// prefers is unset or empty.
function nixLdLoader(
	nixSystem: string,
	environment: Readonly<Record<string, string | undefined>>
): NixLdLoader {
	const systemVariable = `NIX_LD_${nixSystem.replaceAll('-', '_')}`;
	const variable =
		environment[systemVariable] === undefined ? 'NIX_LD' : systemVariable;
	const value = environment[variable];

	if (value === undefined || value === '') {
		return { path: defaultNixLdLoader, variable, isDefaultLoader: true };
	}

	return { path: value, variable, isDefaultLoader: false };
}

async function installReleaseAsset(
	asset: ReleaseAsset,
	host: WrapscallionHost
): Promise<string> {
	const directory = path.join(host.cacheDirectory, 'cupboard', 'wrapscallion');
	const destination = path.join(directory, asset.name);

	if (await wasVerifiedAndMadeExecutable(destination, asset.sha256)) {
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
		await host.rename(temporary, destination);
	} catch (error) {
		await bestEffort(() => rm(temporary, { force: true }));

		// Windows refuses to replace an executable while it runs. When another
		// hook has installed and started a verified copy, use that copy.
		if (
			await wasVerifiedAndMadeExecutableOrFalseOnError(
				destination,
				asset.sha256
			)
		) {
			return destination;
		}

		throw error;
	}

	return destination;
}

// Makes `file` executable when it exists with the digest `expected`, and
// returns whether it did. Errors from reading the file or from chmod propagate.
async function wasVerifiedAndMadeExecutable(
	file: string,
	expected: string
): Promise<boolean> {
	const contents = await readExistingFile(file);

	if (contents === undefined || sha256(contents) !== expected) {
		return false;
	}

	await chmod(file, 0o755);

	return true;
}

// Returns false when reading the file or making it executable throws, so the
// caller rethrows its original error.
async function wasVerifiedAndMadeExecutableOrFalseOnError(
	file: string,
	expected: string
): Promise<boolean> {
	try {
		return await wasVerifiedAndMadeExecutable(file, expected);
	} catch {
		return false;
	}
}

async function readExistingFile(file: string): Promise<Uint8Array | undefined> {
	try {
		return await readFile(file);
	} catch (error) {
		if (isMissingFileError(error)) {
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
		if (isMissingFileError(error)) {
			return false;
		}

		throw error;
	}
}

async function realPath(file: string): Promise<string | undefined> {
	try {
		return await realpath(file);
	} catch (error) {
		if (isMissingFileError(error)) {
			return undefined;
		}

		throw error;
	}
}

function isMissingFileError(error: unknown): boolean {
	return error instanceof Error && 'code' in error && error.code === 'ENOENT';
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
		realPath,
		rename,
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
