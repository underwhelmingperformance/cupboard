import type { CacheScope } from '@cupboard/nix-store/scalars';
import type { ReporterResultEvent } from '@cupboard/reporter';
import {
	CodedError,
	genericExitCode,
	UsageError
} from '@cupboard/shared/errors';
import { z } from 'zod';

export class ReferenceSourceInvalidError extends UsageError {
	constructor(cause?: unknown) {
		super(
			'reference-source must select a cache in the destination tenant and cannot be combined with reuse-view',
			{ cause }
		);
		this.name = 'ReferenceSourceInvalidError';
	}
}

export class BaseCacheInvalidError extends UsageError {
	constructor(cause?: unknown) {
		super(
			'base-cache must select a cache in the destination tenant other than the destination, must match reference-source when setup receives both, and cannot be combined with a reuse view',
			{ cause }
		);
		this.name = 'BaseCacheInvalidError';
	}
}

export class MissingInputError extends UsageError {
	public readonly input: string;
	constructor(input: string) {
		super(`${input} is required`);
		this.input = input;
		this.name = 'MissingInputError';
	}
}

export class CacheNameInvalidError extends UsageError {
	public readonly value: string;
	constructor(value: string) {
		super('cache must be a valid cache name');
		this.value = value;
		this.name = 'CacheNameInvalidError';
	}
}

export type UrlInputName = 'cache-url' | 'reference-source' | 'url';

export class UrlInputInvalidError extends UsageError {
	public readonly input: UrlInputName;
	constructor(input: UrlInputName) {
		super(
			`${input} must be an http(s) URL without credentials, a query, or a fragment`
		);
		this.input = input;
		this.name = 'UrlInputInvalidError';
	}
}

export class UrlInputInsecureError extends UsageError {
	public readonly input: UrlInputName | 'private-substituters';
	constructor(input: UrlInputName | 'private-substituters') {
		super(`${input} must use HTTPS, or HTTP to a loopback host`);
		this.input = input;
		this.name = 'UrlInputInsecureError';
	}
}

export class PrivateSubstituterInvalidError extends UsageError {
	public readonly entry: number;
	constructor(entry: number) {
		super(
			`private-substituters entry ${entry.toString()} must be an authenticated HTTP(S) URL without a query or fragment`
		);
		this.entry = entry;
		this.name = 'PrivateSubstituterInvalidError';
	}
}

export class PrivateSubstitutersCacheUrlRequiredError extends UsageError {
	constructor() {
		super('cache-url is required when private-substituters is supplied');
		this.name = 'PrivateSubstitutersCacheUrlRequiredError';
	}
}

/**
An input or environment variable that should contain an access key contains
something else, such as an access token.
*/
export class AccessKeyInvalidError extends UsageError {
	public readonly source: string;
	constructor(source: string) {
		super(
			`${source} must be an access key, as \`cupboard access-key create\` prints it (cupboard_ak_...)`
		);
		this.source = source;
		this.name = 'AccessKeyInvalidError';
	}
}

export class BooleanInputInvalidError extends UsageError {
	public readonly input: string;
	public readonly value: string;
	constructor(input: string, value: string) {
		super(`${input} must be true or false`);
		this.input = input;
		this.value = value;
		this.name = 'BooleanInputInvalidError';
	}
}

export class ChoiceInputInvalidError extends UsageError {
	public readonly input: string;
	public readonly value: string;
	public readonly choices: readonly string[];
	constructor(input: string, value: string, choices: readonly string[]) {
		super(`${input} must be one of ${choices.join(', ')}`);
		this.input = input;
		this.value = value;
		this.choices = choices;
		this.name = 'ChoiceInputInvalidError';
	}
}

export class BuildInstallablesMissingError extends UsageError {
	constructor() {
		super('installables must contain at least one value');
		this.name = 'BuildInstallablesMissingError';
	}
}

export class BuildPublicationUrlMissingError extends UsageError {
	constructor() {
		super(
			'Set publication-url when substituter is leave so the destination cache is excluded from external availability'
		);
		this.name = 'BuildPublicationUrlMissingError';
	}
}

export class BuildInstallableInvalidError extends UsageError {
	public readonly installables: readonly string[];
	constructor(installables: readonly string[]) {
		super(
			'installables must not start with a hyphen or contain control characters'
		);
		this.installables = installables;
		this.name = 'BuildInstallableInvalidError';
	}
}

export class BuildAttemptsInvalidError extends UsageError {
	public readonly value: string;
	constructor(value: string) {
		super('attempts must be a positive integer');
		this.value = value;
		this.name = 'BuildAttemptsInvalidError';
	}
}

export class BuildObservationMissingError extends CodedError {
	public readonly storePaths: readonly string[];
	constructor(storePaths: readonly string[]) {
		super(
			`build: rebuild did not observe a build for ${storePaths.join(', ')}; check the selected Nix store and its build logs`
		);
		this.storePaths = storePaths;
		this.name = 'BuildObservationMissingError';
	}
}

export class BuiltPublicationObservationUnsupportedError extends UsageError {
	constructor() {
		super(
			'publish: built cannot observe all build intermediates in a remote store. Publish from a local store with a supported post-build hook, or select publish: outputs or closure.'
		);
		this.name = 'BuiltPublicationObservationUnsupportedError';
	}
}

export class BuildProvenanceConflictError extends UsageError {
	constructor() {
		super(
			'require-provenance: true conflicts with build: missing. Remove require-provenance and set build: rebuild to preserve the execution guarantee.'
		);
		this.name = 'BuildProvenanceConflictError';
	}
}

export class BuildRebuildRemoteDispatchError extends UsageError {
	constructor() {
		super(
			'build: rebuild requires execution in the selected Nix store. Configured remote builders cannot guarantee that execution. Use store: ssh-ng://... in the flake publishing workflow to select that machine.'
		);
		this.name = 'BuildRebuildRemoteDispatchError';
	}
}

export class GithubEndpointInvalidError extends UsageError {
	public readonly input: string;
	constructor(input: string) {
		super(`${input} must be a credential-safe HTTPS URL`);
		this.input = input;
		this.name = 'GithubEndpointInvalidError';
	}
}

export class GithubEndpointOriginMismatchError extends UsageError {
	constructor() {
		super('github-graphql-url must have the same origin as github-api-url');
		this.name = 'GithubEndpointOriginMismatchError';
	}
}

export class WorkflowShaInvalidError extends UsageError {
	public readonly value: string;
	constructor(value: string) {
		super('workflow-sha must be a lowercase, full 40-character Git commit id');
		this.value = value;
		this.name = 'WorkflowShaInvalidError';
	}
}

export class CupboardReleaseSelectionConflictError extends UsageError {
	public readonly input: 'cupboard' | 'cupboard-path';
	constructor(input: 'cupboard' | 'cupboard-path') {
		super(`${input} cannot be combined with release selection inputs`);
		this.input = input;
		this.name = 'CupboardReleaseSelectionConflictError';
	}
}

export class PackCapacityInvalidError extends UsageError {
	public readonly value: string;
	constructor(value: string) {
		super('pack-capacity must be a positive integer byte count');
		this.value = value;
		this.name = 'PackCapacityInvalidError';
	}
}

export class RootNameInvalidError extends UsageError {
	public readonly target: string;
	public readonly maximumLength: number;
	constructor(target: string, maximumLength: number) {
		super(
			`root-prefix and rootSuffix for ${target} must form a root name of at most ${String(maximumLength)} characters without control characters`
		);
		this.target = target;
		this.maximumLength = maximumLength;
		this.name = 'RootNameInvalidError';
	}
}

export class RemoteOutputPathUnknownDuringPlanningError extends UsageError {
	public readonly targets: readonly string[];
	constructor(targets: readonly string[]) {
		super(
			`Remote publication cannot build targets whose selected output paths are unknown during planning: ${targets.join(', ')}. Publish them from the local store until the Nix daemon can return and root newly discovered outputs atomically.`
		);
		this.targets = targets;
		this.name = 'RemoteOutputPathUnknownDuringPlanningError';
	}
}

export class PushPathsMissingError extends UsageError {
	constructor() {
		super('Provide paths, paths-file, root-groups, or an explicit root');
		this.name = 'PushPathsMissingError';
	}
}

export class RootGroupsPathsConflictError extends UsageError {
	constructor() {
		super('root-groups cannot be combined with paths or paths-file');
		this.name = 'RootGroupsPathsConflictError';
	}
}

export class RootGroupsRootConflictError extends UsageError {
	constructor() {
		super(
			'root-groups cannot be combined with root: each group names its own root'
		);
		this.name = 'RootGroupsRootConflictError';
	}
}

export class RootGroupsRetentionConflictError extends UsageError {
	constructor() {
		super(
			'root-groups cannot be combined with no-retain: a group publishes under its own root'
		);
		this.name = 'RootGroupsRetentionConflictError';
	}
}

