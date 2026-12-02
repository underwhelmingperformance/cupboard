import { type Logger } from '@cupboard/logger';
import { type RootName, type StorePathHash } from '@cupboard/nix-store/scalars';
import { buildInputsCapability } from '@cupboard/protocol/build-inputs';
import { tenantContract } from '@cupboard/protocol/contract';
import { type VerifyReportInput } from '@cupboard/protocol/reports';
import {
	type GcResponseInput,
	rootRemoveLeftoverTargetsCapability
} from '@cupboard/protocol/retention';
import { publicationCapability } from '@cupboard/protocol/upload';
import {
	type UploadConfirmPresentRequest,
	uploadGraceFactsCapability,
	type UploadNegotiateRequest,
	type UploadPreviewRequest
} from '@cupboard/protocol/upload';
import { implement } from '@orpc/server';

import {
	type Principal,
	principalAuthorityHorizon,
	principalGrants,
	requireAuthenticated
} from '../auth/principal.ts';
import { openAccessKeyCreator } from '../do/access-key-store.ts';
import { BuildInputsCapabilityRequiredError } from '../errors.ts';
import { hasAcceptedCapability } from '../http/capabilities.ts';
import {
	internalOrigin,
	requestOriginSchema,
	verificationBatchSize
} from '../http/http.ts';

import {
	authoriseAttachRoot,
	authorisePublication,
	authoriseRequest
} from './authorise.ts';
import { type TenantOrpcContext, type TenantRpcServices } from './context.ts';
import { bridgedError } from './error-bridge.ts';
import { MaintenanceChange } from './maintenance-change.ts';

// Apply the contract's scope and maintenance metadata centrally. Every
// procedure uses the same error bridge and authentication rules, while admin
// tokens satisfy every tenant scope.
const os = implement(tenantContract)
	.$context<TenantOrpcContext>()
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
	.use(async ({ context, procedure, next }, input) => {
		const principal = await context.authenticate();

		const maintenanceCache = await authoriseRequest(
			principal,
			procedure['~orpc'].meta,
			input,
			{
				pathCache: { scope: context.cache, isAbsent: false },
				publicGrants: context.services.publicGrants,
				pendingCache: context.services.pendingCache,
				accessKeyGrants: context.services.accessKeyGrants
			}
		);

		return next({ context: { principal, maintenanceCache } });
	})
	.use(({ context, procedure, next }) => {
		const { maintenance } = procedure['~orpc'].meta;
		const maintenanceChange = new MaintenanceChange();
		const run = async () => next({ context: { maintenanceChange } });

		if (maintenance === true) {
			return context.services.afterMutation(context.maintenanceCache, run);
		}

		if (maintenance !== 'when-changed') {
			return run();
		}

		return context.services.afterMutation(
			context.maintenanceCache,
			async () => {
				try {
					return await run();
				} catch (error) {
					maintenanceChange.record();
					throw error;
				}
			},
			() => maintenanceChange.isRecorded
		);
	});

