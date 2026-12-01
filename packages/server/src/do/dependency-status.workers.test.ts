import {
	type CacheScope,
	type StorePathHash
} from '@cupboard/nix-store/scalars';
import {
	type DependencySource,
	dependencySourcesRequiredErrorCode,
	type DependencyStatusEntry,
	type DependencyStatusResponse,
	dependencyStatusResponseSchema
} from '@cupboard/protocol/dependency-status';
import {
	type AuthorizationDetails,
	authorizationDetailsSchema
} from '@cupboard/protocol/grants';
import { reuseViewNameSchema } from '@cupboard/protocol/reuse-views';
import { isoTimestamp } from '@cupboard/protocol/scalars';
import { uploadIdSchema } from '@cupboard/protocol/upload';
import { runInDurableObject } from 'cloudflare:test';
import { eq } from 'drizzle-orm';
import { StatusCodes } from 'http-status-codes';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import * as schema from '../db/schema.ts';
import {
	MetadataCandidateBudgetExceededError,
	ServerHttpError,
	StoredNarInfoRowInvalidError
} from '../errors.ts';
import { r2ObjectKeySchema } from '../http/http.ts';
import {
	authorisedWorkerFetch,
	cacheScopedPath,
	cacheWriteGrants,
	defaultCache,
	fixtureWorkerServer,
	initialiseViaWorker,
	issueWorkerSignedToken,
	namedCache,
	putWorkerTestCache,
	recordTransition,
	resetTestServer,
	resolvedCache,
	syntheticNarHash,
	syntheticStorePathHash,
	uploadMetadata
} from '../test-support.ts';

import { type ServerContext } from './context.ts';
import { DependencyStatusService } from './dependency-status-service.ts';
import {
	pastInstant,
	storePathString
} from './garbage-collection.test-support.ts';
import { noCost } from './operation-cost.test-support.ts';
import {
	type OperationCostRecord,
	withOperationCost
} from './operation-cost.ts';
import { setView } from './reuse-view-read.test-support.ts';

// The fixture creates the caches in this order, and their identities follow
// it. The destination is private, so private caches can supply it.
const destination = namedCache('pr-builds');
const unreadable = namedCache('secrets');
const publicSource = namedCache('releases');
const grantedSource = namedCache('falcon');
const viewedSource = namedCache('vault');
const removedSource = namedCache('archive');
const sourceView = reuseViewNameSchema.parse('vault-view');
const pullRequestView = reuseViewNameSchema.parse('pull-requests');

function declared(...caches: readonly CacheScope[]): DependencySource[] {
	return caches.map((cache) => ({ kind: 'cache', cache }));
}

const everySource = declared(
	unreadable,
	publicSource,
	grantedSource,
	viewedSource,
	removedSource
);

const contentReadOnGrantedSource = {
	type: 'cupboard_cache',
	actions: ['cache:content-read'],
	cache: grantedSource
};
const contentReadOnSourceView = {
	type: 'cupboard_view',
	actions: ['view:content-read'],
	view: sourceView
};

const path = syntheticStorePathHash(1);

// A row of a path with these references has about 920 KB of candidate
// metadata, so the rows of 10 caches exceed the 8 MiB candidate budget.
const manyReferences = Array.from(
	{ length: 20_000 },
	(_, index) => `${syntheticStorePathHash(10_000 + index)}-dependency`
);

type UploadVerdict = 'pending' | 'committing' | 'servable';

interface FixtureRow {
	readonly cache: CacheScope;
	readonly storePathHash: StorePathHash;
	// The seed of the row's NAR hash. By default every row of a path has the
	// NAR hash of the path's first row.
	readonly narHash?: number;
	readonly references?: readonly string[];
	readonly buildInputsVersion?: number;
	readonly upload?: UploadVerdict;
	// The upload has no narinfo row yet, as between the start of its commit
	// and the reservation of its row.
	readonly withoutRow?: boolean;
}

function grantsWith(extra: readonly object[]): AuthorizationDetails {
	return authorizationDetailsSchema.parse([
		...cacheWriteGrants({ roots: [], cache: destination }),
		...extra
	]);
}

const readingGrants = grantsWith([
	contentReadOnGrantedSource,
	contentReadOnSourceView
]);

function insertRow(
	context: ServerContext,
	row: FixtureRow,
	index: number,
	narHash: number
) {
	const cacheId = resolvedCache(context, row.cache).id;
	const createdAt = isoTimestamp(new Date(pastInstant));

	if (row.withoutRow !== true) {
		insertNarInfoRow(context, row, narHash);
	}

	if (row.upload === undefined) {
		return;
	}

	const id = uploadIdSchema.parse(crypto.randomUUID());

	context.db
		.insert(schema.pendingUploads)
		.values({
			id,
			cacheId,
			narHash: syntheticNarHash(index),
			r2Key: r2ObjectKeySchema.parse(`staging/${id}`),
			metadataJson: JSON.stringify(
				uploadMetadata({ fileSize: 1, storePathHash: row.storePathHash })
			),
			createdAt,
			expiresAt: isoTimestamp(new Date('2099-01-01T00:00:00.000Z')),
			verdict: row.upload
		})
		.run();
}

