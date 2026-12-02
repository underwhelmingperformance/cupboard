import { type Logger } from '@cupboard/logger';
import { reuseViewReadContract } from '@cupboard/protocol/contract';
import { type ReuseViewName } from '@cupboard/protocol/reuse-views';
import { implement } from '@orpc/server';

import { type AnyPrincipal } from '../auth/principal.ts';
import {
	type ResolvedReuseView,
	type ReuseViewAdminService
} from '../do/reuse-view-admin-service.ts';
import { type ReuseViewLookupService } from '../do/reuse-view-lookup-service.ts';
import { MetadataScopeChangedError } from '../errors.ts';
import { type FaultOutcome } from '../http/fault-response.ts';
import { cacheMetadataPage } from '../read/metadata-page.ts';

import { bridgedError } from './error-bridge.ts';

/**
The principal of an authorised read of a reuse view, and the view as it was
when the read was authorised. `view` is `undefined` for an unknown view.
*/
export interface ReuseViewReadAuthorisation {
	readonly principal: AnyPrincipal;
	readonly view: ResolvedReuseView | undefined;
}

export interface ReuseViewReadOrpcContext {
	readonly view: ReuseViewName;
	// Admits and authorises the request. Every call returns the same result.
	readonly authorise: () => Promise<ReuseViewReadAuthorisation>;
	// Authorises the request again with a fresh check of its credential.
	readonly reauthorise: () => Promise<ReuseViewReadAuthorisation>;
	readonly reuseViews: ReuseViewAdminService;
	readonly lookup: ReuseViewLookupService;
	readonly logger: Logger;
	readonly resHeaders?: Headers;
	// Receives the FaultOutcome that the error bridge reports for a procedure
	// that fails.
	readonly onFaultOutcome?: (outcome: FaultOutcome) => void;
}

const os = implement(reuseViewReadContract)
	.$context<ReuseViewReadOrpcContext>()
	.use(async ({ context, next }) => {
		try {
			return await next();
		} catch (error) {
			throw bridgedError(context.logger, error, {
				responseHeaders: context.resHeaders,
				onOutcome: context.onFaultOutcome
			});
		}
	})
	.use(async ({ context, next }) => {
		await context.authorise();

		return next();
	});

/**
The tenant object's implementation of the read contract for one reuse view.
An unknown view has no paths, so every requested path is missing.
*/
export const reuseViewReadRouter = os.router({
	missingPaths: os.missingPaths.handler(async ({ input, context }) => {
		const { view } = await context.authorise();

		if (view === undefined) {
			return { missingStorePathHashes: input.storePathHashes };
		}

		return {
			missingStorePathHashes: await context.lookup.missingStorePathHashes(
				context.logger,
				view.name,
				view.access,
				input.storePathHashes
			)
		};
	}),

	pathInfo: os.pathInfo.handler(async ({ input, context }) => {
		const { view } = await context.authorise();
		const version =
			view === undefined
				? 'view:missing'
				: `view:${String(view.revision)}:${view.access}`;

		if (
			input.expectedScopeVersion !== undefined &&
			input.expectedScopeVersion !== version
		) {
			throw new MetadataScopeChangedError();
		}

		if (view === undefined) {
			return cacheMetadataPage(
				version,
				input.storePaths,
				input.storePaths.map((storePath) => ({
					storePath,
					status: 'missing'
				}))
			);
		}

		const batch = await context.lookup.metadata(
			context.logger,
			view.name,
			view.access,
			input.storePaths
		);

		if (
			batch.kind === 'changed' ||
			batch.kind === 'unavailable' ||
			batch.revision !== view.revision
		) {
			throw new MetadataScopeChangedError();
		}

		const page = await cacheMetadataPage(
			version,
			input.storePaths,
			batch.entries
		);
		const current = context.reuseViews.resolve(context.view);

		if (current?.revision !== view.revision || current.access !== view.access) {
			throw new MetadataScopeChangedError();
		}

		// The credential can be revoked while the page is read.
		await context.reauthorise();

		return page;
	})
});
