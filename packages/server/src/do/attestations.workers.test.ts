import { rootLogger } from '@cupboard/logger';
import { startCapture } from '@cupboard/logger/testing';
import {
	type CacheAccessMode,
	type CacheScope,
	isSameCacheScope,
	narInfoGenerationSchema,
	predicateTypeSchema,
	type Sha256HexDigest,
	sha256HexDigestSchema,
	storePathHashSchema,
	storePathSchema,
	tenantIdSchema
} from '@cupboard/nix-store/scalars';
import { byCodeUnit } from '@cupboard/nix-store/store-path';
import {
	attestationAttachResponseSchema,
	type AttestationDecision,
	attestationDecisionSchema,
	attestationInfoResponseSchema,
	attestationListSchema,
	attestationNegotiateMaxBundles,
	attestationNegotiateResponseSchema,
	attestationUploadDecisionSchema
} from '@cupboard/protocol/attestations';
import { buildOriginPredicateType } from '@cupboard/protocol/build-origin';
import {
	subrequestSafetyReserve,
	workersInvocationAllowances
} from '@cupboard/protocol/platform';
import { isoTimestamp } from '@cupboard/protocol/scalars';
import {
	uploadDecisionSchema,
	uploadNegotiateResponseSchema
} from '@cupboard/protocol/upload';
import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { and, desc, eq, sql } from 'drizzle-orm';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { StatusCodes } from 'http-status-codes';
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi
} from 'vitest';
import { z } from 'zod';

import {
	deliverAlarms,
	ignoreAlarmDeliveries
} from '../alarm-fence.test-support.ts';
import { sha256HexBytes } from '../crypto/crypto.ts';
import { authorisedByPathGeneration } from '../db/cache-generation.ts';
import * as d1Schema from '../db/d1-schema.ts';
import * as schema from '../db/schema.ts';
import {
	AttestationInheritanceSourceChangedError,
	AttestationPathNotFoundError,
	SharedFactsUnavailableError,
	SubrequestSliceExceededError,
	TenantWritesStoppedError
} from '../errors.ts';
import {
	attestationListObjectKey,
	attestationStagingObjectKey,
	casObjectKey,
	internalOrigin,
	type R2ObjectKey
} from '../http/http.ts';
import { runReaperDemote } from '../routing/scheduled.ts';
import { fixtureTenant } from '../routing/tenant-routing.test-support.ts';
import {
	asOneInvocation,
	attestationReferenceRows,
	authorisedWorkerFetch,
	cacheScopedPath,
	cacheWriteGrants,
	casObjectRows,
	casObjectVersionChanges,
	commitSessionFromResponse,
	commitUploadViaWorker,
	currentCasObjectKey,
	currentNarObjectKey,
	drivenDirectly,
	fakeD1Database,
	fileAttestationReference,
	fixtureReaderAuthorization,
	fixtureWorkerServer,
	flakyD1,
	handlerFetch,
	hexBytes,
	initialiseViaWorker,
	interleaveBeforeInsert,
	issueTokenForTenant,
	loggedAtWarning,
	markPathsAttested,
	md5Etag,
	namedCache,
	narDigestHex,
	pendingAttestationRows,
	provisionFixtureReader,
	provisionFixtureTenant,
	provisionNamedTenant,
	putNarBytes,
	putWorkerTestCache,
	readFetch,
	recordTransition,
	resetTestServer,
	resolvedCache,
	restartTestServers,
	sigstoreBundleBytes,
	storedObjectVersion,
	tenantBlobRows,
	tenantCasBlobRows,
	tenantUsageRow,
	testPushId,
	testPushIdFor,
	testServerFor,
	underOneUnitOfWork,
	uploadMetadata,
	uploadPathNegotiation,
	verifiableNar
} from '../test-support.ts';
import { CupboardServer as TestCupboardServer } from '../test-worker.ts';

import { type MaintenanceProgress } from './alarm.ts';
import { AttestationCasService } from './attestation-cas-service.ts';
import {
	AttestationsService,
	inheritanceListSubrequests,
	inheritanceLookupSubrequests,
	inheritedBundleSubrequests
} from './attestations-service.ts';
import { fencedCasObjectDeletion } from './blob-reaper-service.ts';
import { chunk, maxBoundParameters } from './bulk.ts';
import { CacheRegistrationService } from './cache-registration-service.ts';
import { ServerContext } from './context.ts';
import { DeletionQueueService } from './deletion-queue-service.ts';
import { jsonRowList } from './json-list.ts';
import { NarInfoObjectsService } from './narinfo-objects-service.ts';
import { noCost } from './operation-cost.test-support.ts';
import {
	type OperationCostRecord,
	withOperationCost
} from './operation-cost.ts';
import {
	PathReadAuthorityService,
	pathReadDemotionPendingKey
} from './path-read-authority-service.ts';
import {
	attestedSourceQueries,
	InheritanceCursor,
	ProtectedInheritanceService
} from './protected-inheritance-service.ts';
import { rowsRemaining, withRowBudget } from './row-budget.ts';
import {
	CupboardServer,
	gcContinuationKey,
	maintenancePassCursorKey
} from './server.ts';
import {
	subrequestsAvailable,
	subrequestSliceReserve,
	withSubrequestSlice
} from './subrequest-slice.ts';
import { UploadStateService } from './upload-state-service.ts';
import { WorkSequenceService } from './work-sequence-service.ts';

const predicateType = 'https://slsa.dev/provenance/v1';
const defaultCacheScope: CacheScope = { kind: 'default' };
const inheritanceCursorWrite =
	'update "attestation_inheritance" set "source_end_cache_id"';

// Pays for the clock read, one source page, one bundle and the list update. The
// drain then has too few subrequests left to read another source.
const oneBundlePassSubrequests =
	1 +
	inheritanceLookupSubrequests +
	inheritedBundleSubrequests +
	inheritanceListSubrequests;

function casHeadCount(calls: readonly (readonly [string])[]): number {
	return calls.filter(([key]) => key.startsWith('cas/')).length;
}

async function casIncarnation(digest: Sha256HexDigest): Promise<number> {
	const row = await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
		.select({ incarnation: d1Schema.casObject.incarnation })
		.from(d1Schema.casObject)
		.where(eq(d1Schema.casObject.digest, digest))
		.get();

	if (row === undefined) {
		throw new TypeError(`No cas_object row exists for ${digest}`);
	}

	return row.incarnation;
}

// Orders by UTF-16 code unit, matching the default `<`/`>` comparison.
function compareById(left: { id: string }, right: { id: string }): number {
	if (left.id < right.id) {
		return -1;
	}

	if (left.id > right.id) {
		return 1;
	}

	return 0;
}
const orpcErrorBodySchema = z.strictObject({
	defined: z.boolean(),
	code: z.string(),
	status: z.number(),
	message: z.string(),
	data: z.unknown().optional()
});
const storePathHashCursor = { next: 0 };

function orpcErrorBodyShape(body: unknown): {
	readonly defined: boolean;
	readonly code: string;
	readonly status: number;
	readonly data: unknown;
} {
	const parsed = orpcErrorBodySchema.parse(body);

	return {
		defined: parsed.defined,
		code: parsed.code,
		status: parsed.status,
		data: parsed.data
	};
}

