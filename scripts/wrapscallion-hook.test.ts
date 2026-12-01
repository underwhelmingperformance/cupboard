import { createHash } from 'node:crypto';
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	writeFile
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { withCleanup } from '@cupboard/shared/cleanup';
import { describe, expect, it } from 'vitest';

import {
	DigestMismatchError,
	MissingInterpreterError,
	type ReleaseAsset,
	runWrapscallion,
	selectReleaseAsset,
	UnsupportedPlatformError,
	userCacheDirectory,
	type WrapscallionHost,
	wrapscallionVersion
} from './wrapscallion-hook.ts';

function sha256(bytes: Uint8Array): string {
	return createHash('sha256').update(bytes).digest('hex');
}

const binary = new TextEncoder().encode('wrapscallion test binary\n');
const asset: ReleaseAsset = {
	name: 'wrapscallion-0.2.2-test',
	sha256: sha256(binary)
};
const assetUrl =
	'https://github.com/underwhelmingperformance/wrapscallion/releases/download/v0.2.2/wrapscallion-0.2.2-test';
const messagePath = '/repository/.git/COMMIT_EDITMSG';
const wrapscallionArguments = ['--output-format', 'terminal', '--edit'];
const interpreter = '/lib64/ld-linux-x86-64.so.2';
const linuxAsset: ReleaseAsset = { ...asset, interpreter };
const nixosMarker = '/etc/NIXOS';

// Windows has no POSIX permission bits to compare.
const executableMode = process.platform === 'win32' ? {} : { mode: 0o755 };

interface Run {
	readonly executable: string;
	readonly commandArguments: readonly string[];
}

function fakeHost(
	cacheDirectory: string,
	options: {
		download?: Uint8Array;
		status?: number;
		missingFiles?: readonly string[];
		environment?: Readonly<Record<string, string | undefined>>;
	} = {}
): WrapscallionHost & { downloads: string[]; runs: Run[] } {
	const downloads: string[] = [];
	const runs: Run[] = [];

	return {
		cacheDirectory,
		environment: options.environment ?? {},
		downloads,
		runs,
		hasFile: (file) =>
			Promise.resolve(!(options.missingFiles ?? []).includes(file)),
		download: (url) => {
			downloads.push(url);

			return Promise.resolve(options.download ?? binary);
		},
		run: (executable, commandArguments) => {
			runs.push({ executable, commandArguments });

			return Promise.resolve(options.status ?? 0);
		}
	};
}

interface CacheLocation {
	readonly directory: string;
	readonly folder: string;
	readonly destination: string;
}

async function withCacheDirectory(
	test: (location: CacheLocation) => Promise<void>
): Promise<void> {
	const directory = await mkdtemp(
		path.join(os.tmpdir(), 'cupboard-wrapscallion-')
	);
	const folder = path.join(directory, 'cupboard', 'wrapscallion');

	await withCleanup(
		() =>
			test({
				directory,
				folder,
				destination: path.join(folder, asset.name)
			}),
		async () => rm(directory, { recursive: true, force: true })
	);
}

async function captureError<T>(
	type: new (...parameters: never[]) => T,
	action: () => unknown
): Promise<T> {
	try {
		await action();
	} catch (error) {
		if (error instanceof type) {
			return error;
		}

		throw error;
	}

	throw new TypeError('expected the call to throw');
}

async function cachedFile(file: string): Promise<{
	contents: string;
	mode?: number;
}> {
	const status = await stat(file);
	const contents = await readFile(file, 'utf8');

	return process.platform === 'win32'
		? { contents }
		: { contents, mode: status.mode & 0o777 };
}

