import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { env } from 'node:process';

import {
	absentStatuses,
	cacheAccess,
	consumerReadCaches,
	discoverNixStoreConfig,
	Nix,
	withReadAuthentication
} from '@cupboard/nix';
import {
	CachedClosureReader,
	type CachedClosureReaderOptions,
	type CachedClosureSource
} from '@cupboard/nix/cache-metadata';
import { parseTenantCacheUrl } from '@cupboard/nix-store/cache-url';
import { StorePath } from '@cupboard/nix-store/store-path';
import {
	createGithubReporter,
	formatCount,
	type Reporter,
	ResultTable
} from '@cupboard/reporter';
import { formatErrorWithCauses } from '@cupboard/shared/errors';
import type { Command } from 'commander';
import { StatusCodes } from 'http-status-codes';

import {
	buildClosureRecord,
	checkClosures,
	type ClosureAvailability,
	type ClosureCheckReport,
	type ClosureGap,
	type ClosureRecord,
	closureRecordSchema,
	type DerivationGraphReader,
	type ReferenceLookup,
	type UpstreamLookup,
	upstreamSubstituters
} from '../closure-check.ts';
import { resolveAccessKey } from '../cupboard-run.ts';
import {
	ClosureGapsError,
	ClosureRecordInvalidError,
	ClosureRecordMissingError,
	MissingInputError
} from '../errors.ts';
import {
	type Environment,
	parseLines,
	requireEnvironment,
	setOutput
} from '../inputs.ts';
import {
	accessKeyCredential,
	isEnabled,
	provided,
	providedAccessKey,
	providedCacheSelection,
	providedUrl
} from '../options.ts';
import { expandComponents } from '../publish-plan.ts';
import { cacheUrlFor } from '../substituters.ts';

import { parseTargets } from './plan.ts';

export interface ClosureRecordOptions {
	readonly targets?: string;
	readonly url?: string;
	readonly rootPrefix?: string;
	readonly recordFile?: string;
}

export interface ClosureRecordDependencies {
	readonly reader?: DerivationGraphReader;
	/**
	The substituters from the run's Nix configuration. The default reads the
	runner's configuration.
	*/
	readonly substituters?: readonly string[];
	readonly createArtifactName?: () => string;
	readonly signal?: AbortSignal;
}

export interface ClosureCheckOptions {
	readonly recordFile?: string;
	readonly url?: string;
	readonly cache?: string;
	readonly readCaches?: string;
	readonly enforce?: string;
	readonly resultFile?: string;
}

export interface ClosureCheckDependencies {
	/**
	Fetches narinfos and metadata pages. The default adds the job's read
	credentials to requests for the tenant's caches.
	*/
	readonly fetcher?: typeof fetch;
	/**
	Fetches without credentials, to read whether a cache is public. The default
	is `fetch`.
	*/
	readonly anonymousFetcher?: typeof fetch;
	readonly createArtifactName?: () => string;
	readonly signal?: AbortSignal;
}

export function registerClosureRecordCommand(
	program: Command,
	environment: Environment = env,
	signal?: AbortSignal
): void {
	program
		.command('closure-record')
		.description(
			'Record the target paths of each root and the paths that consumers produce themselves, for the closure check.'
		)
		.requiredOption('--targets <json>', 'JSON target manifest that was planned')
		.requiredOption('--url <url>', 'tenant URL or cache URL of the run')
		.requiredOption(
			'--root-prefix <prefix>',
			"prefix used to form each target's retention root"
		)
		.option(
			'--record-file <path>',
			'where to write the record (default: a file under RUNNER_TEMP)'
		)
		.action((options: ClosureRecordOptions) =>
			closureRecordAction(options, {
				environment,
				dependencies: signal === undefined ? {} : { signal }
			})
		);
}

export function registerClosureCheckCommand(
	program: Command,
	environment: Environment = env,
	signal?: AbortSignal
): void {
	program
		.command('closure-check')
		.description(
			'Check that a cache or an upstream substituter serves every path in the closure of each recorded root.'
		)
		.requiredOption(
			'--record-file <path>',
			'closure record written by closure-record'
		)
		.requiredOption('--url <url>', 'tenant URL of the destination')
		.option('--cache <name>', 'named destination cache')
		.option(
			'--read-caches <urls>',
			'read caches that the run declares, one URL per line'
		)
		.option(
			'--enforce <value>',
			'fail when a path is in no cache: true or false',
			'false'
		)
		.option(
			'--result-file <path>',
			'where to write the report as JSON (default: a file under RUNNER_TEMP)'
		)
		.action(async (options: ClosureCheckOptions) => {
			await closureCheckAction(options, {
				environment,
				dependencies: signal === undefined ? {} : { signal }
			});
		});
}