function insertNarInfoRow(
	context: ServerContext,
	row: FixtureRow,
	narHash: number
) {
	context.db
		.insert(schema.narInfos)
		.values({
			cacheId: resolvedCache(context, row.cache).id,
			storePathHash: row.storePathHash,
			storePath: storePathString(row.storePathHash),
			narHash: syntheticNarHash(narHash),
			narSize: 1,
			referencesJson: JSON.stringify(row.references ?? []),
			...(row.buildInputsVersion !== undefined && {
				buildInputsJson: '[]',
				buildInputsVersion: row.buildInputsVersion
			}),
			createdAt: isoTimestamp(new Date(pastInstant))
		})
		.run();
}

async function insertRows(rows: readonly FixtureRow[]): Promise<void> {
	const firstRows = new Map<StorePathHash, number>();

	await runInDurableObject(fixtureWorkerServer(), (instance) => {
		for (const [index, row] of rows.entries()) {
			const firstRow = firstRows.get(row.storePathHash) ?? index;
			firstRows.set(row.storePathHash, firstRow);
			insertRow(instance.context, row, index, row.narHash ?? firstRow);
		}
	});
}

// Marks `scope` removed the way the gated step of a removal does. The
// teardown drain has not yet deleted its rows.
async function markRemoved(scope: CacheScope): Promise<void> {
	await runInDurableObject(fixtureWorkerServer(), (instance) => {
		const cache = resolvedCache(instance.context, scope);

		instance.context.db
			.update(schema.cacheIdentities)
			.set({ deletedAt: isoTimestamp(new Date()) })
			.where(eq(schema.cacheIdentities.id, cache.id))
			.run();
		instance.context.db
			.insert(schema.cacheTeardowns)
			.values({ cacheId: cache.id })
			.run();
	});
}

// The sources that a request declares. Clients that do not send `sources`
// send a request without the field.
type DeclaredSources = readonly DependencySource[] | 'undeclared';

async function requestStatus(
	grants: AuthorizationDetails,
	storePathHashes: readonly StorePathHash[],
	cache: CacheScope = destination,
	sources: DeclaredSources = everySource
): Promise<Response> {
	const token = await issueWorkerSignedToken(grants);

	return authorisedWorkerFetch(
		cacheScopedPath(cache, '/uploads/dependency-status'),
		token,
		{
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				storePathHashes,
				...(sources !== 'undeclared' && { sources })
			})
		}
	);
}

async function status(
	grants: AuthorizationDetails,
	storePathHashes: readonly StorePathHash[],
	cache: CacheScope = destination,
	sources: DeclaredSources = everySource
): Promise<DependencyStatusResponse> {
	const response = await requestStatus(grants, storePathHashes, cache, sources);

	expect(response.status).toBe(StatusCodes.OK);

	return dependencyStatusResponseSchema.parse(await response.json());
}

const validationIssueSchema = z.object({
	code: z.string(),
	path: z.array(z.string()),
	maximum: z.number()
});
const validationRefusalSchema = z.object({
	code: z.string(),
	data: z.object({ issues: z.array(validationIssueSchema) })
});

async function refusal(
	grants: AuthorizationDetails,
	storePathHashes: readonly StorePathHash[],
	sources: DeclaredSources = everySource
): Promise<unknown> {
	const response = await requestStatus(
		grants,
		storePathHashes,
		destination,
		sources
	);
	const body: { code?: unknown; data?: unknown } = await response.json();

	return { status: response.status, code: body.code, data: body.data };
}

function answer(...paths: readonly DependencyStatusEntry[]) {
	return { paths };
}

// The fields of an absent entry whose source is a declared cache.
function sourced(cache: CacheScope): {
	source: CacheScope;
	via: DependencySource;
} {
	return { source: cache, via: { kind: 'cache', cache } };
}

function viewOnly(): DependencySource[] {
	return [{ kind: 'view', view: pullRequestView }];
}

// Asks the service for the status of `storePathHashes` and returns its
// response, or the class and status of the error that refuses the request,
// with the cost of the request alone.
async function measuredStatus(
	storePathHashes: readonly StorePathHash[],
	sources: readonly DependencySource[] = everySource,
	grants: AuthorizationDetails = readingGrants
) {
	return runInDurableObject(fixtureWorkerServer(), async (instance) => {
		let cost: OperationCostRecord | undefined;

		try {
			const response = await withOperationCost(
				'dependency-status',
				() =>
					Promise.resolve(
						new DependencyStatusService(instance.context).status(
							destination,
							storePathHashes,
							grants,
							sources
						)
					),
				(recorded) => {
					cost = recorded;
				}
			);

			return { response, cost };
		} catch (error) {
			if (!(error instanceof ServerHttpError)) {
				throw error;
			}

			return {
				refusal: { type: error.constructor, status: error.status },
				cost
			};
		}
	});
}