export const tenantRouter = os.router({
	policies: {
		list: os.policies.list.handler(({ context }) =>
			context.services.legacyRetention.list()
		),
		remove: os.policies.remove.handler(({ input, context }) =>
			context.services.legacyRetention.remove(input.id)
		),
		graceList: os.policies.graceList.handler(({ context }) =>
			context.services.legacyRetention.graceList()
		),
		graceRemove: os.policies.graceRemove.handler(({ input, context }) =>
			context.services.legacyRetention.graceRemove(input.id)
		)
	},
	caches: {
		defaults: {
			get: os.caches.defaults.get.handler(({ context }) =>
				context.services.cacheAdmin.creationDefaults()
			),
			set: os.caches.defaults.set.handler(({ input, context }) =>
				context.services.cacheAdmin.setCreationDefaults(input)
			)
		},
		list: os.caches.list.handler(({ input, context }) =>
			context.services.cacheAdmin.listCaches(input)
		),
		get: {
			inDefaultCache: os.caches.get.inDefaultCache.handler(({ context }) =>
				context.services.cacheAdmin.getCache(context.cache)
			),
			inNamedCache: os.caches.get.inNamedCache.handler(({ input, context }) =>
				context.services.cacheAdmin.getCache({
					kind: 'named',
					name: input.cacheName
				})
			)
		},
		put: {
			inDefaultCache: os.caches.put.inDefaultCache.handler(
				({ input, context }) =>
					context.services.cacheAdmin.createCache({ kind: 'default' }, input)
			),
			inNamedCache: os.caches.put.inNamedCache.handler(({ input, context }) => {
				const { cacheName, ...configuration } = input;

				return context.services.cacheAdmin.createCache(
					{ kind: 'named', name: cacheName },
					configuration
				);
			})
		},
		update: {
			inDefaultCache: os.caches.update.inDefaultCache.handler(
				({ input, context }) =>
					context.services.cacheAdmin.updateCache({ kind: 'default' }, input)
			),
			inNamedCache: os.caches.update.inNamedCache.handler(
				({ input, context }) => {
					const { cacheName, ...update } = input;

					return context.services.cacheAdmin.updateCache(
						{ kind: 'named', name: cacheName },
						update
					);
				}
			)
		},
		close: os.caches.close.handler(({ input, context }) =>
			context.services.cacheAdmin.closeCache({
				kind: 'named',
				name: input.cacheName
			})
		),
		reopen: os.caches.reopen.handler(({ input, context }) =>
			context.services.cacheAdmin.reopenCache({
				kind: 'named',
				name: input.cacheName
			})
		),
		retirement: os.caches.retirement.handler(({ input, context }) =>
			context.services.cacheAdmin.setRetireWhenEmpty(
				{ kind: 'named', name: input.cacheName },
				input.retireWhenEmpty
			)
		),
		remove: os.caches.remove.handler(({ input, context }) => {
			const origin = requestOriginSchema.parse(
				new URL(context.request.url).origin
			);
			return context.services.cacheAdmin.removeCache(
				input.params.cacheName,
				input.query.force,
				origin
			);
		})
	},
	keys: {
		signing: {
			list: os.keys.signing.list.handler(({ context }) =>
				context.services.signingKeys.keyList()
			),
			rotate: os.keys.signing.rotate.handler(({ context }) =>
				context.services.signingKeys.rotateKey()
			),
			retire: os.keys.signing.retire.handler(({ input, context }) =>
				context.services.signingKeys.retireKey(input.id)
			),
			abort: os.keys.signing.abort.handler(({ input, context }) =>
				context.services.signingKeys.abortKeyRotation(input.id)
			)
		},
		auth: {
			list: os.keys.auth.list.handler(({ context }) =>
				context.services.authKeys.authKeyList()
			),
			rotate: os.keys.auth.rotate.handler(({ context }) =>
				context.services.authKeys.rotateAuthKey()
			),
			retire: os.keys.auth.retire.handler(({ input, context }) =>
				context.services.authKeys.retireAuthKey(input.kid)
			)
		}
	},
	sessions: {
		list: os.sessions.list.handler(({ context }) =>
			context.services.refreshSessions.list()
		),
		revoke: os.sessions.revoke.handler(({ input, context }) =>
			context.services.refreshSessions.revoke(input.id)
		)
	},
	githubWebhooks: {
		deliveries: {
			list: os.githubWebhooks.deliveries.list.handler(({ input, context }) =>
				context.services.githubWebhooks.listDeliveries(input)
			)
		},
		configure: os.githubWebhooks.configure.handler(({ input, context }) =>
			context.services.githubWebhooks.configure(input)
		)
	},
	accessKeys: {
		create: os.accessKeys.create.handler(async ({ input, context }) => {
			const creator = await openAccessKeyCreator(
				requireAuthenticated(context.principal),
				context.services.accessIdentityKeys()
			);

			if (input.kind === 'webhook') {
				return context.services.accessKeys.createWebhook(
					creator,
					principalGrants(context.principal),
					input,
					context.services.webhookKeyStates(context.logger)
				);
			}

			return context.services.accessKeys.create(creator, input);
		}),
		list: os.accessKeys.list.handler(({ input, context }) =>
			context.services.accessKeys.list(
				principalGrants(context.principal),
				context.services.webhookKeyStates(context.logger),
				input
			)
		),
		delete: os.accessKeys.delete.handler(({ input, context }) =>
			context.services.accessKeys.delete(input.id)
		)
	},
	reuseViews: {
		list: os.reuseViews.list.handler(({ context }) =>
			context.services.reuseViews.listViews()
		),
		set: os.reuseViews.set.handler(({ input, context }) =>
			context.services.reuseViews.setView(input.name, {
				access: input.access,
				selectors: input.selectors,
				...(input.priority !== undefined && { priority: input.priority })
			})
		),
		remove: os.reuseViews.remove.handler(({ input, context }) =>
			context.services.reuseViews.removeView(input.name)
		)
	},
	oidcTrust: {
		list: os.oidcTrust.list.handler(({ context }) =>
			context.services.oidcTrust.listRules()
		),
		get: os.oidcTrust.get.handler(({ input, context }) =>
			context.services.oidcTrust.getRule(input.id)
		),
		add: os.oidcTrust.add.handler(({ input, context }) =>
			context.services.oidcTrust.addRule(input)
		),
		extend: os.oidcTrust.extend.handler(({ input, context }) =>
			context.services.oidcTrust.extendRule(input.id, input)
		),
		remove: os.oidcTrust.remove.handler(({ input, context }) =>
			context.services.oidcTrust.removeRule(input.id)
		)
	},
	stats: {
		cache: {
			inDefaultCache: os.stats.cache.inDefaultCache.handler(({ context }) =>
				context.services.stats.stats(context.cache)
			),
			inNamedCache: os.stats.cache.inNamedCache.handler(({ context }) =>
				context.services.stats.stats(context.cache)
			)
		},
		usage: os.stats.usage.handler(({ context }) =>
			context.services.stats.usage()
		)
	},
	check: {
		sharedAccess: os.check.sharedAccess.handler(({ input, context }) =>
			context.services.integrityCheck.sharedAccess(input.cursor)
		),
		run: os.check.run.handler(({ input, context }) =>
			context.services.integrityCheck.check(input.deep, {
				cache: input.cursorCache,
				storePathHash: input.cursor
			})
		)
	},
	roots: {
		list: {
			inDefaultCache: os.roots.list.inDefaultCache.handler(
				({ input, context }) => listRoots(context, input)
			),
			inNamedCache: os.roots.list.inNamedCache.handler(({ input, context }) =>
				listRoots(context, input)
			)
		},
		targets: {
			inDefaultCache: os.roots.targets.inDefaultCache.handler(
				({ input, context }) => rootTargets(context, input.name, input)
			),
			inNamedCache: os.roots.targets.inNamedCache.handler(
				({ input, context }) => rootTargets(context, input.name, input)
			)
		},
		set: {
			inDefaultCache: os.roots.set.inDefaultCache.handler(
				({ input, context }) =>
					context.services.roots.setRoot(
						context.cache,
						input.name,
						{ targets: input.targets, retention: input.retention },
						input.pushId
					)
			),
			inNamedCache: os.roots.set.inNamedCache.handler(({ input, context }) =>
				context.services.roots.setRoot(
					context.cache,
					input.name,
					{ targets: input.targets, retention: input.retention },
					input.pushId
				)
			)
		},
		ensure: {
			inDefaultCache: os.roots.ensure.inDefaultCache.handler(
				({ input, context }) =>
					context.services.roots.ensureRoot(
						context.cache,
						input.name,
						{ targets: input.targets, retention: input.retention },
						input.pushId
					)
			),
			inNamedCache: os.roots.ensure.inNamedCache.handler(({ input, context }) =>
				context.services.roots.ensureRoot(
					context.cache,
					input.name,
					{ targets: input.targets, retention: input.retention },
					input.pushId
				)
			)
		},
		batch: {
			inDefaultCache: os.roots.batch.inDefaultCache.handler(
				({ input, context }) =>
					context.services.roots.applyRoots(
						context.cache,
						{ roots: input.roots },
						input.pushId
					)
			),
			inNamedCache: os.roots.batch.inNamedCache.handler(({ input, context }) =>
				context.services.roots.applyRoots(
					context.cache,
					{ roots: input.roots },
					input.pushId
				)
			)
		},
		remove: {
			inDefaultCache: os.roots.remove.inDefaultCache.handler(
				({ input, context }) =>
					context.services.roots.removeRoot(
						context.cache,
						input.name,
						hasAcceptedCapability(
							context.request,
							rootRemoveLeftoverTargetsCapability
						)
					)
			),
			inNamedCache: os.roots.remove.inNamedCache.handler(({ input, context }) =>
				context.services.roots.removeRoot(
					context.cache,
					input.name,
					hasAcceptedCapability(
						context.request,
						rootRemoveLeftoverTargetsCapability
					)
				)
			)
		}
	},
	paths: {
		remove: {
			inDefaultCache: os.paths.remove.inDefaultCache.handler(
				({ input, context }) => removeStorePath(context, input.hash)
			),
			inNamedCache: os.paths.remove.inNamedCache.handler(({ input, context }) =>
				removeStorePath(context, input.hash)
			)
		}
	},
	gc: {
		runAll: os.gc.runAll.handler(({ context }) =>
			collectGarbage(context.logger, context.request, context.services, {
				scope: 'tenant'
			})
		),
		runCache: os.gc.runCache.handler(({ context }) =>
			collectGarbageForCache(context)
		)
	},
	verify: {
		run: os.verify.run.handler(({ input, context }) =>
			runVerify(context.logger, context.request, context.services, input.limit)
		)
	},
	buildInputs: {
		record: {
			inDefaultCache: os.buildInputs.record.inDefaultCache.handler(
				({ input, context }) =>
					context.services.buildInputs.record(context.cache, input)
			),
			inNamedCache: os.buildInputs.record.inNamedCache.handler(
				({ input, context }) =>
					context.services.buildInputs.record(context.cache, {
						entries: input.entries
					})
			)
		},
		read: {
			inDefaultCache: os.buildInputs.read.inDefaultCache.handler(
				({ input, context }) =>
					context.services.buildInputs.read(context.cache, input.hash)
			),
			inNamedCache: os.buildInputs.read.inNamedCache.handler(
				({ input, context }) =>
					context.services.buildInputs.read(context.cache, input.hash)
			)
		},
		clear: {
			inDefaultCache: os.buildInputs.clear.inDefaultCache.handler(
				({ input, context }) =>
					context.services.buildInputs.clear(
						context.cache,
						input.storePathHashes,
						() => {
							context.maintenanceChange.record();
						}
					)
			),
			inNamedCache: os.buildInputs.clear.inNamedCache.handler(
				({ input, context }) =>
					context.services.buildInputs.clear(
						context.cache,
						input.storePathHashes,
						() => {
							context.maintenanceChange.record();
						}
					)
			)
		}
	},
	uploads: {
		plan: {
			inDefaultCache: os.uploads.plan.inDefaultCache.handler(
				({ input, context }) => planUpload(context, input)
			),
			inNamedCache: os.uploads.plan.inNamedCache.handler(({ input, context }) =>
				planUpload(context, input)
			)
		},
		credential: {
			inDefaultCache: os.uploads.credential.inDefaultCache.handler(
				({ input, context }) =>
					context.services.uploads.issuePushCredential(
						principalAuthorityHorizon(
							requireAuthenticated(context.principal),
							new Date()
						),
						input.pushId,
						hasAcceptedCapability(context.request, publicationCapability)
					)
			),
			inNamedCache: os.uploads.credential.inNamedCache.handler(
				({ input, context }) =>
					context.services.uploads.issuePushCredential(
						principalAuthorityHorizon(
							requireAuthenticated(context.principal),
							new Date()
						),
						input.pushId,
						hasAcceptedCapability(context.request, publicationCapability)
					)
			)
		},
		negotiate: {
			inDefaultCache: os.uploads.negotiate.inDefaultCache.handler(
				({ input, context }) => negotiateUpload(context, input)
			),
			inNamedCache: os.uploads.negotiate.inNamedCache.handler(
				({ input, context }) => negotiateUpload(context, input)
			)
		},
		preview: {
			inDefaultCache: os.uploads.preview.inDefaultCache.handler(
				({ input, context }) => previewUpload(context, input.paths)
			),
			inNamedCache: os.uploads.preview.inNamedCache.handler(
				({ input, context }) => previewUpload(context, input.paths)
			)
		},
		confirmPresent: {
			inDefaultCache: os.uploads.confirmPresent.inDefaultCache.handler(
				({ input, context }) => confirmPresent(context, input)
			),
			inNamedCache: os.uploads.confirmPresent.inNamedCache.handler(
				({ input, context }) => confirmPresent(context, input)
			)
		},
		confirm: {
			inDefaultCache: os.uploads.confirm.inDefaultCache.handler(
				({ input, context }) =>
					context.services.uploads.confirmPaths(
						context.cache,
						input.storePathHashes
					)
			),
			inNamedCache: os.uploads.confirm.inNamedCache.handler(
				({ input, context }) =>
					context.services.uploads.confirmPaths(
						context.cache,
						input.storePathHashes
					)
			)
		},
		dependencyStatus: {
			inDefaultCache: os.uploads.dependencyStatus.inDefaultCache.handler(
				({ input, context }) =>
					context.services.dependencyStatus.status(
						context.cache,
						input.storePathHashes,
						principalGrants(context.principal),
						input.sources
					)
			),
			inNamedCache: os.uploads.dependencyStatus.inNamedCache.handler(
				({ input, context }) =>
					context.services.dependencyStatus.status(
						context.cache,
						input.storePathHashes,
						principalGrants(context.principal),
						input.sources
					)
			)
		},
		status: os.uploads.status.handler(({ input, context }) =>
			context.services.uploads.uploadStatus(input.id)
		)
	},
	attestations: {
		negotiateBundles: {
			inDefaultCache: os.attestations.negotiateBundles.inDefaultCache.handler(
				({ input, context }) =>
					context.services.attestations.negotiateBundles(context.cache, {
						pushId: input.pushId,
						bundles: input.bundles
					})
			),
			inNamedCache: os.attestations.negotiateBundles.inNamedCache.handler(
				({ input, context }) =>
					context.services.attestations.negotiateBundles(context.cache, {
						pushId: input.pushId,
						bundles: input.bundles
					})
			)
		},
		attachPaths: {
			inDefaultCache: os.attestations.attachPaths.inDefaultCache.handler(
				({ input, context }) =>
					context.services.attestations.attachPaths(
						context.cache,
						input.id,
						input.storePathHashes
					)
			),
			inNamedCache: os.attestations.attachPaths.inNamedCache.handler(
				({ input, context }) =>
					context.services.attestations.attachPaths(
						context.cache,
						input.id,
						input.storePathHashes
					)
			)
		},
		negotiate: {
			inDefaultCache: os.attestations.negotiate.inDefaultCache.handler(
				({ input, context }) =>
					context.services.attestations.negotiate(context.cache, {
						pushId: input.pushId,
						bundles: input.bundles
					})
			),
			inNamedCache: os.attestations.negotiate.inNamedCache.handler(
				({ input, context }) =>
					context.services.attestations.negotiate(context.cache, {
						pushId: input.pushId,
						bundles: input.bundles
					})
			)
		},
		attach: {
			inDefaultCache: os.attestations.attach.inDefaultCache.handler(
				({ input, context }) =>
					context.services.attestations.attach(context.cache, input.id)
			),
			inNamedCache: os.attestations.attach.inNamedCache.handler(
				({ input, context }) =>
					context.services.attestations.attach(context.cache, input.id)
			)
		}
	}
});

