import { parseTenantReuseViewUrl } from '@cupboard/nix-store/cache-url';
import {
	type NarInfoOffer,
	offerFromNarInfo
} from '@cupboard/nix-store/narinfo-reader';
import {
	storePathSchema,
	type StorePathString
} from '@cupboard/nix-store/scalars';
import { StorePath } from '@cupboard/nix-store/store-path';
import { canonicalHref } from '@cupboard/nix-store/url';
import {
	cacheMetadataCapability,
	cacheMetadataCapabilityHeader,
	cacheMetadataMaxNarInfoBytes,
	cacheMetadataMaxPaths,
	cacheMetadataMaxRequestBytes,
	cacheMetadataMaxResponseBytes,
	cacheMetadataRequestSchema,
	type CacheMetadataResponse
} from '@cupboard/protocol/cache-metadata';
import {
	candidateBudgetExceededErrorCode,
	narInfoInvalidErrorCode,
	narInfoTooLargeErrorCode,
	readRequestTooLargeErrorCode,
	readScopeChangedErrorCode
} from '@cupboard/protocol/contract';
import { type RandomSource } from '@cupboard/shared/backoff';
import { discardResponseBody } from '@cupboard/shared/cleanup';
import { mapWithConcurrency } from '@cupboard/shared/concurrency';
import { basicAuthHeader, type BasicCredential } from '@cupboard/shared/http';
import { fetchWithProbeRetries, lookupInPages } from '@cupboard/shared/paging';
import { readResponseText } from '@cupboard/shared/response-body';
import { loggedUrl } from '@cupboard/shared/retry';
import { type DeadlineTimer } from '@cupboard/shared/timeout';
import { z } from 'zod';

import {
	ReadRefusalError,
	ReadResponseInvalidError,
	type ReadRpc,
	readRpc,
	type ReuseViewReadRpc,
	reuseViewReadRpc
} from './read-rpc.ts';

const narInfoConcurrency = 6;
const utf8 = new TextEncoder();

function sourceLabel(source: URL): string {
	const safe = new URL(source);
	safe.username = '';
	safe.password = '';
	safe.search = '';
	safe.hash = '';

	return canonicalHref(safe);
}

export interface CachedClosureSource {
	readonly url: URL;
	readonly paths: readonly StorePathString[];
	readonly credential?: BasicCredential;
}

export interface CachedClosureReference {
	readonly storePath: StorePathString;
	readonly narinfo: string;
}

export interface CachedClosureOffer extends NarInfoOffer {
	readonly narinfo: string;
}

export interface CachedClosureProgress {
	readonly mode: 'bulk' | 'legacy';
	readonly checked: number;
	readonly found: number;
}

export interface CachedClosureReaderOptions {
	readonly signal?: AbortSignal | undefined;
	readonly onProgress?: (progress: CachedClosureProgress) => void;
	/**
	The random source for the backoff before a probe is sent again. The
	default is `Math.random`.
	*/
	readonly random?: RandomSource;
	/**
	The timer that arms the deadline of each probe. The default uses
	`setTimeout`.
	*/
	readonly deadlineTimer?: DeadlineTimer;
}

interface SourceOfferOptions {
	readonly signal?: AbortSignal | undefined;
	readonly shouldDiscoverCapability?: boolean;
	readonly random?: RandomSource | undefined;
	readonly deadlineTimer?: DeadlineTimer | undefined;
}

export class CachedClosureSourceUnavailableError extends Error {
	public readonly status: number;
	constructor(storePath: StorePathString, source: URL, status: number) {
		super(
			`The cache at ${sourceLabel(source)} returned HTTP ${String(status)} for ${storePath}`
		);
		this.status = status;
		this.name = 'CachedClosureSourceUnavailableError';
	}
}

// The typed error in a refusal of a metadata page, and the store path that it
// concerns when the server reports one.
interface MetadataRefusalError {
	readonly code: string;
	readonly storePath?: StorePathString;
}

