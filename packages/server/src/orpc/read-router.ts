import { type Logger } from '@cupboard/logger';
import { readContract } from '@cupboard/protocol/contract';
import { implement } from '@orpc/server';
import { type Context } from 'hono';

import { subrequestsPerInvocation } from '../policy/subrequests.ts';
import { answerAttestationInfo } from '../routing/attestation-info.ts';
import { answerCacheMetadata } from '../routing/cache-metadata.ts';
import {
	answerAvailabilityInChunks,
	cacheAvailabilityChunkSizeFor
} from '../routing/chunked-availability.ts';
import { type WorkerHonoEnv } from '../routing/hono-env.ts';
import { relayedReadRefusal } from '../routing/relayed-refusal.ts';

import { bridgedError } from './error-bridge.ts';

export interface ReadOrpcContext {
	// The control Worker's context for the request, after admission.
	readonly hono: Context<WorkerHonoEnv>;
	// Admits and authorises the request. Every call returns the same result.
	readonly authorise: () => Promise<unknown>;
	readonly logger: Logger;
	readonly resHeaders?: Headers;
}

const os = implement(readContract)
	.$context<ReadOrpcContext>()
	.use(async ({ context, next }) => {
		try {
			return await next();
		} catch (error) {
			throw bridgedError(context.logger, error, context.resHeaders);
		}
	})
	.use(async ({ context, next }) => {
		await context.authorise();

		return next();
	});

/**
The control Worker's implementation of the read contract for one cache.
*/
export const readRouter = os.router({
	missingPaths: os.missingPaths.handler(async ({ input, context }) => {
		// A deleted cache cannot satisfy an availability request, even while its
		// teardown drain is still removing narinfo objects.
		if (context.hono.get('isCacheDeleted')) {
			return { missingStorePathHashes: [...new Set(input.storePathHashes)] };
		}

		const result = await answerAvailabilityInChunks(
			context.hono,
			input.storePathHashes,
			cacheAvailabilityChunkSizeFor(subrequestsPerInvocation(context.hono.env))
		);

		if (result.kind === 'refused') {
			throw await relayedReadRefusal(result.response);
		}

		return result.answer;
	}),
	pathInfo: os.pathInfo.handler(({ input, context }) =>
		answerCacheMetadata(context.hono, input)
	),
	attestationInfo: os.attestationInfo.handler(({ input, context }) =>
		answerAttestationInfo(context.hono, input)
	)
});