interface ListPageQuery {
	readonly cursor?: string;
	readonly limit?: number;
}

function pageOptions(query: ListPageQuery): {
	cursor?: string;
	limit?: number;
} {
	return {
		...(query.cursor !== undefined && { cursor: query.cursor }),
		...(query.limit !== undefined && { limit: query.limit })
	};
}

function listRoots(context: TenantOrpcContext, query: ListPageQuery) {
	return context.services.roots.listRoots(context.cache, pageOptions(query));
}

function rootTargets(
	context: TenantOrpcContext,
	name: RootName,
	query: ListPageQuery
) {
	return context.services.roots.rootTargets(
		context.cache,
		name,
		pageOptions(query)
	);
}

function removeStorePath(context: TenantOrpcContext, hash: StorePathHash) {
	const origin = requestOriginSchema.parse(new URL(context.request.url).origin);

	return context.services.deletionQueue.deleteStorePath(
		context.cache,
		hash,
		origin
	);
}

// A client sends build inputs only on a request that accepts `build-inputs-v1`,
// which gives the request the body limit and the paging that build inputs need.
function refuseUnacceptedBuildInputs(
	request: Request,
	paths: readonly { readonly buildInputs?: unknown }[]
): void {
	if (
		!hasAcceptedCapability(request, buildInputsCapability) &&
		paths.some((path) => path.buildInputs !== undefined)
	) {
		throw new BuildInputsCapabilityRequiredError();
	}
}