describe('selectReleaseAsset', () => {
	it.each([
		{
			platform: 'darwin',
			architecture: 'arm64',
			expected: {
				name: 'wrapscallion-0.2.2-aarch64-apple-darwin',
				sha256:
					'42e7985ebe1defbff580453825d16239113d4e3240fc24995c407500061ca84f'
			}
		},
		{
			platform: 'darwin',
			architecture: 'x64',
			expected: {
				name: 'wrapscallion-0.2.2-x86_64-apple-darwin',
				sha256:
					'381b8ae2dfd9531cb5c8bafe18f657d1331e670aa89b4f57078772622117069c'
			}
		},
		{
			platform: 'linux',
			architecture: 'arm64',
			expected: {
				name: 'wrapscallion-0.2.2-aarch64-unknown-linux-gnu',
				sha256:
					'c0441cc4f503a1fb6b46b752d039fa3d5b1ca4ceef9a9e5f2b5f16e0a8a70e2b',
				interpreter: '/lib/ld-linux-aarch64.so.1'
			}
		},
		{
			platform: 'linux',
			architecture: 'x64',
			expected: {
				name: 'wrapscallion-0.2.2-x86_64-unknown-linux-gnu',
				sha256:
					'49da8c0f6985718bb7493c7bba9ac8d57a5722c46274a741ab309d7453488580',
				interpreter: '/lib64/ld-linux-x86-64.so.2'
			}
		},
		{
			platform: 'win32',
			architecture: 'x64',
			expected: {
				name: 'wrapscallion-0.2.2-x86_64-pc-windows-msvc.exe',
				sha256:
					'1b4cd87ae44acc01f71d230a8d9ffbad94357dd53d54d9527893c1ac86ee4018'
			}
		}
	] as const)(
		'selects the $platform $architecture asset',
		({ platform, architecture, expected }) => {
			expect(selectReleaseAsset(platform, architecture)).toStrictEqual(
				expected
			);
		}
	);

	it.each([
		{ platform: 'linux', architecture: 'riscv64' },
		{ platform: 'win32', architecture: 'arm64' },
		{ platform: 'freebsd', architecture: 'x64' }
	] as const)(
		'refuses $platform $architecture, which has no asset',
		async ({ platform, architecture }) => {
			const error = await captureError(UnsupportedPlatformError, () =>
				selectReleaseAsset(platform, architecture)
			);

			expect({
				platform: error.platform,
				architecture: error.architecture
			}).toStrictEqual({ platform, architecture });
		}
	);
});

describe('userCacheDirectory', () => {
	it.each([
		{
			platform: 'linux',
			environment: { XDG_CACHE_HOME: '/xdg/cache' },
			expected: '/xdg/cache'
		},
		{
			platform: 'darwin',
			environment: { XDG_CACHE_HOME: '/xdg/cache' },
			expected: '/xdg/cache'
		},
		{
			platform: 'linux',
			environment: { XDG_CACHE_HOME: 'relative/cache' },
			expected: '/home/user/.cache'
		},
		{ platform: 'linux', environment: {}, expected: '/home/user/.cache' },
		{
			platform: 'darwin',
			environment: {},
			expected: '/home/user/Library/Caches'
		},
		{
			platform: 'win32',
			environment: { LOCALAPPDATA: String.raw`C:\Users\user\AppData\Local` },
			expected: String.raw`C:\Users\user\AppData\Local`
		}
	] as const)(
		'uses $expected on $platform with $environment',
		({ platform, environment, expected }) => {
			expect(userCacheDirectory(platform, environment, '/home/user')).toBe(
				expected
			);
		}
	);
});

