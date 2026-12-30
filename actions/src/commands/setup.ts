import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process, { env } from 'node:process';
import { fileURLToPath } from 'node:url';

import { withReadAuthentication } from '@cupboard/nix';
import { CacheInfo } from '@cupboard/nix-store/cache-info';
import {
	parseTenantCacheUrl,
	publicKeyUrl,
	type TenantCacheUrl
} from '@cupboard/nix-store/cache-url';
import { InvalidTenantCacheUrlError } from '@cupboard/nix-store/errors';
import { NixConfig, renderNetrc } from '@cupboard/nix-store/nix-config';
import { parsePublishedNixPublicKeys } from '@cupboard/nix-store/public-key';
import {
	cacheAccessModeSchema,
	cacheNameSchema,
	type CachePriority,
	type CacheScope,
	cacheScopeSchema,
	isSameCacheScope
} from '@cupboard/nix-store/scalars';
import { canonicalHref } from '@cupboard/nix-store/url';
import {
	type AccessKeySecret,
	accessKeySecretSchema
} from '@cupboard/protocol/access-keys';
import {
	type CacheSummary,
	cacheSummarySchema
} from '@cupboard/protocol/caches';
import {
	readAccessFileEnvironment,
	readAccessSnapshotSchema,
	type ReadResource,
	readResourcesSchema,
	type ReadResourceState
} from '@cupboard/protocol/read-access';
import {
	isDestinationPreferred,
	reuseViewNameSchema,
	reuseViewPrioritySchema
} from '@cupboard/protocol/reuse-views';
import { createGithubReporter, type Reporter } from '@cupboard/reporter';
import {
	observeChildProcess,
	waitForAbortableChildProcess
} from '@cupboard/shared/child-process';
import { discardResponseBody } from '@cupboard/shared/cleanup';
import { workflowCommands } from '@cupboard/shared/github-actions';
import {
	basicAuthHeader,
	type BasicCredential,
	readUserInputSchema
} from '@cupboard/shared/http';
import { fetchWithProbeRetries } from '@cupboard/shared/paging';
import { readResponseText } from '@cupboard/shared/response-body';
import { retryingFetcher } from '@cupboard/shared/retry';
import type { Command } from 'commander';
import { StatusCodes } from 'http-status-codes';
import { z } from 'zod';

import { acquireCupboard } from '../cupboard-acquisition.ts';
import {
	parseResolvedCupboard,
	type ResolvedCupboard,
	serialiseResolvedCupboard
} from '../cupboard-resolution.ts';
import {
	cupboardDebugArguments,
	inspectCommandOptions,
	resolveAccessKey,
	runCupboard
} from '../cupboard-run.ts';
import {
	AccessKeyRejectedError,
	BaseCacheInvalidError,
	CacheAccessProbeError,
	CacheInfoFetchError,
	CacheInfoInvalidError,
	CachePublicKeyEmptyResponseError,
	CachePublicKeyRequestFailedError,
	CommandFailedError,
	CupboardReleaseSelectionConflictError,
	PrivateSubstitutersCacheUrlRequiredError,
	ProvisionCacheResultError,
	ProvisionCacheUrlRequiredError,
	ReadCachesInvalidError,
	ReadConfigurationFailedError,
	ReadConfigurationUnavailableError,
	ReferenceSourceInvalidError,
	ReuseViewPriorityError
} from '../errors.ts';
import {
	appendEnvironmentFile,
	type Environment,
	parseLines,
	requireEnvironment,
	setOutput
} from '../inputs.ts';
import {
	accessKeyCredential,
	basicCredentialForAccessKey,
	isEnabled,
	provided,
	providedAccessKey,
	providedCacheAccessKeys,
	providedCaches,
	providedPrivateSubstituters,
	providedUrl
} from '../options.ts';
import {
	fallbackReleaseRepository,
	installCupboard,
	normaliseVersion
} from '../release-install.ts';
import {
	cachePublicKeyRequestHeaders,
	type CacheSelection,
	cacheUrlFor,
	reuseViewUrlFor,
	substituterUrlFor
} from '../substituters.ts';

export interface SetupOptions {
	readonly cupboard?: string;
	readonly cupboardVersion?: string;
	readonly includePrereleases?: string;
	readonly githubToken?: string;
	readonly releaseRepository?: string;
	readonly expectedSourceCommit?: string;
	readonly installDir?: string;
	readonly addToPath?: string;
	readonly cacheUrl?: string;
	readonly cache?: string;
	readonly includeDefaultCache?: string;
	readonly provisionCache?: string;
	readonly cacheAccessMode?: string;
	readonly provisionCacheAccess?: string;
	readonly provisionCacheTtl?: string;
	readonly provisionCacheIdleClose?: string;
	readonly cacheAccessKeys?: string;
	readonly privateSubstituters?: string;
	readonly readCaches?: string;
	readonly referenceSource?: string;
	readonly baseCache?: string;
	readonly reuseView?: string;
	readonly audience?: string;
	readonly trustedPublicKey?: string;
	readonly nixConfigFile?: string;
	readonly checkoutDir?: string;
}

/**
Properties to use when setup creates a missing cache before configuring Nix.
An existing cache keeps its properties, but its access must match.
*/
export interface ProvisionCache {
	readonly name: string;
	readonly rootTtl: string;
	readonly idleClose: string;
}

export interface SetupInputs {
	readonly cupboard: ResolvedCupboard | undefined;
	readonly version: string;
	readonly includePrereleases: boolean;
	readonly githubToken: string;
	readonly releaseRepository: string;
	readonly expectedSourceCommit: string;
	readonly installDirectory: string;
	readonly addToPath: boolean;
	readonly cacheUrl: URL | undefined;
	readonly caches: readonly CacheSelection[];
	readonly privateSubstituters: readonly URL[];
	readonly readCaches: readonly CacheScope[];
	readonly referenceCache?: CacheScope;
	/**
	Whether every consumer of the destination also reads `referenceCache`, so a
	run can leave the paths that it serves out of the destination.
	*/
	readonly hasBaseCache: boolean;
	readonly provisionCache: ProvisionCache | undefined;
	readonly cacheAccessMode: 'public' | 'private' | undefined;
	readonly reuseView: string;
	readonly audience: string;
	readonly trustedPublicKey: string;
	readonly accessKey: AccessKeySecret | '';
	readonly nixConfigFile: string;
	readonly checkoutDirectory: string;
}

export interface SetupActionDependencies {
	readonly acquire?: typeof acquireCupboard;
	readonly fetch?: typeof fetch;
	readonly installRelease?: typeof installCupboard;
	readonly mask?: (value: string) => void;
	readonly run?: typeof runCupboard;
	readonly configureWithReadAccess?: (
		binaryPath: string,
		inputs: ConfigureNixInputs,
		target: URL,
		reuseView: string,
		signal?: AbortSignal
	) => Promise<void>;
	readonly signal?: AbortSignal;
}

interface ConfigureNixInputs extends Pick<
	SetupInputs,
	| 'caches'
	| 'privateSubstituters'
	| 'readCaches'
	| 'referenceCache'
	| 'hasBaseCache'
	| 'reuseView'
	| 'audience'
	| 'trustedPublicKey'
	| 'accessKey'
	| 'nixConfigFile'
	| 'cacheAccessMode'
	| 'provisionCache'
> {
	readonly cacheUrl: URL;
	readonly environment: Environment;
	readonly binaryPath: string;
	readonly inheritedNixConfig: string;
	readonly cacheMetadata?: boolean;
	readonly readFacts?: readonly ReadResourceState[];
	readonly readResources?: readonly ReadResource[];
	readonly sessionResultFile?: string;
	readonly omittedCaches?: readonly CacheScope[];
}

// What setup-configure learnt inside the read session, for the outputs that
// setup writes after it.
const sessionResultSchema = z.object({
	unavailableCaches: z.array(cacheScopeSchema),
	isBaseCacheUsable: z.boolean()
});

interface WriteNetrcOptions {
	readonly cacheUrl: URL;
	readonly accessKey: AccessKeySecret;
	readonly runnerTemporaryDirectory: string;
}

type NixIncludeKind = 'required' | 'optional';