interface MetadataRefusal {
	readonly status: number;
	readonly error?: MetadataRefusalError;
}

function metadataRefusalReason(
	paths: readonly StorePathString[],
	error?: MetadataRefusalError
): string {
	if (error?.code !== narInfoInvalidErrorCode) {
		return `for the metadata page. Requested paths: ${paths.join(', ')}.`;
	}
	if (error.storePath !== undefined) {
		return `because the narinfo for ${error.storePath} is invalid. Ask the cache operator to inspect this path.`;
	}
	return `because a narinfo in the requested metadata page is invalid. Requested paths: ${paths.join(', ')}. Ask the cache operator to inspect these paths.`;
}

export class CachedClosureMetadataUnavailableError extends Error {
	public readonly storePaths: readonly StorePathString[];
	constructor(
		source: URL,
		storePaths: readonly StorePathString[],
		refusal: MetadataRefusal
	) {
		super(
			`The cache at ${sourceLabel(source)} returned HTTP ${String(refusal.status)} ${metadataRefusalReason(storePaths, refusal.error)}`
		);
		this.storePaths = storePaths;
		this.name = 'CachedClosureMetadataUnavailableError';
	}
}

export class CachedClosureSourceInvalidError extends Error {
	constructor(source: URL, reason: string) {
		super(`Cannot read cache at ${sourceLabel(source)}: ${reason}`);
		this.name = 'CachedClosureSourceInvalidError';
	}
}

export class CachedClosureSourceChangedError extends Error {
	constructor(source: URL) {
		super(
			`The cache at ${sourceLabel(source)} changed during runtime closure discovery. Refresh cache availability before retrying.`
		);
		this.name = 'CachedClosureSourceChangedError';
	}
}

export class CachedClosureMetadataBudgetError extends Error {
	constructor(source: URL, storePath: StorePathString) {
		super(
			`The cache at ${sourceLabel(source)} could not read metadata for ${storePath} within its execution budget. Use a narrower reuse view before retrying.`
		);
		this.name = 'CachedClosureMetadataBudgetError';
	}
}

type MetadataSizeErrorCode =
	typeof readRequestTooLargeErrorCode | typeof narInfoTooLargeErrorCode;

export class CachedClosureMetadataTooLargeError extends Error {
	public readonly storePaths: readonly StorePathString[];
	public readonly code: MetadataSizeErrorCode;
	constructor(
		source: URL,
		storePaths: readonly StorePathString[],
		code: MetadataSizeErrorCode
	) {
		const reason =
			code === readRequestTooLargeErrorCode
				? `The request exceeds ${String(cacheMetadataMaxRequestBytes)} bytes. Reduce the number of store paths per metadata page before retrying.`
				: `A narinfo exceeds ${String(cacheMetadataMaxNarInfoBytes)} bytes. Smaller pages cannot resolve an oversized metadata entry. Ask the cache operator to inspect these paths.`;
		super(
			`The cache at ${sourceLabel(source)} rejected metadata for ${storePaths.join(', ')}. ${reason}`
		);
		this.storePaths = storePaths;
		this.code = code;
		this.name = 'CachedClosureMetadataTooLargeError';
	}
}

export class CachedClosureReferenceUnavailableError extends Error {
	constructor(storePath: StorePathString, message: string) {
		super(`The reference ${storePath} could not be substituted: ${message}`);
		this.name = 'CachedClosureReferenceUnavailableError';
	}
}

export class CachedClosureIdentityMismatchError extends Error {
	constructor(storePath: StorePathString, source: URL) {
		super(
			`The path ${storePath} in the selected store differs from the narinfo at ${sourceLabel(source)}`
		);
		this.name = 'CachedClosureIdentityMismatchError';
	}
}