function planUpload(
	context: TenantOrpcContext & { readonly principal: Principal },
	input: UploadNegotiateRequest
) {
	refuseUnacceptedBuildInputs(context.request, input.paths);
	if (input.attachRoot !== undefined) {
		authoriseAttachRoot(
			context.principal,
			context.cache,
			input.attachRoot.name
		);
	}
	return context.services.uploads.plan(
		context.cache,
		input,
		principalGrants(context.principal)
	);
}

function negotiateUpload(
	context: TenantOrpcContext & { readonly principal: Principal },
	input: UploadNegotiateRequest
) {
	refuseUnacceptedBuildInputs(context.request, input.paths);
	if (input.attachRoot !== undefined) {
		authoriseAttachRoot(
			context.principal,
			context.cache,
			input.attachRoot.name
		);
	}

	const origin = requestOriginSchema.parse(new URL(context.request.url).origin);

	return context.services.uploads.negotiate(
		context.cache,
		{
			pushId: input.pushId,
			paths: input.paths,
			...(input.attachRoot !== undefined && { attachRoot: input.attachRoot })
		},
		origin,
		context.services.takeNegotiateHints(context.request),
		hasAcceptedCapability(context.request, uploadGraceFactsCapability),
		principalGrants(context.principal)
	);
}

function confirmPresent(
	context: TenantOrpcContext & {
		readonly principal: Principal;
		readonly maintenanceChange: MaintenanceChange;
	},
	input: UploadConfirmPresentRequest
) {
	authorisePublication(context.principal, context.cache);
	if (input.attachRoot !== undefined) {
		authoriseAttachRoot(
			context.principal,
			context.cache,
			input.attachRoot.name
		);
	}

	return context.services.confirmation.confirmPresent(
		context.cache,
		input,
		() => {
			context.maintenanceChange.record();
		}
	);
}