export class RootRetentionConflictError extends UsageError {
	constructor() {
		super('root cannot be combined with no-retain');
		this.name = 'RootRetentionConflictError';
	}
}

export class TtlRetentionConflictError extends UsageError {
	constructor() {
		super('ttl cannot be combined with no-retain');
		this.name = 'TtlRetentionConflictError';
	}
}

export class PermanentRetentionConflictError extends UsageError {
	constructor() {
		super('permanent cannot be combined with no-retain');
		this.name = 'PermanentRetentionConflictError';
	}
}

export class RetentionChoiceConflictError extends UsageError {
	public readonly ttlOption: string;
	public readonly permanentOption: string;
	constructor(ttlOption: string, permanentOption: string) {
		super(`${ttlOption} cannot be combined with ${permanentOption}`);
		this.ttlOption = ttlOption;
		this.permanentOption = permanentOption;
		this.name = 'RetentionChoiceConflictError';
	}
}

export class PublicationModeConflictError extends UsageError {
	constructor(reason: string) {
		super(reason);
		this.name = 'PublicationModeConflictError';
	}
}

export class GraceWaitConflictError extends UsageError {
	constructor() {
		super('require-grace cannot be combined with wait: false');
		this.name = 'GraceWaitConflictError';
	}
}

export class ReferenceSourcePairingError extends UsageError {
	constructor() {
		super(
			'reference-paths-file and reference-source must be supplied together'
		);
		this.name = 'ReferenceSourcePairingError';
	}
}

export class RootGroupsJsonInvalidError extends UsageError {
	public readonly cause: unknown;
	constructor(cause: unknown) {
		super(
			`root-groups is not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
			{ cause }
		);
		this.cause = cause;
		this.name = 'RootGroupsJsonInvalidError';
	}
}

export class RootGroupsSchemaError extends UsageError {
	public readonly cause: z.ZodError;
	constructor(cause: z.ZodError) {
		super(
			`root-groups does not match {root, paths}[]:\n${z.prettifyError(cause)}`,
			{ cause }
		);
		this.cause = cause;
		this.name = 'RootGroupsSchemaError';
	}
}

export class PredicateTypeRequiredError extends UsageError {
	constructor() {
		super('predicate-type is required when predicate-file is supplied');
		this.name = 'PredicateTypeRequiredError';
	}
}

export class PredicateSourceConflictError extends UsageError {
	constructor() {
		super(
			'receipt-file and predicate-file cannot be combined; select one predicate source'
		);
		this.name = 'PredicateSourceConflictError';
	}
}

export class PredicateGroupingUnsupportedError extends UsageError {
	public readonly predicateType: string;
	constructor(predicateType: string) {
		super(
			`Cannot partition the supplied ${predicateType} predicate across subjects. Select one subject, use run grouping with a report that fits one bundle, or generate reproduction reports with receipt-file.`
		);
		this.predicateType = predicateType;
		this.name = 'PredicateGroupingUnsupportedError';
	}
}

export class BuildOriginSubjectMissingError extends UsageError {
	public readonly subjects: readonly string[];
	constructor(subjects: readonly string[]) {
		super('the build-origin predicate omits a requested subject');
		this.subjects = subjects;
		this.name = 'BuildOriginSubjectMissingError';
	}
}

export class AttestationSubjectsMissingError extends UsageError {
	public readonly checksumsFile: string;
	constructor(checksumsFile: string) {
		super(`${checksumsFile} lists no subject to sign`);
		this.checksumsFile = checksumsFile;
		this.name = 'AttestationSubjectsMissingError';
	}
}

export class AttestationSubjectNotAcceptedError extends UsageError {
	public readonly subjects: readonly string[];
	constructor(subjects: readonly string[]) {
		super(
			`Selected subject digests do not match the accepted receipt checksums for: ${subjects.join(', ')}`
		);
		this.subjects = subjects;
		this.name = 'AttestationSubjectNotAcceptedError';
	}
}

export class AttestationSubjectUnverifiedError extends UsageError {
	public readonly subjects: readonly string[];
	constructor(subjects: readonly string[]) {
		super(
			`attest-check has not verified these subjects in the destination cache: ${subjects.join(', ')}`
		);
		this.subjects = subjects;
		this.name = 'AttestationSubjectUnverifiedError';
	}
}

export class AttestationBundlesMissingError extends UsageError {
	constructor() {
		super('bundle is required and must name at least one attestation bundle');
		this.name = 'AttestationBundlesMissingError';
	}
}

export class CupboardVersionInvalidError extends UsageError {
	public readonly value: string;
	constructor(value: string) {
		super('cupboard-version must be latest or an exact release tag');
		this.value = value;
		this.name = 'CupboardVersionInvalidError';
	}
}

export class ExactCupboardVersionRequiredError extends UsageError {
	constructor() {
		super(
			'cupboard-version must be an exact release when expected-source-commit is set'
		);
		this.name = 'ExactCupboardVersionRequiredError';
	}
}

export class ExpectedSourceCommitInvalidError extends UsageError {
	public readonly value: string;
	constructor(value: string) {
		super('expected-source-commit must be a full 40-character Git commit id');
		this.value = value;
		this.name = 'ExpectedSourceCommitInvalidError';
	}
}

export class ExactReleaseTagRequiredError extends CodedError {
	constructor() {
		super('Release selection did not produce an exact tag.');
		this.name = 'ExactReleaseTagRequiredError';
	}
}

export class ArchiveSha256InvalidError extends CodedError {
	public readonly value: string;
	constructor(value: string) {
		super('The release archive digest is not a lowercase SHA-256 digest.');
		this.value = value;
		this.name = 'ArchiveSha256InvalidError';
	}
}

export class ReleaseRepositoryInvalidError extends UsageError {
	public readonly value: string;
	constructor(value: string) {
		super(`release-repository must be <owner>/<name>, got '${value}'`);
		this.value = value;
		this.name = 'ReleaseRepositoryInvalidError';
	}
}

export class CohortJsonInvalidError extends UsageError {
	public readonly cause: unknown;
	constructor(cause: unknown) {
		super(
			`cohort-json is not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
			{ cause }
		);
		this.cause = cause;
		this.name = 'CohortJsonInvalidError';
	}
}

export class CohortJsonSchemaError extends UsageError {
	public readonly cause: z.ZodError;
	constructor(cause: z.ZodError) {
		super(
			`cohort-json does not match a cohort-matrix entry:\n${z.prettifyError(cause)}`,
			{ cause }
		);
		this.cause = cause;
		this.name = 'CohortJsonSchemaError';
	}
}

/**
The `cache-access-keys` input is a JSON array of explicit cache scopes and
their access keys.
*/
export class CacheAccessKeysInvalidError extends UsageError {
	constructor(options?: { readonly cause: unknown }) {
		super(
			'cache-access-keys must be a JSON array of cache scopes and access keys',
			options
		);
		this.name = 'CacheAccessKeysInvalidError';
	}
}

/**
Each entry in `cache-access-keys` must match a cache in `cache`.
*/
export class UnknownCacheAccessKeyError extends UsageError {
	public readonly cache: string;
	constructor(cache: string) {
		super(`add '${cache}' to cache or remove its cache-access-keys entry`);
		this.cache = cache;
		this.name = 'UnknownCacheAccessKeyError';
	}
}

export class ProvisionCacheAccessRequiredError extends UsageError {
	constructor() {
		super(
			'provision-cache-access is required when provision-cache names a cache'
		);
		this.name = 'ProvisionCacheAccessRequiredError';
	}
}

export class ProvisionCacheUrlRequiredError extends UsageError {
	constructor() {
		super('cache-url is required when provision-cache names a cache');
		this.name = 'ProvisionCacheUrlRequiredError';
	}
}

export class InvalidMaxJobsError extends UsageError {
	public readonly value: string;
	constructor(value: string) {
		super('max-jobs must be a non-negative 32-bit integer');
		this.value = value;
		this.name = 'InvalidMaxJobsError';
	}
}

export class RunRootRequiredError extends UsageError {
	public readonly ttl: string;
	constructor(ttl: string) {
		super('run-root-ttl requires run-root');
		this.ttl = ttl;
		this.name = 'RunRootRequiredError';
	}
}

export class RunRootPermanentRequiredError extends UsageError {
	constructor() {
		super('run-root-permanent requires run-root');
		this.name = 'RunRootPermanentRequiredError';
	}
}

export class IntelMacOsUnsupportedError extends UsageError {
	constructor() {
		super(
			'x86_64 macOS is not supported: this version of the action refuses it for every cupboard release. Use an arm64 macOS runner or a Linux runner, or pin an older ref of the cupboard action or workflow.'
		);
		this.name = 'IntelMacOsUnsupportedError';
	}
}

