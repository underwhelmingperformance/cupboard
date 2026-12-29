import { existsSync, readdirSync } from 'node:fs';
import {
	access,
	mkdtemp,
	readFile,
	rm,
	stat,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { discoverNixStoreConfig, withReadAuthentication } from '@cupboard/nix';
import { parseTenantCacheUrl } from '@cupboard/nix-store/cache-url';
import { CacheInfoParseError } from '@cupboard/nix-store/errors';
import {
	cacheNameSchema,
	cachePrioritySchema,
	type CacheScope
} from '@cupboard/nix-store/scalars';
import { canonicalHref } from '@cupboard/nix-store/url';
import { type ReadResourceState } from '@cupboard/protocol/read-access';
import { reuseViewNameSchema } from '@cupboard/protocol/reuse-views';
import { createGithubReporter } from '@cupboard/reporter';
import { readUserInputSchema } from '@cupboard/shared/http';
import { maxProbeAttempts } from '@cupboard/shared/paging';
import { probeDeadlineMs } from '@cupboard/shared/timeout';
import { Command } from 'commander';
import { StatusCodes } from 'http-status-codes';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { runWithReadAccess } from '../../../packages/cli/src/commands/run.ts';
import {
	accessKeyAuthorization,
	destinationAccessKey,
	viewAccessKey
} from '../access-key.test-support.ts';
import {
	AccessKeyInvalidError,
	AccessKeyRejectedError,
	BaseCacheInvalidError,
	BooleanInputInvalidError,
	CacheAccessProbeError,
	CacheInfoFetchError,
	CacheInfoInvalidError,
	CupboardReleaseSelectionConflictError,
	PrivateSubstitutersCacheUrlRequiredError,
	ProbeTimeoutError,
	ProvisionCacheUrlRequiredError,
	ReadCachesInvalidError,
	ReuseViewPriorityError,
	UrlInputInsecureError,
	UrlInputInvalidError
} from '../errors.ts';

import {
	cupboardPathEntry,
	fetchCachePublicKeyAt,
	registerSetupCommand,
	resolveSetupInputs,
	resolveSubstituters,
	type ResolveSubstitutersOptions,
	setupAction,
	type SetupActionDependencies,
	setupConfigureAction,
	type SetupOptions,
	writeNetrc
} from './setup.ts';

const alice = readUserInputSchema.parse('alice');
const cacheName = (value: string) => cacheNameSchema.parse(value);
const defaultCache: CacheScope = { kind: 'default' };
const namedCache = (value: string): CacheScope => ({
	kind: 'named',
	name: cacheName(value)
});

async function isPathPresent(candidate: string): Promise<boolean> {
	try {
		await access(candidate);

		return true;
	} catch {
		return false;
	}
}

describe('cupboardPathEntry', () => {
	it.each([
		['/runner/temp/cupboard-bin/cupboard', '/runner/temp/cupboard-bin\n'],
		[
			'/nix/store/012345-cupboard/bin/cupboard',
			'/nix/store/012345-cupboard/bin\n'
		]
	])('adds the binary directory for %s', (binaryPath, expected) => {
		expect(cupboardPathEntry(binaryPath)).toBe(expected);
	});
});

describe('setupAction acquisition outputs', () => {
	it.each([
		{
			name: 'canonical release',
			options: {
				cupboard: JSON.stringify({
					kind: 'release',
					repository: 'owner/cupboard',
					tag: 'v1.2.3',
					sourceCommit: 'a'.repeat(40)
				})
			},
			cupboard: {
				kind: 'release' as const,
				repository: 'owner/cupboard',
				tag: 'v1.2.3',
				sourceCommit: 'a'.repeat(40)
			},
			expectedVersion: 'v1.2.3'
		},
		{
			name: 'canonical source',
			options: {
				cupboard: JSON.stringify({
					kind: 'source',
					repository: 'owner/cupboard',
					sourceCommit: 'b'.repeat(40)
				}),
				checkoutDir: '/workspace/.cupboard'
			},
			cupboard: {
				kind: 'source' as const,
				repository: 'owner/cupboard',
				sourceCommit: 'b'.repeat(40)
			},
			expectedVersion: ''
		}
	])('writes the legacy version output for a $name', async (testCase) => {
		const directory = await mkdtemp(
			path.join(tmpdir(), 'cupboard-setup-output-')
		);
		const outputFile = path.join(directory, 'github-output');
		const binaryPath = '/nix/store/cupboard/bin/cupboard';

		await setupAction(
			{
				...testCase.options,
				installDir: path.join(directory, 'bin'),
				addToPath: 'false'
			},
			{
				environment: {
					GITHUB_OUTPUT: outputFile,
					CUPBOARD_ACTION_REPOSITORY: 'actions/cupboard'
				},
				reporter: createGithubReporter(),
				dependencies: {
					acquire: () =>
						Promise.resolve({ binaryPath, cupboard: testCase.cupboard })
				}
			}
		);

		expect(await readActionOutputs(outputFile)).toStrictEqual({
			'cupboard-path': binaryPath,
			cupboard: JSON.stringify(testCase.cupboard),
			'cupboard-version': testCase.expectedVersion,
			'read-session-audience': ''
		});
	});

	it.each([
		['latest-resolved release', undefined, 'v9.8.7'],
		['explicit arbitrary release tag', 'production', 'production']
	])(
		'writes the resolved tag to the legacy version output for a %s',
		async (_name, selected, resolved) => {
			const directory = await mkdtemp(
				path.join(tmpdir(), 'cupboard-setup-output-')
			);
			const outputFile = path.join(directory, 'github-output');
			const binaryPath = path.join(directory, 'bin', 'cupboard');
			let selectedVersion: string | undefined;
			const installRelease = vi.fn((options: { readonly version: string }) => {
				selectedVersion = options.version;

				return Promise.resolve({
					binaryPath,
					version: resolved,
					sourceCommit: 'c'.repeat(40)
				});
			});

			await setupAction(
				{
					...(selected !== undefined && { cupboardVersion: selected }),
					installDir: path.join(directory, 'bin'),
					addToPath: 'false'
				},
				{
					environment: {
						GITHUB_ACTION_REPOSITORY: 'owner/cupboard',
						GITHUB_OUTPUT: outputFile
					},
					reporter: createGithubReporter(),
					dependencies: { installRelease }
				}
			);

			expect({
				outputs: await readActionOutputs(outputFile),
				selectedVersion
			}).toStrictEqual({
				outputs: {
					'cupboard-path': binaryPath,
					cupboard: JSON.stringify({
						kind: 'release',
						repository: 'owner/cupboard',
						tag: resolved,
						sourceCommit: 'c'.repeat(40)
					}),
					'cupboard-version': resolved,
					'read-session-audience': ''
				},
				selectedVersion: selected ?? 'latest'
			});
		}
	);
});

async function readActionOutputs(
	outputFile: string
): Promise<Readonly<Record<string, string>>> {
	const contents = await readFile(outputFile, 'utf8');

	return Object.fromEntries(
		contents
			.trimEnd()
			.split('\n')
			.map((line) => {
				const separator = line.indexOf('=');

				return [line.slice(0, separator), line.slice(separator + 1)];
			})
	);
}

async function readEnvironmentValue(environmentFile: string): Promise<string> {
	const contents = await readFile(environmentFile, 'utf8');
	const headerEnd = contents.indexOf('\n');

	if (headerEnd === -1) {
		throw new Error(`Environment file has no value for NIX_CONFIG`);
	}

	const header = contents.slice(0, headerEnd);
	const prefix = `NIX_CONFIG<<`;

	if (!header.startsWith(prefix)) {
		throw new Error(`Environment file does not start with ${prefix}`);
	}

	const delimiter = header.slice(prefix.length);
	const terminator = `${delimiter}\n`;

	if (!contents.endsWith(terminator)) {
		throw new Error(`Environment file has no closing delimiter for NIX_CONFIG`);
	}

	return contents.slice(headerEnd + 1, -terminator.length);
}

describe('writeNetrc', () => {
	it('writes a private netrc file scoped to the cache host', async () => {
		const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-netrc-'));
		const netrcFile = await writeNetrc({
			cacheUrl: new URL('https://cache.example.test/t/acme'),
			accessKey: destinationAccessKey,
			runnerTemporaryDirectory: directory
		});
		const stats = await stat(netrcFile);

		expect({
			contents: await readFile(netrcFile, 'utf8'),
			mode: stats.mode & 0o777
		}).toStrictEqual({
			contents: `machine cache.example.test login cupboard password ${destinationAccessKey}\n`,
			mode: 0o600
		});
	});
});

const baseOptions: SetupOptions = {};

describe('resolveSetupInputs', () => {
	const environment = {
		RUNNER_TEMP: '/runner/temp',
		GITHUB_ACTION_REPOSITORY: 'owner/cupboard'
	};

	const defaults = {
		cupboard: undefined,
		version: 'latest',
		includePrereleases: true,
		githubToken: '',
		releaseRepository: 'owner/cupboard',
		expectedSourceCommit: '',
		installDirectory: '/runner/temp/cupboard-bin',
		addToPath: true,
		cacheUrl: undefined,
		caches: [{ cache: defaultCache }],
		privateSubstituters: [],
		readCaches: [],
		hasBaseCache: false,
		provisionCache: undefined,
		cacheAccessMode: undefined,
		reuseView: '',
		audience: '',
		trustedPublicKey: '',
		accessKey: '',
		nixConfigFile: '',
		checkoutDirectory: ''
	};

	it.each([
		{
			scenario: 'an explicit release repository',
			input: 'releases/cupboard',
			context: { CUPBOARD_ACTION_REPOSITORY: 'actions/cupboard' },
			expected: 'releases/cupboard'
		},
		{
			scenario: 'the composite action repository',
			input: '',
			context: { CUPBOARD_ACTION_REPOSITORY: ' actions/cupboard ' },
			expected: 'actions/cupboard'
		},
		{
			scenario: 'the legacy action repository after a blank context',
			input: '',
			context: { CUPBOARD_ACTION_REPOSITORY: '' },
			expected: 'owner/cupboard'
		},
		{
			scenario: 'the workflow repository after empty action contexts',
			input: '',
			context: {
				CUPBOARD_ACTION_REPOSITORY: '',
				GITHUB_ACTION_REPOSITORY: '',
				GITHUB_REPOSITORY: 'caller/cupboard'
			},
			expected: 'caller/cupboard'
		},
		{
			scenario: 'the fallback after empty repository contexts',
			input: '',
			context: {
				CUPBOARD_ACTION_REPOSITORY: '',
				GITHUB_ACTION_REPOSITORY: '',
				GITHUB_REPOSITORY: ''
			},
			expected: 'cupboard/cupboard'
		},
		{
			scenario: 'the fallback after whitespace-only repository contexts',
			input: ' ',
			context: {
				CUPBOARD_ACTION_REPOSITORY: ' ',
				GITHUB_ACTION_REPOSITORY: ' ',
				GITHUB_REPOSITORY: ' '
			},
			expected: 'cupboard/cupboard'
		}
	])('selects $scenario', ({ input, context, expected }) => {
		expect(
			resolveSetupInputs(
				{ ...baseOptions, releaseRepository: input },
				{ ...environment, ...context }
			)
		).toStrictEqual({ ...defaults, releaseRepository: expected });
	});

	it('applies defaults when optional flags are absent', () => {
		expect(resolveSetupInputs(baseOptions, environment)).toStrictEqual(
			defaults
		);
	});

	it('treats blank flag values as unset and applies the defaults', () => {
		const blanked: SetupOptions = {
			...baseOptions,
			cupboardVersion: '  ',
			installDir: '',
			cache: ' ',
			nixConfigFile: ''
		};

		expect(resolveSetupInputs(blanked, environment)).toStrictEqual(defaults);
	});

	it('resolves caches and their explicit credentials in input order', () => {
		const staging = namedCache('staging');
		const inputs = resolveSetupInputs(
			{
				...baseOptions,
				cache: 'builds, docs, release, staging',
				cacheAccessKeys: JSON.stringify([
					{
						cache: staging,
						accessKey: viewAccessKey
					}
				])
			},
			environment
		);

		expect(inputs.caches).toStrictEqual([
			{ cache: namedCache('builds') },
			{ cache: namedCache('docs') },
			{ cache: namedCache('release') },
			{
				cache: staging,
				credential: {
					user: readUserInputSchema.parse('cupboard'),
					password: viewAccessKey
				}
			}
		]);
	});

	it('resolves private substituters independently of the selected cache', () => {
		const inputs = resolveSetupInputs(
			{
				...baseOptions,
				cacheUrl: 'https://cache.example.test/t/acme',
				cache: 'release',
				privateSubstituters:
					'https://cupboard:first@cache.example.test/t/acme/cache/falcon\nhttps://builder:second@other.example.test/cache'
			},
			environment
		);

		expect({
			caches: inputs.caches,
			privateSubstituters: inputs.privateSubstituters.map((url) => url.href)
		}).toStrictEqual({
			caches: [{ cache: namedCache('release') }],
			privateSubstituters: [
				'https://cupboard:first@cache.example.test/t/acme/cache/falcon',
				'https://builder:second@other.example.test/cache'
			]
		});
	});

	it('requires cache-url when private substituters are supplied', () => {
		expect(() =>
			resolveSetupInputs(
				{
					...baseOptions,
					privateSubstituters: 'https://ci:secret@cache.example.test/cache'
				},
				environment
			)
		).toThrow(PrivateSubstitutersCacheUrlRequiredError);
	});

	it('does not require RUNNER_TEMP when install-dir is explicit', () => {
		const inputs = resolveSetupInputs(
			{ ...baseOptions, installDir: '/opt/cupboard' },
			{ GITHUB_ACTION_REPOSITORY: 'owner/cupboard' }
		);

		expect(inputs.installDirectory).toBe('/opt/cupboard');
	});

	it('resolves boolean flag values', () => {
		const resolved = resolveSetupInputs(
			{ ...baseOptions, includePrereleases: 'false', addToPath: 'false' },
			environment
		);

		expect({
			includePrereleases: resolved.includePrereleases,
			addToPath: resolved.addToPath
		}).toStrictEqual({ includePrereleases: false, addToPath: false });
	});

	it('preserves the expected release source commit', () => {
		const resolved = resolveSetupInputs(
			{ ...baseOptions, expectedSourceCommit: 'a'.repeat(40) },
			environment
		);

		expect(resolved.expectedSourceCommit).toBe('a'.repeat(40));
	});

	it('parses a canonical source and resolves its action checkout', () => {
		const sourceCommit = 'a'.repeat(40);
		const resolved = resolveSetupInputs(
			{
				cupboard: JSON.stringify({
					kind: 'source',
					repository: 'owner/cupboard',
					sourceCommit
				})
			},
			{
				...environment,
				GITHUB_ACTION_PATH: '/workspace/.cupboard/actions/setup'
			}
		);

		expect({
			cupboard: resolved.cupboard,
			checkoutDirectory: resolved.checkoutDirectory
		}).toStrictEqual({
			cupboard: {
				kind: 'source',
				repository: 'owner/cupboard',
				sourceCommit
			},
			checkoutDirectory: '/workspace/.cupboard'
		});
	});

	it('rejects canonical JSON combined with a release selector', () => {
		expect(() =>
			resolveSetupInputs(
				{
					cupboard: JSON.stringify({
						kind: 'release',
						repository: 'owner/cupboard',
						tag: 'v1.2.3',
						sourceCommit: 'a'.repeat(40)
					}),
					cupboardVersion: 'v1.2.3'
				},
				environment
			)
		).toThrow(CupboardReleaseSelectionConflictError);
	});

	it.each([
		[
			'cache-url is not an http(s) URL',
			{ ...baseOptions, cacheUrl: 'not a url' },
			UrlInputInvalidError
		],
		[
			'cache-url uses plain HTTP to a host other than loopback',
			{ ...baseOptions, cacheUrl: 'http://cache.example.test/t/acme' },
			UrlInputInsecureError
		],
		[
			'include-prereleases is not true or false',
			{ ...baseOptions, includePrereleases: 'yes' },
			BooleanInputInvalidError
		],
		[
			'add-to-path is not true or false',
			{ ...baseOptions, addToPath: 'flase', installDir: '/opt/cupboard' },
			BooleanInputInvalidError
		]
	])('rejects when %s', (_name, options, errorType) => {
		expect(() => resolveSetupInputs(options, {})).toThrow(errorType);
	});
});

function requestUrl(input: RequestInfo | URL): string {
	if (typeof input === 'string') {
		return input;
	}

	return input instanceof URL ? input.href : input.url;
}

function cacheInfoBody(priority: number): string {
	return `StoreDir: /nix/store\nWantMassQuery: 1\nPriority: ${String(priority)}\n`;
}

function stubFetch(
	bodyFor: (url: string) => string,
	options: {
		readonly status?: (
			url: string,
			authorization: string | undefined
		) => number;
		readonly authorizations?: (string | undefined)[];
	} = {}
): typeof fetch {
	return (input, init) => {
		const url = requestUrl(input);
		const body = bodyFor(url);
		const authorization =
			new Headers(init?.headers).get('authorization') ?? undefined;
		const status = options.status?.(url, authorization) ?? StatusCodes.OK;

		options.authorizations?.push(authorization);

		return Promise.resolve(new Response(body, { status }));
	};
}

describe('resolveSubstituters', () => {
	const baseOptions: Omit<ResolveSubstitutersOptions, 'reuseView'> = {
		cacheUrl: new URL('https://cache.example.test'),
		caches: [{ cache: defaultCache }],
		accessKey: ''
	};
	it.each(
		[30, 40, 50].flatMap((viewPriority) => [
			{
				viewPriority,
				cacheUrl: new URL('https://cache.example.test/t/acme'),
				cache: namedCache('pr-1')
			},
			{
				viewPriority,
				cacheUrl: new URL('https://cache.example.test/t/acme/cache/pr-1'),
				cache: defaultCache
			}
		])
	)(
		'uses first-write priority at $cacheUrl with view priority $viewPriority',
		async ({ viewPriority, cacheUrl, cache }) => {
			const outcome = resolveSubstituters(
				{
					...baseOptions,
					cacheUrl,
					caches: [{ cache }],
					reuseView: 'reuse'
				},
				{
					fetch: stubFetch(
						(url) => cacheInfoBody(url.includes('/reuse/') ? viewPriority : 10),
						{
							status: (url) =>
								url.includes('/cache/pr-1/')
									? StatusCodes.NOT_FOUND
									: StatusCodes.OK
						}
					)
				}
			);
			if (viewPriority <= 40) {
				await expect(outcome).rejects.toBeInstanceOf(ReuseViewPriorityError);
				return;
			}
			const substituters = await outcome;
			expect(substituters.map((url) => canonicalHref(url))).toStrictEqual([
				'https://cache.example.test/t/acme/cache/pr-1',
				'https://cache.example.test/t/acme/reuse/reuse'
			]);
		}
	);

	it.each([StatusCodes.NOT_FOUND])(
		'uses first-write priority when the pending destination answers %s',
		async (pendingStatus) => {
			const substituters = await resolveSubstituters(
				{
					...baseOptions,
					cacheUrl: new URL('https://cache.example.test/t/acme'),
					caches: [{ cache: namedCache('pr-1') }],
					reuseView: 'reuse'
				},
				{
					fetch: stubFetch(
						(url) => cacheInfoBody(url.includes('/reuse/') ? 50 : 10),
						{
							status: (url) =>
								url.includes('/cache/pr-1/') ? pendingStatus : StatusCodes.OK
						}
					)
				}
			);

			expect(substituters.map((url) => canonicalHref(url))).toStrictEqual([
				'https://cache.example.test/t/acme/cache/pr-1',
				'https://cache.example.test/t/acme/reuse/reuse'
			]);
		}
	);

	it('refuses a destination that answers 401', async () => {
		await expect(
			resolveSubstituters(
				{
					...baseOptions,
					cacheUrl: new URL('https://cache.example.test/t/acme'),
					caches: [{ cache: namedCache('pr-1') }],
					reuseView: 'reuse'
				},
				{
					fetch: stubFetch(
						(url) => cacheInfoBody(url.includes('/reuse/') ? 50 : 10),
						{
							status: (url) =>
								url.includes('/cache/pr-1/')
									? StatusCodes.UNAUTHORIZED
									: StatusCodes.OK
						}
					)
				}
			)
		).rejects.toBeInstanceOf(CacheInfoFetchError);
	});

	it('returns only the destination without probing when no view is set', async () => {
		const requests: string[] = [];
		const fetcher = stubFetch((url) => {
			requests.push(url);

			return cacheInfoBody(40);
		});

		const substituters = await resolveSubstituters(
			{ ...baseOptions, reuseView: '' },
			{ fetch: fetcher }
		);

		expect({
			requests,
			substituters: substituters.map((url) => canonicalHref(url))
		}).toStrictEqual({
			requests: [],
			substituters: ['https://cache.example.test']
		});
	});

	it.each([
		{
			label: 'a view priority greater than the destination configures it',
			destinationPriority: 40,
			viewPriority: 50,
			refused: false
		},
		{
			label: 'an equal priority is refused',
			destinationPriority: 40,
			viewPriority: 40,
			refused: true
		},
		{
			label: 'a lower view priority is refused',
			destinationPriority: 40,
			viewPriority: 30,
			refused: true
		}
	] as const)(
		'$label',
		async ({ destinationPriority, viewPriority, refused }) => {
			const fetcher = stubFetch((url) =>
				cacheInfoBody(
					url.includes('/reuse/') ? viewPriority : destinationPriority
				)
			);
			const outcome = resolveSubstituters(
				{ ...baseOptions, reuseView: 'reuse' },
				{ fetch: fetcher }
			);

			if (refused) {
				await expect(outcome).rejects.toBeInstanceOf(ReuseViewPriorityError);

				return;
			}

			const substituters = await outcome;

			expect(substituters.map((url) => canonicalHref(url))).toStrictEqual([
				'https://cache.example.test',
				'https://cache.example.test/reuse/reuse'
			]);
		}
	);

	it('sends stalled nix-cache-info reads again and fails after the last deadline', async () => {
		// Each attempt reads the netrc file with real I/O before it sends its
		// request, so only the deadline and backoff timers are fake.
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

		try {
			const signals: AbortSignal[] = [];
			const fetcher: typeof fetch = (_input, init) => {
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
			};
			const untilRequests = async (count: number): Promise<void> => {
				while (signals.length < count) {
					await new Promise((resolve) => setImmediate(resolve));
				}
			};
			const pending = resolveSubstituters(
				{ ...baseOptions, reuseView: 'reuse' },
				{ fetch: fetcher }
			);
			const rejection =
				expect(pending).rejects.toBeInstanceOf(ProbeTimeoutError);

			for (let attempt = 1; attempt <= maxProbeAttempts; attempt += 1) {
				await untilRequests(2 * attempt);
				await vi.advanceTimersByTimeAsync(probeDeadlineMs + 5000);
			}
			await rejection;

			expect(signals.map(({ aborted }) => aborted)).toStrictEqual(
				Array.from({ length: 2 * maxProbeAttempts }, () => true)
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		['destination', 'https://cache.example.test/nix-cache-info'],
		['view', 'https://cache.example.test/reuse/reuse/nix-cache-info']
	] as const)(
		'throws CacheInfoInvalidError for a priority-free %s response',
		async (side, missingUrl) => {
			const fetcher = stubFetch((url) =>
				url === missingUrl
					? 'StoreDir: /nix/store\nWantMassQuery: 1\n'
					: cacheInfoBody(40)
			);
			let failure: unknown;

			try {
				await resolveSubstituters(
					{ ...baseOptions, reuseView: 'reuse' },
					{ fetch: fetcher }
				);
			} catch (error) {
				failure = error;
			}

			expect(failure).toBeInstanceOf(CacheInfoInvalidError);

			if (!(failure instanceof CacheInfoInvalidError)) {
				return;
			}

			expect(failure.side).toBe(side);
			expect(failure.cause).toBeInstanceOf(CacheInfoParseError);
		}
	);

	it.each([
		['destination', 'https://cache.example.test/nix-cache-info'],
		['view', 'https://cache.example.test/reuse/reuse/nix-cache-info']
	] as const)(
		'throws CacheInfoFetchError for a non-2xx %s response',
		async (side, failingUrl) => {
			const fetcher = stubFetch(() => cacheInfoBody(40), {
				status: (url) =>
					url === failingUrl ? StatusCodes.SERVICE_UNAVAILABLE : StatusCodes.OK
			});
			let failure: unknown;

			try {
				await resolveSubstituters(
					{ ...baseOptions, reuseView: 'reuse' },
					{ fetch: fetcher }
				);
			} catch (error) {
				failure = error;
			}

			expect(failure).toBeInstanceOf(CacheInfoFetchError);

			if (failure instanceof CacheInfoFetchError) {
				expect(failure.side).toBe(side);
			}
		}
	);

	it('returns every configured cache before the view', async () => {
		const fetcher = stubFetch((url) =>
			cacheInfoBody(url.includes('/reuse/') ? 50 : 40)
		);
		const substituters = await resolveSubstituters(
			{
				...baseOptions,
				caches: [
					{ cache: namedCache('builds') },
					{
						cache: namedCache('release'),
						credential: { user: alice, password: 'secret' }
					}
				],
				reuseView: 'reuse'
			},
			{ fetch: fetcher }
		);

		expect(substituters.map((url) => canonicalHref(url))).toStrictEqual([
			'https://cache.example.test/cache/builds',
			'https://alice:secret@cache.example.test/cache/release',
			'https://cache.example.test/reuse/reuse'
		]);
	});

	it('probes each cache with its own credential', async () => {
		const requests: { url: string; authorization: string | undefined }[] = [];
		const fetcher: typeof fetch = (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			const headers = new Headers(init?.headers);
			const body = cacheInfoBody(url.includes('/reuse/') ? 50 : 40);

			requests.push({
				url,
				authorization: headers.get('authorization') ?? undefined
			});

			return Promise.resolve(new Response(body));
		};

		await resolveSubstituters(
			{
				...baseOptions,
				caches: [
					{ cache: namedCache('builds') },
					{
						cache: namedCache('release'),
						credential: {
							user: readUserInputSchema.parse('cupboard'),
							password: viewAccessKey
						}
					}
				],
				reuseView: 'reuse',
				accessKey: destinationAccessKey
			},
			{ fetch: fetcher }
		);

		expect(
			requests.toSorted((left, right) => left.url.localeCompare(right.url))
		).toStrictEqual([
			{
				url: 'https://cache.example.test/cache/builds/nix-cache-info',
				authorization: accessKeyAuthorization(destinationAccessKey)
			},
			{
				url: 'https://cache.example.test/cache/release/nix-cache-info',
				authorization: accessKeyAuthorization(viewAccessKey)
			},
			{
				url: 'https://cache.example.test/reuse/reuse/nix-cache-info',
				authorization: accessKeyAuthorization(destinationAccessKey)
			}
		]);
	});

	it.each([
		'https://cache.example.test/t/acme',
		'https://cache.example.test/t/acme/cache/new'
	])(
		'uses the wrapper credential when probing a private view from %s',
		async (cacheUrl) => {
			const directory = await mkdtemp(
				path.join(tmpdir(), 'cupboard-setup-read-')
			);
			const netrcFile = path.join(directory, 'netrc');
			const authorizations: (string | undefined)[] = [];

			try {
				await writeFile(
					netrcFile,
					'machine cache.example.test login cupboard-oidc password token\n'
				);
				vi.stubEnv('NIX_CONFIG', `netrc-file = ${netrcFile}`);

				await resolveSubstituters(
					{
						...baseOptions,
						cacheUrl: new URL(cacheUrl),
						reuseView: 'reuse'
					},
					{
						fetch: stubFetch(
							(url) => cacheInfoBody(url.includes('/reuse/') ? 50 : 40),
							{ authorizations }
						)
					}
				);

				expect(authorizations).toStrictEqual([
					`Basic ${Buffer.from('cupboard-oidc:token').toBase64()}`,
					`Basic ${Buffer.from('cupboard-oidc:token').toBase64()}`
				]);
			} finally {
				vi.unstubAllEnvs();
				await rm(directory, { recursive: true, force: true });
			}
		}
	);

	it.each([
		[
			'configured',
			destinationAccessKey,
			accessKeyAuthorization(destinationAccessKey)
		],
		['not configured', '', undefined]
	] as const)(
		'sends the authorization header only when an access key is %s',
		async (_label, accessKey, expectedAuthorization) => {
			const authorizations: (string | undefined)[] = [];
			const fetcher = stubFetch(
				(url) => cacheInfoBody(url.includes('/reuse/') ? 50 : 40),
				{ authorizations }
			);

			await resolveSubstituters(
				{ ...baseOptions, reuseView: 'reuse', accessKey },
				{ fetch: fetcher }
			);

			expect(authorizations).toStrictEqual([
				expectedAuthorization,
				expectedAuthorization
			]);
		}
	);
});

describe('fetchCachePublicKeyAt', () => {
	it('fetches and trims the public key using the cache protocol headers', async () => {
		let request:
			| {
					readonly url: string;
					readonly headers: Readonly<Record<string, string>>;
			  }
			| undefined;
		const url = new URL('https://cache.example.test/pubkey');
		const publicKey = await fetchCachePublicKeyAt(url, (input, init) => {
			request = {
				url: requestUrl(input),
				headers: Object.fromEntries(new Headers(init?.headers))
			};

			return Promise.resolve(
				new Response(
					' cache.example.test:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=\n'
				)
			);
		});

		expect({ publicKey, request }).toStrictEqual({
			publicKey:
				'cache.example.test:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=',
			request: {
				url: url.href,
				headers: {
					accept: 'text/plain',
					'user-agent': 'cupboard-action'
				}
			}
		});
	});

	it('keeps the deadline active while reading the public key response body', async () => {
		vi.useFakeTimers();

		try {
			const requestedUrls: string[] = [];
			const receivedSignals: (AbortSignal | undefined)[] = [];
			const fetcher: typeof fetch = (input, init) => {
				requestedUrls.push(requestUrl(input));
				const receivedSignal = init?.signal ?? undefined;
				receivedSignals.push(receivedSignal);
				const body = new ReadableStream({
					start(controller) {
						receivedSignal?.addEventListener(
							'abort',
							() => {
								controller.error(new Error('response body aborted'));
							},
							{ once: true }
						);
					}
				});

				return Promise.resolve(new Response(body));
			};
			const url = new URL('https://cache.example.test/pubkey');
			const pending = fetchCachePublicKeyAt(url, fetcher);
			const rejection =
				expect(pending).rejects.toBeInstanceOf(ProbeTimeoutError);

			await vi.advanceTimersByTimeAsync(
				maxProbeAttempts * (probeDeadlineMs + 5000)
			);
			await rejection;

			expect({
				requestedUrls,
				aborted: receivedSignals.map((signal) => signal?.aborted)
			}).toStrictEqual({
				requestedUrls: Array.from({ length: maxProbeAttempts }, () => url.href),
				aborted: Array.from({ length: maxProbeAttempts }, () => true)
			});
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('setupAction cache-credential masking', () => {
	it('registers both forms of every cache credential before it writes anything', async () => {
		const directory = await mkdtemp(
			path.join(tmpdir(), 'cupboard-setup-mask-')
		);
		const environmentFile = path.join(directory, 'github-env');
		const outputFile = path.join(directory, 'github-output');
		const netrcFile = path.join(directory, 'cupboard-netrc');
		const archiveKey = destinationAccessKey;
		const falconUrl =
			'https://cupboard:falcon%2Fsecret@cache.example.test/t/acme/cache/falcon';
		const otherUrl = 'https://builder:other-secret@other.example.test/cache';
		const masked: Record<string, unknown>[] = [];
		let probes = 0;

		await setupAction(
			{
				installDir: path.join(directory, 'bin'),
				addToPath: 'false',
				cacheUrl: 'https://cache.example.test/t/acme',
				cache: 'release, archive',
				cacheAccessKeys: JSON.stringify([
					{
						cache: namedCache('release'),
						accessKey: viewAccessKey
					},
					{
						cache: namedCache('archive'),
						accessKey: archiveKey
					}
				]),
				privateSubstituters: `${falconUrl}\n${otherUrl}`,
				reuseView: 'pr-view',
				trustedPublicKey: 'acme:AAAA'
			},
			{
				environment: {
					RUNNER_TEMP: directory,
					GITHUB_ENV: environmentFile,
					GITHUB_OUTPUT: outputFile
				},
				reporter: createGithubReporter(),
				dependencies: {
					installRelease: () =>
						Promise.resolve({
							binaryPath: path.join(directory, 'bin', 'cupboard'),
							version: 'v1.2.3',
							sourceCommit: 'd'.repeat(40)
						}),
					fetch: (input, init) => {
						probes += 1;

						return stubFetch((url) =>
							cacheInfoBody(url.includes('/reuse/') ? 50 : 40)
						)(input, init);
					},
					// The written state is read synchronously, so each record describes
					// the run when setup registered the mask.
					mask: (value) => {
						masked.push({
							value,
							probes,
							wroteNetrc: existsSync(netrcFile),
							wroteNixConfig: readdirSync(directory).some((entry) =>
								entry.startsWith('cupboard-nix-')
							),
							wroteEnvironment: existsSync(environmentFile)
						});
					}
				}
			}
		);

		const outputs = await readActionOutputs(outputFile);
		const generatedConfigFile = outputs['nix-config-file'];

		if (generatedConfigFile === undefined) {
			throw new Error('setup did not output the generated Nix config path');
		}

		const releaseUrl = `https://cupboard:${viewAccessKey}@cache.example.test/t/acme/cache/release`;
		const archiveUrl = `https://cupboard:${archiveKey}@cache.example.test/t/acme/cache/archive`;
		const nixConfig = await readFile(generatedConfigFile, 'utf8');
		const [substituters] = nixConfig.split('\n', 1);

		expect({ masked, substituters }).toStrictEqual({
			masked: [
				viewAccessKey,
				releaseUrl,
				archiveKey,
				archiveUrl,
				'falcon/secret',
				'falcon%2Fsecret',
				falconUrl,
				'other-secret',
				otherUrl
			].map((value) => ({
				value,
				probes: 0,
				wroteNetrc: false,
				wroteNixConfig: false,
				wroteEnvironment: false
			})),
			substituters: `extra-substituters = ${releaseUrl} ${archiveUrl} https://cache.example.test/t/acme/reuse/pr-view ${falconUrl} ${otherUrl}`
		});
	});
});

describe('setupAction Nix configuration', () => {
	it.each(['exact', 'mode', 'missing', 'extra'] as const)(
		'checks the mixed resource union across run and setup-configure: %s',
		async (mutation) => {
			const directory = await mkdtemp(
				path.join(tmpdir(), 'cupboard-mixed-union-')
			);
			const environment = {
				RUNNER_TEMP: directory,
				GITHUB_ENV: path.join(directory, 'env'),
				GITHUB_OUTPUT: path.join(directory, 'output')
			};
			const ambientOutput = path.join(directory, 'ambient-output');
			const ambientEnvironment = path.join(directory, 'ambient-env');
			const tenant = new URL('https://cache.example.test/t/acme');
			const requests: unknown[] = [];
			const priority = cachePrioritySchema.parse(40);
			let outcome = 'configured';
			try {
				await writeFile(ambientOutput, 'ambient-output=unchanged\n');
				await writeFile(ambientEnvironment, 'ambient-environment=unchanged\n');
				vi.stubEnv('GITHUB_OUTPUT', ambientOutput);
				vi.stubEnv('GITHUB_ENV', ambientEnvironment);
				try {
					await setupAction(
						{
							installDir: path.join(directory, 'bin'),
							addToPath: 'false',
							cacheUrl: tenant.href,
							cache: 'fresh,archive,builds',
							cacheAccessKeys: JSON.stringify(
								['fresh', 'archive'].map((cache) => ({
									cache: namedCache(cache),
									accessKey: viewAccessKey
								}))
							),
							trustedPublicKey: 'acme:AAAA'
						},
						{
							environment,
							reporter: createGithubReporter(),
							dependencies: {
								installRelease: () =>
									Promise.resolve({
										binaryPath: '/cupboard',
										version: 'v1.2.3',
										sourceCommit: 'd'.repeat(40)
									}),
								fetch: stubFetch(() => cacheInfoBody(40), {
									status: (url) =>
										url.includes('/cache/fresh/') ||
										url.includes('/cache/archive/')
											? 404
											: 401
								}),
								configureWithReadAccess: async (_binary, inputs, target) => {
									const payloadFile = path.join(directory, 'payload.json');
									await writeFile(
										payloadFile,
										JSON.stringify({
											...inputs,
											cacheUrl: inputs.cacheUrl.href
										})
									);
									await runWithReadAccess(
										parseTenantCacheUrl(target),
										['setup-configure', payloadFile],
										{
											githubOidc: true,
											cacheMetadata: true,
											readCache: [
												parseTenantCacheUrl(
													new URL(`${tenant.href}/cache/builds`)
												)
											],
											readCacheMetadata: [
												parseTenantCacheUrl(
													new URL(`${tenant.href}/cache/archive`)
												)
											]
										},
										{
											environment: inputs.environment,
											storeConfig: discoverNixStoreConfig(),
											readFile: () => Promise.resolve(''),
											issue: (input) => {
												requests.push(input.resources);
												let resources: ReadResourceState[] =
													input.resources.map((resource) => ({
														...resource,
														state: {
															kind: 'existing',
															access: 'private',
															priority
														}
													}));
												switch (mutation) {
													case 'mode': {
														resources = resources.map((resource) =>
															resource.type === 'cupboard_cache' &&
															resource.cache.kind === 'named' &&
															resource.cache.name === 'archive'
																? { ...resource, mode: 'content' }
																: resource
														);
														break;
													}
													case 'missing': {
														resources = resources.slice(0, 2);
														break;
													}
													case 'extra': {
														resources.push({
															type: 'cupboard_cache',
															cache: namedCache('unrelated'),
															mode: 'content',
															state: {
																kind: 'existing',
																access: 'private',
																priority
															}
														});
														break;
													}
													case 'exact': {
														break;
													}
												}
												return Promise.resolve({
													user: 'cupboard-oidc',
													password: 'cupboard-access+jwt:example',
													expiresAtMs: Date.now() + 900_000,
													resources
												});
											},
											runChild: async ({ environment }) => {
												await setupConfigureAction(payloadFile, {
													environment: {
														...inputs.environment,
														...environment
													},
													reporter: createGithubReporter(),
													dependencies: {
														fetch: () => {
															throw new Error(
																'All configuration facts must come from the session'
															);
														}
													}
												});
												return { status: 0, signal: undefined };
											}
										}
									);
								}
							}
						}
					);
				} catch (error) {
					if (!(error instanceof Error)) {
						throw error;
					}
					outcome = error.message;
				}
				expect({
					outcome,
					requests,
					ambientOutput: await readFile(ambientOutput, 'utf8'),
					ambientEnvironment: await readFile(ambientEnvironment, 'utf8')
				}).toStrictEqual({
					ambientOutput: 'ambient-output=unchanged\n',
					ambientEnvironment: 'ambient-environment=unchanged\n',
					outcome:
						mutation === 'exact'
							? 'configured'
							: 'The read session does not describe exactly the configured resources.',
					requests: [
						[
							{
								type: 'cupboard_cache',
								cache: namedCache('fresh'),
								mode: 'metadata'
							},
							{
								type: 'cupboard_cache',
								cache: namedCache('builds'),
								mode: 'content'
							},
							{
								type: 'cupboard_cache',
								cache: namedCache('archive'),
								mode: 'metadata'
							}
						]
					]
				});
			} finally {
				vi.unstubAllEnvs();
				await rm(directory, { recursive: true, force: true });
			}
		}
	);

	it.each([
		{
			caches: 'fresh,archive',
			view: '',
			downstreamTarget: '',
			downstreamView: '',
			resources: [
				{
					type: 'cupboard_cache',
					cache: namedCache('fresh'),
					mode: 'metadata'
				},
				{
					type: 'cupboard_cache',
					cache: namedCache('archive'),
					mode: 'metadata'
				}
			]
		},
		{
			caches: 'fresh',
			view: '',
			downstreamTarget: '',
			downstreamView: '',
			resources: [
				{ type: 'cupboard_cache', cache: namedCache('fresh'), mode: 'metadata' }
			]
		},
		{
			caches: 'fresh,builds',
			view: 'prior',
			downstreamTarget: 'https://cache.example.test/t/acme/cache/builds',
			downstreamView: 'prior',
			resources: [
				{
					type: 'cupboard_cache',
					cache: namedCache('fresh'),
					mode: 'metadata'
				},
				{
					type: 'cupboard_cache',
					cache: namedCache('builds'),
					mode: 'content'
				},
				{ type: 'cupboard_view', view: 'prior' }
			]
		}
	])(
		'exports only content resources after metadata configuration for $caches',
		async ({ caches, view, downstreamTarget, downstreamView, resources }) => {
			const directory = await mkdtemp(
				path.join(tmpdir(), 'cupboard-metadata-')
			);
			const sessions: unknown[] = [];
			try {
				await setupAction(
					{
						installDir: path.join(directory, 'bin'),
						addToPath: 'false',
						cacheUrl: 'https://cache.example.test/t/acme',
						cache: caches,
						reuseView: view,
						cacheAccessKeys: JSON.stringify(
							caches
								.split(',')
								.filter((cache) => cache !== 'builds')
								.map((cache) => ({
									cache: namedCache(cache),
									accessKey: viewAccessKey
								}))
						),
						trustedPublicKey: 'acme:AAAA'
					},
					{
						environment: {
							RUNNER_TEMP: directory,
							GITHUB_OUTPUT: path.join(directory, 'output')
						},
						reporter: createGithubReporter(),
						dependencies: {
							installRelease: () =>
								Promise.resolve({
									binaryPath: '/cupboard',
									version: 'v1.2.3',
									sourceCommit: 'd'.repeat(40)
								}),
							fetch: stubFetch(() => cacheInfoBody(40), {
								status: (url) =>
									url.includes('/cache/fresh/') ||
									url.includes('/cache/archive/')
										? 404
										: 401
							}),
							configureWithReadAccess: (_binary, inputs, target) => {
								sessions.push({
									target: target.href,
									resources: inputs.readResources
								});
								return Promise.resolve();
							}
						}
					}
				);
				const outputs = await readActionOutputs(path.join(directory, 'output'));
				expect({
					sessions,
					target: outputs['read-session-target'],
					view: outputs['read-session-view'],
					caches: outputs['read-session-caches']
				}).toStrictEqual({
					sessions: [
						{
							target: 'https://cache.example.test/t/acme/cache/fresh',
							resources
						}
					],
					target: downstreamTarget,
					view: downstreamView,
					caches: '[]'
				});
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		}
	);
	it.each(['content', 'metadata'] as const)(
		'passes the complete %s session and custom audience to the installed run command',
		async (mode) => {
			const directory = await mkdtemp(
				path.join(tmpdir(), 'cupboard-setup-process-')
			);
			const binary = path.join(directory, 'cupboard');
			const captured = path.join(directory, 'captured.json');
			try {
				vi.stubEnv('CUPBOARD_SETUP_CAPTURE', captured);
				await writeFile(
					binary,
					`#!${process.execPath}\nconst fs = require('node:fs'); const args = process.argv.slice(2); if (args.includes('--help')) { console.log('Usage: cupboard run [options] <url>\\n  --github-oidc\\n  --cache-metadata\\n  --read-cache <url>\\n  --read-cache-metadata <url>\\n  --audience <audience>'); } else { const payload = JSON.parse(fs.readFileSync(args.at(-1), 'utf8')); fs.writeFileSync(process.env.CUPBOARD_SETUP_CAPTURE, JSON.stringify({args: args.slice(0, args.indexOf('--')), resources: payload.readResources, audience: payload.audience})); }\n`,
					{ mode: 0o700 }
				);
				await setupAction(
					{
						installDir: path.join(directory, 'bin'),
						addToPath: 'false',
						cacheUrl: 'https://cache.example.test/t/acme',
						cache: 'builds,releases',
						reuseView: mode === 'content' ? 'prior' : '',
						...(mode === 'metadata' && {
							cacheAccessKeys: JSON.stringify(
								['builds', 'releases'].map((cache) => ({
									cache: namedCache(cache),
									accessKey: viewAccessKey
								}))
							)
						}),
						audience: 'custom-audience',
						trustedPublicKey: 'acme:AAAA'
					},
					{
						environment: {
							RUNNER_TEMP: directory,
							GITHUB_OUTPUT: path.join(directory, 'output')
						},
						reporter: createGithubReporter(),
						dependencies: {
							installRelease: () =>
								Promise.resolve({
									binaryPath: binary,
									version: 'v1.2.3',
									sourceCommit: 'd'.repeat(40)
								}),
							fetch: stubFetch(() => cacheInfoBody(40), {
								status: (url) =>
									mode === 'metadata' && url.includes('/cache/') ? 404 : 401
							})
						}
					}
				);
				expect(JSON.parse(await readFile(captured, 'utf8'))).toStrictEqual({
					args: [
						'run',
						'https://cache.example.test/t/acme/cache/builds',
						'--github-oidc',
						'--audience',
						'custom-audience',
						mode === 'content' ? '--read-cache' : '--read-cache-metadata',
						'https://cache.example.test/t/acme/cache/releases',
						...(mode === 'metadata'
							? ['--cache-metadata']
							: ['--reuse-view', 'prior'])
					],
					audience: 'custom-audience',
					resources: [
						{ type: 'cupboard_cache', cache: namedCache('builds'), mode },
						{ type: 'cupboard_cache', cache: namedCache('releases'), mode },
						...(mode === 'content'
							? [{ type: 'cupboard_view', view: 'prior' }]
							: [])
					]
				});
			} finally {
				vi.unstubAllEnvs();
				await rm(directory, { recursive: true, force: true });
			}
		}
	);
	it('preserves an accepted ambient netrc for subsequent steps', async () => {
		const directory = await mkdtemp(
			path.join(tmpdir(), 'cupboard-setup-ambient-')
		);
		const tenantUrl = new URL('https://cache.example.test/t/acme');
		const netrcFile = path.join(directory, 'custom-netrc');
		const environmentFile = path.join(directory, 'github-env');
		const outputFile = path.join(directory, 'github-output');
		const inheritedConfig = `netrc-file = ${netrcFile}\nmax-jobs = 2`;
		const authorization = `Basic ${Buffer.from('alice:secret').toBase64()}`;
		const fetcher = stubFetch(() => cacheInfoBody(40), {
			status: (_url, supplied) =>
				supplied === authorization ? StatusCodes.OK : StatusCodes.UNAUTHORIZED
		});

		try {
			await writeFile(
				netrcFile,
				'machine cache.example.test login alice password secret\n'
			);
			vi.stubEnv('NIX_CONFIG', inheritedConfig);

			await setupAction(
				{
					installDir: path.join(directory, 'bin'),
					addToPath: 'false',
					cacheUrl: tenantUrl.href,
					cache: 'builds',
					trustedPublicKey: 'acme:AAAA'
				},
				{
					environment: {
						RUNNER_TEMP: directory,
						GITHUB_ENV: environmentFile,
						GITHUB_OUTPUT: outputFile,
						NIX_CONFIG: inheritedConfig
					},
					reporter: createGithubReporter(),
					dependencies: {
						installRelease: () =>
							Promise.resolve({
								binaryPath: path.join(directory, 'bin', 'cupboard'),
								version: 'v1.2.3',
								sourceCommit: 'd'.repeat(40)
							}),
						fetch: fetcher
					}
				}
			);

			const outputs = await readActionOutputs(outputFile);
			const generatedConfigFile = outputs['nix-config-file'];

			if (generatedConfigFile === undefined) {
				throw new Error('setup did not output the generated Nix config path');
			}

			const exportedConfig = await readEnvironmentValue(environmentFile);
			vi.stubEnv('NIX_CONFIG', exportedConfig);
			const subsequent = await withReadAuthentication(fetcher, { tenantUrl })(
				new URL(`${tenantUrl.href}/cache/builds/nix-cache-info`)
			);

			expect({
				exportedConfig,
				generatedConfig: await readFile(generatedConfigFile, 'utf8'),
				target: outputs['read-session-target'],
				view: outputs['read-session-view'],
				subsequentStatus: subsequent.status
			}).toStrictEqual({
				exportedConfig: `${inheritedConfig}\ninclude ${generatedConfigFile}\n`,
				generatedConfig:
					'extra-substituters = https://cache.example.test/t/acme/cache/builds\nextra-trusted-public-keys = acme:AAAA\n',
				target: '',
				view: '',
				subsequentStatus: StatusCodes.OK
			});
		} finally {
			vi.unstubAllEnvs();
			await rm(directory, { recursive: true, force: true });
		}
	});

	it.each([
		{ caches: 'builds,release', state: 'existing' },
		{ caches: 'release,builds', state: 'existing' },
		{ caches: 'builds,release', state: 'absent' },
		{ caches: 'release,builds', state: 'absent' }
	] as const)(
		'acquires all configured destinations with $caches and $state state',
		async ({ caches, state }) => {
			const directory = await mkdtemp(
				path.join(tmpdir(), 'cupboard-setup-mixed-')
			);
			const outputFile = path.join(directory, 'github-output');
			const sessions: unknown[] = [];
			const fetcher = stubFetch(() => cacheInfoBody(40), {
				status: (url) =>
					url.includes('/cache/builds/')
						? StatusCodes.UNAUTHORIZED
						: StatusCodes.OK
			});

			try {
				await setupAction(
					{
						installDir: path.join(directory, 'bin'),
						addToPath: 'false',
						cacheUrl: 'https://cache.example.test/t/acme',
						cache: caches,
						trustedPublicKey: 'acme:AAAA'
					},
					{
						environment: {
							RUNNER_TEMP: directory,
							GITHUB_ENV: path.join(directory, 'github-env'),
							GITHUB_OUTPUT: outputFile,
							NIX_CONFIG: 'max-jobs = 2'
						},
						reporter: createGithubReporter(),
						dependencies: {
							installRelease: () =>
								Promise.resolve({
									binaryPath: path.join(directory, 'bin', 'cupboard'),
									version: 'v1.2.3',
									sourceCommit: 'd'.repeat(40)
								}),
							fetch: fetcher,
							configureWithReadAccess: async (
								_binaryPath,
								inputs,
								target,
								view
							) => {
								sessions.push({
									target: target.href,
									view,
									resources: inputs.readResources
								});
								const payloadFile = path.join(directory, 'payload.json');
								const factsFile = path.join(directory, 'facts.json');

								await writeFile(
									factsFile,
									JSON.stringify({
										authorization_details: [],
										read_resources: inputs.readResources?.map((resource) => ({
											...resource,
											state:
												state === 'absent'
													? {
															kind: 'absent',
															firstWrite: { access: 'public', priority: 40 }
														}
													: {
															kind: 'existing',
															access: 'private',
															priority: 40
														}
										}))
									})
								);
								await writeFile(
									payloadFile,
									JSON.stringify({ ...inputs, cacheUrl: inputs.cacheUrl.href })
								);
								await setupConfigureAction(payloadFile, {
									environment: {
										...inputs.environment,
										NIX_CONFIG:
											'max-jobs = 2\nnetrc-file = /temporary/session-netrc',
										CUPBOARD_READ_ACCESS_FILE: factsFile
									},
									reporter: createGithubReporter(),
									dependencies: { fetch: fetcher }
								});
							}
						}
					}
				);

				const outputs = await readActionOutputs(outputFile);
				const configFile = outputs['nix-config-file'];

				if (configFile === undefined) {
					throw new Error('setup did not output the generated Nix config path');
				}

				expect({
					sessions,
					target: outputs['read-session-target'],
					view: outputs['read-session-view'],
					exportedConfig: await readEnvironmentValue(
						path.join(directory, 'github-env')
					),
					config: await readFile(configFile, 'utf8')
				}).toStrictEqual({
					sessions: [
						{
							target: 'https://cache.example.test/t/acme/cache/builds',
							view: '',
							resources: [
								{
									type: 'cupboard_cache',
									cache: namedCache('builds'),
									mode: 'content'
								},
								{
									type: 'cupboard_cache',
									cache: namedCache('release'),
									mode: 'content'
								}
							]
						}
					],
					target: 'https://cache.example.test/t/acme/cache/builds',
					view: '',
					exportedConfig: `max-jobs = 2\ninclude ${configFile}\n`,
					config: `extra-substituters = ${caches
						.split(',')
						.map((cache) => `https://cache.example.test/t/acme/cache/${cache}`)
						.join(' ')}\nextra-trusted-public-keys = acme:AAAA\n`
				});
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		}
	);

	it('configures all private caches and the reuse view in one read session', async () => {
		const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-union-'));
		const sessions: unknown[] = [];
		try {
			await setupAction(
				{
					installDir: path.join(directory, 'bin'),
					addToPath: 'false',
					cacheUrl: 'https://cache.example.test/t/acme',
					cache: 'builds,release',
					includeDefaultCache: 'true',
					reuseView: 'prior',
					audience: 'custom-audience',
					trustedPublicKey: 'acme:AAAA'
				},
				{
					environment: {
						RUNNER_TEMP: directory,
						GITHUB_OUTPUT: path.join(directory, 'outputs')
					},
					reporter: createGithubReporter(),
					dependencies: {
						installRelease: () =>
							Promise.resolve({
								binaryPath: '/cupboard',
								version: 'v1.2.3',
								sourceCommit: 'd'.repeat(40)
							}),
						fetch: stubFetch(() => cacheInfoBody(40), { status: () => 401 }),
						configureWithReadAccess: (_binary, inputs, target, view) => {
							sessions.push({
								target: target.href,
								view,
								audience: inputs.audience,
								resources: inputs.readResources
							});
							return Promise.resolve();
						}
					}
				}
			);
			expect(sessions).toStrictEqual([
				{
					target: 'https://cache.example.test/t/acme',
					view: 'prior',
					audience: 'custom-audience',
					resources: [
						{ type: 'cupboard_cache', cache: defaultCache, mode: 'content' },
						{
							type: 'cupboard_cache',
							cache: namedCache('builds'),
							mode: 'content'
						},
						{
							type: 'cupboard_cache',
							cache: namedCache('release'),
							mode: 'content'
						},
						{ type: 'cupboard_view', view: 'prior' }
					]
				}
			]);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it('keeps cache credentials in a protected file and includes it by path', async () => {
		const directory = await mkdtemp(
			path.join(tmpdir(), 'cupboard-setup-config-')
		);
		const callerConfigFile = path.join(directory, 'caller-nix.conf');
		const environmentFile = path.join(directory, 'github-env');
		const outputFile = path.join(directory, 'github-output');
		const accessKey = viewAccessKey;
		const privateUrl =
			'https://cupboard:falcon-secret@cache.example.test/t/acme/cache/falcon';

		await setupAction(
			{
				installDir: path.join(directory, 'bin'),
				addToPath: 'false',
				cacheUrl: 'https://cache.example.test/t/acme',
				cache: 'release',
				cacheAccessKeys: JSON.stringify([
					{ cache: namedCache('release'), accessKey }
				]),
				privateSubstituters: privateUrl,
				trustedPublicKey: 'acme:AAAA',
				nixConfigFile: callerConfigFile
			},
			{
				environment: {
					RUNNER_TEMP: directory,
					GITHUB_ENV: environmentFile,
					GITHUB_OUTPUT: outputFile
				},
				reporter: createGithubReporter(),
				dependencies: {
					installRelease: () =>
						Promise.resolve({
							binaryPath: path.join(directory, 'bin', 'cupboard'),
							version: 'v1.2.3',
							sourceCommit: 'd'.repeat(40)
						}),
					fetch: stubFetch(() => cacheInfoBody(40))
				}
			}
		);

		const outputs = await readActionOutputs(outputFile);
		const generatedConfigFile = outputs['nix-config-file'];

		if (generatedConfigFile === undefined) {
			throw new Error('setup did not output the generated Nix config path');
		}

		const credentialUrl = `https://cupboard:${accessKey}@cache.example.test/t/acme/cache/release`;
		const generatedConfig = await readFile(generatedConfigFile, 'utf8');
		const environmentConfig = await readEnvironmentValue(environmentFile);
		const callerConfig = await readFile(callerConfigFile, 'utf8');
		const generatedConfigStats = await stat(generatedConfigFile);

		expect({
			generatedDirectory: path.dirname(generatedConfigFile),
			generatedNameMatches:
				/^cupboard-nix-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\.conf$/u.test(
					path.basename(generatedConfigFile)
				),
			generatedMode: generatedConfigStats.mode & 0o777,
			generatedConfig,
			environmentConfig,
			callerConfig
		}).toStrictEqual({
			generatedDirectory: path.resolve(directory),
			generatedNameMatches: true,
			generatedMode: 0o600,
			generatedConfig: `extra-substituters = ${credentialUrl} ${privateUrl}\nextra-trusted-public-keys = acme:AAAA\n`,
			environmentConfig: `include ${generatedConfigFile}\n`,
			callerConfig: `!include ${generatedConfigFile}\n`
		});
	});

	it('requests the read session for a challenged cache even with a public default', async () => {
		const directory = await mkdtemp(
			path.join(tmpdir(), 'cupboard-setup-config-')
		);
		const outputFile = path.join(directory, 'github-output');
		const readSessions: string[] = [];

		try {
			await setupAction(
				{
					installDir: path.join(directory, 'bin'),
					addToPath: 'false',
					cacheUrl: 'https://cache.example.test/t/acme',
					cache: 'fresh',
					trustedPublicKey: 'acme:AAAA',
					nixConfigFile: path.join(directory, 'caller-nix.conf')
				},
				{
					environment: {
						RUNNER_TEMP: directory,
						GITHUB_ENV: path.join(directory, 'github-env'),
						GITHUB_OUTPUT: outputFile
					},
					reporter: createGithubReporter(),
					dependencies: {
						installRelease: () =>
							Promise.resolve({
								binaryPath: path.join(directory, 'bin', 'cupboard'),
								version: 'v1.2.3',
								sourceCommit: 'd'.repeat(40)
							}),
						fetch: stubFetch(() => cacheInfoBody(40), {
							status: (url) =>
								url.includes('/cache/fresh')
									? StatusCodes.UNAUTHORIZED
									: StatusCodes.OK
						}),
						configureWithReadAccess: (_binaryPath, _inputs, target) => {
							readSessions.push(canonicalHref(target));
							return Promise.resolve();
						}
					}
				}
			);

			const outputs = await readActionOutputs(outputFile);

			expect({
				target: outputs['read-session-target'],
				view: outputs['read-session-view'],
				readSessions
			}).toStrictEqual({
				target: 'https://cache.example.test/t/acme/cache/fresh',
				view: '',
				readSessions: ['https://cache.example.test/t/acme/cache/fresh']
			});
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it('validates a challenged cache against authenticated facts inside the owned operation', async () => {
		const directory = await mkdtemp(
			path.join(tmpdir(), 'cupboard-setup-config-')
		);

		try {
			await expect(
				setupAction(
					{
						installDir: path.join(directory, 'bin'),
						addToPath: 'false',
						cacheUrl: 'https://cache.example.test/t/acme',
						cache: 'fresh',
						cacheAccessMode: 'private',
						trustedPublicKey: 'acme:AAAA',
						nixConfigFile: path.join(directory, 'caller-nix.conf')
					},
					{
						environment: {
							RUNNER_TEMP: directory,
							GITHUB_ENV: path.join(directory, 'github-env'),
							GITHUB_OUTPUT: path.join(directory, 'github-output')
						},
						reporter: createGithubReporter(),
						dependencies: {
							installRelease: () =>
								Promise.resolve({
									binaryPath: path.join(directory, 'bin', 'cupboard'),
									version: 'v1.2.3',
									sourceCommit: 'd'.repeat(40)
								}),
							fetch: stubFetch(() => cacheInfoBody(40), {
								status: (url) =>
									url.includes('/cache/fresh')
										? StatusCodes.UNAUTHORIZED
										: StatusCodes.OK
							}),
							configureWithReadAccess: async (_binaryPath, inputs) => {
								const factsFile = path.join(directory, 'facts.json');
								const payloadFile = path.join(directory, 'payload.json');

								await writeFile(
									factsFile,
									JSON.stringify({
										authorization_details: [],
										read_resources: [
											{
												type: 'cupboard_cache',
												cache: namedCache('fresh'),
												mode: 'content',
												state: {
													kind: 'absent',
													firstWrite: { access: 'public', priority: 40 }
												}
											}
										]
									})
								);
								await writeFile(
									payloadFile,
									JSON.stringify({ ...inputs, cacheUrl: inputs.cacheUrl.href })
								);
								await setupConfigureAction(payloadFile, {
									environment: {
										...inputs.environment,
										CUPBOARD_READ_ACCESS_FILE: factsFile
									}
								});
							}
						}
					}
				)
			).rejects.toThrow('has public access; private access is required');
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it('refuses an access key that the cache rejects', async () => {
		const directory = await mkdtemp(
			path.join(tmpdir(), 'cupboard-setup-config-')
		);

		try {
			await expect(
				setupAction(
					{
						installDir: path.join(directory, 'bin'),
						addToPath: 'false',
						cacheUrl: 'https://cache.example.test/t/acme',
						cache: 'fresh',
						trustedPublicKey: 'acme:AAAA',
						nixConfigFile: path.join(directory, 'caller-nix.conf')
					},
					{
						environment: {
							ACCESS_KEY: destinationAccessKey,
							RUNNER_TEMP: directory,
							GITHUB_ENV: path.join(directory, 'github-env'),
							GITHUB_OUTPUT: path.join(directory, 'github-output')
						},
						reporter: createGithubReporter(),
						dependencies: {
							installRelease: () =>
								Promise.resolve({
									binaryPath: path.join(directory, 'bin', 'cupboard'),
									version: 'v1.2.3',
									sourceCommit: 'd'.repeat(40)
								}),
							fetch: stubFetch(() => cacheInfoBody(40), {
								status: () => StatusCodes.UNAUTHORIZED
							})
						}
					}
				)
			).rejects.toBeInstanceOf(AccessKeyRejectedError);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
});

describe('setupAction cancellation', () => {
	it('preserves an in-flight probe abort and writes no Nix configuration', async () => {
		const directory = await mkdtemp(
			path.join(tmpdir(), 'cupboard-setup-abort-')
		);
		const environmentFile = path.join(directory, 'github-env');
		const outputFile = path.join(directory, 'github-output');
		const controller = new AbortController();
		const reason = new Error('cancel setup configuration');
		const started = Promise.withResolvers<undefined>();
		const sourceCommit = 'a'.repeat(40);
		const fetcher: typeof fetch = (_input, init) =>
			new Promise((_resolve, reject) => {
				const signal = init?.signal;

				if (signal === undefined || signal === null) {
					reject(new Error('expected a setup cancellation signal'));
					return;
				}

				started.resolve(undefined);
				signal.addEventListener(
					'abort',
					() => {
						reject(reason);
					},
					{ once: true }
				);
			});
		const pending = setupAction(
			{
				cupboard: JSON.stringify({
					kind: 'source',
					repository: 'owner/cupboard',
					sourceCommit
				}),
				installDir: path.join(directory, 'bin'),
				addToPath: 'false',
				cacheUrl: 'https://cache.example.test/t/acme'
			},
			{
				environment: {
					RUNNER_TEMP: directory,
					GITHUB_ACTION_PATH: directory,
					GITHUB_ENV: environmentFile,
					GITHUB_OUTPUT: outputFile
				},
				reporter: createGithubReporter(),
				dependencies: {
					signal: controller.signal,
					fetch: fetcher,
					acquire: () =>
						Promise.resolve({
							binaryPath: '/nix/store/cupboard/bin/cupboard',
							cupboard: {
								kind: 'source',
								repository: 'owner/cupboard',
								sourceCommit
							}
						})
				}
			}
		);

		await started.promise;
		controller.abort(reason);

		await expect(pending).rejects.toBe(reason);
		expect({
			environmentFile: await isPathPresent(environmentFile),
			configFiles: readdirSync(directory).filter((entry) =>
				entry.startsWith('cupboard-nix-')
			)
		}).toStrictEqual({ environmentFile: false, configFiles: [] });
	});
});

describe('additional runner read caches', () => {
	it.each([
		{
			cache: '',
			destinationName: '',
			cacheUrl: 'https://cache.example.test/t/acme'
		},
		{
			cache: 'builds',
			destinationName: 'builds',
			cacheUrl: 'https://cache.example.test/t/acme'
		},
		{
			cache: '',
			destinationName: 'builds',
			cacheUrl: 'https://cache.example.test/t/acme/cache/builds'
		}
	])(
		'keeps destination $cacheUrl ($cache) separate from additional cache reads',
		async ({ cache, destinationName, cacheUrl }) => {
			const directory = await mkdtemp(
				path.join(tmpdir(), 'cupboard-additional-read-')
			);
			const environment = {
				RUNNER_TEMP: directory,
				GITHUB_ENV: path.join(directory, 'env'),
				GITHUB_OUTPUT: path.join(directory, 'output')
			};
			const ambientOutput = path.join(directory, 'ambient-output');
			const ambientEnvironment = path.join(directory, 'ambient-env');
			const base = 'https://cache.example.test/t/acme';
			const destination =
				destinationName === '' ? defaultCache : namedCache(destinationName);
			const destinationUrl =
				destinationName === '' ? base : `${base}/cache/${destinationName}`;
			const requests: unknown[] = [];
			const resources = [
				{
					type: 'cupboard_cache',
					cache: namedCache('falcon'),
					mode: 'content'
				},
				{ type: 'cupboard_cache', cache: destination, mode: 'content' },
				{ type: 'cupboard_cache', cache: namedCache('extra'), mode: 'content' },
				{ type: 'cupboard_view', view: 'prior' }
			];
			try {
				await writeFile(ambientOutput, 'ambient-output=unchanged\n');
				await writeFile(ambientEnvironment, 'ambient-environment=unchanged\n');
				vi.stubEnv('GITHUB_OUTPUT', ambientOutput);
				vi.stubEnv('GITHUB_ENV', ambientEnvironment);
				await setupAction(
					{
						installDir: path.join(directory, 'bin'),
						addToPath: 'false',
						cacheUrl,
						cache,
						reuseView: 'prior',
						trustedPublicKey: 'acme:AAAA',
						readCaches: `${base}/cache/falcon\n${base}/cache/extra\n${base}/cache/falcon\n${destinationUrl}`
					},
					{
						environment,
						reporter: createGithubReporter(),
						dependencies: {
							installRelease: () =>
								Promise.resolve({
									binaryPath: '/installed/cupboard',
									version: 'v1.2.3',
									sourceCommit: 'd'.repeat(40)
								}),
							fetch: stubFetch(
								(url) => cacheInfoBody(url.includes('/reuse/') ? 50 : 10),
								{
									status: (url) =>
										url.includes('/cache/falcon/')
											? StatusCodes.UNAUTHORIZED
											: StatusCodes.OK
								}
							),
							configureWithReadAccess: async (
								_binary,
								inputs,
								target,
								view
							) => {
								const payload = path.join(directory, 'payload.json');
								await writeFile(
									payload,
									JSON.stringify({ ...inputs, cacheUrl: inputs.cacheUrl.href })
								);
								const additional = (inputs.readResources ?? []).flatMap(
									(resource) => {
										if (resource.type !== 'cupboard_cache') {
											return [];
										}
										const url = new URL(
											resource.cache.kind === 'default'
												? base
												: `${base}/cache/${resource.cache.name}`
										);
										return canonicalHref(url) === canonicalHref(target)
											? []
											: [parseTenantCacheUrl(url)];
									}
								);
								await runWithReadAccess(
									parseTenantCacheUrl(target),
									['setup-configure', payload],
									{
										githubOidc: true,
										reuseView: reuseViewNameSchema.parse(view),
										readCache: additional
									},
									{
										environment,
										storeConfig: discoverNixStoreConfig(),
										readFile: () => Promise.resolve(''),
										issue: (input) => {
											requests.push(input.resources);
											return Promise.resolve({
												user: 'cupboard-oidc',
												password: 'cupboard-access+jwt:example',
												expiresAtMs: Date.now() + 900_000,
												resources: input.resources.map(
													(resource): ReadResourceState => {
														if (resource.type === 'cupboard_view') {
															return {
																...resource,
																state: {
																	kind: 'existing',
																	access: 'public',
																	priority: cachePrioritySchema.parse(50)
																}
															};
														}
														const isFalcon =
															resource.cache.kind === 'named' &&
															resource.cache.name === 'falcon';
														return {
															...resource,
															state: {
																kind: 'existing',
																access: isFalcon ? 'private' : 'public',
																priority: cachePrioritySchema.parse(
																	isFalcon ? 80 : 10
																)
															}
														};
													}
												)
											});
										},
										runChild: async ({ environment: childEnvironment }) => {
											await setupConfigureAction(payload, {
												environment: { ...environment, ...childEnvironment },
												reporter: createGithubReporter(),
												dependencies: {
													fetch: () => {
														throw new Error(
															'All read facts must come from the session'
														);
													}
												}
											});
											return { status: 0, signal: undefined };
										}
									}
								);
							}
						}
					}
				);
				const outputs = await readActionOutputs(environment.GITHUB_OUTPUT);
				const config = outputs['nix-config-file'];
				if (config === undefined) {
					throw new Error('Expected a generated Nix configuration');
				}
				expect({
					requests,
					outputs,
					ambientOutput: await readFile(ambientOutput, 'utf8'),
					ambientEnvironment: await readFile(ambientEnvironment, 'utf8'),
					config: await readFile(config, 'utf8')
				}).toStrictEqual({
					requests: [resources],
					outputs: {
						'cupboard-path': '/installed/cupboard',
						cupboard: JSON.stringify({
							kind: 'release',
							repository: 'cupboard/cupboard',
							tag: 'v1.2.3',
							sourceCommit: 'd'.repeat(40)
						}),
						'cupboard-version': 'v1.2.3',
						'read-session-audience': '',
						'read-session-target': `${base}/cache/falcon`,
						'read-session-view': 'prior',
						'read-session-caches': JSON.stringify([
							destinationUrl,
							`${base}/cache/extra`
						]),
						'nix-config-file': config
					},
					ambientOutput: 'ambient-output=unchanged\n',
					ambientEnvironment: 'ambient-environment=unchanged\n',
					config: `extra-substituters = ${destinationUrl} ${base}/reuse/prior ${base}/cache/falcon ${base}/cache/extra\nextra-trusted-public-keys = acme:AAAA\n`
				});
			} finally {
				vi.unstubAllEnvs();
				await rm(directory, { recursive: true, force: true });
			}
		}
	);

	it.each([
		{ readCaches: 'not-a-url' },
		{ readCaches: 'https://cache.example.test/t/other/cache/falcon' },
		{ readCaches: 'https://other.example.test/t/acme/cache/falcon' },
		{
			readCaches: 'https://alice:secret@cache.example.test/t/acme/cache/falcon'
		},
		{ readCaches: 'https://cache.example.test/t/acme/reuse/prior' },
		{ readCaches: 'https://cache.example.test/t/acme/cache/falcon?x=y' },
		{
			readCaches: 'https://cache.example.test/t/acme/cache/builds',
			cache: 'builds',
			cacheAccessKeys: JSON.stringify([
				{ cache: { kind: 'named', name: 'builds' }, accessKey: viewAccessKey }
			])
		},
		{
			cacheUrl: 'https://cache.example.test/t/acme/cache/builds',
			readCaches: 'https://cache.example.test/t/acme/cache/builds',
			cacheAccessKeys: JSON.stringify([
				{ cache: { kind: 'named', name: 'builds' }, accessKey: viewAccessKey }
			])
		},
		{
			readCaches: 'https://cache.example.test/t/acme/cache/falcon',
			privateSubstituters:
				'https://alice:secret@cache.example.test/t/acme/cache/falcon'
		},
		{
			readCaches: Array.from(
				{ length: 16 },
				(_, index) =>
					`https://cache.example.test/t/acme/cache/extra-${String(index)}`
			).join('\n')
		}
	])(
		'rejects conflicting additional resources before acquisition: %j',
		async (options) => {
			const acquire = vi.fn();
			const fetcher = vi.fn();
			let error: unknown;
			try {
				await setupAction(
					{
						cupboard: JSON.stringify({
							kind: 'source',
							repository: 'acme/cupboard',
							sourceCommit: 'a'.repeat(40)
						}),
						cacheUrl: 'https://cache.example.test/t/acme',
						...options
					},
					{
						environment: {
							RUNNER_TEMP: '/unused',
							GITHUB_ACTION_PATH: '/action'
						},
						reporter: createGithubReporter(),
						dependencies: { acquire, fetch: fetcher }
					}
				);
			} catch (error_) {
				error = error_;
			}
			expect({
				error: error instanceof Error ? error.name : error,
				acquisitions: acquire.mock.calls,
				requests: fetcher.mock.calls
			}).toStrictEqual({
				error: 'ReadCachesInvalidError',
				acquisitions: [],
				requests: []
			});
		}
	);

	it.each([
		{
			name: 'the access-key input',
			keys: { ACCESS_KEY: destinationAccessKey }
		},
		{
			name: 'a job-level CUPBOARD_ACCESS_KEY',
			keys: { CUPBOARD_ACCESS_KEY: destinationAccessKey }
		}
	])('rejects read caches alongside $name', ({ keys }) => {
		expect(() =>
			resolveSetupInputs(
				{
					cacheUrl: 'https://cache.example.test/t/acme',
					readCaches: 'https://cache.example.test/t/acme/cache/falcon'
				},
				{ RUNNER_TEMP: '/unused', ...keys }
			)
		).toThrow(ReadCachesInvalidError);
	});

	it('accepts sixteen resources after deduplicating additional URLs', () => {
		const names = Array.from(
			{ length: 15 },
			(_, index) => `extra-${String(index)}`
		);
		const inputs = resolveSetupInputs(
			{
				cacheUrl: 'https://cache.example.test/t/acme',
				readCaches: [...names, ...names]
					.map((name) => `https://cache.example.test/t/acme/cache/${name}`)
					.join('\n')
			},
			{ RUNNER_TEMP: '/unused' }
		);
		expect({ caches: inputs.caches, reads: inputs.readCaches }).toStrictEqual({
			caches: [{ cache: defaultCache }],
			reads: names.map((name) => namedCache(name))
		});
	});

	it('accepts the actual setup parser flag and refuses a missing tenant before work', async () => {
		const program = new Command()
			.exitOverride()
			.configureOutput({ writeErr: vi.fn() });
		registerSetupCommand(program, { RUNNER_TEMP: '/unused' });
		await expect(
			program.parseAsync(
				[
					'setup',
					'--read-caches',
					'https://cache.example.test/t/acme/cache/falcon'
				],
				{ from: 'user' }
			)
		).rejects.toMatchObject({ name: 'ReadCachesInvalidError', exitCode: 2 });
	});
});

describe('cross-tenant setup', () => {
	it.each(['content', 'metadata'] as const)(
		'parses and configures an explicit other-tenant URL alongside %s access',
		async (mode) => {
			const directory = await mkdtemp(
				path.join(tmpdir(), 'cupboard-other-tenant-')
			);
			const environment = {
				RUNNER_TEMP: directory,
				GITHUB_OUTPUT: path.join(directory, 'output'),
				...(mode === 'metadata' && {
					CACHE_ACCESS_KEYS: JSON.stringify([
						{ cache: namedCache('builds'), accessKey: viewAccessKey }
					])
				})
			};
			const partner =
				'https://cupboard:partner%2Fsecret@cache.example.test/t/partner/cache/deps';
			const sessions: unknown[] = [];
			try {
				const program = new Command();
				registerSetupCommand(program, environment);
				const setup = program.commands[0];
				if (setup === undefined) {
					throw new Error('The setup command must be registered');
				}
				setup.parseOptions([
					'--install-dir',
					path.join(directory, 'bin'),
					'--add-to-path',
					'false',
					'--cache-url',
					'https://cache.example.test/t/acme',
					'--cache',
					'builds',
					'--private-substituters',
					partner,
					'--trusted-public-key',
					'acme:AAAA'
				]);
				await setupAction(setup.opts<SetupOptions>(), {
					environment,
					reporter: createGithubReporter(),
					dependencies: {
						installRelease: () =>
							Promise.resolve({
								binaryPath: '/cupboard',
								version: 'v1.2.3',
								sourceCommit: 'd'.repeat(40)
							}),
						fetch: stubFetch(() => cacheInfoBody(40), {
							status: (url) =>
								mode === 'metadata' && url.includes('/cache/builds/')
									? 404
									: 401
						}),
						configureWithReadAccess: async (_binary, inputs, target) => {
							sessions.push({
								target: target.href,
								resources: inputs.readResources
							});
							const payload = path.join(directory, 'payload.json');
							const facts = path.join(directory, 'facts.json');
							await writeFile(
								payload,
								JSON.stringify({
									...inputs,
									cacheUrl: inputs.cacheUrl.href,
									privateSubstituters: inputs.privateSubstituters.map(
										(url) => url.href
									)
								})
							);
							await writeFile(
								facts,
								JSON.stringify({
									authorization_details: [],
									read_resources: inputs.readResources?.map((resource) => ({
										...resource,
										state: { kind: 'existing', access: 'private', priority: 40 }
									}))
								})
							);
							await setupConfigureAction(payload, {
								environment: {
									...environment,
									CUPBOARD_READ_ACCESS_FILE: facts
								},
								reporter: createGithubReporter(),
								dependencies: {
									fetch: () => {
										throw new Error(
											'Private substituters must keep their URL credentials and remain outside the OIDC session'
										);
									}
								}
							});
						}
					}
				});
				const outputs = await readActionOutputs(environment.GITHUB_OUTPUT);
				const config = outputs['nix-config-file'];
				if (config === undefined) {
					throw new Error('Setup must output its generated configuration');
				}
				expect({
					sessions,
					config: await readFile(config, 'utf8'),
					target: outputs['read-session-target']
				}).toStrictEqual({
					sessions: [
						{
							target: 'https://cache.example.test/t/acme/cache/builds',
							resources: [
								{ type: 'cupboard_cache', cache: namedCache('builds'), mode }
							]
						}
					],
					config: `extra-substituters = https://${mode === 'metadata' ? `cupboard:${viewAccessKey}@` : ''}cache.example.test/t/acme/cache/builds ${partner}\nextra-trusted-public-keys = acme:AAAA\n`,
					target:
						mode === 'metadata'
							? ''
							: 'https://cache.example.test/t/acme/cache/builds'
				});
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		}
	);

	it.each([
		'https://cache.example.test/t/other/cache/builds',
		'https://alice@cache.example.test/t/other/cache/builds',
		'https://:secret@cache.example.test/t/other/cache/builds'
	])(
		'rejects an incomplete other-tenant private URL before acquisition: %s',
		async (url) => {
			const acquire = vi.fn();
			await expect(
				setupAction(
					{
						installDir: '/unused',
						cacheUrl: 'https://cache.example.test/t/acme',
						privateSubstituters: url
					},
					{
						environment: {},
						reporter: createGithubReporter(),
						dependencies: { installRelease: acquire }
					}
				)
			).rejects.toThrow('private-substituters');
			expect(acquire.mock.calls).toStrictEqual([]);
		}
	);
});

describe('resolveSetupInputs access key', () => {
	it.each([
		{
			name: 'the access-key input',
			keys: { ACCESS_KEY: destinationAccessKey }
		},
		{
			name: 'the job environment key',
			keys: { CUPBOARD_ACCESS_KEY: destinationAccessKey }
		}
	])('reads the access key from $name', ({ keys }) => {
		const inputs = resolveSetupInputs(
			{ ...baseOptions, installDir: '/opt/cupboard' },
			{ GITHUB_ACTION_REPOSITORY: 'owner/cupboard', ...keys }
		);

		expect(inputs.accessKey).toBe(destinationAccessKey);
	});

	it('refuses an access token in place of an access key', () => {
		expect(() =>
			resolveSetupInputs(
				{ ...baseOptions, installDir: '/opt/cupboard' },
				{
					GITHUB_ACTION_REPOSITORY: 'owner/cupboard',
					ACCESS_KEY: 'eyJhbGciOiJFZERTQSJ9.e30.signature'
				}
			)
		).toThrow(AccessKeyInvalidError);
	});
});

describe('resolveSetupInputs reuse view', () => {
	it('preserves the reuse-view input', () => {
		const inputs = resolveSetupInputs(
			{ ...baseOptions, reuseView: 'reuse', installDir: '/opt/cupboard' },
			{ GITHUB_ACTION_REPOSITORY: 'owner/cupboard' }
		);

		expect(inputs.reuseView).toBe('reuse');
	});
});

// Drives `setupAction` with stubbed dependencies and records the cupboard
// invocations, plus whether each ran before `configureNix` wrote its file.
async function runSetup(options: {
	readonly cacheUrl?: string;
	readonly cache?: string;
	readonly includeDefaultCache?: string;
	readonly provisionCache?: string;
	readonly cacheAccessMode?: string;
	readonly provisionCacheAccess?: string;
	readonly provisionCacheTtl?: string;
	readonly provisionCacheIdleClose?: string;
	readonly audience?: string;
	readonly closedAt?: string;
	readonly existingAccess?: 'public' | 'private';
	readonly defaultAccess?: 'public' | 'private';
	readonly defaultStatus?: number;
	readonly accessKey?: string;
	readonly cacheAccessKeys?: string;
	readonly reuseView?: string;
	readonly viewAccess?: 'public' | 'private';
	readonly viewStatus?: number;
	readonly expectedDestinationAuthorization?: string;
	readonly onProvision?: () => void;
	readonly malformedAccessBody?: boolean;
	readonly captureReadConfiguration?: boolean;
}): Promise<{
	readonly invocations: readonly (readonly string[])[];
	readonly wroteNixConfigFirst: readonly boolean[];
	readonly readConfigurations?: readonly {
		readonly target: string;
		readonly reuseView: string;
	}[];
}> {
	const directory = await mkdtemp(
		path.join(tmpdir(), 'cupboard-setup-provision-')
	);
	const invocations: (readonly string[])[] = [];
	const wroteNixConfigFirst: boolean[] = [];
	const readConfigurations: { target: string; reuseView: string }[] = [];
	let createdAccess: 'public' | 'private' | undefined;
	const run: NonNullable<SetupActionDependencies['run']> = (
		_binaryPath,
		arguments_
	) => {
		options.onProvision?.();
		invocations.push(arguments_);
		const access = arguments_[arguments_.indexOf('--access') + 1];

		if (access === 'public' || access === 'private') {
			createdAccess = access;
		}

		wroteNixConfigFirst.push(
			readdirSync(directory).some((entry) => entry.startsWith('cupboard-nix-'))
		);

		return Promise.resolve([
			{
				kind: 'cache',
				data: {
					scope: namedCache(options.provisionCache ?? 'pr-1'),
					access: options.existingAccess ?? createdAccess,
					priority: 40,
					storePaths: 0,
					defaultRootRetention: { kind: 'permanent' },
					grace: { kind: 'none' },
					rootRetentionOverrides: [],
					...(options.closedAt !== undefined &&
						arguments_[1] === 'create' && {
							retirementStartedAt: options.closedAt
						})
				}
			}
		]);
	};

	try {
		await setupAction(
			{
				installDir: path.join(directory, 'bin'),
				addToPath: 'false',
				cacheUrl: 'https://cache.example.test/t/acme',
				cache: 'pr-1',
				trustedPublicKey: 'acme:AAAA',
				...options
			},
			{
				environment: {
					RUNNER_TEMP: directory,
					GITHUB_ENV: path.join(directory, 'github-env'),
					GITHUB_OUTPUT: path.join(directory, 'github-output'),
					...(options.accessKey !== undefined && {
						ACCESS_KEY: options.accessKey
					})
				},
				reporter: createGithubReporter(),
				dependencies: {
					installRelease: () =>
						Promise.resolve({
							binaryPath: path.join(directory, 'bin', 'cupboard'),
							version: 'v1.2.3',
							sourceCommit: 'd'.repeat(40)
						}),
					run,
					configureWithReadAccess: async (
						_binaryPath,
						inputs,
						target,
						reuseView
					) => {
						readConfigurations.push({
							target: canonicalHref(target),
							reuseView
						});

						if (options.defaultStatus === StatusCodes.NOT_FOUND) {
							throw new CacheAccessProbeError(
								`${inputs.cacheUrl.href}/nix-cache-info`,
								StatusCodes.NOT_FOUND
							);
						}
						const payloadFile = path.join(directory, 'payload.json');
						const factsFile = path.join(directory, 'facts.json');
						const facts = [
							...inputs.caches
								.filter(
									(selection) =>
										selection.credential === undefined &&
										inputs.accessKey === ''
								)
								.map((selection) => ({
									type: 'cupboard_cache',
									cache: selection.cache,
									mode: 'content',
									state:
										options.existingAccess === undefined
											? {
													kind: 'absent',
													firstWrite: {
														access: options.defaultAccess ?? 'public',
														priority: 40
													}
												}
											: {
													kind: 'existing',
													access: options.existingAccess,
													priority: 40
												}
								})),
							...(inputs.reuseView !== '' && inputs.accessKey === ''
								? [
										{
											type: 'cupboard_view',
											view: inputs.reuseView,
											state:
												options.viewStatus === 404
													? { kind: 'absent' }
													: {
															kind: 'existing',
															access: options.viewAccess ?? 'public',
															priority: 80
														}
										}
									]
								: [])
						];

						await writeFile(
							factsFile,
							JSON.stringify({
								read_resources: facts,
								authorization_details: []
							})
						);
						await writeFile(
							payloadFile,
							JSON.stringify({
								...inputs,
								cacheUrl: inputs.cacheUrl.href,
								privateSubstituters: inputs.privateSubstituters.map(
									(url) => url.href
								)
							})
						);
						await setupConfigureAction(payloadFile, {
							environment: {
								...inputs.environment,
								CUPBOARD_READ_ACCESS_FILE: factsFile
							},
							reporter: createGithubReporter(),
							dependencies: {
								run,
								fetch: stubFetch(
									(url) => cacheInfoBody(url.includes('/reuse/') ? 80 : 40),
									{
										status: (url, authorization) => {
											if (url.includes('/cache/pr-1/')) {
												if (
													createdAccess === undefined &&
													options.existingAccess === undefined
												) {
													return 404;
												}

												if (
													authorization === undefined &&
													options.cacheAccessKeys !== undefined &&
													options.existingAccess === 'private'
												) {
													return 401;
												}
											}

											return 200;
										}
									}
								)
							}
						});
					},
					fetch: stubFetch(
						(url) =>
							options.malformedAccessBody &&
							url.endsWith('/cache/pr-1/nix-cache-info')
								? '<html>Sign in</html>'
								: cacheInfoBody(url.includes('/reuse/') ? 80 : 40),
						{
							status: (url, authorization) => {
								if (
									url.includes('/reuse/') &&
									options.viewStatus !== undefined
								) {
									return options.viewStatus;
								}
								const challengedPrivateStatus = () =>
									authorization === undefined
										? StatusCodes.UNAUTHORIZED
										: StatusCodes.OK;

								if (url.endsWith('/cache/pr-1/nix-cache-info')) {
									const access = options.existingAccess ?? createdAccess;

									if (
										access === 'private' &&
										options.expectedDestinationAuthorization !== undefined &&
										authorization !== options.expectedDestinationAuthorization
									) {
										return StatusCodes.UNAUTHORIZED;
									}
									if (access === undefined) {
										return StatusCodes.NOT_FOUND;
									}

									return access === 'private'
										? challengedPrivateStatus()
										: StatusCodes.OK;
								}
								if (
									!url.includes('/reuse/') &&
									options.defaultStatus !== undefined
								) {
									return options.defaultStatus;
								}

								if (
									(url.includes('/reuse/') &&
										options.viewAccess === 'private') ||
									(url.endsWith('/nix-cache-info') &&
										!url.includes('/cache/') &&
										options.defaultAccess === 'private')
								) {
									return challengedPrivateStatus();
								}

								return StatusCodes.OK;
							}
						}
					)
				}
			}
		);

		return {
			invocations,
			wroteNixConfigFirst,
			...(options.captureReadConfiguration && { readConfigurations })
		};
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

describe('setup access keys', () => {
	it('reads secret inputs from the action environment without arguments', () => {
		const inputs = resolveSetupInputs(
			{ cache: 'builds' },
			{
				RUNNER_TEMP: '/runner/temp',
				GH_TOKEN: 'github-secret',
				ACCESS_KEY: destinationAccessKey,
				CACHE_ACCESS_KEYS: JSON.stringify([
					{ cache: namedCache('builds'), accessKey: viewAccessKey }
				])
			}
		);
		expect({
			githubToken: inputs.githubToken,
			accessKey: inputs.accessKey,
			caches: inputs.caches
		}).toStrictEqual({
			githubToken: 'github-secret',
			accessKey: destinationAccessKey,
			caches: [
				{
					cache: namedCache('builds'),
					credential: {
						user: readUserInputSchema.parse('cupboard'),
						password: viewAccessKey
					}
				}
			]
		});
	});
});

describe('setupAction cache provisioning', () => {
	it.each([
		{ alias: undefined, provisioning: false, modern: 'public', warned: false },
		{ alias: '', provisioning: false, modern: undefined, warned: false },
		{ alias: 'public', provisioning: false, modern: undefined, warned: true },
		{ alias: 'public', provisioning: true, modern: undefined, warned: true },
		{ alias: 'public', provisioning: true, modern: 'public', warned: true }
	])('warns for the provisioning alias: %j', async (selection) => {
		const warnings: string[] = [];
		const canWriteStream = vi
			.spyOn(process.stderr, 'write')
			.mockImplementation((value) => {
				warnings.push(String(value));
				return true;
			});

		try {
			const result = await runSetup({
				provisionCacheAccess: selection.alias,
				cacheAccessMode: selection.modern,
				existingAccess: 'public',
				...(selection.provisioning && { provisionCache: 'pr-1' })
			});

			expect({ result, warnings }).toStrictEqual({
				result: {
					invocations: selection.provisioning
						? [
								[
									'cache',
									'create',
									'https://cache.example.test/t/acme',
									'pr-1',
									'--github-oidc',
									'--if-absent',
									'--access',
									'public'
								]
							]
						: [],
					wroteNixConfigFirst: selection.provisioning ? [false] : []
				},
				warnings: selection.warned
					? [
							'::warning::provision-cache-access is deprecated and only applies with provision-cache. Use cache-access-mode to require access for an existing cache.\n'
						]
					: []
			});
		} finally {
			canWriteStream.mockRestore();
		}
	});

	it.each(['cache-access-keys'] as const)(
		'uses %s ahead of a distinct tenant access key during provisioning',
		async () => {
			const result = await runSetup({
				provisionCache: 'pr-1',
				existingAccess: 'private',
				cacheAccessMode: 'private',
				accessKey: destinationAccessKey,
				cacheAccessKeys: JSON.stringify([
					{ cache: namedCache('pr-1'), accessKey: viewAccessKey }
				]),
				expectedDestinationAuthorization: accessKeyAuthorization(viewAccessKey)
			});

			expect(result).toStrictEqual({
				invocations: [
					[
						'cache',
						'create',
						'https://cache.example.test/t/acme',
						'pr-1',
						'--github-oidc',
						'--if-absent',
						'--access',
						'private'
					]
				],
				wroteNixConfigFirst: [false]
			});
		}
	);

	it('refuses a configured missing reuse view before provisioning', async () => {
		let provisions = 0;

		await expect(
			runSetup({
				provisionCache: 'pr-1',
				reuseView: 'prior',
				viewStatus: 404,
				onProvision: () => {
					provisions++;
				}
			})
		).rejects.toBeInstanceOf(CacheAccessProbeError);

		expect(provisions).toBe(0);
	});

	it.each(
		(['public', 'private'] as const).flatMap((defaultAccess) => [
			{
				cacheUrl: 'https://cache.example.test/t/acme',
				cache: 'pr-1',
				defaultAccess
			},
			{
				cacheUrl: 'https://cache.example.test/t/acme/cache/pr-1',
				cache: '',
				defaultAccess
			}
		])
	)(
		'configures an absent named cache at $cacheUrl with inherited $defaultAccess access without creating it',
		async (target) => {
			expect(
				await runSetup({
					...target,
					captureReadConfiguration: true
				})
			).toStrictEqual({
				invocations: [],
				wroteNixConfigFirst: [],
				readConfigurations: [
					{
						target: 'https://cache.example.test/t/acme/cache/pr-1',
						reuseView: ''
					}
				]
			});
		}
	);

	it.each([
		{
			cacheUrl: 'https://cache.example.test/t/acme',
			cache: '',
			defaultStatus: StatusCodes.NOT_FOUND
		},
		{
			cacheUrl: 'https://cache.example.test/t/acme/cache/pr-1/cache/pr-1',
			cache: ''
		},
		{ defaultStatus: StatusCodes.NOT_FOUND }
	])(
		'preserves the probe error for missing default or invalid cache URLs: %j',
		async (options) => {
			await expect(runSetup(options)).rejects.toThrow();
		}
	);

	it.each([
		{ defaultAccess: 'public', cacheAccessMode: 'private' },
		{ defaultAccess: 'private', cacheAccessMode: 'public' }
	] as const)(
		'refuses an absent cache with inherited $defaultAccess access when $cacheAccessMode is required',
		async (options) => {
			await expect(runSetup(options)).rejects.toThrow(
				`has ${options.defaultAccess} access; ${options.cacheAccessMode} access is required`
			);
		}
	);

	it.each([
		{ cacheAccessMode: 'private', existingAccess: 'public' },
		{ cacheAccessMode: 'public', existingAccess: 'private' }
	] as const)(
		'checks required $cacheAccessMode access for an existing $existingAccess cache without provisioning',
		async (selection) => {
			const provision = vi.fn();
			await expect(
				runSetup({ ...selection, onProvision: provision })
			).rejects.toThrow(
				`Cache at https://cache.example.test/t/acme/cache/pr-1 has ${selection.existingAccess} access; ${selection.cacheAccessMode} access is required.`
			);
			expect(provision.mock.calls).toStrictEqual([]);
		}
	);
	it('keeps the deprecated provisioning alias scoped to provisioning', async () => {
		expect(
			await runSetup({
				provisionCacheAccess: 'private',
				existingAccess: 'public'
			})
		).toStrictEqual({ invocations: [], wroteNixConfigFirst: [] });
	});

	it('starts an owned read session for a private destination without a reuse view', async () => {
		expect(
			await runSetup({
				existingAccess: 'private',
				captureReadConfiguration: true
			})
		).toStrictEqual({
			invocations: [],
			wroteNixConfigFirst: [],
			readConfigurations: [
				{
					target: 'https://cache.example.test/t/acme/cache/pr-1',
					reuseView: ''
				}
			]
		});
	});

	it('starts a view-only read session when the destination has its own access key', async () => {
		const cacheAccessKeys = JSON.stringify([
			{ cache: namedCache('pr-1'), accessKey: viewAccessKey }
		]);

		expect(
			await runSetup({
				existingAccess: 'private',
				reuseView: 'prior',
				viewAccess: 'private',
				captureReadConfiguration: true,
				cacheAccessKeys
			})
		).toStrictEqual({
			invocations: [],
			wroteNixConfigFirst: [],
			readConfigurations: [
				{
					target: 'https://cache.example.test/t/acme/reuse/prior',
					reuseView: ''
				}
			]
		});
	});

	it('refuses an invalid public cache-info response before creating a cache', async () => {
		await expect(
			runSetup({
				provisionCache: 'pr-1',
				existingAccess: 'public',
				malformedAccessBody: true
			})
		).rejects.toBeInstanceOf(CacheInfoInvalidError);
	});
	it.each([
		{ provisionCacheAccess: 'public', viewAccess: 'private' },
		{ provisionCacheAccess: 'private', viewAccess: 'public' }
	] as const)(
		'refuses $provisionCacheAccess creation against a $viewAccess reuse view',
		async ({ provisionCacheAccess, viewAccess }) => {
			await expect(
				runSetup({
					provisionCache: 'pr-1',
					provisionCacheAccess,
					reuseView: 'prior',
					viewAccess
				})
			).rejects.toThrow(
				`Reuse view "prior" has ${viewAccess} access; ${provisionCacheAccess} cache access is required`
			);
		}
	);
	it('keeps an existing private cache after its static secret is removed', async () => {
		expect(
			await runSetup({
				provisionCache: 'pr-1',
				existingAccess: 'private'
			})
		).toStrictEqual({
			invocations: [
				[
					'cache',
					'create',
					'https://cache.example.test/t/acme',
					'pr-1',
					'--github-oidc',
					'--if-absent',
					'--access',
					'private'
				]
			],
			wroteNixConfigFirst: [false]
		});
	});

	it('inherits the default cache access even with an access key', async () => {
		expect(
			await runSetup({
				provisionCache: 'pr-1',
				accessKey: destinationAccessKey
			})
		).toStrictEqual({
			invocations: [
				[
					'cache',
					'create',
					'https://cache.example.test/t/acme',
					'pr-1',
					'--github-oidc',
					'--if-absent',
					'--access',
					'public'
				]
			],
			wroteNixConfigFirst: [false]
		});
	});

	it('inherits private access from the default cache without static credentials', async () => {
		expect(
			await runSetup({
				provisionCache: 'pr-1',
				defaultAccess: 'private'
			})
		).toStrictEqual({
			invocations: [
				[
					'cache',
					'create',
					'https://cache.example.test/t/acme',
					'pr-1',
					'--github-oidc',
					'--if-absent',
					'--access',
					'private'
				]
			],
			wroteNixConfigFirst: [false]
		});
	});

	it('refuses an explicit public policy for an existing private cache', async () => {
		await expect(
			runSetup({
				provisionCache: 'pr-1',
				provisionCacheAccess: 'public',
				existingAccess: 'private'
			})
		).rejects.toThrow('has private access; public access is required');
	});

	it('refuses a previously public cache before configuring private publication', async () => {
		await expect(
			runSetup({
				provisionCache: 'pr-1',
				provisionCacheAccess: 'private',
				existingAccess: 'public'
			})
		).rejects.toThrow('has public access; private access is required');
	});
	it('creates nothing when no cache is named', async () => {
		expect(await runSetup({ existingAccess: 'public' })).toStrictEqual({
			invocations: [],
			wroteNixConfigFirst: []
		});
	});

	it('creates the named cache with the run token before configuring Nix', async () => {
		expect(
			await runSetup({
				provisionCache: 'pr-1',
				provisionCacheAccess: 'public',
				provisionCacheTtl: '14d'
			})
		).toStrictEqual({
			invocations: [
				[
					'cache',
					'create',
					'https://cache.example.test/t/acme',
					'pr-1',
					'--github-oidc',
					'--if-absent',
					'--access',
					'public',
					'--root-ttl',
					'14d'
				]
			],
			wroteNixConfigFirst: [false]
		});
	});

	it.each([
		{ audience: undefined, audienceArguments: [] },
		{
			audience: 'https://audience.example.test',
			audienceArguments: ['--audience', 'https://audience.example.test']
		}
	])(
		'reopens a closed cache after creation with audience $audience',
		async ({ audience, audienceArguments }) => {
			expect(
				await runSetup({
					provisionCache: 'pr-1',
					existingAccess: 'public',
					closedAt: '2026-11-30T12:00:00.000Z',
					...(audience !== undefined && { audience })
				})
			).toStrictEqual({
				invocations: [
					[
						'cache',
						'create',
						'https://cache.example.test/t/acme',
						'pr-1',
						'--github-oidc',
						...audienceArguments,
						'--if-absent',
						'--access',
						'public'
					],
					[
						'cache',
						'reopen',
						'https://cache.example.test/t/acme',
						'pr-1',
						'--github-oidc',
						...audienceArguments
					]
				],
				wroteNixConfigFirst: [false, false]
			});
		}
	);

	it('creates the named cache with an idle lifetime', async () => {
		expect(
			await runSetup({
				provisionCache: 'pr-1',
				provisionCacheAccess: 'public',
				provisionCacheTtl: '14d',
				provisionCacheIdleClose: '14d'
			})
		).toStrictEqual({
			invocations: [
				[
					'cache',
					'create',
					'https://cache.example.test/t/acme',
					'pr-1',
					'--github-oidc',
					'--if-absent',
					'--access',
					'public',
					'--root-ttl',
					'14d',
					'--idle-close',
					'14d'
				]
			],
			wroteNixConfigFirst: [false]
		});
	});

	it('requires a tenant URL when provisioning a cache', () => {
		expect(() =>
			resolveSetupInputs(
				{
					provisionCache: 'gh-1234-pr-1',
					provisionCacheAccess: 'public',
					installDir: '/opt/cupboard'
				},
				{}
			)
		).toThrow(ProvisionCacheUrlRequiredError);
	});

	it('rejects conflicting explicit access aliases', async () => {
		await expect(
			runSetup({
				provisionCache: 'pr-1',
				cacheAccessMode: 'public',
				provisionCacheAccess: 'private'
			})
		).rejects.toThrow('specify different access modes');
	});
});

describe('including the default cache', () => {
	it.each([
		{ cache: '', includeDefaultCache: 'true', expected: [defaultCache] },
		{
			cache: 'builds, release',
			includeDefaultCache: 'true',
			expected: [defaultCache, namedCache('builds'), namedCache('release')]
		},
		{
			cache: 'default',
			includeDefaultCache: 'true',
			expected: [defaultCache, namedCache('default')]
		},
		{
			cache: 'builds, release',
			includeDefaultCache: 'false',
			expected: [namedCache('builds'), namedCache('release')]
		}
	])(
		'selects $cache with include-default-cache=$includeDefaultCache',
		({ cache, includeDefaultCache, expected }) => {
			const inputs = resolveSetupInputs(
				{ cache, includeDefaultCache },
				{ RUNNER_TEMP: '/runner/temp' }
			);
			expect(inputs.caches).toStrictEqual(expected.map((cache) => ({ cache })));
		}
	);

	it('attaches separate access keys to default and named default caches', () => {
		const inputs = resolveSetupInputs(
			{
				cache: 'default',
				includeDefaultCache: 'true',
				cacheAccessKeys: JSON.stringify([
					{ cache: defaultCache, accessKey: destinationAccessKey },
					{ cache: namedCache('default'), accessKey: viewAccessKey }
				])
			},
			{ RUNNER_TEMP: '/runner/temp' }
		);
		expect(inputs.caches).toStrictEqual([
			{
				cache: defaultCache,
				credential: { user: 'cupboard', password: destinationAccessKey }
			},
			{
				cache: namedCache('default'),
				credential: { user: 'cupboard', password: viewAccessKey }
			}
		]);
	});
});

it.each([
	{ audience: '', expected: '' },
	{ audience: ' '.repeat(3), expected: '' },
	{ audience: '  custom-audience  ', expected: 'custom-audience' },
	{ audience: '\u{A0}custom-audience\u{A0}', expected: 'custom-audience' }
])(
	'outputs the normalised audience for install-only setup: $audience',
	async ({ audience, expected }) => {
		const directory = await mkdtemp(
			path.join(tmpdir(), 'cupboard-audience-output-')
		);
		const environment = {
			RUNNER_TEMP: directory,
			GITHUB_OUTPUT: path.join(directory, 'output'),
			GITHUB_ACTION_REPOSITORY: 'owner/cupboard'
		};
		try {
			await setupAction(
				{ audience, addToPath: 'false' },
				{
					environment,
					reporter: createGithubReporter(),
					dependencies: {
						installRelease: () =>
							Promise.resolve({
								binaryPath: '/cupboard',
								version: 'v1.2.3',
								sourceCommit: 'd'.repeat(40)
							}),
						fetch: () => {
							throw new Error('Install-only setup must not query a cache');
						}
					}
				}
			);
			expect(await readActionOutputs(environment.GITHUB_OUTPUT)).toStrictEqual({
				'cupboard-path': '/cupboard',
				cupboard: JSON.stringify({
					kind: 'release',
					repository: 'owner/cupboard',
					tag: 'v1.2.3',
					sourceCommit: 'd'.repeat(40)
				}),
				'cupboard-version': 'v1.2.3',
				'read-session-audience': expected
			});
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}
);

it.each([{}, { ACCESS_KEY: destinationAccessKey }])(
	'keeps an automatic reference cache separate from destination setup with environment %o',
	(variables) => {
		const inputs = resolveSetupInputs(
			{
				cacheUrl: 'https://cache.example.test/t/acme',
				cache: 'pr',
				referenceSource: 'https://cache.example.test/t/acme'
			},
			{ RUNNER_TEMP: '/tmp', ...variables }
		);
		expect({
			caches: inputs.caches,
			readCaches: inputs.readCaches,
			referenceCache: inputs.referenceCache
		}).toStrictEqual({
			caches: [{ cache: namedCache('pr') }],
			readCaches: [],
			referenceCache: defaultCache
		});
	}
);

it.each([
	{ status: 200, accessKey: false, session: false },
	{ status: 401, accessKey: false, session: true },
	{ status: 404, accessKey: false, session: false },
	{ status: 200, accessKey: true, session: false },
	{ status: 404, accessKey: true, session: false }
])(
	'configures reference source access $status with an access key: $accessKey',
	async ({ status, accessKey, session }) => {
		const directory = await mkdtemp(
			path.join(tmpdir(), 'cupboard-reference-setup-')
		);
		onTestFinished(() => rm(directory, { recursive: true, force: true }));
		const sessions: unknown[] = [];
		await setupAction(
			{
				addToPath: 'false',
				cacheUrl: 'https://cache.example.test/t/acme',
				referenceSource: 'https://cache.example.test/t/acme/cache/source',
				trustedPublicKey: 'acme:AAAA'
			},
			{
				environment: {
					RUNNER_TEMP: directory,
					GITHUB_ENV: path.join(directory, 'env'),
					GITHUB_OUTPUT: path.join(directory, 'output'),
					...(accessKey && { ACCESS_KEY: destinationAccessKey })
				},
				reporter: createGithubReporter(),
				dependencies: {
					installRelease: () =>
						Promise.resolve({
							binaryPath: '/installed/cupboard',
							version: 'v1.2.3',
							sourceCommit: 'd'.repeat(40)
						}),
					fetch: stubFetch(() => cacheInfoBody(40), {
						status: (url) => (url.includes('/cache/source/') ? status : 200)
					}),
					configureWithReadAccess: (_binary, inputs) => {
						sessions.push(inputs.readResources);
						return Promise.resolve();
					}
				}
			}
		);
		expect(sessions).toStrictEqual(
			session
				? [
						[
							{
								type: 'cupboard_cache',
								cache: namedCache('source'),
								mode: 'content',
								optional: true
							},
							{ type: 'cupboard_cache', cache: defaultCache, mode: 'content' }
						]
					]
				: []
		);
	}
);

// A reference cache that the trust rules do not cover is left out of the run.
// The session reports it as unavailable, and the outputs drop it so that later
// steps build its outputs.
it.each([
	{
		state: { kind: 'unavailable' } as const,
		referenceSource: undefined,
		target: 'https://cache.example.test/t/acme',
		substituters: 'https://cache.example.test/t/acme'
	},
	{
		state: {
			kind: 'existing',
			access: 'private',
			priority: cachePrioritySchema.parse(40)
		} as const,
		referenceSource: 'https://cache.example.test/t/acme/cache/source',
		target: 'https://cache.example.test/t/acme/cache/source',
		substituters:
			'https://cache.example.test/t/acme https://cache.example.test/t/acme/cache/source'
	}
])(
	'configures a reference source that the session reports as $state.kind',
	async ({ state, referenceSource, target, substituters }) => {
		const directory = await mkdtemp(
			path.join(tmpdir(), 'cupboard-reference-session-')
		);
		onTestFinished(() => rm(directory, { recursive: true, force: true }));
		const environment = {
			RUNNER_TEMP: directory,
			GITHUB_ENV: path.join(directory, 'env'),
			GITHUB_OUTPUT: path.join(directory, 'output')
		};
		const tenant = new URL('https://cache.example.test/t/acme');
		const source = parseTenantCacheUrl(new URL(`${tenant.href}/cache/source`));
		const requests: unknown[] = [];
		await setupAction(
			{
				addToPath: 'false',
				cacheUrl: tenant.href,
				referenceSource: `${tenant.href}/cache/source`,
				trustedPublicKey: 'acme:AAAA'
			},
			{
				environment,
				reporter: createGithubReporter(),
				dependencies: {
					installRelease: () =>
						Promise.resolve({
							binaryPath: '/cupboard',
							version: 'v1.2.3',
							sourceCommit: 'd'.repeat(40)
						}),
					fetch: stubFetch(() => cacheInfoBody(40), {
						status: (url) => (url.includes('/cache/source/') ? 401 : 200)
					}),
					configureWithReadAccess: async (_binary, inputs) => {
						const payloadFile = path.join(directory, 'payload.json');
						await writeFile(
							payloadFile,
							JSON.stringify({ ...inputs, cacheUrl: inputs.cacheUrl.href })
						);
						await runWithReadAccess(
							source,
							['setup-configure', payloadFile],
							{
								githubOidc: true,
								readCache: [parseTenantCacheUrl(tenant)],
								readCacheIfPermitted: [source]
							},
							{
								environment: inputs.environment,
								storeConfig: discoverNixStoreConfig(),
								readFile: () => Promise.resolve(''),
								issue: (input) => {
									requests.push(input.resources);
									return Promise.resolve({
										user: 'cupboard-oidc',
										password: 'cupboard-access+jwt:example',
										expiresAtMs: Date.now() + 900_000,
										resources: input.resources.map((resource) =>
											resource.type === 'cupboard_cache' &&
											resource.cache.kind === 'named'
												? { ...resource, state }
												: {
														...resource,
														state: {
															kind: 'existing',
															access: 'public',
															priority: cachePrioritySchema.parse(40)
														}
													}
										)
									});
								},
								runChild: async ({ environment: childEnvironment }) => {
									await setupConfigureAction(payloadFile, {
										environment: { ...inputs.environment, ...childEnvironment },
										reporter: createGithubReporter(),
										dependencies: {
											fetch: () => {
												throw new Error(
													'All configuration facts must come from the session'
												);
											}
										}
									});
									return { status: 0, signal: undefined };
								}
							}
						);
					}
				}
			}
		);
		const outputs = await readActionOutputs(environment.GITHUB_OUTPUT);
		const nixConfigFile = outputs['nix-config-file'];
		if (nixConfigFile === undefined) {
			throw new Error('setup did not output the generated Nix config path');
		}
		const nixConfig = await readFile(nixConfigFile, 'utf8');
		const [configured] = nixConfig.split('\n', 1);

		expect({
			requests,
			target: outputs['read-session-target'],
			caches: outputs['read-session-caches'],
			referenceSource: outputs['reference-source'],
			substituters: configured
		}).toStrictEqual({
			requests: [
				[
					{
						type: 'cupboard_cache',
						cache: namedCache('source'),
						mode: 'content',
						optional: true
					},
					{ type: 'cupboard_cache', cache: defaultCache, mode: 'content' }
				]
			],
			target,
			caches:
				referenceSource === undefined
					? '[]'
					: JSON.stringify(['https://cache.example.test/t/acme']),
			referenceSource: referenceSource ?? '',
			substituters: `extra-substituters = ${substituters}`
		});
	}
);

it('reads a default cache that is the base cache as the reference source', () => {
	const inputs = resolveSetupInputs(
		{
			cacheUrl: 'https://cache.example.test/t/acme',
			cache: 'pr',
			includeDefaultCache: 'true',
			baseCache: 'https://cache.example.test/t/acme'
		},
		{ RUNNER_TEMP: '/tmp' }
	);

	expect({
		caches: inputs.caches,
		referenceCache: inputs.referenceCache,
		hasBaseCache: inputs.hasBaseCache
	}).toStrictEqual({
		caches: [{ cache: namedCache('pr') }],
		referenceCache: defaultCache,
		hasBaseCache: true
	});
});

it.each([
	{
		name: 'the destination',
		options: { baseCache: 'https://cache.example.test/t/acme/cache/pr' }
	},
	{
		name: 'a cache of another tenant',
		options: { baseCache: 'https://cache.example.test/t/other' }
	},
	{
		name: 'a cache other than the reference source',
		options: {
			baseCache: 'https://cache.example.test/t/acme',
			referenceSource: 'https://cache.example.test/t/acme/cache/source'
		}
	}
])('refuses $name as the base cache', ({ options }) => {
	expect(() =>
		resolveSetupInputs(
			{
				cacheUrl: 'https://cache.example.test/t/acme',
				cache: 'pr',
				...options
			},
			{ RUNNER_TEMP: '/tmp' }
		)
	).toThrow(BaseCacheInvalidError);
});

type BaseCacheState =
	| { readonly kind: 'unavailable' }
	| { readonly kind: 'existing'; readonly access: 'public' | 'private' };

// Unauthenticated consumers of a public cache cannot read a private base
// cache, so setup reports the base cache only when every consumer of the
// destination can read it.
it.each([
	{
		name: 'both caches are private',
		destination: 'private',
		base: { kind: 'existing', access: 'private' },
		baseCache: 'https://cache.example.test/t/acme',
		referenceSource: 'https://cache.example.test/t/acme'
	},
	{
		name: 'a private cache has a public base',
		destination: 'private',
		base: { kind: 'existing', access: 'public' },
		baseCache: 'https://cache.example.test/t/acme',
		referenceSource: 'https://cache.example.test/t/acme'
	},
	{
		name: 'a public cache has a private base',
		destination: 'public',
		base: { kind: 'existing', access: 'private' },
		baseCache: '',
		referenceSource: 'https://cache.example.test/t/acme'
	},
	{
		name: 'the trust rules do not permit reading the base',
		destination: 'private',
		base: { kind: 'unavailable' },
		baseCache: '',
		referenceSource: ''
	}
] as const satisfies readonly {
	readonly name: string;
	readonly destination: 'public' | 'private';
	readonly base: BaseCacheState;
	readonly baseCache: string;
	readonly referenceSource: string;
}[])(
	'reports the usable base cache of a read session when $name',
	async ({ destination, base, baseCache, referenceSource }) => {
		const directory = await mkdtemp(
			path.join(tmpdir(), 'cupboard-base-session-')
		);
		onTestFinished(() => rm(directory, { recursive: true, force: true }));
		const environment = {
			RUNNER_TEMP: directory,
			GITHUB_ENV: path.join(directory, 'env'),
			GITHUB_OUTPUT: path.join(directory, 'output')
		};
		const tenant = new URL('https://cache.example.test/t/acme');
		const priority = cachePrioritySchema.parse(40);

		await setupAction(
			{
				addToPath: 'false',
				cacheUrl: tenant.href,
				cache: 'pr',
				includeDefaultCache: 'true',
				baseCache: tenant.href,
				trustedPublicKey: 'acme:AAAA'
			},
			{
				environment,
				reporter: createGithubReporter(),
				dependencies: {
					installRelease: () =>
						Promise.resolve({
							binaryPath: '/cupboard',
							version: 'v1.2.3',
							sourceCommit: 'd'.repeat(40)
						}),
					fetch: stubFetch(() => cacheInfoBody(40), { status: () => 401 }),
					configureWithReadAccess: async (_binary, inputs, target) => {
						const payloadFile = path.join(directory, 'payload.json');
						await writeFile(
							payloadFile,
							JSON.stringify({ ...inputs, cacheUrl: inputs.cacheUrl.href })
						);
						await runWithReadAccess(
							parseTenantCacheUrl(target),
							['setup-configure', payloadFile],
							{
								githubOidc: true,
								readCacheIfPermitted: [parseTenantCacheUrl(tenant)]
							},
							{
								environment: inputs.environment,
								storeConfig: discoverNixStoreConfig(),
								readFile: () => Promise.resolve(''),
								issue: (input) =>
									Promise.resolve({
										user: 'cupboard-oidc',
										password: 'cupboard-access+jwt:example',
										expiresAtMs: Date.now() + 900_000,
										resources: input.resources.map((resource) => {
											const isBase =
												resource.type === 'cupboard_cache' &&
												resource.cache.kind === 'default';

											if (!isBase) {
												return {
													...resource,
													state: {
														kind: 'existing' as const,
														access: destination,
														priority
													}
												};
											}

											return {
												...resource,
												state:
													base.kind === 'existing'
														? { ...base, priority }
														: base
											};
										})
									}),
								runChild: async ({ environment: childEnvironment }) => {
									await setupConfigureAction(payloadFile, {
										environment: { ...inputs.environment, ...childEnvironment },
										reporter: createGithubReporter(),
										dependencies: {
											fetch: () => {
												throw new Error(
													'All configuration facts must come from the session'
												);
											}
										}
									});
									return { status: 0, signal: undefined };
								}
							}
						);
					}
				}
			}
		);
		const outputs = await readActionOutputs(environment.GITHUB_OUTPUT);

		expect({
			baseCache: outputs['base-cache'],
			referenceSource: outputs['reference-source']
		}).toStrictEqual({ baseCache, referenceSource });
	}
);

it.each([
	{
		name: 'a public default cache',
		options: {
			cache: 'pr',
			baseCache: 'https://cache.example.test/t/acme'
		},
		baseCache: 'https://cache.example.test/t/acme'
	},
	{
		name: 'a reference source that is not a base cache',
		options: {
			cache: 'pr',
			referenceSource: 'https://cache.example.test/t/acme'
		},
		baseCache: ''
	}
])(
	'reports the usable base cache without a read session for $name',
	async ({ options, baseCache }) => {
		const directory = await mkdtemp(
			path.join(tmpdir(), 'cupboard-base-public-')
		);
		onTestFinished(() => rm(directory, { recursive: true, force: true }));
		const environment = {
			RUNNER_TEMP: directory,
			GITHUB_ENV: path.join(directory, 'env'),
			GITHUB_OUTPUT: path.join(directory, 'output')
		};

		await setupAction(
			{
				addToPath: 'false',
				cacheUrl: 'https://cache.example.test/t/acme',
				trustedPublicKey: 'acme:AAAA',
				...options
			},
			{
				environment,
				reporter: createGithubReporter(),
				dependencies: {
					installRelease: () =>
						Promise.resolve({
							binaryPath: '/cupboard',
							version: 'v1.2.3',
							sourceCommit: 'd'.repeat(40)
						}),
					fetch: stubFetch(() => cacheInfoBody(40)),
					configureWithReadAccess: () => {
						throw new Error('A public tenant needs no read session');
					}
				}
			}
		);
		const outputs = await readActionOutputs(environment.GITHUB_OUTPUT);

		expect(outputs['base-cache']).toBe(baseCache);
	}
);

// The parent's probe can see the reference as absent through an ambient
// credential that the read session then replaces. Setup leaves it out of the
// session, so it must also leave it out of the configuration.
it('omits a reference that an ambient credential shows is absent', async () => {
	const directory = await mkdtemp(
		path.join(tmpdir(), 'cupboard-reference-absent-')
	);
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const tenant = new URL('https://cache.example.test/t/acme');
	const netrcFile = path.join(directory, 'ambient-netrc');
	await writeFile(
		netrcFile,
		'machine cache.example.test login alice password secret\n'
	);
	const inheritedConfig = `netrc-file = ${netrcFile}`;
	vi.stubEnv('NIX_CONFIG', inheritedConfig);
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	const ambient = `Basic ${Buffer.from('alice:secret').toBase64()}`;
	const environment = {
		RUNNER_TEMP: directory,
		GITHUB_ENV: path.join(directory, 'env'),
		GITHUB_OUTPUT: path.join(directory, 'output'),
		NIX_CONFIG: inheritedConfig
	};
	const requests: unknown[] = [];
	await setupAction(
		{
			addToPath: 'false',
			cacheUrl: tenant.href,
			readCaches: `${tenant.href}/cache/falcon`,
			referenceSource: `${tenant.href}/cache/source`,
			trustedPublicKey: 'acme:AAAA'
		},
		{
			environment,
			reporter: createGithubReporter(),
			dependencies: {
				installRelease: () =>
					Promise.resolve({
						binaryPath: '/cupboard',
						version: 'v1.2.3',
						sourceCommit: 'd'.repeat(40)
					}),
				fetch: stubFetch(() => cacheInfoBody(40), {
					status: (url, supplied) => {
						if (url.includes('/cache/source/')) {
							return supplied === ambient ? 404 : 401;
						}
						return url.includes('/cache/falcon/') ? 401 : 200;
					}
				}),
				configureWithReadAccess: async (_binary, inputs, target) => {
					const payloadFile = path.join(directory, 'payload.json');
					await writeFile(
						payloadFile,
						JSON.stringify({ ...inputs, cacheUrl: inputs.cacheUrl.href })
					);
					await runWithReadAccess(
						parseTenantCacheUrl(target),
						['setup-configure', payloadFile],
						{ githubOidc: true, readCache: [parseTenantCacheUrl(tenant)] },
						{
							environment: inputs.environment,
							storeConfig: discoverNixStoreConfig(),
							readFile: () => Promise.resolve(''),
							issue: (input) => {
								requests.push(input.resources);
								return Promise.resolve({
									user: 'cupboard-oidc',
									password: 'cupboard-access+jwt:example',
									expiresAtMs: Date.now() + 900_000,
									resources: input.resources.map((resource) => ({
										...resource,
										state: {
											kind: 'existing',
											access:
												resource.type === 'cupboard_cache' &&
												resource.cache.kind === 'named'
													? 'private'
													: 'public',
											priority: cachePrioritySchema.parse(40)
										}
									}))
								});
							},
							runChild: async ({ environment: childEnvironment }) => {
								await setupConfigureAction(payloadFile, {
									environment: { ...inputs.environment, ...childEnvironment },
									reporter: createGithubReporter(),
									dependencies: {
										fetch: () => {
											throw new Error(
												'All configuration facts must come from the session'
											);
										}
									}
								});
								return { status: 0, signal: undefined };
							}
						}
					);
				}
			}
		}
	);
	const outputs = await readActionOutputs(environment.GITHUB_OUTPUT);
	const nixConfigFile = outputs['nix-config-file'];
	if (nixConfigFile === undefined) {
		throw new Error('setup did not output the generated Nix config path');
	}
	const nixConfig = await readFile(nixConfigFile, 'utf8');
	const [configured] = nixConfig.split('\n', 1);

	expect({
		requests,
		target: outputs['read-session-target'],
		caches: outputs['read-session-caches'],
		referenceSource: outputs['reference-source'],
		substituters: configured
	}).toStrictEqual({
		requests: [
			[
				{
					type: 'cupboard_cache',
					cache: namedCache('falcon'),
					mode: 'content'
				},
				{ type: 'cupboard_cache', cache: defaultCache, mode: 'content' }
			]
		],
		target: 'https://cache.example.test/t/acme/cache/falcon',
		caches: JSON.stringify(['https://cache.example.test/t/acme']),
		referenceSource: '',
		substituters:
			'extra-substituters = https://cache.example.test/t/acme https://cache.example.test/t/acme/cache/falcon'
	});
});

it('warns about an absent reference when no read session is needed', async () => {
	const directory = await mkdtemp(
		path.join(tmpdir(), 'cupboard-reference-absent-anonymous-')
	);
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const tenant = new URL('https://cache.example.test/t/acme');
	const netrcFile = path.join(directory, 'ambient-netrc');
	await writeFile(
		netrcFile,
		'machine cache.example.test login alice password secret\n'
	);
	const inheritedConfig = `netrc-file = ${netrcFile}`;
	vi.stubEnv('NIX_CONFIG', inheritedConfig);
	const warnings: string[] = [];
	vi.spyOn(process.stderr, 'write').mockImplementation((value) => {
		warnings.push(String(value));
		return true;
	});
	onTestFinished(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});
	const ambient = `Basic ${Buffer.from('alice:secret').toBase64()}`;
	const environment = {
		RUNNER_TEMP: directory,
		GITHUB_ENV: path.join(directory, 'env'),
		GITHUB_OUTPUT: path.join(directory, 'output'),
		NIX_CONFIG: inheritedConfig
	};
	await setupAction(
		{
			addToPath: 'false',
			cacheUrl: tenant.href,
			referenceSource: `${tenant.href}/cache/source`,
			trustedPublicKey: 'acme:AAAA'
		},
		{
			environment,
			reporter: createGithubReporter(),
			dependencies: {
				installRelease: () =>
					Promise.resolve({
						binaryPath: '/cupboard',
						version: 'v1.2.3',
						sourceCommit: 'd'.repeat(40)
					}),
				fetch: stubFetch(() => cacheInfoBody(40), {
					status: (url, supplied) => {
						if (url.includes('/cache/source/')) {
							return supplied === ambient ? 404 : 401;
						}
						return 200;
					}
				}),
				configureWithReadAccess: () => {
					throw new Error('A public destination needs no read session');
				}
			}
		}
	);
	const outputs = await readActionOutputs(environment.GITHUB_OUTPUT);

	expect({
		referenceSource: outputs['reference-source'],
		warnings: warnings.filter((line) => line.startsWith('::warning::'))
	}).toStrictEqual({
		referenceSource: '',
		warnings: [
			'::warning::The trust rules do not permit reading the reference source https://cache.example.test/t/acme/cache/source, or it does not exist. This run builds the outputs it would have reused. Run `cupboard github check` if the source should be readable.\n'
		]
	});
});

it('requests a reference-only cache through the optional run option', async () => {
	const directory = await mkdtemp(
		path.join(tmpdir(), 'cupboard-reference-process-')
	);
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const binary = path.join(directory, 'cupboard');
	const captured = path.join(directory, 'captured.json');
	vi.stubEnv('CUPBOARD_SETUP_CAPTURE', captured);
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	await writeFile(
		binary,
		`#!${process.execPath}\nconst fs = require('node:fs'); const args = process.argv.slice(2); if (args.includes('--help')) { console.log('Usage: cupboard run [options] <url>\\n  --github-oidc\\n  --cache-metadata\\n  --read-cache <url>\\n  --read-cache-metadata <url>\\n  --read-cache-if-permitted <url>\\n  --audience <audience>'); } else { fs.writeFileSync(process.env.CUPBOARD_SETUP_CAPTURE, JSON.stringify(args.slice(0, args.indexOf('--')))); }\n`,
		{ mode: 0o700 }
	);
	await setupAction(
		{
			addToPath: 'false',
			cacheUrl: 'https://cache.example.test/t/acme',
			readCaches: 'https://cache.example.test/t/acme/cache/falcon',
			referenceSource: 'https://cache.example.test/t/acme/cache/source',
			trustedPublicKey: 'acme:AAAA'
		},
		{
			environment: {
				RUNNER_TEMP: directory,
				GITHUB_OUTPUT: path.join(directory, 'output')
			},
			reporter: createGithubReporter(),
			dependencies: {
				installRelease: () =>
					Promise.resolve({
						binaryPath: binary,
						version: 'v1.2.3',
						sourceCommit: 'd'.repeat(40)
					}),
				fetch: stubFetch(() => cacheInfoBody(40), {
					status: (url) => (url.includes('/cache/') ? 401 : 200)
				})
			}
		}
	);
	expect(JSON.parse(await readFile(captured, 'utf8'))).toStrictEqual([
		'run',
		'https://cache.example.test/t/acme/cache/falcon',
		'--github-oidc',
		'--read-cache',
		'https://cache.example.test/t/acme',
		'--read-cache-if-permitted',
		'https://cache.example.test/t/acme/cache/source'
	]);
});

it.each([401, 403])(
	'refuses failed static reference access %s',
	async (status) => {
		const directory = await mkdtemp(
			path.join(tmpdir(), 'cupboard-reference-refusal-')
		);
		onTestFinished(() => rm(directory, { recursive: true, force: true }));
		await expect(
			setupAction(
				{
					addToPath: 'false',
					cacheUrl: 'https://cache.example.test/t/acme',
					referenceSource: 'https://cache.example.test/t/acme/cache/source',
					trustedPublicKey: 'acme:AAAA'
				},
				{
					environment: {
						ACCESS_KEY: destinationAccessKey,
						RUNNER_TEMP: directory,
						GITHUB_ENV: path.join(directory, 'env'),
						GITHUB_OUTPUT: path.join(directory, 'output')
					},
					reporter: createGithubReporter(),
					dependencies: {
						installRelease: () =>
							Promise.resolve({
								binaryPath: '/installed/cupboard',
								version: 'v1.2.3',
								sourceCommit: 'd'.repeat(40)
							}),
						fetch: stubFetch(() => cacheInfoBody(40), {
							status: (url) => (url.includes('/cache/source/') ? status : 200)
						})
					}
				}
			)
		).rejects.toThrow();
	}
);