describe('dependency status', () => {
	beforeEach(async () => {
		await resetTestServer();
		await recordTransition('cache-identity', 'complete');

		const owner = await initialiseViaWorker();
		await putWorkerTestCache(owner, destination, 'private');
		await putWorkerTestCache(owner, unreadable, 'private');
		await putWorkerTestCache(owner, publicSource, 'public');
		await putWorkerTestCache(owner, grantedSource, 'private');
		await putWorkerTestCache(owner, viewedSource, 'private');
		await putWorkerTestCache(owner, removedSource, 'public');
		await setView(
			[{ kind: 'named', name: viewedSource.name }],
			sourceView,
			'private'
		);
	});

	it.each<{
		state: string;
		rows: readonly FixtureRow[];
		entry: DependencyStatusEntry;
	}>([
		{
			state: 'absent without a row',
			rows: [],
			entry: { storePathHash: path, state: 'absent' }
		},
		{
			state: 'in flight with a pending upload',
			rows: [{ cache: destination, storePathHash: path, upload: 'pending' }],
			entry: { storePathHash: path, state: 'in-flight' }
		},
		{
			state: 'in flight with a committing upload',
			rows: [{ cache: destination, storePathHash: path, upload: 'committing' }],
			entry: { storePathHash: path, state: 'in-flight' }
		},
		{
			state: 'in flight before its committing upload reserves a row',
			rows: [
				{
					cache: destination,
					storePathHash: path,
					upload: 'committing',
					withoutRow: true
				},
				{ cache: publicSource, storePathHash: path }
			],
			entry: { storePathHash: path, state: 'in-flight' }
		},
		{
			state: 'in flight with recorded build inputs',
			rows: [
				{
					cache: destination,
					storePathHash: path,
					buildInputsVersion: 2,
					upload: 'pending'
				}
			],
			entry: { storePathHash: path, state: 'in-flight' }
		},
		{
			state: 'present without recorded build inputs',
			rows: [{ cache: destination, storePathHash: path }],
			entry: { storePathHash: path, state: 'present' }
		},
		{
			state: 'present after its upload became servable',
			rows: [{ cache: destination, storePathHash: path, upload: 'servable' }],
			entry: { storePathHash: path, state: 'present' }
		},
		{
			state: 'recorded with its build-input version',
			rows: [
				{ cache: destination, storePathHash: path, buildInputsVersion: 2 }
			],
			entry: { storePathHash: path, state: 'recorded', buildInputsVersion: 2 }
		}
	])('reports a path $state', async ({ rows, entry }) => {
		await insertRows(rows);

		expect(await status(readingGrants, [path])).toStrictEqual(answer(entry));
	});

	it.each<{
		holder: string;
		rows: readonly FixtureRow[];
		removed?: CacheScope;
		extra: readonly object[];
		entry: DependencyStatusEntry;
	}>([
		{
			holder: 'the destination alone',
			rows: [{ cache: destination, storePathHash: path }],
			extra: [],
			entry: { storePathHash: path, state: 'present' }
		},
		{
			holder: 'a public cache',
			rows: [{ cache: publicSource, storePathHash: path }],
			extra: [],
			entry: { storePathHash: path, state: 'absent', ...sourced(publicSource) }
		},
		{
			holder: 'a private cache that the token can read',
			rows: [{ cache: grantedSource, storePathHash: path }],
			extra: [contentReadOnGrantedSource],
			entry: {
				storePathHash: path,
				state: 'absent',
				...sourced(grantedSource)
			}
		},
		{
			holder: 'a private cache in a reuse view that the token can read',
			rows: [{ cache: viewedSource, storePathHash: path }],
			extra: [contentReadOnSourceView],
			entry: {
				storePathHash: path,
				state: 'absent',
				...sourced(viewedSource)
			}
		},
		{
			holder: 'a private cache that the token cannot read',
			rows: [{ cache: unreadable, storePathHash: path }],
			extra: [contentReadOnGrantedSource, contentReadOnSourceView],
			entry: { storePathHash: path, state: 'absent' }
		},
		{
			holder: 'a private cache in a reuse view that the token cannot read',
			rows: [{ cache: viewedSource, storePathHash: path }],
			extra: [contentReadOnGrantedSource],
			entry: { storePathHash: path, state: 'absent' }
		},
		{
			holder: 'a removed public cache',
			rows: [{ cache: removedSource, storePathHash: path }],
			removed: removedSource,
			extra: [],
			entry: { storePathHash: path, state: 'absent' }
		},
		{
			holder: 'a public cache whose upload of the path is in flight',
			rows: [{ cache: publicSource, storePathHash: path, upload: 'pending' }],
			extra: [],
			entry: { storePathHash: path, state: 'absent' }
		}
	])(
		'offers a source for a path that $holder has',
		async ({ rows, removed, extra, entry }) => {
			await insertRows(rows);
			if (removed !== undefined) {
				await markRemoved(removed);
			}

			expect(await status(grantsWith(extra), [path])).toStrictEqual(
				answer(entry)
			);
		}
	);

	it.each<{
		sources: string;
		order: readonly DependencySource[];
		rows: readonly FixtureRow[];
		source: CacheScope;
	}>([
		{
			sources: 'every readable cache',
			order: everySource,
			rows: [
				{ cache: unreadable, storePathHash: path },
				{ cache: publicSource, storePathHash: path },
				{ cache: grantedSource, storePathHash: path },
				{ cache: viewedSource, storePathHash: path }
			],
			source: publicSource
		},
		{
			sources: 'the readable caches without an upload in flight',
			order: everySource,
			rows: [
				{ cache: unreadable, storePathHash: path },
				{ cache: publicSource, storePathHash: path, upload: 'committing' },
				{ cache: grantedSource, storePathHash: path },
				{ cache: viewedSource, storePathHash: path }
			],
			source: grantedSource
		},
		{
			sources: 'the readable caches declared against identity order',
			order: declared(viewedSource, grantedSource, publicSource),
			rows: [
				{ cache: publicSource, storePathHash: path },
				{ cache: grantedSource, storePathHash: path },
				{ cache: viewedSource, storePathHash: path }
			],
			source: viewedSource
		}
	])(
		'offers the first of $sources in the declared order',
		async ({ order, rows, source }) => {
			await insertRows(rows);

			expect(
				await status(readingGrants, [path], destination, order)
			).toStrictEqual(
				answer({ storePathHash: path, state: 'absent', ...sourced(source) })
			);
		}
	);

	it('offers the newest of 17 public caches when the request declares it', async () => {
		const owner = await initialiseViaWorker();
		const older = Array.from({ length: 16 }, (_, index) =>
			namedCache(`pr-${String(index)}`)
		);
		for (const cache of older) {
			await putWorkerTestCache(owner, cache, 'public');
		}
		const newest = namedCache('pr-merged');
		await putWorkerTestCache(owner, newest, 'public');
		await insertRows([{ cache: newest, storePathHash: path }]);

		expect(
			await status(readingGrants, [path], destination, declared(newest))
		).toStrictEqual(
			answer({ storePathHash: path, state: 'absent', ...sourced(newest) })
		);
	});

	it('never offers a public cache that the request does not declare', async () => {
		const openPullRequest = namedCache('pr-open');
		await putWorkerTestCache(
			await initialiseViaWorker(),
			openPullRequest,
			'public'
		);
		await insertRows([{ cache: openPullRequest, storePathHash: path }]);

		expect(
			await status(readingGrants, [path], destination, declared(publicSource))
		).toStrictEqual(answer({ storePathHash: path, state: 'absent' }));
	});

	it.each<{
		sources: string;
		order: readonly DependencySource[];
		rows: readonly FixtureRow[];
		source: CacheScope;
		via: DependencySource;
	}>([
		{
			sources: 'a declared reuse view',
			order: [{ kind: 'view', view: sourceView }],
			rows: [{ cache: viewedSource, storePathHash: path }],
			source: viewedSource,
			via: { kind: 'view', view: sourceView }
		},
		{
			sources: 'a cache declared directly and through a reuse view',
			order: [{ kind: 'view', view: sourceView }, ...declared(viewedSource)],
			rows: [{ cache: viewedSource, storePathHash: path }],
			source: viewedSource,
			via: { kind: 'view', view: sourceView }
		},
		{
			sources: 'a reuse view that the tenant does not have',
			order: [
				{ kind: 'view', view: reuseViewNameSchema.parse('missing') },
				...declared(publicSource)
			],
			rows: [{ cache: publicSource, storePathHash: path }],
			source: publicSource,
			via: { kind: 'cache', cache: publicSource }
		},
		{
			sources: 'the destination declared before a cache with the path',
			order: declared(destination, publicSource),
			rows: [{ cache: publicSource, storePathHash: path }],
			source: publicSource,
			via: { kind: 'cache', cache: publicSource }
		},
		{
			sources: 'a reuse view that includes the destination',
			order: [{ kind: 'view', view: reuseViewNameSchema.parse('builds') }],
			rows: [{ cache: viewedSource, storePathHash: path }],
			source: viewedSource,
			via: { kind: 'view', view: reuseViewNameSchema.parse('builds') }
		}
	])(
		'offers a source through $sources',
		async ({ order, rows, source, via }) => {
			await setView(
				[
					{ kind: 'named', name: destination.name },
					{ kind: 'named', name: viewedSource.name }
				],
				'builds',
				'private'
			);
			await insertRows(rows);

			expect(
				await status(
					grantsWith([
						contentReadOnSourceView,
						{
							type: 'cupboard_view',
							actions: ['view:content-read'],
							view: 'builds'
						}
					]),
					[path],
					destination,
					order
				)
			).toStrictEqual(
				answer({ storePathHash: path, state: 'absent', source, via })
			);
		}
	);

	it.each<{ difference: string; rows: readonly FixtureRow[] }>([
		{
			difference: 'different NARs',
			rows: [
				{ cache: publicSource, storePathHash: path, narHash: 1 },
				{ cache: grantedSource, storePathHash: path, narHash: 2 }
			]
		},
		{
			difference: 'the same NAR and different references',
			rows: [
				{ cache: publicSource, storePathHash: path },
				{
					cache: grantedSource,
					storePathHash: path,
					references: [`${syntheticStorePathHash(9)}-dependency`]
				}
			]
		}
	])(
		'offers no source when declared caches have $difference for the path',
		async ({ rows }) => {
			await insertRows(rows);

			expect(
				await status(
					readingGrants,
					[path],
					destination,
					declared(publicSource, grantedSource)
				)
			).toStrictEqual(answer({ storePathHash: path, state: 'absent' }));
		}
	);

	it('offers no source through a declared private view that the token cannot read', async () => {
		await insertRows([{ cache: viewedSource, storePathHash: path }]);
		const grants = grantsWith([
			{
				type: 'cupboard_cache',
				actions: ['cache:content-read'],
				cache: viewedSource
			}
		]);

		expect(
			await status(grants, [path], destination, [
				{ kind: 'view', view: sourceView }
			])
		).toStrictEqual(answer({ storePathHash: path, state: 'absent' }));
	});

	it('offers no source when the caches of a declared view disagree with the reference source', async () => {
		await insertRows([
			{ cache: publicSource, storePathHash: path, narHash: 1 },
			{ cache: viewedSource, storePathHash: path, narHash: 2 }
		]);

		expect(
			await status(readingGrants, [path], destination, [
				...declared(publicSource),
				{ kind: 'view', view: sourceView }
			])
		).toStrictEqual(answer({ storePathHash: path, state: 'absent' }));
	});

	it('offers no source to a request that declares no sources', async () => {
		await insertRows([{ cache: publicSource, storePathHash: path }]);

		expect(await status(readingGrants, [path], destination, [])).toStrictEqual(
			answer({ storePathHash: path, state: 'absent' })
		);
	});

	it('refuses a request without declared sources', async () => {
		await insertRows([{ cache: publicSource, storePathHash: path }]);

		expect(await refusal(readingGrants, [path], 'undeclared')).toStrictEqual({
			status: StatusCodes.BAD_REQUEST,
			code: dependencySourcesRequiredErrorCode,
			data: undefined
		});
	});

	it.each<{ destinationState: string; arrange: () => Promise<void> }>([
		{
			destinationState: 'removed',
			arrange: async () => {
				await markRemoved(destination);
			}
		},
		{
			destinationState: 'removed and created again',
			arrange: async () => {
				await markRemoved(destination);
				await putWorkerTestCache(
					await initialiseViaWorker(),
					destination,
					'private'
				);
			}
		}
	])(
		'reports the rows of a $destinationState destination as absent',
		async ({ arrange }) => {
			const recorded = syntheticStorePathHash(2);
			const copied = syntheticStorePathHash(3);
			await insertRows([
				{ cache: destination, storePathHash: path },
				{ cache: destination, storePathHash: recorded, buildInputsVersion: 1 },
				{ cache: destination, storePathHash: copied },
				{ cache: publicSource, storePathHash: copied }
			]);
			await arrange();

			expect(
				await status(readingGrants, [path, recorded, copied])
			).toStrictEqual({
				paths: [
					{ storePathHash: path, state: 'absent' },
					{ storePathHash: recorded, state: 'absent' },
					{ storePathHash: copied, state: 'absent', ...sourced(publicSource) }
				]
			});
		}
	);

	// A path is never offered from a private cache to a public one. A cache
	// that does not exist yet takes the access of the default cache when a
	// write creates it.
	it.each<{
		pair: string;
		target: CacheScope;
		defaultAccess?: 'public' | 'private';
		// Whether the tenant's default cache is removed, so that it has none.
		isDefaultRemoved?: boolean;
		holder: CacheScope;
		source?: CacheScope;
	}>([
		{
			pair: 'a private source and a public destination',
			target: namedCache('pr-public'),
			holder: grantedSource
		},
		{
			pair: 'a private source and a private destination',
			target: destination,
			holder: grantedSource,
			source: grantedSource
		},
		{
			pair: 'a public source and a public destination',
			target: namedCache('pr-public'),
			holder: publicSource,
			source: publicSource
		},
		{
			pair: 'a private source and a new destination in a public tenant',
			target: namedCache('pr-new'),
			defaultAccess: 'public',
			holder: grantedSource
		},
		{
			pair: 'a private source and a new destination in a private tenant',
			target: namedCache('pr-new'),
			defaultAccess: 'private',
			holder: grantedSource,
			source: grantedSource
		},
		{
			pair: 'a private source and a new destination in a tenant without a default cache',
			target: namedCache('pr-new'),
			defaultAccess: 'private',
			isDefaultRemoved: true,
			holder: grantedSource
		},
		{
			pair: 'a private source and a missing default destination',
			target: defaultCache(),
			defaultAccess: 'private',
			isDefaultRemoved: true,
			holder: grantedSource
		}
	])(
		'offers a source for $pair only when access allows it',
		async ({ target, defaultAccess, isDefaultRemoved, holder, source }) => {
			const owner = await initialiseViaWorker();
			await putWorkerTestCache(owner, namedCache('pr-public'), 'public');
			if (defaultAccess !== undefined) {
				await putWorkerTestCache(owner, defaultCache(), defaultAccess);
			}
			if (isDefaultRemoved === true) {
				await markRemoved(defaultCache());
			}
			await insertRows([{ cache: holder, storePathHash: path }]);
			const grants = authorizationDetailsSchema.parse([
				...cacheWriteGrants({ roots: [], cache: target }),
				contentReadOnGrantedSource
			]);

			expect(await status(grants, [path], target)).toStrictEqual(
				answer({
					storePathHash: path,
					state: 'absent',
					...(source !== undefined && sourced(source))
				})
			);
		}
	);

	it('answers a destination that does not exist yet', async () => {
		const newCache = namedCache('pr-new');
		await insertRows([{ cache: publicSource, storePathHash: path }]);

		expect(
			await status(
				cacheWriteGrants({ roots: [], cache: newCache }),
				[path],
				newCache
			)
		).toStrictEqual({
			paths: [
				{ storePathHash: path, state: 'absent', ...sourced(publicSource) }
			]
		});
	});

	it.each([
		{ route: 'a named cache', cache: destination },
		{ route: 'the default cache', cache: defaultCache() }
	])('answers a full page through $route', async ({ cache }) => {
		const page = Array.from({ length: 1024 }, (_, index) =>
			syntheticStorePathHash(index)
		);

		expect(
			await status(cacheWriteGrants({ roots: [], cache }), page, cache)
		).toStrictEqual({
			paths: page.map((storePathHash) => ({ storePathHash, state: 'absent' }))
		});
	});

	it('answers a hash that the request lists twice', async () => {
		const absent = syntheticStorePathHash(2);
		await insertRows([{ cache: destination, storePathHash: path }]);

		expect(await status(readingGrants, [path, absent, path])).toStrictEqual({
			paths: [
				{ storePathHash: path, state: 'present' },
				{ storePathHash: absent, state: 'absent' },
				{ storePathHash: path, state: 'present' }
			]
		});
	});

	it('refuses a page above the limit', async () => {
		const page = Array.from({ length: 1025 }, (_, index) =>
			syntheticStorePathHash(index)
		);

		expect(await refusal(readingGrants, page)).toStrictEqual({
			status: StatusCodes.REQUEST_TOO_LONG,
			code: 'UPLOAD_REQUEST_LIMIT_EXCEEDED',
			data: { maxPaths: 1024 }
		});
	});

	it('refuses a request that declares more than 16 sources', async () => {
		const sources = declared(
			...Array.from({ length: 17 }, (_, index) =>
				namedCache(`pr-${String(index)}`)
			)
		);

		const response = await requestStatus(
			readingGrants,
			[path],
			destination,
			sources
		);
		const body = validationRefusalSchema.parse(await response.json());

		expect({ status: response.status, ...body }).toStrictEqual({
			status: StatusCodes.BAD_REQUEST,
			code: 'BAD_REQUEST',
			data: {
				issues: [{ code: 'too_big', path: ['sources'], maximum: 16 }]
			}
		});
	});

	it.each([
		{
			token: 'only content reads on the destination',
			grants: [
				{
					type: 'cupboard_cache',
					actions: ['cache:content-read'],
					cache: destination
				}
			]
		},
		{
			token: 'negotiation on another cache',
			grants: [
				{
					type: 'cupboard_cache',
					actions: ['upload:negotiate'],
					cache: publicSource
				}
			]
		}
	])('refuses a token with $token', async ({ grants }) => {
		expect(
			await refusal(authorizationDetailsSchema.parse(grants), [path])
		).toStrictEqual({
			status: StatusCodes.FORBIDDEN,
			code: 'FORBIDDEN',
			data: undefined
		});
	});

	// A page of 64 hashes. Every page reads the JSON list of its hashes, 64
	// rows, and the destination's identity. Each row that the destination has
	// costs its primary-key entry, its table row and one entry of the
	// in-flight upload index. An absent page resolves each declared cache by
	// its name, reads the reuse view that the token may read and its members,
	// and reads the JSON lists of the permitted caches and of its absent
	// hashes. For each absent hash it reads one entry of the in-flight upload
	// index, which finds an upload that has not reserved its row yet. It also
	// looks up the hash in each permitted cache. For each cache with a row for
	// the path, it reads the row and probes the in-flight index, so a path that
	// every source has costs a lookup in every source.
	// Uploads of other paths add no reads, because the in-flight check
	// searches the upload index on the cache, the path and the verdict
	// together.
	it.each<{
		page: string;
		rows: (hashes: readonly StorePathHash[]) => FixtureRow[];
		entry: (storePathHash: StorePathHash) => DependencyStatusEntry;
		rowsRead: number;
	}>([
		{
			page: 'paths that no cache has',
			rows: () => [],
			entry: (storePathHash) => ({ storePathHash, state: 'absent' }),
			rowsRead: 407
		},
		{
			page: 'paths that the destination has',
			rows: (hashes) =>
				hashes.map((storePathHash) => ({ cache: destination, storePathHash })),
			entry: (storePathHash) => ({ storePathHash, state: 'present' }),
			rowsRead: 257
		},
		{
			page: 'paths that the destination has beside uploads of other paths',
			rows: (hashes) => [
				...hashes.map((storePathHash) => ({
					cache: destination,
					storePathHash
				})),
				...hashes.map((_, index) => ({
					cache: destination,
					storePathHash: syntheticStorePathHash(1000 + index),
					upload: 'pending' as const
				}))
			],
			entry: (storePathHash) => ({ storePathHash, state: 'present' }),
			rowsRead: 257
		},
		{
			page: 'paths that every source has',
			rows: (hashes) =>
				hashes.flatMap((storePathHash) =>
					[unreadable, publicSource, grantedSource, viewedSource].map(
						(cache) => ({ cache, storePathHash })
					)
				),
			entry: (storePathHash) => ({
				storePathHash,
				state: 'absent',
				...sourced(publicSource)
			}),
			rowsRead: 1174
		}
	])(
		'reads a bounded number of rows and writes none for $page',
		async ({ rows, entry, rowsRead }) => {
			const page = Array.from({ length: 64 }, (_, index) =>
				syntheticStorePathHash(index)
			);
			await insertRows(rows(page));

			expect(await measuredStatus(page)).toStrictEqual({
				response: answer(...page.map((storePathHash) => entry(storePathHash))),
				cost: { ...noCost, rowsRead }
			});
		}
	);

	// The request declares private caches that the token cannot read before a
	// public cache. All of them have every path of the page. The token may not
	// reuse from the private caches, so they never change the answer, and the
	// service never looks up a path in them. Fifteen of them add 45 rows to the
	// request, the reads of their cache identities.
	it.each<{ holders: number; rowsRead: number }>([
		{ holders: 0, rowsRead: 160 },
		{ holders: 15, rowsRead: 205 }
	])(
		'offers the same source beside $holders declared caches that the token cannot read',
		async ({ holders, rowsRead }) => {
			const owner = await initialiseViaWorker();
			const unreadableHolders = Array.from({ length: holders }, (_, index) =>
				namedCache(`held-${String(index)}`)
			);
			for (const holder of unreadableHolders) {
				await putWorkerTestCache(owner, holder, 'private');
			}
			const late = namedCache('late');
			await putWorkerTestCache(owner, late, 'public');
			const page = Array.from({ length: 16 }, (_, index) =>
				syntheticStorePathHash(index)
			);
			await insertRows(
				page.flatMap((storePathHash) =>
					[...unreadableHolders, late].map((cache) => ({
						cache,
						storePathHash
					}))
				)
			);

			expect(
				await measuredStatus(page, declared(...unreadableHolders, late))
			).toStrictEqual({
				response: answer(
					...page.map((storePathHash): DependencyStatusEntry => ({
						storePathHash,
						state: 'absent',
						...sourced(late)
					}))
				),
				cost: { ...noCost, rowsRead }
			});
		}
	);

	// A prefix view includes every pull request cache, and only the first has
	// the paths. The service reads the rows of each path once, through an index
	// that starts with the hash, so the number of rows that the service reads
	// does not grow with the caches of the view.
	it.each([{ caches: 2 }, { caches: 12 }])(
		'reads the same rows through a prefix view of $caches caches',
		async ({ caches }) => {
			const owner = await initialiseViaWorker();
			const pullRequests = Array.from({ length: caches }, (_, index) =>
				namedCache(`pr-${String(index)}`)
			);
			for (const cache of pullRequests) {
				await putWorkerTestCache(owner, cache, 'public');
			}
			await setView(
				[{ kind: 'prefix', prefix: 'pr-' }],
				'pull-requests',
				'public'
			);
			const holder = namedCache('pr-0');
			const page = Array.from({ length: 16 }, (_, index) =>
				syntheticStorePathHash(index)
			);
			await insertRows(
				page.map((storePathHash) => ({ cache: holder, storePathHash }))
			);

			expect(
				await measuredStatus(
					page,
					[
						{
							kind: 'view',
							view: pullRequestView
						}
					],
					cacheWriteGrants({ cache: destination })
				)
			).toStrictEqual({
				response: answer(
					...page.map((storePathHash): DependencyStatusEntry => ({
						storePathHash,
						state: 'absent',
						source: holder,
						via: { kind: 'view', view: pullRequestView }
					}))
				),
				cost: { ...noCost, rowsRead: 148 }
			});
		}
	);

	// Each of the 10 caches has the path with `manyReferences`. The request
	// declares the first `direct` caches directly and reaches the rest through
	// a view. One budget covers both kinds of source.
	it.each([
		{ sources: 'a declared view', direct: 0 },
		{ sources: 'declared caches', direct: 10 },
		{ sources: 'declared caches and a declared view together', direct: 5 }
	])(
		'refuses a page whose candidates in $sources exceed the candidate budget',
		async ({ direct }) => {
			const owner = await initialiseViaWorker();
			const caches = Array.from({ length: 10 }, (_, index) =>
				namedCache(
					index < direct ? `direct-${String(index)}` : `pr-${String(index)}`
				)
			);
			for (const cache of caches) {
				await putWorkerTestCache(owner, cache, 'public');
			}
			await setView(
				[{ kind: 'prefix', prefix: 'pr-' }],
				'pull-requests',
				'public'
			);
			await insertRows(
				caches.map((cache) => ({
					cache,
					storePathHash: path,
					references: manyReferences
				}))
			);

			const sources: DependencySource[] = [
				...declared(...caches.slice(0, direct)),
				{ kind: 'view', view: pullRequestView }
			];

			expect(await refusal(readingGrants, [path], sources)).toStrictEqual({
				status: StatusCodes.REQUEST_TOO_LONG,
				code: 'CANDIDATE_BUDGET_EXCEEDED',
				data: undefined
			});
		}
	);

	// Ten rows with `manyReferences` exceed the candidate budget, so the
	// service refuses the request at its tenth row. The first 10 of the 16
	// caches have the path, and in some cases the other 6 have it too. When
	// the storage cursor returns a row, it has already looked for the next
	// one. With 16 holders it reads the eleventh row. With 10 holders it finds
	// no eleventh row. Through the view it reaches the end of the path's index
	// entries. Through the declared caches it probes each of the other 6
	// caches, which costs more rows than reading the eleventh. A read that did
	// not stop at the tenth row would read all 6 extra rows.
	it.each<{
		sources: string;
		holders: number;
		declare: (caches: readonly CacheScope[]) => DependencySource[];
		rowsRead: number;
	}>([
		{
			sources: 'a declared view',
			holders: 10,
			declare: viewOnly,
			rowsRead: 67
		},
		{
			sources: 'a declared view',
			holders: 16,
			declare: viewOnly,
			rowsRead: 70
		},
		{
			sources: 'declared caches',
			holders: 10,
			declare: (caches) => declared(...caches),
			rowsRead: 111
		},
		{
			sources: 'declared caches',
			holders: 16,
			declare: (caches) => declared(...caches),
			rowsRead: 109
		}
	])(
		'stops reading at the first row over the candidate budget through $sources when $holders caches have the path',
		async ({ holders, declare, rowsRead }) => {
			const owner = await initialiseViaWorker();
			const caches = Array.from({ length: 16 }, (_, index) =>
				namedCache(`pr-${String(index)}`)
			);
			for (const cache of caches) {
				await putWorkerTestCache(owner, cache, 'public');
			}
			await setView(
				[{ kind: 'prefix', prefix: 'pr-' }],
				'pull-requests',
				'public'
			);
			await insertRows(
				caches.slice(0, holders).map((cache) => ({
					cache,
					storePathHash: path,
					references: manyReferences
				}))
			);

			expect(await measuredStatus([path], declare(caches))).toStrictEqual({
				refusal: {
					type: MetadataCandidateBudgetExceededError,
					status: StatusCodes.REQUEST_TOO_LONG
				},
				cost: { ...noCost, rowsRead }
			});
		}
	);

	// The view is private and the destination is public, so the view can
	// supply nothing. Each of its 10 caches has the path with
	// `manyReferences`, more than the candidate budget in all.
	it('refuses a request when a source row is invalid', async () => {
		await insertRows([{ cache: publicSource, storePathHash: path }]);
		await runInDurableObject(fixtureWorkerServer(), (instance) => {
			instance.context.ctx.storage.sql.exec(
				"UPDATE narinfo SET nar_hash = 'not-a-nar-hash' WHERE store_path_hash = ?",
				path
			);
		});

		expect(await measuredStatus([path], declared(publicSource))).toStrictEqual({
			refusal: {
				type: StoredNarInfoRowInvalidError,
				status: StatusCodes.INTERNAL_SERVER_ERROR
			},
			cost: { ...noCost, rowsRead: 22 }
		});
	});

	it('offers a public source to a public destination beside a large private view', async () => {
		const owner = await initialiseViaWorker();
		const publicDestination = namedCache('public-builds');
		await putWorkerTestCache(owner, publicDestination, 'public');
		const hidden = Array.from({ length: 10 }, (_, index) =>
			namedCache(`hidden-${String(index)}`)
		);
		for (const cache of hidden) {
			await putWorkerTestCache(owner, cache, 'private');
		}
		const hiddenView = reuseViewNameSchema.parse('hidden');
		await setView(
			[{ kind: 'prefix', prefix: 'hidden-' }],
			hiddenView,
			'private'
		);
		await insertRows([
			{ cache: publicSource, storePathHash: path },
			...hidden.map((cache) => ({
				cache,
				storePathHash: path,
				references: manyReferences
			}))
		]);
		const grants = authorizationDetailsSchema.parse([
			...cacheWriteGrants({ cache: publicDestination }),
			{
				type: 'cupboard_view',
				actions: ['view:content-read'],
				view: hiddenView
			}
		]);

		expect(
			await status(grants, [path], publicDestination, [
				{ kind: 'view', view: hiddenView },
				...declared(publicSource)
			])
		).toStrictEqual(
			answer({ storePathHash: path, state: 'absent', ...sourced(publicSource) })
		);
	});
});