describe('attestation attach and reads', () => {
	// The tests work on the fixture tenant's Durable Object. Its alarm passes
	// retire deletions and drain queues, so a delivery between two steps of a
	// test changes the state that the test inspects. Each test runs the passes
	// that it needs.
	beforeAll(() => {
		ignoreAlarmDeliveries(fixtureWorkerServer().id);
	});

	afterAll(() => {
		deliverAlarms(fixtureWorkerServer().id);
	});

	beforeEach(async () => {
		vi.useRealTimers();
		await resetTestServer();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('marks an absent attestation list as uncacheable', async () => {
		await initialiseViaWorker();
		const storePathHash = uniqueStorePathHash();

		const response = await readFetch(`/attestations/${storePathHash}`);

		expect({
			status: response.status,
			cacheControl: response.headers.get('cache-control')
		}).toStrictEqual({
			status: StatusCodes.NOT_FOUND,
			cacheControl: 'no-store'
		});
	});

	it('attaches a DSSE bundle and serves descriptors from the filed edge', async () => {
		const { token, metadata, bundle, digest } = await committedPathBundle();

		const attached = await attachBundle(token, metadata.storePathHash, bundle);
		const list = await readFetch(`/attestations/${metadata.storePathHash}`);
		const bundleRead = await readFetch(`/attestation-bundles/${digest}`);
		const bundleBytes = new Uint8Array(await bundleRead.arrayBuffer());

		expect({
			attached,
			listStatus: list.status,
			listControl: list.headers.get('cache-control'),
			listBody: attestationListSchema.parse(await list.json()),
			bundleStatus: bundleRead.status,
			bundleControl: bundleRead.headers.get('cache-control'),
			bundleBytes: [...bundleBytes]
		}).toStrictEqual({
			attached: {
				storePathHash: metadata.storePathHash,
				digest,
				predicateType,
				status: 'attached'
			},
			listStatus: StatusCodes.OK,
			listControl: 'no-store, no-transform',
			listBody: {
				attestations: [{ digest, predicateType, size: bundle.byteLength }]
			},
			bundleStatus: StatusCodes.OK,
			bundleControl: 'no-store, no-transform',
			bundleBytes: [...bundle]
		});
	});

	it.each(['collected', 'retired'] as const)(
		'retries an attach whose bundle object version is %s before the reserve batch',
		async (change) => {
			const { token, metadata, bundle, digest } = await committedPathBundle();
			const interleaving = interleaveBeforeInsert(
				'attestation_ref_storage',
				() => casObjectVersionChanges[change](digest)
			);

			let attempts: Awaited<ReturnType<typeof attachTwice>>;

			try {
				attempts = await attachTwice(token, metadata.storePathHash, bundle);
			} finally {
				interleaving.restore();
			}

			const bundleRead = await readFetch(`/attestation-bundles/${digest}`);

			expect({
				hasInterleaved: interleaving.hasInterleaved(),
				...attempts,
				current: await currentCasObjectKey(digest),
				bundleStatus: bundleRead.status,
				bundleText: await bundleRead.text()
			}).toStrictEqual({
				hasInterleaved: true,
				refusal: { status: StatusCodes.SERVICE_UNAVAILABLE, retryAfter: '1' },
				retry: {
					status: StatusCodes.OK,
					body: {
						storePathHash: metadata.storePathHash,
						digest,
						predicateType,
						status: 'attached'
					}
				},
				current: casObjectKey(digest, 3),
				bundleStatus: StatusCodes.OK,
				bundleText: new TextDecoder().decode(bundle)
			});
		}
	);

	it("retries one tenant's attach of a shared bundle demoted before its reserve batch", async () => {
		const { token, metadata, bundle, digest } = await committedPathBundle();
		const acme = tenantIdSchema.parse('acme');
		await provisionNamedTenant(acme);
		const sharedPath = storePathHashSchema.parse('c'.repeat(32));
		await fileAttestationReference({
			uploadId: 'shared-acme',
			bytes: bundle,
			tenant: acme,
			storePathHash: sharedPath,
			generation: 0,
			predicateType
		});
		const interleaving = interleaveBeforeInsert('attestation_ref_storage', () =>
			casObjectVersionChanges.demoted(digest)
		);

		let attempts: Awaited<ReturnType<typeof attachTwice>>;

		try {
			attempts = await attachTwice(token, metadata.storePathHash, bundle);
		} finally {
			interleaving.restore();
		}

		const references = await attestationReferenceRows();

		expect({
			hasInterleaved: interleaving.hasInterleaved(),
			...attempts,
			current: await currentCasObjectKey(digest),
			references: references.map((row) => ({
				tenant: row.tenant,
				storePathHash: row.storePathHash
			})),
			presence: await tenantCasBlobRows()
		}).toStrictEqual({
			hasInterleaved: true,
			refusal: { status: StatusCodes.SERVICE_UNAVAILABLE, retryAfter: '1' },
			retry: {
				status: StatusCodes.OK,
				body: {
					storePathHash: metadata.storePathHash,
					digest,
					predicateType,
					status: 'attached'
				}
			},
			current: casObjectKey(digest, 3),
			references: [
				{ tenant: fixtureTenant, storePathHash: metadata.storePathHash },
				{ tenant: acme, storePathHash: sharedPath }
			],
			presence: [
				{ tenant: acme, digest, size: bundle.byteLength },
				{ tenant: fixtureTenant, digest, size: bundle.byteLength }
			]
		});
	});

	it('serves a shared bundle to a later attacher without the upload time of the shared object', async () => {
		const { token, metadata, bundle, digest } = await committedPathBundle();
		const acme = tenantIdSchema.parse('acme');
		await provisionNamedTenant(acme);
		await fileAttestationReference({
			uploadId: 'shared-acme',
			bytes: bundle,
			tenant: acme,
			storePathHash: storePathHashSchema.parse('c'.repeat(32)),
			generation: 0,
			predicateType
		});
		const key = await currentCasObjectKey(digest);
		const firstVersion = await storedObjectVersion(key);
		await attachBundle(token, metadata.storePathHash, bundle);

		const read = async (init?: RequestInit) => {
			const response = await readFetch(`/attestation-bundles/${digest}`, {
				init
			});
			await response.arrayBuffer();

			return {
				status: response.status,
				etag: response.headers.get('etag'),
				lastModified: response.headers.get('last-modified') ?? undefined
			};
		};
		const etag = await md5Etag(bundle);
		const served = { status: StatusCodes.OK, etag, lastModified: undefined };

		expect({
			firstVersion: typeof firstVersion,
			object: {
				key: await currentCasObjectKey(digest),
				version: await storedObjectVersion(key)
			},
			get: await read(),
			head: await read({ method: 'HEAD' }),
			ifModifiedSince: await read({
				headers: { 'if-modified-since': 'Fri, 01 Jan 2100 00:00:00 GMT' }
			}),
			ifNoneMatch: await read({ headers: { 'if-none-match': etag } })
		}).toStrictEqual({
			firstVersion: 'string',
			object: { key, version: firstVersion },
			get: served,
			head: served,
			ifModifiedSince: served,
			ifNoneMatch: { ...served, status: StatusCodes.NOT_MODIFIED }
		});
	});

	it('requires an access key for the attestation probe of a private named cache', async () => {
		const cache = namedCache('private-probe');
		const token = await initialiseViaWorker();
		await putWorkerTestCache(token, cache, 'private');
		const nar = await verifiableNar('private-attestation-probe');
		const metadata = uploadMetadata({
			storePathHash: uniqueStorePathHash(),
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});
		await pushPathThroughTenant(fixtureTenant, token, metadata, nar, cache);
		const bundle = sigstoreBundleBytes(narDigestHex(nar.narHash));
		const digest = sha256HexDigestSchema.parse(await sha256HexBytes(bundle));
		await attachBundle(token, metadata.storePathHash, bundle, cache);
		await provisionFixtureTenant();
		await provisionFixtureReader();
		const probe = (headers: Record<string, string>) =>
			readFetch(`/cache/${cache.name}/api/v1/attestation-info`, {
				init: {
					method: 'POST',
					headers: { 'content-type': 'application/json', ...headers },
					body: JSON.stringify({ storePathHashes: [metadata.storePathHash] })
				}
			});
		const unauthorised = await probe({});
		const authorised = await probe({
			authorization: fixtureReaderAuthorization
		});

		expect({
			unauthorised: unauthorised.status,
			authorised: authorised.status,
			body: attestationInfoResponseSchema.parse(await authorised.json())
		}).toStrictEqual({
			unauthorised: StatusCodes.UNAUTHORIZED,
			authorised: StatusCodes.OK,
			body: {
				scopeVersion: 'cache:1:1:private:false',
				entries: [
					{
						storePathHash: metadata.storePathHash,
						status: 'found',
						narHash: metadata.narHash,
						attestations: [
							{
								digest,
								predicateType,
								size: bundle.byteLength
							}
						]
					}
				]
			}
		});
	});

	it('requires the read challenge before it reveals a missing cache', async () => {
		await initialiseViaWorker();
		await provisionFixtureTenant();
		await provisionFixtureReader();
		const storePathHash = uniqueStorePathHash();
		const unauthorised = await readFetch(
			'/cache/absent/api/v1/attestation-info',
			{
				init: {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ storePathHashes: [storePathHash] })
				}
			}
		);
		const authorised = await readFetch(
			'/cache/absent/api/v1/attestation-info',
			{
				init: {
					method: 'POST',
					headers: {
						'content-type': 'application/json',
						authorization: fixtureReaderAuthorization
					},
					body: JSON.stringify({ storePathHashes: [storePathHash] })
				}
			}
		);

		expect({
			unauthorised: unauthorised.status,
			authorised: authorised.status,
			body: attestationInfoResponseSchema.parse(await authorised.json())
		}).toStrictEqual({
			unauthorised: StatusCodes.UNAUTHORIZED,
			authorised: StatusCodes.OK,
			body: {
				scopeVersion: 'cache:1:1:private:true',
				entries: [{ storePathHash, status: 'missing' }]
			}
		});
	});

	it.each(['bundles', 'caches', 'revoked', 'replaced'] as const)(
		'bounds readable inheritance lookup with 25,000 %s',
		async (shape) => {
			const { token, metadata, nar } = await committedPathBundle();
			const destination = namedCache('readable-source-scale');
			await putWorkerTestCache(token, destination);
			switch (shape) {
				case 'bundles':
				case 'revoked':
				case 'replaced': {
					await env.CUPBOARD_DB.prepare(
						`WITH RECURSIVE source(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM source WHERE n < 25000) INSERT INTO attestation_ref_storage (tenant, cache_kind, store_path_hash, generation, predicate_type, digest) SELECT ?, 'default', ?, 0, ?, printf('%064x', n) FROM source`
					)
						.bind(fixtureTenant, metadata.storePathHash, predicateType)
						.run();
					if (shape === 'revoked') {
						await env.CUPBOARD_DB.prepare(
							'UPDATE blob_ref_storage SET readable = false WHERE tenant = ? AND store_path_hash = ?'
						)
							.bind(fixtureTenant, metadata.storePathHash)
							.run();
					} else if (shape === 'replaced') {
						await env.CUPBOARD_DB.prepare(
							'UPDATE cache_lifecycle_storage SET generation = generation + 1 WHERE tenant = ? AND cache_kind = ?'
						)
							.bind(fixtureTenant, 'default')
							.run();
					}
					await markPathsAttested(fixtureWorkerServer());
					break;
				}
				case 'caches': {
					const recursive =
						'WITH RECURSIVE source(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM source WHERE n < 25000)';
					await env.CUPBOARD_DB.prepare(
						`${recursive} INSERT INTO cache_lifecycle_storage(tenant, cache_kind, cache_name, access, generation, updated_at) SELECT ?, 'named', printf('scale-cache-%08d', n), 'public', 1, ? FROM source`
					)
						.bind(fixtureTenant, isoTimestamp(new Date()))
						.run();
					await env.CUPBOARD_DB.prepare(
						`${recursive} INSERT INTO blob_ref_storage(tenant, cache_kind, cache_name, store_path_hash, generation, nar_hash, cache_generation) SELECT ?, 'named', printf('scale-cache-%08d', n), ?, 0, ?, 1 FROM source`
					)
						.bind(fixtureTenant, metadata.storePathHash, nar.narHash)
						.run();
					await env.CUPBOARD_DB.prepare(
						`${recursive} INSERT INTO attestation_ref_storage(tenant, cache_kind, cache_name, store_path_hash, generation, predicate_type, digest) SELECT ?, 'named', printf('scale-cache-%08d', n), ?, 0, ?, printf('%064x', 1) FROM source`
					)
						.bind(fixtureTenant, metadata.storePathHash, predicateType)
						.run();
					await runInDurableObject(fixtureWorkerServer(), (instance, state) => {
						state.storage.sql.exec(
							'DELETE FROM narinfo WHERE cache_id = ?',
							resolvedCache(instance.context).id
						);
						state.storage.sql.exec(
							`${recursive} INSERT INTO cache_identity(kind, name, access, priority, created_at) SELECT 'named', printf('scale-cache-%08d', n), 'public', 40, ? FROM source`,
							isoTimestamp(new Date())
						);
						state.storage.sql.exec(
							`INSERT INTO narinfo(cache_id, store_path_hash, store_path, nar_hash, nar_size, references_json, created_at) SELECT id, ?, ?, ?, 1, '[]', ? FROM cache_identity WHERE name LIKE 'scale-cache-%'`,
							metadata.storePathHash,
							metadata.storePath,
							metadata.narHash,
							isoTimestamp(new Date())
						);
					});
					break;
				}
			}

			const reads: number[] = [];
			const found: string[] = [];
			const statements: { query: string; values: unknown[] }[] = [];
			const binding = fakeD1Database({
				prepare: (query) => {
					const statement = env.CUPBOARD_DB.prepare(query);
					if (!query.includes('inheritance_source_reference')) {
						return statement;
					}
					const bind = statement.bind.bind(statement);
					statement.bind = (...values: unknown[]) => {
						statements.push({ query, values });
						return bind(...values);
					};
					return statement;
				},
				async batch<T>(statements: D1PreparedStatement[]) {
					const results = await env.CUPBOARD_DB.batch<T>(statements);
					reads.push(...results.map((result) => result.meta.rows_read));
					for (const result of results) {
						for (const row of result.results) {
							const flag = z
								.union([z.boolean(), z.number()])
								.transform(Boolean);
							const parsed = z
								.object({ digest: z.string(), servable: flag, readable: flag })
								.safeParse(row);
							// No deletion protects the fixture's source, so a bundle is
							// available when it is both servable and readable.
							if (
								parsed.success &&
								parsed.data.servable &&
								parsed.data.readable
							) {
								found.push(parsed.data.digest);
							}
						}
					}
					return results;
				},
				exec: (query) => env.CUPBOARD_DB.exec(query),
				withSession: (constraint) => env.CUPBOARD_DB.withSession(constraint),
				dump: () =>
					Promise.reject(new Error('The scale fixture does not dump D1.'))
			});
			const result = await runInDurableObject(
				fixtureWorkerServer(),
				async (instance, state) => {
					const context = new ServerContext(state, {
						...instance.context.env,
						CUPBOARD_DB: binding
					});
					const cache = resolvedCache(context, destination);
					const source = context.db
						.select()
						.from(schema.narInfos)
						.where(eq(schema.narInfos.storePathHash, metadata.storePathHash))
						.get();
					if (source === undefined) {
						throw new Error('The scale fixture requires its committed source.');
					}
					context.db
						.insert(schema.narInfos)
						.values({ ...source, cacheId: cache.id })
						.onConflictDoNothing()
						.run();
					await attestationsFor(context).queueInheritance(
						cache,
						metadata.storePathHash,
						source.generation,
						nar.narHash
					);
					await withSubrequestSlice(
						() =>
							attestationsFor(context).inheritFromTenant(rootLogger(), {
								cache,
								storePathHash: metadata.storePathHash,
								narHash: nar.narHash,
								generation: narInfoGenerationSchema.parse(0)
							}),
						{
							subrequests:
								inheritanceLookupSubrequests + inheritanceListSubrequests,
							reserve: 0
						}
					);
					context.db
						.delete(schema.attestationInheritances)
						.where(eq(schema.attestationInheritances.cacheId, cache.id))
						.run();
					context.db
						.delete(schema.narInfos)
						.where(eq(schema.narInfos.cacheId, cache.id))
						.run();
					return [...new Set(found)];
				}
			);
			if (shape === 'replaced') {
				await env.CUPBOARD_DB.prepare(
					'UPDATE cache_lifecycle_storage SET generation = generation - 1 WHERE tenant = ? AND cache_kind = ?'
				)
					.bind(fixtureTenant, 'default')
					.run();
			}

			const plans = await Promise.all(
				statements.map(async ({ query, values }) => {
					const explained = await env.CUPBOARD_DB.prepare(
						`EXPLAIN QUERY PLAN ${query}`
					)
						.bind(...values)
						.all();
					return z
						.array(z.object({ detail: z.string() }))
						.parse(explained.results)
						.map((row) => row.detail);
				})
			);

			expect({
				digests: result,
				reads,
				plans
			}).toStrictEqual({
				digests: Array.from(
					{ length: shape === 'caches' ? 1 : shape === 'bundles' ? 65 : 0 },
					(_, index) =>
						sha256HexDigestSchema.parse(
							(index + 1).toString(16).padStart(64, '0')
						)
				),
				// The batch reads the reference generation, then the page, which
				// selects the generation again as a subquery, then the destination.
				reads: [1, shape === 'caches' ? 7 : 261, 0],
				plans: [
					[
						'CO-ROUTINE inheritance_source_reference',
						shape === 'caches'
							? 'SEARCH attestation_ref_storage USING INDEX attestation_ref_named_identity_idx (tenant=? AND cache_name=? AND store_path_hash=? AND generation=?)'
							: 'SEARCH attestation_ref_storage USING INDEX attestation_ref_default_identity_idx (tenant=? AND store_path_hash=? AND generation=?)',
						'SCALAR SUBQUERY 3',
						shape === 'caches'
							? 'SEARCH blob_ref_storage USING COVERING INDEX blob_ref_named_identity_idx (tenant=? AND cache_name=? AND store_path_hash=? AND generation>? AND generation<?)'
							: 'SEARCH blob_ref_storage USING INDEX blob_ref_default_identity_idx (tenant=? AND store_path_hash=? AND generation>? AND generation<?)',
						'SCAN inheritance_source_reference',
						shape === 'caches'
							? 'SEARCH blob_ref_storage USING INDEX blob_ref_named_identity_idx (tenant=? AND cache_name=? AND store_path_hash=? AND generation=?) LEFT-JOIN'
							: 'SEARCH blob_ref_storage USING INDEX blob_ref_default_identity_idx (tenant=? AND store_path_hash=? AND generation=?) LEFT-JOIN',
						'SEARCH cas_object USING INDEX sqlite_autoindex_cas_object_1 (digest=?) LEFT-JOIN',
						'SEARCH cache_lifecycle_storage USING INDEX cache_lifecycle_native_identity_idx (tenant=? AND cache_kind=? AND cache_name=?) LEFT-JOIN',
						'CORRELATED SCALAR SUBQUERY 1',
						'SEARCH destination_inheritance_reference USING COVERING INDEX attestation_ref_named_identity_idx (tenant=? AND cache_name=? AND store_path_hash=? AND generation=? AND predicate_type=? AND digest=?)',
						'CORRELATED SCALAR SUBQUERY 2',
						'SEARCH path_read_revocation USING INDEX path_read_revocation_native_identity_idx (tenant=? AND cache_kind=? AND cache_name=? AND store_path_hash=?)'
					]
				]
			});
			if (shape !== 'revoked') {
				return;
			}
			await runInDurableObject(fixtureWorkerServer(), async (instance) => {
				const context = instance.context;
				const cache = resolvedCache(context, destination);
				context.db
					.delete(schema.attestationInheritances)
					.where(eq(schema.attestationInheritances.cacheId, cache.id))
					.run();
				context.db
					.delete(schema.narInfos)
					.where(eq(schema.narInfos.cacheId, cache.id))
					.run();
				context.db
					.insert(schema.narInfos)
					.values({
						cacheId: cache.id,
						storePathHash: metadata.storePathHash,
						storePath: metadata.storePath,
						narHash: nar.narHash,
						narSize: nar.narSize,
						referencesJson: '[]',
						createdAt: isoTimestamp(new Date())
					})
					.run();
				await attestationsFor(context).queueInheritance(
					cache,
					metadata.storePathHash,
					narInfoGenerationSchema.parse(0),
					nar.narHash
				);
			});
			const cursors: { result: string; digest: Sha256HexDigest | undefined }[] =
				[];
			const budgets: { subrequests: number; rows: number }[] = [];
			const pageSubrequests =
				inheritanceLookupSubrequests + inheritanceListSubrequests;
			const pagesPerDispatch = Math.floor(
				(workersInvocationAllowances.free.subrequests -
					subrequestSafetyReserve) /
					pageSubrequests
			);
			const readPage = async (
				instance: CupboardServer,
				state: DurableObjectState
			) => {
				const context = new ServerContext(state, {
					...instance.context.env,
					CUPBOARD_DB: binding
				});
				budgets.push({
					subrequests: subrequestsAvailable(),
					rows: rowsRemaining()
				});
				const cache = resolvedCache(context, destination);
				const result = await attestationsFor(context).inheritFromTenant(
					rootLogger(),
					{
						cache,
						storePathHash: metadata.storePathHash,
						generation: narInfoGenerationSchema.parse(0),
						narHash: nar.narHash
					}
				);
				const queue = context.db
					.select()
					.from(schema.attestationInheritances)
					.where(
						and(
							eq(schema.attestationInheritances.cacheId, cache.id),
							eq(
								schema.attestationInheritances.storePathHash,
								metadata.storePathHash
							)
						)
					)
					.get();
				if (queue === undefined) {
					throw new Error(
						'The scale fixture must preserve its queued traversal.'
					);
				}
				return {
					result,
					digest: queue.sourceDigest ?? undefined
				};
			};
			const pageGroups = chunk(Array.from({ length: 391 }), pagesPerDispatch);
			for (const passes of pageGroups) {
				await runInDurableObject(
					fixtureWorkerServer(),
					async (instance, state) => {
						for (const _pass of passes) {
							const cursor = await withRowBudget(() =>
								withSubrequestSlice(() => readPage(instance, state), {
									subrequests: pageSubrequests,
									reserve: 0
								})
							);
							cursors.push(cursor);
						}
					}
				);
			}
			expect({
				cursors,
				budgets,
				bounded: reads.every((read) => read <= 1000)
			}).toStrictEqual({
				cursors: [
					...Array.from({ length: 390 }, (_, index) => ({
						result: 'budget-exhausted',
						digest: sha256HexDigestSchema.parse(
							((index + 1) * 64).toString(16).padStart(64, '0')
						)
					})),
					// The drain deletes the queue row of a completed path, so the
					// last attempt does not save its cursor.
					{
						result: 'complete',
						digest: sha256HexDigestSchema.parse(
							(390 * 64).toString(16).padStart(64, '0')
						)
					}
				],
				budgets: Array.from({ length: 391 }, () => ({
					subrequests:
						inheritanceLookupSubrequests + inheritanceListSubrequests,
					rows: 25_000
				})),
				bounded: true
			});
		}
	);

	it('continues inheriting after a path exceeds one pass of bundles', async () => {
		const { destination, metadata, digest } = await reusedPathWithSourceBundle(
			'many-inherited-bundles'
		);
		const digests = Array.from({ length: 65 }, (_, index) =>
			sha256HexDigestSchema.parse((index + 1).toString(16).padStart(64, '0'))
		);
		const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
		for (const page of chunk(digests, 25)) {
			await database.insert(d1Schema.casObject).values(
				page.map((digest) => ({
					digest,
					size: 1,
					storedAt: isoTimestamp(new Date())
				}))
			);
		}
		for (const page of chunk(digests, 10)) {
			await database.insert(d1Schema.attestationReference).values(
				page.map((digest) => ({
					tenant: fixtureTenant,
					cacheKind: 'default' as const,
					storePathHash: metadata.storePathHash,
					generation: narInfoGenerationSchema.parse(0),
					predicateType: predicateTypeSchema.parse(predicateType),
					digest
				}))
			);
		}
		await Promise.all(
			digests.map((digest) =>
				env.BLOBS.put(casObjectKey(digest, 1), new Uint8Array([1]))
			)
		);

		const first = await drainInheritance();
		const firstQueue = await queuedInheritances();
		await makeQueuedInheritancesDue();
		const second = await drainInheritance();
		const secondQueue = await queuedInheritances();
		const inherited = await database
			.select({ digest: d1Schema.attestationReference.digest })
			.from(d1Schema.attestationReference)
			.where(
				and(
					eq(d1Schema.attestationReference.cacheKind, 'named'),
					eq(d1Schema.attestationReference.cacheName, destination.name),
					eq(
						d1Schema.attestationReference.storePathHash,
						metadata.storePathHash
					)
				)
			)
			.orderBy(d1Schema.attestationReference.digest);
		expect({
			first,
			firstQueue,
			second,
			secondQueue,
			inherited: inherited.map((row) => row.digest)
		}).toStrictEqual({
			first: 'progressed',
			firstQueue: [{ storePathHash: metadata.storePathHash, attempts: 0 }],
			second: 'progressed',
			secondQueue: [],
			inherited: [...digests, digest].toSorted(byCodeUnit)
		});
	});

	it.each([64, 128])(
		'inherits a valid source after %s missing sources across repeated drains',
		async (missingCount) => {
			const { destination, metadata, digest } =
				await reusedPathWithSourceBundle('missing-source-pages');
			const missing = Array.from({ length: missingCount }, (_, index) =>
				sha256HexDigestSchema.parse((index + 1).toString(16).padStart(64, '0'))
			);
			const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
			for (const page of chunk(missing, 25)) {
				await database.insert(d1Schema.casObject).values(
					page.map((digest) => ({
						digest,
						size: 1,
						storedAt: isoTimestamp(new Date())
					}))
				);
			}
			for (const page of chunk(missing, 10)) {
				await database.insert(d1Schema.attestationReference).values(
					page.map((digest) => ({
						tenant: fixtureTenant,
						cacheKind: 'default' as const,
						storePathHash: metadata.storePathHash,
						generation: narInfoGenerationSchema.parse(0),
						predicateType: predicateTypeSchema.parse(predicateType),
						digest
					}))
				);
			}
			const heads = vi.spyOn(env.BLOBS, 'head');
			const pages = [];
			for (let page = 0; page <= missingCount / 64; page += 1) {
				pages.push({
					progress: await drainInheritance(),
					queued: await queuedInheritances()
				});
				await restartTestServers();
				const resumed = await fixtureWorkerServer().fetch(
					new Request(`${internalOrigin}/pubkey`)
				);
				await resumed.arrayBuffer();
				await makeQueuedInheritancesDue();
			}
			const missingHeads = heads.mock.calls
				.map(([key]) => key)
				.filter((key) =>
					missing.some((digest) => key === casObjectKey(digest))
				);
			const list = await readFetch(
				`/cache/${destination.name}/attestations/${metadata.storePathHash}`
			);
			expect({
				pages,
				missingHeads,
				listStatus: list.status,
				listed: list.ok
					? attestationListSchema
							.parse(await list.json())
							.attestations.map((attestation) => attestation.digest)
					: []
			}).toStrictEqual({
				pages: [
					...Array.from({ length: missingCount / 64 }, () => ({
						progress: 'progressed',
						queued: [{ storePathHash: metadata.storePathHash, attempts: 0 }]
					})),
					{ progress: 'progressed', queued: [] }
				],
				missingHeads: missing.map((digest) => casObjectKey(digest)),
				listStatus: StatusCodes.OK,
				listed: [digest]
			});
		}
	);

	it('searches the path index for inheritance sources', async () => {
		const destination = namedCache('indexed-sources');
		const token = await initialiseViaWorker();
		await putWorkerTestCache(token, destination);
		const nar = await verifiableNar('indexed-sources');
		const metadata = uploadMetadata({
			storePathHash: uniqueStorePathHash(),
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});
		await pushPathThroughTenant(fixtureTenant, token, metadata, nar);
		await markPathsAttested(fixtureWorkerServer());
		await pushPathThroughTenant(
			fixtureTenant,
			token,
			metadata,
			nar,
			destination
		);

		const statements: { query: string; values: unknown[] }[] = [];
		const originalPrepare = env.CUPBOARD_DB.prepare.bind(env.CUPBOARD_DB);
		const prepare = vi
			.spyOn(env.CUPBOARD_DB, 'prepare')
			.mockImplementation((query) => {
				const statement = originalPrepare(query);

				if (!query.includes('inheritance_source_reference')) {
					return statement;
				}

				const originalBind = statement.bind.bind(statement);
				statement.bind = (...values: unknown[]) => {
					statements.push({ query, values });

					return originalBind(...values);
				};

				return statement;
			});

		try {
			await runInDurableObject(fixtureWorkerServer(), async (instance) => {
				const service = attestationsFor(instance.context);
				const cache = resolvedCache(instance.context, destination);

				await service.inheritFromTenant(rootLogger(), {
					cache,
					storePathHash: metadata.storePathHash,
					generation: narInfoGenerationSchema.parse(0),
					narHash: metadata.narHash
				});
			});
		} finally {
			prepare.mockRestore();
		}

		const plans = await Promise.all(
			statements.map(async ({ query, values }) => {
				const explained = await env.CUPBOARD_DB.prepare(
					`EXPLAIN QUERY PLAN ${query}`
				)
					.bind(...values)
					.all();
				const details = z
					.array(z.object({ detail: z.string() }))
					.parse(explained.results)
					.map((row) => row.detail);

				return {
					searchesPathIndex: details.some((detail) =>
						detail.startsWith(
							'SEARCH attestation_ref_storage USING INDEX attestation_ref_default_identity_idx'
						)
					),
					scans: details.filter((detail) =>
						detail.startsWith('SCAN attestation_ref_storage')
					).length
				};
			})
		);

		expect(plans).toStrictEqual([{ searchesPathIndex: true, scans: 0 }]);
	});

	it('counts only the sources that the destination lacks against its subrequests', async () => {
		const { token, metadata, nar } = await committedPathBundle();
		const destination = namedCache('partly-inherited');
		await putWorkerTestCache(token, destination);
		await markPathsAttested(fixtureWorkerServer());
		await pushPathThroughTenant(
			fixtureTenant,
			token,
			metadata,
			nar,
			destination
		);
		const digests = [1, 2, 3].map((index) =>
			sha256HexDigestSchema.parse(index.toString(16).padStart(64, '0'))
		);
		const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
		const [inherited] = digests;

		if (inherited === undefined) {
			throw new Error('the test needs an inherited digest');
		}

		await database.insert(d1Schema.casObject).values(
			digests.map((digest) => ({
				digest,
				size: 1,
				storedAt: isoTimestamp(new Date())
			}))
		);
		await database.insert(d1Schema.attestationReference).values([
			...digests.map((digest) => ({
				tenant: fixtureTenant,
				cacheKind: 'default' as const,
				storePathHash: metadata.storePathHash,
				generation: narInfoGenerationSchema.parse(0),
				predicateType: predicateTypeSchema.parse(predicateType),
				digest
			})),
			{
				tenant: fixtureTenant,
				cacheKind: 'named' as const,
				cacheName: destination.name,
				storePathHash: metadata.storePathHash,
				generation: narInfoGenerationSchema.parse(0),
				predicateType: predicateTypeSchema.parse(predicateType),
				digest: inherited
			}
		]);
		const heads = vi.spyOn(env.BLOBS, 'head');

		// The slice pays for the lookup, the list and two bundles: fewer bundles
		// than the source has, but as many as the destination lacks.
		const subrequests =
			inheritanceLookupSubrequests +
			inheritanceListSubrequests +
			2 * inheritedBundleSubrequests;
		const outcome = await (async () => {
			try {
				const result = await runInDurableObject(
					fixtureWorkerServer(),
					(instance) =>
						withSubrequestSlice(
							() =>
								attestationsFor(instance.context).inheritFromTenant(
									rootLogger(),
									{
										cache: resolvedCache(instance.context, destination),
										storePathHash: metadata.storePathHash,
										generation: narInfoGenerationSchema.parse(0),
										narHash: metadata.narHash
									}
								),
							{ subrequests, reserve: 0 }
						)
				);

				return { result, heads: casHeadCount(heads.mock.calls) };
			} finally {
				heads.mockRestore();
			}
		})();

		expect(outcome).toStrictEqual({ result: 'complete', heads: 2 });
	});

	it('skips R2 checks for bundles that the destination already references', async () => {
		const destination = namedCache('already-inherited');
		const token = await initialiseViaWorker();
		await putWorkerTestCache(token, destination);
		const nar = await verifiableNar('already-inherited');
		const metadata = uploadMetadata({
			storePathHash: uniqueStorePathHash(),
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});
		await pushPathThroughTenant(fixtureTenant, token, metadata, nar);
		await attachBundle(
			token,
			metadata.storePathHash,
			sigstoreBundleBytes(narDigestHex(nar.narHash))
		);
		await pushPathThroughTenant(
			fixtureTenant,
			token,
			metadata,
			nar,
			destination
		);
		await drainInheritance();
		const heads = vi.spyOn(env.BLOBS, 'head');

		try {
			const result = await runInDurableObject(
				fixtureWorkerServer(),
				async (instance) => {
					const service = attestationsFor(instance.context);
					const cache = resolvedCache(instance.context, destination);
					await service.queueInheritance(
						cache,
						metadata.storePathHash,
						narInfoGenerationSchema.parse(0),
						metadata.narHash
					);
					return service.inheritFromTenant(rootLogger(), {
						cache,
						storePathHash: metadata.storePathHash,
						generation: narInfoGenerationSchema.parse(0),
						narHash: metadata.narHash
					});
				}
			);

			expect({ result, heads: casHeadCount(heads.mock.calls) }).toStrictEqual({
				result: 'complete',
				heads: 0
			});
		} finally {
			heads.mockRestore();
		}
	});

	it.each([
		{ pauseAfter: 'lookup', revocation: 'private' },
		{ pauseAfter: 'head', revocation: 'private' },
		{ pauseAfter: 'lookup', revocation: 'recreation' }
	] as const)(
		'does not inherit a bundle after source $revocation following $pauseAfter',
		async ({ pauseAfter, revocation }) => {
			await recordTransition('cache-identity', 'complete');
			const source = namedCache('revoked-source');
			const destination = namedCache('revoked-destination');
			const token = await initialiseViaWorker();
			await putWorkerTestCache(token, source);
			await putWorkerTestCache(token, destination);
			const nar = await verifiableNar('revoked-inheritance-source');
			const metadata = uploadMetadata({
				storePathHash: uniqueStorePathHash(),
				narHash: nar.narHash,
				narSize: nar.narSize,
				fileHash: nar.fileHash,
				fileSize: nar.narBytes.byteLength
			});
			await pushPathThroughTenant(fixtureTenant, token, metadata, nar, source);
			const bundle = sigstoreBundleBytes(narDigestHex(nar.narHash));
			const digest = sha256HexDigestSchema.parse(await sha256HexBytes(bundle));
			await attachBundle(token, metadata.storePathHash, bundle, source);
			await pushPathThroughTenant(
				fixtureTenant,
				token,
				metadata,
				nar,
				destination
			);
			const revokeSource = async (): Promise<void> => {
				if (revocation === 'private') {
					await putWorkerTestCache(token, source, 'private');
					return;
				}

				const removed = await authorisedWorkerFetch(
					`/caches/${source.name}?force=true`,
					token,
					{ method: 'DELETE' }
				);
				expect(removed.status).toBe(StatusCodes.OK);
				await putWorkerTestCache(token, source);
			};

			if (pauseAfter === 'lookup') {
				await revokeSource();
			} else {
				const head = env.BLOBS.head.bind(env.BLOBS);
				vi.spyOn(env.BLOBS, 'head').mockImplementationOnce(async (key) => {
					const object = await head(key);
					await revokeSource();

					return object;
				});
			}

			const result = await runInDurableObject(
				fixtureWorkerServer(),
				(instance) =>
					attestationsFor(instance.context).inheritFromTenant(rootLogger(), {
						cache: resolvedCache(instance.context, destination),
						storePathHash: metadata.storePathHash,
						generation: narInfoGenerationSchema.parse(0),
						narHash: metadata.narHash
					})
			);
			const sourceRead = await readFetch(
				cacheScopedPath(source, `/attestation-bundles/${digest}`)
			);
			const destinationRead = await readFetch(
				cacheScopedPath(destination, `/attestation-bundles/${digest}`)
			);
			const destinationList = await readFetch(
				cacheScopedPath(destination, `/attestations/${metadata.storePathHash}`)
			);

			expect({
				result,
				sourceStatus: sourceRead.status,
				destinationStatus: destinationRead.status,
				listStatus: destinationList.status
			}).toStrictEqual({
				result: 'complete',
				sourceStatus:
					revocation === 'private'
						? StatusCodes.UNAUTHORIZED
						: StatusCodes.NOT_FOUND,
				destinationStatus: StatusCodes.NOT_FOUND,
				listStatus: StatusCodes.NOT_FOUND
			});
		}
	);

	it('inherits the source cache bundle after the commit when another cache reuses the path', async () => {
		const destination = namedCache('reused');
		const token = await initialiseViaWorker();
		await putWorkerTestCache(token, destination);
		const nar = await verifiableNar('attestation-reused-path');
		const metadata = uploadMetadata({
			storePathHash: uniqueStorePathHash(),
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});
		await pushPathThroughTenant(fixtureTenant, token, metadata, nar);
		const bundle = sigstoreBundleBytes(narDigestHex(nar.narHash));
		const digest = sha256HexDigestSchema.parse(await sha256HexBytes(bundle));
		await attachBundle(token, metadata.storePathHash, bundle);
		await pushPathThroughTenant(
			fixtureTenant,
			token,
			metadata,
			nar,
			destination
		);
		const listBeforeDrain = await readFetch(
			`/cache/reused/attestations/${metadata.storePathHash}`
		);

		const drain = await drainInheritance();
		const list = await readFetch(
			`/cache/reused/attestations/${metadata.storePathHash}`
		);
		const bundleRead = await readFetch(
			`/cache/reused/attestation-bundles/${digest}`
		);

		expect({
			listStatusBeforeDrain: listBeforeDrain.status,
			drain,
			queued: await queuedInheritances(),
			listStatus: list.status,
			list: attestationListSchema.parse(await list.json()),
			bundleStatus: bundleRead.status
		}).toStrictEqual({
			listStatusBeforeDrain: StatusCodes.NOT_FOUND,
			drain: 'progressed',
			queued: [],
			listStatus: StatusCodes.OK,
			list: {
				attestations: [{ digest, predicateType, size: bundle.byteLength }]
			},
			bundleStatus: StatusCodes.OK
		});
	});

	it('logs the D1 calls and duration of an alarm inheritance pass over three paths', async () => {
		const destination = namedCache('inheritance-pass-cost');
		const token = await initialiseViaWorker();
		await putWorkerTestCache(token, destination);
		const paths = [];
		for (const name of ['cost-a', 'cost-b', 'cost-c']) {
			const nar = await verifiableNar(`inheritance-pass-${name}`);
			const metadata = uploadMetadata({
				storePathHash: uniqueStorePathHash(),
				narHash: nar.narHash,
				narSize: nar.narSize,
				fileHash: nar.fileHash,
				fileSize: nar.narBytes.byteLength
			});
			await pushPathThroughTenant(fixtureTenant, token, metadata, nar);
			await attachBundle(
				token,
				metadata.storePathHash,
				sigstoreBundleBytes(narDigestHex(nar.narHash))
			);
			paths.push({ metadata, nar });
		}
		await drainInheritance();
		for (const { metadata, nar } of paths) {
			await pushPathThroughTenant(
				fixtureTenant,
				token,
				metadata,
				nar,
				destination
			);
		}
		const capture = startCapture();

		try {
			await runInDurableObject(
				fixtureWorkerServer(),
				async (instance, state) => {
					// The alarm runs the first due pass after the cursor's pass,
					// which is the inheritance pass.
					await state.storage.put(
						maintenancePassCursorKey,
						'read-authority-demotion'
					);
					await testWorkerServer(instance).runAlarmPass();
				}
			);
		} finally {
			capture.stop();
		}

		const records = capture.logs
			.filter(
				(entry) =>
					entry.message === 'method finished' &&
					entry.properties.method === 'attestation-inheritance'
			)
			.map(({ properties: { durationMs, ...properties } }) => ({
				...properties,
				durationMs: typeof durationMs
			}));

		// Each path makes four D1 calls: the batch that reads the reference
		// generation and its bundles, the batch that revalidates the bundle, the
		// reservation batch and the list read. The pass also reads the retry
		// clock once.
		expect({ records, queued: await queuedInheritances() }).toStrictEqual({
			records: [
				{
					method: 'attestation-inheritance',
					durationMs: 'number',
					...noCost,
					rowsRead: 219,
					rowsWritten: 19,
					d1Calls: 13,
					d1RowsRead: 101,
					d1RowsWritten: 18,
					d1CallsWithoutRows: 4,
					r2Head: 3,
					r2Put: 3
				}
			],
			queued: []
		});
	});

	it('measures the rows of a drain that inherits two bundles for one path', async () => {
		const destination = namedCache('inheritance-cursor-cost');
		const token = await initialiseViaWorker();
		await putWorkerTestCache(token, destination);
		const nar = await verifiableNar('inheritance-cursor-cost');
		const metadata = uploadMetadata({
			storePathHash: uniqueStorePathHash(),
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});
		await pushPathThroughTenant(fixtureTenant, token, metadata, nar);
		for (const type of [predicateType, buildOriginPredicateType]) {
			await attachBundle(
				token,
				metadata.storePathHash,
				sigstoreBundleBytes(narDigestHex(nar.narHash), type)
			);
		}
		await drainInheritance();
		await pushPathThroughTenant(
			fixtureTenant,
			token,
			metadata,
			nar,
			destination
		);

		expect({
			cost: await drainInheritanceCost(),
			queued: await queuedInheritances()
		}).toStrictEqual({
			cost: {
				...noCost,
				rowsRead: 92,
				rowsWritten: 8,
				d1Calls: 7,
				d1RowsRead: 64,
				d1RowsWritten: 12,
				d1CallsWithoutRows: 2,
				r2Head: 2,
				r2Put: 1
			},
			queued: []
		});
	});

	it.each([
		{
			state: 'no cache has a bundle',
			attached: 'none',
			cost: {
				rowsRead: 114,
				rowsWritten: 4,
				d1Calls: 6,
				d1RowsRead: 10,
				d1CallsWithoutRows: 1
			}
		},
		{
			state: 'every source has the bundle',
			attached: 'sources',
			cost: {
				rowsRead: 143,
				rowsWritten: 7,
				d1Calls: 9,
				d1RowsRead: 77,
				d1RowsWritten: 6,
				d1CallsWithoutRows: 2,
				r2Head: 1,
				r2Put: 1
			}
		},
		{
			state: 'the destination already has the bundle',
			attached: 'sources-and-destination',
			cost: {
				rowsRead: 125,
				rowsWritten: 4,
				d1Calls: 7,
				d1RowsRead: 53,
				d1CallsWithoutRows: 2,
				r2Head: 1
			}
		}
	] as const)(
		'inherits a path that five public caches have in one pass when $state',
		async ({ attached, cost }) => {
			const { token, sources, destination, metadata, nar } =
				await pathInPublicCaches('five-public-sources', 5);
			const bundle = sigstoreBundleBytes(narDigestHex(metadata.narHash));
			if (attached === 'none') {
				await runInDurableObject(fixtureWorkerServer(), (instance) => {
					instance.context.db
						.update(schema.narInfos)
						.set({ hasAttestations: true })
						.where(
							eq(
								schema.narInfos.storePathHash,
								storePathHashSchema.parse(metadata.storePathHash)
							)
						)
						.run();
				});
			} else {
				for (const source of sources) {
					await attachBundle(token, metadata.storePathHash, bundle, source);
				}
			}
			await pushPathThroughTenant(
				fixtureTenant,
				token,
				metadata,
				nar,
				destination
			);
			if (attached === 'sources-and-destination') {
				await attachBundle(token, metadata.storePathHash, bundle, destination);
			}

			const drained = await drainInheritanceToCompletion();
			const list = await readFetch(
				`/cache/${destination.name}/attestations/${metadata.storePathHash}`
			);

			expect({ drained, listStatus: list.status }).toStrictEqual({
				drained: { passes: 1, cost: { ...noCost, ...cost } },
				listStatus: attached === 'none' ? StatusCodes.NOT_FOUND : StatusCodes.OK
			});
		}
	);

	it('commits a reused path without attestations and queues no inheritance', async () => {
		const destination = namedCache('unattested-reuse');
		const token = await initialiseViaWorker();
		await putWorkerTestCache(token, destination);
		const nar = await verifiableNar('unattested-reuse');
		const metadata = uploadMetadata({
			storePathHash: uniqueStorePathHash(),
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});
		await pushPathThroughTenant(fixtureTenant, token, metadata, nar);
		await drainInheritance();
		const capture = startCapture();
		try {
			await pushPathThroughTenant(
				fixtureTenant,
				token,
				metadata,
				nar,
				destination
			);
		} finally {
			capture.stop();
		}
		const commitRowsWritten = capture.logs
			.filter(
				(entry) =>
					entry.message === 'method finished' &&
					entry.properties.method === 'commit'
			)
			.map((entry) => entry.properties.rowsWritten);
		const queuedByCommit = await queuedInheritances();
		const drain = await drainInheritanceCost();

		const queueing = await runInDurableObject(
			fixtureWorkerServer(),
			async (instance, state) => {
				await state.storage.deleteAlarm();
				let cost = noCost;
				await withOperationCost(
					'test-measurement',
					() =>
						attestationsFor(instance.context).queueInheritance(
							resolvedCache(instance.context, destination),
							metadata.storePathHash,
							narInfoGenerationSchema.parse(0),
							metadata.narHash
						),
					(recorded) => {
						cost = recorded;
					}
				);

				return {
					cost,
					isAlarmArmed: (await state.storage.getAlarm()) !== null
				};
			}
		);

		expect({
			commitRowsWritten,
			queuedByCommit,
			drain,
			queueing,
			queued: await queuedInheritances()
		}).toStrictEqual({
			commitRowsWritten: [25],
			queuedByCommit: [],
			drain: { ...noCost, rowsRead: 3 },
			queueing: { cost: { ...noCost, rowsRead: 6 }, isAlarmArmed: false },
			queued: []
		});
	});

	it.each<{
		readonly source: string;
		readonly table: 'narinfo' | 'deletion' | 'inheritance';
		readonly cache: 'destination' | 'public' | 'private' | 'removed';
		readonly hasAttestations: boolean;
		readonly matchesNar: boolean;
		readonly queues: boolean;
	}>([
		{
			source: 'an attested path in a public cache',
			table: 'narinfo',
			cache: 'public',
			hasAttestations: true,
			matchesNar: true,
			queues: true
		},
		{
			source: 'an attested deletion in a public cache',
			table: 'deletion',
			cache: 'public',
			hasAttestations: true,
			matchesNar: true,
			queues: true
		},
		{
			source: 'an attested deletion in the same private cache',
			table: 'deletion',
			cache: 'destination',
			hasAttestations: true,
			matchesNar: true,
			queues: true
		},
		{
			source: 'a public cache that still waits for its own inheritance',
			table: 'inheritance',
			cache: 'public',
			hasAttestations: false,
			matchesNar: true,
			queues: true
		},
		{
			source: 'an unattested path in a public cache',
			table: 'narinfo',
			cache: 'public',
			hasAttestations: false,
			matchesNar: true,
			queues: false
		},
		{
			source: 'an unattested deletion in a public cache',
			table: 'deletion',
			cache: 'public',
			hasAttestations: false,
			matchesNar: true,
			queues: false
		},
		{
			source: 'an attested path in another private cache',
			table: 'narinfo',
			cache: 'private',
			hasAttestations: true,
			matchesNar: true,
			queues: false
		},
		{
			source: 'a private cache that still waits for its own inheritance',
			table: 'inheritance',
			cache: 'private',
			hasAttestations: false,
			matchesNar: true,
			queues: false
		},
		{
			source: 'an attested path in a removed public cache',
			table: 'narinfo',
			cache: 'removed',
			hasAttestations: true,
			matchesNar: true,
			queues: false
		},
		{
			source: 'an attested path with another NAR in a public cache',
			table: 'narinfo',
			cache: 'public',
			hasAttestations: true,
			matchesNar: false,
			queues: false
		}
	])(
		'decides whether a commit queues inheritance from $source: $queues',
		async ({ table, cache, hasAttestations, matchesNar, queues }) => {
			await initialiseViaWorker();
			const storePathHash = storePathHashSchema.parse(uniqueStorePathHash());
			const { narHash } = await verifiableNar('inheritance-decision');
			const { narHash: otherNarHash } = await verifiableNar(
				'inheritance-decision-other'
			);
			const generation = narInfoGenerationSchema.parse(1);

			const decision = await runInDurableObject(
				fixtureWorkerServer(),
				async (instance, state) => {
					const { context } = instance;
					const destination = context.cacheRepository.resolveOrCreate(
						namedCache('decision-destination'),
						'private'
					);
					const source =
						cache === 'destination'
							? destination
							: context.cacheRepository.resolveOrCreate(
									namedCache('decision-source'),
									cache === 'private' ? 'private' : 'public'
								);
					const now = isoTimestamp(new Date());
					const path = {
						cacheId: source.id,
						storePathHash,
						narHash: matchesNar ? narHash : otherNarHash
					};

					if (table === 'deletion') {
						context.db
							.insert(schema.narInfoDeletions)
							.values({ ...path, createdAt: now, hasAttestations })
							.run();
					} else {
						context.db
							.insert(schema.narInfos)
							.values({
								...path,
								storePath: storePathSchema.parse(
									`/nix/store/${storePathHash}-decision`
								),
								narSize: 1,
								referencesJson: '[]',
								createdAt: now,
								hasAttestations
							})
							.run();
					}
					if (table === 'inheritance') {
						context.db
							.insert(schema.attestationInheritances)
							.values({ ...path, generation, notBefore: now })
							.run();
					}
					if (cache === 'removed') {
						context.db
							.update(schema.cacheIdentities)
							.set({ deletedAt: now })
							.where(eq(schema.cacheIdentities.id, source.id))
							.run();
					}
					await state.storage.deleteAlarm();
					await attestationsFor(context).queueInheritance(
						destination,
						storePathHash,
						generation,
						narHash
					);

					return {
						queued: context.db
							.select({
								storePathHash: schema.attestationInheritances.storePathHash
							})
							.from(schema.attestationInheritances)
							.where(eq(schema.attestationInheritances.cacheId, destination.id))
							.all(),
						isAlarmArmed: (await state.storage.getAlarm()) !== null
					};
				}
			);

			expect(decision).toStrictEqual({
				queued: queues ? [{ storePathHash }] : [],
				isAlarmArmed: queues
			});
		}
	);

	it('continues at the next source when the row budget ends a pass', async () => {
		const { digests } = await reusedPathWithTwoSources('row-budget');

		const { passes } = await drainInheritanceToCompletion(underOneUnitOfWork);
		const references = await attestationReferenceRows();

		// Each source takes one pass. The last pass finds that the destination
		// itself is not a source.
		expect({
			passes,
			inherited: references
				.filter((row) =>
					isSameCacheScope(row.cache, namedCache('row-budget-destination'))
				)
				.map((row) => row.digest)
				.toSorted(byCodeUnit)
		}).toStrictEqual({
			passes: 3,
			inherited: digests.toSorted(byCodeUnit)
		});
	});

	it('drains the next due path after a path reaches the bundle limit', async () => {
		const { token, destination, metadata } =
			await reusedPathWithSourceBundle('bundle-limit-turn');
		await env.CUPBOARD_DB.prepare(
			`WITH RECURSIVE source(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM source WHERE n < 64) INSERT INTO attestation_ref_storage (tenant, cache_kind, store_path_hash, generation, predicate_type, digest) SELECT ?, 'default', ?, 0, ?, printf('%064x', n) FROM source`
		)
			.bind(fixtureTenant, metadata.storePathHash, predicateType)
			.run();
		const nar = await verifiableNar('bundle-limit-next');
		const next = uploadMetadata({
			storePathHash: uniqueStorePathHash(),
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});
		await pushPathThroughTenant(fixtureTenant, token, next, nar, destination);

		await drainInheritance();

		expect(await queuedInheritances()).toStrictEqual([
			{ storePathHash: metadata.storePathHash, attempts: 0 }
		]);
	});

	it('saves the cursor after every 16 source pages without a new bundle', async () => {
		const { token, destination, metadata, nar } = await pathInPublicCaches(
			'cursor-interval',
			1
		);
		await addDeletedPublicSources(metadata, 40);
		await pushPathThroughTenant(
			fixtureTenant,
			token,
			metadata,
			nar,
			destination
		);
		const batch = env.CUPBOARD_DB.batch.bind(env.CUPBOARD_DB);
		const savedPositions: number[] = [];

		await runInDurableObject(fixtureWorkerServer(), async (instance) => {
			const reading = vi
				.spyOn(env.CUPBOARD_DB, 'batch')
				.mockImplementation((statements) => {
					const queued = instance.context.db
						.select({
							sourceCacheId: schema.attestationInheritances.sourceCacheId
						})
						.from(schema.attestationInheritances)
						.get();
					savedPositions.push(queued?.sourceCacheId ?? -1);

					return batch(statements);
				});

			try {
				await attestationsFor(instance.context).drainInheritanceQueue(
					rootLogger()
				);
			} finally {
				reading.mockRestore();
			}
		});

		// The default cache and the 40 deleted sources take one page each.
		expect({
			pagesPerPosition: Map.groupBy(savedPositions, (position) => position)
				.values()
				.map((pages) => pages.length)
				.toArray(),
			queued: await queuedInheritances()
		}).toStrictEqual({ pagesPerPosition: [16, 16, 9], queued: [] });
	});

	it('searches the source indexes to decide whether a path may inherit', async () => {
		await initialiseViaWorker();
		const { narHash } = await verifiableNar('inheritance-decision-plan');
		const details = await runInDurableObject(
			fixtureWorkerServer(),
			(instance, state) => {
				const { context } = instance;
				const cache = context.cacheRepository.resolveOrCreate(
					namedCache('decision-plan'),
					'public'
				);
				const queries = attestedSourceQueries(
					context.db,
					cache.id,
					storePathHashSchema.parse(uniqueStorePathHash()),
					narHash
				);

				const planStep = z.object({ detail: z.string() });
				const bindings = z.array(z.union([z.string(), z.number()]));

				return queries.map((query) => {
					const statement = query.toSQL();
					const parameters = bindings.parse(statement.params);
					const steps = state.storage.sql
						.exec(`EXPLAIN QUERY PLAN ${statement.sql}`, ...parameters)
						.toArray();

					return steps.map((step) => planStep.parse(step).detail);
				});
			}
		);

		expect(details).toStrictEqual([
			[
				'SEARCH narinfo USING INDEX narinfo_inheritance_source_idx (store_path_hash=? AND nar_hash=?)',
				'CORRELATED SCALAR SUBQUERY 1',
				'SEARCH cache_identity USING INTEGER PRIMARY KEY (rowid=?)'
			],
			[
				'SEARCH narinfo_deletion USING INDEX narinfo_deletion_inheritance_source_idx (store_path_hash=? AND nar_hash=?)',
				'CORRELATED SCALAR SUBQUERY 1',
				'SEARCH cache_identity USING INTEGER PRIMARY KEY (rowid=?)'
			],
			[
				'SEARCH attestation_inheritance USING COVERING INDEX attestation_inheritance_path_nar_idx (store_path_hash=? AND nar_hash=?)',
				'CORRELATED SCALAR SUBQUERY 1',
				'SEARCH cache_identity USING INTEGER PRIMARY KEY (rowid=?)'
			]
		]);
	});

	it('flags the path when the write of its reference to D1 fails', async () => {
		const { metadata, digest } = await committedPathBundle();
		const committed = await attestationFlags();
		const isRefused = await runInDurableObject(
			fixtureWorkerServer(),
			async (instance, state) => {
				const context = new ServerContext(state, {
					...instance.context.env,
					CUPBOARD_DB: flakyD1(env.CUPBOARD_DB, {
						failures: 1,
						matches: (query) =>
							query.startsWith('insert into "attestation_ref_storage"')
					})
				});

				try {
					await new AttestationCasService(context).reserveReferenceAndCharge(
						{
							cache: defaultCacheScope,
							storePathHash: storePathHashSchema.parse(metadata.storePathHash),
							generation: narInfoGenerationSchema.parse(0),
							predicateType: predicateTypeSchema.parse(predicateType),
							digest
						},
						1,
						1
					);

					return false;
				} catch {
					return true;
				}
			}
		);

		expect({
			committed,
			isRefused,
			references: await attestationReferenceRows(),
			afterFailure: await attestationFlags()
		}).toStrictEqual({
			committed: { paths: [false], deletions: [] },
			isRefused: true,
			references: [],
			afterFailure: { paths: [true], deletions: [] }
		});
	});

	it('flags a destination that inherited and keeps the flag in its deletion', async () => {
		const { destination, metadata } =
			await reusedPathWithSourceBundle('inherited-flag');
		const queued = await attestationFlags();
		await drainInheritance();
		const inherited = await attestationFlags();
		await runInDurableObject(fixtureWorkerServer(), (instance) => {
			const { context } = instance;
			const cache = resolvedCache(context, destination);
			const row = context.db
				.select()
				.from(schema.narInfos)
				.where(eq(schema.narInfos.cacheId, cache.id))
				.get();

			if (row === undefined) {
				throw new TypeError('The destination must have the path.');
			}

			// The caller can have read the row before an attach set the flag.
			deletionQueueFor(context).removeNarInfoRow(context.db, {
				...row,
				hasAttestations: false
			});
		});

		expect({
			storePathHash: metadata.storePathHash,
			queued,
			inherited,
			removed: await attestationFlags()
		}).toStrictEqual({
			storePathHash: metadata.storePathHash,
			queued: { paths: [true, false], deletions: [] },
			inherited: { paths: [true, true], deletions: [] },
			removed: { paths: [true], deletions: [true] }
		});
	});

	it('keeps an unattested path unflagged when it is deleted', async () => {
		const { metadata } = await committedPathBundle();
		const wasRemoved = await runInDurableObject(
			fixtureWorkerServer(),
			(instance) => {
				const { context } = instance;
				const row = context.db.select().from(schema.narInfos).get();

				if (row === undefined) {
					throw new TypeError('The path must be committed.');
				}

				return deletionQueueFor(context).removeNarInfoRow(context.db, row);
			}
		);

		expect({
			storePathHash: metadata.storePathHash,
			wasRemoved,
			flags: await attestationFlags()
		}).toStrictEqual({
			storePathHash: metadata.storePathHash,
			wasRemoved: true,
			flags: { paths: [], deletions: [false] }
		});
	});

	it('inherits for the committed path, not for the identity in a batch entry', async () => {
		const destination = namedCache('batch-identity');
		const token = await initialiseViaWorker();
		await putWorkerTestCache(token, destination);
		const sourceNar = await verifiableNar('batch-identity-source');
		const targetNar = await verifiableNar('batch-identity-target');
		const source = uploadMetadata({
			storePathHash: uniqueStorePathHash(),
			narHash: sourceNar.narHash,
			narSize: sourceNar.narSize,
			fileHash: sourceNar.fileHash,
			fileSize: sourceNar.narBytes.byteLength
		});
		const target = uploadMetadata({
			storePathHash: uniqueStorePathHash(),
			narHash: targetNar.narHash,
			narSize: targetNar.narSize,
			fileHash: targetNar.fileHash,
			fileSize: targetNar.narBytes.byteLength
		});
		const targetBundle = sigstoreBundleBytes(narDigestHex(targetNar.narHash));
		const targetDigest = sha256HexDigestSchema.parse(
			await sha256HexBytes(targetBundle)
		);
		await pushPathThroughTenant(fixtureTenant, token, source, sourceNar);
		await attachBundle(
			token,
			source.storePathHash,
			sigstoreBundleBytes(narDigestHex(sourceNar.narHash))
		);
		await pushPathThroughTenant(fixtureTenant, token, target, targetNar);
		await attachBundle(token, target.storePathHash, targetBundle);
		await drainInheritance();
		const negotiated = await tenantFetch(
			fixtureTenant,
			cacheScopedPath(destination, '/uploads'),
			token,
			{
				body: JSON.stringify({
					pushId: await testPushIdFor(fixtureTenant),
					paths: [uploadPathNegotiation(target)]
				}),
				headers: { 'content-type': 'application/json' },
				method: 'POST'
			}
		);
		const [decision] = z
			.tuple([uploadDecisionSchema])
			.parse(
				uploadNegotiateResponseSchema.parse(await negotiated.json()).uploads
			);

		if (decision.action !== 'commit') {
			throw new Error(`expected a reuse commit, got ${decision.action}`);
		}

		const session = commitSessionFromResponse(
			await tenantFetch(
				fixtureTenant,
				cacheScopedPath(destination, '/commit'),
				token,
				{ headers: { upgrade: 'websocket' } }
			)
		);
		// A batch entry is client-supplied. This one specifies the source path and
		// NAR, not those of its pending upload.
		session.send({
			op: 'commit-batch',
			commits: [
				{
					uploadId: decision.uploadId,
					storePathHash: source.storePathHash,
					narHash: source.narHash
				}
			]
		});
		const frame = await session.nextFrame();
		session.socket.close();
		const queued = await queuedInheritances();
		await drainInheritance();
		const list = await readFetch(
			`/cache/${destination.name}/attestations/${target.storePathHash}`
		);

		expect({
			frame: frame.ev,
			queued,
			listStatus: list.status,
			listed: list.ok
				? attestationListSchema
						.parse(await list.json())
						.attestations.map((attestation) => attestation.digest)
				: []
		}).toStrictEqual({
			frame: 'settled',
			queued: [{ storePathHash: target.storePathHash, attempts: 0 }],
			listStatus: StatusCodes.OK,
			listed: [targetDigest]
		});
	});

	it.each(['suspended', 'offboarding'] as const)(
		'does not attempt inheritance while the tenant is %s',
		async (status) => {
			const { metadata } = await reusedPathWithSourceBundle(`paused-${status}`);
			const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
			const tenant = eq(d1Schema.tenant.id, fixtureTenant);
			const work = vi.spyOn(AttestationsService.prototype, 'inheritFromTenant');
			try {
				await database.update(d1Schema.tenant).set({ status }).where(tenant);
				expect({
					drained: await drainInheritance(),
					workCalls: work.mock.calls.length,
					queued: await queuedInheritances()
				}).toStrictEqual({
					drained: 'progressed',
					workCalls: 0,
					queued: [{ storePathHash: metadata.storePathHash, attempts: 0 }]
				});
			} finally {
				work.mockRestore();
				await database
					.update(d1Schema.tenant)
					.set({ status: 'active' })
					.where(tenant);
				await drainInheritance();
			}
		}
	);

	it('retries an inheritance whose source bundle is demoted before the reserve batch', async () => {
		const { destination, metadata, digest } = await reusedPathWithSourceBundle(
			'inheritance-demoted'
		);
		const inherit = vi.spyOn(
			AttestationsService.prototype,
			'inheritFromTenant'
		);
		const interleaving = interleaveBeforeInsert('attestation_ref_storage', () =>
			casObjectVersionChanges.demoted(digest)
		);
		let attempts: unknown[];

		try {
			await drainInheritance();
		} finally {
			attempts = [...inherit.mock.settledResults];
			interleaving.restore();
			inherit.mockRestore();
		}

		const references = await attestationReferenceRows();
		const queued = await queuedInheritances();
		await makeQueuedInheritancesDue();
		const retried = await drainInheritance();

		expect({
			hasInterleaved: interleaving.hasInterleaved(),
			attempts,
			inherited: references.filter((row) =>
				isSameCacheScope(row.cache, destination)
			),
			queued,
			retry: { progress: retried, queued: await queuedInheritances() }
		}).toStrictEqual({
			hasInterleaved: true,
			attempts: [
				{
					type: 'rejected',
					value: new AttestationInheritanceSourceChangedError(digest)
				}
			],
			inherited: [],
			queued: [{ storePathHash: metadata.storePathHash, attempts: 1 }],
			retry: { progress: 'progressed', queued: [] }
		});
	});

	it('does not duplicate an inheritance attempt during an overlapping claimed attempt', async () => {
		const { metadata } = await reusedPathWithSourceBundle('overlapping-retry');
		const entered = Promise.withResolvers<undefined>();
		const resume = Promise.withResolvers<undefined>();
		const work = vi
			.spyOn(AttestationsService.prototype, 'inheritFromTenant')
			.mockImplementationOnce(async () => {
				entered.resolve(undefined);
				await resume.promise;
				throw new Error('provider request failed');
			});
		try {
			const results = await runInDurableObject(
				fixtureWorkerServer(),
				async (instance) => {
					const service = attestationsFor(instance.context);
					const first = service.drainInheritanceQueue(rootLogger());
					await entered.promise;
					const second = await service.drainInheritanceQueue(rootLogger());
					resume.resolve(undefined);
					return { first: await first, second };
				}
			);
			expect({
				results,
				workCalls: work.mock.calls.length,
				queued: await queuedInheritances()
			}).toStrictEqual({
				results: {
					first: { progress: 'progressed', dequeued: [] },
					second: { progress: 'stalled', dequeued: [] }
				},
				workCalls: 1,
				queued: [{ storePathHash: metadata.storePathHash, attempts: 1 }]
			});
		} finally {
			resume.resolve(undefined);
			work.mockRestore();
			await makeQueuedInheritancesDue();
			await drainInheritance();
		}
	});

	it.each(['source lookup', 'list write'] as const)(
		'does not overwrite a replacement claim while %s awaits D1',
		async (boundary) => {
			const { destination, metadata } = await reusedPathWithSourceBundle(
				`claim-owner-${boundary.replaceAll(' ', '-')}`
			);
			const result = await runInDurableObject(
				fixtureWorkerServer(),
				async (instance, state) => {
					const table = schema.attestationInheritances;
					const cache = resolvedCache(instance.context, destination);
					const filter = and(
						eq(table.cacheId, cache.id),
						eq(table.storePathHash, metadata.storePathHash)
					);
					instance.context.db
						.update(table)
						.set({ claimOwner: 'previous-owner' })
						.where(filter)
						.run();
					let replacement: typeof table.$inferSelect | undefined;
					const queryPrefix =
						boundary === 'source lookup'
							? 'select "generation"'
							: 'select "attestation_ref_storage"."digest"';
					const replaceClaim = () => {
						instance.context.db
							.update(table)
							.set({ claimOwner: 'replacement-owner' })
							.where(filter)
							.run();
						replacement = instance.context.db
							.select()
							.from(table)
							.where(filter)
							.get();
					};
					// The query can run on its own or in a batch, so replace the claim
					// before either one sends it.
					const matching = new WeakSet<D1PreparedStatement>();
					const wrap = (
						statement: D1PreparedStatement,
						query: string
					): D1PreparedStatement => {
						const wrapped = new Proxy(statement, {
							get(source, field) {
								if (field === 'bind') {
									return (...values: unknown[]) =>
										wrap(source.bind(...values), query);
								}
								if (field === 'raw' && query.startsWith(queryPrefix)) {
									return async () => {
										replaceClaim();
										return source.raw();
									};
								}
								const value: unknown = Reflect.get(source, field, source);
								return typeof value === 'function'
									? (...arguments_: unknown[]): unknown =>
											Reflect.apply(value, source, arguments_)
									: value;
							}
						});
						if (query.startsWith(queryPrefix)) {
							matching.add(wrapped);
						}
						return wrapped;
					};
					const binding = new Proxy(env.CUPBOARD_DB, {
						get(target, field) {
							if (field === 'prepare') {
								return (query: string) => wrap(target.prepare(query), query);
							}
							if (field === 'batch') {
								return async (statements: D1PreparedStatement[]) => {
									if (statements.some((statement) => matching.has(statement))) {
										replaceClaim();
									}
									return target.batch(statements);
								};
							}
							const value: unknown = Reflect.get(target, field, target);
							return typeof value === 'function'
								? (...arguments_: unknown[]): unknown =>
										Reflect.apply(value, target, arguments_)
								: value;
						}
					});
					const context = new ServerContext(state, {
						...instance.context.env,
						CUPBOARD_DB: binding
					});
					const inherited = await attestationsFor(context).inheritFromTenant(
						rootLogger(),
						{
							cache,
							storePathHash: metadata.storePathHash,
							generation: narInfoGenerationSchema.parse(0),
							narHash: metadata.narHash,
							claimOwner: 'previous-owner'
						}
					);
					const queue = instance.context.db
						.select()
						.from(table)
						.where(filter)
						.get();
					instance.context.db
						.update(table)
						.set({ claimOwner: sql`null` })
						.where(filter)
						.run();
					return {
						replaced: replacement !== undefined,
						inherited,
						queue,
						replacement
					};
				}
			);
			expect(result).toStrictEqual({
				replaced: true,
				inherited: 'superseded',
				queue: result.replacement,
				replacement: result.replacement
			});
			await drainInheritance();
		}
	);

	it.each(['attempt-limit', 'eligible-age-limit'] as const)(
		'exhausts inheritance after %s with safe seven-day diagnostics and no client reset',
		async (bound) => {
			const { destination, metadata } = await reusedPathWithSourceBundle(
				`bounded-${bound}`
			);
			const now = new Date();
			vi.useFakeTimers();
			vi.setSystemTime(now);
			const row = await runInDurableObject(
				fixtureWorkerServer(),
				(instance) => {
					const cacheId =
						instance.context.cacheRepository.require(destination).id;
					const filter = and(
						eq(schema.attestationInheritances.cacheId, cacheId),
						eq(
							schema.attestationInheritances.storePathHash,
							metadata.storePathHash
						)
					);
					return instance.context.db
						.update(schema.attestationInheritances)
						.set({
							attempts: bound === 'attempt-limit' ? 11 : 0,
							retryStartedActiveMs: 0
						})
						.where(filter)
						.returning()
						.all()
						.at(0);
				}
			);

			if (row === undefined) {
				throw new Error('The fixture needs its queued inheritance row.');
			}
			await drizzleD1(env.CUPBOARD_DB)
				.update(d1Schema.tenant)
				.set({
					retryActiveElapsedMs: bound === 'eligible-age-limit' ? 86_400_000 : 0,
					retryActiveSinceMs: sql`null`
				})
				.run();
			const failure = vi
				.spyOn(AttestationsService.prototype, 'inheritFromTenant')
				.mockRejectedValue(
					new Error('https://provider.invalid/private?token=sensitive')
				);
			const capture = startCapture();
			try {
				await drainInheritance();
				await runInDurableObject(fixtureWorkerServer(), (instance) =>
					attestationsFor(instance.context).queueInheritance(
						instance.context.cacheRepository.require(destination),
						row.storePathHash,
						row.generation,
						row.narHash
					)
				);
			} finally {
				capture.stop();
			}
			const diagnostics = await runInDurableObject(
				fixtureWorkerServer(),
				(instance) =>
					instance.context.db
						.select()
						.from(schema.attestationInheritanceFailures)
						.where(
							and(
								eq(schema.attestationInheritanceFailures.cacheId, row.cacheId),
								eq(
									schema.attestationInheritanceFailures.storePathHash,
									row.storePathHash
								)
							)
						)
						.all()
			);
			const queued = await queuedInheritances();
			const expiresAt = isoTimestamp(
				new Date(now.getTime() + 7 * 24 * 60 * 60_000)
			);
			expect({
				queued: queued.filter(
					(queued) => queued.storePathHash === metadata.storePathHash
				),
				diagnostics,
				attempts: failure.mock.calls.length,
				warnings: capture.logs
					.filter((entry) => entry.level === 'warning')
					.map((entry) => ({
						message: entry.message,
						properties: entry.properties
					}))
			}).toStrictEqual({
				queued: [],
				diagnostics: [
					{
						cacheId: row.cacheId,
						storePathHash: row.storePathHash,
						generation: row.generation,
						category: 'inheritance-failed',
						exhaustion: bound,
						failures: bound === 'attempt-limit' ? 12 : 0,
						exhaustedAt: isoTimestamp(now),
						expiresAt
					}
				],
				attempts: bound === 'attempt-limit' ? 1 : 0,
				warnings: [
					{
						message: 'attestation inheritance exhausted',
						properties: {
							cacheId: row.cacheId,
							storePathHash: row.storePathHash,
							generation: row.generation,
							category: 'inheritance-failed',
							exhaustion: bound,
							failures: bound === 'attempt-limit' ? 12 : 0
						}
					}
				]
			});
			vi.setSystemTime(new Date(now.getTime() + 7 * 24 * 60 * 60_000));
			await drainInheritance();
			await runInDurableObject(fixtureWorkerServer(), (instance) =>
				attestationsFor(instance.context).queueInheritance(
					instance.context.cacheRepository.require(destination),
					row.storePathHash,
					row.generation,
					row.narHash
				)
			);
			const expired = await runInDurableObject(
				fixtureWorkerServer(),
				(instance) => {
					const filter = and(
						eq(schema.attestationInheritanceFailures.cacheId, row.cacheId),
						eq(
							schema.attestationInheritanceFailures.storePathHash,
							row.storePathHash
						)
					);
					return instance.context.db
						.select()
						.from(schema.attestationInheritanceFailures)
						.where(filter)
						.all();
				}
			);
			const afterExpiry = await queuedInheritances();
			expect({
				diagnostics: expired,
				queued: afterExpiry.filter(
					(queued) => queued.storePathHash === metadata.storePathHash
				),
				attempts: failure.mock.calls.length
			}).toStrictEqual({
				diagnostics: [],
				queued: [],
				attempts: bound === 'attempt-limit' ? 1 : 0
			});
		}
	);

	it('retries inheritance after a failed attempt and after running out of subrequests', async () => {
		const destination = namedCache('reuse-after-attestation-error');
		const token = await initialiseViaWorker();
		await putWorkerTestCache(token, destination);
		const nar = await verifiableNar('reuse-attestation-error');
		const metadata = uploadMetadata({
			storePathHash: uniqueStorePathHash(),
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});
		await pushPathThroughTenant(fixtureTenant, token, metadata, nar);
		await attachBundle(
			token,
			metadata.storePathHash,
			sigstoreBundleBytes(narDigestHex(nar.narHash))
		);
		// Drain the source cache's own queued path, so that only the destination
		// remains queued.
		await drainInheritance();
		await pushPathThroughTenant(
			fixtureTenant,
			token,
			metadata,
			nar,
			destination
		);
		const narInfo = await readFetch(
			`/cache/${destination.name}/${metadata.storePathHash}.narinfo`
		);
		const inheritance = vi
			.spyOn(AttestationsService.prototype, 'inheritFromTenant')
			.mockRejectedValueOnce(new Error('attestation lookup failed'));
		const listStatus = async () => {
			const response = await readFetch(
				`/cache/${destination.name}/attestations/${metadata.storePathHash}`
			);

			return response.status;
		};

		try {
			const failed = await drainInheritance();
			const afterFailure = await queuedInheritances();
			await makeQueuedInheritancesDue();
			// Leave the drain enough subrequests for the source lookup and the
			// list write, but not for the bundle.
			const exhausted = await runInDurableObject(
				fixtureWorkerServer(),
				(instance) =>
					withSubrequestSlice(
						() =>
							attestationsFor(instance.context).drainInheritanceQueue(
								rootLogger()
							),
						{
							subrequests:
								subrequestSliceReserve +
								inheritanceLookupSubrequests +
								inheritanceListSubrequests,
							reserve: subrequestSliceReserve
						}
					)
			);
			const afterExhaustion = await queuedInheritances();
			const listAfterExhaustion = await listStatus();
			const completed = await drainInheritance();

			expect({
				narInfoStatus: narInfo.status,
				failed,
				afterFailure,
				exhausted,
				afterExhaustion,
				listAfterExhaustion,
				completed,
				queued: await queuedInheritances(),
				listStatus: await listStatus()
			}).toStrictEqual({
				narInfoStatus: StatusCodes.OK,
				failed: 'progressed',
				afterFailure: [{ storePathHash: metadata.storePathHash, attempts: 1 }],
				exhausted: { progress: 'progressed', dequeued: [] },
				afterExhaustion: [
					{ storePathHash: metadata.storePathHash, attempts: 1 }
				],
				listAfterExhaustion: StatusCodes.NOT_FOUND,
				completed: 'progressed',
				queued: [],
				listStatus: StatusCodes.OK
			});
		} finally {
			inheritance.mockRestore();
		}
	});

	it('writes the list when an interrupted attempt left references without it', async () => {
		const { destination, metadata, digest } = await reusedPathWithSourceBundle(
			'interrupted-inheritance'
		);

		// Reproduce an attempt that the runtime stopped after it referenced the
		// bundle and before it wrote the list.
		await runInDurableObject(fixtureWorkerServer(), async (instance) => {
			await new AttestationCasService(
				instance.context
			).reserveReferenceAndCharge(
				{
					cache: destination,
					storePathHash: metadata.storePathHash,
					generation: narInfoGenerationSchema.parse(0),
					predicateType: predicateTypeSchema.parse(predicateType),
					digest
				},
				1,
				await casIncarnation(digest)
			);
		});
		const listBeforeDrain = await readFetch(
			`/cache/${destination.name}/attestations/${metadata.storePathHash}`
		);
		await drainInheritance();
		const list = await readFetch(
			`/cache/${destination.name}/attestations/${metadata.storePathHash}`
		);

		expect({
			listStatusBeforeDrain: listBeforeDrain.status,
			queued: await queuedInheritances(),
			listed: list.ok
				? attestationListSchema
						.parse(await list.json())
						.attestations.map((attestation) => attestation.digest)
				: []
		}).toStrictEqual({
			listStatusBeforeDrain: StatusCodes.NOT_FOUND,
			queued: [],
			listed: [digest]
		});
	});

	it('adds a bundle that an interrupted attempt referenced to a list that already exists', async () => {
		const { token, destination, metadata, digest } =
			await reusedPathWithSourceBundle('interrupted-with-list');
		const ownBundle = sigstoreBundleBytes(
			narDigestHex(metadata.narHash),
			buildOriginPredicateType
		);
		const ownDigest = sha256HexDigestSchema.parse(
			await sha256HexBytes(ownBundle)
		);
		await attachBundle(token, metadata.storePathHash, ownBundle, destination);
		const incarnation = await casIncarnation(digest);
		await runInDurableObject(fixtureWorkerServer(), (instance) =>
			new AttestationCasService(instance.context).reserveReferenceAndCharge(
				{
					cache: destination,
					storePathHash: metadata.storePathHash,
					generation: narInfoGenerationSchema.parse(0),
					predicateType: predicateTypeSchema.parse(predicateType),
					digest
				},
				1,
				incarnation
			)
		);
		const listed = async () => {
			const list = await readFetch(
				`/cache/${destination.name}/attestations/${metadata.storePathHash}`
			);

			return attestationListSchema
				.parse(await list.json())
				.attestations.map((attestation) => attestation.digest);
		};
		const listedBeforeDrain = await listed();

		await drainInheritance();

		expect({
			listedBeforeDrain,
			queued: await queuedInheritances(),
			listed: await listed()
		}).toStrictEqual({
			listedBeforeDrain: [ownDigest],
			queued: [],
			listed: [ownDigest, digest]
		});
	});

	it('writes the list on a retry after the source of an inherited bundle is gone', async () => {
		const { destination, metadata, digest } = await reusedPathWithSourceBundle(
			'list-without-source'
		);
		const listWrite = vi
			.spyOn(AttestationsService.prototype, 'materialiseList')
			.mockRejectedValueOnce(new Error('attestation list write failed'));

		const failed = await drainInheritance();
		listWrite.mockRestore();
		const queuedAfterFailure = await queuedInheritances();
		const listAfterFailure = await readFetch(
			`/cache/${destination.name}/attestations/${metadata.storePathHash}`
		);
		// The source path's references go before the retry.
		await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
			.delete(d1Schema.attestationReference)
			.where(
				and(
					eq(d1Schema.attestationReference.tenant, fixtureTenant),
					eq(d1Schema.attestationReference.cacheKind, 'default'),
					eq(
						d1Schema.attestationReference.storePathHash,
						metadata.storePathHash
					)
				)
			);
		await makeQueuedInheritancesDue();
		const retried = await drainInheritance();
		const list = await readFetch(
			`/cache/${destination.name}/attestations/${metadata.storePathHash}`
		);

		expect({
			failed,
			queuedAfterFailure,
			listStatusAfterFailure: listAfterFailure.status,
			retried,
			queued: await queuedInheritances(),
			listed: list.ok
				? attestationListSchema
						.parse(await list.json())
						.attestations.map((attestation) => attestation.digest)
				: []
		}).toStrictEqual({
			failed: 'progressed',
			queuedAfterFailure: [
				{ storePathHash: metadata.storePathHash, attempts: 1 }
			],
			listStatusAfterFailure: StatusCodes.NOT_FOUND,
			retried: 'progressed',
			queued: [],
			listed: [digest]
		});
	});

	it('keeps the alarm armed for a retry when an earlier alarm runs, and retries through the alarm', async () => {
		const { destination, metadata } =
			await reusedPathWithSourceBundle('retry-alarm');
		const failing = vi
			.spyOn(AttestationsService.prototype, 'inheritFromTenant')
			.mockRejectedValueOnce(new Error('attestation lookup failed'));

		const retry = await runInDurableObject(
			fixtureWorkerServer(),
			async (instance, state) => {
				await attestationsFor(instance.context).drainInheritanceQueue(
					rootLogger()
				);
				failing.mockRestore();
				const [queued] = instance.context.db
					.select({ notBefore: schema.attestationInheritances.notBefore })
					.from(schema.attestationInheritances)
					.all();
				// An earlier alarm, such as one that a commit arms, runs first.
				// Workerd clears the deadline when it delivers an alarm.
				await state.storage.deleteAlarm();
				await testWorkerServer(instance).runAlarmPass();

				return {
					retryAt:
						queued === undefined ? undefined : Date.parse(queued.notBefore),
					armedAt: await state.storage.getAlarm()
				};
			}
		);
		await makeQueuedInheritancesDue();
		const cursor = await runInDurableObject(
			fixtureWorkerServer(),
			async (instance, state) => {
				// Start the rotation at the inheritance pass.
				await state.storage.put(
					maintenancePassCursorKey,
					'read-authority-demotion'
				);
				await testWorkerServer(instance).runAlarmPass();

				return state.storage.get(maintenancePassCursorKey);
			}
		);
		const list = await readFetch(
			`/cache/${destination.name}/attestations/${metadata.storePathHash}`
		);

		expect({
			armedAt: retry.armedAt,
			cursor,
			queued: await queuedInheritances(),
			listStatus: list.status
		}).toStrictEqual({
			armedAt: retry.retryAt,
			cursor: 'attestation-inheritance',
			queued: [],
			listStatus: StatusCodes.OK
		});
	});

	it('keeps a path queued after repeated transient failures', async () => {
		const { destination, metadata } = await reusedPathWithSourceBundle(
			'abandoned-inheritance'
		);
		const failing = vi
			.spyOn(AttestationsService.prototype, 'inheritFromTenant')
			.mockRejectedValue(new Error('attestation lookup failed'));
		const attempts: number[][] = [];
		const calls = await (async () => {
			try {
				for (let attempt = 1; attempt <= 6; attempt += 1) {
					await drainInheritance();
					const queued = await queuedInheritances();
					attempts.push(queued.map((row) => row.attempts));
					await makeQueuedInheritancesDue();
				}

				return failing.mock.calls.length;
			} finally {
				failing.mockRestore();
			}
		})();

		const list = await readFetch(
			`/cache/${destination.name}/attestations/${metadata.storePathHash}`
		);

		expect({
			calls,
			attempts,
			listStatus: list.status
		}).toStrictEqual({
			calls: 6,
			attempts: [[1], [2], [3], [4], [5], [6]],
			listStatus: StatusCodes.NOT_FOUND
		});
	});

	it('inherits a public source bundle when its path is collected before the drain', async () => {
		const { destination, metadata, digest } = await reusedPathWithSourceBundle(
			'source-collected-before-inheritance'
		);
		const first = await runInDurableObject(
			fixtureWorkerServer(),
			async (instance) => {
				const cache = resolvedCache(instance.context);
				instance.context.db
					.delete(schema.narInfos)
					.where(
						and(
							eq(schema.narInfos.cacheId, cache.id),
							eq(schema.narInfos.storePathHash, metadata.storePathHash)
						)
					)
					.run();
				instance.context.db
					.insert(schema.narInfoDeletions)
					.values({
						cacheId: cache.id,
						storePathHash: metadata.storePathHash,
						generation: narInfoGenerationSchema.parse(0),
						narHash: metadata.narHash,
						createdAt: isoTimestamp(new Date())
					})
					.run();
				const narInfoObjects = new NarInfoObjectsService(instance.context);
				const attestationCas = new AttestationCasService(instance.context);
				const attestations = attestationsFor(instance.context);
				const deletionQueue = new DeletionQueueService(
					instance.context,
					attestationCas,
					attestations,
					narInfoObjects
				);
				return instance.context.criticalSection(() =>
					deletionQueue.flushQueuedNarInfoDeletions()
				);
			}
		);
		await drainInheritance();
		const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
		const references = await database
			.select({
				cacheKind: d1Schema.attestationReference.cacheKind,
				cacheName: d1Schema.attestationReference.cacheName,
				digest: d1Schema.attestationReference.digest
			})
			.from(d1Schema.attestationReference)
			.where(eq(d1Schema.attestationReference.digest, digest));
		const list = await readFetch(
			`/cache/${destination.name}/attestations/${metadata.storePathHash}`
		);
		expect({
			first,
			references: references.map((row) => ({
				...row,
				cacheName: row.cacheName ?? 'default'
			})),
			listStatus: list.status
		}).toStrictEqual({
			first: 0,
			references: [
				{ cacheKind: 'default', cacheName: 'default', digest },
				{ cacheKind: 'named', cacheName: destination.name, digest }
			],
			listStatus: StatusCodes.OK
		});
		const retired = await runInDurableObject(
			fixtureWorkerServer(),
			(instance) => {
				const narInfoObjects = new NarInfoObjectsService(instance.context);
				const attestationCas = new AttestationCasService(instance.context);
				const deletionQueue = new DeletionQueueService(
					instance.context,
					attestationCas,
					attestationsFor(instance.context),
					narInfoObjects
				);
				return instance.context.criticalSection(() =>
					deletionQueue.flushQueuedNarInfoDeletions()
				);
			}
		);
		const remaining = await database
			.select({
				cacheKind: d1Schema.attestationReference.cacheKind,
				cacheName: d1Schema.attestationReference.cacheName,
				digest: d1Schema.attestationReference.digest
			})
			.from(d1Schema.attestationReference)
			.where(eq(d1Schema.attestationReference.digest, digest));
		const destinationList = await readFetch(
			`/cache/${destination.name}/attestations/${metadata.storePathHash}`
		);
		expect({
			retired,
			remaining,
			destinationListStatus: destinationList.status
		}).toStrictEqual({
			retired: 1,
			remaining: [{ cacheKind: 'named', cacheName: destination.name, digest }],
			destinationListStatus: StatusCodes.OK
		});
	});

	it.each(['pending', 'committed'] as const)(
		'inherits from an explicitly deleted public source for a $0 destination',
		async (phase) => {
			let deleted:
				| Awaited<ReturnType<DeletionQueueService['deleteStorePath']>>
				| undefined;
			const { token, destination, metadata, digest } =
				await reusedPathWithSourceBundle(
					'source-explicitly-deleted',
					'private',
					phase === 'pending'
						? async (storePathHash) => {
								deleted = await deleteFixtureSource(storePathHash);
							}
						: undefined
				);
			if (phase === 'committed') {
				deleted = await deleteFixtureSource(metadata.storePathHash);
			}

			const sourcePaths = [
				`/${metadata.storePathHash}.narinfo`,
				`/${await currentNarObjectKey(metadata.narHash)}`,
				`/attestations/${metadata.storePathHash}`,
				`/attestation-bundles/${digest}`
			];
			for (const method of ['GET', 'HEAD']) {
				for (const authentication of ['anonymous', 'authenticated']) {
					const headers: HeadersInit =
						authentication === 'authenticated'
							? { authorization: `Bearer ${token}` }
							: {};
					const responses = await Promise.all(
						sourcePaths.map((path) =>
							readFetch(path, { init: { method, headers } })
						)
					);
					expect(responses.map((response) => response.status)).toStrictEqual([
						404, 404, 404, 404
					]);
				}
			}

			const later = namedCache('accepted-after-deletion');
			await putWorkerTestCache(token, later);
			await pushPathThroughTenant(
				fixtureTenant,
				token,
				metadata,
				await verifiableNar('source-explicitly-deleted'),
				later
			);
			await drainInheritance();
			await drainInheritance();
			const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
			const references = await database
				.select({
					cacheKind: d1Schema.attestationReference.cacheKind,
					digest: d1Schema.attestationReference.digest
				})
				.from(d1Schema.attestationReference)
				.where(eq(d1Schema.attestationReference.digest, digest));
			const list = await readFetch(
				`/cache/${destination.name}/attestations/${metadata.storePathHash}`,
				{ init: { headers: { authorization: `Bearer ${token}` } } }
			);
			const bundle = await readFetch(
				`/cache/${destination.name}/attestation-bundles/${digest}`,
				{ init: { headers: { authorization: `Bearer ${token}` } } }
			);
			expect(new Uint8Array(await bundle.arrayBuffer())).toStrictEqual(
				sigstoreBundleBytes(narDigestHex(metadata.narHash))
			);
			expect({
				deleted,
				references,
				listStatus: list.status,
				protections: await runInDurableObject(
					fixtureWorkerServer(),
					(instance) =>
						instance.context.db
							.select()
							.from(schema.attestationInheritances)
							.all()
				)
			}).toStrictEqual({
				deleted: {
					storePathHash: metadata.storePathHash,
					deleted: true,
					narScheduledForDeletion: false
				},
				references: [
					{ cacheKind: 'default', digest },
					{ cacheKind: 'named', digest }
				],
				listStatus: StatusCodes.OK,
				protections: []
			});
			const retired = await flushDeletionQueue();
			const remaining = await database
				.select({
					cacheKind: d1Schema.attestationReference.cacheKind,
					digest: d1Schema.attestationReference.digest
				})
				.from(d1Schema.attestationReference)
				.where(eq(d1Schema.attestationReference.digest, digest));
			const listAfter = await readFetch(
				`/cache/${destination.name}/attestations/${metadata.storePathHash}`,
				{ init: { headers: { authorization: `Bearer ${token}` } } }
			);
			const bundleAfter = await readFetch(
				`/cache/${destination.name}/attestation-bundles/${digest}`,
				{ init: { headers: { authorization: `Bearer ${token}` } } }
			);
			expect({
				retired,
				remaining,
				listStatus: listAfter.status,
				bundle: new Uint8Array(await bundleAfter.arrayBuffer())
			}).toStrictEqual({
				retired: 1,
				remaining: [{ cacheKind: 'named', digest }],
				listStatus: StatusCodes.OK,
				bundle: sigstoreBundleBytes(narDigestHex(metadata.narHash))
			});
		}
	);

	it.each(['before', 'after'] as const)(
		'recovers protected inheritance after a $0 pending-clear storage fault',
		async (boundary) => {
			const { token, metadata, bundle, digest } = await committedPathBundle();
			await attachBundle(token, metadata.storePathHash, bundle);
			await drainInheritance();
			const destination = namedCache('pending-clear-recovery');
			await putWorkerTestCache(token, destination, 'private');
			const negotiated = await authorisedWorkerFetch(
				`/cache/${destination.name}/uploads`,
				token,
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						pushId: await testPushIdFor(fixtureTenant),
						paths: [uploadPathNegotiation(metadata)]
					})
				}
			);
			const decision = z
				.tuple([uploadDecisionSchema])
				.parse(
					uploadNegotiateResponseSchema.parse(await negotiated.json()).uploads
				)[0];
			if (decision.action !== 'commit') {
				throw new Error('The destination must reuse the canonical NAR.');
			}
			await deleteFixtureSource(metadata.storePathHash);
			await runInDurableObject(fixtureWorkerServer(), (_instance, state) => {
				state.storage.sql.exec(
					`CREATE TRIGGER pending_clear_fault ${boundary} DELETE ON pending_upload BEGIN SELECT RAISE(ABORT, 'pending clear fault'); END`
				);
			});
			await expect(
				commitUploadViaWorker(token, decision.uploadId, {
					tenant: fixtureTenant,
					cache: destination
				})
			).rejects.toThrow();
			const persisted = await runInDurableObject(
				fixtureWorkerServer(),
				(instance, state) => {
					const cache = resolvedCache(instance.context, destination);
					const pending = instance.context.db
						.select()
						.from(schema.pendingUploads)
						.where(eq(schema.pendingUploads.id, decision.uploadId))
						.get();
					const queue = instance.context.db
						.select()
						.from(schema.attestationInheritances)
						.where(eq(schema.attestationInheritances.cacheId, cache.id))
						.get();
					if (pending === undefined || queue === undefined) {
						throw new Error(
							'Pending work and inheritance must both be durable before clearing.'
						);
					}
					state.storage.sql.exec('DROP TRIGGER pending_clear_fault');
					return { pending, queue };
				}
			);
			expect({
				uploadId: persisted.queue.acceptedUploadId,
				acceptedSequence: persisted.queue.acceptedSequence,
				acceptedExpiresAt: persisted.queue.acceptedExpiresAt,
				commitStartedSequence: persisted.queue.commitStartedSequence
			}).toStrictEqual({
				uploadId: decision.uploadId,
				acceptedSequence: persisted.pending.acceptedSequence,
				acceptedExpiresAt: persisted.pending.acceptedExpiresAt,
				commitStartedSequence: persisted.pending.commitStartedSequence
			});
			await commitUploadViaWorker(token, decision.uploadId, {
				tenant: fixtureTenant,
				cache: destination
			});
			const recovered = await runInDurableObject(
				fixtureWorkerServer(),
				(instance) => ({
					pending: instance.context.db
						.select()
						.from(schema.pendingUploads)
						.where(eq(schema.pendingUploads.id, decision.uploadId))
						.all(),
					queue: instance.context.db
						.select()
						.from(schema.attestationInheritances)
						.where(
							eq(
								schema.attestationInheritances.cacheId,
								resolvedCache(instance.context, destination).id
							)
						)
						.get()
				})
			);
			expect(recovered).toStrictEqual({
				pending: [],
				queue: persisted.queue
			});
			await drainInheritance();
			const response = await readFetch(
				`/cache/${destination.name}/attestation-bundles/${digest}`,
				{ init: { headers: { authorization: `Bearer ${token}` } } }
			);
			expect({
				status: response.status,
				bytes: new Uint8Array(await response.arrayBuffer())
			}).toStrictEqual({ status: 200, bytes: bundle });
		}
	);

	it('keeps transferred source protection after queue persistence fails to arm an alarm', async () => {
		const { metadata, destination, digest, token } =
			await reusedPathWithSourceBundle(
				'protection-transfer',
				'private',
				async (storePathHash) => {
					await deleteFixtureSource(storePathHash);
					await runInDurableObject(
						fixtureWorkerServer(),
						async (instance, state) => {
							const cache = resolvedCache(
								instance.context,
								namedCache('protection-transfer')
							);
							const pending = instance.context.db
								.select()
								.from(schema.pendingUploads)
								.where(eq(schema.pendingUploads.cacheId, cache.id))
								.get();
							if (pending === undefined) {
								throw new Error(
									'The destination upload must still be pending.'
								);
							}
							const injected = new Error(
								'alarm unavailable after inheritance persistence'
							);
							await state.storage.deleteAlarm();
							const alarm = vi
								.spyOn(state.storage, 'setAlarm')
								.mockRejectedValueOnce(injected);
							try {
								await expect(
									attestationsFor(instance.context).queueInheritance(
										cache,
										storePathHash,
										narInfoGenerationSchema.parse(0),
										pending.narHash,
										pending.id
									)
								).rejects.toBe(injected);
							} finally {
								alarm.mockRestore();
							}
							await attestationsFor(instance.context).queueInheritance(
								cache,
								storePathHash,
								narInfoGenerationSchema.parse(0),
								pending.narHash,
								pending.id
							);
							const actual = {
								pending:
									instance.context.db
										.select({ id: schema.pendingUploads.id })
										.from(schema.pendingUploads)
										.where(eq(schema.pendingUploads.id, pending.id))
										.get() !== undefined,
								queue: instance.context.db
									.select({
										storePathHash: schema.attestationInheritances.storePathHash,
										generation: schema.attestationInheritances.generation
									})
									.from(schema.attestationInheritances)
									.where(eq(schema.attestationInheritances.cacheId, cache.id))
									.all(),
								protection: instance.context.db
									.select({
										storePathHash: schema.attestationInheritances.storePathHash,
										acceptedSequence:
											schema.attestationInheritances.acceptedSequence,
										queuedSequence:
											schema.attestationInheritances.queuedSequence,
										acceptedUploadId:
											schema.attestationInheritances.acceptedUploadId
									})
									.from(schema.attestationInheritances)
									.all()
							};
							expect(actual).toStrictEqual({
								pending: true,
								queue: [{ storePathHash, generation: 0 }],
								protection: [
									{
										storePathHash,
										acceptedSequence: pending.acceptedSequence,
										queuedSequence: pending.acceptedSequence + 1,
										acceptedUploadId: pending.id
									}
								]
							});
						}
					);
				}
			);
		await drainInheritance();
		const bundle = await readFetch(
			`/cache/${destination.name}/attestation-bundles/${digest}`,
			{ init: { headers: { authorization: `Bearer ${token}` } } }
		);
		expect(new Uint8Array(await bundle.arrayBuffer())).toStrictEqual(
			sigstoreBundleBytes(narDigestHex(metadata.narHash))
		);
	});

	it('inherits a lower-sorting bundle from a later protected source page', async () => {
		const { token, destination, metadata, digest } =
			await reusedPathWithSourceBundle('source-pages', 'private');
		await addDeletedPublicSources(metadata, 99);
		const destinationCacheId = await runInDurableObject(
			fixtureWorkerServer(),
			(instance) => resolvedCache(instance.context, destination).id
		);
		const laterSource = namedCache('later-page-source');
		await putWorkerTestCache(token, laterSource);
		await pushPathThroughTenant(
			fixtureTenant,
			token,
			metadata,
			await verifiableNar('source-pages'),
			laterSource
		);
		const laterBundle = sigstoreBundleBytes(
			narDigestHex(metadata.narHash),
			buildOriginPredicateType
		);
		const laterDigest = sha256HexDigestSchema.parse(
			await sha256HexBytes(laterBundle)
		);
		await attachBundle(token, metadata.storePathHash, laterBundle, laterSource);
		await deleteFixtureSource(metadata.storePathHash);
		await runInDurableObject(fixtureWorkerServer(), (instance) =>
			deletionQueueFor(instance.context).deleteStorePath(
				laterSource,
				metadata.storePathHash,
				internalOrigin
			)
		);
		await drainInheritance(oneBundlePassSubrequests);
		const firstPage = await runInDurableObject(
			fixtureWorkerServer(),
			(instance) => {
				const cache = resolvedCache(instance.context, destination);
				return instance.context.db
					.select({
						cacheId: schema.attestationInheritances.sourceCacheId,
						generation: schema.attestationInheritances.sourceGeneration,
						predicateType: schema.attestationInheritances.sourcePredicateType,
						digest: schema.attestationInheritances.sourceDigest
					})
					.from(schema.attestationInheritances)
					.where(eq(schema.attestationInheritances.cacheId, cache.id))
					.all()
					.map((row) => ({
						...row,
						predicateType: row.predicateType ?? undefined,
						digest: row.digest ?? undefined
					}));
			}
		);
		const firstReferences = await attestationReferenceRows();
		await drainInheritance();
		const allReferences = await attestationReferenceRows();
		const references = allReferences
			.filter(
				(row) =>
					row.cache.kind === 'named' && row.cache.name === destination.name
			)
			.map((row) => ({ predicateType: row.predicateType, digest: row.digest }))
			.toSorted((left, right) =>
				byCodeUnit(left.predicateType, right.predicateType)
			);
		expect({
			firstPage,
			firstDigests: firstReferences
				.filter(
					(row) =>
						row.cache.kind === 'named' && row.cache.name === destination.name
				)
				.map((row) => row.digest),
			references
		}).toStrictEqual({
			firstPage: [
				{
					cacheId: destinationCacheId,
					generation: 0,
					predicateType: undefined,
					digest: undefined
				}
			],
			firstDigests: [digest],
			references: [
				{ predicateType: buildOriginPredicateType, digest: laterDigest },
				{ predicateType, digest }
			]
		});
		const bundle = await readFetch(
			`/cache/${destination.name}/attestation-bundles/${laterDigest}`,
			{ init: { headers: { authorization: `Bearer ${token}` } } }
		);
		expect(new Uint8Array(await bundle.arrayBuffer())).toStrictEqual(
			laterBundle
		);
	});

	it.each([
		'before-deletion',
		'after-deletion',
		'never-started',
		'renewed-after-deletion'
	] as const)(
		'uses the first commit sequence to decide expired work eligibility %s',
		async (phase) => {
			const { token, metadata } = await reusedPathWithSourceBundle(
				'expiry-cutoff',
				'private'
			);
			const expired = namedCache('expired-work');
			await putWorkerTestCache(token, expired, 'private');
			const negotiated = await authorisedWorkerFetch(
				`/cache/${expired.name}/uploads`,
				token,
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						pushId: await testPushIdFor(fixtureTenant),
						paths: [uploadPathNegotiation(metadata)]
					})
				}
			);
			const decision = z
				.tuple([uploadDecisionSchema])
				.parse(
					uploadNegotiateResponseSchema.parse(await negotiated.json()).uploads
				)[0];
			if (decision.action === 'skip') {
				throw new Error(
					'The expired destination must receive an upload identity.'
				);
			}
			const expiry = isoTimestamp(new Date(Date.now() - 60_000));
			await runInDurableObject(fixtureWorkerServer(), (instance) => {
				instance.context.db
					.update(schema.pendingUploads)
					.set({ expiresAt: expiry, acceptedExpiresAt: expiry })
					.where(eq(schema.pendingUploads.id, decision.uploadId))
					.run();
				if (phase === 'before-deletion') {
					new UploadStateService(instance.context).markUploadCommitting(
						decision.uploadId
					);
				}
			});
			await deleteFixtureSource(metadata.storePathHash);
			const result = await runInDurableObject(
				fixtureWorkerServer(),
				async (instance) => {
					const cache = resolvedCache(instance.context, expired);
					const pending = schema.pendingUploads;

					switch (phase) {
						case 'after-deletion': {
							new UploadStateService(instance.context).markUploadCommitting(
								decision.uploadId
							);
							break;
						}
						case 'renewed-after-deletion': {
							const state = new UploadStateService(instance.context);
							state.markUploadPending(decision.uploadId);
							await state.markUploadTerminal(
								decision.uploadId,
								'servable',
								rootLogger()
							);
							break;
						}
						default: {
							break;
						}
					}

					const first = instance.context.db
						.select()
						.from(pending)
						.where(eq(pending.id, decision.uploadId))
						.get();
					if (first === undefined) {
						throw new Error(
							'The pending destination identity must remain available.'
						);
					}
					if (phase === 'before-deletion' || phase === 'after-deletion') {
						new UploadStateService(instance.context).markUploadCommitting(
							decision.uploadId
						);
					}
					await attestationsFor(instance.context).queueInheritance(
						cache,
						metadata.storePathHash,
						narInfoGenerationSchema.parse(0),
						metadata.narHash,
						decision.uploadId
					);
					const queue = instance.context.db
						.select({
							uploadId: schema.attestationInheritances.acceptedUploadId,
							expiry: schema.attestationInheritances.acceptedExpiresAt,
							firstCommit: schema.attestationInheritances.commitStartedSequence
						})
						.from(schema.attestationInheritances)
						.where(eq(schema.attestationInheritances.cacheId, cache.id))
						.get();
					const source = resolvedCache(instance.context);
					const isEligible = new ProtectedInheritanceService(
						instance.context
					).isReferenceProtected(
						cache,
						metadata.storePathHash,
						narInfoGenerationSchema.parse(0),
						source.id,
						narInfoGenerationSchema.parse(0)
					);

					return {
						queue,
						firstCommit: first.commitStartedSequence,
						isEligible
					};
				}
			);
			expect(result).toStrictEqual({
				queue: {
					uploadId: decision.uploadId,
					expiry,
					firstCommit: result.firstCommit
				},
				firstCommit: result.firstCommit,
				isEligible: phase === 'before-deletion'
			});
		}
	);

	it('keeps NAR presence accounted while an unreadable source remains protected', async () => {
		const { metadata, destination } = await reusedPathWithSourceBundle(
			'protected-accounting',
			'private'
		);
		await deleteFixtureSource(metadata.storePathHash);
		const before = await tenantUsageRow();
		if (before === undefined) {
			throw new Error('The published path must have tenant usage.');
		}
		await runInDurableObject(fixtureWorkerServer(), (instance) =>
			deletionQueueFor(instance.context).deleteStorePath(
				destination,
				metadata.storePathHash,
				internalOrigin
			)
		);
		expect({
			presence: await tenantBlobRows(),
			usage: await tenantUsageRow()
		}).toStrictEqual({
			presence: [
				{
					tenant: fixtureTenant,
					narHash: metadata.narHash,
					fileSize: metadata.fileSize
				}
			],
			usage: { ...before, narinfos: before.narinfos - 1 }
		});
	});

	it('does not grant an old revoked generation through a later deletion cutoff', async () => {
		const {
			token,
			destination: earlier,
			metadata,
			digest
		} = await reusedPathWithSourceBundle(
			'successive-deletion-cutoffs',
			'private'
		);
		await deleteFixtureSource(metadata.storePathHash);
		const nar = await verifiableNar('successive-deletion-cutoffs');
		await pushPathThroughTenant(fixtureTenant, token, metadata, nar);
		const later = namedCache('successive-deletion-later');
		await putWorkerTestCache(token, later);
		await pushPathThroughTenant(fixtureTenant, token, metadata, nar, later);
		await deleteFixtureSource(metadata.storePathHash);
		await drainInheritance();
		await makeQueuedInheritancesDue();
		await drainInheritance();
		const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
		const rows = await database
			.select({
				cache: d1Schema.attestationReference.cacheName,
				generation: d1Schema.attestationReference.generation,
				digest: d1Schema.attestationReference.digest
			})
			.from(d1Schema.attestationReference)
			.where(
				and(
					eq(
						d1Schema.attestationReference.storePathHash,
						metadata.storePathHash
					),
					eq(d1Schema.attestationReference.cacheKind, 'named')
				)
			)
			.orderBy(d1Schema.attestationReference.cacheName);
		expect(rows).toStrictEqual([
			{
				cache: earlier.name,
				generation: narInfoGenerationSchema.parse(0),
				digest
			}
		]);
	});

	it('replays revoked-source cleanup without revoking a replacement publication', async () => {
		const { token, metadata, digest, destination } =
			await reusedPathWithSourceBundle('replaced-deleted-source', 'private');
		await runInDurableObject(fixtureWorkerServer(), async (instance, state) => {
			const context = new ServerContext(state, {
				...instance.context.env,
				CUPBOARD_DB: flakyD1(instance.context.env.CUPBOARD_DB, {
					failures: 1,
					matches: (query) =>
						query.startsWith('insert into "path_read_revocation"')
				})
			});
			await expect(
				deletionQueueFor(context).deleteStorePath(
					defaultCacheScope,
					metadata.storePathHash,
					internalOrigin
				)
			).rejects.toThrow('transient D1 fault');
		});
		await pushPathThroughTenant(
			fixtureTenant,
			token,
			metadata,
			await verifiableNar('replaced-deleted-source')
		);
		await runInDurableObject(fixtureWorkerServer(), (instance) =>
			instance.context.criticalSection(() =>
				deletionQueueFor(instance.context).retireQueuedNarInfoEdge(
					resolvedCache(instance.context),
					metadata.storePathHash,
					narInfoGenerationSchema.parse(0)
				)
			)
		);
		const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
		const references = await database
			.select({
				generation: d1Schema.blobReference.generation,
				readable: authorisedByPathGeneration().mapWith(Boolean)
			})
			.from(d1Schema.blobReference)
			.where(
				and(
					eq(d1Schema.blobReference.tenant, fixtureTenant),
					eq(d1Schema.blobReference.cacheKind, 'default'),
					eq(d1Schema.blobReference.storePathHash, metadata.storePathHash)
				)
			)
			.orderBy(d1Schema.blobReference.generation);
		const narinfo = await readFetch(`/${metadata.storePathHash}.narinfo`);
		await drainInheritance();
		const inherited = await readFetch(
			`/cache/${destination.name}/attestation-bundles/${digest}`,
			{ init: { headers: { authorization: `Bearer ${token}` } } }
		);
		expect({
			references,
			narinfo: narinfo.status,
			inherited: inherited.status
		}).toStrictEqual({
			references: [
				{ generation: 0, readable: false },
				{ generation: 1, readable: true }
			],
			narinfo: StatusCodes.OK,
			inherited: StatusCodes.OK
		});
	});

	it('bounds bundle authority while 25,000 revoked reference generations await demotion', async () => {
		const { metadata, digest } = await reusedPathWithSourceBundle(
			'bundle-read-fence-scale',
			'private'
		);
		const source =
			'WITH RECURSIVE source(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM source WHERE n < 24999)';
		await env.CUPBOARD_DB.prepare(
			`${source} INSERT INTO blob_ref_storage(tenant,cache_kind,store_path_hash,generation,nar_hash,cache_generation) SELECT original.tenant, original.cache_kind, original.store_path_hash, n, original.nar_hash, original.cache_generation FROM source CROSS JOIN (SELECT * FROM blob_ref_storage WHERE tenant = ? AND cache_kind = 'default' AND store_path_hash = ? AND generation = 0) original`
		)
			.bind(fixtureTenant, metadata.storePathHash)
			.run();
		await env.CUPBOARD_DB.prepare(
			`${source} INSERT INTO attestation_ref_storage(tenant,cache_kind,store_path_hash,generation,predicate_type,digest) SELECT original.tenant, original.cache_kind, original.store_path_hash, n, original.predicate_type, original.digest FROM source CROSS JOIN (SELECT * FROM attestation_ref_storage WHERE tenant = ? AND cache_kind = 'default' AND store_path_hash = ? AND generation = 0) original`
		)
			.bind(fixtureTenant, metadata.storePathHash)
			.run();
		await env.CUPBOARD_DB.prepare(
			`WITH RECURSIVE source(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM source WHERE n < 25000) INSERT INTO attestation_ref_storage(tenant,cache_kind,store_path_hash,generation,predicate_type,digest) SELECT original.tenant, original.cache_kind, original.store_path_hash, 0, original.predicate_type, printf('%064x',n) FROM source CROSS JOIN (SELECT * FROM attestation_ref_storage WHERE tenant = ? AND cache_kind = 'default' AND store_path_hash = ? AND generation = 0 LIMIT 1) original`
		)
			.bind(fixtureTenant, metadata.storePathHash)
			.run();
		const statements: { query: string; values: unknown[] }[] = [];
		const binding = fakeD1Database({
			prepare(query) {
				const statement = env.CUPBOARD_DB.prepare(query);
				if (
					query.includes('path_read_revocation') &&
					query.includes('from "attestation_ref_storage"')
				) {
					const bind = statement.bind.bind(statement);
					statement.bind = (...values: unknown[]) => {
						statements.push({ query, values });
						return bind(...values);
					};
				}
				return statement;
			},
			batch: (statements) => env.CUPBOARD_DB.batch(statements),
			exec: (query) => env.CUPBOARD_DB.exec(query),
			withSession: (constraint) => env.CUPBOARD_DB.withSession(constraint),
			dump: () =>
				Promise.reject(new Error('The bundle scale fixture does not dump D1.'))
		});
		await runInDurableObject(fixtureWorkerServer(), async (instance, state) => {
			const context = new ServerContext(state, {
				...instance.context.env,
				CUPBOARD_DB: binding
			});
			const authority = new PathReadAuthorityService(context);
			await authority.revoke(resolvedCache(context), [
				{
					storePathHash: metadata.storePathHash,
					generation: narInfoGenerationSchema.parse(24_999)
				}
			]);
			const logged = await loggedAtWarning(async () => {
				await expect(
					attestationsFor(context).handleServeBundle(
						new Request('https://example.com/bundle'),
						defaultCacheScope,
						digest
					)
				).rejects.toBeInstanceOf(SharedFactsUnavailableError);
			});
			expect(logged).toStrictEqual([
				{
					level: 'warning',
					category: ['cupboard'],
					message: 'request refused: cache facts unavailable',
					properties: {
						tenant: context.requireTenant(),
						step: 'bundle-reference-read',
						error: new Error(
							'Path read authority demotion is pending. Retry the read.'
						)
					}
				}
			]);
		});
		const [query] = statements;
		if (query === undefined) {
			throw new Error('The bundle read did not prepare an authority query.');
		}
		const measured = await env.CUPBOARD_DB.prepare(query.query)
			.bind(...query.values)
			.all();
		const plan = await env.CUPBOARD_DB.prepare(
			`EXPLAIN QUERY PLAN ${query.query}`
		)
			.bind(...query.values)
			.all();
		expect({
			queries: statements.length,
			candidates: measured.results.length,
			read: measured.meta.rows_read,
			plan: plan.results.map((row) => row.detail)
		}).toStrictEqual({
			queries: 1,
			candidates: 65,
			read: 324,
			plan: [
				'SEARCH attestation_ref_storage USING COVERING INDEX attestation_ref_readable_digest_idx (tenant=? AND cache_kind=? AND cache_name=? AND digest=?)',
				'SEARCH blob_ref_storage USING INDEX blob_ref_default_identity_idx (tenant=? AND store_path_hash=? AND generation=?)',
				'SEARCH cache_lifecycle_storage USING INDEX cache_lifecycle_native_identity_idx (tenant=? AND cache_kind=? AND cache_name=?)',
				'CORRELATED SCALAR SUBQUERY 1',
				'SEARCH path_read_revocation USING INDEX path_read_revocation_native_identity_idx (tenant=? AND cache_kind=? AND cache_name=? AND store_path_hash=?)'
			]
		});
		await runInDurableObject(fixtureWorkerServer(), async (instance) => {
			const authority = new PathReadAuthorityService(instance.context);
			for (let page = 0; page < 500; page++) {
				await authority.drain();
			}
			await authority.drain();
			expect(await authority.hasPending()).toBe(false);
		});
		const demoted = await env.CUPBOARD_DB.prepare(query.query)
			.bind(...query.values)
			.all();
		await env.CUPBOARD_DB.prepare(
			`INSERT INTO blob_ref_storage(tenant,cache_kind,store_path_hash,generation,nar_hash,cache_generation) SELECT tenant, cache_kind, store_path_hash, 25000, nar_hash, cache_generation FROM blob_ref_storage WHERE tenant = ? AND cache_kind = 'default' AND store_path_hash = ? AND generation = 0`
		)
			.bind(fixtureTenant, metadata.storePathHash)
			.run();
		await env.CUPBOARD_DB.prepare(
			`INSERT INTO attestation_ref_storage(tenant,cache_kind,store_path_hash,generation,predicate_type,digest) SELECT tenant, cache_kind, store_path_hash, 25000, predicate_type, digest FROM attestation_ref_storage WHERE tenant = ? AND cache_kind = 'default' AND store_path_hash = ? AND generation = 0 AND digest = ?`
		)
			.bind(fixtureTenant, metadata.storePathHash, digest)
			.run();
		const later = await env.CUPBOARD_DB.prepare(query.query)
			.bind(...query.values)
			.all();
		const status = await runInDurableObject(
			fixtureWorkerServer(),
			async (instance) => {
				const response = await attestationsFor(
					instance.context
				).handleServeBundle(
					new Request('https://example.com/bundle'),
					defaultCacheScope,
					digest
				);
				return response.status;
			}
		);
		expect({
			demoted: { rows: demoted.results, read: demoted.meta.rows_read },
			later: { rows: later.results, read: later.meta.rows_read },
			status
		}).toStrictEqual({
			demoted: { rows: [], read: 0 },
			later: { rows: [{ digest, available: 1 }], read: 5 },
			status: StatusCodes.OK
		});
	});
	it.each(['current', 'preceding'] as const)(
		'refuses recovered source reads from the %s writer after demotion',
		async (writer) => {
			const { metadata, digest, destination, token } =
				await reusedPathWithSourceBundle('demoted-source-recovery', 'private');
			await deleteFixtureSource(metadata.storePathHash);
			const recovered = await runInDurableObject(
				fixtureWorkerServer(),
				async (instance) => {
					const context = instance.context;
					await new PathReadAuthorityService(context).drain();
					await context.d1
						.delete(d1Schema.attestationReference)
						.where(
							and(
								eq(d1Schema.attestationReference.tenant, fixtureTenant),
								eq(d1Schema.attestationReference.cacheKind, 'default'),
								eq(
									d1Schema.attestationReference.storePathHash,
									metadata.storePathHash
								)
							)
						);
					const result = await new AttestationCasService(
						context
					).reserveReferenceAndCharge(
						{
							cache: defaultCacheScope,
							storePathHash: metadata.storePathHash,
							generation: narInfoGenerationSchema.parse(0),
							predicateType: predicateTypeSchema.parse(
								buildOriginPredicateType
							),
							digest
						},
						1,
						await casIncarnation(digest)
					);
					if (writer === 'preceding') {
						await expect(
							env.CUPBOARD_DB.batch([
								env.CUPBOARD_DB.prepare(
									"DELETE FROM attestation_ref WHERE tenant = ? AND cache_kind = 'default' AND store_path_hash = ?"
								).bind(fixtureTenant, metadata.storePathHash),
								env.CUPBOARD_DB.prepare(
									"INSERT INTO attestation_ref(tenant, cache_kind, store_path_hash, generation, predicate_type, digest) SELECT id, 'default', ?, 0, ?, ? FROM tenant WHERE id = ? AND status = 'active' ON CONFLICT DO NOTHING"
								).bind(
									metadata.storePathHash,
									buildOriginPredicateType,
									digest,
									fixtureTenant
								)
							])
						).rejects.toThrow(
							'cannot modify attestation_ref because it is a view'
						);
					}
					const row = await context.d1
						.select({ readable: d1Schema.attestationReference.readable })
						.from(d1Schema.attestationReference)
						.where(
							and(
								eq(d1Schema.attestationReference.tenant, fixtureTenant),
								eq(d1Schema.attestationReference.cacheKind, 'default'),
								eq(
									d1Schema.attestationReference.storePathHash,
									metadata.storePathHash
								)
							)
						)
						.get();
					return { result, row };
				}
			);
			await drainInheritance();
			const response = await readFetch(
				`/cache/${destination.name}/attestation-bundles/${digest}`,
				{ init: { headers: { authorization: `Bearer ${token}` } } }
			);
			const source = await readFetch(`/attestation-bundles/${digest}`, {
				init: {
					headers: { authorization: `Bearer ${token}` }
				}
			});
			expect({
				recovered,
				inherited: response.status,
				source: source.status
			}).toStrictEqual({
				recovered: {
					result: 'referenced',
					row: { readable: false }
				},
				inherited: StatusCodes.OK,
				source: StatusCodes.NOT_FOUND
			});
		}
	);
	it.each(['before-revocation', 'after-revocation'] as const)(
		'redrives explicit deletion after a failure $0',
		async (boundary) => {
			const { metadata } = await reusedPathWithSourceBundle(
				`deletion-${boundary}`,
				'private'
			);
			const interruption = await interruptExplicitDeletion(
				metadata.storePathHash,
				boundary
			);
			const retried = await deleteFixtureSource(metadata.storePathHash);
			const fence = await readRevocationFence(metadata.storePathHash);
			const protectedRows = await runInDurableObject(
				fixtureWorkerServer(),
				(instance) =>
					instance.context.db
						.select({
							storePathHash: schema.attestationInheritances.storePathHash,
							generation: schema.attestationInheritances.generation
						})
						.from(schema.attestationInheritances)
						.all()
			);
			expect({
				interruption,
				retried,
				fence,
				protections: protectedRows
			}).toStrictEqual({
				interruption: {
					interrupted: true,
					atFailure: {
						fence:
							boundary === 'after-revocation' ? { generation: 0 } : undefined,
						pending: true
					}
				},
				retried: {
					storePathHash: metadata.storePathHash,
					deleted: true,
					narScheduledForDeletion: false
				},
				fence: { generation: 0 },
				protections: [
					{
						storePathHash: metadata.storePathHash,
						generation: 0
					}
				]
			});
			await drainInheritance();
		}
	);

	it('revokes reads in an alarm collection pass after an explicit deletion fails before revocation', async () => {
		const { destination, metadata, digest, token } =
			await reusedPathWithSourceBundle('deletion-collected', 'private');
		const interruption = await interruptExplicitDeletion(
			metadata.storePathHash,
			'before-revocation'
		);
		const collected = await runInDurableObject(
			fixtureWorkerServer(),
			async (instance, state) => {
				// An earlier pass left a tenant-wide collection continuation, and
				// collection follows signing-key backfill in the pass rotation.
				await state.storage.put(gcContinuationKey, [{ scope: 'tenant' }]);
				await state.storage.put(
					maintenancePassCursorKey,
					'signing-key-backfill'
				);
				await testWorkerServer(instance).runAlarmPass();
				const table = schema.narInfoDeletions;

				return {
					pass: await state.storage.get(maintenancePassCursorKey),
					fence: await readRevocationFence(metadata.storePathHash),
					queued: instance.context.db
						.select({
							storePathHash: table.storePathHash,
							generation: table.generation,
							narHash: table.narHash,
							explicit: table.explicit,
							withdrawn: table.withdrawn
						})
						.from(table)
						.all()
				};
			}
		);
		const retried = await deleteFixtureSource(metadata.storePathHash);
		await drainInheritance();
		const bundle = await readFetch(
			`/cache/${destination.name}/attestation-bundles/${digest}`,
			{ init: { headers: { authorization: `Bearer ${token}` } } }
		);
		expect({
			interruption,
			collected,
			retried,
			bundle: new Uint8Array(await bundle.arrayBuffer())
		}).toStrictEqual({
			interruption: {
				interrupted: true,
				atFailure: { fence: undefined, pending: true }
			},
			collected: {
				pass: 'garbage-collection',
				fence: { generation: 0 },
				queued: [
					{
						storePathHash: metadata.storePathHash,
						generation: 0,
						narHash: metadata.narHash,
						explicit: true,
						withdrawn: true
					}
				]
			},
			retried: {
				storePathHash: metadata.storePathHash,
				deleted: true,
				narScheduledForDeletion: false
			},
			bundle: sigstoreBundleBytes(narDigestHex(metadata.narHash))
		});
	});

	it('does not reference or list bundles for a generation that the path no longer has', async () => {
		const { destination, metadata, token } = await reusedPathWithSourceBundle(
			'superseded-inheritance'
		);
		const ownBundle = sigstoreBundleBytes(
			narDigestHex(metadata.narHash),
			buildOriginPredicateType
		);
		const ownDigest = sha256HexDigestSchema.parse(
			await sha256HexBytes(ownBundle)
		);
		await attachBundle(token, metadata.storePathHash, ownBundle, destination);

		const result = await runInDurableObject(fixtureWorkerServer(), (instance) =>
			attestationsFor(instance.context).inheritFromTenant(rootLogger(), {
				cache: resolvedCache(instance.context, destination),
				storePathHash: metadata.storePathHash,
				generation: narInfoGenerationSchema.parse(1),
				narHash: metadata.narHash
			})
		);
		const list = await readFetch(
			`/cache/${destination.name}/attestations/${metadata.storePathHash}`
		);
		const references = await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
			.select({ generation: d1Schema.attestationReference.generation })
			.from(d1Schema.attestationReference)
			.where(
				and(
					eq(d1Schema.attestationReference.cacheName, destination.name),
					eq(
						d1Schema.attestationReference.storePathHash,
						metadata.storePathHash
					)
				)
			);

		expect({
			result,
			listed: attestationListSchema
				.parse(await list.json())
				.attestations.map((attestation) => attestation.digest),
			generations: references.map((row) => row.generation)
		}).toStrictEqual({
			result: 'superseded',
			listed: [ownDigest],
			generations: [narInfoGenerationSchema.parse(0)]
		});
	});

	it('backs off repeated deferrals from 60 seconds, however long the path has waited', async () => {
		const { digest } = await reusedPathWithSourceBundle('pending-backoff');
		await setCasState(digest, 'pending');
		// The path's retries started at eligible time zero, an hour before the
		// clock that the drains use, as for a path that has spent an hour on
		// continuation passes.
		await runInDurableObject(fixtureWorkerServer(), (instance) => {
			instance.context.db
				.update(schema.attestationInheritances)
				.set({ retryStartedActiveMs: 0 })
				.run();
		});
		const clock = { nowMs: Date.now() + 60 * 60_000 };
		const delaysMs: number[] = [];
		let rowsWritten = 0;

		for (let attempt = 0; attempt < 7; attempt += 1) {
			const drain = await drainWhenDue(clock);
			delaysMs.push(drain.delayMs);
			rowsWritten += drain.rowsWritten;
		}

		expect({ delaysMs, rowsWritten }).toStrictEqual({
			delaysMs: [
				60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000
			],
			rowsWritten: 36
		});
	});

	// A tenant object builds its services while the test setup's fake clock
	// stands at 2026-01-01, and a test can drain after restoring the real
	// clock. The fixture queues the path at the real time.
	it('drains a service with the clock at drain time, not at construction', async () => {
		const { destination, metadata } =
			await reusedPathWithSourceBundle('drain-clock');
		const outcome = await runInDurableObject(
			fixtureWorkerServer(),
			async (instance) => {
				vi.useFakeTimers({ toFake: ['Date'] });
				vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
				const service = attestationsFor(instance.context);
				vi.useRealTimers();

				return service.drainInheritanceQueue(rootLogger());
			}
		);
		const list = await readFetch(
			`/cache/${destination.name}/attestations/${metadata.storePathHash}`
		);

		expect({
			progress: outcome.progress,
			queued: await queuedInheritances(),
			listStatus: list.status
		}).toStrictEqual({
			progress: 'progressed',
			queued: [],
			listStatus: StatusCodes.OK
		});
	});

	it.each([
		{
			outcome: 'keeps the deferral and failure counts',
			cause: 'an attempt reaches the subrequest limit',
			when: 'before it moves the cursor',
			error: () => new SubrequestSliceExceededError('cas head', 1),
			failingHead: 1,
			deferrals: 3
		},
		{
			outcome: 'resets the deferral count and keeps the failure count',
			cause: 'an attempt reaches the subrequest limit',
			when: 'after it inherits a bundle',
			error: () => new SubrequestSliceExceededError('cas head', 1),
			failingHead: 2,
			deferrals: 0
		},
		{
			outcome: 'keeps the deferral and failure counts',
			cause: 'tenant writes stop during an attempt',
			when: 'before it moves the cursor',
			error: () => new TenantWritesStoppedError(fixtureTenant, 'suspended'),
			failingHead: 1,
			deferrals: 3
		},
		{
			outcome: 'resets the deferral count and keeps the failure count',
			cause: 'tenant writes stop during an attempt',
			when: 'after it inherits a bundle',
			error: () => new TenantWritesStoppedError(fixtureTenant, 'suspended'),
			failingHead: 2,
			deferrals: 0
		}
	])(
		'$outcome when $cause $when',
		async ({ error, failingHead, deferrals }) => {
			const { digests } = await reusedPathWithTwoBundles(
				`pause-${String(failingHead)}`
			);
			await deferAt(digests[0], { attempts: 2, deferrals: 3 });
			const originalHead = env.BLOBS.head.bind(env.BLOBS);
			let casHeads = 0;
			const stopping = vi
				.spyOn(env.BLOBS, 'head')
				.mockImplementation((key: string) => {
					if (key.startsWith('cas/')) {
						casHeads += 1;

						if (casHeads === failingHead) {
							return Promise.reject(error());
						}
					}

					return originalHead(key);
				});

			try {
				await drainInheritance();
			} finally {
				stopping.mockRestore();
			}

			expect(await queuedRetryCounts()).toStrictEqual([
				{ attempts: 2, deferrals }
			]);
		}
	);

	it('resets the deferral count and keeps the failure count when an attempt inherits a bundle and pauses at the next source cohort', async () => {
		const { digests } = await reusedPathWithTwoSources('cohort-pause');
		await deferAt(digests[0], { attempts: 2, deferrals: 3 });

		await drainInheritance(oneBundlePassSubrequests);

		expect(await queuedRetryCounts()).toStrictEqual([
			{ attempts: 2, deferrals: 0 }
		]);
	});

	it('counts one deferral when an attempt inherits a bundle and then waits for the next one', async () => {
		const { digests } = await reusedPathWithTwoBundles('defer-after-bundle');
		await deferAt(digests[0], { attempts: 2, deferrals: 3 });
		await setCasState(digests[1], 'pending');

		await drainInheritance();

		expect(await queuedRetryCounts()).toStrictEqual([
			{ attempts: 2, deferrals: 1 }
		]);
	});

	it('counts one deferral when the source cohort of the awaited bundle loses its scope and the attempt waits in the next cohort', async () => {
		await recordTransition('cache-identity', 'complete');
		const { token, sources, digests } =
			await reusedPathWithTwoSources('lost-cohort');
		await deferAt(digests[0], { attempts: 0, deferrals: 6 });
		await putWorkerTestCache(token, sources[0], 'private');
		await setCasState(digests[1], 'pending');

		await drainInheritance();

		expect(await queuedRetryCounts()).toStrictEqual([
			{ attempts: 0, deferrals: 1 }
		]);
	});

	// A slice of five subrequests pays for the clock read and the page of the
	// first scoped cohort. The three left are fewer than the six that a bundle
	// and the list update need, so the attempt returns `budget-exhausted` at that
	// cohort.
	it.each<{
		readonly outcome: string;
		readonly when: string;
		readonly access: CacheAccessMode;
		readonly deferrals: number;
	}>([
		{
			outcome: 'keeps the deferral and failure counts',
			when: 'before it moves the cursor',
			access: 'public',
			deferrals: 3
		},
		{
			outcome: 'resets the deferral count and keeps the failure count',
			when: 'after it skips a source cohort that has lost its scope',
			access: 'private',
			deferrals: 0
		}
	])(
		'$outcome when an attempt runs out of subrequests $when',
		async ({ access, deferrals }) => {
			await recordTransition('cache-identity', 'complete');
			const { token, sources, digests } =
				await reusedPathWithTwoSources('returned-pause');
			await deferAt(digests[0], { attempts: 2, deferrals: 3 });
			await putWorkerTestCache(token, sources[0], access);

			const outcome = await runInDurableObject(
				fixtureWorkerServer(),
				(instance) =>
					withSubrequestSlice(
						() =>
							attestationsFor(instance.context).drainInheritanceQueue(
								rootLogger()
							),
						{ subrequests: 5, reserve: 0 }
					)
			);

			expect({
				progress: outcome.progress,
				counts: await queuedRetryCounts()
			}).toStrictEqual({
				progress: 'progressed',
				counts: [{ attempts: 2, deferrals }]
			});
		}
	);

	it('resets the deferral count when an attempt saves the cursor past the awaited bundle and then loses its claim', async () => {
		const { digests } = await reusedPathWithTwoBundles('lost-claim');
		await deferAt(digests[0], { attempts: 0, deferrals: 5 });
		await runInDurableObject(fixtureWorkerServer(), async (instance) => {
			const head = env.BLOBS.head.bind(env.BLOBS);
			let casHeads = 0;
			// The attempt saves its cursor before each CAS head. During the
			// second head, the test sets another claim owner on the row, as a
			// drain would after the lease expires. The attempt then writes
			// nothing more to the queue row.
			const replacing = vi
				.spyOn(env.BLOBS, 'head')
				.mockImplementation((key: string) => {
					if (key.startsWith('cas/')) {
						casHeads += 1;

						if (casHeads === 2) {
							instance.context.db
								.update(schema.attestationInheritances)
								.set({ claimOwner: 'replacement-drain' })
								.run();
						}
					}

					return head(key);
				});

			try {
				await attestationsFor(instance.context).drainInheritanceQueue(
					rootLogger()
				);
			} finally {
				replacing.mockRestore();
			}
		});
		const afterLostClaim = await queuedRetryCounts();
		await runInDurableObject(fixtureWorkerServer(), (instance) => {
			instance.context.db
				.update(schema.attestationInheritances)
				.set({ claimOwner: sql`null`, notBefore: isoTimestamp(new Date()) })
				.run();
		});
		await setCasState(digests[1], 'pending');

		await drainInheritance();

		expect({
			afterLostClaim,
			afterRetry: await queuedRetryCounts()
		}).toStrictEqual({
			afterLostClaim: [{ attempts: 0, deferrals: 0 }],
			afterRetry: [{ attempts: 0, deferrals: 1 }]
		});
	});

	it("queues a path and arms the alarm at the time of the service's clock", async () => {
		const { destination, metadata } =
			await reusedPathWithSourceBundle('queue-clock');
		const nowMs = Date.now() + 365 * 24 * 60 * 60_000;

		const queued = await runInDurableObject(
			fixtureWorkerServer(),
			async (instance, state) => {
				instance.context.db.delete(schema.attestationInheritances).run();
				await state.storage.deleteAlarm();
				await attestationsFor(instance.context, () => nowMs).queueInheritance(
					resolvedCache(instance.context, destination),
					metadata.storePathHash,
					narInfoGenerationSchema.parse(0),
					metadata.narHash
				);

				return {
					rows: instance.context.db
						.select({ notBefore: schema.attestationInheritances.notBefore })
						.from(schema.attestationInheritances)
						.all(),
					armedAt: await state.storage.getAlarm()
				};
			}
		);

		expect(queued).toStrictEqual({
			rows: [{ notBefore: isoTimestamp(new Date(nowMs)) }],
			armedAt: nowMs
		});
	});

	// The path has six earlier deferrals or six earlier failures, so its next
	// backoff delay is an hour, and it reaches 23 hours 50 minutes of eligible
	// age when the first drain runs.
	it.each([
		{
			retry: 'deferral',
			counts: { deferrals: 6 },
			attempt: (): ReturnType<AttestationsService['inheritFromTenant']> =>
				Promise.resolve('lease-contended')
		},
		{
			retry: 'failure',
			counts: { attempts: 6 },
			attempt: (): ReturnType<AttestationsService['inheritFromTenant']> =>
				Promise.reject(new Error('attestation lookup failed'))
		}
	])(
		'caps the delay after a $retry at the eligible-age limit and then exhausts the path',
		async ({ retry, counts, attempt }) => {
			const { metadata } = await reusedPathWithSourceBundle(
				`${retry}-deadline`
			);
			const tenant = await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
				.select({
					activeSinceMs: d1Schema.tenant.retryActiveSinceMs,
					activeElapsedMs: d1Schema.tenant.retryActiveElapsedMs
				})
				.from(d1Schema.tenant)
				.where(eq(d1Schema.tenant.id, fixtureTenant))
				.get();
			if (
				tenant?.activeSinceMs === undefined ||
				tenant.activeSinceMs === null
			) {
				throw new Error('The tenant must have started its retry clock.');
			}
			await runInDurableObject(fixtureWorkerServer(), (instance) => {
				instance.context.db
					.update(schema.attestationInheritances)
					.set({ ...counts, retryStartedActiveMs: 0 })
					.run();
			});
			const clock = {
				nowMs:
					tenant.activeSinceMs -
					tenant.activeElapsedMs +
					(23 * 60 + 50) * 60_000
			};
			const retrying = vi
				.spyOn(AttestationsService.prototype, 'inheritFromTenant')
				.mockImplementationOnce(attempt);
			let retried: Awaited<ReturnType<typeof drainWhenDue>>;

			try {
				retried = await drainWhenDue(clock);
			} finally {
				retrying.mockRestore();
			}

			await drainInheritanceCost(() => clock.nowMs);
			const failures = await runInDurableObject(
				fixtureWorkerServer(),
				(instance) =>
					instance.context.db
						.select({
							storePathHash:
								schema.attestationInheritanceFailures.storePathHash,
							exhaustion: schema.attestationInheritanceFailures.exhaustion
						})
						.from(schema.attestationInheritanceFailures)
						.all()
			);

			expect({
				retried,
				queued: await queuedInheritances(),
				failures
			}).toStrictEqual({
				retried: { delayMs: 10 * 60_000, rowsWritten: 5 },
				queued: [],
				failures: [
					{
						storePathHash: metadata.storePathHash,
						exhaustion: 'eligible-age-limit'
					}
				]
			});
		}
	);

	it('starts deferrals at 60 seconds again after a failed attempt', async () => {
		const { metadata, digest } = await reusedPathWithSourceBundle(
			'pending-after-failure'
		);
		await setCasState(digest, 'pending');
		const clock = { nowMs: Date.now() };
		const deferred: number[] = [];

		for (let attempt = 0; attempt < 3; attempt += 1) {
			const drain = await drainWhenDue(clock);
			deferred.push(drain.delayMs);
		}

		const failing = vi
			.spyOn(AttestationsService.prototype, 'inheritFromTenant')
			.mockRejectedValueOnce(new Error('attestation lookup failed'));
		let failed: Awaited<ReturnType<typeof drainWhenDue>>;

		try {
			failed = await drainWhenDue(clock);
		} finally {
			failing.mockRestore();
		}

		const afterFailure = await drainWhenDue(clock);

		expect({
			deferred,
			failed: failed.delayMs,
			afterFailure: afterFailure.delayMs,
			queued: await queuedInheritances()
		}).toStrictEqual({
			deferred: [60_000, 120_000, 240_000],
			failed: 60_000,
			afterFailure: 60_000,
			queued: [{ storePathHash: metadata.storePathHash, attempts: 1 }]
		});
	});

	it('defers a pending source incarnation without counting a failed inheritance attempt', async () => {
		const { destination, metadata, digest } = await reusedPathWithSourceBundle(
			'pending-incarnation'
		);
		const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
		const filter = and(
			eq(d1Schema.objectIncarnation.kind, 'cas'),
			eq(d1Schema.objectIncarnation.objectId, digest)
		);
		await database
			.update(d1Schema.objectIncarnation)
			.set({ state: 'pending' })
			.where(filter);
		const deferred = await drainInheritance();
		const queued = await queuedInheritances();
		await database
			.update(d1Schema.objectIncarnation)
			.set({ state: 'live' })
			.where(filter);
		await makeQueuedInheritancesDue();
		const completed = await drainInheritance();
		const list = await readFetch(
			`/cache/${destination.name}/attestations/${metadata.storePathHash}`
		);
		expect({
			deferred,
			queued,
			completed,
			remaining: await queuedInheritances(),
			listStatus: list.status
		}).toStrictEqual({
			deferred: 'progressed',
			queued: [{ storePathHash: metadata.storePathHash, attempts: 0 }],
			completed: 'progressed',
			remaining: [],
			listStatus: StatusCodes.OK
		});
	});

	it.each(['before-head', 'after-head', 'registry-only'] as const)(
		'preserves inheritance progress when a CAS incarnation changes %s',
		async (phase) => {
			const { token, destination, metadata, digest } =
				await reusedPathWithSourceBundle(`incarnation-${phase}`);
			const earlierBundle = sigstoreBundleBytes(
				narDigestHex(metadata.narHash),
				buildOriginPredicateType
			);
			const earlierDigest = sha256HexDigestSchema.parse(
				await sha256HexBytes(earlierBundle)
			);
			await attachBundle(token, metadata.storePathHash, earlierBundle);
			const key = await currentCasObjectKey(digest);
			const oldObject = await env.BLOBS.get(key);
			if (oldObject === null) {
				throw new Error('The inheritance fixture needs its source bundle.');
			}
			const bytes = await oldObject.arrayBuffer();
			const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
			const originalHead = env.BLOBS.head.bind(env.BLOBS);
			let wasReplaced = false;
			const head = vi
				.spyOn(env.BLOBS, 'head')
				.mockImplementation(async (keyToRead) => {
					if (keyToRead !== key || wasReplaced) {
						return originalHead(keyToRead);
					}
					wasReplaced = true;
					const captured =
						phase === 'after-head' ? await originalHead(key) : undefined;
					await env.BLOBS.put(casObjectKey(digest, 3), bytes);
					if (phase !== 'registry-only') {
						await database
							.update(d1Schema.casObject)
							.set({ incarnation: 3 })
							.where(eq(d1Schema.casObject.digest, digest));
					}
					await database
						.update(d1Schema.objectIncarnation)
						.set({ incarnation: 3 })
						.where(
							and(
								eq(d1Schema.objectIncarnation.kind, 'cas'),
								eq(d1Schema.objectIncarnation.objectId, digest)
							)
						);
					await env.BLOBS.delete(key);
					return captured ?? originalHead(key);
				});
			try {
				await drainInheritance();
			} finally {
				head.mockRestore();
			}
			const afterChange = await runInDurableObject(
				fixtureWorkerServer(),
				(instance) =>
					instance.context.db
						.select({
							storePathHash: schema.attestationInheritances.storePathHash,
							attempts: schema.attestationInheritances.attempts,
							sourcePredicateType:
								schema.attestationInheritances.sourcePredicateType,
							sourceDigest: schema.attestationInheritances.sourceDigest
						})
						.from(schema.attestationInheritances)
						.all()
			);
			await database
				.update(d1Schema.casObject)
				.set({ incarnation: 3 })
				.where(eq(d1Schema.casObject.digest, digest));
			await makeQueuedInheritancesDue();
			await drainInheritance();
			const list = await readFetch(
				`/cache/${destination.name}/attestations/${metadata.storePathHash}`
			);
			expect({
				afterChange,
				queued: await queuedInheritances(),
				listed: list.ok
					? attestationListSchema
							.parse(await list.json())
							.attestations.map((row) => row.digest)
							.toSorted(byCodeUnit)
					: []
			}).toStrictEqual({
				afterChange: [
					{
						storePathHash: metadata.storePathHash,
						attempts: 1,
						sourcePredicateType: buildOriginPredicateType,
						sourceDigest: earlierDigest
					}
				],
				queued: [],
				listed: [earlierDigest, digest].toSorted(byCodeUnit)
			});
		}
	);

	it.each([
		{ phase: 'initial-fetch', state: 'pending' },
		{ phase: 'initial-fetch', state: 'live' },
		{ phase: 'after-head', state: 'pending' },
		{ phase: 'after-head', state: 'live' }
	] as const)(
		'retries inheritance with missing CAS metadata $phase while the replacement is $state',
		async ({ phase, state }) => {
			const { token, destination, metadata, digest } =
				await reusedPathWithSourceBundle(`missing-cas-${phase}-${state}`);
			const earlierBundle = sigstoreBundleBytes(
				narDigestHex(metadata.narHash),
				buildOriginPredicateType
			);
			const earlierDigest = sha256HexDigestSchema.parse(
				await sha256HexBytes(earlierBundle)
			);
			await attachBundle(token, metadata.storePathHash, earlierBundle);
			const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
			const captured = await database
				.select()
				.from(d1Schema.casObject)
				.where(eq(d1Schema.casObject.digest, digest))
				.get();
			if (captured === undefined) {
				throw new Error('The inheritance fixture needs its CAS metadata.');
			}
			const key = casObjectKey(digest, captured.incarnation);
			const object = await env.BLOBS.get(key);
			if (object === null) {
				throw new Error('The inheritance fixture needs its source bundle.');
			}
			const bytes = await object.arrayBuffer();
			const replacement = captured.incarnation + 1;
			const removeCaptured = async () => {
				await database
					.update(d1Schema.objectIncarnation)
					.set({ incarnation: replacement, state })
					.where(
						and(
							eq(d1Schema.objectIncarnation.kind, 'cas'),
							eq(d1Schema.objectIncarnation.objectId, digest)
						)
					);
				await env.BLOBS.put(casObjectKey(digest, replacement), bytes);
				await env.BLOBS.delete(key);
				await runInDurableObject(fixtureWorkerServer(), (instance) =>
					new AttestationCasService(instance.context).removeCapturedReference(
						{
							cache: defaultCacheScope,
							storePathHash: metadata.storePathHash,
							generation: narInfoGenerationSchema.parse(0),
							predicateType: predicateTypeSchema.parse(predicateType),
							digest
						},
						captured.incarnation
					)
				);
				const deletion = fencedCasObjectDeletion(
					database,
					jsonRowList([{ digest, incarnation: captured.incarnation }])
				);
				await database.batch([deletion.retire, deletion.remove]);
			};
			const originalHead = env.BLOBS.head.bind(env.BLOBS);
			const head = vi
				.spyOn(env.BLOBS, 'head')
				.mockImplementation(async (requested) => {
					const result = await originalHead(requested);
					if (phase === 'after-head' && requested === key) {
						await removeCaptured();
					}
					return result;
				});
			try {
				if (phase === 'initial-fetch') {
					await removeCaptured();
				}
				await drainInheritance();
			} finally {
				head.mockRestore();
			}
			const afterGap = await runInDurableObject(
				fixtureWorkerServer(),
				(instance) =>
					instance.context.db
						.select({
							storePathHash: schema.attestationInheritances.storePathHash,
							attempts: schema.attestationInheritances.attempts,
							sourcePredicateType:
								schema.attestationInheritances.sourcePredicateType,
							sourceDigest: schema.attestationInheritances.sourceDigest
						})
						.from(schema.attestationInheritances)
						.all()
			);
			const sourceReferences = await database
				.select({ digest: d1Schema.attestationReference.digest })
				.from(d1Schema.attestationReference)
				.where(
					and(
						eq(d1Schema.attestationReference.digest, digest),
						eq(d1Schema.attestationReference.cacheKind, 'default')
					)
				);
			await database
				.update(d1Schema.objectIncarnation)
				.set({ state: 'live' })
				.where(
					and(
						eq(d1Schema.objectIncarnation.kind, 'cas'),
						eq(d1Schema.objectIncarnation.objectId, digest)
					)
				);
			await database.insert(d1Schema.casObject).values({
				...captured,
				incarnation: replacement
			});
			await makeQueuedInheritancesDue();
			const retryCalls = await runInDurableObject(
				fixtureWorkerServer(),
				(instance) =>
					withSubrequestSlice(
						async () => {
							const before = subrequestsAvailable();
							await attestationsFor(instance.context).drainInheritanceQueue(
								rootLogger()
							);
							return before - subrequestsAvailable();
						},
						{ subrequests: 10, reserve: 0 }
					)
			);
			const list = await readFetch(
				`/cache/${destination.name}/attestations/${metadata.storePathHash}`
			);
			expect({
				afterGap,
				sourceReferences,
				retryCalls,
				queued: await queuedInheritances(),
				listed: list.ok
					? attestationListSchema
							.parse(await list.json())
							.attestations.map((row) => row.digest)
							.toSorted(byCodeUnit)
					: []
			}).toStrictEqual({
				afterGap: [
					{
						storePathHash: metadata.storePathHash,
						attempts: state === 'pending' ? 0 : 1,
						sourcePredicateType: buildOriginPredicateType,
						sourceDigest: earlierDigest
					}
				],
				sourceReferences: [{ digest }],
				retryCalls: 7,
				queued: [],
				listed: [earlierDigest, digest].toSorted(byCodeUnit)
			});
		}
	);

	it('lists the bundles that an attempt inherited before it failed', async () => {
		const destination = namedCache('partial-inheritance');
		const token = await initialiseViaWorker();
		await putWorkerTestCache(token, destination);
		const nar = await verifiableNar('partial-inheritance');
		const metadata = uploadMetadata({
			storePathHash: uniqueStorePathHash(),
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});
		await pushPathThroughTenant(fixtureTenant, token, metadata, nar);
		const sources = [predicateType, buildOriginPredicateType].map((type) => ({
			predicateType: type,
			bundle: sigstoreBundleBytes(narDigestHex(nar.narHash), type)
		}));

		for (const { bundle } of sources) {
			await attachBundle(token, metadata.storePathHash, bundle);
		}

		await pushPathThroughTenant(
			fixtureTenant,
			token,
			metadata,
			nar,
			destination
		);
		const originalHead = env.BLOBS.head.bind(env.BLOBS);
		let casHeads = 0;
		// The first bundle is referenced; the head of the second bundle fails.
		const failing = vi
			.spyOn(env.BLOBS, 'head')
			.mockImplementation((key: string) => {
				if (key.startsWith('cas/')) {
					casHeads += 1;

					if (casHeads === 2) {
						return Promise.reject(new Error('head failed'));
					}
				}

				return originalHead(key);
			});

		try {
			await drainInheritance();
		} finally {
			failing.mockRestore();
		}

		const list = await readFetch(
			`/cache/${destination.name}/attestations/${metadata.storePathHash}`
		);
		const [inherited] = await sortedSources(sources);

		expect({
			queued: await queuedInheritances(),
			cursor: await queuedBundleCursor(),
			listStatus: list.status,
			listed: list.ok
				? attestationListSchema.parse(await list.json()).attestations.length
				: 0
		}).toStrictEqual({
			queued: [{ storePathHash: metadata.storePathHash, attempts: 1 }],
			cursor: [
				{
					sourcePredicateType: inherited?.predicateType,
					sourceDigest: inherited?.digest,
					sourceReferenceComplete: false
				}
			],
			listStatus: StatusCodes.OK,
			listed: 1
		});
	});

	it('writes the inherited list of the destination when the cursor write after the last bundle fails', async () => {
		const { destination, metadata, digest } = await reusedPathWithSourceBundle(
			'cursor-save-after-bundle'
		);
		const rejection = await runInDurableObject(
			fixtureWorkerServer(),
			async (instance, state) => {
				const { sql } = state.storage;
				const exec = sql.exec.bind(sql);
				const refusal = vi
					.spyOn(sql, 'exec')
					.mockImplementation((query: string, ...bindings: unknown[]) => {
						if (
							query.startsWith(inheritanceCursorWrite) &&
							bindings.includes(digest)
						) {
							throw new Error('cursor write refused');
						}

						return exec(query, ...bindings);
					});

				try {
					await attestationsFor(instance.context).drainInheritanceQueue(
						rootLogger()
					);
				} catch (error) {
					return error;
				} finally {
					refusal.mockRestore();
				}

				return;
			}
		);
		const list = await readFetch(
			`/cache/${destination.name}/attestations/${metadata.storePathHash}`
		);

		expect({
			rejection,
			queued: await queuedInheritances(),
			listStatus: list.status,
			listed: list.ok
				? attestationListSchema
						.parse(await list.json())
						.attestations.map((entry) => entry.digest)
				: []
		}).toStrictEqual({
			rejection: undefined,
			queued: [{ storePathHash: metadata.storePathHash, attempts: 1 }],
			listStatus: StatusCodes.OK,
			listed: [digest]
		});
	});

	// The slice pays for the clock read, the page and one bundle, so the attempt
	// inherits one bundle and stops with `budget-exhausted` before the second.
	// The path has 11 earlier failures, so the failed cursor write exhausts it.
	it('writes the inherited list of the destination when the cursor write fails after an attempt runs out of subrequests', async () => {
		const destination = namedCache('cursor-save-budget');
		const token = await initialiseViaWorker();
		await putWorkerTestCache(token, destination);
		const nar = await verifiableNar('cursor-save-budget');
		const metadata = uploadMetadata({
			storePathHash: uniqueStorePathHash(),
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});
		await pushPathThroughTenant(fixtureTenant, token, metadata, nar);
		const digests: Sha256HexDigest[] = [];
		for (const type of [predicateType, buildOriginPredicateType]) {
			const bundle = sigstoreBundleBytes(narDigestHex(nar.narHash), type);
			digests.push(sha256HexDigestSchema.parse(await sha256HexBytes(bundle)));
			await attachBundle(token, metadata.storePathHash, bundle);
		}
		await drainInheritance();
		await pushPathThroughTenant(
			fixtureTenant,
			token,
			metadata,
			nar,
			destination
		);
		await runInDurableObject(fixtureWorkerServer(), (instance) => {
			instance.context.db
				.update(schema.attestationInheritances)
				.set({ attempts: 11 })
				.run();
		});
		const refused: string[] = [];
		await runInDurableObject(fixtureWorkerServer(), async (instance, state) => {
			const { sql } = state.storage;
			const exec = sql.exec.bind(sql);
			const refusal = vi
				.spyOn(sql, 'exec')
				.mockImplementation((query: string, ...bindings: unknown[]) => {
					const passed = digests.find((digest) => bindings.includes(digest));
					if (
						passed !== undefined &&
						query.startsWith(inheritanceCursorWrite)
					) {
						refused.push(passed);
						throw new Error('cursor write refused');
					}

					return exec(query, ...bindings);
				});

			try {
				await withSubrequestSlice(
					() =>
						attestationsFor(instance.context).drainInheritanceQueue(
							rootLogger()
						),
					{ subrequests: 8, reserve: 0 }
				);
			} finally {
				refusal.mockRestore();
			}
		});
		const list = await readFetch(
			`/cache/${destination.name}/attestations/${metadata.storePathHash}`
		);
		const failures = await runInDurableObject(
			fixtureWorkerServer(),
			(instance) =>
				instance.context.db
					.select({
						exhaustion: schema.attestationInheritanceFailures.exhaustion
					})
					.from(schema.attestationInheritanceFailures)
					.all()
		);

		expect({
			queued: await queuedInheritances(),
			failures,
			listStatus: list.status,
			listed: list.ok
				? attestationListSchema
						.parse(await list.json())
						.attestations.map((entry) => entry.digest)
				: []
		}).toStrictEqual({
			queued: [],
			failures: [{ exhaustion: 'attempt-limit' }],
			listStatus: StatusCodes.OK,
			listed: refused.slice(0, 1)
		});
	});

	it('reports the original inheritance error when saving the cursor also fails', async () => {
		const destination = namedCache('cursor-write-failure');
		const token = await initialiseViaWorker();
		await putWorkerTestCache(token, destination);
		const nar = await verifiableNar('cursor-write-failure');
		const metadata = uploadMetadata({
			storePathHash: uniqueStorePathHash(),
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});
		await pushPathThroughTenant(fixtureTenant, token, metadata, nar);
		for (const type of [predicateType, buildOriginPredicateType]) {
			await attachBundle(
				token,
				metadata.storePathHash,
				sigstoreBundleBytes(narDigestHex(nar.narHash), type)
			);
		}
		await pushPathThroughTenant(
			fixtureTenant,
			token,
			metadata,
			nar,
			destination
		);
		const headFailure = new Error('head failed');
		const originalHead = env.BLOBS.head.bind(env.BLOBS);
		const save = vi.spyOn(InheritanceCursor.prototype, 'save');
		let casHeads = 0;
		const failing = vi
			.spyOn(env.BLOBS, 'head')
			.mockImplementation((key: string) => {
				if (key.startsWith('cas/')) {
					casHeads += 1;

					if (casHeads === 2) {
						save.mockImplementation(() => {
							throw new Error('cursor write failed');
						});
						return Promise.reject(headFailure);
					}
				}

				return originalHead(key);
			});
		const capture = startCapture();
		let rejection: unknown;

		try {
			await runInDurableObject(fixtureWorkerServer(), async (instance) => {
				const cache = resolvedCache(instance.context, destination);
				const [narInfo] = new NarInfoObjectsService(
					instance.context
				).narInfoRowsFor(cache, [metadata.storePathHash]);
				if (narInfo === undefined) {
					throw new Error('The destination must have the path.');
				}
				await attestationsFor(instance.context).inheritFromTenant(
					rootLogger(),
					{
						cache,
						storePathHash: metadata.storePathHash,
						generation: narInfo.generation,
						narHash: narInfo.narHash
					}
				);
			});
		} catch (error) {
			rejection = error;
		} finally {
			capture.stop();
			failing.mockRestore();
			save.mockRestore();
		}

		expect({
			isHeadFailure: rejection === headFailure,
			cursorWriteFailures: capture.logs
				.filter(
					(entry) =>
						entry.message === 'attestation inheritance cursor write failed'
				)
				.map((entry) => entry.level)
		}).toStrictEqual({ isHeadFailure: true, cursorWriteFailures: ['warning'] });
	});

	it.each([
		{ destinationAccess: 'public' },
		{ destinationAccess: 'private' }
	] satisfies {
		destinationAccess: CacheAccessMode;
	}[])(
		'keeps private source bundles private when the destination is $destinationAccess',
		async ({ destinationAccess }) => {
			const source = namedCache('private-source');
			const destination = namedCache(`${destinationAccess}-reused`);
			const token = await initialiseViaWorker();
			await putWorkerTestCache(token, source, 'private');
			await putWorkerTestCache(token, destination, destinationAccess);
			const nar = await verifiableNar('attestation-private-reused-path');
			const metadata = uploadMetadata({
				storePathHash: uniqueStorePathHash(),
				narHash: nar.narHash,
				narSize: nar.narSize,
				fileHash: nar.fileHash,
				fileSize: nar.narBytes.byteLength
			});
			await pushPathThroughTenant(fixtureTenant, token, metadata, nar, source);
			const bundle = sigstoreBundleBytes(narDigestHex(nar.narHash));
			const digest = sha256HexDigestSchema.parse(await sha256HexBytes(bundle));
			await attachBundle(token, metadata.storePathHash, bundle, source);
			await pushPathThroughTenant(
				fixtureTenant,
				token,
				metadata,
				nar,
				destination
			);
			await drainInheritance();
			await provisionFixtureTenant();
			await provisionFixtureReader();
			const authorised = {
				headers: { authorization: fixtureReaderAuthorization }
			};

			const list = await readFetch(
				`/cache/${destination.name}/attestations/${metadata.storePathHash}`,
				{ init: authorised }
			);
			const bundleRead = await readFetch(
				`/cache/${destination.name}/attestation-bundles/${digest}`,
				{ init: authorised }
			);

			expect({
				listStatus: list.status,
				bundleStatus: bundleRead.status,
				list: list.ok
					? attestationListSchema.parse(await list.json())
					: undefined
			}).toStrictEqual({
				listStatus: StatusCodes.NOT_FOUND,
				bundleStatus: StatusCodes.NOT_FOUND,
				list: undefined
			});
		}
	);

	it('inherits a private cache attestation from its earlier path generation', async () => {
		const cache = namedCache('private-recommit');
		const token = await initialiseViaWorker();
		await putWorkerTestCache(token, cache, 'private');
		const nar = await verifiableNar('private-recommit-attestation');
		const metadata = uploadMetadata({
			storePathHash: uniqueStorePathHash(),
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});
		await pushPathThroughTenant(fixtureTenant, token, metadata, nar, cache);
		const bundle = sigstoreBundleBytes(narDigestHex(nar.narHash));
		const digest = sha256HexDigestSchema.parse(await sha256HexBytes(bundle));
		await attachBundle(token, metadata.storePathHash, bundle, cache);
		await env.BLOBS.delete(await currentNarObjectKey(metadata.narHash));
		await runReaperDemote(rootLogger(), env);
		await pushPathThroughTenant(
			fixtureTenant,
			token,
			metadata,
			nar,
			cache,
			async () => {
				await runInDurableObject(fixtureWorkerServer(), async (instance) => {
					const resolved = resolvedCache(instance.context, cache);
					const queued = instance.context.db
						.select()
						.from(schema.narInfoDeletions)
						.where(eq(schema.narInfoDeletions.cacheId, resolved.id))
						.all();
					expect(
						queued.map((row) => ({
							generation: row.generation,
							storePathHash: row.storePathHash
						}))
					).toStrictEqual([
						{
							generation: narInfoGenerationSchema.parse(0),
							storePathHash: metadata.storePathHash
						}
					]);
					const narInfoObjects = new NarInfoObjectsService(instance.context);
					const attestationCas = new AttestationCasService(instance.context);
					const attestations = new AttestationsService(
						instance.context,
						new CacheRegistrationService(instance.context),
						attestationCas,
						narInfoObjects
					);
					const deletionQueue = new DeletionQueueService(
						instance.context,
						attestationCas,
						attestations,
						narInfoObjects
					);

					await instance.context.criticalSection(() =>
						deletionQueue.retireTornDownNarInfos(resolved, queued)
					);
				});
			}
		);
		// The commit has cleared its pending upload, and the new generation is
		// in the inheritance queue. Retirement still defers the queued edge.
		await runInDurableObject(fixtureWorkerServer(), async (instance) => {
			const resolved = resolvedCache(instance.context, cache);
			const queued = instance.context.db
				.select()
				.from(schema.narInfoDeletions)
				.where(eq(schema.narInfoDeletions.cacheId, resolved.id))
				.all();
			const narInfoObjects = new NarInfoObjectsService(instance.context);
			const attestationCas = new AttestationCasService(instance.context);
			const deletionQueue = new DeletionQueueService(
				instance.context,
				attestationCas,
				attestationsFor(instance.context),
				narInfoObjects
			);

			await instance.context.criticalSection(() =>
				deletionQueue.retireTornDownNarInfos(resolved, queued)
			);
		});
		await drainInheritance();
		const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
		const references = await database
			.select({ generation: d1Schema.attestationReference.generation })
			.from(d1Schema.attestationReference)
			.where(eq(d1Schema.attestationReference.digest, digest));
		const edge = await database
			.select({ generation: d1Schema.blobReference.generation })
			.from(d1Schema.blobReference)
			.where(
				and(
					eq(d1Schema.blobReference.tenant, fixtureTenant),
					eq(d1Schema.blobReference.cacheName, cache.name),
					eq(d1Schema.blobReference.storePathHash, metadata.storePathHash)
				)
			)
			.orderBy(desc(d1Schema.blobReference.generation))
			.get();

		expect({
			currentGeneration: edge?.generation,
			generations: references.map((row) => row.generation)
		}).toStrictEqual({
			currentGeneration: narInfoGenerationSchema.parse(1),
			generations: [
				narInfoGenerationSchema.parse(0),
				narInfoGenerationSchema.parse(1)
			]
		});
		const retired = await flushDeletionQueue();
		const queued = await runInDurableObject(fixtureWorkerServer(), (instance) =>
			instance.context.db
				.select({ generation: schema.narInfoDeletions.generation })
				.from(schema.narInfoDeletions)
				.where(
					eq(
						schema.narInfoDeletions.cacheId,
						resolvedCache(instance.context, cache).id
					)
				)
				.all()
		);
		const remaining = await database
			.select({ generation: d1Schema.attestationReference.generation })
			.from(d1Schema.attestationReference)
			.where(eq(d1Schema.attestationReference.digest, digest));
		const list = await readFetch(
			`/cache/${cache.name}/attestations/${metadata.storePathHash}`,
			{ init: { headers: { authorization: `Bearer ${token}` } } }
		);
		const served = await readFetch(
			`/cache/${cache.name}/attestation-bundles/${digest}`,
			{ init: { headers: { authorization: `Bearer ${token}` } } }
		);
		// The flush counts deleted narinfo objects. Generation 1 owns the object,
		// so retiring generation 0 deletes none.
		expect({
			retired,
			queued,
			generations: remaining.map((row) => row.generation),
			listStatus: list.status,
			bundle: new Uint8Array(await served.arrayBuffer())
		}).toStrictEqual({
			retired: 0,
			queued: [],
			generations: [narInfoGenerationSchema.parse(1)],
			listStatus: StatusCodes.OK,
			bundle
		});
	});

	it('rejects a bundle filed against a different NAR subject', async () => {
		const token = await initialiseViaWorker();
		const storePathHash = uniqueStorePathHash();
		const nar = await verifiableNar('attestation-subject-good');
		const metadata = uploadMetadata({
			storePathHash,
			narHash: nar.narHash,
			narSize: nar.narSize,
			fileHash: nar.fileHash,
			fileSize: nar.narBytes.byteLength
		});
		await pushPathThroughTenant(fixtureTenant, token, metadata, nar);
		const other = await verifiableNar('attestation-subject-wrong');
		const bundle = sigstoreBundleBytes(narDigestHex(other.narHash));

		const response = await attachBundleResponse(
			token,
			metadata.storePathHash,
			bundle
		);
		const list = await readFetch(`/attestations/${metadata.storePathHash}`);
		const body = orpcErrorBodyShape(await response.json());

		expect({
			status: response.status,
			body,
			refs: await attestationReferenceRows(),
			objects: await casObjectRows(),
			listStatus: list.status
		}).toStrictEqual({
			status: StatusCodes.UNPROCESSABLE_ENTITY,
			body: {
				defined: false,
				code: 'UNPROCESSABLE_CONTENT',
				status: StatusCodes.UNPROCESSABLE_ENTITY,
				data: undefined
			},
			refs: [],
			objects: [],
			listStatus: StatusCodes.NOT_FOUND
		});
	});

	it('returns the completed attachment when the client repeats its upload ID', async () => {
		const { token, metadata, bundle } = await committedPathBundle();
		const digest = sha256HexDigestSchema.parse(await sha256HexBytes(bundle));
		const decision = attestationUploadDecisionSchema.parse(
			await negotiate(token, metadata.storePathHash, digest)
		);

		await env.BLOBS.put(decision.r2Key, bundle, { sha256: hexBytes(digest) });
		const path = `/attestations/${decision.uploadId}/attach`;
		const first = await authorisedWorkerFetch(path, token, { method: 'POST' });
		const repeated = await authorisedWorkerFetch(path, token, {
			method: 'POST'
		});

		expect({
			first: {
				status: first.status,
				body: await first.json()
			},
			repeated: {
				status: repeated.status,
				body: await repeated.json()
			}
		}).toStrictEqual({
			first: {
				status: StatusCodes.OK,
				body: {
					storePathHash: metadata.storePathHash,
					digest,
					predicateType: 'https://slsa.dev/provenance/v1',
					status: 'attached'
				}
			},
			repeated: {
				status: StatusCodes.OK,
				body: {
					storePathHash: metadata.storePathHash,
					digest,
					predicateType: 'https://slsa.dev/provenance/v1',
					status: 'already-present'
				}
			}
		});
	});

	it('rejects non-DSSE Sigstore content without filing a CAS object', async () => {
		const { token, metadata } = await committedPathBundle();
		const encoder = new TextEncoder();
		const garbage = encoder.encode('not a sigstore bundle');

		const response = await attachBundleResponse(
			token,
			metadata.storePathHash,
			garbage
		);
		const body = orpcErrorBodyShape(await response.json());

		expect({
			status: response.status,
			body,
			refs: await attestationReferenceRows(),
			objects: await casObjectRows()
		}).toStrictEqual({
			status: StatusCodes.UNPROCESSABLE_ENTITY,
			body: {
				defined: false,
				code: 'UNPROCESSABLE_CONTENT',
				status: StatusCodes.UNPROCESSABLE_ENTITY,
				data: undefined
			},
			refs: [],
			objects: []
		});
	});

	it('does not materialise a missing descriptor list during a read', async () => {
		const { token, metadata, bundle } = await committedPathBundle();
		await attachBundle(token, metadata.storePathHash, bundle);
		const key = attestationListObjectKey(
			fixtureTenant,
			metadata.storePathHash,
			{ kind: 'default' }
		);
		await env.BLOBS.delete(key);
		const beforeRead = {
			refs: await attestationReferenceRows(),
			objects: await casObjectRows(),
			descriptorPresent: (await env.BLOBS.head(key)) !== null
		};

		const list = await readFetch(`/attestations/${metadata.storePathHash}`);
		const head = await readFetch(`/attestations/${metadata.storePathHash}`, {
			init: {
				method: 'HEAD'
			}
		});

		expect({
			getStatus: list.status,
			headStatus: head.status,
			beforeRead,
			afterRead: {
				refs: await attestationReferenceRows(),
				objects: await casObjectRows(),
				descriptorPresent: (await env.BLOBS.head(key)) !== null
			}
		}).toStrictEqual({
			getStatus: StatusCodes.NOT_FOUND,
			headStatus: StatusCodes.NOT_FOUND,
			beforeRead,
			afterRead: beforeRead
		});
	});

	it('gates descriptor and bundle reads in private mode', async () => {
		const { token, metadata, bundle, digest } = await committedPathBundle();
		await attachBundle(token, metadata.storePathHash, bundle);
		await provisionFixtureTenant({ defaultCacheAccess: 'private' });
		await provisionFixtureReader();
		const authorised = {
			headers: { authorization: fixtureReaderAuthorization }
		};

		const listDenied = await readFetch(
			`/attestations/${metadata.storePathHash}`
		);
		const list = await readFetch(`/attestations/${metadata.storePathHash}`, {
			init: authorised
		});
		const bundleDenied = await readFetch(`/attestation-bundles/${digest}`);
		const bundleRead = await readFetch(`/attestation-bundles/${digest}`, {
			init: authorised
		});

		expect({
			listDenied: listDenied.status,
			list: list.status,
			listControl: list.headers.get('cache-control'),
			bundleDenied: bundleDenied.status,
			bundle: bundleRead.status,
			bundleControl: bundleRead.headers.get('cache-control')
		}).toStrictEqual({
			listDenied: StatusCodes.UNAUTHORIZED,
			list: StatusCodes.OK,
			listControl: 'no-store, no-transform',
			bundleDenied: StatusCodes.UNAUTHORIZED,
			bundle: StatusCodes.OK,
			bundleControl: 'no-store, no-transform'
		});
	});

	it('negotiates reuse only from this tenant own attestation edges', async () => {
		const { token, metadata, bundle, digest, nar } =
			await committedPathBundle();
		await attachBundle(token, metadata.storePathHash, bundle);
		const issuer = await provisionNamedTenant('other');
		const otherToken = await issueTokenForTenant(
			testServerFor('other'),
			issuer,
			cacheWriteGrants()
		);
		await pushPathThroughTenant('other', otherToken, metadata, nar);

		const own = await negotiate(token, metadata.storePathHash, digest);
		const other = await negotiateTenant(
			'other',
			otherToken,
			metadata.storePathHash,
			digest
		);
		const otherUpload = attestationUploadDecisionSchema.parse(other);

		expect({
			own,
			other: otherUpload,
			pending: await pendingAttestationRowsFor('other')
		}).toStrictEqual({
			own: {
				action: 'skip',
				storePathHash: metadata.storePathHash,
				digest
			},
			other: {
				action: 'upload',
				storePathHash: metadata.storePathHash,
				digest,
				uploadId: otherUpload.uploadId,
				r2Key: otherUpload.r2Key,
				expiresAt: otherUpload.expiresAt
			},
			pending: [
				{
					id: otherUpload.uploadId,
					r2Key: otherUpload.r2Key,
					expiresAt: otherUpload.expiresAt
				}
			]
		});
	});

	it('404s a referenced bundle whose shared CAS object is absent', async () => {
		const { token, metadata, bundle, digest } = await committedPathBundle();
		await attachBundle(token, metadata.storePathHash, bundle);
		await env.BLOBS.delete(await currentCasObjectKey(digest));

		const response = await readFetch(`/attestation-bundles/${digest}`);

		expect(response.status).toBe(StatusCodes.NOT_FOUND);
	});

	it('rejects over-quota attach before promoting a CAS object', async () => {
		const { token, metadata, nar, bundle, digest } =
			await committedPathBundle();
		const quotaBytes = nar.narBytes.byteLength + bundle.byteLength - 1;
		await provisionFixtureTenant({ quotaBytes });

		const response = await attachBundleResponse(
			token,
			metadata.storePathHash,
			bundle
		);

		const body = orpcErrorBodyShape(await response.json());

		expect({
			status: response.status,
			body,
			refs: await attestationReferenceRows(),
			presence: await tenantCasBlobRows(),
			objects: await casObjectRows(),
			casObjectPresent:
				(await env.BLOBS.head(casObjectKey(digest, 2))) !== null,
			usage: await tenantUsageRow()
		}).toStrictEqual({
			status: StatusCodes.INSUFFICIENT_STORAGE,
			body: {
				defined: false,
				code: 'INSUFFICIENT_STORAGE',
				status: StatusCodes.INSUFFICIENT_STORAGE,
				data: undefined
			},
			refs: [],
			presence: [],
			objects: [],
			casObjectPresent: false,
			usage: {
				bytes: nar.narBytes.byteLength,
				narinfos: 1,
				blobs: 1,
				casBytes: 0,
				casBlobs: 0,
				quotaBytes
			}
		});
	});

	it('does not file an attestation against a generation replaced during attach', async () => {
		const { token, metadata, bundle, digest } = await committedPathBundle();
		const replacement = await verifiableNar('attestation-race-replacement');
		const decision = attestationUploadDecisionSchema.parse(
			await negotiate(token, metadata.storePathHash, digest)
		);

		await env.BLOBS.put(decision.r2Key, bundle, { sha256: hexBytes(digest) });

		const error = await runInDurableObject(
			fixtureWorkerServer(),
			async (instance) => {
				const cache = resolvedCache(instance.context);

				class RacingAttestationCasService extends AttestationCasService {
					override async measureStagedBundle(
						key: R2ObjectKey
					): ReturnType<typeof instance.measureAttestationBundle> {
						const measured = await super.measureStagedBundle(key);
						instance.context.db
							.update(schema.narInfos)
							.set({
								narHash: replacement.narHash,
								generation: narInfoGenerationSchema.parse(1)
							})
							.where(
								and(
									eq(schema.narInfos.cacheId, cache.id),
									eq(schema.narInfos.storePathHash, metadata.storePathHash)
								)
							)
							.run();

						return measured;
					}
				}
				const attestations = new AttestationsService(
					instance.context,
					new CacheRegistrationService(instance.context),
					new RacingAttestationCasService(instance.context),
					new NarInfoObjectsService(instance.context)
				);

				try {
					return await attestations.attach(cache.scope, decision.uploadId);
				} catch (error: unknown) {
					return error;
				}
			}
		);
		expect(error).toBeInstanceOf(AttestationPathNotFoundError);
		if (!(error instanceof AttestationPathNotFoundError)) {
			throw error;
		}

		expect({
			error: {
				name: error.name,
				status: error.status,
				storePathHash: error.storePathHash
			},
			refs: await attestationReferenceRows(),
			objects: await casObjectRows()
		}).toStrictEqual({
			error: {
				name: AttestationPathNotFoundError.name,
				status: StatusCodes.NOT_FOUND,
				storePathHash: metadata.storePathHash
			},
			refs: [],
			objects: []
		});
	});

	it('garbage-collects expired pending attestation uploads and staging objects', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
		const { token, metadata, bundle, digest } = await committedPathBundle();
		const existingPending = await pendingAttestationRows();
		const decision = attestationUploadDecisionSchema.parse(
			await negotiate(token, metadata.storePathHash, digest)
		);

		await env.BLOBS.put(decision.r2Key, bundle, { sha256: hexBytes(digest) });

		const expiredPending = {
			id: decision.uploadId,
			r2Key: decision.r2Key,
			expiresAt: '2026-01-01T00:15:00.000Z'
		};
		expect(await pendingAttestationRows()).toStrictEqual(
			[...existingPending, expiredPending].toSorted(compareById)
		);
		await expect(env.BLOBS.head(decision.r2Key)).resolves.not.toBeNull();

		vi.setSystemTime(new Date('2026-01-01T00:16:00.000Z'));

		await fixtureWorkerServer().runGarbageCollection();

		expect(await pendingAttestationRows()).toStrictEqual(existingPending);
		await expect(env.BLOBS.head(decision.r2Key)).resolves.toBeNull();
	});

	it('rejects an oversized bundle from metadata without filing a CAS object', async () => {
		const { token, metadata } = await committedPathBundle();
		const bundle = new Uint8Array(1024 * 1024 + 1);
		const digest = sha256HexDigestSchema.parse(await sha256HexBytes(bundle));
		const decision = attestationUploadDecisionSchema.parse(
			await negotiate(token, metadata.storePathHash, digest)
		);

		await env.BLOBS.put(decision.r2Key, bundle, { sha256: hexBytes(digest) });

		const response = await authorisedWorkerFetch(
			`/attestations/${decision.uploadId}/attach`,
			token,
			{ method: 'POST' }
		);

		const staging = await env.BLOBS.head(decision.r2Key);
		const pending = await pendingAttestationRows();
		const body = orpcErrorBodyShape(await response.json());

		expect({
			status: response.status,
			body,
			refs: await attestationReferenceRows(),
			objects: await casObjectRows(),
			pending: pending.filter((row) => row.id === decision.uploadId),
			stagingPresent: staging !== null
		}).toStrictEqual({
			status: StatusCodes.REQUEST_TOO_LONG,
			body: {
				defined: false,
				code: 'PAYLOAD_TOO_LARGE',
				status: StatusCodes.REQUEST_TOO_LONG,
				data: undefined
			},
			refs: [],
			objects: [],
			pending: [],
			stagingPresent: false
		});
	});

	// A re-run of `cupboard attest` over an unchanged closure sends one bundle for
	// each already-attested path, and negotiate heads the CAS object of every one
	// whose path is committed and whose digest it already records. A bundle's
	// digest is the hash of its own document, so no two bundles in a closure
	// share one and the deduplication by digest saves nothing. One page of
	// bundles therefore costs one subrequest each, and a page larger than the
	// invocation's subrequests cannot be served at all: the call that exceeds
	// the ceiling throws, and the caller gets nothing back.
	it('costs one subrequest for each already-attested bundle of a page', async () => {
		const extra = 4;
		const first = await committedPathBundle();
		const { token } = first;
		await attachBundle(token, first.metadata.storePathHash, first.bundle);
		const bundles = [
			{ storePathHash: first.metadata.storePathHash, digest: first.digest }
		];

		for (let index = 0; index < extra; index += 1) {
			const nar = await verifiableNar(`attested-${String(index)}`);
			const metadata = uploadMetadata({
				storePathHash: uniqueStorePathHash(),
				narHash: nar.narHash,
				narSize: nar.narSize,
				fileHash: nar.fileHash,
				fileSize: nar.narBytes.byteLength
			});
			await pushPathThroughTenant(fixtureTenant, token, metadata, nar);
			const bundle = sigstoreBundleBytes(narDigestHex(nar.narHash));
			await attachBundle(token, metadata.storePathHash, bundle);
			bundles.push({
				storePathHash: metadata.storePathHash,
				digest: sha256HexDigestSchema.parse(await sha256HexBytes(bundle))
			});
		}

		const heads = vi.spyOn(env.BLOBS, 'head');

		try {
			const response = await authorisedWorkerFetch('/attestations', token, {
				body: JSON.stringify({ pushId: testPushId, bundles }),
				headers: { 'content-type': 'application/json' },
				method: 'POST'
			});

			expect(response.status).toBe(StatusCodes.OK);

			const casHeads = heads.mock.calls.filter(
				(call) => typeof call[0] === 'string' && call[0].startsWith('cas/')
			).length;
			const pageHeads =
				(casHeads / bundles.length) * attestationNegotiateMaxBundles;

			expect({
				headsPerBundle: casHeads / bundles.length,
				pageFitsTheCeiling:
					pageHeads <= workersInvocationAllowances.free.subrequests
			}).toStrictEqual({ headsPerBundle: 1, pageFitsTheCeiling: true });
		} finally {
			heads.mockRestore();
		}
	});

	it('fits a maximum distinct-digest page through cold and warm request dispatch', async () => {
		const first = await committedPathBundle();
		const digests = Array.from(
			{ length: attestationNegotiateMaxBundles },
			(_, index) =>
				sha256HexDigestSchema.parse((index + 1).toString(16).padStart(64, '0'))
		);
		const database = drizzleD1(env.CUPBOARD_DB, {
			schema: { casObject: d1Schema.casObject }
		});

		for (const page of chunk(digests, 25)) {
			await database
				.insert(d1Schema.casObject)
				.values(
					page.map((digest) => ({
						digest,
						size: 1,
						storedAt: isoTimestamp(new Date())
					}))
				)
				.run();
		}

		const bundles = digests.map((digest) => ({
			storePathHash: first.metadata.storePathHash,
			digest
		}));
		const now = new Date();
		vi.useFakeTimers();
		vi.setSystemTime(now);
		const expiresAt = isoTimestamp(new Date(now.getTime() + 15 * 60 * 1000));

		let result;

		try {
			result = await runInDurableObject(
				fixtureWorkerServer(),
				async (instance, state) => {
					const restarted = new CupboardServer(state, {
						...instance.context.env,
						BLOBS: env.BLOBS,
						CUPBOARD_DB: env.CUPBOARD_DB,
						CUPBOARD_SUBREQUESTS_PER_INVOCATION: String(
							workersInvocationAllowances.free.subrequests
						)
					});

					const negotiate = () =>
						withSubrequestSlice(
							async () => {
								const availableBefore = subrequestsAvailable();
								const response = await restarted.fetch(
									new Request('https://cupboard.test/attestations', {
										body: JSON.stringify({ pushId: testPushId, bundles }),
										headers: {
											authorization: `Bearer ${first.token}`,
											'content-type': 'application/json'
										},
										method: 'POST'
									})
								);

								return {
									calls: availableBefore - subrequestsAvailable(),
									httpStatus: response.status,
									body: attestationNegotiateResponseSchema.parse(
										await response.json()
									)
								};
							},
							{
								subrequests: workersInvocationAllowances.free.subrequests,
								reserve: subrequestSafetyReserve
							}
						);

					const previousIds = new Set(
						restarted.context.db
							.select({ id: schema.pendingAttestations.id })
							.from(schema.pendingAttestations)
							.all()
							.map((row) => row.id)
					);
					const newUploadIds = () => {
						const rows = restarted.context.db
							.select({
								id: schema.pendingAttestations.id,
								digest: schema.pendingAttestations.digest
							})
							.from(schema.pendingAttestations)
							.all()
							.filter((row) => !previousIds.has(row.id));
						for (const row of rows) {
							previousIds.add(row.id);
						}
						const ids = new Map(rows.map((row) => [row.digest, row.id]));
						expect(
							rows.map((row) => row.digest).toSorted(byCodeUnit)
						).toStrictEqual([...digests].toSorted(byCodeUnit));
						return bundles.map((bundle) => ids.get(bundle.digest));
					};
					const cold = await negotiate();
					const coldUploadIds = newUploadIds();
					const warm = await negotiate();
					const warmUploadIds = newUploadIds();
					return { cold, warm, coldUploadIds, warmUploadIds };
				}
			);
		} finally {
			vi.useRealTimers();
		}

		const decisions = (uploadIds: typeof result.coldUploadIds) =>
			bundles.map((bundle, index) => {
				const uploadId = uploadIds[index];

				if (uploadId === undefined) {
					throw new Error('missing expected upload ID');
				}

				return {
					action: 'upload' as const,
					...bundle,
					uploadId,
					r2Key: attestationStagingObjectKey(testPushId, uploadId),
					expiresAt
				};
			});

		expect({ cold: result.cold, warm: result.warm }).toStrictEqual({
			cold: {
				calls: 855,
				httpStatus: StatusCodes.OK,
				body: {
					bundles: decisions(result.coldUploadIds)
				}
			},
			warm: {
				calls: 854,
				httpStatus: StatusCodes.OK,
				body: {
					bundles: decisions(result.warmUploadIds)
				}
			}
		});
	});

	it('decides correctly for more bundles than a statement could bind', async () => {
		// 101 distinct storePathHashes and the cache would be 102 parameters if
		// the read bound a value per hash, so this pins the Durable Object read
		// that negotiate makes from a bound list.
		const { token, metadata, bundle, digest } = await committedPathBundle();
		await attachBundle(token, metadata.storePathHash, bundle);

		const uncommittedHashes = Array.from({ length: maxBoundParameters }, () =>
			uniqueStorePathHash()
		);
		const fakeDigest = sha256HexDigestSchema.parse('ab'.repeat(32));
		const bundles = [
			{ storePathHash: metadata.storePathHash, digest },
			...uncommittedHashes.map((storePathHash) => ({
				storePathHash,
				digest: fakeDigest
			}))
		];

		const response = await authorisedWorkerFetch('/attestations', token, {
			body: JSON.stringify({ pushId: testPushId, bundles }),
			headers: { 'content-type': 'application/json' },
			method: 'POST'
		});
		expect(response.status).toBe(StatusCodes.OK);
		const body = attestationNegotiateResponseSchema.parse(
			await response.json()
		);
		const decisions = body.bundles.map((b) =>
			attestationDecisionSchema.parse(b)
		);

		const skipDecisions = decisions.filter((d) => d.action === 'skip');
		const uploadDecisions = decisions.filter((d) => d.action === 'upload');

		expect({
			totalDecisions: decisions.length,
			skipCount: skipDecisions.length,
			uploadCount: uploadDecisions.length,
			skip: skipDecisions
		}).toStrictEqual({
			totalDecisions: maxBoundParameters + 1,
			skipCount: 1,
			uploadCount: maxBoundParameters,
			skip: [{ action: 'skip', storePathHash: metadata.storePathHash, digest }]
		});
	});
});

