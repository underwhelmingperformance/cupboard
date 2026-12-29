import {
	type NarInfoGeneration,
	type NixSha256HashString,
	type PredicateType,
	type Sha256HexDigest,
	type StorePathHash
} from '@cupboard/nix-store/scalars';
import { type IsoTimestamp } from '@cupboard/protocol/scalars';
import { type UploadId } from '@cupboard/protocol/upload';
import { and, desc, eq, exists, isNull, or, type SQL, sql } from 'drizzle-orm';
import { type AnySQLiteColumn } from 'drizzle-orm/sqlite-core';

import {
	type CacheId,
	cacheScopeFromRow,
	type ResolvedCache
} from '../db/cache.ts';
import * as schema from '../db/schema.ts';

import { type SchemaWriter, type ServerContext } from './context.ts';
import { type ReferencingCache } from './reuse-authority.ts';
import { WorkSequenceService } from './work-sequence-service.ts';

export function pendingAcceptedBeforeDeletion(): SQL {
	const pending = schema.pendingUploads;
	const deletion = schema.narInfoDeletions;
	return sql`${pending.acceptedSequence} <= ${deletion.protectionCutoff} and (coalesce(${pending.acceptedExpiresAt}, ${pending.expiresAt}) > ${deletion.protectionCapturedAt} or ${pending.commitStartedSequence} <= ${deletion.protectionCutoff})`;
}

export function inheritanceAcceptedBeforeDeletion(): SQL {
	const queue = schema.attestationInheritances;
	const deletion = schema.narInfoDeletions;
	return sql`${queue.acceptedSequence} <= ${deletion.protectionCutoff} and (${queue.queuedSequence} <= ${deletion.protectionCutoff} or ${queue.acceptedExpiresAt} > ${deletion.protectionCapturedAt} or ${queue.commitStartedSequence} <= ${deletion.protectionCutoff})`;
}

/**
Builds the queries that find a cache whose copy of a path and NAR may have
attestations. They search the destination cache and every public cache. The
last query finds a cache that still waits for its own inheritance. Its copy is
not flagged yet, but it can gain attestations before the destination inherits.

Each query selects a real column because this driver returns undefined for a
projected SQL literal even when the query finds a row. The plan test imports
this builder.
*/
export function attestedSourceQueries(
	database: SchemaWriter,
	destination: CacheId,
	storePathHash: StorePathHash,
	narHash: NixSha256HashString
) {
	const identity = schema.cacheIdentities;
	const sourceIn = (
		table:
			| typeof schema.narInfos
			| typeof schema.narInfoDeletions
			| typeof schema.attestationInheritances,
		flagged?: SQL
	) => {
		const publicIdentity = and(
			eq(identity.id, table.cacheId),
			eq(identity.access, 'public'),
			isNull(identity.deletedAt)
		);
		const publicCache = database
			.select({ id: identity.id })
			.from(identity)
			.where(publicIdentity);
		const inEligibleCache = or(
			eq(table.cacheId, destination),
			exists(publicCache)
		);

		return database
			.select({ cacheId: table.cacheId })
			.from(table)
			.where(
				and(
					eq(table.storePathHash, storePathHash),
					eq(table.narHash, narHash),
					flagged,
					inEligibleCache
				)
			)
			.limit(1);
	};

	return [
		sourceIn(schema.narInfos, eq(schema.narInfos.hasAttestations, true)),
		sourceIn(
			schema.narInfoDeletions,
			eq(schema.narInfoDeletions.hasAttestations, true)
		),
		sourceIn(schema.attestationInheritances)
	] as const;
}

/**
How far a queued inheritance has read its sources: the source cohorts
already finished, and the position within the references of the current
cohort.
*/
export interface InheritanceSourceCursor {
	readonly sourceEndCacheId: number | undefined;
	readonly sourceEndGeneration: number | undefined;
	readonly sourceCacheId: number;
	readonly sourceGeneration: number;
	readonly sourceReferenceCacheId: number;
	readonly sourceReferenceEndGeneration: number | undefined;
	readonly sourceReferenceGeneration: number;
	readonly sourceReferenceComplete: boolean;
	readonly sourcePredicateType: PredicateType | undefined;
	readonly sourceDigest: Sha256HexDigest | undefined;
}