export function registerSetupCommand(
	program: Command,
	environment: Environment = env,
	signal?: AbortSignal
): void {
	program
		.command('setup')
		.description(
			'Acquire cupboard and optionally export Nix binary cache configuration.'
		)
		.option(
			'--cupboard <json>',
			'canonical acquisition JSON from resolve-cupboard'
		)
		.option('--cupboard-version <version>', 'release tag to install, or latest')
		.option(
			'--include-prereleases <value>',
			'when resolving latest, consider prereleases: true or false'
		)
		.option(
			'--github-token <token>',
			'GitHub token for release, asset and attestation requests'
		)
		.option(
			'--release-repository <repository>',
			'repository that publishes cupboard releases and provenance'
		)
		.option(
			'--expected-source-commit <commit>',
			'require the release provenance to identify this full commit id'
		)
		.option(
			'--install-dir <directory>',
			'directory for acquired cupboard files'
		)
		.option(
			'--add-to-path <value>',
			'add the directory containing the acquired binary to PATH: true or false'
		)
		.option(
			'--cache-url <url>',
			'cupboard tenant URL to add to Nix substituters'
		)
		.option(
			'--cache <name>',
			'Add named caches at the tenant URL, one per line or comma-separated.'
		)
		.option('--audience <audience>', 'audience of the GitHub OIDC token')
		.option(
			'--cache-access-keys <json>',
			'Supply cache-specific access keys as a JSON array of cache scopes and access keys.'
		)
		.option(
			'--reference-source <url>',
			'Same-tenant reference cache, read with the access key or OIDC.'
		)
		.option(
			'--base-cache <url>',
			'Same-tenant cache that every consumer of the destination also reads.'
		)
		.option(
			'--read-caches <urls>',
			'Additional same-tenant cache URLs for runner reads, one per line.'
		)
		.option(
			'--private-substituters <urls>',
			'Authenticated HTTP(S) substituter URLs, one per line.'
		)
		.option(
			'--include-default-cache <boolean>',
			"Also configure the tenant's default cache, alongside any named caches."
		)
		.option(
			'--provision-cache <name>',
			"Create a missing cache with the run's OIDC token before configuring Nix."
		)
		.option('--cache-access-mode <mode>', 'Cache access: public or private.')
		.option(
			'--provision-cache-access <mode>',
			'Deprecated alias for --cache-access-mode, applied only with --provision-cache.'
		)
		.option(
			'--provision-cache-ttl <duration>',
			'Default root TTL for the created cache, e.g. 14d.'
		)
		.option(
			'--provision-cache-idle-close <duration>',
			'Idle lifetime for the created cache, e.g. 14d.'
		)
		.option(
			'--reuse-view <name>',
			'named tenant reuse view to add as a second substituter'
		)
		.option(
			'--trusted-public-key <key>',
			'Nix signing key to trust for cache reads'
		)
		.option(
			'--nix-config-file <path>',
			'existing Nix config file to append generated settings to'
		)
		.option(
			'--checkout-dir <directory>',
			'source checkout to build for a source acquisition'
		)
		.action((options: SetupOptions) =>
			setupAction(options, {
				environment,
				dependencies: {
					...(signal !== undefined && { signal })
				}
			})
		);

	program
		.command('setup-configure')
		.description('Configure Nix during an owned read session.')
		.requiredOption('--input-file <path>')
		.action((options: { readonly inputFile: string }) =>
			setupConfigureAction(options.inputFile, {
				environment,
				dependencies: {
					...(signal !== undefined && { signal })
				}
			})
		);
}

export function resolveSetupInputs(
	options: SetupOptions,
	environment: Environment
): SetupInputs {
	const accessKey = resolveAccessKey(
		providedAccessKey('access-key', environment.ACCESS_KEY),
		environment,
		'cache'
	);

	const configuredCacheUrl = providedUrl('cache-url', options.cacheUrl);
	const readTarget =
		configuredCacheUrl !== undefined &&
		parseLines(options.readCaches ?? '').length > 0
			? parseTenantCacheUrl(configuredCacheUrl)
			: undefined;
	const cacheUrl = readTarget?.tenantUrl ?? configuredCacheUrl;
	const privateSubstituters = providedPrivateSubstituters(
		options.privateSubstituters ?? environment.PRIVATE_SUBSTITUTERS
	);

	if (cacheUrl === undefined && privateSubstituters.length > 0) {
		throw new PrivateSubstitutersCacheUrlRequiredError();
	}

	const cupboardValue = provided(options.cupboard);
	const cupboard =
		cupboardValue === undefined
			? undefined
			: parseResolvedCupboard(cupboardValue);
	const releaseSelectors = [
		options.cupboardVersion,
		options.includePrereleases,
		options.releaseRepository,
		options.expectedSourceCommit
	];

	if (
		cupboard !== undefined &&
		releaseSelectors.some((value) => provided(value) !== undefined)
	) {
		throw new CupboardReleaseSelectionConflictError('cupboard');
	}
	const provisionCache = resolveProvisionCache(options, cacheUrl);

	const referenceSource = provided(options.referenceSource);
	const baseCacheUrl = provided(options.baseCache);
	const baseCache =
		baseCacheUrl === undefined
			? undefined
			: sameTenantCache(baseCacheUrl, cacheUrl, BaseCacheInvalidError);
	const referenceCache =
		referenceSource === undefined
			? baseCache
			: sameTenantCache(referenceSource, cacheUrl, ReferenceSourceInvalidError);
	const configuredCaches = resolveCaches({
		...options,
		cache:
			readTarget?.cache.kind === 'named' &&
			provided(options.cache) === undefined
				? readTarget.cache.name
				: options.cache,
		cacheAccessKeys: options.cacheAccessKeys ?? environment.CACHE_ACCESS_KEYS
	});
	// Setup requires every destination to be readable and to have the requested
	// access. A base cache is only read, and the run can do without it.
	const caches =
		baseCache === undefined
			? configuredCaches
			: configuredCaches.filter(
					({ cache, credential }) =>
						credential !== undefined || !isSameCacheScope(cache, baseCache)
				);
	const isBaseCacheInvalid =
		baseCache !== undefined &&
		(caches.length === 0 ||
			(referenceCache !== undefined &&
				!isSameCacheScope(referenceCache, baseCache)));

	if (isBaseCacheInvalid) {
		throw new BaseCacheInvalidError();
	}

	const readCaches = resolveReadCaches(
		options,
		cacheUrl,
		caches,
		accessKey,
		privateSubstituters
	);

	return {
		cupboard,
		version: normaliseVersion(provided(options.cupboardVersion) ?? 'latest'),
		includePrereleases: isEnabled(
			'include-prereleases',
			options.includePrereleases,
			true
		),
		githubToken: provided(options.githubToken ?? environment.GH_TOKEN) ?? '',
		releaseRepository:
			provided(options.releaseRepository) ??
			provided(environment.CUPBOARD_ACTION_REPOSITORY) ??
			provided(environment.GITHUB_ACTION_REPOSITORY) ??
			provided(environment.GITHUB_REPOSITORY) ??
			fallbackReleaseRepository,
		expectedSourceCommit: provided(options.expectedSourceCommit) ?? '',
		installDirectory:
			provided(options.installDir) ??
			path.join(requireEnvironment(environment, 'RUNNER_TEMP'), 'cupboard-bin'),
		addToPath: isEnabled('add-to-path', options.addToPath, true),
		cacheUrl,
		caches,
		privateSubstituters,
		readCaches,
		...(referenceCache !== undefined && { referenceCache }),
		hasBaseCache: baseCache !== undefined,
		provisionCache,
		cacheAccessMode: resolveCacheAccessMode(
			options,
			provisionCache !== undefined
		),
		reuseView: provided(options.reuseView) ?? '',
		audience: provided(options.audience) ?? '',
		trustedPublicKey: provided(options.trustedPublicKey) ?? '',
		accessKey,
		nixConfigFile: provided(options.nixConfigFile) ?? '',
		checkoutDirectory:
			provided(options.checkoutDir) ??
			(cupboard?.kind === 'source'
				? path.resolve(
						requireEnvironment(environment, 'GITHUB_ACTION_PATH'),
						'../..'
					)
				: '')
	};
}

function sameTenantCache(
	value: string,
	tenantUrl: URL | undefined,
	InvalidError: new (cause?: unknown) => Error
): CacheScope {
	let source: TenantCacheUrl;

	try {
		source = parseTenantCacheUrl(new URL(value));
	} catch (error) {
		throw new InvalidError(error);
	}

	if (
		tenantUrl === undefined ||
		canonicalHref(source.tenantUrl) !==
			canonicalHref(parseTenantCacheUrl(tenantUrl).tenantUrl)
	) {
		throw new InvalidError();
	}

	return source.cache;
}

