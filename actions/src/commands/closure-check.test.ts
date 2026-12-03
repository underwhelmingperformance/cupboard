import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { CacheProbeFailedError } from '@cupboard/nix';
import { CachedClosureSourceUnavailableError } from '@cupboard/nix/cache-metadata';
import { Derivation } from '@cupboard/nix-store/derivation';
import { NixSha256Hash } from '@cupboard/nix-store/hash';
import {
	rootNameSchema,
	storePathSchema,
	type StorePathString
} from '@cupboard/nix-store/scalars';
import {
	cacheMetadataCapability,
	cacheMetadataCapabilityHeader,
	cacheMetadataRequestSchema
} from '@cupboard/protocol/cache-metadata';
import { formatErrorWithCauses } from '@cupboard/shared/errors';
import { StatusCodes } from 'http-status-codes';
import { describe, expect, it } from 'vitest';

import {
	accessKeyAuthorization,
	destinationAccessKey
} from '../access-key.test-support.ts';
import { type ClosureRecord, closureRecordVersion } from '../closure-check.ts';
import {
	ClosureGapsError,
	ClosureRecordInvalidError,
	ClosureRecordMissingError
} from '../errors.ts';
import { recordingGithubReporter } from '../reporter-testing.ts';

import {
	closureCheckAction,
	closureRecordAction,
	gapTable
} from './closure-check.ts';

const tenantUrl = 'https://cache.example.test/t/acme';
const upstreamUrl = 'https://upstream.example.test';
const bucketUrl = 'https://bucket.example.test';

function path32(letter: string, name: string): StorePathString {
	return storePathSchema.parse(`/nix/store/${letter.repeat(32)}-${name}`);
}

const appPath = path32('a', 'app');
const libraryPath = path32('c', 'library');
const glibcPath = path32('d', 'glibc');
const zlibPath = path32('k', 'zlib');
const profilePath = path32('f', 'home-manager-path');
const toolPath = path32('g', 'tool');
const appDrv = path32('h', 'app.drv');
const profileDrv = path32('i', 'home-manager-path.drv');
const toolDrv = path32('j', 'tool.drv');

function narInfo(
	storePath: StorePathString,
	references: readonly StorePathString[]
): string {
	const narHash = NixSha256Hash.fromDigest(Buffer.alloc(32, 1)).toString();

	return [
		`StorePath: ${storePath}`,
		`URL: nar/${path.basename(storePath)}.nar`,
		'Compression: none',
		`FileHash: ${narHash}`,
		'FileSize: 1',
		`NarHash: ${narHash}`,
		'NarSize: 1',
		`References: ${references.map((reference) => path.basename(reference)).join(' ')}`,
		''
	].join('\n');
}

type Served = ReadonlyMap<StorePathString, readonly StorePathString[]>;

function requestUrl(input: Parameters<typeof fetch>[0]): string {
	if (input instanceof URL) {
		return input.href;
	}

	return typeof input === 'string' ? input : input.url;
}

/**
Serves narinfos for the destination cache and one upstream substituter, as
two caches without the metadata probe.
*/
function caches(destination: Served, upstream: Served): typeof fetch {
	const narInfoFor = (served: Served, hash: string): string | undefined => {
		for (const [storePath, references] of served) {
			if (path.basename(storePath).startsWith(`${hash}-`)) {
				return narInfo(storePath, references);
			}
		}

		return undefined;
	};

	return (input) => {
		const url = new URL(requestUrl(input));
		const hash = path.basename(url.pathname, '.narinfo');
		const served = url.href.startsWith(`${tenantUrl}/`)
			? destination
			: url.href.startsWith(`${upstreamUrl}/`)
				? upstream
				: undefined;
		const body = served === undefined ? undefined : narInfoFor(served, hash);

		return Promise.resolve(
			body === undefined
				? new Response('', { status: 404 })
				: new Response(body)
		);
	};
}

