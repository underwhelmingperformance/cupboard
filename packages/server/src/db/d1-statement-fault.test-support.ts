import { type MockInstance, vi } from 'vitest';

import { passThrough } from '../do/pass-through.ts';

/**
Makes the D1 statements whose SQL matches a pattern reject with an error when
they run. The statement rejects inside the D1 binding, so Drizzle wraps the
error in a `DrizzleQueryError`, as it does for a refusal from the bounded
binding. A batch is unaffected. `failures` counts the rejected calls.
*/
export class D1StatementFault {
	private failed = 0;
	private readonly prepare: MockInstance<D1Database['prepare']>;
	readonly #pattern: RegExp;
	readonly #error: Error;

	constructor(database: D1Database, pattern: RegExp, error: Error) {
		this.#pattern = pattern;
		this.#error = error;
		const prepare = database.prepare.bind(database);

		this.prepare = vi
			.spyOn(database, 'prepare')
			.mockImplementation((query) =>
				this.#pattern.test(query)
					? this.failing(prepare(query))
					: prepare(query)
			);
	}

	private failing(statement: D1PreparedStatement): D1PreparedStatement {
		const reject = (): Promise<never> => {
			this.failed += 1;

			return Promise.reject(this.#error);
		};

		return new Proxy(statement, {
			get: (target, property) => {
				switch (property) {
					case 'bind': {
						return (...values: unknown[]): D1PreparedStatement =>
							this.failing(target.bind(...values));
					}
					case 'all':
					case 'first':
					case 'raw':
					case 'run': {
						return reject;
					}
					default: {
						return passThrough(target, property);
					}
				}
			}
		});
	}

	get failures(): number {
		return this.failed;
	}

	restore(): void {
		this.prepare.mockRestore();
	}
}
