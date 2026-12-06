import {
	type CacheAccessMode,
	type CacheScope,
	isSameCacheScope,
	type StorePathHash
} from '@cupboard/nix-store/scalars';
import {
	type DependencySource,
	type DependencyStatusEntry,
	dependencyStatusMaxPaths,
	type DependencyStatusResponse
} from '@cupboard/protocol/dependency-status';
import { type AuthorizationDetails } from '@cupboard/protocol/grants';
import { type ReuseViewName } from '@cupboard/protocol/reuse-views';
import { and, eq, exists, inArray, notExists, sql } from 'drizzle-orm';

import { type CacheId, type ResolvedCache } from '../db/cache.ts';
import * as schema from '../db/schema.ts';
import {
	DependencySourcesRequiredError,
	UploadRequestLimitExceededError
} from '../errors.ts';

import { CandidateBudget, candidateRowSchema } from './candidate-budget.ts';
import { type ServerContext } from './context.ts';
import { inFlightUploadSelect } from './in-flight-upload.ts';
import { jsonValueList } from './json-list.ts';
import { type ReuseAuthority } from './reuse-authority.ts';
import { ReuseViewLookupService } from './reuse-view-lookup-service.ts';
import {
	type SemanticFields,
	semanticVersionCount
} from './semantic-version.ts';

interface DestinationRow {
	readonly storePathHash: StorePathHash;
	readonly buildInputsVersion: number | null;
	readonly isInFlight: boolean;
}

/**
A committed narinfo row of an absent path in a source cache.
*/
interface SourceRow extends SemanticFields {
	readonly storePathHash: StorePathHash;
	readonly cacheId: CacheId;
	readonly cache: CacheScope;
	readonly via: DependencySource;
}

/**
A cache that can supply a path, and the declared source that includes it.
*/
interface Supplier {
	readonly cache: CacheScope;
	readonly via: DependencySource;
}

/**
A declared source from which the caller's token may reuse NARs: a live cache
other than the destination, or a reuse view.
*/
type PermittedSource =
	| { readonly kind: 'cache'; readonly id: CacheId; readonly scope: CacheScope }
	| { readonly kind: 'view'; readonly view: ReuseViewName };

/**
The answer for a path without a narinfo row in the destination.
*/
interface AbsentPath {
	// An upload of the path into the destination is in flight but has not
	// reserved its row yet. A commit marks its upload `committing` before it
	// reserves the row.
	readonly isUploading: boolean;
	readonly source?: Supplier;
}

/**
What decides whether a source row may supply the destination: the token's
reuse authority, and the destination's access, because a private cache never
supplies a public one.
*/
interface SourcePolicy {
	readonly authority: ReuseAuthority;
	readonly destinationAccess: CacheAccessMode;
}

/**
Answers the `dependency-status` procedure from the tenant object's own
SQLite. All caches of a tenant live in this object, so the procedure reads
no D1 and no R2, and it writes nothing.
*/
export class DependencyStatusService {
	readonly #context: ServerContext;
	constructor(context: ServerContext) {
		this.#context = context;
	}

