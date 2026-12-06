import { createHash } from 'node:crypto';
import { appendFile, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { env } from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { cacheUrl, publicKeyUrl } from '@cupboard/nix-store/cache-url';
import { NixConfig } from '@cupboard/nix-store/nix-config';
import {
	type NixPublicKey,
	parsePublishedNixPublicKeys
} from '@cupboard/nix-store/public-key';
import { cacheNameSchema } from '@cupboard/nix-store/scalars';
import { canonicalHref, parseBaseUrl } from '@cupboard/nix-store/url';
import { discardResponseBody } from '@cupboard/shared/cleanup';
import {
	CodedError,
	genericExitCode,
	UsageError
} from '@cupboard/shared/errors';
import {
	createOctokitClient,
	filterGithubReleases
} from '@cupboard/shared/octokit';
import { readResponseText } from '@cupboard/shared/response-body';

import {
	collectReleaseUpgradeNotes,
	type ReleaseUpgradeFragment,
	replaceReleaseUpgradeNotes
} from './release-upgrade-notes.ts';

type Environment = Readonly<Record<string, string | undefined>>;

type Octokit = ReturnType<typeof createOctokitClient>;

interface AssetSummary {
	readonly id: number;
	readonly name: string;
}

interface ReleaseSummary {
	readonly id: number;
	readonly tagName: string;
	readonly draft: boolean;
	readonly uploadUrl: string;
	readonly htmlUrl: string;
	readonly body: string;
	readonly assets: readonly AssetSummary[];
}

interface DraftReleaseSelection {
	readonly existing: ReleaseSummary | undefined;
	readonly duplicates: readonly ReleaseSummary[];
	readonly published: ReleaseSummary | undefined;
}

interface ChecksumEntry {
	readonly name: string;
	readonly sha256: string;
}

interface CreateDraftBody {
	readonly tag_name: string;
	readonly target_commitish: string;
	readonly name: string;
	readonly body: string;
	readonly draft: true;
	readonly generate_release_notes: true;
}

interface UpdateDraftBody {
	readonly target_commitish: string;
	readonly name: string;
	readonly body: string;
	readonly draft: true;
}

type DraftPlan =
	| { readonly kind: 'create'; readonly body: CreateDraftBody }
	| {
			readonly kind: 'update';
			readonly releaseId: number;
			readonly body: UpdateDraftBody;
	  };

interface CreateDraftOptions {
	readonly version: string;
	readonly repository: Repository;
	readonly commitish: string;
	readonly name: string;
	readonly body: string;
	readonly upgradeNotes: readonly ReleaseUpgradeFragment[];
}

interface UpdateDraftOptions {
	readonly commitish: string;
	readonly name: string;
	readonly version: string;
	readonly repository: Repository;
	readonly body: string;
	readonly upgradeNotes: readonly ReleaseUpgradeFragment[];
}

interface Repository {
	readonly owner: string;
	readonly repo: string;
}

interface PublishInputs {
	readonly version: string;
	readonly githubToken: string;
	readonly repository: Repository;
	readonly commitish: string;
	readonly name: string;
	readonly directory: string;
	readonly baseUrl: URL;
	readonly repositoryDirectory: string;
}

const fallbackReleaseRepository = 'cupboard/cupboard';
const fallbackCacheUrl = 'https://cupboard.supply/t/cupboard';
const releaseCacheName = cacheNameSchema.parse('releases');
const canonicalVersionPattern =
	/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const checksumsFileName = 'checksums.txt';

export const releaseArchiveNames: readonly string[] = [
	'cupboard-linux-arm64.tar.gz',
	'cupboard-linux-x64.tar.gz',
	'cupboard-macos-arm64.tar.gz'
];

export const releaseAssetNames: readonly string[] = [
	checksumsFileName,
	...releaseArchiveNames
];

export class MissingInputError extends UsageError {
	public readonly input: string;
	constructor(input: string) {
		super(`${input} is required`);
		this.input = input;
		this.name = 'MissingInputError';
	}
}

export class NonCanonicalVersionError extends UsageError {
	public readonly version: string;
	constructor(version: string) {
		super(
			`version must be canonical (v<major>.<minor>.<patch>), got '${version}'`
		);
		this.version = version;
		this.name = 'NonCanonicalVersionError';
	}
}

class MalformedRepositoryError extends UsageError {
	public readonly value: string;
	constructor(value: string) {
		super(`repository must be <owner>/<name>, got '${value}'`);
		this.value = value;
		this.name = 'MalformedRepositoryError';
	}
}

// The diagnostic names the input only, never the value, which may hold a
// credential the workflow meant to keep out of the log.
class MalformedCacheUrlError extends UsageError {
	constructor() {
		super(
			'CACHE_URL must be an http(s) URL without credentials, a query, or a fragment'
		);
		this.name = 'MalformedCacheUrlError';
	}
}

class UnknownCommandError extends UsageError {
	public readonly command: string;
	constructor(command: string) {
		super(`expected 'checksums' or 'publish', got '${command}'`);
		this.command = command;
		this.name = 'UnknownCommandError';
	}
}

class PublishedReleaseExistsError extends CodedError {
	public readonly version: string;
	constructor(version: string) {
		super(`a published release for ${version} already exists`);
		this.version = version;
		this.name = 'PublishedReleaseExistsError';
	}
}

export class ReleaseAssetMismatchError extends CodedError {
	public readonly unexpected: readonly string[];
	public readonly missing: readonly string[];
	constructor(unexpected: readonly string[], missing: readonly string[]) {
		super(
			`release assets differ from the expected files (unexpected: ${describeNames(unexpected)}; missing: ${describeNames(missing)})`
		);
		this.unexpected = unexpected;
		this.missing = missing;
		this.name = 'ReleaseAssetMismatchError';
	}
}

function describeNames(names: readonly string[]): string {
	return names.length === 0 ? 'none' : names.join(', ');
}

export class PublicKeyFetchError extends CodedError {
	public readonly url: string;
	public readonly status: number;
	constructor(url: string, status: number) {
		super(`fetching ${url} failed with status ${String(status)}`);
		this.url = url;
		this.status = status;
		this.name = 'PublicKeyFetchError';
	}
}

/**
Assert a version is already in the canonical `v<major>.<minor>.<patch>` form
the build step resolves it to, returning it unchanged. Canonicalisation lives
in the build script alone; the rest of the pipeline only checks the shape.
*/
export function assertCanonicalVersion(version: string): string {
	if (version === '') {
		throw new MissingInputError('version');
	}

	if (!canonicalVersionPattern.test(version)) {
		throw new NonCanonicalVersionError(version);
	}

	return version;
}

export function selectDraftRelease(
	releases: readonly ReleaseSummary[],
	version: string
): DraftReleaseSelection {
	const drafts = releases.filter(
		(release) => release.draft && release.tagName === version
	);

	return {
		existing: drafts[0],
		duplicates: drafts.slice(1),
		published: releases.find(
			(release) => !release.draft && release.tagName === version
		)
	};
}

export function createDraftBody(options: CreateDraftOptions): CreateDraftBody {
	return {
		tag_name: options.version,
		target_commitish: options.commitish,
		name: options.name,
		body: replaceReleaseUpgradeNotes(options.body, options.upgradeNotes),
		draft: true,
		generate_release_notes: true
	};
}

type FetchLike = (url: string) => Promise<Response>;

const maximumPublishedKeyBytes = 64 * 1024;

/**
Fetches all public keys published by the release cache at `/pubkey`. During a
key rotation the endpoint lists more than one key. A client's
`trusted-public-keys` must list all of them, because a path may be signed
with any of them.
*/
export async function fetchCachePublicKeys(
	baseUrl: URL,
	fetchLike: FetchLike = fetch
): Promise<readonly NixPublicKey[]> {
	const url = canonicalHref(publicKeyUrl(baseUrl));
	const response = await fetchLike(url);

	if (!response.ok) {
		await discardResponseBody(response);
		throw new PublicKeyFetchError(url, response.status);
	}

	const key = await readResponseText(response, {
		description: 'cache public key',
		maximumBytes: maximumPublishedKeyBytes
	});

	return parsePublishedNixPublicKeys(key);
}

export function substituterSection(options: {
	readonly baseUrl: URL;
	readonly publicKeys: readonly NixPublicKey[];
}): string {
	const nixConfig = new NixConfig(
		cacheUrl(options.baseUrl, { kind: 'named', name: releaseCacheName }),
		options.publicKeys.map((publicKey) => publicKey.value).join(' ')
	);

	return [
		'## Substitute from the release cache',
		'',
		'Cupboard publishes every versioned release to one Nix binary cache.',
		'Configure it once in nix.conf to fetch releases instead of building:',
		'',
		'```',
		nixConfig.render().trimEnd(),
		'```'
	].join('\n');
}

export function updateDraftBody(options: UpdateDraftOptions): UpdateDraftBody {
	return {
		target_commitish: options.commitish,
		name: options.name,
		body: replaceReleaseUpgradeNotes(options.body, options.upgradeNotes),
		draft: true
	};
}

export function assetContentType(assetName: string): string {
	if (assetName.endsWith('.tar.gz')) {
		return 'application/gzip';
	}

	if (assetName.endsWith('.txt')) {
		return 'text/plain; charset=utf-8';
	}

	return 'application/octet-stream';
}

/**
Returns `expected` when `fileNames` lists exactly those names. Any other name,
or a missing one, throws `ReleaseAssetMismatchError`.
*/
export function matchReleaseFiles(
	fileNames: readonly string[],
	expected: readonly string[]
): string[] {
	const unexpected = fileNames
		.filter((name) => !expected.includes(name))
		.toSorted(compareStrings);
	const missing = expected.filter((name) => !fileNames.includes(name));

	if (unexpected.length > 0 || missing.length > 0) {
		throw new ReleaseAssetMismatchError(unexpected, missing);
	}

	return [...expected];
}

function compareStrings(a: string, b: string): number {
	if (a < b) {
		return -1;
	}

	return a > b ? 1 : 0;
}

export function renderChecksums(entries: readonly ChecksumEntry[]): string {
	return entries
		.map((entry) => `${entry.sha256}  ${entry.name}`)
		.join('\n')
		.concat('\n');
}

export async function checksumsAction(
	environment: Environment = env
): Promise<void> {
	const directory = path.resolve(
		requireInput(input(environment, 'DIRECTORY'), 'directory')
	);
	const checksumsFile = path.join(directory, checksumsFileName);
	const fileNames = await readdir(directory);
	const targets = matchReleaseFiles(
		fileNames.filter((name) => name !== checksumsFileName),
		releaseArchiveNames
	);
	const entries: ChecksumEntry[] = [];

	for (const name of targets) {
		const sha256 = createHash('sha256')
			.update(await readFile(path.join(directory, name)))
			.digest('hex');

		entries.push({ name, sha256 });
	}

	await writeFile(checksumsFile, renderChecksums(entries));
	await setOutput(environment, 'checksums-file', checksumsFile);

	log(`Wrote checksums for ${String(entries.length)} archive(s)`);
}

export async function publishAction(
	environment: Environment = env
): Promise<void> {
	const inputs = publishInputs(environment);
	const octokit = createOctokitClient(
		inputs.githubToken === '' ? {} : { auth: inputs.githubToken }
	);

	log(
		`Publishing ${inputs.version} to ${inputs.repository.owner}/${inputs.repository.repo}`
	);

	const releases = await listReleases(octokit, inputs.repository);
	const selection = selectDraftRelease(releases, inputs.version);

	if (selection.published !== undefined) {
		throw new PublishedReleaseExistsError(inputs.version);
	}

	const upgradeNotes = await collectReleaseUpgradeNotes({
		directory: inputs.repositoryDirectory,
		commitish: inputs.commitish,
		version: inputs.version,
		repository: inputs.repository,
		releases
	});

	const body = substituterSection({
		baseUrl: inputs.baseUrl,
		publicKeys: await fetchCachePublicKeys(inputs.baseUrl)
	});
	const draft: DraftPlan =
		selection.existing === undefined
			? {
					kind: 'create',
					body: createDraftBody({
						version: inputs.version,
						repository: inputs.repository,
						commitish: inputs.commitish,
						name: inputs.name,
						body,
						upgradeNotes
					})
				}
			: {
					kind: 'update',
					releaseId: selection.existing.id,
					body: updateDraftBody({
						version: inputs.version,
						repository: inputs.repository,
						commitish: inputs.commitish,
						name: inputs.name,
						body: selection.existing.body,
						upgradeNotes
					})
				};

	const assetNames = matchReleaseFiles(
		await readdir(inputs.directory),
		releaseAssetNames
	);

	for (const duplicate of selection.duplicates) {
		log(`Removing duplicate draft release #${String(duplicate.id)}`);
		await octokit.rest.repos.deleteRelease({
			...inputs.repository,
			release_id: duplicate.id
		});
	}

	const release = await upsertDraft(octokit, inputs, draft);
	await removeUnexpectedAssets(octokit, inputs, release);

	for (const assetName of assetNames) {
		await uploadReleaseAsset(octokit, inputs, release, assetName);
	}

	await setOutput(environment, 'release-id', String(release.id));
	await setOutput(environment, 'release-url', release.htmlUrl);

	log(`Draft release ready: ${release.htmlUrl}`);
}

async function listReleases(
	octokit: Octokit,
	repository: Repository
): Promise<ReleaseSummary[]> {
	const releases = await filterGithubReleases(octokit, repository, () => true);

	return releases.map((release) => toReleaseSummary(release));
}

async function upsertDraft(
	octokit: Octokit,
	inputs: PublishInputs,
	draft: DraftPlan
): Promise<ReleaseSummary> {
	if (draft.kind === 'create') {
		log(`Creating draft release ${inputs.version}`);
		const { data } = await octokit.rest.repos.createRelease({
			...inputs.repository,
			...draft.body
		});
		return toReleaseSummary(data);
	}

	log(`Updating draft release ${inputs.version} (#${String(draft.releaseId)})`);
	const { data } = await octokit.rest.repos.updateRelease({
		...inputs.repository,
		release_id: draft.releaseId,
		...draft.body
	});
	return toReleaseSummary(data);
}

async function removeUnexpectedAssets(
	octokit: Octokit,
	inputs: PublishInputs,
	release: ReleaseSummary
): Promise<void> {
	for (const asset of release.assets) {
		if (releaseAssetNames.includes(asset.name)) {
			continue;
		}

		log(`Removing ${asset.name}, which is not a release asset`);
		await octokit.rest.repos.deleteReleaseAsset({
			...inputs.repository,
			asset_id: asset.id
		});
	}
}

async function uploadReleaseAsset(
	octokit: Octokit,
	inputs: PublishInputs,
	release: ReleaseSummary,
	assetName: string
): Promise<void> {
	const existingAsset = release.assets.find(
		(asset) => asset.name === assetName
	);

	if (existingAsset !== undefined) {
		await octokit.rest.repos.deleteReleaseAsset({
			...inputs.repository,
			asset_id: existingAsset.id
		});
	}

	log(
		`${existingAsset === undefined ? 'Uploading' : 'Replacing'} ${assetName}`
	);

	const data = await readFile(path.join(inputs.directory, assetName));

	await octokit.request(`POST ${release.uploadUrl}`, {
		name: assetName,
		data,
		headers: { 'content-type': assetContentType(assetName) }
	});
}

function toReleaseSummary(release: {
	readonly id: number;
	readonly tag_name: string;
	readonly draft: boolean;
	readonly upload_url: string;
	readonly html_url: string;
	readonly body?: string | null;
	readonly assets: readonly { readonly id: number; readonly name: string }[];
}): ReleaseSummary {
	return {
		id: release.id,
		tagName: release.tag_name,
		draft: release.draft,
		uploadUrl: release.upload_url,
		htmlUrl: release.html_url,
		body: release.body ?? '',
		assets: release.assets.map((asset) => ({ id: asset.id, name: asset.name }))
	};
}

function publishInputs(environment: Environment): PublishInputs {
	const version = assertCanonicalVersion(input(environment, 'VERSION'));
	const scriptDirectory = fileURLToPath(new URL('..', import.meta.url));

	return {
		version,
		githubToken: input(environment, 'GITHUB_TOKEN'),
		repository: parseRepository(
			input(
				environment,
				'RELEASE_REPOSITORY',
				environment.GITHUB_REPOSITORY ?? fallbackReleaseRepository
			)
		),
		commitish: requireInput(
			input(environment, 'COMMITISH', environment.GITHUB_SHA ?? ''),
			'commitish'
		),
		name: input(environment, 'NAME', version),
		directory: path.resolve(
			requireInput(input(environment, 'DIRECTORY'), 'directory')
		),
		baseUrl: parseCacheUrl(input(environment, 'CACHE_URL', fallbackCacheUrl)),
		repositoryDirectory: path.resolve(
			input(environment, 'REPOSITORY_DIRECTORY', scriptDirectory)
		)
	};
}

function parseCacheUrl(value: string): URL {
	try {
		return parseBaseUrl(new URL(value));
	} catch {
		throw new MalformedCacheUrlError();
	}
}

function parseRepository(value: string): Repository {
	const slash = value.indexOf('/');

	if (slash <= 0 || slash === value.length - 1) {
		throw new MalformedRepositoryError(value);
	}

	return { owner: value.slice(0, slash), repo: value.slice(slash + 1) };
}

function input(environment: Environment, name: string, fallback = ''): string {
	const value = environment['INPUT_' + name] ?? environment[name] ?? fallback;

	return value.trim();
}

function requireInput(value: string, name: string): string {
	if (value === '') {
		throw new MissingInputError(name);
	}

	return value;
}

async function setOutput(
	environment: Environment,
	name: string,
	value: string
): Promise<void> {
	const filePath = environment.GITHUB_OUTPUT;

	if (filePath === undefined || filePath === '') {
		return;
	}

	await appendFile(filePath, `${name}=${value}\n`);
}

function log(message: string): void {
	console.log(message);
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
	const command = process.argv[2];

	if (command === 'checksums') {
		await checksumsAction();
		return;
	}

	if (command === 'publish') {
		await publishAction();
		return;
	}

	throw new UnknownCommandError(command ?? '');
}

if (
	process.argv[1] !== undefined &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	await main();
}