export class UnsupportedPlatformError extends UsageError {
	public readonly runtimePlatform: string;
	public readonly runtimeArch: string;
	constructor(runtimePlatform: string, runtimeArch: string) {
		super(`unsupported release platform: ${runtimePlatform}-${runtimeArch}`);
		this.runtimePlatform = runtimePlatform;
		this.runtimeArch = runtimeArch;
		this.name = 'UnsupportedPlatformError';
	}
}

function withCause(cause: unknown): ErrorOptions | undefined {
	return cause === undefined ? undefined : { cause };
}

export interface GithubApiErrorOptions {
	readonly status?: number;
	readonly detail?: string;
	readonly cause?: unknown;
}

export class GithubApiError extends CodedError {
	readonly status: number | undefined;

	constructor(operation: string, options: GithubApiErrorOptions = {}) {
		const reason =
			options.detail ??
			(options.status === undefined
				? 'an unknown error'
				: String(options.status));
		super(`${operation}: ${reason}`, withCause(options.cause));
		this.name = 'GithubApiError';
		this.status = options.status;
	}
}

export class MalformedReleaseResponseError extends CodedError {
	constructor(options: { readonly cause?: unknown } = {}) {
		super(
			'the GitHub release API returned an unexpected response',
			withCause(options.cause)
		);
		this.name = 'MalformedReleaseResponseError';
	}
}

export class NoReleaseFoundError extends CodedError {
	public readonly releaseRepository: string;
	constructor(releaseRepository: string) {
		super(`no published release was found in ${releaseRepository}`);
		this.releaseRepository = releaseRepository;
		this.name = 'NoReleaseFoundError';
	}
}

export class CupboardResolutionJsonError extends UsageError {
	public readonly cause: unknown;
	constructor(cause: unknown) {
		super('resolved-cupboard is not valid canonical JSON', { cause });
		this.cause = cause;
		this.name = 'CupboardResolutionJsonError';
	}
}

export class MalformedReleaseDiscoveryResponseError extends CodedError {
	constructor(options: { readonly cause?: unknown } = {}) {
		super(
			'the GitHub GraphQL API returned an unexpected release response',
			withCause(options.cause)
		);
		this.name = 'MalformedReleaseDiscoveryResponseError';
	}
}

export class ReleaseDiscoverySearchTooLargeError extends CodedError {
	public readonly maximumPageEntries: number;
	public readonly maximumCandidates: number;
	public readonly maximumPages: number;
	public readonly observedPageEntries: number;
	public readonly observedCandidates: number;
	public readonly observedPages: number;
	constructor(
		maximumPageEntries: number,
		maximumCandidates: number,
		maximumPages: number,
		observedPageEntries: number,
		observedCandidates: number,
		observedPages: number
	) {
		super(
			`release discovery exceeded its limits: page ${String(observedPages)} contained ${String(observedPageEntries)} entries and brought the total to ${String(observedCandidates)}; maximum ${String(maximumPageEntries)} entries per page, ${String(maximumCandidates)} candidates and ${String(maximumPages)} pages`
		);
		this.maximumPageEntries = maximumPageEntries;
		this.maximumCandidates = maximumCandidates;
		this.maximumPages = maximumPages;
		this.observedPageEntries = observedPageEntries;
		this.observedCandidates = observedCandidates;
		this.observedPages = observedPages;
		this.name = 'ReleaseDiscoverySearchTooLargeError';
	}
}

export class ReleaseAssetNotFoundError extends CodedError {
	public readonly tag: string;
	public readonly assetName: string;
	constructor(tag: string, assetName: string) {
		super(`release ${tag} has no ${assetName} asset`);
		this.tag = tag;
		this.assetName = assetName;
		this.name = 'ReleaseAssetNotFoundError';
	}
}

export class InvalidReleaseAssetUrlError extends CodedError {
	public readonly assetName: string;
	public readonly expectedOrigin: string;
	constructor(assetName: string, expectedOrigin: string) {
		super(
			`release asset ${assetName} does not have a credential-safe HTTPS URL on ${expectedOrigin}`
		);
		this.assetName = assetName;
		this.expectedOrigin = expectedOrigin;
		this.name = 'InvalidReleaseAssetUrlError';
	}
}

export class DownloadAssetTooLargeError extends CodedError {
	public readonly assetName: string;
	public readonly maximumBytes: number;
	public readonly observedBytes: number;
	constructor(assetName: string, maximumBytes: number, observedBytes: number) {
		super(
			`release asset ${assetName} is ${String(observedBytes)} bytes, exceeding the ${String(maximumBytes)}-byte download limit`
		);
		this.assetName = assetName;
		this.maximumBytes = maximumBytes;
		this.observedBytes = observedBytes;
		this.name = 'DownloadAssetTooLargeError';
	}
}

export class ReleaseAttestationBundleTooLargeError extends CodedError {
	public readonly maximumBytes: number;
	public readonly observedBytes: number;
	constructor(maximumBytes: number, observedBytes: number) {
		super(
			`release attestation bundle is ${String(observedBytes)} bytes, exceeding the ${String(maximumBytes)}-byte input limit`
		);
		this.maximumBytes = maximumBytes;
		this.observedBytes = observedBytes;
		this.name = 'ReleaseAttestationBundleTooLargeError';
	}
}

export class ReleaseAttestationSearchTooLargeError extends CodedError {
	public readonly maximumCandidates: number;
	public readonly maximumPages: number;
	public readonly observedCandidates: number;
	public readonly observedPages: number;
	constructor(
		maximumCandidates: number,
		maximumPages: number,
		observedCandidates: number,
		observedPages: number
	) {
		super(
			`release attestation search exceeded its ${String(maximumCandidates)}-candidate or ${String(maximumPages)}-page limit after ${String(observedCandidates)} candidate(s) across ${String(observedPages)} page(s)`
		);
		this.maximumCandidates = maximumCandidates;
		this.maximumPages = maximumPages;
		this.observedCandidates = observedCandidates;
		this.observedPages = observedPages;
		this.name = 'ReleaseAttestationSearchTooLargeError';
	}
}

export class ReleaseCompatibilityError extends CodedError {
	public readonly tag: string;
	public readonly minimumTag: string;
	constructor(tag: string, minimumTag: string) {
		super(
			`release ${tag} predates the cupboard-hook-relay helper required by this action; select ${minimumTag} or newer`
		);
		this.tag = tag;
		this.minimumTag = minimumTag;
		this.name = 'ReleaseCompatibilityError';
	}
}

export class InstalledReleaseVersionMismatchError extends CodedError {
	public readonly expected: string;
	public readonly actual: string;
	constructor(expected: string, actual: string) {
		super(
			`release ${expected} installed an executable reporting version '${actual}'`
		);
		this.expected = expected;
		this.actual = actual;
		this.name = 'InstalledReleaseVersionMismatchError';
	}
}

export class ReleaseInstallationIncompleteError extends CodedError {
	public readonly path: string;
	constructor(path: string, options: { readonly cause?: unknown } = {}) {
		super(
			`released Cupboard is missing executable file ${path}`,
			withCause(options.cause)
		);
		this.path = path;
		this.name = 'ReleaseInstallationIncompleteError';
	}
}

export class ReleaseInstallationIntegrityError extends CodedError {
	public readonly generationDirectory: string;
	public readonly executable: string;
	constructor(generationDirectory: string, executable: string) {
		super(
			`release generation does not match the verified archive: ${executable} in ${generationDirectory}`
		);
		this.generationDirectory = generationDirectory;
		this.executable = executable;
		this.name = 'ReleaseInstallationIntegrityError';
	}
}

export class ReleaseInstallationStateError extends CodedError {
	public readonly statePath: string;
	constructor(statePath: string, options: { readonly cause?: unknown } = {}) {
		super(
			`Cupboard release installation state at ${statePath} is invalid; inspect it before removing it`,
			withCause(options.cause)
		);
		this.statePath = statePath;
		this.name = 'ReleaseInstallationStateError';
	}
}

export class ReleaseInstallationLockStateError extends CodedError {
	public readonly lockPath: string;
	constructor(lockPath: string) {
		super(
			`Cupboard release installation lock ${lockPath} has an unsupported owner record; confirm no installation is running before removing it`
		);
		this.lockPath = lockPath;
		this.name = 'ReleaseInstallationLockStateError';
	}
}

export class ReleaseInstallationProcessIdentityError extends CodedError {
	public readonly pid: number;
	constructor(pid: number, options: { readonly cause?: unknown } = {}) {
		super(
			`Could not establish the process identity for Cupboard release installation PID ${String(pid)}`,
			withCause(options.cause)
		);
		this.pid = pid;
		this.name = 'ReleaseInstallationProcessIdentityError';
	}
}

export class ReleaseInstallationLockLostError extends CodedError {
	public readonly lockPath: string;
	constructor(lockPath: string, options: { readonly cause?: unknown } = {}) {
		super(
			`Cupboard release installation lock ${lockPath} was lost`,
			withCause(options.cause)
		);
		this.lockPath = lockPath;
		this.name = 'ReleaseInstallationLockLostError';
	}
}