/**
Writes the closure record for a planned manifest. It reads the derivations
that evaluation left in the runner's store, so it runs in the job that
evaluated the manifest.
*/
export async function closureRecordAction(
	options: ClosureRecordOptions,
	injected: {
		environment?: Environment;
		reporter?: Reporter;
		dependencies?: ClosureRecordDependencies;
	} = {}
): Promise<void> {
	const environment = injected.environment ?? env;
	const reporter = injected.reporter ?? createGithubReporter({ environment });
	const dependencies = injected.dependencies ?? {};
	const targets = expandComponents(parseTargets(options.targets));
	const url = requiredUrl(options.url);
	const rootPrefix = provided(options.rootPrefix);

	if (rootPrefix === undefined) {
		throw new MissingInputError('root-prefix');
	}

	const recordFile =
		provided(options.recordFile) ??
		path.join(
			requireEnvironment(environment, 'RUNNER_TEMP'),
			'cupboard-closure-record.json'
		);
	const record = await reporter.phase(
		'Recording the closure of each root',
		async (phase) => {
			const built = await buildClosureRecord({
				targets,
				rootPrefix,
				upstreams: upstreamSubstituters(
					dependencies.substituters ??
						discoverNixStoreConfig().substitution.substituters,
					parseTenantCacheUrl(url).tenantUrl
				),
				reader:
					dependencies.reader ??
					Nix.openForAvailability(
						dependencies.signal === undefined
							? {}
							: { signal: dependencies.signal }
					)
			});

			phase.fact('Roots', built.roots.length);
			phase.fact('Local builds', built.localBuilds.length);
			phase.fact('Evaluation sources', built.sources.length);

			return built;
		}
	);

	await mkdir(path.dirname(recordFile), { recursive: true });
	await writeFile(recordFile, `${JSON.stringify(record)}\n`);
	await setOutput(environment, 'record-file', recordFile);
	await setOutput(
		environment,
		'artifact-name',
		dependencies.createArtifactName?.() ??
			`cupboard-closure-record-${randomUUID()}`
	);
}

/**
Checks the closure of every root in a closure record against the destination
cache, the declared read caches that `consumerReadCaches` counts, and the
record's upstream substituters. It writes the report to the result file and
the job summary, and warns about each path that no cache serves. With
`enforce`, such a path fails the step with {@link ClosureGapsError}.
*/
export async function closureCheckAction(
	options: ClosureCheckOptions,
	injected: {
		environment?: Environment;
		reporter?: Reporter;
		dependencies?: ClosureCheckDependencies;
	} = {}
): Promise<ClosureCheckReport> {
	const environment = injected.environment ?? env;
	const reporter = injected.reporter ?? createGithubReporter({ environment });
	const dependencies = injected.dependencies ?? {};
	const recordFile = provided(options.recordFile);

	if (recordFile === undefined) {
		throw new MissingInputError('record-file');
	}

	const url = requiredUrl(options.url);
	const isEnforced = isEnabled('enforce', options.enforce, false);
	const resultFile =
		provided(options.resultFile) ??
		path.join(
			requireEnvironment(environment, 'RUNNER_TEMP'),
			'cupboard-closure-check.json'
		);
	const record = await readRecord(recordFile);
	const credential = accessKeyCredential(
		resolveAccessKey(
			providedAccessKey('access-key', environment.ACCESS_KEY),
			environment,
			'cache'
		)
	);
	const fetcher =
		dependencies.fetcher ?? withReadAuthentication(fetch, { tenantUrl: url });
	const readerOptions =
		dependencies.signal === undefined ? {} : { signal: dependencies.signal };
	const destination = cacheUrlFor(url, providedCacheSelection(options.cache));
	const anonymousFetch = dependencies.anonymousFetcher ?? fetch;
	const readCaches = await consumerReadCaches({
		destination,
		readCaches: parseLines(options.readCaches ?? '').map(
			(line) => new URL(line)
		),
		anonymousAccess: (cache) =>
			cacheAccess(cache, { fetch: anonymousFetch, ...readerOptions }),
		sessionAccess: (cache) =>
			cacheAccess(cache, { fetch: fetcher, ...readerOptions })
	});

	for (const refused of readCaches.refused) {
		reporter.warn('closure-read-cache-refused', {
			value: refused.href,
			humanMessage: `${refused.href} refused the job's read credentials, so the check does not count the paths in it.`
		});
	}

	for (const unusable of readCaches.unusable) {
		reporter.warn('closure-read-cache-unusable', {
			value: unusable.href,
			humanMessage: `${unusable.href} does not serve a nix-cache-info, so the check does not count the paths in it.`
		});
	}

	for (const failure of readCaches.unanswered) {
		const reason = formatErrorWithCauses(failure);

		reporter.warn('closure-read-cache-unanswered', {
			value: reason,
			humanMessage: `${reason}\nThe check does not count the paths in that read cache.`
		});
	}

	const availability: ClosureAvailability = {
		destination: referenceLookup(
			{
				url: destination,
				paths: [],
				...(credential !== undefined && { credential })
			},
			fetcher,
			readerOptions
		),
		readCaches: readCaches.counted.map((readCache) =>
			referenceLookup(
				{ url: readCache, paths: [] },
				unservedAsAbsent(fetcher, { isNarInfoOnly: false }),
				readerOptions
			)
		),
		upstreams: record.upstreams.map((upstream) =>
			upstreamLookup(upstream, fetcher, readerOptions)
		)
	};
	const report = await reporter.phase('Checking the published closures', () =>
		checkClosures(record, availability, readerOptions)
	);

	const artifactName =
		dependencies.createArtifactName?.() ??
		`cupboard-closure-check-${randomUUID()}`;

	await mkdir(path.dirname(resultFile), { recursive: true });
	await writeFile(
		resultFile,
		`${JSON.stringify({ mode: isEnforced ? 'enforce' : 'warn', ...report })}\n`
	);
	await setOutput(environment, 'result-file', resultFile);
	await setOutput(environment, 'artifact-name', artifactName);
	reportClosureCheck(reporter, report, artifactName);

	if (isEnforced && report.gaps.length > 0) {
		throw new ClosureGapsError(report.gaps.length);
	}

	return report;
}