function resolveReadCaches(
	options: SetupOptions,
	tenantUrl: URL | undefined,
	caches: readonly CacheSelection[],
	accessKey: AccessKeySecret | '',
	privateSubstituters: readonly URL[]
): readonly CacheScope[] {
	const entries = parseLines(options.readCaches ?? '');
	if (entries.length === 0) {
		return [];
	}
	if (tenantUrl === undefined || accessKey !== '') {
		throw new ReadCachesInvalidError(
			'Supply cache-url, and omit access-key and the job-level CUPBOARD_ACCESS_KEY: read caches use OIDC reads.'
		);
	}
	const extra: CacheScope[] = [];
	try {
		const tenant = canonicalHref(parseTenantCacheUrl(tenantUrl).tenantUrl);
		for (const entry of entries) {
			const url = new URL(entry);
			const parsed = parseTenantCacheUrl(url);
			if (canonicalHref(parsed.tenantUrl) !== tenant) {
				throw new ReadCachesInvalidError(
					'Every read cache must belong to the selected tenant.'
				);
			}
			const selected = caches.find((selection) =>
				isSameCacheScope(selection.cache, parsed.cache)
			);
			if (
				selected?.credential !== undefined ||
				privateSubstituters.some((substituter) => {
					const bare = new URL(substituter);
					bare.username = '';
					bare.password = '';
					return canonicalHref(bare) === canonicalHref(url);
				})
			) {
				throw new ReadCachesInvalidError(
					'Do not request OIDC reads for a cache that has its own access key.'
				);
			}
			if (
				selected === undefined &&
				extra.every((cache) => !isSameCacheScope(cache, parsed.cache))
			) {
				extra.push(parsed.cache);
			}
		}
		readResourcesSchema.parse([
			...caches.map(({ cache }) => ({
				type: 'cupboard_cache',
				cache,
				mode: 'content'
			})),
			...extra.map((cache) => ({
				type: 'cupboard_cache',
				cache,
				mode: 'content'
			})),
			...(provided(options.reuseView) === undefined
				? []
				: [{ type: 'cupboard_view', view: options.reuseView?.trim() }])
		]);
	} catch (error) {
		if (error instanceof ReadCachesInvalidError) {
			throw error;
		}
		throw new ReadCachesInvalidError(
			'Use canonical HTTP(S) cache URLs without credentials, a query or a fragment; select at most sixteen distinct caches and reuse views.'
		);
	}
	return extra;
}

function allReadCaches(
	inputs: Pick<SetupInputs, 'caches' | 'readCaches' | 'referenceCache'>
): readonly CacheSelection[] {
	const selected = [
		...inputs.caches,
		...inputs.readCaches.map((cache) => ({ cache }))
	];
	const referenceCache = inputs.referenceCache;
	if (
		referenceCache !== undefined &&
		selected.every(({ cache }) => !isSameCacheScope(cache, referenceCache))
	) {
		selected.push({ cache: referenceCache });
	}
	return selected;
}

function resolveProvisionCache(
	options: SetupOptions,
	cacheUrl: URL | undefined
): ProvisionCache | undefined {
	const name = provided(options.provisionCache);

	if (name === undefined) {
		return undefined;
	}

	if (cacheUrl === undefined) {
		throw new ProvisionCacheUrlRequiredError();
	}

	return {
		name,
		rootTtl: provided(options.provisionCacheTtl) ?? '',
		idleClose: provided(options.provisionCacheIdleClose) ?? ''
	};
}

function resolveCacheAccessMode(
	options: SetupOptions,
	isProvisioning: boolean
): 'public' | 'private' | undefined {
	const mode = provided(options.cacheAccessMode);
	const legacyMode = isProvisioning
		? provided(options.provisionCacheAccess)
		: undefined;
	if (mode !== undefined && legacyMode !== undefined && mode !== legacyMode) {
		throw new ProvisionCacheResultError(
			'cache-access-mode and provision-cache-access specify different access modes.'
		);
	}
	const access = mode ?? legacyMode;
	if (access !== undefined && access !== 'public' && access !== 'private') {
		throw new ProvisionCacheResultError(
			`Unknown cache access mode "${access}". Use public or private.`
		);
	}

	return access;
}

/**
Resolves the caches to configure and attaches cache-specific access keys.
If the cache input is empty, the run configures the default cache.
*/
function resolveCaches(options: SetupOptions): readonly CacheSelection[] {
	const caches = providedCaches(options.cache);
	const hasDefaultCache = isEnabled(
		'include-default-cache',
		options.includeDefaultCache,
		false
	);

	const defaultCache: CacheScope = { kind: 'default' };
	const requested = caches.length === 0 ? [defaultCache] : caches;
	const selected = hasDefaultCache
		? [defaultCache, ...requested.filter((cache) => cache.kind !== 'default')]
		: requested;

	const accessKeys = providedCacheAccessKeys(options.cacheAccessKeys, selected);

	return selected.map((cache) => {
		const accessKey = accessKeys.find((entry) =>
			isSameCacheScope(entry.cache, cache)
		)?.accessKey;

		return {
			cache,
			...(accessKey !== undefined && {
				credential: basicCredentialForAccessKey(accessKey)
			})
		};
	});
}

/**
Registers every cache-specific access key and key-bearing URL as a run
secret. The runner replaces each exact value with `***` in the log.

Percent-encoding can change a password when the URL places it in userinfo, so
masking the raw password does not necessarily mask the complete URL. Register
both forms before setup writes any output.

GitHub Actions applies a mask only to log output written after the command.
*/
function maskCacheCredentials(
	inputs: SetupInputs,
	mask: (value: string) => void
): void {
	for (const selection of inputs.caches) {
		if (selection.credential === undefined) {
			continue;
		}

		mask(selection.credential.password);

		if (inputs.cacheUrl !== undefined) {
			mask(canonicalHref(substituterUrlFor(inputs.cacheUrl, selection)));
		}
	}

	for (const substituter of inputs.privateSubstituters) {
		const password = decodeURIComponent(substituter.password);

		mask(password);

		if (substituter.password !== password) {
			mask(substituter.password);
		}

		mask(canonicalHref(substituter));
	}
}

