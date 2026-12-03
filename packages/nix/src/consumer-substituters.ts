import { canonicalHref } from '@cupboard/nix-store/url';
import type { RandomSource } from '@cupboard/shared/backoff';
import { discardResponseBody } from '@cupboard/shared/cleanup';
import { retryingFetcher } from '@cupboard/shared/retry';
import { StatusCodes } from 'http-status-codes';

import { substituterBaseUrl } from './substituter.ts';
import { isReachableElsewhere } from './substituter-reach.ts';

/**
What a request for a cache's `nix-cache-info` observed: a success
(`readable`), a refusal with 401 or 403 (`refused`), or another client error
other than 408 and 429, such as 404 (`unusable`), which shows that the URL is
not a binary cache that the request can read. A probe without credentials
that observes `readable` shows that the cache is public.
*/
export type CacheAccess = 'readable' | 'refused' | 'unusable';

/**
Whether `substituter` can be an upstream for consumers outside the tenant: an
HTTP cache on a host that they can reach, with no credentials in its URL, and
not under `tenantUrl`. {@link consumerSubstituters} also requires that the
cache answers without credentials.
*/
export function isConsumerUpstream(
	substituter: string,
	tenantUrl: URL
): boolean {
	const url = URL.parse(substituter);

	if (
		url === null ||
		!isReachableElsewhere(url.href) ||
		url.username !== '' ||
		url.password !== ''
	) {
		return false;
	}

	const tenantPath = withoutTrailingSlashes(tenantUrl.pathname);
	const path = withoutTrailingSlashes(url.pathname);

	return (
		url.origin !== tenantUrl.origin ||
		(path !== tenantPath && !path.startsWith(`${tenantPath}/`))
	);
}

export interface ConsumerSubstitutersOptions {
	/**
	The substituters of the run's Nix configuration.
	*/
	readonly substituters: readonly string[];
	readonly tenantUrl: URL;
	/**
	The cache that the run publishes to.
	*/
	readonly destination: URL;
	/**
	Asks a cache for its `nix-cache-info` without credentials, as
	{@link cacheAccess} does.
	*/
	readonly anonymousAccess: (cache: URL) => Promise<CacheAccess>;
}

/**
The substituters of a run that count as serving a path to consumers of its
destination.
*/
export interface ConsumerSubstituters {
	/**
	The entries of the run's configuration that count, as they are
	configured: the upstreams that {@link isConsumerUpstream} accepts and that
	answer without credentials, and the destination.
	*/
	readonly configured: readonly string[];
}

/**
Selects the substituters that count as serving a path to consumers of the
destination. Consumers read an upstream without credentials, so an upstream
counts when {@link isConsumerUpstream} accepts it and it answers without
credentials. The destination counts too.

When an upstream gives no answer, the function throws
{@link CacheProbeFailedError}. Leaving the upstream out would make a caller
that publishes or repairs each unserved path publish or repair every path that
the upstream serves. A caller that only reports the answer can catch the error
and continue. An upstream that answers with a client error other than 408 and
429, such as 404, is not a binary cache that consumers can use, and does not
count.
*/
export async function consumerSubstituters(
	options: ConsumerSubstitutersOptions
): Promise<ConsumerSubstituters> {
	const destination = canonicalHref(options.destination);
	const configured: string[] = [];

	for (const substituter of options.substituters) {
		const url = URL.parse(substituter);

		if (url === null) {
			continue;
		}

		const isCounted = isConsumerUpstream(substituter, options.tenantUrl)
			? (await options.anonymousAccess(url)) === 'readable'
			: canonicalHref(substituterBaseUrl(url)) === destination;

		if (isCounted) {
			configured.push(substituter);
		}
	}

	return { configured };
}

/**
A cache's `nix-cache-info` gave no usable answer after the probe's retries:
the request failed, or the last status was a server error, a 408, a 429, or
another status that is neither a success nor a client error. `status` is the
last HTTP status, or `undefined` when the request itself failed, with the
error as the cause.
*/
export class CacheProbeFailedError extends Error {
	constructor(
		readonly cache: URL,
		readonly status: number | undefined,
		options?: ErrorOptions
	) {
		super(
			status === undefined
				? `Could not request the nix-cache-info of ${cache.href}`
				: `${cache.href} answered HTTP ${String(status)} for its nix-cache-info`,
			options
		);
		this.name = 'CacheProbeFailedError';
	}
}

/**
Asks a cache for its `nix-cache-info` with the credentials that `fetch`
sends. A network error, a transient status and a 408 are retried with the
transient backoff, as Nix retries them. A success is `readable`, 401 or 403 is
`refused`, and any other client error except 408 and 429 is `unusable`. A
network error, a server error, a 408 and a 429 that remain after the retries
throw {@link CacheProbeFailedError}.
*/
export async function cacheAccess(
	cache: URL,
	options: {
		readonly fetch?: typeof fetch;
		readonly signal?: AbortSignal;
		readonly random?: RandomSource;
	} = {}
): Promise<CacheAccess> {
	const info = substituterBaseUrl(cache);
	info.pathname = `${withoutTrailingSlashes(info.pathname)}/nix-cache-info`;
	const fetcher = retryingFetcher(options.fetch ?? fetch, 'replay-safe', {
		retriesRequestTimeouts: true,
		...(options.random !== undefined && { random: options.random })
	});
	let response: Response;

	try {
		response = await fetcher(info, {
			credentials: 'omit',
			...(options.signal !== undefined && { signal: options.signal })
		});
	} catch (error) {
		options.signal?.throwIfAborted();

		throw new CacheProbeFailedError(cache, undefined, { cause: error });
	}

	await discardResponseBody(response);

	if (response.status === okStatus) {
		return 'readable';
	}

	if (refusalStatuses.has(response.status)) {
		return 'refused';
	}

	if (isDefiniteClientError(response.status)) {
		return 'unusable';
	}

	throw new CacheProbeFailedError(cache, response.status);
}

function isDefiniteClientError(status: number): boolean {
	return (
		status >= badRequestStatus &&
		status < serverErrorStatus &&
		status !== requestTimeoutStatus &&
		status !== rateLimitStatus
	);
}

const okStatus: number = StatusCodes.OK;
const badRequestStatus: number = StatusCodes.BAD_REQUEST;
const requestTimeoutStatus: number = StatusCodes.REQUEST_TIMEOUT;
const rateLimitStatus: number = StatusCodes.TOO_MANY_REQUESTS;
const serverErrorStatus: number = StatusCodes.INTERNAL_SERVER_ERROR;
const refusalStatuses: ReadonlySet<number> = new Set([
	StatusCodes.UNAUTHORIZED,
	StatusCodes.FORBIDDEN
]);

/**
Removes the slashes at the end of a URL path. A loop keeps the cost linear for
a path with many slashes, which a regular expression anchored at the end does
not.
*/
function withoutTrailingSlashes(path: string): string {
	let end = path.length;

	while (end > 0 && path[end - 1] === '/') {
		end -= 1;
	}

	return path.slice(0, end);
}