function attestationsFor(
	context: ServerContext,
	now?: () => number
): AttestationsService {
	return drivenDirectly(
		new AttestationsService(
			context,
			new CacheRegistrationService(context),
			new AttestationCasService(context),
			new NarInfoObjectsService(context),
			now
		)
	);
}

function testWorkerServer(instance: CupboardServer): TestCupboardServer {
	if (!(instance instanceof TestCupboardServer)) {
		throw new TypeError('The fixture object must run the test worker class.');
	}

	return instance;
}

// Runs the garbage-collection flush of the deletion queue and returns the
// number of narinfo objects that it deleted.
async function flushDeletionQueue(): Promise<number> {
	return runInDurableObject(fixtureWorkerServer(), (instance) =>
		instance.context.criticalSection(() =>
			deletionQueueFor(instance.context).flushQueuedNarInfoDeletions()
		)
	);
}

// Runs one drain of the inheritance queue, as the maintenance alarm does. The
// drain can make at most `subrequests` D1 and R2 calls.
async function drainInheritance(
	subrequests: number = workersInvocationAllowances.free.subrequests
): Promise<MaintenanceProgress> {
	const outcome = await runInDurableObject(fixtureWorkerServer(), (instance) =>
		withSubrequestSlice(
			() =>
				attestationsFor(instance.context).drainInheritanceQueue(rootLogger()),
			{ subrequests, reserve: 0 }
		)
	);

	return outcome.progress;
}

