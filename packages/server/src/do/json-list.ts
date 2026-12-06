// A statement here reads its list with `json_each` instead of binding a
// parameter for each value. That does not change the outer lookup's plan:
// `EXPLAIN QUERY PLAN` gives the same `SEARCH <table> USING INDEX` line for
// `column in (select value from json_each(?))` as for `column in (?, ?, …)`,
// on D1 and on Durable Object SQLite alike. The list appears as a `LIST
// SUBQUERY` over `SCAN json_each VIRTUAL TABLE` with a bloom filter, and
// SQLite probes the index once per value, so the rows read follow the list,
// not the table. The row-value form that `matches` builds plans the same
// way. `read.workers.test.ts` checks the plan of the private reference read.
//
// The list is not free: SQLite counts each element it reads from `json_each`
// as a row read, so a lookup of N values reads N rows more than binding them
// one by one would. Splitting the list again would save those rows and
// nothing else, and would bring back a width somebody has to keep right.
import { type SQL, sql, type SQLWrapper } from 'drizzle-orm';

import { BoundValueLengthError } from '../errors.ts';

/**
A value that SQLite reads back from JSON as it was written: a string becomes
text and a number becomes an integer or a real.
*/
export type JsonListValue = string | number;

/**
A row of a list that SQL compares or inserts column by column. The constraint
is written over the row's own keys so that an interface satisfies it, which a
`Record<string, ...>` constraint does not.
*/
export type JsonListRow<T> = { readonly [K in keyof T]: JsonListValue };

// Cloudflare documents a maximum string of 2,000,000 bytes for D1 and for
// Durable Object SQLite. A list travels as one JSON string, so this is the only
// platform limit its length can reach. The factories measure the serialised
// bytes and split a list that would exceed it, which at roughly 35 bytes for a
// quoted hash happens above about 57,000 hashes.
const maxBoundStringBytes = 2_000_000;

const utf8 = new TextEncoder();

interface SerialisedList<T> {
	readonly values: readonly T[];
	readonly json: string;
	readonly bytes: number;
}

function serialiseList<T>(values: readonly T[]): SerialisedList<T> {
	const json = JSON.stringify(values);

	return { values, json, bytes: utf8.encode(json).length };
}

function singleList<T>(values: readonly T[]): SerialisedList<T> {
	const list = serialiseList(values);

	if (list.bytes > maxBoundStringBytes) {
		throw new BoundValueLengthError(list.bytes, maxBoundStringBytes);
	}

	return list;
}

/**
Splits `values` into groups whose serialised JSON each fit within a bound
string. The whole list is one group unless it is very long. A value that
exceeds the limit on its own is refused, because no split can make it fit.
*/
function serialiseLists<T>(values: readonly T[]): readonly SerialisedList<T>[] {
	if (values.length === 0) {
		return [];
	}

	const list = serialiseList(values);

	if (list.bytes <= maxBoundStringBytes) {
		return [list];
	}

	if (values.length === 1) {
		throw new BoundValueLengthError(list.bytes, maxBoundStringBytes);
	}

	const middle = Math.ceil(values.length / 2);

	return [
		...serialiseLists(values.slice(0, middle)),
		...serialiseLists(values.slice(middle))
	];
}

// The value a row of the list holds under one key. The path travels as a bound
// value, so a key cannot reach the statement text.
function rowValue(key: string): SQL {
	return sql`json_extract(value, ${`$.${key}`})`;
}

/**
The source of an `INSERT ... SELECT` over a list. `columns` must name every
column of the target table, in the order `schema.ts` declares them: Drizzle
emits every insertable column in that order and does not check a raw SQL
source against it, so a reordered source writes values into the wrong
columns and SQLite does not object when the types agree.

SQLite reads an `INSERT ... SELECT` that carries an `ON CONFLICT` clause as
ambiguous unless the select has a `WHERE`, so every source carries one.
*/
function insertSource(json: string, columns: readonly SQL[]): SQL {
	return sql`select ${sql.join([...columns], sql`, `)} from json_each(${json}) where true`;
}