	private destinationRows(
		destination: ResolvedCache,
		storePathHashes: readonly StorePathHash[]
	): Map<StorePathHash, DestinationRow> {
		if (storePathHashes.length === 0) {
			return new Map();
		}

		const inFlight = exists(
			inFlightUploadSelect(this.#context.db, destination.id)
		).mapWith(Boolean);
		const listed = inArray(
			schema.narInfos.storePathHash,
			jsonValueList(storePathHashes)
		);
		const rows = this.#context.db
			.select({
				storePathHash: schema.narInfos.storePathHash,
				buildInputsVersion: schema.narInfos.buildInputsVersion,
				isInFlight: inFlight
			})
			.from(schema.narInfos)
			.where(and(eq(schema.narInfos.cacheId, destination.id), listed))
			.all();

		return new Map(rows.map((row) => [row.storePathHash, row]));
	}

	// The access of `scope`, or for a cache that does not exist the access
	// that a write would create it with: a named cache takes the default
	// cache's access. A tenant without a default cache counts as public, the
	// access that permits fewer sources.
	private destinationAccess(
		scope: CacheScope,
		destination: ResolvedCache | undefined
	): CacheAccessMode {
		if (destination !== undefined) {
			return destination.access;
		}

		if (scope.kind === 'default') {
			return 'public';
		}

		return (
			this.#context.cacheRepository.resolve({ kind: 'default' })?.access ??
			'public'
		);
	}

	private isPermitted(
		policy: SourcePolicy,
		cache: CacheScope,
		access: CacheAccessMode
	): boolean {
		return (
			canSupplyDestination(policy, access) &&
			policy.authority.permits({ cache, access })
		);
	}

	private permittedSources(
		scope: CacheScope,
		policy: SourcePolicy,
		sources: readonly DependencySource[]
	): PermittedSource[] {
		const permitted = new Map<string, PermittedSource>();

		for (const source of sources) {
			if (source.kind === 'view') {
				permitted.set(`view:${source.view}`, source);
				continue;
			}

			const cache = this.#context.cacheRepository.resolve(source.cache);

			if (
				cache === undefined ||
				isSameCacheScope(cache.scope, scope) ||
				!this.isPermitted(policy, cache.scope, cache.access)
			) {
				continue;
			}

			permitted.set(`cache:${String(cache.id)}`, {
				kind: 'cache',
				id: cache.id,
				scope: cache.scope
			});
		}

		return permitted.values().toArray();
	}

	// The committed rows of the hashes in the declared caches, keyed by hash.
	// `narinfo_inheritance_source_idx` also starts with the hash and covers no
	// fewer columns, and SQLite prefers it without `INDEXED BY`; it then reads
	// the path's row in every cache of the tenant. With the index here, SQLite
	// probes each hash in each declared cache.
	private cacheRows(
		caches: readonly Extract<PermittedSource, { kind: 'cache' }>[],
		storePathHashes: readonly StorePathHash[],
		budget: CandidateBudget
	): Map<StorePathHash, SourceRow[]> {
		if (caches.length === 0) {
			return new Map();
		}

		const scopes = new Map(caches.map((cache) => [cache.id, cache.scope]));
		const committed = notExists(
			inFlightUploadSelect(this.#context.db, schema.narInfos.cacheId)
		);
		const columns = schema.narInfos;
		const cacheIds = jsonValueList(scopes.keys().toArray());
		const hashes = jsonValueList(storePathHashes);
		const listed = and(
			inArray(columns.cacheId, cacheIds),
			inArray(columns.storePathHash, hashes),
			committed
		);
		const rows = this.#context.collectCandidateRows(
			sql`
				SELECT ${columns.storePathHash} AS storePathHash,
				       ${columns.cacheId} AS cacheId,
				       ${columns.storePath} AS storePath,
				       ${columns.narHash} AS narHash,
				       ${columns.narSize} AS narSize,
				       ${columns.referencesJson} AS referencesJson,
				       ${columns.deriver} AS deriver,
				       ${columns.ca} AS ca,
				       ${CandidateBudget.rowBytes} AS candidateBytes
				FROM ${schema.narInfos} INDEXED BY narinfo_store_path_hash_cache_idx
				WHERE ${listed}
			`,
			candidateRowSchema,
			budget
		);

		return Map.groupBy(
			rows.flatMap(({ candidateBytes: _, ...row }) => {
				const cache = scopes.get(row.cacheId);

				if (cache === undefined) {
					return [];
				}

				const via: DependencySource = { kind: 'cache', cache };

				return { ...row, cache, via };
			}),
			(row) => row.storePathHash
		);
	}

	// The committed rows of the hashes in the caches of a declared view that
	// pass the policy, keyed by hash and in identity order. A view that the
	// tenant does not have, that the token may not read, or that cannot supply
	// the destination contributes no rows and adds nothing to `budget`. The
	// token must be able to read the view because the client copies a path
	// through it.
	private viewRows(
		source: Extract<PermittedSource, { kind: 'view' }>,
		policy: SourcePolicy,
		storePathHashes: readonly StorePathHash[],
		budget: CandidateBudget
	): Map<StorePathHash, SourceRow[]> {
		const candidates = new ReuseViewLookupService(
			this.#context
		).committedViewCandidates(
			source.view,
			storePathHashes,
			(access) =>
				canSupplyDestination(policy, access) &&
				policy.authority.permitsViewRead(source.view, access),
			budget
		);

		if (candidates === undefined) {
			return new Map();
		}

		const rows = candidates.rows
			.filter((row) => this.isPermitted(policy, row.cache, candidates.access))
			.map((row) => ({ ...row, via: source }));

		return Map.groupBy(rows, (row) => row.storePathHash);
	}

	// Answers the paths without a narinfo row: whether an upload into the
	// destination is in flight, and the source that can supply the path.
	//
	// For each absent hash, the work is one probe in each declared cache and
	// one read of the path's rows for each declared view. A view's read goes
	// through an index that starts with the hash, so it grows with the caches
	// that contain the path, not with the caches that the view includes. Each
	// row counts towards the request's candidate budget as SQLite reads it, so
	// a request over the budget fails before it loads the remaining rows.
	private absentPaths(
		scope: CacheScope,
		destination: ResolvedCache | undefined,
		storePathHashes: readonly StorePathHash[],
		grants: AuthorizationDetails,
		sources: readonly DependencySource[]
	): Map<StorePathHash, AbsentPath> {
		if (storePathHashes.length === 0) {
			return new Map();
		}

		const policy: SourcePolicy = {
			authority: new ReuseViewLookupService(this.#context).reuseAuthority(
				scope,
				grants
			),
			destinationAccess: this.destinationAccess(scope, destination)
		};
		const permitted = this.permittedSources(scope, policy, sources);
		const budget = new CandidateBudget();
		const cacheRows = this.cacheRows(
			permitted.filter((source) => source.kind === 'cache'),
			storePathHashes,
			budget
		);
		const sourceRows = permitted.map((source) =>
			source.kind === 'cache'
				? rowsOfCache(cacheRows, source.id)
				: this.viewRows(source, policy, storePathHashes, budget)
		);

		const uploading =
			destination === undefined
				? sql`0`
				: exists(
						inFlightUploadSelect(
							this.#context.db,
							destination.id,
							sql`requested.value`
						)
					);
		const rows = this.#context.db.all<{
			storePathHash: StorePathHash;
			uploading: number;
		}>(sql`
			SELECT requested.value AS storePathHash,
			       ${uploading} AS uploading
			FROM json_each(${JSON.stringify(storePathHashes)}) AS requested
		`);

		return new Map(
			rows.map((row) => [
				row.storePathHash,
				absentPath(
					row.uploading === 1,
					agreedSource(
						row.storePathHash,
						sourceRows.flatMap((byHash) => byHash.get(row.storePathHash) ?? [])
					)
				)
			])
		);
	}