function requiredUrl(value: string | undefined): URL {
	const url = providedUrl('url', value);

	if (url === undefined) {
		throw new MissingInputError('url');
	}

	return url;
}

async function readRecord(file: string): Promise<ClosureRecord> {
	let contents: string;

	try {
		contents = await readFile(file, 'utf8');
	} catch (error) {
		if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
			throw new ClosureRecordMissingError(file);
		}

		throw error;
	}

	try {
		const value: unknown = JSON.parse(contents);

		return closureRecordSchema.parse(value);
	} catch (error) {
		throw new ClosureRecordInvalidError(error);
	}
}

function referenceLookup(
	source: CachedClosureSource,
	fetcher: typeof fetch,
	options: CachedClosureReaderOptions
): ReferenceLookup {
	const reader = new CachedClosureReader(source, fetcher, options);

	return async (paths) => {
		const offers = await reader.offers(paths);

		return offers.map((offer) => offer?.references);
	};
}

const narInfoSuffix = '.narinfo';
const notFoundStatus: number = StatusCodes.NOT_FOUND;
const unauthorisedStatus: number = StatusCodes.UNAUTHORIZED;

/**
Whether the check counts a narinfo response with `status` as a path that the
upstream does not serve. Nix treats 403, 404 and 410 that way. Nix fails on a
401 unless `--fallback` is set, but the check models a consumer without
credentials, and such a consumer cannot fetch the path from that upstream.
*/
function isUnservedStatus(status: number): boolean {
	return absentStatuses.has(status) || status === unauthorisedStatus;
}

/**
Returns a fetcher that answers 404 in place of every other status that
{@link isUnservedStatus} accepts, for a narinfo or, unless `isNarInfoOnly`,
for any request. The cache reader treats any status other than a success or
404 as an error. A read cache that refuses the job's read session therefore
serves no path, as an upstream that refuses a consumer serves none.
*/
function unservedAsAbsent(
	fetcher: typeof fetch,
	options: {
		readonly isNarInfoOnly: boolean;
		readonly onConverted?: (pathname: string, status: number) => void;
	}
): typeof fetch {
	return async (input, init) => {
		const response = await fetcher(input, init);
		const { pathname } = new URL(input instanceof Request ? input.url : input);
		const isConverted =
			response.status !== notFoundStatus &&
			isUnservedStatus(response.status) &&
			(!options.isNarInfoOnly || pathname.endsWith(narInfoSuffix));

		if (!isConverted) {
			return response;
		}

		await response.body?.cancel();
		options.onConverted?.(pathname, response.status);

		return new Response(undefined, { status: StatusCodes.NOT_FOUND });
	};
}