export class ReleaseInstallationLockOwnerAliveError extends CodedError {
	public readonly lockPath: string;
	public readonly pid: number;
	constructor(
		lockPath: string,
		pid: number,
		options: { readonly cause?: unknown } = {}
	) {
		super(
			`Cupboard release installation lock ${lockPath} has an expired lease, but its owning process at PID ${String(pid)} still exists; stop that installer or confirm it has exited before removing the lock`,
			withCause(options.cause)
		);
		this.lockPath = lockPath;
		this.pid = pid;
		this.name = 'ReleaseInstallationLockOwnerAliveError';
	}
}

export class ReleaseInstallationRollbackError extends CodedError {
	public readonly transactionPath: string;
	constructor(
		transactionPath: string,
		options: { readonly cause?: unknown } = {}
	) {
		super(
			`Could not restore the previous Cupboard installation; inspect ${transactionPath} before retrying`,
			withCause(options.cause)
		);
		this.transactionPath = transactionPath;
		this.name = 'ReleaseInstallationRollbackError';
	}
}

export class CliVersionError extends UsageError {
	public readonly minimumVersion: string;
	public readonly version: string;
	constructor(minimumVersion: string, version: string) {
		super(
			`The actions need cupboard ${minimumVersion} or later, and the selected CLI is ${version}. Earlier releases cannot read an access key from the environment or the error responses of the server's read probes. Select cupboard ${minimumVersion} or later with cupboard-version.`
		);
		this.minimumVersion = minimumVersion;
		this.version = version;
		this.name = 'CliVersionError';
	}
}

export class CupboardVersionOutputMissingError extends CodedError {
	public readonly binaryPath: string;
	constructor(binaryPath: string) {
		super(`${binaryPath} --version produced no output`);
		this.binaryPath = binaryPath;
		this.name = 'CupboardVersionOutputMissingError';
	}
}

export class FailOnDivergenceUnsupportedError extends UsageError {
	public readonly minimumTag: string;
	constructor(minimumTag: string) {
		super(
			`fail-on-divergence: true needs cupboard ${minimumTag} or newer, whose build-push has the --fail-on-divergence option. Select ${minimumTag} or newer, or set fail-on-divergence: false.`
		);
		this.minimumTag = minimumTag;
		this.name = 'FailOnDivergenceUnsupportedError';
	}
}

export class PushPathsFileUnsupportedError extends UsageError {
	public readonly version: string;
	constructor(version: string) {
		super(
			`Cupboard ${version} does not support paths-file; install a release with the push --paths-file option or pass a small path list through paths`
		);
		this.version = version;
		this.name = 'PushPathsFileUnsupportedError';
	}
}

export class InvalidChecksumLineError extends CodedError {
	public readonly line: string;
	constructor(line: string) {
		super(`invalid checksum line: ${line}`);
		this.line = line;
		this.name = 'InvalidChecksumLineError';
	}
}

export class MissingChecksumError extends CodedError {
	public readonly assetName: string;
	constructor(assetName: string) {
		super(`checksums.txt does not contain ${assetName}`);
		this.assetName = assetName;
		this.name = 'MissingChecksumError';
	}
}

export class ChecksumMismatchError extends CodedError {
	public readonly assetName: string;
	public readonly expected: string;
	public readonly actual: string;
	constructor(assetName: string, expected: string, actual: string) {
		super(
			`checksum mismatch for ${assetName}: expected ${expected}, got ${actual}`
		);
		this.assetName = assetName;
		this.expected = expected;
		this.actual = actual;
		this.name = 'ChecksumMismatchError';
	}
}

export class AttestationNotFoundError extends CodedError {
	public readonly archiveName: string;
	constructor(archiveName: string) {
		super(`no attestation was found for ${archiveName}`);
		this.archiveName = archiveName;
		this.name = 'AttestationNotFoundError';
	}
}

/**
`cause` contains the last candidate's failure; earlier attempts may have
failed for other reasons.
*/
export class AttestationVerificationFailedError extends CodedError {
	public readonly archiveName: string;
	public readonly attempts: number;
	constructor(
		archiveName: string,
		attempts: number,
		options: { readonly cause?: unknown } = {}
	) {
		super(
			`could not verify the attestation for ${archiveName} after ${String(attempts)} attempt(s)`,
			withCause(options.cause)
		);
		this.archiveName = archiveName;
		this.attempts = attempts;
		this.name = 'AttestationVerificationFailedError';
	}
}

export class SubjectNarHashMovedError extends CodedError {
	public readonly storePath: string;
	public readonly recorded: string;
	public readonly held: string;
	constructor(storePath: string, recorded: string, held: string) {
		super(
			`${storePath} was recorded with NAR hash ${recorded}, but the destination cache serves ${held}`
		);
		this.storePath = storePath;
		this.recorded = recorded;
		this.held = held;
		this.name = 'SubjectNarHashMovedError';
	}
}

export class CommittedSubjectUnavailableError extends CodedError {
	public readonly storePath: string;
	public readonly status: number;
	constructor(storePath: string, status: number) {
		super(
			`Could not read committed metadata for ${storePath} from the destination cache: HTTP ${String(status)}`
		);
		this.storePath = storePath;
		this.status = status;
		this.name = 'CommittedSubjectUnavailableError';
	}
}

export class CommittedSubjectInvalidError extends CodedError {
	public readonly storePath: string;
	public readonly cause: unknown;
	constructor(storePath: string, cause: unknown) {
		super(
			`The destination cache returned invalid committed metadata for ${storePath}`,
			withCause(cause)
		);
		this.storePath = storePath;
		this.cause = cause;
		this.name = 'CommittedSubjectInvalidError';
	}
}

export class AttestationAttachmentResultError extends CodedError {
	constructor(message: string, options: { readonly cause?: unknown } = {}) {
		super(message, withCause(options.cause));
		this.name = 'AttestationAttachmentResultError';
	}
}

export class AttestationAttachmentCapabilitiesError extends CodedError {
	public readonly missingOptions: readonly string[];
	constructor(missingOptions: readonly string[]) {
		super(
			`The installed cupboard does not support ${missingOptions.join(' and ')}. Update cupboard before retrying attestation attachment.`
		);
		this.missingOptions = missingOptions;
		this.name = 'AttestationAttachmentCapabilitiesError';
	}
}

export class AttestationAttachmentIncompleteError extends CodedError {
	public readonly storePaths: readonly string[];
	constructor(storePaths: readonly string[]) {
		super(
			`Attestation attachment was incomplete for: ${storePaths.join(', ')}`
		);
		this.storePaths = storePaths;
		this.name = 'AttestationAttachmentIncompleteError';
	}
}

export class AttestationChecksumsMismatchError extends CodedError {
	public readonly storePaths: readonly string[];
	public readonly unexpectedNames: readonly string[];
	constructor(
		storePaths: readonly string[],
		unexpectedNames: readonly string[] = []
	) {
		const missing = storePaths.length === 0 ? '' : storePaths.join(', ');
		const unexpected =
			unexpectedNames.length === 0
				? ''
				: `; unexpected signed subjects: ${unexpectedNames.join(', ')}`;
		super(
			`Signed subject checksums do not match eligible receipt subjects${missing === '' ? '' : ` for: ${missing}`}${unexpected}`
		);
		this.storePaths = storePaths;
		this.unexpectedNames = unexpectedNames;
		this.name = 'AttestationChecksumsMismatchError';
	}
}

/**
Signing a statement failed on every attempt, or failed once with a failure
the action treats as final. `attempts` is the number of attempts made, so one
means the first failure was final.
*/
export class AttestationSigningError extends CodedError {
	public readonly predicateType: string;
	public readonly attempts: number;
	constructor(
		predicateType: string,
		attempts: number,
		options: { readonly cause: unknown }
	) {
		super(
			`Could not sign the ${predicateType} attestation after ${String(attempts)} attempt(s)`,
			withCause(options.cause)
		);
		this.predicateType = predicateType;
		this.attempts = attempts;
		this.name = 'AttestationSigningError';
	}
}

export class AttestationBundleTooLargeForSubjectError extends CodedError {
	public readonly subject: string;
	public readonly observedBytes: number;
	public readonly maximumBytes: number;
	constructor(subject: string, observedBytes: number, maximumBytes: number) {
		super(
			`The signed attestation for ${subject} is ${String(observedBytes)} bytes, exceeding the destination cache's ${String(maximumBytes)}-byte bundle limit`
		);
		this.subject = subject;
		this.observedBytes = observedBytes;
		this.maximumBytes = maximumBytes;
		this.name = 'AttestationBundleTooLargeForSubjectError';
	}
}

/**
A produced bundle failed its generation self-check. The action runs this
check before it writes the bundle to a file or the repository's attestation
store. Rekor may already have recorded an entry during signing.
*/
export abstract class AttestationSelfCheckError extends CodedError {}

