import { type StorePathHash } from '@cupboard/nix-store/scalars';
import {
	type CacheAvailabilityResponse,
	cacheAvailabilityResponseSchema
} from '@cupboard/protocol/cache-availability';
import { workersInvocationAllowances } from '@cupboard/protocol/platform';
import { discardResponseBody } from '@cupboard/shared/cleanup';
import { chunk } from '@cupboard/shared/collections';
import { mapWithConcurrency } from '@cupboard/shared/concurrency';
import { type Context } from 'hono';

import { maxOutgoingConnections } from '../do/bulk.ts';
import {
	reuseDistinctNarLimit,
	reuseViewProbeD1CallsPerChunk
} from '../do/reuse-view-lookup-service.ts';
import { subrequestSliceReserve } from '../do/subrequest-slice.ts';
import { recordForwarded } from '../http/fault-response.ts';
import {
	cacheProbeD1CallsPerChunk,
	cacheProbeHeadsPerHash
} from '../read/read.ts';

import { tenantServer } from './durable-object.ts';
import { type WorkerHonoEnv } from './hono-env.ts';
import { withForwardDeadline } from './read-forward.ts';

// The hashes one object request may carry: the subrequests an invocation has,
// less the reserve its slice keeps and the D1 calls the probe makes before its
// heads, divided by the heads one hash costs at worst. Derived, not chosen:
// `subrequest-budget.test.ts` checks each chunk's worst case against the
// ceiling.
function chunkSizeFor(
	allowance: number,
	headsPerHash: number,
	d1CallsPerChunk: number
): number {
	return Math.floor(
		(allowance - subrequestSliceReserve - d1CallsPerChunk) / headsPerHash
	);
}

/**
One narinfo head and one NAR head per hash.
*/
export const cacheAvailabilityChunkSize = cacheAvailabilityChunkSizeFor(
	workersInvocationAllowances.free.subrequests
);

export function cacheAvailabilityChunkSizeFor(allowance: number): number {
	return chunkSizeFor(
		allowance,
		cacheProbeHeadsPerHash,
		cacheProbeD1CallsPerChunk
	);
}

/**
One NAR head per distinct NAR among a hash's copies, at most
`reuseDistinctNarLimit`.
*/
export const reuseViewAvailabilityChunkSize = reuseViewAvailabilityChunkSizeFor(
	workersInvocationAllowances.free.subrequests
);

export function reuseViewAvailabilityChunkSizeFor(allowance: number): number {
	return chunkSizeFor(
		allowance,
		reuseDistinctNarLimit,
		reuseViewProbeD1CallsPerChunk
	);
}

/**
The merged answer for an availability page, or the object's refusal of one
of its chunks.
*/
export type AvailabilityChunksResult =
	| { readonly kind: 'answered'; readonly answer: CacheAvailabilityResponse }
	| { readonly kind: 'refused'; readonly response: Response };

/**
Answers an availability page through the tenant Durable Object a chunk at a
time.

The subrequest ceiling is per invocation, and each request from the Worker
to the object is an invocation with its own allowance. A page whose R2 heads
would exceed one allowance is therefore split into chunks. The object can
answer each chunk within one allowance. The chunks are sent with bounded
concurrency and merged in request order. A chunk that the object refuses
fails the page. The result then contains the refusal, so the caller can pass
its status and retry advice on to the client.

Each chunk includes the headers of the original request, because the object
admits and authorises each chunk of a reuse view's page itself.
*/
export async function answerAvailabilityInChunks(
	context: Context<WorkerHonoEnv>,
	storePathHashes: readonly StorePathHash[],
	chunkSize: number
): Promise<AvailabilityChunksResult> {
	const target = new URL(context.req.url);
	target.pathname = context.get('tenantRest');
	const object = tenantServer(context.env, context.get('tenant'));
	const headers = forwardedHeaders(context.req.raw);

	// Each chunk makes one or two R2 heads for every hash in it.
	const result = await withForwardDeadline(context, 'none', () =>
		mergeAvailabilityChunks(
			(hashes) =>
				object.fetch(target, {
					body: JSON.stringify({ storePathHashes: hashes }),
					headers,
					method: 'POST'
				}),
			storePathHashes,
			chunkSize
		)
	);

	// A merged answer is the Worker's own. A refusal is the object's response,
	// and the object logs its own 5xx responses.
	if (result.kind === 'refused') {
		recordForwarded(context);
	}

	return result;
}

/**
The headers of `request` for a request to the tenant object with a
different body. The body's length is left for the runtime to set.
*/
export function forwardedHeaders(request: Request): Headers {
	const headers = new Headers(request.headers);
	headers.delete('content-length');

	return headers;
}

/**
Sends each chunk of `storePathHashes` through `sendChunk` and merges the
answers. `sendChunk` receives at most `chunkSize` hashes per call. The first
refused chunk becomes the result, and the bodies of the other chunks are
discarded.
*/
export async function mergeAvailabilityChunks(
	sendChunk: (storePathHashes: readonly StorePathHash[]) => Promise<Response>,
	storePathHashes: readonly StorePathHash[],
	chunkSize: number
): Promise<AvailabilityChunksResult> {
	const unique = [...new Set(storePathHashes)];
	const responses = await mapWithConcurrency(
		chunk(unique, chunkSize),
		maxOutgoingConnections,
		sendChunk
	);
	const refused = responses.find((response) => !response.ok);

	if (refused !== undefined) {
		await Promise.all(
			responses
				.filter((response) => response !== refused)
				.map((response) => discardResponseBody(response))
		);

		return { kind: 'refused', response: refused };
	}

	const missing: StorePathHash[] = [];

	for (const response of responses) {
		const answer = cacheAvailabilityResponseSchema.parse(await response.json());
		missing.push(...answer.missingStorePathHashes);
	}

	return { kind: 'answered', answer: { missingStorePathHashes: missing } };
}