/**
Looks up paths on one upstream substituter, and reports for each path the
status that the lookup converted to a 404.
*/
function upstreamLookup(
	upstream: string,
	fetcher: typeof fetch,
	options: CachedClosureReaderOptions
): UpstreamLookup {
	const statusOfHash = new Map<string, number>();
	const lookup = referenceLookup(
		{ url: new URL(upstream), paths: [] },
		unservedAsAbsent(fetcher, {
			isNarInfoOnly: true,
			onConverted: (pathname, status) => {
				statusOfHash.set(path.posix.basename(pathname, narInfoSuffix), status);
			}
		}),
		options
	);

	return {
		url: upstream,
		lookup: async (paths) => {
			const answers = await lookup(paths);
			const statuses = paths.map((storePath) => {
				const hash = StorePath.hash(storePath);
				const status = statusOfHash.get(hash);

				statusOfHash.delete(hash);

				return status;
			});

			return { answers, statuses };
		}
	};
}

// GitHub accepts at most 1 MiB of job summary from one step, and the step's
// summary also contains the counts.
const maximumGapTableBytes = 256 * 1024;
const maximumRootsPerRow = 5;

/**
One row of the summary's table: a path in no cache, and the first roots that
need it with a count of the others.
*/
interface GapRow {
	readonly storePath: string;
	readonly roots: string;
}

/**
Returns the rows of the summary's table that fit in `maxBytes`, in the order
of `gaps`.
*/
export function gapTable(
	gaps: readonly ClosureGap[],
	options: { readonly maxBytes?: number } = {}
): readonly GapRow[] {
	const maxBytes = options.maxBytes ?? maximumGapTableBytes;
	const rows: GapRow[] = [];
	let bytes = 0;

	for (const gap of gaps) {
		const row = { storePath: gap.storePath, roots: listedRoots(gap.roots) };
		// The markdown row adds the cell separators and a line break.
		const rowBytes =
			Buffer.byteLength(row.storePath) + Buffer.byteLength(row.roots) + 8;

		if (bytes + rowBytes > maxBytes) {
			break;
		}

		bytes += rowBytes;
		rows.push(row);
	}

	return rows;
}

function listedRoots(roots: readonly string[]): string {
	const listed = roots.slice(0, maximumRootsPerRow).join(', ');
	const others = roots.length - maximumRootsPerRow;

	return others > 0 ? `${listed}, and ${String(others)} more` : listed;
}

function reportClosureCheck(
	reporter: Reporter,
	report: ClosureCheckReport,
	artifactName: string
): void {
	const rows = gapTable(report.gaps);

	reporter.result({
		kind: 'closure-check',
		title: 'Published closures',
		data: report,
		rows: [
			{ label: 'Roots checked', value: formatCount(report.checkedRoots) },
			{
				label: 'Roots not checked',
				value: formatCount(report.uncheckedRoots.length)
			},
			{
				label: 'Best-effort roots left unchanged',
				value: formatCount(report.unpublishedRoots.length)
			},
			{
				label: 'Paths in the destination cache',
				value: formatCount(report.paths.destination)
			},
			{
				label: "Paths in the tenant's read caches",
				value: formatCount(report.paths['read-cache'])
			},
			{
				label: 'Paths from upstream substituters',
				value: formatCount(report.paths.upstream)
			},
			{
				label: 'Paths that consumers build locally',
				value: formatCount(report.paths['local-build'])
			},
			{
				label: 'Paths that evaluation creates',
				value: formatCount(report.paths['evaluation-source'])
			},
			{ label: 'Paths in no cache', value: formatCount(report.gaps.length) }
		],
		...(rows.length > 0 && {
			table: ResultTable.of(
				[
					{ key: 'storePath', label: 'Path in no cache' },
					{ key: 'roots', label: 'Roots that need it' }
				],
				rows
			)
		}),
		...(report.gaps.length > 0 && {
			note: [
				rows.length < report.gaps.length
					? `The table lists ${formatCount(rows.length)} of the ${formatCount(report.gaps.length)} paths. `
					: '',
				`The artifact ${artifactName} contains the whole report, with every path and every root that needs it.`
			]
		}),
		jobSummary: true
	});

	const unauthorised = report.upstreamStatuses.filter(
		(count) => count.status === unauthorisedStatus
	);

	for (const { upstream, paths } of unauthorised) {
		const pathUnit = paths === 1 ? 'path' : 'paths';

		reporter.warn('closure-upstream-unauthorised', {
			value: upstream,
			humanMessage: `${upstream} answered HTTP 401 for the narinfos of ${formatCount(paths)} ${pathUnit}, so it requires credentials. The check sends no credentials to upstream substituters, so it counted those paths as not served by this substituter.`
		});
	}

	for (const gap of report.gaps) {
		reporter.warn('closure-gap', {
			value: gap.storePath,
			humanMessage: `${gap.storePath} is in no cache that the check counts: the destination, the read caches or an upstream substituter. Consumers of ${listedRoots(gap.roots)} would build it.`
		});
	}
}