// Drains the inheritance queue at the clock's time, then moves the clock to
// the time when the queued path is next due.
async function drainWhenDue(clock: { nowMs: number }): Promise<{
	readonly delayMs: number;
	readonly rowsWritten: number;
}> {
	const cost = await drainInheritanceCost(() => clock.nowMs);
	const queued = await runInDurableObject(fixtureWorkerServer(), (instance) =>
		instance.context.db
			.select({ notBefore: schema.attestationInheritances.notBefore })
			.from(schema.attestationInheritances)
			.get()
	);
	if (queued === undefined) {
		throw new Error('The path must stay queued.');
	}
	const dueAt = Date.parse(queued.notBefore);
	const delayMs = dueAt - clock.nowMs;
	clock.nowMs = dueAt;

	return { delayMs, rowsWritten: cost.rowsWritten };
}

async function drainInheritanceCost(
	now?: () => number
): Promise<OperationCostRecord> {
	let cost: OperationCostRecord = noCost;

	await runInDurableObject(fixtureWorkerServer(), (instance) =>
		withOperationCost(
			'test-measurement',
			() =>
				attestationsFor(instance.context, now).drainInheritanceQueue(
					rootLogger()
				),
			(recorded) => {
				cost = recorded;
			}
		)
	);

	return cost;
}