const cursorColumns = {
	sourceEndCacheId: schema.attestationInheritances.sourceEndCacheId,
	sourceEndGeneration: schema.attestationInheritances.sourceEndGeneration,
	sourceCacheId: schema.attestationInheritances.sourceCacheId,
	sourceGeneration: schema.attestationInheritances.sourceGeneration,
	sourceReferenceCacheId: schema.attestationInheritances.sourceReferenceCacheId,
	sourceReferenceEndGeneration:
		schema.attestationInheritances.sourceReferenceEndGeneration,
	sourceReferenceGeneration:
		schema.attestationInheritances.sourceReferenceGeneration,
	sourceReferenceComplete:
		schema.attestationInheritances.sourceReferenceComplete,
	sourcePredicateType: schema.attestationInheritances.sourcePredicateType,
	sourceDigest: schema.attestationInheritances.sourceDigest
} satisfies Record<keyof InheritanceSourceCursor, AnySQLiteColumn>;

function isCursorField(field: string): field is keyof InheritanceSourceCursor {
	return Object.hasOwn(cursorColumns, field);
}

const cursorFields = Object.keys(cursorColumns).filter(isCursorField);

// Whether each cursor field is part of the walk's position. The walk sets the
// end fields when it starts the sources or a source cache. They bound the walk
// and are not part of its position.
const fieldIsPosition = {
	sourceEndCacheId: false,
	sourceEndGeneration: false,
	sourceCacheId: true,
	sourceGeneration: true,
	sourceReferenceCacheId: true,
	sourceReferenceEndGeneration: false,
	sourceReferenceGeneration: true,
	sourceReferenceComplete: true,
	sourcePredicateType: true,
	sourceDigest: true
} satisfies Record<keyof InheritanceSourceCursor, boolean>;

const positionFields = cursorFields.filter((field) => fieldIsPosition[field]);

/**
The source cursor of one queued inheritance while an attempt runs. The
attempt reads the queue row once and moves the cursor in memory.
{@link InheritanceCursor.save} writes the cursor back in one statement when
it has moved, so the attempt can save it before each `await` and write only
the positions that changed.
*/
export class InheritanceCursor {
	/**
	Reads the cursor of the queue row that `filter` selects, or returns
	undefined when no row matches. {@link InheritanceCursor.save} writes to
	the same row.
	*/
	static read(
		database: SchemaWriter,
		filter: SQL
	): InheritanceCursor | undefined {
		const row = database
			.select(cursorColumns)
			.from(schema.attestationInheritances)
			.where(filter)
			.get();

		if (row === undefined) {
			return undefined;
		}

		return new InheritanceCursor(database, filter, {
			...row,
			sourceEndCacheId: row.sourceEndCacheId ?? undefined,
			sourceEndGeneration: row.sourceEndGeneration ?? undefined,
			sourceReferenceEndGeneration:
				row.sourceReferenceEndGeneration ?? undefined,
			sourcePredicateType: row.sourcePredicateType ?? undefined,
			sourceDigest: row.sourceDigest ?? undefined
		});
	}

	#read: InheritanceSourceCursor;
	#position: InheritanceSourceCursor;
	#stored: InheritanceSourceCursor;
	readonly #database: SchemaWriter;
	readonly #filter: SQL;

	private constructor(
		database: SchemaWriter,
		filter: SQL,
		position: InheritanceSourceCursor
	) {
		this.#database = database;
		this.#filter = filter;
		this.#read = position;
		this.#position = position;
		this.#stored = position;
	}