export class AttestationEvidenceShapeError extends AttestationSelfCheckError {
	public readonly profile: string;
	public readonly expected: string;
	public readonly tlogEntryCount: number;
	public readonly timestampCount: number;
	constructor(
		profile: string,
		expected: string,
		tlogEntryCount: number,
		timestampCount: number
	) {
		super(
			`The ${profile} profile requires ${expected}; the produced bundle has ${String(tlogEntryCount)} Rekor entries and ${String(timestampCount)} RFC 3161 timestamps`
		);
		this.profile = profile;
		this.expected = expected;
		this.tlogEntryCount = tlogEntryCount;
		this.timestampCount = timestampCount;
		this.name = 'AttestationEvidenceShapeError';
	}
}

export class AttestationBundleUnverifiedError extends AttestationSelfCheckError {
	public readonly detail: string;
	constructor(detail: string, options: { readonly cause?: unknown } = {}) {
		super(`The produced bundle ${detail}`, withCause(options.cause));
		this.detail = detail;
		this.name = 'AttestationBundleUnverifiedError';
	}
}

/**
The attestation store refused a bundle, or `GITHUB_REPOSITORY` is not an
`owner/name` pair.
*/
export class AttestationStoreWriteError extends CodedError {
	public readonly repository: string;
	constructor(repository: string, options: { readonly cause?: unknown } = {}) {
		super(
			`Could not record the bundle in the attestation store of ${repository}`,
			withCause(options.cause)
		);
		this.repository = repository;
		this.name = 'AttestationStoreWriteError';
	}
}

export class AttestationPredicateFileError extends CodedError {
	public readonly predicateFile: string;
	constructor(predicateFile: string, options: { readonly cause: unknown }) {
		super(
			`${predicateFile} does not parse as a JSON object to sign`,
			withCause(options.cause)
		);
		this.predicateFile = predicateFile;
		this.name = 'AttestationPredicateFileError';
	}
}

export class AttestationSourceMismatchError extends CodedError {
	public readonly tagName: string;
	public readonly tagCommit: string;
	public readonly sourceCommit: string | undefined;
	constructor(
		tagName: string,
		tagCommit: string,
		sourceCommit: string | undefined
	) {
		super(
			`built from ${String(sourceCommit)}, but tag ${tagName} points at ${tagCommit}`
		);
		this.tagName = tagName;
		this.tagCommit = tagCommit;
		this.sourceCommit = sourceCommit;
		this.name = 'AttestationSourceMismatchError';
	}
}

export class ReleaseCoordinateMismatchError extends CodedError {
	public readonly tagName: string;
	public readonly expectedSourceCommit: string;
	public readonly sourceCommit: string;
	constructor(
		tagName: string,
		expectedSourceCommit: string,
		sourceCommit: string
	) {
		super(
			`release ${tagName} was built from ${sourceCommit}, but the action expects ${expectedSourceCommit}`
		);
		this.tagName = tagName;
		this.expectedSourceCommit = expectedSourceCommit;
		this.sourceCommit = sourceCommit;
		this.name = 'ReleaseCoordinateMismatchError';
	}
}

export class CachePublicKeyRequestFailedError extends CodedError {
	public readonly url: string;
	public readonly status: number;
	constructor(url: string, status: number) {
		super(`failed to fetch cache public key: ${String(status)}`);
		this.url = url;
		this.status = status;
		this.name = 'CachePublicKeyRequestFailedError';
	}
}

export class CachePublicKeyEmptyResponseError extends CodedError {
	public readonly url: string;
	constructor(url: string) {
		super('cache public key response was empty');
		this.url = url;
		this.name = 'CachePublicKeyEmptyResponseError';
	}
}

export class CacheInfoFetchError extends CodedError {
	public readonly side: 'destination' | 'view';
	public readonly url: string;
	public readonly status: number;
	constructor(side: 'destination' | 'view', url: string, status: number) {
		super(
			`failed to fetch nix-cache-info for the ${side} (${url}): HTTP ${String(status)}`
		);
		this.side = side;
		this.url = url;
		this.status = status;
		this.name = 'CacheInfoFetchError';
	}
}

export class CacheAccessProbeError extends CodedError {
	public readonly url: string;
	public readonly status: number;
	constructor(url: string, status: number) {
		super(
			`could not determine cache access from ${url}: expected HTTP 200 or 401, received HTTP ${String(status)}`
		);
		this.url = url;
		this.status = status;
		this.name = 'CacheAccessProbeError';
	}
}

export class AccessKeyRejectedError extends CodedError {
	public readonly url: URL;
	constructor(url: URL) {
		super(
			`${url.href} rejected the configured access key. Check that the key exists, has not expired and can read the cache, or remove access-key and use OIDC; a private reuse view needs view:content-read.`
		);
		this.url = url;
		this.name = 'AccessKeyRejectedError';
	}
}

/**
Nix defaults a missing cache priority to 30. The reuse-view check must compare
the configured values, so it rejects a document without a parseable priority.
*/
export class CacheInfoInvalidError extends CodedError {
	public readonly side: 'destination' | 'view';
	public readonly url: string;
	constructor(
		side: 'destination' | 'view',
		url: string,
		options: { readonly cause: unknown }
	) {
		super(`nix-cache-info for the ${side} (${url}) is invalid`, {
			cause: options.cause
		});
		this.side = side;
		this.url = url;
		this.name = 'CacheInfoInvalidError';
	}
}

/**
Nix tries lower priorities first. A reuse view must have a numerically higher
priority so the destination wins when both caches provide a path.
*/
export class ReuseViewPriorityError extends UsageError {
	public readonly destinationPriority: number;
	public readonly viewPriority: number;
	constructor(destinationPriority: number, viewPriority: number) {
		super(
			`reuse-view priority ${String(viewPriority)} must be numerically greater than the destination's ${String(destinationPriority)}`
		);
		this.destinationPriority = destinationPriority;
		this.viewPriority = viewPriority;
		this.name = 'ReuseViewPriorityError';
	}
}

export class PublishTargetsJsonError extends UsageError {
	public readonly cause: SyntaxError;
	constructor(cause: SyntaxError) {
		super(`targets is not valid JSON: ${cause.message}`);
		this.cause = cause;
		this.name = 'PublishTargetsJsonError';
	}
}

export class PublishTargetsSchemaError extends UsageError {
	public readonly cause: z.ZodError;
	constructor(cause: z.ZodError) {
		super(
			`Targets do not match the publish manifest:\n${z.prettifyError(cause)}`
		);
		this.cause = cause;
		this.name = 'PublishTargetsSchemaError';
	}
}

export class TargetEvaluationError extends CodedError {
	public readonly attribute: string;
	constructor(attribute: string, options: { readonly cause: unknown }) {
		super(`Could not evaluate ${attribute}`, withCause(options.cause));
		this.attribute = attribute;
		this.name = 'TargetEvaluationError';
	}
}

export class TargetRootUnresolvedError extends CodedError {
	public readonly attribute: string;
	constructor(attribute: string) {
		super(`Target manifest did not resolve a derivation path for ${attribute}`);
		this.attribute = attribute;
		this.name = 'TargetRootUnresolvedError';
	}
}

export class TargetEvaluationResponseError extends CodedError {
	public readonly attribute: string;
	public readonly cause: SyntaxError;
	constructor(attribute: string, cause: SyntaxError) {
		super(
			`Nix returned invalid derivation JSON for ${attribute}: ${cause.message}`
		);
		this.attribute = attribute;
		this.cause = cause;
		this.name = 'TargetEvaluationResponseError';
	}
}

export class DerivationGraphShapeError extends CodedError {
	override readonly cause: z.ZodError;
	public readonly attribute: string;

	constructor(attribute: string, options: { readonly cause: z.ZodError }) {
		super(
			`Invalid derivation graph for ${attribute}:\n${z.prettifyError(options.cause)}`
		);
		this.attribute = attribute;
		this.name = 'DerivationGraphShapeError';
		this.cause = options.cause;
	}
}

export class DerivationNodeMissingError extends CodedError {
	public readonly attribute: string;
	public readonly drvPath: string;
	constructor(attribute: string, drvPath: string) {
		super(
			`Invalid derivation graph for ${attribute}: does not contain ${drvPath}`
		);
		this.attribute = attribute;
		this.drvPath = drvPath;
		this.name = 'DerivationNodeMissingError';
	}
}

export class PlanReferencePublicationIncompleteError extends CodedError {
	public readonly root: string;
	constructor(root: string) {
		super(`Reference publication did not complete root ${root}`);
		this.root = root;
		this.name = 'PlanReferencePublicationIncompleteError';
	}
}

export class RootEnsureCommandError extends CodedError {
	readonly wasReported: boolean;
	public readonly root: string;

	constructor(
		root: string,
		options: { readonly cause: unknown; readonly wasReported?: boolean }
	) {
		super(`Could not ensure retention root ${root}`, { cause: options.cause });
		this.root = root;
		this.name = 'RootEnsureCommandError';
		this.wasReported = options.wasReported ?? false;
	}
}