// Drains the inheritance queue until one path has left it. Each pass runs one
// second after the previous one, so a path that a pass put back is due.
async function drainInheritanceToCompletion(
	drain: <T>(body: () => T) => T = asOneInvocation
): Promise<{
	readonly passes: number;
	readonly cost: OperationCostRecord;
}> {
	const clock = { nowMs: Date.now() };
	let passes = 0;
	let cost: OperationCostRecord = noCost;

	await runInDurableObject(fixtureWorkerServer(), (instance) =>
		withOperationCost(
			'test-measurement',
			async () => {
				const service = attestationsFor(instance.context, () => clock.nowMs);
				let remaining = 1;

				while (remaining > 0) {
					const outcome = await drain(() =>
						service.drainInheritanceQueue(rootLogger())
					);
					passes += 1;
					remaining -= outcome.dequeued.length;
					clock.nowMs += 1000;
				}
			},
			(recorded) => {
				cost = recorded;
			}
		)
	);

	return { passes, cost };
}

// Adds `count` public caches that have deleted the path and still protect it as
// an inheritance source. No D1 row refers to their copies, so inheritance reads
// one page for each cache and finds no bundle.
async function addDeletedPublicSources(
	metadata: ReturnType<typeof uploadMetadata>,
	count: number
): Promise<void> {
	await runInDurableObject(fixtureWorkerServer(), (instance, state) => {
		state.storage.sql.exec(
			`WITH RECURSIVE rows(value) AS (VALUES(1) UNION ALL SELECT value + 1 FROM rows WHERE value < ?)
			INSERT INTO cache_identity(kind, name, access, priority, created_at) SELECT 'named', printf('source-page-padding-%d', value), 'public', 40, ? FROM rows`,
			count,
			isoTimestamp(new Date())
		);
		const sequence = new WorkSequenceService(instance.context.db).current();
		state.storage.sql.exec(
			`INSERT INTO narinfo_deletion(cache_id, store_path_hash, nar_hash, generation, created_at, explicit, protection_cutoff, protection_captured_at)
			SELECT id, ?, ?, 0, ?, 1, ?, ? FROM cache_identity WHERE name LIKE 'source-page-padding-%'`,
			metadata.storePathHash,
			metadata.narHash,
			isoTimestamp(new Date()),
			sequence,
			isoTimestamp(new Date())
		);
	});
}