	#differsFromRead(position: InheritanceSourceCursor): boolean {
		return positionFields.some(
			(field) => position[field] !== this.#read[field]
		);
	}

	get position(): InheritanceSourceCursor {
		return this.#position;
	}

	/**
	Whether the last saved position differs from the read position. The walk
	usually moves forward, past a bundle, a reference generation or a source
	cohort. The reference position moves back when the path is published to a
	source cache that the walk reads before the current cohort.
	*/
	get hasSavedDifferentPosition(): boolean {
		return this.#differsFromRead(this.#stored);
	}

	move(changes: Partial<InheritanceSourceCursor>): void {
		this.#position = { ...this.#position, ...changes };
	}

	/**
	Writes the cursor to its queue row when it differs from the cursor that
	was read or last saved. When the saved position differs from the read
	position, the same statement sets the row's deferral count to 0. The
	stored count and the stored position therefore change together.
	*/
	save(): void {
		const position = this.#position;
		const stored = this.#stored;

		if (cursorFields.every((field) => position[field] === stored[field])) {
			return;
		}

		const values = {
			sourceEndCacheId: position.sourceEndCacheId ?? sql`null`,
			sourceEndGeneration: position.sourceEndGeneration ?? sql`null`,
			sourceCacheId: position.sourceCacheId,
			sourceGeneration: position.sourceGeneration,
			sourceReferenceCacheId: position.sourceReferenceCacheId,
			sourceReferenceEndGeneration:
				position.sourceReferenceEndGeneration ?? sql`null`,
			sourceReferenceGeneration: position.sourceReferenceGeneration,
			sourceReferenceComplete: position.sourceReferenceComplete,
			sourcePredicateType: position.sourcePredicateType ?? sql`null`,
			sourceDigest: position.sourceDigest ?? sql`null`
		} satisfies Record<keyof InheritanceSourceCursor, unknown>;

		this.#database
			.update(schema.attestationInheritances)
			.set(
				this.#differsFromRead(position) ? { ...values, deferrals: 0 } : values
			)
			.where(this.#filter)
			.run();
		this.#stored = position;
	}
}

export class ProtectedInheritanceService {
	readonly #context: ServerContext;
	constructor(context: ServerContext) {
		this.#context = context;
	}

	private queueFilter(
		cache: ResolvedCache,
		storePathHash: StorePathHash,
		generation: NarInfoGeneration
	): SQL {
		const table = schema.attestationInheritances;
		return (
			and(
				eq(table.cacheId, cache.id),
				eq(table.storePathHash, storePathHash),
				eq(table.generation, generation)
			) ?? sql`false`
		);
	}

	private cohortRows(
		storePathHash: StorePathHash,
		narHash: NixSha256HashString,
		cursor: { readonly cacheId: number; readonly generation: number },
		options: {
			readonly upper?: {
				readonly cacheId: number;
				readonly generation: number;
			};
			readonly isReverse?: boolean;
			readonly cacheId?: number;
		} = {}
	) {
		const { upper, isReverse = false, cacheId } = options;
		const identity = schema.cacheIdentities;
		const select = (
			table: typeof schema.narInfos | typeof schema.narInfoDeletions
		) =>
			this.#context.db
				.select({ cacheId: table.cacheId, generation: table.generation })
				.from(table)
				.where(
					and(
						eq(table.storePathHash, storePathHash),
						eq(table.narHash, narHash),
						cacheId === undefined
							? undefined
							: eq(table.cacheId, sql`${cacheId}`),
						sql`(${table.cacheId}, ${table.generation}) > (${cursor.cacheId}, ${cursor.generation})`,
						upper === undefined
							? undefined
							: sql`(${table.cacheId}, ${table.generation}) <= (${upper.cacheId}, ${upper.generation})`
					)
				)
				.orderBy(
					isReverse ? desc(table.cacheId) : table.cacheId,
					isReverse ? desc(table.generation) : table.generation
				)
				.limit(1)
				.all();
		const rows = [
			...select(schema.narInfos),
			...select(schema.narInfoDeletions)
		].toSorted(
			(left, right) =>
				left.cacheId - right.cacheId || left.generation - right.generation
		);
		const row = isReverse ? rows.at(-1) : rows[0];
		if (row === undefined) {
			return;
		}
		const cache = this.#context.db
			.select()
			.from(identity)
			.where(eq(identity.id, row.cacheId))
			.get();
		return { ...row, cache };
	}