export class RootEnsureResultMissingError extends CodedError {
	public readonly root: string;
	constructor(root: string) {
		super(`Cupboard recorded no result while ensuring ${root}`);
		this.root = root;
		this.name = 'RootEnsureResultMissingError';
	}
}

export class RootEnsureResultInvalidError extends CodedError {
	public readonly root: string;
	constructor(root: string, options: { readonly cause: unknown }) {
		super(`Cupboard recorded an invalid result while ensuring ${root}`, {
			cause: options.cause
		});
		this.root = root;
		this.name = 'RootEnsureResultInvalidError';
	}
}

export class RootTargetsCommandError extends CodedError {
	readonly wasReported: boolean;
	public readonly root: string;

	constructor(
		root: string,
		options: { readonly cause: unknown; readonly wasReported?: boolean }
	) {
		super(`Could not read the reconciled targets of ${root}`, {
			cause: options.cause
		});
		this.root = root;
		this.name = 'RootTargetsCommandError';
		this.wasReported = options.wasReported ?? false;
	}
}

export class RootTargetsResultMissingError extends CodedError {
	public readonly root: string;
	constructor(root: string) {
		super(`Cupboard recorded no result while reading the targets of ${root}`);
		this.root = root;
		this.name = 'RootTargetsResultMissingError';
	}
}

export class RootTargetsResultInvalidError extends CodedError {
	public readonly root: string;
	constructor(root: string, options: { readonly cause: unknown }) {
		super(
			`Cupboard recorded an invalid result while reading the targets of ${root}`,
			{ cause: options.cause }
		);
		this.root = root;
		this.name = 'RootTargetsResultInvalidError';
	}
}

export class DuplicateGroupKeyError extends CodedError {
	public readonly key: string;
	constructor(key: string) {
		super(`Two publish plan groups share the key ${key}`);
		this.key = key;
		this.name = 'DuplicateGroupKeyError';
	}
}

export class CohortExecutionContextError extends UsageError {
	public readonly cohort: string;
	public readonly firstAttribute: string;
	public readonly conflictingAttribute: string;
	constructor(
		cohort: string,
		firstAttribute: string,
		conflictingAttribute: string
	) {
		super(
			`cohort '${cohort}' groups '${firstAttribute}' and '${conflictingAttribute}' across different execution contexts (system, os, remote); a cohort must run in one job`
		);
		this.cohort = cohort;
		this.firstAttribute = firstAttribute;
		this.conflictingAttribute = conflictingAttribute;
		this.name = 'CohortExecutionContextError';
	}
}

export class CohortFailureToleranceError extends UsageError {
	public readonly cohort: string;
	public readonly bestEffortAttribute: string;
	public readonly requiredAttribute: string;
	constructor(
		cohort: string,
		bestEffortAttribute: string,
		requiredAttribute: string
	) {
		super(
			`cohort '${cohort}' groups best-effort target '${bestEffortAttribute}' with required target '${requiredAttribute}'; give them different cohort labels or make bestEffort consistent`
		);
		this.cohort = cohort;
		this.bestEffortAttribute = bestEffortAttribute;
		this.requiredAttribute = requiredAttribute;
		this.name = 'CohortFailureToleranceError';
	}
}

export class MeasureResultMissingError extends CodedError {
	constructor() {
		super('Cupboard recorded no result while measuring the target sizes');
		this.name = 'MeasureResultMissingError';
	}
}

export class MeasureResultInvalidError extends CodedError {
	constructor(options: { readonly cause: unknown }) {
		super(
			'Cupboard recorded an invalid result while measuring the target sizes',
			{
				cause: options.cause
			}
		);
		this.name = 'MeasureResultInvalidError';
	}
}

export class PublishPlanInvariantError extends CodedError {
	public readonly subject: string;
	constructor(subject: string) {
		super(`Publish planner invariant failed: missing ${subject}`);
		this.subject = subject;
		this.name = 'PublishPlanInvariantError';
	}
}

export class MatrixJobLimitError extends UsageError {
	public readonly matrixName: string;
	public readonly count: number;
	public readonly limit: number;
	constructor(matrixName: string, count: number, limit: number) {
		super(
			`the ${matrixName} matrix needs ${String(count)} jobs, but GitHub ` +
				`runs at most ${String(limit)} jobs per matrix; split the publish ` +
				`manifest across workflow runs`
		);
		this.matrixName = matrixName;
		this.count = count;
		this.limit = limit;
		this.name = 'MatrixJobLimitError';
	}
}

export class PublishRootTargetLimitError extends UsageError {
	public readonly identifier: string;
	public readonly count: number;
	public readonly limit: number;
	constructor(identifier: string, count: number, limit: number) {
		super(
			`the target ${identifier} may publish ${String(count)} paths to one ` +
				`retention root, but a root accepts at most ${String(limit)}; split ` +
				`its outputs across manifest targets with distinct rootSuffix values`
		);
		this.identifier = identifier;
		this.count = count;
		this.limit = limit;
		this.name = 'PublishRootTargetLimitError';
	}
}

/**
A component target exceeds the atomic `root:set` limit. Do not page this
update: retention requires one all-or-nothing target list. Supporting larger
lists requires generation-aware attachment.
*/
export class ComponentRootTargetLimitError extends UsageError {
	public readonly attribute: string;
	public readonly count: number;
	public readonly limit: number;
	constructor(attribute: string, count: number, limit: number) {
		super(
			`target ${attribute} declares ${String(count)} components, but a ` +
				`retention root accepts at most ${String(limit)} targets in one ` +
				`write; a larger component set needs a retention mechanism built on ` +
				`attach with a generation marker, which cupboard does not yet support`
		);
		this.attribute = attribute;
		this.count = count;
		this.limit = limit;
		this.name = 'ComponentRootTargetLimitError';
	}
}

export { ProbeTimeoutError } from '@cupboard/shared/timeout';

export class CacheAvailabilityQueryError extends CodedError {
	public readonly status: number;
	constructor(status: number) {
		super(`Could not query cache availability: HTTP ${String(status)}`);
		this.status = status;
		this.name = 'CacheAvailabilityQueryError';
	}
}

export class CacheAvailabilityResponseMalformedError extends CodedError {
	public readonly cause: Error;
	constructor(cause: Error) {
		super(
			'the cache availability query returned malformed JSON',
			withCause(cause)
		);
		this.cause = cause;
		this.name = 'CacheAvailabilityResponseMalformedError';
	}
}

export class CacheAvailabilityResponseSchemaError extends CodedError {
	public readonly cause: Error;
	constructor(cause: Error) {
		super(
			'the cache availability query returned an invalid response',
			withCause(cause)
		);
		this.cause = cause;
		this.name = 'CacheAvailabilityResponseSchemaError';
	}
}

export class CacheAvailabilityResponseUnexpectedHashError extends CodedError {
	public readonly storePathHash: string;
	constructor(storePathHash: string) {
		super(
			`the cache availability query returned an unrequested store-path hash: ${storePathHash}`
		);
		this.storePathHash = storePathHash;
		this.name = 'CacheAvailabilityResponseUnexpectedHashError';
	}
}

export class CommandOutputTooLargeError extends CodedError {
	public readonly command: string;
	public readonly maximumBytes: number;
	public readonly observedBytes: number;
	constructor(command: string, maximumBytes: number, observedBytes: number) {
		super(
			`${command} stdout exceeded the ${String(maximumBytes)}-byte capture limit after ${String(observedBytes)} bytes`
		);
		this.command = command;
		this.maximumBytes = maximumBytes;
		this.observedBytes = observedBytes;
		this.name = 'CommandOutputTooLargeError';
	}
}

export class CommandFailedError extends CodedError {
	readonly signal: NodeJS.Signals | undefined;
	public readonly command: string;
	public readonly status: number | null;

	constructor(
		command: string,
		status: number | null,
		options: {
			readonly detail?: string;
			readonly cause?: unknown;
			readonly signal?: NodeJS.Signals;
		} = {}
	) {
		super(
			options.detail === undefined
				? options.signal === undefined
					? `${command} failed with status ${String(status)}`
					: `${command} terminated by ${options.signal}`
				: `${command} could not run: ${options.detail}`,
			withCause(options.cause)
		);
		this.command = command;
		this.status = status;
		this.name = 'CommandFailedError';
		this.signal = options.signal;
	}
}

/**
The background cleanup that the prepare action started did not succeed.
`status` is the exit status that the cleanup reported. It is undefined when
the cleanup reported none. `timeoutMilliseconds` is set when the cleanup had
not reported when the wait ended. `output` is what the cleanup wrote to its
log.
*/
export class DiskCleanupFailedError extends CodedError {
	readonly status: number | undefined;
	readonly timeoutMilliseconds: number | undefined;
	readonly output: string;