	/**
	Reports the state of each listed path in `scope`, in request order. A
	cache that has never been created, or that has been removed, has no
	rows, so every path in it is `absent`.

	A path whose upload into `scope` has not reserved its row yet is
	`in-flight`. For an absent path, `source` is the first cache with a
	committed row for the path among `sources`, in their order. A declared
	reuse view supplies the caches that it includes, in identity order. Only
	the caches that `ReuseAuthority` lets `grants` reuse from count, and a
	private cache counts only for a private `scope`. When the rows of those
	caches describe different versions of the path, as
	`semanticVersionCount` compares them, the path has no source.

	Throws `DependencySourcesRequiredError` when the request does not declare
	`sources`.
	*/
	status(
		scope: CacheScope,
		storePathHashes: readonly StorePathHash[],
		grants: AuthorizationDetails,
		sources: readonly DependencySource[] | undefined
	): DependencyStatusResponse {
		if (storePathHashes.length > dependencyStatusMaxPaths) {
			throw new UploadRequestLimitExceededError(
				dependencyStatusMaxPaths,
				`The dependency-status request lists more than ${String(dependencyStatusMaxPaths)} store paths. Send at most ${String(dependencyStatusMaxPaths)} paths per request.`
			);
		}

		if (sources === undefined) {
			throw new DependencySourcesRequiredError();
		}

		const requested = [...new Set(storePathHashes)];
		const destination = this.#context.cacheRepository.resolve(scope);
		const rows =
			destination === undefined
				? new Map<StorePathHash, DestinationRow>()
				: this.destinationRows(destination, requested);
		const absent = this.absentPaths(
			scope,
			destination,
			requested.filter((storePathHash) => !rows.has(storePathHash)),
			grants,
			sources
		);

		return {
			paths: storePathHashes.map((storePathHash) =>
				statusEntry(
					storePathHash,
					rows.get(storePathHash),
					absent.get(storePathHash)
				)
			)
		};
	}
}

function canSupplyDestination(
	policy: SourcePolicy,
	access: CacheAccessMode
): boolean {
	return access === 'public' || policy.destinationAccess === 'private';
}

function rowsOfCache(
	cacheRows: ReadonlyMap<StorePathHash, readonly SourceRow[]>,
	cacheId: CacheId
): Map<StorePathHash, SourceRow[]> {
	return new Map(
		cacheRows
			.entries()
			.map(([storePathHash, rows]) => [
				storePathHash,
				rows.filter((row) => row.cacheId === cacheId)
			])
	);
}

function agreedSource(
	storePathHash: StorePathHash,
	rows: readonly SourceRow[]
): Supplier | undefined {
	if (semanticVersionCount(storePathHash, rows) !== 1) {
		return undefined;
	}

	const first = rows[0];

	return first === undefined
		? undefined
		: { cache: first.cache, via: first.via };
}

function absentPath(
	isUploading: boolean,
	source: Supplier | undefined
): AbsentPath {
	if (isUploading || source === undefined) {
		return { isUploading };
	}

	return { isUploading, source };
}

function statusEntry(
	storePathHash: StorePathHash,
	row: DestinationRow | undefined,
	absent: AbsentPath | undefined
): DependencyStatusEntry {
	if (row === undefined && absent?.isUploading === true) {
		return { storePathHash, state: 'in-flight' };
	}

	if (row === undefined) {
		return {
			storePathHash,
			state: 'absent',
			...(absent?.source !== undefined && {
				source: absent.source.cache,
				via: absent.source.via
			})
		};
	}

	if (row.isInFlight) {
		return { storePathHash, state: 'in-flight' };
	}

	if (row.buildInputsVersion === null) {
		return { storePathHash, state: 'present' };
	}

	return {
		storePathHash,
		state: 'recorded',
		buildInputsVersion: row.buildInputsVersion
	};
}