// Publishes a path to the default cache and to named public caches, `count`
// caches in total, and creates a public destination cache without the path.
async function pathInPublicCaches(
	name: string,
	count: number
): Promise<{
	readonly token: string;
	readonly sources: readonly CacheScope[];
	readonly destination: Extract<CacheScope, { kind: 'named' }>;
	readonly metadata: ReturnType<typeof uploadMetadata>;
	readonly nar: Awaited<ReturnType<typeof verifiableNar>>;
}> {
	const token = await initialiseViaWorker();
	const named = Array.from({ length: count - 1 }, (_, index) =>
		namedCache(`${name}-${String(index + 1)}`)
	);
	const destination = namedCache(`${name}-destination`);
	for (const cache of [...named, destination]) {
		await putWorkerTestCache(token, cache);
	}
	const nar = await verifiableNar(name);
	const metadata = uploadMetadata({
		storePathHash: uniqueStorePathHash(),
		narHash: nar.narHash,
		narSize: nar.narSize,
		fileHash: nar.fileHash,
		fileSize: nar.narBytes.byteLength
	});
	const sources = [defaultCacheScope, ...named];
	for (const source of sources) {
		await pushPathThroughTenant(fixtureTenant, token, metadata, nar, source);
	}
	await drainInheritance();

	return { token, sources, destination, metadata, nar };
}