	constructor(details: {
		readonly status?: number;
		readonly timeoutMilliseconds?: number;
		readonly output: string;
	}) {
		let outcome = 'reported no exit status';
		let output = 'Its output:';

		if (details.timeoutMilliseconds === undefined) {
			if (details.status !== undefined) {
				outcome = `failed with status ${String(details.status)}`;
			}
		} else {
			outcome = `did not finish within ${String(details.timeoutMilliseconds / 1000)} seconds`;
			output = 'Its output so far:';
		}

		super(
			`The disk cleanup that the prepare action started in the background ${outcome}. ${output}\n${details.output}`
		);
		this.name = 'DiskCleanupFailedError';
		this.status = details.status;
		this.timeoutMilliseconds = details.timeoutMilliseconds;
		this.output = details.output;
	}
}

export interface RemoteCohortBuildFailure {
	readonly target: string;
	readonly kind:
		| 'dependency'
		| 'dependency-protocol'
		| 'target'
		| 'protocol'
		| 'verification';
	readonly outcome: string;
	readonly message: string;
}

export class RemoteCohortBuildFailedError extends CodedError {
	public readonly failures: readonly RemoteCohortBuildFailure[];
	constructor(failures: readonly RemoteCohortBuildFailure[]) {
		super(
			`Remote Nix did not complete every requested build. The action published any valid outputs before failing: ${failures.map((failure) => `${failure.target} (${failure.outcome}: ${failure.message})`).join('; ')}`
		);
		this.failures = failures;
		this.name = 'RemoteCohortBuildFailedError';
	}
}

export class RemoteCohortProtocolError extends CodedError {
	public readonly failures: readonly RemoteCohortBuildFailure[];
	constructor(failures: readonly RemoteCohortBuildFailure[]) {
		super(
			`Remote Nix returned invalid keyed build results: ${failures.map((failure) => `${failure.target} (${failure.outcome}: ${failure.message})`).join('; ')}`
		);
		this.failures = failures;
		this.name = 'RemoteCohortProtocolError';
	}
}

export class RemotePublicationTargetUnresolvedError extends UsageError {
	public readonly installables: readonly string[];
	constructor(installables: readonly string[]) {
		super(
			`Remote publication requires every build target to resolve to a Nix derived path that the remote daemon can build. The plan did not resolve these targets: ${installables.join(', ')}. Re-run planning with evaluable locked outputs or publish from the local store.`
		);
		this.installables = installables;
		this.name = 'RemotePublicationTargetUnresolvedError';
	}
}

export class RemoteBuildOwnerMissingError extends CodedError {
	public readonly target: string;
	constructor(target: string) {
		super(`Remote build result ${target} has no cohort owner.`);
		this.target = target;
		this.name = 'RemoteBuildOwnerMissingError';
	}
}

export class LocalBuildOwnerMissingError extends CodedError {
	public readonly installable: string;
	constructor(installable: string) {
		super(`Local build result ${installable} has no cohort owner.`);
		this.installable = installable;
		this.name = 'LocalBuildOwnerMissingError';
	}
}

export class CohortTargetOwnerMissingError extends CodedError {
	public readonly targetPath: string;
	constructor(targetPath: string) {
		super(`Cohort target path ${targetPath} has no declared root owner.`);
		this.targetPath = targetPath;
		this.name = 'CohortTargetOwnerMissingError';
	}
}

export class ReuseViewRequiredError extends CodedError {
	constructor() {
		super('publish-by-reference paths require a reuse view');
		this.name = 'ReuseViewRequiredError';
	}
}

export class PlannedTargetSourceMissingError extends CodedError {
	public readonly target: string;
	constructor(target: string) {
		super(
			`Planned target ${target} has no matching source installable. Re-run planning so the cohort's evaluated targets remain aligned.`
		);
		this.target = target;
		this.name = 'PlannedTargetSourceMissingError';
	}
}

export class PlannedTargetNotDerivationError extends UsageError {
	public readonly target: string;
	constructor(target: string) {
		super(
			`Planned target ${target} does not refer to a derivation. Re-run planning so every target resolves to a Nix derived path that the remote daemon can build.`
		);
		this.target = target;
		this.name = 'PlannedTargetNotDerivationError';
	}
}

export class RemoteBuildOutputUndeclaredError extends UsageError {
	public readonly installable: string;
	public readonly outputName: string;
	constructor(installable: string, outputName: string) {
		super(
			`Remote build target ${installable} selects output '${outputName}', which its derivation does not declare.`
		);
		this.installable = installable;
		this.outputName = outputName;
		this.name = 'RemoteBuildOutputUndeclaredError';
	}
}

export class RemoteBuildOutputPathUnknownError extends UsageError {
	public readonly installable: string;
	public readonly outputName: string;
	constructor(installable: string, outputName: string) {
		super(
			`Remote build target ${installable} selects output '${outputName}', whose content-addressed path is not known before the build. Publish it from a local store until remote builds can root floating outputs atomically.`
		);
		this.installable = installable;
		this.outputName = outputName;
		this.name = 'RemoteBuildOutputPathUnknownError';
	}
}

export class LocalBuildExpectedPathMissingError extends CodedError {
	public readonly installable: string;
	public readonly expectedPath: string;
	constructor(installable: string, expectedPath: string) {
		super(
			`The local build result for ${installable} omitted its expected output path ${expectedPath}.`
		);
		this.installable = installable;
		this.expectedPath = expectedPath;
		this.name = 'LocalBuildExpectedPathMissingError';
	}
}

export class LocalDependencyBuildFailedError extends CodedError {
	public readonly path: string;
	public readonly installables: readonly string[];
	constructor(path: string, installables: readonly string[]) {
		super(
			`The local store could not realise the required path ${path} from any known producer: ${installables.join(', ')}.`
		);
		this.path = path;
		this.installables = installables;
		this.name = 'LocalDependencyBuildFailedError';
	}
}

export class LocalBuildOutputsMissingError extends CodedError {
	public readonly installable: string;
	constructor(installable: string) {
		super(
			`The local build result for ${installable} contained no output paths.`
		);
		this.installable = installable;
		this.name = 'LocalBuildOutputsMissingError';
	}
}

export class LocalBuildOutputsOutsideCohortError extends CodedError {
	public readonly installable: string;
	public readonly unexpectedPaths: readonly string[];
	constructor(installable: string, unexpectedPaths: readonly string[]) {
		super(
			`The local build result for ${installable} included output paths that the completed cohort build did not produce: ${unexpectedPaths.join(', ')}.`
		);
		this.installable = installable;
		this.unexpectedPaths = unexpectedPaths;
		this.name = 'LocalBuildOutputsOutsideCohortError';
	}
}

export interface CohortEvaluationMismatch {
	readonly installable: string;
	readonly planned: string;
	readonly evaluated: readonly string[];
}

export class CohortEvaluationDriftError extends CodedError {
	public readonly missing: readonly string[];
	public readonly evaluated: readonly string[];
	public readonly mismatches: readonly CohortEvaluationMismatch[];

	constructor(mismatches: readonly CohortEvaluationMismatch[]) {
		super(
			`Cohort installables no longer evaluate to their planned derivations: ${mismatches.map((mismatch) => `${mismatch.installable} planned ${mismatch.planned}, evaluated ${mismatch.evaluated.length === 0 ? 'no derivation' : mismatch.evaluated.join(', ')}`).join('; ')}. Re-run planning against the current locked source.`
		);
		this.mismatches = mismatches;
		this.name = 'CohortEvaluationDriftError';
		this.missing = mismatches.map((mismatch) => mismatch.planned);
		this.evaluated = [
			...new Set(mismatches.flatMap((mismatch) => mismatch.evaluated))
		];
	}
}

export class PlanArchiveConnectionError extends CodedError {
	constructor(cause: unknown) {
		super(
			'The job could not reach the Cupboard token endpoint. Retry the job when connectivity returns.',
			{ cause }
		);
		this.name = 'PlanArchiveConnectionError';
	}
}

export class MissingDerivationTicketError extends CodedError {
	constructor() {
		super(
			'Importing a plan archive requires the derivation-ticket output from the plan job.'
		);
		this.name = 'MissingDerivationTicketError';
	}
}

export class DerivationClosureImportError extends CodedError {
	public readonly archive: string;
	constructor(archive: string, options: { readonly cause: unknown }) {
		super(
			`Could not import the plan job's derivations from ${archive}. Set reuse-plan-derivations to false so that each cohort job evaluates its targets.`,
			withCause(options.cause)
		);
		this.archive = archive;
		this.name = 'DerivationClosureImportError';
	}
}

/**
`nix store verify` refused the plan job's derivation closure. A cohort job
would refuse the same closure, so the plan job exports nothing. The job log
contains the paths that Nix refused.
*/
export class DerivationClosureUntrustedError extends CodedError {
	constructor(options: { readonly cause: unknown }) {
		super(
			"The cohort jobs cannot import the plan job's derivations because Nix refused their closure. Each path must have a content address that produces its store path or a trusted signature, and paths that the flake builds during evaluation have neither. The job log above lists the refused paths. Set reuse-plan-derivations to false so that each cohort job evaluates its targets.",
			withCause(options.cause)
		);
		this.name = 'DerivationClosureUntrustedError';
	}
}