function previewUpload(
	context: TenantOrpcContext & { readonly principal: Principal },
	paths: UploadPreviewRequest['paths']
) {
	refuseUnacceptedBuildInputs(context.request, paths);
	return context.services.uploads.preview(
		context.cache,
		{ paths },
		context.services.takeNegotiateHints(context.request),
		hasAcceptedCapability(context.request, uploadGraceFactsCapability),
		principalGrants(context.principal)
	);
}

async function collectGarbageForCache(
	context: TenantOrpcContext
): Promise<GcResponseInput> {
	const cache = context.services.cacheAdmin.resolveCache(context.cache);

	if (cache === undefined) {
		return {
			ok: true,
			pendingUploadsDeleted: 0,
			pendingAttestationsDeleted: 0,
			rootsExpired: 0,
			pathsCollected: 0,
			narInfosDeleted: 0,
			orphanStagingDeleted: 0
		};
	}

	return collectGarbage(context.logger, context.request, context.services, {
		scope: 'cache',
		cache
	});
}

// Interactive GC purges this colo's edge cache via the caller's public
// origin. The cron pass arrives on the internal origin and cannot know the
// public URL, so it skips purging and relies on the narinfo TTL and the
// orphan-blob grace window instead.
async function collectGarbage(
	logger: Logger,
	request: Request,
	services: TenantRpcServices,
	target: Parameters<TenantRpcServices['runGarbageCollection']>[1]
): Promise<GcResponseInput> {
	const origin = requestOriginSchema.parse(new URL(request.url).origin);
	const purgeOrigin = origin === internalOrigin ? undefined : origin;
	const outcome = await services.runGarbageCollection(
		logger,
		target,
		purgeOrigin
	);

	return {
		ok: true,
		pendingUploadsDeleted: outcome.pendingUploadsDeleted,
		pendingAttestationsDeleted: outcome.pendingAttestationsDeleted,
		rootsExpired: outcome.rootsExpired,
		pathsCollected: outcome.pathsCollected,
		narInfosDeleted: outcome.narInfosDeleted,
		orphanStagingDeleted: outcome.orphanStagingDeleted
	};
}

// One interactive verification pass. Like `collectGarbage`, an interactive run
// purges this colo's edge cache via the caller's public origin while the cron's
// internal origin skips it. The requested limit is clamped to the server's
// batch ceiling.
async function runVerify(
	logger: Logger,
	request: Request,
	services: TenantRpcServices,
	limit: number | undefined
): Promise<VerifyReportInput> {
	const origin = requestOriginSchema.parse(new URL(request.url).origin);
	const purgeOrigin = origin === internalOrigin ? undefined : origin;
	const batch = Math.min(limit ?? verificationBatchSize, verificationBatchSize);

	return services.runVerification(logger, purgeOrigin, batch);
}