	private sourceAfterCursor(
		cache: ResolvedCache,
		storePathHash: StorePathHash,
		narHash: NixSha256HashString,
		generation: NarInfoGeneration,
		cursor: InheritanceCursor
	) {
		let queue = cursor.position;
		if (
			queue.sourceEndCacheId === undefined ||
			queue.sourceEndGeneration === undefined
		) {
			const end = this.cohortRows(
				storePathHash,
				narHash,
				{ cacheId: 0, generation: -1 },
				{ isReverse: true }
			);
			if (end === undefined) {
				return;
			}
			cursor.move({
				sourceEndCacheId: end.cacheId,
				sourceEndGeneration: end.generation
			});
			queue = cursor.position;
		}
		if (
			queue.sourceEndCacheId === undefined ||
			queue.sourceEndGeneration === undefined
		) {
			return;
		}
		const upper = {
			cacheId: queue.sourceEndCacheId,
			generation: queue.sourceEndGeneration
		};
		let source = this.cohortRows(
			storePathHash,
			narHash,
			{ cacheId: queue.sourceCacheId, generation: queue.sourceGeneration },
			{ upper }
		);
		if (source === undefined) {
			return;
		}
		if (
			source.cacheId === queue.sourceReferenceCacheId &&
			queue.sourceReferenceEndGeneration !== undefined &&
			source.generation > queue.sourceReferenceEndGeneration
		) {
			cursor.move({
				sourceCacheId: source.cacheId,
				sourceGeneration: Number.MAX_SAFE_INTEGER
			});
			source = this.cohortRows(
				storePathHash,
				narHash,
				{ cacheId: source.cacheId, generation: Number.MAX_SAFE_INTEGER },
				{ upper }
			);
			if (source === undefined) {
				return;
			}
		}
		if (
			source.cacheId !== queue.sourceReferenceCacheId ||
			queue.sourceReferenceEndGeneration === undefined
		) {
			const end = this.cohortRows(
				storePathHash,
				narHash,
				{ cacheId: 0, generation: -1 },
				{ upper, cacheId: source.cacheId, isReverse: true }
			);
			if (end === undefined) {
				return;
			}
			cursor.move({
				sourceReferenceCacheId: source.cacheId,
				sourceReferenceEndGeneration: end.generation,
				sourceReferenceGeneration: -1,
				sourceReferenceComplete: false,
				sourcePredicateType: undefined,
				sourceDigest: undefined
			});
			queue = cursor.position;
		}

		const identity = source.cache;
		if (
			identity?.deletedAt !== null ||
			(source.cacheId === cache.id
				? generation <= 0
				: identity.access !== 'public')
		) {
			return { ...source, scope: undefined, queue };
		}
		return { ...source, scope: cacheScopeFromRow(identity), queue };
	}

	/**
	Whether the path and NAR may have attestations in the destination cache or
	in a public cache. It reads only this object's storage. A true result can be
	wrong, because a path that was committed before the tenant recorded the flag
	counts as attested.
	*/
	mayHaveAttestedSource(
		destination: ResolvedCache,
		storePathHash: StorePathHash,
		narHash: NixSha256HashString
	): boolean {
		return attestedSourceQueries(
			this.#context.db,
			destination.id,
			storePathHash,
			narHash
		).some((query) => query.get() !== undefined);
	}

	nextSource(
		cache: ResolvedCache,
		storePathHash: StorePathHash,
		narHash: NixSha256HashString,
		generation: NarInfoGeneration,
		cursor: InheritanceCursor
	) {
		return this.sourceAfterCursor(
			cache,
			storePathHash,
			narHash,
			generation,
			cursor
		);
	}