export async function setupAction(
	options: SetupOptions,
	injected: {
		environment?: Environment;
		reporter?: Reporter;
		dependencies?: SetupActionDependencies;
	} = {}
): Promise<void> {
	const environment = injected.environment ?? env;
	const reporter = injected.reporter ?? createGithubReporter();
	const dependencies = injected.dependencies ?? {};
	dependencies.signal?.throwIfAborted();

	const inputs = resolveSetupInputs(options, environment);

	if (provided(options.provisionCacheAccess) !== undefined) {
		reporter.warn(
			'provision-cache-access is deprecated and only applies with provision-cache. Use cache-access-mode to require access for an existing cache.'
		);
	}

	maskCacheCredentials(
		inputs,
		dependencies.mask ??
			((value) => {
				workflowCommands().addMask(value);
			})
	);

	const installDirectory = path.resolve(inputs.installDirectory);

	await mkdir(installDirectory, { recursive: true });

	const acquire = dependencies.acquire ?? acquireCupboard;
	const acquired =
		inputs.cupboard === undefined
			? await installReleasedCupboard(
					inputs,
					installDirectory,
					environment,
					reporter,
					dependencies.installRelease,
					dependencies.signal
				)
			: await acquire(
					{
						cupboard: inputs.cupboard,
						installDirectory,
						checkoutDirectory: inputs.checkoutDirectory,
						githubToken: inputs.githubToken,
						environment,
						...(dependencies.signal !== undefined && {
							signal: dependencies.signal
						})
					},
					reporter
				);

	if (inputs.addToPath) {
		await appendEnvironmentFile(
			environment.GITHUB_PATH,
			cupboardPathEntry(acquired.binaryPath)
		);
	}

	await setOutput(environment, 'cupboard-path', acquired.binaryPath);
	await setOutput(
		environment,
		'cupboard',
		serialiseResolvedCupboard(acquired.cupboard)
	);
	await setOutput(
		environment,
		'cupboard-version',
		acquired.cupboard.kind === 'release' ? acquired.cupboard.tag : ''
	);

	await setOutput(environment, 'read-session-audience', inputs.audience);

	if (inputs.cacheUrl === undefined) {
		return;
	}
	const cacheUrl = inputs.cacheUrl;
	parseTenantCacheUrl(cacheUrl);
	const accessKeyBasicCredential = accessKeyCredential(inputs.accessKey);
	const metadataDestinations = await Promise.all(
		inputs.caches.map(async (selection) => {
			const credential = selection.credential ?? accessKeyBasicCredential;

			if (credential === undefined) {
				return;
			}

			const state = await probeCacheAccessState(
				cacheUrlFor(cacheUrl, selection.cache),
				dependencies,
				credential
			);

			if (state !== 'absent') {
				return;
			}

			const defaults = await probeCacheAccessState(
				cacheUrlFor(cacheUrl, { kind: 'default' }),
				dependencies,
				accessKeyBasicCredential
			);

			return defaults === 'challenge' ? selection : undefined;
		})
	);
	const metadataDestination = metadataDestinations.find(
		(selection) => selection !== undefined
	);
	const configureInputs = {
		...inputs,
		cacheUrl,
		environment,
		binaryPath: acquired.binaryPath,
		inheritedNixConfig: environment.NIX_CONFIG ?? '',
		cacheMetadata: metadataDestination !== undefined
	};
	const selectedCaches = allReadCaches(inputs);
	const readDestinations = selectedCaches.filter(
		(selection) =>
			selection.credential === undefined &&
			accessKeyBasicCredential === undefined
	);
	const isOidcView =
		inputs.reuseView !== '' && accessKeyBasicCredential === undefined;
	const destinationStates = await Promise.all(
		readDestinations.map(async (selection) => ({
			selection,
			state: await probeCacheAccessState(
				cacheUrlFor(cacheUrl, selection.cache),
				dependencies
			)
		}))
	);
	// Reference reuse is an optimisation. A reference that only reuse reads is
	// requested if the trust rules permit it, and the run builds without it
	// otherwise. A reader without authority cannot tell an absent cache from a
	// private one, so this also covers a reference that was never created.
	const isReferenceOnly = (selection: CacheSelection): boolean =>
		inputs.referenceCache !== undefined &&
		isSameCacheScope(selection.cache, inputs.referenceCache) &&
		inputs.caches.every(
			({ cache }) => !isSameCacheScope(cache, selection.cache)
		) &&
		inputs.readCaches.every(
			(cache) => !isSameCacheScope(cache, selection.cache)
		);
	const isRemovedReference = (selection: CacheSelection): boolean =>
		isReferenceOnly(selection) &&
		destinationStates.some(
			(result) => result.selection === selection && result.state === 'absent'
		);
	// A probe that sees the reference as absent may have used an ambient
	// credential that the read session replaces, so setup-configure must not
	// read the reference again either.
	const omittedCaches = destinationStates.flatMap(({ selection }) =>
		isRemovedReference(selection) ? [selection.cache] : []
	);
	const oidcDestinations = destinationStates.flatMap(({ selection, state }) =>
		!isRemovedReference(selection) &&
		(state === 'challenge' || state === 'absent')
			? [selection]
			: []
	);
	const viewState = isOidcView
		? await probeCacheAccessState(
				reuseViewUrlFor(cacheUrl, inputs.reuseView),
				dependencies
			)
		: undefined;
	const isNeedsSession =
		oidcDestinations.length > 0 || viewState === 'challenge';

	if (metadataDestination !== undefined || isNeedsSession) {
		const destination =
			metadataDestination ?? oidcDestinations[0] ?? readDestinations[0];
		const sessionDestinations =
			destination === undefined
				? []
				: [
						destination,
						...selectedCaches.filter(
							(selection) =>
								!isSameCacheScope(selection.cache, destination.cache) &&
								!isRemovedReference(selection) &&
								(readDestinations.includes(selection) ||
									metadataDestinations.includes(selection))
						)
					];
		const readResources: ReadResource[] = readResourcesSchema.parse([
			...sessionDestinations.map((selection) => ({
				type: 'cupboard_cache' as const,
				cache: selection.cache,
				mode: metadataDestinations.some(
					(metadata) =>
						metadata !== undefined &&
						isSameCacheScope(metadata.cache, selection.cache)
				)
					? 'metadata'
					: 'content',
				...(isReferenceOnly(selection) && { optional: true as const })
			})),
			...(isOidcView
				? [
						{
							type: 'cupboard_view' as const,
							view: reuseViewNameSchema.parse(inputs.reuseView)
						}
					]
				: [])
		]);
		const target =
			destination === undefined
				? reuseViewUrlFor(cacheUrl, inputs.reuseView)
				: cacheUrlFor(cacheUrl, destination.cache);
		const readSessionView =
			destination === undefined || !isOidcView ? '' : inputs.reuseView;

		const sessionResultFile = path.join(
			requireEnvironment(environment, 'RUNNER_TEMP'),
			`cupboard-setup-session-${randomUUID()}.json`
		);
		await (dependencies.configureWithReadAccess ?? configureWithReadAccess)(
			acquired.binaryPath,
			{
				...configureInputs,
				readResources,
				sessionResultFile,
				omittedCaches,
				cacheMetadata:
					readResources[0]?.type === 'cupboard_cache' &&
					readResources[0].mode === 'metadata'
			},
			target,
			readSessionView,
			dependencies.signal
		);
		const { unavailableCaches, isBaseCacheUsable } =
			await readSessionResult(sessionResultFile);
		const isUnavailable = (cache: CacheScope): boolean =>
			[...unavailableCaches, ...omittedCaches].some((unavailable) =>
				isSameCacheScope(unavailable, cache)
			);
		const referenceCache = inputs.referenceCache;
		if (referenceCache !== undefined && isUnavailable(referenceCache)) {
			warnUnreadableReference(reporter, cacheUrl, referenceCache);
		}

		const contentDestinations = readResources.flatMap((resource) =>
			resource.type === 'cupboard_cache' &&
			resource.mode === 'content' &&
			!isUnavailable(resource.cache)
				? [resource]
				: []
		);
		const downstreamDestination = contentDestinations[0];
		const downstreamTarget =
			downstreamDestination === undefined
				? isOidcView
					? reuseViewUrlFor(cacheUrl, inputs.reuseView)
					: undefined
				: cacheUrlFor(cacheUrl, downstreamDestination.cache);
		await setOutput(
			environment,
			'read-session-target',
			downstreamTarget === undefined ? '' : canonicalHref(downstreamTarget)
		);
		await setOutput(
			environment,
			'read-session-view',
			downstreamDestination === undefined || !isOidcView ? '' : inputs.reuseView
		);
		await setOutput(
			environment,
			'read-session-caches',
			JSON.stringify(
				contentDestinations
					.slice(1)
					.map((selection) =>
						canonicalHref(cacheUrlFor(cacheUrl, selection.cache))
					)
			)
		);
		if (referenceCache !== undefined) {
			await setReferenceSourceOutput(
				environment,
				isUnavailable(referenceCache)
					? undefined
					: cacheUrlFor(cacheUrl, referenceCache)
			);
			await setBaseCacheOutput(
				environment,
				isBaseCacheUsable ? cacheUrlFor(cacheUrl, referenceCache) : undefined
			);
		}

		return;
	}

	await setOutput(environment, 'read-session-target', '');
	await setOutput(environment, 'read-session-view', '');
	await setOutput(environment, 'read-session-caches', '[]');
	const { isBaseCacheUsable } = await performSetupConfiguration(
		{ ...configureInputs, omittedCaches },
		reporter,
		dependencies
	);
	const referenceCache = inputs.referenceCache;
	if (referenceCache === undefined) {
		return;
	}
	const isOmitted = omittedCaches.some((omitted) =>
		isSameCacheScope(omitted, referenceCache)
	);
	if (isOmitted) {
		warnUnreadableReference(reporter, cacheUrl, referenceCache);
	}
	await setReferenceSourceOutput(
		environment,
		isOmitted ? undefined : cacheUrlFor(cacheUrl, referenceCache)
	);
	await setBaseCacheOutput(
		environment,
		isBaseCacheUsable ? cacheUrlFor(cacheUrl, referenceCache) : undefined
	);
}

function warnUnreadableReference(
	reporter: Reporter,
	cacheUrl: URL,
	referenceCache: CacheScope
): void {
	reporter.warn(
		`The trust rules do not permit reading the reference source ${canonicalHref(cacheUrlFor(cacheUrl, referenceCache))}, or it does not exist. This run builds the outputs it would have reused. Run \`cupboard github check\` if the source should be readable.`
	);
}

// Later steps reuse the reference source only when this output names it, so a
// reference that the read session omitted is not read again.
async function setReferenceSourceOutput(
	environment: Environment,
	referenceSource: URL | undefined
): Promise<void> {
	await setOutput(
		environment,
		'reference-source',
		referenceSource === undefined ? '' : canonicalHref(referenceSource)
	);
}

async function setBaseCacheOutput(
	environment: Environment,
	baseCache: URL | undefined
): Promise<void> {
	await setOutput(
		environment,
		'base-cache',
		baseCache === undefined ? '' : canonicalHref(baseCache)
	);
}

// A session that did not run setup-configure (a test double) leaves no
// result, and then no cache was omitted.
async function readSessionResult(
	file: string
): Promise<z.infer<typeof sessionResultSchema>> {
	let contents: string;
	try {
		contents = await readFile(file, 'utf8');
	} catch (error) {
		if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
			return { unavailableCaches: [], isBaseCacheUsable: false };
		}
		throw error;
	}
	return sessionResultSchema.parse(JSON.parse(contents));
}

interface SetupConfiguration {
	/**
	Whether every consumer that can read the destinations can also read the base
	cache.
	*/
	readonly isBaseCacheUsable: boolean;
}