function deletionQueueFor(context: ServerContext): DeletionQueueService {
	const narInfoObjects = new NarInfoObjectsService(context);
	const attestationCas = new AttestationCasService(context);
	return new DeletionQueueService(
		context,
		attestationCas,
		attestationsFor(context),
		narInfoObjects
	);
}

async function deleteFixtureSource(
	storePathHash: ReturnType<typeof storePathHashSchema.parse>
) {
	return runInDurableObject(fixtureWorkerServer(), (instance) =>
		deletionQueueFor(instance.context).deleteStorePath(
			defaultCacheScope,
			storePathHash,
			internalOrigin
		)
	);
}

// The default cache's read revocation fence for the path.
function readRevocationFence(
	storePathHash: ReturnType<typeof storePathHashSchema.parse>
) {
	const fence = d1Schema.pathReadRevocation;

	return drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
		.select({ generation: fence.generation })
		.from(fence)
		.where(
			and(
				eq(fence.tenant, fixtureTenant),
				eq(fence.cacheKind, 'default'),
				eq(fence.storePathHash, storePathHash)
			)
		)
		.get();
}

// Deletes the path from the default cache through a D1 binding that fails the
// read revocation batch, either before or after the batch writes the fence.
async function interruptExplicitDeletion(
	storePathHash: ReturnType<typeof storePathHashSchema.parse>,
	boundary: 'before-revocation' | 'after-revocation'
) {
	return runInDurableObject(fixtureWorkerServer(), async (instance, state) => {
		const injected = new Error('interrupted explicit deletion');
		const inner = instance.context.env.CUPBOARD_DB;
		let isRevocation = false;
		let atFailure:
			| {
					readonly fence: Awaited<ReturnType<typeof readRevocationFence>>;
					readonly pending: unknown;
			  }
			| undefined;
		const binding = fakeD1Database({
			prepare(query) {
				if (query.startsWith('insert into "path_read_revocation"')) {
					isRevocation = true;
				}
				return inner.prepare(query);
			},
			async batch<T>(statements: D1PreparedStatement[]) {
				if (!isRevocation) {
					return inner.batch<T>(statements);
				}

				isRevocation = false;
				if (boundary === 'after-revocation') {
					await inner.batch<T>(statements);
				}

				// Read before the deletion's critical section closes. After that, a
				// garbage-collection pass can write the fence for the queued explicit
				// deletion.
				atFailure = {
					fence: await readRevocationFence(storePathHash),
					pending: await state.storage.get(pathReadDemotionPendingKey)
				};
				throw injected;
			},
			exec: (query) => inner.exec(query),
			withSession: (constraint) => inner.withSession(constraint),
			dump: () =>
				Promise.reject(new Error('The fault fixture does not dump D1.'))
		});
		const context = new ServerContext(state, {
			...instance.context.env,
			CUPBOARD_DB: binding
		});

		try {
			await deletionQueueFor(context).deleteStorePath(
				defaultCacheScope,
				storePathHash,
				internalOrigin
			);
		} catch (error) {
			return { interrupted: error === injected, atFailure };
		}

		return { interrupted: false, atFailure };
	});
}