export class CachedClosureLocalStoreRequiredError extends Error {
	constructor() {
		super(
			'Remote closure publication needs a runner-local Nix store session to substitute references'
		);
		this.name = 'CachedClosureLocalStoreRequiredError';
	}
}

export function requireSourceUrl(source: URL): void {
	if (!['http:', 'https:'].includes(source.protocol)) {
		throw new CachedClosureSourceInvalidError(
			source,
			'the URL must use HTTP or HTTPS'
		);
	}

	if (source.username !== '' || source.password !== '') {
		throw new CachedClosureSourceInvalidError(
			source,
			'pass the credential separately from the URL'
		);
	}

	if (source.search !== '' || source.hash !== '') {
		throw new CachedClosureSourceInvalidError(
			source,
			'the URL must not contain a query or fragment'
		);
	}
}

async function sourceOffer(
	source: CachedClosureSource,
	storePath: StorePathString,
	fetcher: typeof fetch,
	options: SourceOfferOptions = {}
): Promise<{ readonly bulk: boolean; readonly offer?: CachedClosureOffer }> {
	const {
		signal,
		shouldDiscoverCapability = false,
		random,
		deadlineTimer
	} = options;
	const url = `${canonicalHref(source.url)}/${StorePath.hash(storePath)}.narinfo`;
	const document = await fetchWithProbeRetries(
		fetcher,
		url,
		{
			headers: {
				accept: 'text/x-nix-narinfo',
				...(source.credential && basicAuthHeader(source.credential))
			},
			...(signal && { signal })
		},
		async (response) => {
			const hasBulkCapability =
				shouldDiscoverCapability &&
				(response.headers.get(cacheMetadataCapabilityHeader) ?? '')
					.split(/[\s,]+/u)
					.includes(cacheMetadataCapability);
			if (hasBulkCapability && (response.ok || response.status === 404)) {
				// This response has no scope version. Read the path through the probe
				// before using its references.
				await discardResponseBody(response);
				return { bulk: true };
			}
			if (response.status === 404) {
				await discardResponseBody(response);
				return { bulk: false };
			}
			if (!response.ok) {
				await discardResponseBody(response);
				throw new CachedClosureSourceUnavailableError(
					storePath,
					source.url,
					response.status
				);
			}

			return {
				bulk: false,
				body: await readResponseText(response, {
					description: `narinfo for ${storePath}`,
					maximumBytes: cacheMetadataMaxNarInfoBytes,
					ignoreBOM: true
				})
			};
		},
		{ random, deadlineTimer }
	);
	return {
		bulk: document.bulk,
		...(document.body !== undefined && {
			offer: parseSourceOffer(source, storePath, document.body)
		})
	};
}

function parseSourceOffer(
	source: CachedClosureSource,
	storePath: StorePathString,
	body: string
): CachedClosureOffer {
	try {
		if (utf8.encode(body).byteLength > cacheMetadataMaxNarInfoBytes) {
			throw new Error('The narinfo exceeds the metadata byte limit');
		}
		return {
			...offerFromNarInfo(
				body,
				storePath,
				new StorePath(storePath).storeDirectory
			),
			narinfo: body
		};
	} catch (error) {
		throw new CachedClosureSourceInvalidError(
			source.url,
			`the narinfo for ${storePath} is invalid: ${String(error)}`
		);
	}
}

// The parts of a refused metadata request that decide the reader's error.
interface MetadataRefusalResponse {
	readonly code: unknown;
	readonly status: number;
	readonly defined: boolean;
	readonly data: unknown;
}

// The typed refusals of a metadata page that include data.
const pathInfoErrorCodes = new Set<unknown>([
	readRequestTooLargeErrorCode,
	narInfoTooLargeErrorCode,
	narInfoInvalidErrorCode
]);

// The data of a typed refusal that concerns one store path.
const refusedStorePathSchema = z.looseObject({
	storePath: storePathSchema.optional()
});