/**
Serves the narinfos of `served` under `url`, and answers every other request
under `url` with `status`. Requests outside `url` go to `fetcher`.
*/
function serving(
	url: string,
	served: Served,
	status: number,
	fetcher: typeof fetch
): typeof fetch {
	return (input, init) => {
		const href = requestUrl(input);

		if (!href.startsWith(`${url}/`)) {
			return fetcher(input, init);
		}

		const hash = path.basename(new URL(href).pathname, '.narinfo');
		const entry = served
			.entries()
			.find(([storePath]) => path.basename(storePath).startsWith(`${hash}-`));

		if (entry === undefined) {
			return Promise.resolve(new Response('', { status }));
		}

		const [storePath, references] = entry;

		return Promise.resolve(new Response(narInfo(storePath, references)));
	};
}

async function readJson(file: string): Promise<unknown> {
	const value: unknown = JSON.parse(await readFile(file, 'utf8'));

	return value;
}

interface Workspace {
	readonly directory: string;
	readonly recordFile: string;
	readonly outputFile: string;
}

async function withWorkspace(
	use: (workspace: Workspace) => Promise<void>
): Promise<void> {
	const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-closure-'));

	try {
		await use({
			directory,
			recordFile: path.join(directory, 'record.json'),
			outputFile: path.join(directory, 'output')
		});
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

const record: ClosureRecord = {
	version: closureRecordVersion,
	roots: [
		{
			name: rootNameSchema.parse('github:acme/app/main/app'),
			targets: [appPath],
			bestEffort: false
		},
		{
			name: rootNameSchema.parse('github:acme/app/main/home'),
			targets: [profilePath],
			bestEffort: false
		}
	],
	uncheckedRoots: [],
	localBuilds: [{ storePath: profilePath, buildInputs: [toolPath] }],
	sources: [],
	upstreams: [upstreamUrl]
};

interface CheckOptions {
	readonly isEnforced: boolean;
	readonly fetcher: typeof fetch;
	readonly readCaches?: string;
	readonly anonymousFetcher?: typeof fetch;
	readonly environment?: Record<string, string>;
	readonly record?: string;
}

async function check(workspace: Workspace, options: CheckOptions) {
	await writeFile(
		workspace.recordFile,
		options.record ?? JSON.stringify(record)
	);
	const recording = recordingGithubReporter();
	const resultFile = path.join(workspace.directory, 'result.json');
	let outcome: unknown;

	try {
		await closureCheckAction(
			{
				recordFile: workspace.recordFile,
				url: tenantUrl,
				enforce: String(options.isEnforced),
				resultFile,
				...(options.readCaches !== undefined && {
					readCaches: options.readCaches
				})
			},
			{
				environment: {
					GITHUB_OUTPUT: workspace.outputFile,
					...options.environment
				},
				reporter: recording.reporter,
				dependencies: {
					fetcher: options.fetcher,
					...(options.anonymousFetcher !== undefined && {
						anonymousFetcher: options.anonymousFetcher
					}),
					createArtifactName: () => 'cupboard-closure-check-test'
				}
			}
		);
	} catch (error) {
		outcome = error;
	}

	return {
		outcome,
		result: existsSync(resultFile) ? await readJson(resultFile) : undefined,
		outputs: existsSync(workspace.outputFile)
			? await readFile(workspace.outputFile, 'utf8')
			: '',
		warnings: recording
			.log()
			.split('\n')
			.filter((line) => line.startsWith('::warning')),
		summary: recording.summary.map((append) => append.text)
	};
}

function outputs(workspace: Workspace): string {
	return [
		`result-file=${path.join(workspace.directory, 'result.json')}`,
		'artifact-name=cupboard-closure-check-test',
		''
	].join('\n');
}

const summaryRows = (rows: readonly (readonly [string, number])[]): string =>
	rows.map(([label, value]) => `| ${label} | ${String(value)} |`).join('\n');

describe('closureCheckAction', () => {
	it('passes a permanent-root run whose closures the destination and an upstream serve', async () => {
		await withWorkspace(async (workspace) => {
			const destination = new Map([
				[appPath, [libraryPath]],
				[libraryPath, [glibcPath]],
				[toolPath, [glibcPath]]
			]);
			const upstream = new Map([[glibcPath, []]]);
			const fetcher = caches(destination, upstream);

			expect(
				await check(workspace, { isEnforced: true, fetcher })
			).toStrictEqual({
				outcome: undefined,
				result: {
					mode: 'enforce',
					checkedRoots: 2,
					uncheckedRoots: [],
					unpublishedRoots: [],
					upstreamStatuses: [],
					paths: {
						destination: 3,
						'read-cache': 0,
						upstream: 1,
						'local-build': 1,
						'evaluation-source': 0,
						missing: 0
					},
					gaps: []
				},
				outputs: outputs(workspace),
				warnings: [],
				summary: [
					[
						'### Published closures',
						'',
						'|  |  |',
						'| --- | --- |',
						summaryRows([
							['Roots checked', 2],
							['Roots not checked', 0],
							['Best-effort roots left unchanged', 0],
							['Paths in the destination cache', 3],
							["Paths in the tenant's read caches", 0],
							['Paths from upstream substituters', 1],
							['Paths that consumers build locally', 1],
							['Paths that evaluation creates', 0],
							['Paths in no cache', 0]
						]),
						'',
						''
					].join('\n')
				]
			});
		});
	});

	it.each([
		{ isEnforced: true, mode: 'enforce', outcome: new ClosureGapsError(1) },
		{ isEnforced: false, mode: 'warn', outcome: undefined }
	])(
		'reports a path in no cache and fails only a permanent-root run ($mode)',
		async ({ isEnforced, mode, outcome }) => {
			await withWorkspace(async (workspace) => {
				const destination = new Map([[appPath, [libraryPath]]]);
				const upstream = new Map([[libraryPath, []]]);
				const fetcher = caches(destination, upstream);

				expect(await check(workspace, { isEnforced, fetcher })).toStrictEqual({
					outcome,
					result: {
						mode,
						checkedRoots: 2,
						uncheckedRoots: [],
						unpublishedRoots: [],
						upstreamStatuses: [],
						paths: {
							destination: 1,
							'read-cache': 0,
							upstream: 1,
							'local-build': 1,
							'evaluation-source': 0,
							missing: 1
						},
						gaps: [
							{ storePath: toolPath, roots: ['github:acme/app/main/home'] }
						]
					},
					outputs: outputs(workspace),
					warnings: [
						`::warning::${toolPath} is in no cache that the check counts: the destination, the read caches or an upstream substituter. Consumers of github:acme/app/main/home would build it.`
					],
					summary: [
						[
							'### Published closures',
							'',
							'|  |  |',
							'| --- | --- |',
							summaryRows([
								['Roots checked', 2],
								['Roots not checked', 0],
								['Best-effort roots left unchanged', 0],
								['Paths in the destination cache', 1],
								["Paths in the tenant's read caches", 0],
								['Paths from upstream substituters', 1],
								['Paths that consumers build locally', 1],
								['Paths that evaluation creates', 0],
								['Paths in no cache', 1]
							]),
							'',
							'| Path in no cache | Roots that need it |',
							'| --- | --- |',
							`| ${toolPath} | github:acme/app/main/home |`,
							'',
							'The artifact cupboard-closure-check-test contains the whole report, with every path and every root that needs it.',
							'',
							''
						].join('\n')
					]
				});
			});
		}
	);

	it.each([
		{
			status: StatusCodes.UNAUTHORIZED,
			warnings: [
				`::warning::${bucketUrl} answered HTTP 401 for the narinfos of 2 paths, so it requires credentials. The check sends no credentials to upstream substituters, so it counted those paths as not served by this substituter.`
			]
		},
		{ status: StatusCodes.FORBIDDEN, warnings: [] },
		{ status: StatusCodes.GONE, warnings: [] }
	])(
		'counts the paths that an upstream answers with HTTP $status as not served by it, and keeps asking it',
		async ({ status, warnings }) => {
			await withWorkspace(async (workspace) => {
				const destination = new Map([[appPath, [libraryPath]]]);
				const fetcher = serving(
					bucketUrl,
					new Map([
						[libraryPath, [zlibPath, glibcPath]],
						[toolPath, []],
						[zlibPath, []]
					]),
					status,
					caches(destination, new Map([[glibcPath, []]]))
				);
				const upstreams = [bucketUrl, upstreamUrl];

				expect(
					await check(workspace, {
						isEnforced: true,
						fetcher,
						record: JSON.stringify({ ...record, upstreams })
					})
				).toStrictEqual({
					outcome: undefined,
					result: {
						mode: 'enforce',
						checkedRoots: 2,
						uncheckedRoots: [],
						unpublishedRoots: [],
						upstreamStatuses: [{ upstream: bucketUrl, status, paths: 2 }],
						paths: {
							destination: 1,
							'read-cache': 0,
							upstream: 4,
							'local-build': 1,
							'evaluation-source': 0,
							missing: 0
						},
						gaps: []
					},
					outputs: outputs(workspace),
					warnings,
					summary: [
						[
							'### Published closures',
							'',
							'|  |  |',
							'| --- | --- |',
							summaryRows([
								['Roots checked', 2],
								['Roots not checked', 0],
								['Best-effort roots left unchanged', 0],
								['Paths in the destination cache', 1],
								["Paths in the tenant's read caches", 0],
								['Paths from upstream substituters', 4],
								['Paths that consumers build locally', 1],
								['Paths that evaluation creates', 0],
								['Paths in no cache', 0]
							]),
							'',
							''
						].join('\n')
					]
				});
			});
		}
	);

	// Answers each cache's `nix-cache-info` with its status, and sends every
	// other request to `fetcher`.
	function cacheInfo(
		statuses: ReadonlyMap<string, number>,
		fetcher: typeof fetch
	): typeof fetch {
		return (input, init) => {
			const href = requestUrl(input);
			const status = statuses
				.entries()
				.find(([cache]) => href === `${cache}/nix-cache-info`)?.[1];

			return status === undefined
				? fetcher(input, init)
				: Promise.resolve(new Response('', { status }));
		};
	}

	const readCacheUrl = `${tenantUrl}/cache/falcon`;
	const readCacheGap = {
		paths: { 'read-cache': 0, upstream: 0, missing: 1 },
		gaps: [{ storePath: libraryPath, roots: ['github:acme/app/main/app'] }]
	};
	const readCacheSource = {
		paths: { 'read-cache': 1, upstream: 1, missing: 0 },
		gaps: []
	};

	it.each([
		{
			name: 'a read cache that answers without credentials when the destination is public',
			role: 'a source',
			anonymous: { destination: 200, readCache: 200 },
			expected: readCacheSource
		},
		{
			name: 'a read cache that answers only with credentials when the destination is public',
			role: 'no source',
			anonymous: { destination: 200, readCache: 401 },
			expected: readCacheGap
		},
		{
			name: "a read cache that the job's credentials can read when the destination is private",
			role: 'a source',
			anonymous: { destination: 401, readCache: 401 },
			expected: readCacheSource
		}
	])('treats $name as $role', async ({ anonymous, expected }) => {
		await withWorkspace(async (workspace) => {
			const destinationAndUpstream = caches(
				new Map([
					[appPath, [libraryPath]],
					[toolPath, []]
				]),
				new Map([[glibcPath, []]])
			);
			const fetcher = cacheInfo(
				new Map([[readCacheUrl, 200]]),
				serving(
					readCacheUrl,
					new Map([[libraryPath, [glibcPath]]]),
					404,
					destinationAndUpstream
				)
			);
			const anonymousFetcher: typeof fetch = (input) =>
				Promise.resolve(
					new Response('', {
						status: requestUrl(input).startsWith(`${readCacheUrl}/`)
							? anonymous.readCache
							: anonymous.destination
					})
				);
			const run = await check(workspace, {
				isEnforced: false,
				fetcher,
				anonymousFetcher,
				readCaches: readCacheUrl
			});

			expect({ outcome: run.outcome, result: run.result }).toStrictEqual({
				outcome: undefined,
				result: {
					mode: 'warn',
					checkedRoots: 2,
					uncheckedRoots: [],
					unpublishedRoots: [],
					upstreamStatuses: [],
					paths: {
						destination: 2,
						'local-build': 1,
						'evaluation-source': 0,
						...expected.paths
					},
					gaps: expected.gaps
				}
			});
		});
	});

	const readCacheServerError = new CacheProbeFailedError(
		new URL(readCacheUrl),
		500
	);

	it.each([
		{
			name: "refuses the job's credentials",
			status: 401,
			warning: `${readCacheUrl} refused the job's read credentials, so the check does not count the paths in it.`
		},
		{
			name: 'answers 404',
			status: 404,
			warning: `${readCacheUrl} does not serve a nix-cache-info, so the check does not count the paths in it.`
		},
		{
			name: 'answers 500',
			status: 500,
			warning: `${formatErrorWithCauses(readCacheServerError)}%0AThe check does not count the paths in that read cache.`
		}
	])(
		'skips a read cache that $name after one request',
		async ({ status, warning }) => {
			await withWorkspace(async (workspace) => {
				const readCacheRequests: string[] = [];
				const served = caches(
					new Map([
						[appPath, [libraryPath, glibcPath]],
						[toolPath, []]
					]),
					new Map([[glibcPath, []]])
				);
				const fetcher: typeof fetch = (input, init) => {
					const href = requestUrl(input);

					if (!href.startsWith(`${readCacheUrl}/`)) {
						return served(input, init);
					}

					readCacheRequests.push(href);

					return Promise.resolve(new Response('', { status }));
				};
				const run = await check(workspace, {
					isEnforced: false,
					fetcher,
					anonymousFetcher: () =>
						Promise.resolve(new Response('', { status: 401 })),
					readCaches: readCacheUrl
				});

				expect({
					readCacheRequests,
					result: run.result,
					warnings: run.warnings.filter((warning) =>
						warning.includes(readCacheUrl)
					)
				}).toStrictEqual({
					readCacheRequests: [`${readCacheUrl}/nix-cache-info`],
					result: {
						mode: 'warn',
						checkedRoots: 2,
						uncheckedRoots: [],
						unpublishedRoots: [],
						upstreamStatuses: [],
						paths: {
							destination: 2,
							'read-cache': 0,
							upstream: 1,
							'local-build': 1,
							'evaluation-source': 0,
							missing: 1
						},
						gaps: [
							{ storePath: libraryPath, roots: ['github:acme/app/main/app'] }
						]
					},
					warnings: [`::warning::${warning}`]
				});
			});
		}
	);

	it('fails when an upstream answers with a server error', async () => {
		await withWorkspace(async (workspace) => {
			const destination = new Map([[appPath, [libraryPath]]]);
			const fetcher = serving(
				upstreamUrl,
				new Map(),
				StatusCodes.INTERNAL_SERVER_ERROR,
				caches(destination, new Map())
			);
			const { outcome } = await check(workspace, {
				isEnforced: false,
				fetcher
			});

			expect({
				isUnavailable: outcome instanceof CachedClosureSourceUnavailableError,
				status:
					outcome instanceof CachedClosureSourceUnavailableError
						? outcome.status
						: undefined
			}).toStrictEqual({
				isUnavailable: true,
				status: StatusCodes.INTERNAL_SERVER_ERROR
			});
		});
	});

	it('reads the destination through the metadata probe with the access key', async () => {
		await withWorkspace(async (workspace) => {
			const requests: { method: string; url: string; auth: string }[] = [];
			const served = new Map<StorePathString, readonly StorePathString[]>([
				[appPath, []],
				[profilePath, []],
				[toolPath, []]
			]);
			const fetcher: typeof fetch = async (input, init) => {
				const request = new Request(input, init);
				requests.push({
					method: request.method,
					url: request.url,
					auth: request.headers.get('authorization') ?? ''
				});

				if (request.method !== 'POST') {
					return new Response('', {
						status: 404,
						headers: {
							[cacheMetadataCapabilityHeader]: cacheMetadataCapability
						}
					});
				}

				const body = cacheMetadataRequestSchema.parse(await request.json());

				return Response.json({
					scopeVersion: 'scope-1',
					entries: body.storePaths.map((storePath) => {
						const references = served.get(storePath);

						return references === undefined
							? { storePath, status: 'missing' }
							: {
									storePath,
									status: 'found',
									narinfo: narInfo(storePath, references)
								};
					})
				});
			};
			const authorization = accessKeyAuthorization(destinationAccessKey);
			const pathInfo = `${tenantUrl}/api/v1/path-info`;
			const { outcome, result } = await check(workspace, {
				isEnforced: true,
				fetcher,
				environment: { ACCESS_KEY: destinationAccessKey },
				record: JSON.stringify({ ...record, upstreams: [] })
			});

			expect({ outcome, result, requests }).toStrictEqual({
				outcome: undefined,
				result: {
					mode: 'enforce',
					checkedRoots: 2,
					uncheckedRoots: [],
					unpublishedRoots: [],
					upstreamStatuses: [],
					paths: {
						destination: 3,
						'read-cache': 0,
						upstream: 0,
						'local-build': 0,
						'evaluation-source': 0,
						missing: 0
					},
					gaps: []
				},
				requests: [
					{
						method: 'GET',
						url: `${tenantUrl}/${'a'.repeat(32)}.narinfo`,
						auth: authorization
					},
					{ method: 'POST', url: pathInfo, auth: authorization },
					{ method: 'POST', url: pathInfo, auth: authorization }
				]
			});
		});
	});

	it.each([
		{ name: 'a record that is not JSON', contents: '{' },
		{
			name: 'a record of another version',
			contents: JSON.stringify({ ...record, version: closureRecordVersion + 1 })
		},
		{
			name: 'an upstream with store parameters',
			contents: JSON.stringify({
				...record,
				upstreams: ['https://cache.nixos.org/?priority=41']
			})
		}
	])('refuses $name without asking any cache', async ({ contents }) => {
		await withWorkspace(async (workspace) => {
			const requests: string[] = [];
			const { outcome, result } = await check(workspace, {
				isEnforced: true,
				fetcher: (input) => {
					requests.push(requestUrl(input));

					return Promise.resolve(new Response('', { status: 404 }));
				},
				record: contents
			});

			expect({
				isInvalid: outcome instanceof ClosureRecordInvalidError,
				result,
				requests
			}).toStrictEqual({ isInvalid: true, result: undefined, requests: [] });
		});
	});

	it('reports a missing record file as missing', async () => {
		await withWorkspace(async (workspace) => {
			const missing = path.join(workspace.directory, 'absent.json');
			let outcome: unknown;

			try {
				await closureCheckAction(
					{ recordFile: missing, url: tenantUrl, enforce: 'true' },
					{
						environment: {
							GITHUB_OUTPUT: workspace.outputFile,
							RUNNER_TEMP: workspace.directory
						},
						reporter: recordingGithubReporter().reporter,
						dependencies: { fetcher: caches(new Map(), new Map()) }
					}
				);
			} catch (error) {
				outcome = error;
			}

			expect(outcome).toStrictEqual(new ClosureRecordMissingError(missing));
		});
	});
});

describe('gapTable', () => {
	const gaps = [
		{
			storePath: libraryPath,
			roots: ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((name) =>
				rootNameSchema.parse(`github:acme/app/main/${name}`)
			)
		},
		{
			storePath: toolPath,
			roots: [rootNameSchema.parse('github:acme/app/main/a')]
		}
	];

	const firstRow = {
		storePath: libraryPath,
		roots:
			'github:acme/app/main/a, github:acme/app/main/b, github:acme/app/main/c, github:acme/app/main/d, github:acme/app/main/e, and 2 more'
	};

	it.each([
		{
			name: 'lists five roots in a row and counts the rest',
			maxBytes: 1024,
			rows: [firstRow, { storePath: toolPath, roots: 'github:acme/app/main/a' }]
		},
		{
			name: 'stops adding rows at the byte budget',
			maxBytes: 250,
			rows: [firstRow]
		}
	])('$name', ({ maxBytes, rows }) => {
		expect(gapTable(gaps, { maxBytes })).toStrictEqual(rows);
	});
});

function aterm(options: {
	readonly output: StorePathString;
	readonly inputs?: readonly StorePathString[];
	readonly allowSubstitutes?: boolean;
}): string {
	const inputs = (options.inputs ?? [])
		.map((drvPath) => `("${drvPath}",["out"])`)
		.join(',');
	const environment =
		options.allowSubstitutes === false ? '[("allowSubstitutes","")]' : '[]';

	return `Derive([("out","${options.output}","","")],[${inputs}],[],"x86_64-linux","/bin/sh",[],${environment})`;
}

const derivations = new Map([
	[appDrv, aterm({ output: appPath })],
	[
		profileDrv,
		aterm({ output: profilePath, inputs: [toolDrv], allowSubstitutes: false })
	],
	[toolDrv, aterm({ output: toolPath })]
]);
const closures = new Map([
	[appDrv, [appDrv]],
	[profileDrv, [profileDrv, toolDrv]],
	[toolDrv, [toolDrv]]
]);

function closureOf(drvPath: string): readonly { storePath: StorePathString }[] {
	const closure = closures.get(storePathSchema.parse(drvPath)) ?? [];

	return closure.map((storePath) => ({ storePath }));
}

const reader = {
	resolveClosure: (paths: readonly string[]) =>
		Promise.resolve(paths.flatMap((drvPath) => closureOf(drvPath))),
	readDerivation: (drvPath: string) => {
		const contents = derivations.get(storePathSchema.parse(drvPath)) ?? '';

		return Promise.resolve(Derivation.parse(contents));
	}
};

describe('closureRecordAction', () => {
	it('writes the record for every root of the manifest', async () => {
		await withWorkspace(async (workspace) => {
			await closureRecordAction(
				{
					targets: JSON.stringify([
						{
							attr: 'app',
							system: 'x86_64-linux',
							os: 'ubuntu-latest',
							rootSuffix: 'app',
							rootDrvPath: appDrv
						},
						{
							attr: 'home',
							system: 'x86_64-linux',
							os: 'ubuntu-latest',
							rootSuffix: 'home',
							components: [
								{ attr: 'home.profile', rootDrvPath: profileDrv },
								{ attr: 'home.tool', rootDrvPath: toolDrv }
							]
						}
					]),
					url: tenantUrl,
					rootPrefix: 'github:acme/app/main',
					recordFile: workspace.recordFile
				},
				{
					environment: { GITHUB_OUTPUT: workspace.outputFile },
					reporter: recordingGithubReporter().reporter,
					dependencies: {
						substituters: [`${tenantUrl}/cache/gh-1-pr-2`, upstreamUrl],
						createArtifactName: () => 'cupboard-closure-record-test',
						reader
					}
				}
			);

			expect({
				record: await readJson(workspace.recordFile),
				outputs: await readFile(workspace.outputFile, 'utf8')
			}).toStrictEqual({
				record: {
					version: closureRecordVersion,
					roots: [
						{
							name: 'github:acme/app/main/app',
							targets: [appPath],
							bestEffort: false
						},
						{
							name: 'github:acme/app/main/home',
							targets: [profilePath, toolPath],
							bestEffort: false
						}
					],
					uncheckedRoots: [],
					localBuilds: [{ storePath: profilePath, buildInputs: [toolPath] }],
					sources: [],
					upstreams: [upstreamUrl]
				},
				outputs: [
					`record-file=${workspace.recordFile}`,
					'artifact-name=cupboard-closure-record-test',
					''
				].join('\n')
			});
		});
	});
});