/**
The cupboard binary exited non-zero after reporting the cause. This error
stores the exit status adopted by the action and any result events recorded
before failure. It adds no diagnostic.
*/
export class CupboardReportedError extends CodedError {
	public readonly status: number | null;
	public readonly results: readonly ReporterResultEvent[];
	public readonly wasReported: boolean;
	constructor(
		status: number | null,
		results: readonly ReporterResultEvent[],
		reportedMessage?: string,
		wasReported = false
	) {
		super(reportedMessage ?? `cupboard exited with status ${String(status)}`);
		this.status = status;
		this.results = results;
		this.wasReported = wasReported;
		this.name = 'CupboardReportedError';
	}

	override get exitCode(): number {
		return this.status ?? genericExitCode;
	}
}

export class PushSummaryMissingError extends CodedError {
	public readonly kinds: readonly string[];
	constructor(kinds: readonly string[]) {
		super('the cupboard push finished without recording a summary result');
		this.kinds = kinds;
		this.name = 'PushSummaryMissingError';
	}
}

export class CohortPlanCommandError extends CodedError {
	readonly wasReported: boolean;
	public readonly cohortKey: string;

	constructor(
		cohortKey: string,
		options: { readonly cause: unknown; readonly wasReported?: boolean }
	) {
		super(`Could not plan cohort ${cohortKey}`, { cause: options.cause });
		this.cohortKey = cohortKey;
		this.name = 'CohortPlanCommandError';
		this.wasReported = options.wasReported ?? false;
	}
}

export class CohortPlanResultMissingError extends CodedError {
	public readonly cohortKey: string;
	constructor(cohortKey: string) {
		super(`Cupboard recorded no plan-cohort result for ${cohortKey}`);
		this.cohortKey = cohortKey;
		this.name = 'CohortPlanResultMissingError';
	}
}

/**
`cupboard plan dependencies` exited successfully without reporting its
summary, so the cohort cannot tell whether it kept the build dependencies.
*/
export class DependencyPassResultMissingError extends CodedError {
	constructor() {
		super('Cupboard recorded no plan dependencies result');
		this.name = 'DependencyPassResultMissingError';
	}
}

export class CohortPlanResultInvalidError extends CodedError {
	public readonly cohortKey: string;
	constructor(cohortKey: string, options: { readonly cause: unknown }) {
		super(`Cupboard recorded an invalid plan-cohort result for ${cohortKey}`, {
			cause: options.cause
		});
		this.cohortKey = cohortKey;
		this.name = 'CohortPlanResultInvalidError';
	}
}

/**
The cohort's availability check failed because the unknown-path count
exceeded its ceiling or the measured data would not fit in this store.
`cupboard plan cohort` reports a transient exit code for the first case and
an unavailable-resource exit code for the second. This error preserves that
distinction.
*/
export class CohortPlanRefusedError extends CodedError {
	public readonly cohortKey: string;
	public readonly status: number | null;
	public readonly reason: 'unknown-paths-ceiling' | 'store-capacity';
	constructor(
		cohortKey: string,
		status: number | null,
		reason: 'unknown-paths-ceiling' | 'store-capacity',
		message: string
	) {
		super(message);
		this.cohortKey = cohortKey;
		this.status = status;
		this.reason = reason;
		this.name = 'CohortPlanRefusedError';
	}

	override get exitCode(): number {
		return this.status ?? genericExitCode;
	}
}

export function wasAlreadyReported(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		'wasReported' in error &&
		error.wasReported === true
	);
}

export class PushSummaryResponseError extends CodedError {
	public readonly cause: z.ZodError;
	constructor(cause: z.ZodError) {
		super(
			`Cupboard reported an invalid push summary:\n${z.prettifyError(cause)}`
		);
		this.cause = cause;
		this.name = 'PushSummaryResponseError';
	}
}

export class LegacyPushSummaryError extends CodedError {
	public readonly version: string;
	constructor(version: string) {
		super(
			`cupboard ${version} does not report the per-path retention facts required by require-grace`
		);
		this.version = version;
		this.name = 'LegacyPushSummaryError';
	}
}

/**
A path without a positive grace deadline. `not-present` means the confirm no
longer found the path at the destination. `pending` means the upload has not
yet produced a deadline. If the cache has no configured grace, the
cache-level {@link CacheGraceMissingError} is used instead.
*/
export interface MissingGracePath {
	readonly storePathHash: string;
	readonly storePath?: string;
	readonly reason: 'not-present' | 'pending';
}

const missingGraceRemedies: Record<MissingGracePath['reason'], string> = {
	'not-present':
		'no longer committed at the destination; rebuild or republish the path',
	pending:
		'its deferred upload has not completed; retry once the push completes'
};

export class GraceDeadlineMissingError extends CodedError {
	public readonly paths: readonly MissingGracePath[];
	constructor(paths: readonly MissingGracePath[]) {
		super(
			`${String(paths.length)} path(s) lack a positive grace deadline: ` +
				paths
					.map(
						(path) =>
							`${path.storePath ?? path.storePathHash} (${path.reason}: ${missingGraceRemedies[path.reason]})`
					)
					.join(', ')
		);
		this.paths = paths;
		this.name = 'GraceDeadlineMissingError';
	}
}

export class CacheGraceMissingError extends CodedError {
	public readonly cache: CacheScope;
	constructor(cache: CacheScope) {
		super(
			`${cache.kind === 'default' ? 'The default cache' : `Cache ${cache.name}`} has no configured grace: set it with \`cupboard cache set-grace\` or publish without require-grace`
		);
		this.cache = cache;
		this.name = 'CacheGraceMissingError';
	}
}

/**
The provisioned cache must satisfy the workflow's required read access.
*/
export class ProvisionCacheResultError extends CodedError {
	constructor(message: string) {
		super(message);
		this.name = 'ProvisionCacheResultError';
	}
}

export class ReadCachesInvalidError extends UsageError {
	constructor(reason: string) {
		super(`Invalid read-caches input. ${reason}`);
		this.name = 'ReadCachesInvalidError';
	}
}

export class ReadConfigurationUnavailableError extends CodedError {
	constructor() {
		super(
			'This cache configuration needs a newer cupboard CLI with server-resolved run --github-oidc support. Upgrade cupboard-version or read an existing cache with access-key.'
		);
		this.name = 'ReadConfigurationUnavailableError';
	}
}

export class ReadConfigurationFailedError extends CodedError {
	constructor(status: number | null) {
		super(
			`Could not configure Nix read access: cupboard run exited with status ${String(status)}`
		);
		this.name = 'ReadConfigurationFailedError';
	}
}

/**
The closure check visited more distinct paths than it accepts in one run.
*/
export class ClosureCheckOverCapError extends CodedError {
	public readonly maxPaths: number;
	constructor(maxPaths: number) {
		super(
			`The closure check stopped after ${maxPaths.toLocaleString('en-GB')} store paths. If the targets' closures are this large, publish the targets from several workflows. Otherwise, check the closure record and the caches for paths that do not belong to the targets.`
		);
		this.maxPaths = maxPaths;
		this.name = 'ClosureCheckOverCapError';
	}
}

/**
A root's closure has paths that neither the destination cache nor an upstream
substituter serves, and the run writes permanent roots.
*/
export class ClosureGapsError extends CodedError {
	public readonly gaps: number;
	constructor(gaps: number) {
		super(
			`${gaps.toLocaleString('en-GB')} store paths in the published closures are in no cache. The job log has a warning for each path.`
		);
		this.gaps = gaps;
		this.name = 'ClosureGapsError';
	}
}

/**
The closure record file does not exist, so the check stops before it reads
any cache.
*/
export class ClosureRecordMissingError extends CodedError {
	public readonly file: string;
	constructor(file: string) {
		super(`The closure record ${file} does not exist`);
		this.file = file;
		this.name = 'ClosureRecordMissingError';
	}
}

/**
The narinfos that the check read form a reference cycle between distinct
paths. A valid Nix store has no such cycle, so a cache served a wrong
narinfo.
*/
export class ClosureReferenceCycleError extends CodedError {
	public readonly storePath: string;
	constructor(storePath: string) {
		super(
			`The narinfos that the closure check read form a reference cycle through ${storePath}. Find the cache that serves a wrong narinfo for a path in the cycle.`
		);
		this.storePath = storePath;
		this.name = 'ClosureReferenceCycleError';
	}
}

/**
The closure record does not have the shape that this version of the actions
reads.
*/
export class ClosureRecordInvalidError extends UsageError {
	constructor(cause: unknown) {
		super('The closure record is not valid', { cause });
		this.name = 'ClosureRecordInvalidError';
	}
}