// Publishes a path to the default cache with one bundle, then publishes it to a
// named destination cache. The destination's inheritance row stays queued.
async function reusedPathWithSourceBundle(
	name: string,
	access: CacheAccessMode = 'public',
	beforeDestinationCommit?: (
		storePathHash: ReturnType<typeof storePathHashSchema.parse>
	) => Promise<void>
): Promise<{
	readonly token: string;
	readonly destination: Extract<CacheScope, { kind: 'named' }>;
	readonly metadata: ReturnType<typeof uploadMetadata>;
	readonly digest: Sha256HexDigest;
}> {
	const reused = await reusedPathWithSourceBundles(
		name,
		[predicateType],
		access,
		beforeDestinationCommit
	);

	return {
		...reused,
		digest: await sourceBundleDigest(reused.metadata, predicateType)
	};
}

// Publishes a path to the default cache with one bundle of each type in
// `predicateTypes`, then publishes it to a named destination cache. The
// destination's inheritance row stays queued.
async function reusedPathWithSourceBundles(
	name: string,
	predicateTypes: readonly string[],
	access: CacheAccessMode = 'public',
	beforeDestinationCommit?: (
		storePathHash: ReturnType<typeof storePathHashSchema.parse>
	) => Promise<void>
): Promise<{
	readonly token: string;
	readonly destination: Extract<CacheScope, { kind: 'named' }>;
	readonly metadata: ReturnType<typeof uploadMetadata>;
}> {
	const destination = namedCache(name);
	const token = await initialiseViaWorker();
	await putWorkerTestCache(token, destination, access);
	const nar = await verifiableNar(name);
	const metadata = uploadMetadata({
		storePathHash: uniqueStorePathHash(),
		narHash: nar.narHash,
		narSize: nar.narSize,
		fileHash: nar.fileHash,
		fileSize: nar.narBytes.byteLength
	});
	await pushPathThroughTenant(fixtureTenant, token, metadata, nar);
	for (const type of predicateTypes) {
		await attachBundle(
			token,
			metadata.storePathHash,
			sigstoreBundleBytes(narDigestHex(nar.narHash), type)
		);
	}
	await drainInheritance();
	await pushPathThroughTenant(
		fixtureTenant,
		token,
		metadata,
		nar,
		destination,
		beforeDestinationCommit === undefined
			? undefined
			: () => beforeDestinationCommit(metadata.storePathHash)
	);

	return { token, destination, metadata };
}

// The digest of the bundle of `type` that the fixtures attach to the path.
async function sourceBundleDigest(
	metadata: ReturnType<typeof uploadMetadata>,
	type: string
): Promise<Sha256HexDigest> {
	const bundle = sigstoreBundleBytes(narDigestHex(metadata.narHash), type);

	return sha256HexDigestSchema.parse(await sha256HexBytes(bundle));
}

// Makes a failed path due again without waiting for its retry delay.
async function makeQueuedInheritancesDue(): Promise<void> {
	await runInDurableObject(fixtureWorkerServer(), (instance) => {
		instance.context.db
			.update(schema.attestationInheritances)
			.set({ notBefore: isoTimestamp(new Date()) })
			.run();
	});
}

async function setCasState(
	digest: Sha256HexDigest,
	state: 'pending' | 'live'
): Promise<void> {
	await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
		.update(d1Schema.objectIncarnation)
		.set({ state })
		.where(
			and(
				eq(d1Schema.objectIncarnation.kind, 'cas'),
				eq(d1Schema.objectIncarnation.objectId, digest)
			)
		);
}

// Defers the queued path at the source bundle with `digest`. The deferral saves
// the path's cursor just before that bundle. Then sets the path's retry counts
// and makes the path due, as for a path that has waited that many times for the
// bundle.
async function deferAt(
	digest: Sha256HexDigest,
	counts: { readonly attempts: number; readonly deferrals: number }
): Promise<void> {
	await setCasState(digest, 'pending');
	await drainInheritance();
	await setCasState(digest, 'live');
	await runInDurableObject(fixtureWorkerServer(), (instance) => {
		instance.context.db
			.update(schema.attestationInheritances)
			.set({ ...counts, notBefore: isoTimestamp(new Date()) })
			.run();
	});
}

// Queues a path for inheritance from one source cache with two bundles.
// `digests` lists the bundles in the order that inheritance reads them.
async function reusedPathWithTwoBundles(name: string): Promise<{
	readonly digests: readonly [Sha256HexDigest, Sha256HexDigest];
}> {
	const types = [predicateType, buildOriginPredicateType];
	const { metadata } = await reusedPathWithSourceBundles(name, types);
	const subjectDigest = narDigestHex(metadata.narHash);
	const [first, second] = await sortedSources(
		types.map((type) => ({
			predicateType: type,
			bundle: sigstoreBundleBytes(subjectDigest, type)
		}))
	);
	if (first === undefined || second === undefined) {
		throw new Error('The path must have two source bundles.');
	}

	return { digests: [first.digest, second.digest] };
}

// Queues a path for inheritance from two source caches with one bundle each.
// Inheritance reads the cohort of `sources[0]` first, and `digests` lists the
// bundles of the sources in the same order.
async function reusedPathWithTwoSources(name: string): Promise<{
	readonly token: string;
	readonly sources: readonly [
		Extract<CacheScope, { kind: 'named' }>,
		Extract<CacheScope, { kind: 'named' }>
	];
	readonly digests: readonly [Sha256HexDigest, Sha256HexDigest];
}> {
	const first = namedCache(`${name}-first`);
	const second = namedCache(`${name}-second`);
	const destination = namedCache(`${name}-destination`);
	const token = await initialiseViaWorker();
	for (const cache of [first, second, destination]) {
		await putWorkerTestCache(token, cache);
	}
	const nar = await verifiableNar(name);
	const metadata = uploadMetadata({
		storePathHash: uniqueStorePathHash(),
		narHash: nar.narHash,
		narSize: nar.narSize,
		fileHash: nar.fileHash,
		fileSize: nar.narBytes.byteLength
	});
	for (const source of [first, second]) {
		await pushPathThroughTenant(fixtureTenant, token, metadata, nar, source);
	}
	await drainInheritance();
	const firstBundle = sigstoreBundleBytes(
		narDigestHex(nar.narHash),
		buildOriginPredicateType
	);
	const secondBundle = sigstoreBundleBytes(
		narDigestHex(nar.narHash),
		predicateType
	);
	await attachBundle(token, metadata.storePathHash, firstBundle, first);
	await attachBundle(token, metadata.storePathHash, secondBundle, second);
	await pushPathThroughTenant(fixtureTenant, token, metadata, nar, destination);

	return {
		token,
		sources: [first, second],
		digests: [
			sha256HexDigestSchema.parse(await sha256HexBytes(firstBundle)),
			sha256HexDigestSchema.parse(await sha256HexBytes(secondBundle))
		]
	};
}

// The predicate types and digests of `sources`, in the order that inheritance
// reads them.
async function sortedSources(
	sources: readonly {
		readonly predicateType: string;
		readonly bundle: Uint8Array;
	}[]
): Promise<
	{ readonly predicateType: string; readonly digest: Sha256HexDigest }[]
> {
	const digested = await Promise.all(
		sources.map(async (source) => ({
			predicateType: source.predicateType,
			digest: sha256HexDigestSchema.parse(await sha256HexBytes(source.bundle))
		}))
	);

	return digested.toSorted(
		(left, right) =>
			byCodeUnit(left.predicateType, right.predicateType) ||
			byCodeUnit(left.digest, right.digest)
	);
}

async function queuedBundleCursor(): Promise<unknown> {
	return runInDurableObject(fixtureWorkerServer(), (instance) =>
		instance.context.db
			.select({
				sourcePredicateType: schema.attestationInheritances.sourcePredicateType,
				sourceDigest: schema.attestationInheritances.sourceDigest,
				sourceReferenceComplete:
					schema.attestationInheritances.sourceReferenceComplete
			})
			.from(schema.attestationInheritances)
			.all()
	);
}

async function queuedRetryCounts(): Promise<
	{ readonly attempts: number; readonly deferrals: number }[]
> {
	return runInDurableObject(fixtureWorkerServer(), (instance) =>
		instance.context.db
			.select({
				attempts: schema.attestationInheritances.attempts,
				deferrals: schema.attestationInheritances.deferrals
			})
			.from(schema.attestationInheritances)
			.all()
	);
}

// The attestation flags of every path and queued deletion, in cache order.
async function attestationFlags(): Promise<{
	readonly paths: readonly boolean[];
	readonly deletions: readonly boolean[];
}> {
	return runInDurableObject(fixtureWorkerServer(), (instance) => {
		const { db } = instance.context;
		const flagsOf = (
			table: typeof schema.narInfos | typeof schema.narInfoDeletions
		): boolean[] =>
			db
				.select({ hasAttestations: table.hasAttestations })
				.from(table)
				.orderBy(table.cacheId)
				.all()
				.map((row) => row.hasAttestations);

		return {
			paths: flagsOf(schema.narInfos),
			deletions: flagsOf(schema.narInfoDeletions)
		};
	});
}

async function queuedInheritances(): Promise<
	{ readonly storePathHash: string; readonly attempts: number }[]
> {
	return runInDurableObject(fixtureWorkerServer(), (instance) =>
		instance.context.db
			.select({
				storePathHash: schema.attestationInheritances.storePathHash,
				attempts: schema.attestationInheritances.attempts
			})
			.from(schema.attestationInheritances)
			.all()
	);
}

async function committedPathBundle(): Promise<{
	readonly token: string;
	readonly nar: Awaited<ReturnType<typeof verifiableNar>>;
	readonly metadata: ReturnType<typeof uploadMetadata>;
	readonly bundle: Uint8Array;
	readonly digest: Sha256HexDigest;
}> {
	const token = await initialiseViaWorker();
	const nar = await verifiableNar('attestation-path');
	const storePathHash = uniqueStorePathHash();
	const metadata = uploadMetadata({
		storePathHash,
		narHash: nar.narHash,
		narSize: nar.narSize,
		fileHash: nar.fileHash,
		fileSize: nar.narBytes.byteLength
	});
	await pushPathThroughTenant(fixtureTenant, token, metadata, nar);
	const bundle = sigstoreBundleBytes(narDigestHex(nar.narHash));
	const digest = sha256HexDigestSchema.parse(await sha256HexBytes(bundle));

	return { token, nar, metadata, bundle, digest };
}

// Distinct for 1,024 calls: the cursor's two low base-32 digits vary.
function uniqueStorePathHash(): string {
	const nixBase32 = '0123456789abcdfghijklmnpqrsvwxyz';
	const index = storePathHashCursor.next;
	storePathHashCursor.next += 1;

	const high = nixBase32[Math.floor(index / 32) % 32] ?? '0';
	const low = nixBase32[index % 32] ?? '0';

	return `${'0'.repeat(30)}${high}${low}`;
}

async function attachBundle(
	token: string,
	pathHash: string,
	bundle: Uint8Array,
	cache: CacheScope = defaultCacheScope
): Promise<unknown> {
	const response = await attachBundleResponse(token, pathHash, bundle, cache);
	expect(response.status).toBe(StatusCodes.OK);

	return attestationAttachResponseSchema.parse(await response.json());
}

async function attachBundleResponse(
	token: string,
	pathHash: string,
	bundle: Uint8Array,
	cache: CacheScope = defaultCacheScope
): Promise<Response> {
	const digest = sha256HexDigestSchema.parse(await sha256HexBytes(bundle));
	const decision = attestationUploadDecisionSchema.parse(
		await negotiate(token, pathHash, digest, cache)
	);

	await env.BLOBS.put(decision.r2Key, bundle, { sha256: hexBytes(digest) });

	return authorisedWorkerFetch(
		cacheScopedPath(cache, `/attestations/${decision.uploadId}/attach`),
		token,
		{ method: 'POST' }
	);
}

async function attachTwice(
	token: string,
	pathHash: string,
	bundle: Uint8Array
): Promise<{
	readonly refusal: { readonly status: number; readonly retryAfter: unknown };
	readonly retry: { readonly status: number; readonly body: unknown };
}> {
	const digest = sha256HexDigestSchema.parse(await sha256HexBytes(bundle));
	const decision = attestationUploadDecisionSchema.parse(
		await negotiate(token, pathHash, digest)
	);
	await env.BLOBS.put(decision.r2Key, bundle, { sha256: hexBytes(digest) });
	const attach = () =>
		authorisedWorkerFetch(
			cacheScopedPath(
				defaultCacheScope,
				`/attestations/${decision.uploadId}/attach`
			),
			token,
			{ method: 'POST' }
		);
	const refused = await attach();
	await refused.text();
	const retried = await attach();

	return {
		refusal: {
			status: refused.status,
			retryAfter: refused.headers.get('retry-after')
		},
		retry: { status: retried.status, body: await retried.json() }
	};
}

async function negotiate(
	token: string,
	pathHash: string,
	digest: Sha256HexDigest,
	cache: CacheScope = defaultCacheScope
): Promise<AttestationDecision> {
	const response = await authorisedWorkerFetch(
		cacheScopedPath(cache, '/attestations'),
		token,
		{
			body: JSON.stringify({
				pushId: testPushId,
				bundles: [{ storePathHash: pathHash, digest }]
			}),
			headers: { 'content-type': 'application/json' },
			method: 'POST'
		}
	);
	expect(response.status).toBe(StatusCodes.OK);
	const body = attestationNegotiateResponseSchema.parse(await response.json());
	const [bundle] = z.tuple([attestationDecisionSchema]).parse(body.bundles);

	return bundle;
}

async function negotiateTenant(
	tenant: string,
	token: string,
	pathHash: string,
	digest: Sha256HexDigest
): Promise<AttestationDecision> {
	const pushId = await testPushIdFor(tenant);
	const response = await tenantFetch(tenant, '/attestations', token, {
		body: JSON.stringify({
			pushId,
			bundles: [{ storePathHash: pathHash, digest }]
		}),
		headers: { 'content-type': 'application/json' },
		method: 'POST'
	});
	expect(response.status).toBe(StatusCodes.OK);
	const body = attestationNegotiateResponseSchema.parse(await response.json());
	const [bundle] = z.tuple([attestationDecisionSchema]).parse(body.bundles);

	return bundle;
}

async function pendingAttestationRowsFor(
	tenant: string
): Promise<{ id: string; r2Key: string; expiresAt: string }[]> {
	const rows = await runInDurableObject(
		testServerFor(tenant),
		(_instance, state) =>
			drizzle(state.storage, {
				schema: { pendingAttestations: schema.pendingAttestations }
			})
				.select({
					id: schema.pendingAttestations.id,
					r2Key: schema.pendingAttestations.r2Key,
					expiresAt: schema.pendingAttestations.expiresAt
				})
				.from(schema.pendingAttestations)
				.all()
	);

	return rows.toSorted(compareById);
}

async function pushPathThroughTenant(
	tenant: string,
	token: string,
	metadata: ReturnType<typeof uploadMetadata>,
	nar: Awaited<ReturnType<typeof verifiableNar>>,
	cache?: CacheScope,
	beforeCommit?: () => Promise<void>
): Promise<void> {
	const pushId = await testPushIdFor(tenant);
	const negotiated = await tenantFetch(
		tenant,
		cacheScopedPath(cache ?? { kind: 'default' }, '/uploads'),
		token,
		{
			body: JSON.stringify({
				pushId,
				paths: [uploadPathNegotiation(metadata)]
			}),
			headers: { 'content-type': 'application/json' },
			method: 'POST'
		}
	);
	expect(negotiated.status).toBe(StatusCodes.OK);
	const body = uploadNegotiateResponseSchema.parse(await negotiated.json());
	const [decision] = z.tuple([uploadDecisionSchema]).parse(body.uploads);
	expect(decision.action).not.toBe('skip');
	if (decision.action === 'skip') {
		throw new Error('Expected an upload or commit decision');
	}

	if (decision.action === 'upload') {
		await putNarBytes(decision.r2Key, nar);
	}

	await beforeCommit?.();

	const committed = await commitUploadViaWorker(token, decision.uploadId, {
		tenant,
		...(cache !== undefined && { cache })
	});
	expect(committed.status).toBe('committed');
}

function tenantFetch(
	tenant: string,
	path: string,
	token: string,
	init: RequestInit
): Promise<Response> {
	const headers = new Headers(init.headers);
	headers.set('authorization', `Bearer ${token}`);

	return handlerFetch(`/t/${tenant}${path}`, { init: { ...init, headers } });
}