/**
A list of values bound as one JSON parameter. `inArray(column, list)` expands
it with `json_each`, so a statement binds one parameter for the list however
many values it holds.
*/
class JsonValueList<T extends JsonListValue> implements SQLWrapper {
	readonly #json: string;
	public readonly values: readonly T[];
	constructor(values: readonly T[], json: string) {
		this.values = values;
		this.#json = json;
	}

	getSQL(): SQL {
		return sql`select value from json_each(${this.#json})`;
	}

	/**
	The value of the row `json_each` is on, for {@link insertSource}.
	*/
	element(): SQL {
		return sql`value`;
	}

	/**
	The source of an `INSERT ... SELECT` over the list. Each column is an
	expression: a fixed value the statement binds, or {@link element}. See the
	module-level `insertSource` for the column order the source must follow.
	*/
	insertSource(columns: readonly SQL[]): SQL {
		return insertSource(this.#json, columns);
	}
}

/**
A list of rows bound as one JSON parameter, for a comparison or an insert
over several columns at once.
*/
class JsonRowList<T extends JsonListRow<T>> {
	readonly #json: string;
	public readonly rows: readonly T[];
	constructor(rows: readonly T[], json: string) {
		this.rows = rows;
		this.#json = json;
	}

	/**
	The row's value for one key.
	*/
	column(key: keyof T & string): SQL {
		return rowValue(key);
	}

	/**
	A predicate that holds for a row of the table whose `columns` equal the
	values a row of the list holds under the same keys.
	*/
	matches(
		columns: Readonly<Partial<Record<keyof T & string, SQLWrapper>>>
	): SQL {
		const compared: SQLWrapper[] = [];
		const listed: SQL[] = [];

		for (const [key, column] of Object.entries<SQLWrapper | undefined>(
			columns
		)) {
			if (column === undefined) {
				continue;
			}

			compared.push(column);
			listed.push(rowValue(key));
		}

		return sql`(${sql.join(compared, sql`, `)}) in (select ${sql.join(listed, sql`, `)} from json_each(${this.#json}))`;
	}

	/**
	A predicate that holds when `predicate` holds for a row of the list. The
	predicate reads the row's values through {@link column}, so this states a
	comparison that {@link matches} cannot, such as a range.
	*/
	anyRow(predicate: SQL): SQL {
		return sql`exists (select 1 from json_each(${this.#json}) where ${predicate})`;
	}

	/**
	The source of an `INSERT ... SELECT` over the list. Each column is an
	expression: a fixed value the statement binds, or {@link column}. See the
	module-level `insertSource` for the column order the source must follow.
	*/
	insertSource(columns: readonly SQL[]): SQL {
		return insertSource(this.#json, columns);
	}
}

export type { JsonRowList, JsonValueList };

/**
Binds one list as one JSON parameter. Refuses a list above SQLite's bound
string limit; callers that need larger lists can use {@link jsonValueLists}.
*/
export function jsonValueList<T extends JsonListValue>(
	values: readonly T[]
): JsonValueList<T> {
	const list = singleList(values);
	return new JsonValueList(list.values, list.json);
}

/**
Binds one row list as one JSON parameter. Refuses a list above SQLite's
bound string limit; callers that need larger lists can use
{@link jsonRowLists}.
*/
export function jsonRowList<T extends JsonListRow<T>>(
	rows: readonly T[]
): JsonRowList<T> {
	const list = singleList(rows);
	return new JsonRowList(list.values, list.json);
}

/**
Prepares `values` for statements that bind the list as one JSON parameter.
The result holds one list unless the values serialise to more than a bound
string can carry.
*/
export function jsonValueLists<T extends JsonListValue>(
	values: readonly T[]
): readonly JsonValueList<T>[] {
	return serialiseLists(values).map(
		(list) => new JsonValueList(list.values, list.json)
	);
}

/**
Prepares `rows` for statements that compare or insert several columns from
one JSON parameter. The result holds one list unless the rows serialise to
more than a bound string can carry.
*/
export function jsonRowLists<T extends JsonListRow<T>>(
	rows: readonly T[]
): readonly JsonRowList<T>[] {
	return serialiseLists(rows).map(
		(list) => new JsonRowList(list.values, list.json)
	);
}