	isReferenceProtected(
		cache: ResolvedCache,
		storePathHash: StorePathHash,
		generation: NarInfoGeneration,
		sourceCacheId: number,
		referenceGeneration: NarInfoGeneration
	): boolean {
		const table = schema.narInfoDeletions;
		const filter = and(
			eq(table.storePathHash, storePathHash),
			eq(table.cacheId, sql`${sourceCacheId}`),
			eq(table.explicit, true),
			sql`${table.generation} >= ${referenceGeneration}`
		);
		const marker = this.#context.db
			.select()
			.from(table)
			.where(filter)
			.orderBy(table.generation)
			.limit(1)
			.get();
		const cutoff = marker?.protectionCutoff ?? undefined;
		const capturedAt = marker?.protectionCapturedAt ?? undefined;
		if (cutoff === undefined || capturedAt === undefined) {
			return false;
		}

		const queue = this.#context.db
			.select()
			.from(schema.attestationInheritances)
			.where(this.queueFilter(cache, storePathHash, generation))
			.get();
		return (
			queue?.acceptedSequence !== undefined &&
			queue.acceptedSequence <= cutoff &&
			(queue.queuedSequence <= cutoff ||
				(queue.acceptedExpiresAt !== null &&
					queue.acceptedExpiresAt > capturedAt) ||
				(queue.commitStartedSequence !== null &&
					queue.commitStartedSequence <= cutoff))
		);
	}

	advanceSource(
		cursor: InheritanceCursor,
		source: { readonly cacheId: number; readonly generation: number }
	): void {
		cursor.move({
			sourceCacheId: source.cacheId,
			sourceGeneration: source.generation,
			sourceReferenceComplete: true,
			sourcePredicateType: undefined,
			sourceDigest: undefined
		});
	}

	/**
	The source caches of paths that an explicit deletion removed after the
	pending upload of the same path and NAR was accepted. Deletion keeps such
	an upload's right to reuse the NAR.
	*/
	deletedSourcesAfterAcceptance(
		uploadId: UploadId,
		storePathHash: StorePathHash
	): ReferencingCache[] {
		const deletion = schema.narInfoDeletions;
		const pending = schema.pendingUploads;
		const identity = schema.cacheIdentities;

		return this.#context.db
			.select({
				kind: identity.kind,
				name: identity.name,
				access: identity.access
			})
			.from(deletion)
			.innerJoin(
				pending,
				and(eq(pending.id, uploadId), eq(pending.narHash, deletion.narHash))
			)
			.innerJoin(identity, eq(identity.id, deletion.cacheId))
			.where(
				and(
					eq(deletion.storePathHash, storePathHash),
					eq(deletion.explicit, true),
					pendingAcceptedBeforeDeletion()
				)
			)
			.all()
			.map((row) => ({ cache: cacheScopeFromRow(row), access: row.access }));
	}

	capture(
		handle: SchemaWriter,
		source: ResolvedCache,
		entry: {
			readonly storePathHash: StorePathHash;
			readonly generation: NarInfoGeneration;
		},
		now: IsoTimestamp
	): void {
		const table = schema.narInfoDeletions;
		handle
			.update(table)
			.set({
				explicit: true,
				protectionCutoff: new WorkSequenceService(handle).current(),
				protectionCapturedAt: now
			})
			.where(
				and(
					eq(table.cacheId, source.id),
					eq(table.storePathHash, entry.storePathHash),
					eq(table.generation, entry.generation),
					eq(table.explicit, false)
				)
			)
			.run();
	}

	workFacts(handle: SchemaWriter, uploadId?: UploadId) {
		const pending =
			uploadId === undefined
				? undefined
				: handle
						.select()
						.from(schema.pendingUploads)
						.where(eq(schema.pendingUploads.id, uploadId))
						.get();
		return {
			acceptedUploadId: uploadId,
			acceptedSequence: pending?.acceptedSequence ?? 0,
			acceptedExpiresAt: pending?.acceptedExpiresAt ?? pending?.expiresAt,
			commitStartedSequence: pending?.commitStartedSequence,
			queuedSequence: new WorkSequenceService(handle).allocate()
		};
	}

	/**
	Removes one destination's durable eligibility for every protected source.
	*/
	releaseDestination(
		cacheId: ResolvedCache['id'],
		storePathHash: StorePathHash,
		generation: NarInfoGeneration
	): void {
		const table = schema.attestationInheritances;
		this.#context.db
			.delete(table)
			.where(
				and(
					eq(table.cacheId, cacheId),
					eq(table.storePathHash, storePathHash),
					eq(table.generation, generation)
				)
			)
			.run();
	}
}
