import {
	nixSha256HashSchema,
	storePathHashSchema,
	storePathSchema
} from '@cupboard/nix-store/scalars';
import { cacheMetadataMaxCandidateBytes } from '@cupboard/protocol/cache-metadata';
import { getTableColumns, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';

import { cacheIdSchema } from '../db/cache.ts';
import * as schema from '../db/schema.ts';
import { MetadataCandidateBudgetExceededError } from '../errors.ts';

const columns = getTableColumns(schema.narInfos);
const keys = Object.keys(columns);
const fixedRowBytes =
	new TextEncoder().encode(JSON.stringify(keys)).byteLength + keys.length * 3;
const maximumRows = Math.floor(cacheMetadataMaxCandidateBytes / fixedRowBytes);
// Add up the column lengths. Building the row's JSON in SQL can exceed
// SQLite's value limit even when each column fits.
const scalarBytes = Object.values(columns).map(
	(column) => sql<number>`coalesce(length(cast(${column} as blob)), 4)`
);

/**
A candidate row as a read of candidate rows selects it. Each `narinfos`
column is aliased to its Drizzle property name, and `candidateBytes` is the
row's size from `CandidateBudget.rowBytes`.
*/
export const candidateRowSchema = z.object({
	storePathHash: storePathHashSchema,
	cacheId: cacheIdSchema,
	storePath: storePathSchema,
	narHash: nixSha256HashSchema,
	narSize: z.number(),
	referencesJson: z.string(),
	deriver: z.string().nullable(),
	ca: z.string().nullable(),
	candidateBytes: z.number()
});

/**
The candidate budget of one request, `cacheMetadataMaxCandidateBytes` of
narinfo rows rendered as one JSON array. A read of candidate rows selects
each row's size with `rowBytes` and counts the rows with `add` or `collect`.
*/
export class CandidateBudget {
	/**
	The size of a `narinfos` row in the rendered array, as an SQL expression.
	*/
	static readonly rowBytes: SQL<number> = sql<number>`${fixedRowBytes} + ${sql.join(scalarBytes, sql` + `)}`;

	#candidates = 0;
	// The brackets of the array.
	#bytes = 2;

	// Each row but the first of the request follows a separator.
	#count(bytes: number): void {
		this.#bytes += bytes + (this.#candidates === 0 ? 0 : 1);
		this.#candidates += 1;
	}

	#requireWithinBudget(): void {
		if (this.#bytes > cacheMetadataMaxCandidateBytes) {
			throw new MetadataCandidateBudgetExceededError(
				this.#candidates,
				this.#bytes
			);
		}
	}

	get bytes(): number {
		return this.#bytes;
	}

	/**
	The number of rows for the next measurement to read. One row more than
	the budget allows is enough to exceed it.
	*/
	get rowLimit(): number {
		return maximumRows + 1 - this.#candidates;
	}

	/**
	Counts measured rows. Throws `MetadataCandidateBudgetExceededError` when
	the request's rows exceed the budget.
	*/
	add(rows: readonly { readonly bytes: number }[]): void {
		for (const row of rows) {
			this.#count(row.bytes);
		}

		this.#requireWithinBudget();
	}

	/**
	Counts each row of `rows` as it arrives and returns them. Each row has its
	size in `candidateBytes`. Throws `MetadataCandidateBudgetExceededError` at
	the first row that takes the request over the budget, and reads no
	further rows.
	*/
	collect<T extends { readonly candidateBytes: number }>(
		rows: Iterable<T>
	): T[] {
		const collected: T[] = [];

		for (const row of rows) {
			this.#count(row.candidateBytes);
			this.#requireWithinBudget();
			collected.push(row);
		}

		return collected;
	}
}