async function performSetupConfiguration(
	inputs: ConfigureNixInputs,
	reporter: Reporter,
	dependencies: SetupActionDependencies
): Promise<SetupConfiguration> {
	const { cacheUrl, environment } = inputs;
	const accessKeyBasicCredential = accessKeyCredential(inputs.accessKey);
	const factsFile = environment[readAccessFileEnvironment];
	const facts =
		factsFile === undefined
			? []
			: readAccessSnapshotSchema.parse(
					JSON.parse(await readFile(factsFile, 'utf8'))
				).read_resources;

	if (inputs.readResources !== undefined) {
		const expected = new Set(
			readResourcesSchema
				.parse(inputs.readResources)
				.map((resource) => JSON.stringify(resource))
		);
		const actual = readResourcesSchema.parse(
			facts.map(({ state: _state, ...resource }) => resource)
		);

		if (
			actual.length !== expected.size ||
			actual.some((resource) => !expected.has(JSON.stringify(resource)))
		) {
			throw new ProvisionCacheResultError(
				'The read session does not describe exactly the configured resources.'
			);
		}
	}
	const acquired = { binaryPath: inputs.binaryPath };
	if (
		facts.some((fact) =>
			fact.type === 'cupboard_cache'
				? allReadCaches(inputs).every(
						(selection) => !isSameCacheScope(selection.cache, fact.cache)
					)
				: fact.view !== inputs.reuseView
		)
	) {
		throw new ProvisionCacheResultError(
			'The read session describes resources outside this setup operation.'
		);
	}

	let provisioned: CacheSummary | undefined;

	const factForCache = (cache: CacheScope): ReadResourceState | undefined =>
		facts.find(
			(fact) =>
				fact.type === 'cupboard_cache' && isSameCacheScope(fact.cache, cache)
		);
	const accessFor = async (
		cache: CacheScope,
		credential: BasicCredential | undefined
	): Promise<'public' | 'private' | undefined> => {
		if (
			provisioned !== undefined &&
			isSameCacheScope(provisioned.scope, cache)
		) {
			return provisioned.access;
		}

		const fact = factForCache(cache);

		if (fact !== undefined) {
			return fact.state.kind === 'existing' ? fact.state.access : undefined;
		}

		return probeCacheAccess(cacheUrlFor(cacheUrl, cache), dependencies, {
			isAbsentAllowed: true,
			credential
		});
	};

	const viewFact = facts.find(
		(fact) => fact.type === 'cupboard_view' && fact.view === inputs.reuseView
	);

	if (viewFact?.state.kind === 'absent') {
		throw new CacheAccessProbeError(
			canonicalHref(reuseViewUrlFor(cacheUrl, inputs.reuseView)),
			StatusCodes.NOT_FOUND
		);
	}

	const viewAccess =
		viewFact?.state.kind === 'existing'
			? viewFact.state.access
			: await probeReuseViewAccess(
					cacheUrl,
					inputs.reuseView,
					dependencies,
					accessKeyBasicCredential
				);

	await resolveSubstituters({ ...inputs, readFacts: facts }, dependencies);

	if (inputs.provisionCache !== undefined) {
		const provisionScope: CacheScope = {
			kind: 'named',
			name: cacheNameSchema.parse(inputs.provisionCache.name)
		};
		const targetCredential =
			inputs.caches.find((selection) =>
				isSameCacheScope(selection.cache, provisionScope)
			)?.credential ?? accessKeyBasicCredential;
		const targetAccess = await accessFor(provisionScope, targetCredential);
		const pendingFact = factForCache(provisionScope);
		const firstWriteAccess =
			pendingFact?.type === 'cupboard_cache' &&
			pendingFact.state.kind === 'absent'
				? pendingFact.state.firstWrite?.access
				: undefined;
		const requestedAccess =
			inputs.cacheAccessMode ??
			targetAccess ??
			firstWriteAccess ??
			(await probeCacheAccess(
				cacheUrlFor(cacheUrl, { kind: 'default' }),
				dependencies,
				{ isAbsentAllowed: false, credential: accessKeyBasicCredential }
			));
		if (viewAccess !== undefined && requestedAccess !== viewAccess) {
			throw new ProvisionCacheResultError(
				`Reuse view "${inputs.reuseView}" has ${viewAccess} access; ${requestedAccess} cache access is required. Choose matching access before rerunning this workflow.`
			);
		}
		if (
			targetAccess !== undefined &&
			inputs.cacheAccessMode !== undefined &&
			targetAccess !== inputs.cacheAccessMode
		) {
			throw new ProvisionCacheResultError(
				`Cache "${inputs.provisionCache.name}" has ${targetAccess} access; ${inputs.cacheAccessMode} access is required. Ask the cache administrator to change its access before rerunning this workflow.`
			);
		}
		const created = await runCacheSummaryCommand(
			acquired.binaryPath,
			provisionCacheArguments(
				cacheUrl,
				inputs.provisionCache,
				requestedAccess,
				inputs.audience
			),
			inputs.provisionCache.name,
			environment,
			dependencies
		);
		if (created === undefined) {
			throw new ProvisionCacheResultError(
				'The cache creation command did not report the requested cache. Upgrade cupboard and retry.'
			);
		}
		if (
			(inputs.cacheAccessMode !== undefined &&
				created.access !== requestedAccess) ||
			(viewAccess !== undefined && created.access !== viewAccess)
		) {
			throw new ProvisionCacheResultError(
				`Cache "${inputs.provisionCache.name}" has ${created.access} access; ${viewAccess ?? requestedAccess} access is required. Ask the cache administrator to change its access before rerunning this workflow.`
			);
		}

		provisioned =
			created.retirementStartedAt === undefined
				? created
				: await reopenProvisionedCache(
						acquired.binaryPath,
						cacheUrl,
						inputs.provisionCache.name,
						inputs.audience,
						environment,
						dependencies
					);

		if (provisioned.access === 'private') {
			await fetchCacheInfoPriority(
				withReadAuthentication(dependencies.fetch ?? fetch, {
					tenantUrl: cacheUrl
				}),
				cacheUrlFor(cacheUrl, provisionScope),
				'destination',
				targetCredential === undefined
					? undefined
					: basicAuthHeader(targetCredential),
				dependencies.signal
			);
		}
	}

	const destinationAccess = await Promise.all(
		inputs.caches.map(async (selection) => {
			const destination = cacheUrlFor(cacheUrl, selection.cache);
			const credential = selection.credential ?? accessKeyBasicCredential;
			const observed = await accessFor(selection.cache, credential);
			const fact = factForCache(selection.cache);
			const firstWriteAccess =
				fact?.type === 'cupboard_cache' && fact.state.kind === 'absent'
					? fact.state.firstWrite?.access
					: undefined;
			const pendingAccess =
				observed ??
				firstWriteAccess ??
				(await probeCacheAccess(
					cacheUrlFor(cacheUrl, { kind: 'default' }),
					dependencies,
					{ isAbsentAllowed: false, credential: accessKeyBasicCredential }
				));

			if (
				inputs.cacheAccessMode !== undefined &&
				pendingAccess !== inputs.cacheAccessMode
			) {
				throw new ProvisionCacheResultError(
					`Cache at ${canonicalHref(destination)} has ${pendingAccess} access; ${inputs.cacheAccessMode} access is required.`
				);
			}
			if (viewAccess !== undefined && pendingAccess !== viewAccess) {
				throw new ProvisionCacheResultError(
					`Cache at ${canonicalHref(destination)} has ${pendingAccess} access; reuse view "${inputs.reuseView}" has ${viewAccess} access.`
				);
			}

			return pendingAccess;
		})
	);

	await Promise.all(
		inputs.readCaches.map((cache) => accessFor(cache, undefined))
	);
	const referenceCache = inputs.referenceCache;
	const isReferenceReadable =
		referenceCache !== undefined &&
		withheldCaches({ ...inputs, readFacts: facts }).every(
			(withheld) => !isSameCacheScope(withheld, referenceCache)
		);
	const referenceSelectionCredential =
		referenceCache === undefined
			? undefined
			: inputs.caches.find((selection) =>
					isSameCacheScope(selection.cache, referenceCache)
				)?.credential;
	const referenceAccess = isReferenceReadable
		? await accessFor(
				referenceCache,
				referenceSelectionCredential ?? accessKeyBasicCredential
			)
		: undefined;
	const isBaseCacheUsable =
		inputs.hasBaseCache &&
		(referenceAccess === 'public' ||
			(referenceAccess === 'private' &&
				destinationAccess.every((access) => access === 'private')));

	if (
		isReferenceReadable &&
		referenceAccess === 'private' &&
		!isBaseCacheUsable &&
		inputs.hasBaseCache
	) {
		reporter.info(
			`The base cache ${canonicalHref(cacheUrlFor(cacheUrl, referenceCache))} is private and the destination is public, so unauthenticated consumers cannot read the base cache. This run also publishes the paths that the base cache serves.`
		);
	}

	await configureNix({ ...inputs, readFacts: facts }, reporter, {
		...(dependencies.fetch !== undefined && { fetch: dependencies.fetch }),
		...(dependencies.signal !== undefined && { signal: dependencies.signal })
	});
	if (inputs.sessionResultFile !== undefined) {
		await writeFile(
			inputs.sessionResultFile,
			JSON.stringify({
				unavailableCaches: unavailableCaches(facts),
				isBaseCacheUsable
			}),
			{ flag: 'wx', mode: 0o600 }
		);
	}

	return { isBaseCacheUsable };
}