export class CachedClosureReader {
	#mode: 'bulk' | 'legacy' | undefined;
	#scopeVersion: string | undefined;
	readonly #random: RandomSource | undefined;
	readonly #deadlineTimer: DeadlineTimer | undefined;
	readonly #pathInfo: ReadRpc['pathInfo'] | ReuseViewReadRpc['pathInfo'];

	readonly signal: AbortSignal | undefined;
	readonly onProgress: ((progress: CachedClosureProgress) => void) | undefined;
	public readonly source: CachedClosureSource;
	public readonly fetcher: typeof fetch;

	constructor(
		source: CachedClosureSource,
		fetcher: typeof fetch,
		options: CachedClosureReaderOptions = {}
	) {
		this.source = source;
		this.fetcher = fetcher;
		this.signal = options.signal;
		this.onProgress = options.onProgress;
		this.#random = options.random;
		this.#deadlineTimer = options.deadlineTimer;
		const url = new URL(canonicalHref(source.url));
		const rpcOptions = {
			fetcher,
			headers: source.credential && basicAuthHeader(source.credential),
			maximumResponseBytes: cacheMetadataMaxResponseBytes,
			description: `cache metadata from ${sourceLabel(source.url)}`
		};
		this.#pathInfo =
			parseTenantReuseViewUrl(url) === undefined
				? readRpc(url, rpcOptions).pathInfo
				: reuseViewReadRpc(url, rpcOptions).pathInfo;
	}