describe('runWrapscallion', () => {
	it('downloads a verified asset into the cache and runs it', async () => {
		await withCacheDirectory(async ({ directory, destination }) => {
			const host = fakeHost(directory, { status: 3 });

			const status = await runWrapscallion(asset, host, messagePath);

			expect({
				status,
				downloads: host.downloads,
				runs: host.runs,
				cached: await cachedFile(destination),
				files: await readdir(directory, { recursive: true })
			}).toStrictEqual({
				status: 3,
				downloads: [assetUrl],
				runs: [
					{
						executable: destination,
						commandArguments: [
							'--output-format',
							'terminal',
							'--edit',
							messagePath
						]
					}
				],
				cached: { contents: 'wrapscallion test binary\n', ...executableMode },
				files: [
					'cupboard',
					path.join('cupboard', 'wrapscallion'),
					path.join('cupboard', 'wrapscallion', asset.name)
				]
			});
		});
	});

	it.each([
		{
			system: 'a Linux system without the interpreter',
			missingFiles: [interpreter, nixosMarker],
			environment: {},
			reason: 'missing'
		},
		{
			system: 'NixOS without nix-ld',
			missingFiles: [],
			environment: {},
			reason: 'nixos-without-nix-ld'
		}
	] as const)(
		'refuses to download or run the binary on $system',
		async ({ missingFiles, environment, reason }) => {
			await withCacheDirectory(async ({ directory }) => {
				const host = fakeHost(directory, { missingFiles, environment });

				const error = await captureError(MissingInterpreterError, () =>
					runWrapscallion(linuxAsset, host, messagePath)
				);

				expect({
					error: { interpreter: error.interpreter, reason: error.reason },
					downloads: host.downloads,
					runs: host.runs,
					files: await readdir(directory, { recursive: true })
				}).toStrictEqual({
					error: { interpreter, reason },
					downloads: [],
					runs: [],
					files: []
				});
			});
		}
	);

	it.each([
		{
			system: 'a Linux system with the interpreter',
			missingFiles: [nixosMarker],
			environment: {}
		},
		{
			system: 'NixOS with nix-ld',
			missingFiles: [],
			environment: { NIX_LD: '/run/current-system/sw/share/nix-ld/lib/ld.so' }
		}
	] as const)(
		'runs the binary on $system',
		async ({ missingFiles, environment }) => {
			await withCacheDirectory(async ({ directory }) => {
				const host = fakeHost(directory, { missingFiles, environment });

				const status = await runWrapscallion(linuxAsset, host, messagePath);

				expect({ status, downloads: host.downloads }).toStrictEqual({
					status: 0,
					downloads: [assetUrl]
				});
			});
		}
	);

	it('refuses a download with the wrong digest and caches nothing', async () => {
		await withCacheDirectory(async ({ directory }) => {
			const replaced = new TextEncoder().encode('replaced asset\n');
			const host = fakeHost(directory, { download: replaced });

			const error = await captureError(DigestMismatchError, () =>
				runWrapscallion(asset, host, messagePath)
			);

			expect({
				error: {
					asset: error.asset,
					expected: error.expected,
					actual: error.actual
				},
				runs: host.runs,
				files: await readdir(directory, { recursive: true })
			}).toStrictEqual({
				error: {
					asset: asset.name,
					expected: asset.sha256,
					actual: sha256(replaced)
				},
				runs: [],
				files: []
			});
		});
	});

	it('replaces a cached file whose digest does not match', async () => {
		await withCacheDirectory(async ({ directory, folder, destination }) => {
			await mkdir(folder, { recursive: true });
			await writeFile(destination, 'corrupt\n', { mode: 0o755 });
			const host = fakeHost(directory);

			const status = await runWrapscallion(asset, host, messagePath);

			expect({
				status,
				downloads: host.downloads,
				runs: host.runs,
				cached: await cachedFile(destination),
				files: await readdir(folder)
			}).toStrictEqual({
				status: 0,
				downloads: [assetUrl],
				runs: [
					{
						executable: destination,
						commandArguments: [...wrapscallionArguments, messagePath]
					}
				],
				cached: { contents: 'wrapscallion test binary\n', ...executableMode },
				files: [asset.name]
			});
		});
	});

	it.each([0o644, 0o755])(
		'reuses a valid cached file with mode %o without downloading',
		async (mode) => {
			await withCacheDirectory(async ({ directory, folder, destination }) => {
				await mkdir(folder, { recursive: true });
				await writeFile(destination, binary, { mode });
				const host = fakeHost(directory);

				await runWrapscallion(asset, host, messagePath);

				expect({
					downloads: host.downloads,
					runs: host.runs,
					cached: await cachedFile(destination)
				}).toStrictEqual({
					downloads: [],
					runs: [
						{
							executable: destination,
							commandArguments: [...wrapscallionArguments, messagePath]
						}
					],
					cached: { contents: 'wrapscallion test binary\n', ...executableMode }
				});
			});
		}
	);
});

describe('wrapscallionVersion', () => {
	it('matches the version of the action that checks commit messages in CI', async () => {
		const workflow = await readFile(
			path.resolve(
				import.meta.dirname,
				'../.github/workflows/commit-messages.yml'
			),
			'utf8'
		);
		const pin =
			/uses: underwhelmingperformance\/wrapscallion@[\da-f]{40} # v(?<version>\S+)/.exec(
				workflow
			);

		expect(pin?.groups?.version).toBe(wrapscallionVersion);
	});
});