// Caches that this run does not read: those the read session omitted, and a
// reference that setup left out because it does not exist.
function withheldCaches(
	inputs: Pick<ConfigureNixInputs, 'readFacts' | 'omittedCaches'>
): readonly CacheScope[] {
	return [
		...unavailableCaches(inputs.readFacts ?? []),
		...(inputs.omittedCaches ?? [])
	];
}

function unavailableCaches(
	facts: readonly ReadResourceState[]
): readonly CacheScope[] {
	return facts.flatMap((fact) =>
		fact.type === 'cupboard_cache' && fact.state.kind === 'unavailable'
			? [fact.cache]
			: []
	);
}

const configureCredentialSchema = z.object({
	user: readUserInputSchema,
	password: z.string()
});
const configureCacheSelectionSchema = z.object({
	cache: cacheScopeSchema,
	credential: configureCredentialSchema.optional()
});
const configureNixPayloadSchema = z.object({
	cacheUrl: z.url(),
	caches: z.array(configureCacheSelectionSchema),
	privateSubstituters: z.array(z.url()),
	readCaches: z.array(cacheScopeSchema).default([]),
	referenceCache: cacheScopeSchema.optional(),
	hasBaseCache: z.boolean().default(false),
	reuseView: z.string(),
	trustedPublicKey: z.string(),
	accessKey: z.union([z.literal(''), accessKeySecretSchema]),
	nixConfigFile: z.string(),
	cacheAccessMode: cacheAccessModeSchema.optional(),
	provisionCache: z
		.object({ name: z.string(), rootTtl: z.string(), idleClose: z.string() })
		.optional(),
	binaryPath: z.string(),
	inheritedNixConfig: z.string().default(''),
	audience: z.string().default(''),
	readResources: readResourcesSchema.optional(),
	sessionResultFile: z.string().optional(),
	omittedCaches: z.array(cacheScopeSchema).default([])
});

export async function setupConfigureAction(
	inputFile: string,
	injected: {
		environment?: Environment;
		reporter?: Reporter;
		dependencies?: SetupActionDependencies;
	} = {}
): Promise<void> {
	const environment = injected.environment ?? env;
	const reporter = injected.reporter ?? createGithubReporter();
	const dependencies = injected.dependencies ?? {};
	const contents = await readFile(inputFile, 'utf8');
	const payload: unknown = JSON.parse(contents);
	const parsed = configureNixPayloadSchema.parse(payload);

	const configureInputs = {
		...parsed,
		cacheAccessMode: parsed.cacheAccessMode,
		provisionCache: parsed.provisionCache,
		cacheUrl: new URL(parsed.cacheUrl),
		privateSubstituters: parsed.privateSubstituters.map((url) => new URL(url)),
		environment
	};
	await performSetupConfiguration(configureInputs, reporter, dependencies);
}

async function configureWithReadAccess(
	binaryPath: string,
	inputs: ConfigureNixInputs,
	target: URL,
	reuseView: string,
	signal?: AbortSignal
): Promise<void> {
	let isSupported: boolean;
	try {
		const options = await inspectCommandOptions(binaryPath, ['run'], signal);
		isSupported =
			options.has('--github-oidc') &&
			options.has('--cache-metadata') &&
			readCacheArguments(inputs, target).every(
				(argument) => !argument.startsWith('--') || options.has(argument)
			);
	} catch (error) {
		signal?.throwIfAborted();
		if (!(error instanceof CommandFailedError)) {
			throw error;
		}
		isSupported = false;
	}
	if (!isSupported) {
		throw new ReadConfigurationUnavailableError();
	}

	const inputFile = path.join(
		requireEnvironment(inputs.environment, 'RUNNER_TEMP'),
		`cupboard-setup-configure-${randomUUID()}.json`
	);
	await writeFile(
		inputFile,
		JSON.stringify({
			cacheUrl: canonicalHref(inputs.cacheUrl),
			caches: inputs.caches,
			readCaches: inputs.readCaches,
			referenceCache: inputs.referenceCache,
			hasBaseCache: inputs.hasBaseCache,
			privateSubstituters: inputs.privateSubstituters.map((url) =>
				canonicalHref(url)
			),
			reuseView: inputs.reuseView,
			trustedPublicKey: inputs.trustedPublicKey,
			accessKey: inputs.accessKey,
			nixConfigFile: inputs.nixConfigFile,
			cacheAccessMode: inputs.cacheAccessMode,
			provisionCache: inputs.provisionCache,
			binaryPath: inputs.binaryPath,
			inheritedNixConfig: inputs.inheritedNixConfig,
			audience: inputs.audience,
			readResources: inputs.readResources,
			sessionResultFile: inputs.sessionResultFile,
			omittedCaches: inputs.omittedCaches
		}),
		{ flag: 'wx', mode: 0o600 }
	);

	try {
		const debugArguments = await cupboardDebugArguments(
			binaryPath,
			inputs.environment,
			{ signal }
		);
		const child = spawn(
			binaryPath,
			[
				...debugArguments,
				'run',
				canonicalHref(target),
				'--github-oidc',
				...(inputs.audience === '' ? [] : ['--audience', inputs.audience]),
				...readCacheArguments(inputs, target),
				...(inputs.cacheMetadata === true ? ['--cache-metadata'] : []),
				...(reuseView === '' ? [] : ['--reuse-view', reuseView]),
				'--',
				process.execPath,
				fileURLToPath(new URL('../main.ts', import.meta.url)),
				'setup-configure',
				'--input-file',
				inputFile
			],
			{ stdio: 'inherit', env: process.env }
		);
		const result = await waitForAbortableChildProcess(
			observeChildProcess(child),
			signal
		);
		if (result.error !== undefined || result.status !== 0) {
			throw new ReadConfigurationFailedError(result.status);
		}
	} finally {
		await rm(inputFile, { force: true });
	}
}

async function probeReuseViewAccess(
	cacheUrl: URL,
	reuseView: string,
	dependencies: CacheInfoFetchDependencies,
	credential?: BasicCredential
): Promise<'public' | 'private' | undefined> {
	if (reuseView === '') {
		return undefined;
	}

	return probeCacheAccess(reuseViewUrlFor(cacheUrl, reuseView), dependencies, {
		isAbsentAllowed: false,
		credential
	});
}

function probeCacheAccess(
	cacheUrl: URL,
	dependencies: CacheInfoFetchDependencies,
	options?: {
		isAbsentAllowed?: false;
		credential?: BasicCredential;
	}
): Promise<'public' | 'private'>;
function probeCacheAccess(
	cacheUrl: URL,
	dependencies: CacheInfoFetchDependencies,
	options: {
		isAbsentAllowed: true;
		credential?: BasicCredential;
	}
): Promise<'public' | 'private' | undefined>;
async function probeCacheAccess(
	cacheUrl: URL,
	dependencies: CacheInfoFetchDependencies,
	options: {
		isAbsentAllowed?: boolean;
		credential?: BasicCredential;
	} = {}
): Promise<'public' | 'private' | undefined> {
	const isAbsentAllowed = options.isAbsentAllowed ?? false;
	const credential = options.credential;
	const access = await probeCacheAccessState(
		cacheUrl,
		dependencies,
		credential
	);
	if (access === 'challenge') {
		throw new CacheAccessProbeError(
			`${canonicalHref(cacheUrl)}/nix-cache-info`,
			StatusCodes.UNAUTHORIZED
		);
	}

	const isPending = access === 'absent';
	if (!isPending) {
		return access;
	}
	if (isAbsentAllowed) {
		return undefined;
	}
	const tenantUrl = parsedNamedCacheTenant(cacheUrl);
	if (tenantUrl === undefined) {
		throw new CacheAccessProbeError(
			`${canonicalHref(cacheUrl)}/nix-cache-info`,
			StatusCodes.NOT_FOUND
		);
	}
	const inheritedAccess = await probeCacheAccessState(
		tenantUrl,
		dependencies,
		credential
	);
	if (inheritedAccess === 'absent') {
		throw new CacheAccessProbeError(
			`${canonicalHref(tenantUrl)}/nix-cache-info`,
			StatusCodes.NOT_FOUND
		);
	}
	if (inheritedAccess === 'challenge') {
		throw new CacheAccessProbeError(
			`${canonicalHref(tenantUrl)}/nix-cache-info`,
			StatusCodes.UNAUTHORIZED
		);
	}

	return inheritedAccess;
}