	async #legacy(
		paths: readonly StorePathString[]
	): Promise<readonly (CachedClosureOffer | undefined)[]> {
		return mapWithConcurrency(paths, narInfoConcurrency, async (storePath) => {
			const result = await sourceOffer(this.source, storePath, this.fetcher, {
				signal: this.signal,
				random: this.#random,
				deadlineTimer: this.#deadlineTimer
			});
			this.onProgress?.({
				mode: 'legacy',
				checked: 1,
				found: result.offer === undefined ? 0 : 1
			});
			return result.offer;
		});
	}

	async #bulkPage(
		paths: readonly StorePathString[],
		signal: AbortSignal
	): Promise<readonly (CachedClosureOffer | undefined)[]> {
		const response = await this.#request(paths, signal);
		// An attempt can answer after its deadline has aborted its signal. Discard
		// that answer.
		signal.throwIfAborted();
		if (
			this.#scopeVersion !== undefined &&
			response.scopeVersion !== this.#scopeVersion
		) {
			throw new CachedClosureSourceChangedError(this.source.url);
		}
		this.#scopeVersion ??= response.scopeVersion;
		if (
			response.entries.some(
				(entry, index) => entry.storePath !== paths[index]
			) ||
			(response.nextIndex === undefined
				? response.entries.length !== paths.length
				: response.nextIndex >= paths.length)
		) {
			throw new CachedClosureSourceInvalidError(
				this.source.url,
				'the metadata response does not match the requested prefix'
			);
		}
		const pageOffers = response.entries.map((entry) =>
			entry.status === 'missing'
				? undefined
				: parseSourceOffer(this.source, entry.storePath, entry.narinfo)
		);
		this.onProgress?.({
			mode: 'bulk',
			checked: pageOffers.length,
			found: pageOffers.filter((offer) => offer !== undefined).length
		});
		return pageOffers;
	}

	async #request(
		paths: readonly StorePathString[],
		signal: AbortSignal
	): Promise<CacheMetadataResponse> {
		const request = cacheMetadataRequestSchema.parse({
			storePaths: paths,
			...(this.#scopeVersion !== undefined && {
				expectedScopeVersion: this.#scopeVersion
			})
		});
		if (
			utf8.encode(JSON.stringify(request)).byteLength >
			cacheMetadataMaxRequestBytes
		) {
			throw new CachedClosureSourceInvalidError(
				this.source.url,
				'the metadata request exceeds the byte limit'
			);
		}
		try {
			return await this.#pathInfo(request, { signal });
		} catch (error) {
			this.signal?.throwIfAborted();
			if (error instanceof ReadResponseInvalidError) {
				throw new CachedClosureSourceInvalidError(
					this.source.url,
					`the metadata response is invalid: ${String(error)}`
				);
			}
			if (!(error instanceof ReadRefusalError)) {
				throw error;
			}
			throw this.#refusal(error, request.storePaths);
		}
	}

	#pathInfoUrl(): string {
		return `${canonicalHref(this.source.url)}/api/v1/path-info`;
	}

	// Converts a refused metadata request to the reader's error for it.
	#refusal(
		error: MetadataRefusalResponse,
		paths: readonly StorePathString[]
	): Error {
		const first = paths[0];
		if (first === undefined) {
			return new CachedClosureSourceInvalidError(
				this.source.url,
				'a metadata request must contain a store path'
			);
		}
		const code: unknown = error.code;
		if (code === readScopeChangedErrorCode || error.status === 409) {
			return new CachedClosureSourceChangedError(this.source.url);
		}
		// Only the contract of a reuse view declares this code, and it has no
		// data, so the code alone decides.
		if (code === candidateBudgetExceededErrorCode) {
			return new CachedClosureMetadataBudgetError(this.source.url, first);
		}
		// The client marks a declared code as undefined when its status or data
		// does not match the contract.
		if (!error.defined && pathInfoErrorCodes.has(code)) {
			return new CachedClosureSourceInvalidError(
				this.source.url,
				'the metadata error response does not match the protocol'
			);
		}
		const storePath = error.defined
			? refusedStorePathSchema.safeParse(error.data).data?.storePath
			: undefined;
		if (storePath !== undefined && !paths.includes(storePath)) {
			return new CachedClosureSourceInvalidError(
				this.source.url,
				'the metadata error response identifies a store path outside the requested page'
			);
		}
		if (
			code === readRequestTooLargeErrorCode ||
			code === narInfoTooLargeErrorCode
		) {
			return new CachedClosureMetadataTooLargeError(
				this.source.url,
				storePath === undefined ? paths : [storePath],
				code
			);
		}
		return new CachedClosureMetadataUnavailableError(this.source.url, paths, {
			status: error.status,
			...(error.defined &&
				typeof code === 'string' && {
					error: { code, ...(storePath !== undefined && { storePath }) }
				})
		});
	}
	async offers(
		paths: readonly StorePathString[]
	): Promise<readonly (CachedClosureOffer | undefined)[]> {
		const first = paths[0];
		if (first === undefined) {
			return [];
		}
		if (this.#mode === undefined) {
			const discovery = await sourceOffer(this.source, first, this.fetcher, {
				signal: this.signal,
				shouldDiscoverCapability: true,
				random: this.#random,
				deadlineTimer: this.#deadlineTimer
			});
			this.#mode = discovery.bulk ? 'bulk' : 'legacy';
			if (!discovery.bulk) {
				this.onProgress?.({
					mode: 'legacy',
					checked: 1,
					found: discovery.offer === undefined ? 0 : 1
				});
				return [discovery.offer, ...(await this.#legacy(paths.slice(1)))];
			}
		}
		if (this.#mode === 'legacy') {
			return this.#legacy(paths);
		}
		return lookupInPages(paths, {
			pageSize: cacheMetadataMaxPaths,
			concurrency: narInfoConcurrency,
			finishFirstPage: this.#scopeVersion === undefined,
			deadline: {
				target: { url: loggedUrl(this.#pathInfoUrl()) },
				replaySafety: 'replay-safe',
				signal: this.signal,
				random: this.#random,
				deadlineTimer: this.#deadlineTimer
			},
			isPageTooLarge: (error) =>
				error instanceof CachedClosureMetadataBudgetError,
			request: (page, signal) => this.#bulkPage(page, signal)
		});
	}
}