async function probeCacheAccessState(
	cacheUrl: URL,
	dependencies: CacheInfoFetchDependencies,
	credential?: BasicCredential
): Promise<'public' | 'private' | 'absent' | 'challenge'> {
	const target = `${canonicalHref(cacheUrl)}/nix-cache-info`;
	const unauthorised = await fetchCacheAccessState(
		target,
		cacheUrl,
		dependencies
	);
	if (unauthorised !== 'challenge') {
		return unauthorised;
	}

	const authenticated = await fetchCacheAccessState(
		target,
		cacheUrl,
		dependencies,
		credential,
		true
	);

	if (authenticated === 'challenge' && credential !== undefined) {
		throw new AccessKeyRejectedError(cacheUrl);
	}

	return authenticated;
}

async function fetchCacheAccessState(
	target: string,
	cacheUrl: URL,
	dependencies: CacheInfoFetchDependencies,
	credential?: BasicCredential,
	isAuthenticated = false
): Promise<'public' | 'private' | 'absent' | 'challenge'> {
	const plain = retryingFetcher(dependencies.fetch ?? fetch, 'replay-safe', {
		trustedOrigin: cacheUrl.origin
	});
	const fetcher =
		credential === undefined && isAuthenticated
			? withReadAuthentication(plain, {
					tenantUrl: parsedNamedCacheTenant(cacheUrl) ?? cacheUrl
				})
			: plain;

	return fetchWithProbeRetries<'public' | 'private' | 'absent' | 'challenge'>(
		fetcher,
		target,
		{
			...(credential !== undefined && { headers: basicAuthHeader(credential) }),
			...(dependencies.signal !== undefined && {
				signal: dependencies.signal
			})
		},
		async (response) => {
			const status = response.status;
			const okStatus: number = StatusCodes.OK;

			if (status === okStatus) {
				try {
					CacheInfo.parse(
						await readResponseText(response, {
							description: 'cache information',
							maximumBytes: maximumCacheInfoBytes,
							...(dependencies.signal !== undefined && {
								signal: dependencies.signal
							})
						})
					);
				} catch (error) {
					throw new CacheInfoInvalidError('destination', target, {
						cause: error
					});
				}

				return isAuthenticated ? 'private' : 'public';
			}

			await discardResponseBody(response);
			const unauthorizedStatus: number = StatusCodes.UNAUTHORIZED;
			if (status === unauthorizedStatus) {
				return 'challenge';
			}
			const notFoundStatus: number = StatusCodes.NOT_FOUND;
			if (status === notFoundStatus) {
				return 'absent';
			}

			throw new CacheAccessProbeError(target, status);
		}
	);
}

function parsedNamedCacheTenant(url: URL): URL | undefined {
	try {
		const target = parseTenantCacheUrl(url);
		return target.cache.kind === 'named' ? target.tenantUrl : undefined;
	} catch (error) {
		if (error instanceof InvalidTenantCacheUrlError) {
			return undefined;
		}
		throw error;
	}
}

/**
Runs a cupboard command that reports a cache summary, and returns the summary
when it describes the named cache.
*/
async function runCacheSummaryCommand(
	binaryPath: string,
	arguments_: readonly string[],
	cacheName: string,
	environment: Environment,
	dependencies: SetupActionDependencies
): Promise<CacheSummary | undefined> {
	const results = await (dependencies.run ?? runCupboard)(
		binaryPath,
		arguments_,
		environment,
		{
			...(dependencies.signal !== undefined && {
				signal: dependencies.signal
			})
		}
	);
	const result = results.findLast((event) => event.kind === 'cache');
	const parsed = cacheSummarySchema.safeParse(result?.data);

	if (
		!parsed.success ||
		parsed.data.scope.kind !== 'named' ||
		parsed.data.scope.name !== cacheName
	) {
		return undefined;
	}

	return parsed.data;
}

/**
Reopens a provisioned cache that `cache create --if-absent` reported as closed.
A closed cache refuses publication. A pull request's cache can be closed while
the pull request is open: after the pull request was closed and reopened, or
after the cache's idle lifetime ended.
*/
async function reopenProvisionedCache(
	binaryPath: string,
	cacheUrl: URL,
	cacheName: string,
	audience: string,
	environment: Environment,
	dependencies: SetupActionDependencies
): Promise<CacheSummary> {
	const reopened = await runCacheSummaryCommand(
		binaryPath,
		[
			'cache',
			'reopen',
			canonicalHref(cacheUrl),
			cacheName,
			'--github-oidc',
			...(audience === '' ? [] : ['--audience', audience])
		],
		cacheName,
		environment,
		dependencies
	);

	if (reopened === undefined) {
		throw new ProvisionCacheResultError(
			'The cache reopen command did not report the requested cache. Upgrade cupboard and retry.'
		);
	}

	return reopened;
}

function provisionCacheArguments(
	cacheUrl: URL,
	provision: ProvisionCache,
	access: 'public' | 'private',
	audience: string
): readonly string[] {
	return [
		'cache',
		'create',
		canonicalHref(cacheUrl),
		provision.name,
		'--github-oidc',
		...(audience === '' ? [] : ['--audience', audience]),
		'--if-absent',
		'--access',
		access,
		...(provision.rootTtl === '' ? [] : ['--root-ttl', provision.rootTtl]),
		...(provision.idleClose === '' ? [] : ['--idle-close', provision.idleClose])
	];
}

export function cupboardPathEntry(binaryPath: string): string {
	return `${path.dirname(binaryPath)}\n`;
}

async function installReleasedCupboard(
	inputs: SetupInputs,
	installDirectory: string,
	environment: Environment,
	reporter: Reporter,
	installRelease: typeof installCupboard = installCupboard,
	signal?: AbortSignal
): Promise<{
	readonly binaryPath: string;
	readonly cupboard: ResolvedCupboard;
}> {
	const installed = await installRelease(
		{
			installDirectory,
			releaseRepository: inputs.releaseRepository,
			version: inputs.version,
			includePrereleases: inputs.includePrereleases,
			githubToken: inputs.githubToken,
			environment,
			...(inputs.expectedSourceCommit !== '' && {
				expectedSourceCommit: inputs.expectedSourceCommit
			}),
			...(signal !== undefined && { signal })
		},
		reporter
	);

	return {
		binaryPath: installed.binaryPath,
		cupboard: {
			kind: 'release',
			repository: inputs.releaseRepository,
			tag: installed.version,
			sourceCommit: installed.sourceCommit
		}
	};
}

interface CacheInfoFetchDependencies {
	readonly fetch?: typeof fetch;
	readonly signal?: AbortSignal;
}

const maximumCacheInfoBytes = 1024 * 1024;
const maximumPublishedKeyBytes = 64 * 1024;

async function fetchCacheInfoPriority(
	fetcher: typeof fetch,
	substituter: URL,
	side: 'destination' | 'view',
	headers: Readonly<Record<string, string>> | undefined,
	signal: AbortSignal | undefined
): Promise<CachePriority> {
	const url = canonicalHref(substituter);
	const target = `${url}/nix-cache-info`;
	return fetchWithProbeRetries(
		fetcher,
		target,
		{
			...(headers !== undefined && { headers }),
			...(signal !== undefined && { signal })
		},
		async (response) => {
			const status = response.status;
			const notFoundStatus: number = StatusCodes.NOT_FOUND;

			if (
				side === 'destination' &&
				status === notFoundStatus &&
				parsedNamedCacheTenant(substituter) !== undefined
			) {
				await discardResponseBody(response);
				return CacheInfo.default.priority;
			}
			if (!response.ok) {
				throw new CacheInfoFetchError(side, url, response.status);
			}

			try {
				return CacheInfo.parse(
					await readResponseText(response, {
						description: `${side} cache information`,
						maximumBytes: maximumCacheInfoBytes,
						...(signal !== undefined && { signal })
					})
				).priority;
			} catch (error) {
				throw new CacheInfoInvalidError(side, url, { cause: error });
			}
		}
	);
}

export interface ResolveSubstitutersOptions {
	readonly cacheUrl: URL;
	readonly caches: readonly CacheSelection[];
	readonly reuseView: string;
	readonly accessKey: AccessKeySecret | '';
	readonly readFacts?: readonly ReadResourceState[];
}

/**
When a reuse view is configured, checks the priority of every configured
cache and the view. An absent named cache uses the default first-write
priority. Each cache must have a numerically lower priority than the view.
The returned list puts the caches before the view. This ordering
prevents a divergent input-addressed path in the view from replacing the path
selected from a destination cache.
*/
export async function resolveSubstituters(
	options: ResolveSubstitutersOptions,
	dependencies: CacheInfoFetchDependencies = {}
): Promise<readonly URL[]> {
	const substituters = options.caches.map((selection) =>
		substituterUrlFor(options.cacheUrl, selection)
	);

	if (options.reuseView === '') {
		return substituters;
	}

	const viewUrl = reuseViewUrlFor(options.cacheUrl, options.reuseView);
	const fetcher = retryingFetcher(
		withReadAuthentication(dependencies.fetch ?? fetch, {
			tenantUrl: parsedNamedCacheTenant(options.cacheUrl) ?? options.cacheUrl
		}),
		'replay-safe',
		{ trustedOrigin: options.cacheUrl.origin }
	);
	const tenantHeaders =
		options.accessKey === ''
			? undefined
			: basicAuthHeader(basicCredentialForAccessKey(options.accessKey));
	const viewFact = options.readFacts?.find(
		(fact) => fact.type === 'cupboard_view' && fact.view === options.reuseView
	);

	if (viewFact?.state.kind === 'absent') {
		throw new CacheAccessProbeError(viewUrl.href, StatusCodes.NOT_FOUND);
	}

	const [rawViewPriority, destinationPriorities] = await Promise.all([
		viewFact?.state.kind === 'existing'
			? Promise.resolve(viewFact.state.priority)
			: fetchCacheInfoPriority(
					fetcher,
					viewUrl,
					'view',
					tenantHeaders,
					dependencies.signal
				),
		Promise.all(
			options.caches.map((selection) => {
				const fact = options.readFacts?.find(
					(resource) =>
						resource.type === 'cupboard_cache' &&
						isSameCacheScope(resource.cache, selection.cache)
				);

				if (fact?.state.kind === 'existing') {
					return Promise.resolve(fact.state.priority);
				}

				if (
					fact?.type === 'cupboard_cache' &&
					fact.state.kind === 'absent' &&
					fact.state.firstWrite !== undefined
				) {
					return Promise.resolve(fact.state.firstWrite.priority);
				}

				return fetchCacheInfoPriority(
					fetcher,
					cacheUrlFor(options.cacheUrl, selection.cache),
					'destination',
					selection.credential === undefined
						? tenantHeaders
						: basicAuthHeader(selection.credential),
					dependencies.signal
				);
			})
		)
	]);
	const viewPriority = reuseViewPrioritySchema.parse(rawViewPriority);

	for (const destinationPriority of destinationPriorities) {
		if (!isDestinationPreferred(destinationPriority, viewPriority)) {
			throw new ReuseViewPriorityError(destinationPriority, viewPriority);
		}
	}

	return [...substituters, viewUrl];
}

async function configureNix(
	inputs: ConfigureNixInputs,
	reporter: Reporter,
	dependencies: CacheInfoFetchDependencies = {}
): Promise<void> {
	dependencies.signal?.throwIfAborted();

	const trustedPublicKey =
		inputs.trustedPublicKey === ''
			? await fetchTrustedPublicKey(inputs, reporter, dependencies)
			: inputs.trustedPublicKey;
	const cupboardSubstituters = await resolveSubstituters(
		{
			cacheUrl: inputs.cacheUrl,
			caches: inputs.caches,
			reuseView: inputs.reuseView,
			accessKey: inputs.accessKey,
			readFacts: inputs.readFacts
		},
		dependencies
	);
	const omitted = withheldCaches(inputs);
	const substituters = [
		...cupboardSubstituters,
		...[
			...inputs.readCaches,
			...(inputs.referenceCache === undefined ? [] : [inputs.referenceCache])
		]
			.filter((cache) =>
				omitted.every((unavailable) => !isSameCacheScope(unavailable, cache))
			)
			.map((cache) => cacheUrlFor(inputs.cacheUrl, cache)),
		...inputs.privateSubstituters
	];
	dependencies.signal?.throwIfAborted();
	const runnerTemporaryDirectory = requireEnvironment(
		inputs.environment,
		'RUNNER_TEMP'
	);
	const netrcFile =
		inputs.accessKey === ''
			? undefined
			: await writeNetrc({
					cacheUrl: inputs.cacheUrl,
					accessKey: inputs.accessKey,
					runnerTemporaryDirectory
				});
	const nixConfig = new NixConfig(
		substituters,
		trustedPublicKey,
		netrcFile === undefined ? {} : { netrcFile }
	).render();
	const generatedConfigFile = path.resolve(
		runnerTemporaryDirectory,
		`cupboard-nix-${randomUUID()}.conf`
	);
	const requiredInclude = renderNixInclude(generatedConfigFile, 'required');
	const separator =
		inputs.inheritedNixConfig === '' || inputs.inheritedNixConfig.endsWith('\n')
			? ''
			: '\n';
	const exportedConfig = `${inputs.inheritedNixConfig}${separator}${requiredInclude}`;

	dependencies.signal?.throwIfAborted();
	await writeFile(generatedConfigFile, nixConfig, { flag: 'wx', mode: 0o600 });
	dependencies.signal?.throwIfAborted();
	await appendEnvironmentFile(
		inputs.environment.GITHUB_ENV,
		environmentFileBlock('NIX_CONFIG', exportedConfig)
	);
	dependencies.signal?.throwIfAborted();
	await setOutput(inputs.environment, 'nix-config-file', generatedConfigFile);

	if (inputs.nixConfigFile === '') {
		return;
	}

	dependencies.signal?.throwIfAborted();
	await appendEnvironmentFile(
		inputs.nixConfigFile,
		renderNixInclude(generatedConfigFile, 'optional')
	);
}

function renderNixInclude(filePath: string, kind: NixIncludeKind): string {
	const directive = kind === 'required' ? 'include' : '!include';

	return `${directive} ${filePath}\n`;
}

function environmentFileBlock(name: string, value: string): string {
	let delimiter: string;

	do {
		delimiter = `${name}_${randomUUID().replaceAll('-', '_')}`;
	} while (value.includes(delimiter));

	return `${name}<<${delimiter}\n${value}${delimiter}\n`;
}

async function fetchTrustedPublicKey(
	inputs: ConfigureNixInputs,
	reporter: Reporter,
	dependencies: CacheInfoFetchDependencies
): Promise<string> {
	const trimmedPublicKey = await fetchCachePublicKeyAt(
		publicKeyUrl(inputs.cacheUrl),
		dependencies.fetch ?? fetch,
		dependencies.signal
	);

	reporter.warn(
		"No trusted-public-key was supplied. This run will trust the key returned by the cache's /pubkey endpoint."
	);

	return trimmedPublicKey;
}

export async function fetchCachePublicKeyAt(
	endpoint: URL,
	fetcher: typeof fetch = fetch,
	signal?: AbortSignal
): Promise<string> {
	const url = canonicalHref(endpoint);

	return fetchWithProbeRetries(
		retryingFetcher(fetcher, 'replay-safe', { trustedOrigin: endpoint.origin }),
		url,
		{
			headers: cachePublicKeyRequestHeaders(),
			...(signal !== undefined && { signal })
		},
		async (response) => {
			if (!response.ok) {
				throw new CachePublicKeyRequestFailedError(url, response.status);
			}

			const responseBody = await readResponseText(response, {
				description: 'cache public key',
				maximumBytes: maximumPublishedKeyBytes,
				...(signal !== undefined && { signal })
			});
			const publicKey = responseBody.trim();

			if (publicKey === '') {
				throw new CachePublicKeyEmptyResponseError(url);
			}

			return parsePublishedNixPublicKeys(publicKey)
				.map((key) => key.value)
				.join('\n');
		}
	);
}

export async function writeNetrc(options: WriteNetrcOptions): Promise<string> {
	const netrcFile = path.join(
		options.runnerTemporaryDirectory,
		'cupboard-netrc'
	);

	await writeFile(
		netrcFile,
		renderNetrc(
			options.cacheUrl,
			basicCredentialForAccessKey(options.accessKey).user,
			options.accessKey
		),
		{ mode: 0o600 }
	);
	await chmod(netrcFile, 0o600);

	return netrcFile;
}

// The `cupboard run` options for every cache in the read session. The target
// cache is the positional argument, so it needs an option only when it is
// optional.
function readCacheArguments(
	inputs: Pick<ConfigureNixInputs, 'cacheUrl' | 'readResources'>,
	target: URL
): readonly string[] {
	return (inputs.readResources ?? []).flatMap((resource) => {
		if (resource.type !== 'cupboard_cache') {
			return [];
		}
		const url = canonicalHref(cacheUrlFor(inputs.cacheUrl, resource.cache));
		if (resource.optional === true) {
			return ['--read-cache-if-permitted', url];
		}
		if (url === canonicalHref(target)) {
			return [];
		}
		return [
			resource.mode === 'metadata' ? '--read-cache-metadata' : '--read-cache',
			url
		];
	});
}
