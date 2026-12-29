import { runInDurableObject } from 'cloudflare:test';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { describe, expect, it } from 'vitest';

import migrations from '../../drizzle/migrations.js';
import { sha256Hex } from '../crypto/crypto.ts';
import {
	currentServer,
	latestMigrationIndex,
	migrateThrough,
	testServerFor,
	useTestServer
} from '../test-support.ts';

import {
	admitMigrationSource,
	applyMigrations,
	DurableObjectMigrationDigestError,
	DurableObjectMigrationError,
	DurableObjectMigrationJournalError,
	type MigrationBundle,
	migrationsThrough
} from './migrate.ts';

type Storage = DurableObjectState['storage'];

const column = (storage: Storage, query: string): string[] =>
	drizzle(storage)
		.values(sql.raw(query))
		.map((row) => String(row[0]));

const appliedTags = (storage: Storage): string[] =>
	column(storage, 'SELECT hash FROM __drizzle_migrations ORDER BY created_at');

const tableNames = (storage: Storage): string[] =>
	column(
		storage,
		String.raw`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\_\_%' ESCAPE '\' ORDER BY name`
	);

const columnNames = (storage: Storage, table: string): string[] =>
	drizzle(storage)
		.values(sql.raw(`PRAGMA table_info(${table})`))
		.map((row) => String(row[1]));

interface RecordedRow {
	readonly hash: string;
	readonly digest: string | undefined;
	readonly verificationState: string | undefined;
}

const recordedRows = (storage: Storage): RecordedRow[] =>
	drizzle(storage)
		.values(
			sql.raw(
				'SELECT hash, digest, verification_state FROM __drizzle_migrations ORDER BY created_at, id'
			)
		)
		.map((row) => ({
			hash: String(row[0]),
			digest: typeof row[1] === 'string' ? row[1] : undefined,
			verificationState: typeof row[2] === 'string' ? row[2] : undefined
		}));

const everyEntry = migrations.journal.entries.toSorted((a, b) => a.idx - b.idx);

const everyTag = everyEntry.map((entry) => entry.tag);

// Older builds must not run past these migrations: 0052 removed columns
// that they read, after 0084 they would write root targets without the
// root's incarnation, after 0085 they would change a root's targets
// without updating its stored count, after 0088 their empty-cache guard
// would count paths that the narinfo insert barrier marked, and after 0097
// they would file attestations without flagging the path.
const barriers = [
	{ tag: '0052_cache_identity_contract', index: 52 },
	{ tag: '0084_root_incarnations', index: 84 },
	{ tag: '0085_root_target_counts', index: 85 },
	{ tag: '0088_narinfo_build_inputs', index: 88 },
	{ tag: '0097_narinfo_has_attestations', index: 97 }
];

const migrationSource = (bundle: MigrationBundle, index: number): string => {
	const source = bundle.migrations[`m${index.toString().padStart(4, '0')}`];

	if (source === undefined) {
		throw new Error(`No migration source at index ${String(index)}`);
	}

	return source;
};

/**
Writes a tracking row directly, so a test can put the store in a state no
current build produces: a Drizzle-era empty hash, a tag this build does not
carry, or a digest that no longer matches.
*/
function recordTrackingRow(
	storage: Storage,
	row: {
		hash: string;
		when: number;
		digest?: string;
		verificationState?: string;
	}
): void {
	const database = drizzle(storage);
	database.run(
		sql.raw(
			'CREATE TABLE IF NOT EXISTS __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric, digest text, verification_state text)'
		)
	);
	database.run(
		sql`INSERT INTO __drizzle_migrations (hash, created_at, digest, verification_state) VALUES (${row.hash}, ${row.when}, ${row.digest ?? sql.raw('NULL')}, ${row.verificationState ?? sql.raw('NULL')})`
	);
}

describe('applyMigrations', () => {
	it('applies every migration and records each by tag on a fresh store', async () => {
		const tags = await runInDurableObject(
			testServerFor('migrate-fresh'),
			async (_instance, state) => {
				await applyMigrations(drizzle(state.storage), migrations);

				return appliedTags(state.storage);
			}
		);

		expect(tags).toStrictEqual(everyTag);
	});

	it('records the contraction separately from compatible migrations when an object initialises', async () => {
		// Configuring the tenant initialises the object.
		await useTestServer('migrate-initialise');

		const rows = await runInDurableObject(currentServer(), (_instance, state) =>
			recordedRows(state.storage)
		);

		expect(rows).toStrictEqual(
			await Promise.all(
				everyEntry.map(async (entry) => ({
					hash: entry.tag,
					digest: await sha256Hex(migrationSource(migrations, entry.idx)),
					verificationState: barriers.some(
						(barrier) => barrier.tag === entry.tag
					)
						? 'verified-contraction'
						: 'verified'
				}))
			)
		);
	});

	it('adopts the bundled digest for a row recorded before digests existed and refuses a later edit', async () => {
		const bundle: MigrationBundle = {
			journal: {
				entries: [
					{ idx: 0, when: 1, tag: '0000_widget' },
					{ idx: 1, when: 2, tag: '0001_gadget' }
				]
			},
			migrations: {
				m0000: 'CREATE TABLE widget (id text PRIMARY KEY);',
				m0001: 'CREATE TABLE gadget (id text PRIMARY KEY);'
			}
		};
		const editedBundle: MigrationBundle = {
			...bundle,
			migrations: {
				...bundle.migrations,
				m0000: 'CREATE TABLE widget (id text PRIMARY KEY, name text);'
			}
		};

		const outcome = await runInDurableObject(
			testServerFor('migrate-adopt-baseline'),
			async (_instance, state) => {
				const database = drizzle(state.storage);
				database.run(sql.raw(migrationSource(bundle, 0)));
				recordTrackingRow(state.storage, { hash: '', when: 1 });

				await applyMigrations(database, bundle);

				const rows = recordedRows(state.storage);

				try {
					await applyMigrations(database, editedBundle);
					return { rows, refused: false as const };
				} catch (error) {
					return {
						rows,
						refused: true as const,
						isDigestError: error instanceof DurableObjectMigrationDigestError
					};
				}
			}
		);

		expect(outcome).toStrictEqual({
			rows: [
				{
					hash: '',
					digest: await sha256Hex(migrationSource(bundle, 0)),
					verificationState: 'unverified-baseline'
				},
				{
					hash: '0001_gadget',
					digest: await sha256Hex(migrationSource(bundle, 1)),
					verificationState: 'verified'
				}
			],
			refused: true,
			isDigestError: true
		});
	});

	it('is a no-op when every migration is already applied', async () => {
		const result = await runInDurableObject(
			testServerFor('migrate-idempotent'),
			async (_instance, state) => {
				await migrateThrough(state, latestMigrationIndex);

				const tablesBefore = tableNames(state.storage);

				await applyMigrations(drizzle(state.storage), migrations);

				return {
					tags: appliedTags(state.storage),
					tablesBefore,
					tablesAfter: tableNames(state.storage)
				};
			}
		);

		expect(result).toStrictEqual({
			tags: everyTag,
			tablesBefore: result.tablesBefore,
			tablesAfter: result.tablesBefore
		});
	});

	it('brings a store that slept at an earlier migration up to date', async () => {
		const result = await runInDurableObject(
			testServerFor('migrate-sleeping'),
			async (_instance, state) => {
				await migrateThrough(state, 22);

				await migrateThrough(state, latestMigrationIndex);

				return {
					tags: appliedTags(state.storage),
					pendingUploadColumns: columnNames(state.storage, 'pending_upload')
				};
			}
		);

		expect(result.tags).toStrictEqual(everyTag);
		expect(result.pendingUploadColumns).toContain('session_id');
	});

	it('refuses a store whose journal has a gap', async () => {
		// A missing record means something changed the schema without recording
		// it, so the remaining records no longer say which migrations ran.
		const outcome = await runInDurableObject(
			testServerFor('migrate-gap'),
			async (_instance, state) => {
				await migrateThrough(state, 24);

				const database = drizzle(state.storage);
				database.run(
					sql.raw(
						"DELETE FROM __drizzle_migrations WHERE hash = '0022_maintenance_indexes'"
					)
				);

				try {
					await applyMigrations(database, migrations);
					return { threw: false as const };
				} catch (error) {
					return {
						threw: true as const,
						isJournalError: error instanceof DurableObjectMigrationJournalError
					};
				}
			}
		);

		expect(outcome).toStrictEqual({ threw: true, isJournalError: true });
	});

	it('raises the underlying cause when a statement genuinely fails', async () => {
		const bundle: MigrationBundle = {
			journal: {
				entries: [
					{ idx: 0, when: 1, tag: '0000_widget' },
					{ idx: 1, when: 2, tag: '0001_bad_index' }
				]
			},
			migrations: {
				m0000: 'CREATE TABLE widget (id text PRIMARY KEY);',
				m0001: 'CREATE INDEX widget_missing_idx ON widget (nope);'
			}
		};

		const outcome = await runInDurableObject(
			testServerFor('migrate-genuine-failure'),
			async (_instance, state) => {
				try {
					await applyMigrations(drizzle(state.storage), bundle);
					return { threw: false as const };
				} catch (error) {
					return {
						threw: true as const,
						isMigrationError: error instanceof DurableObjectMigrationError,
						tag:
							error instanceof DurableObjectMigrationError
								? error.tag
								: undefined,
						// The first migration committed before the second failed.
						applied: appliedTags(state.storage),
						tables: tableNames(state.storage)
					};
				}
			}
		);

		expect(outcome).toStrictEqual({
			threw: true,
			isMigrationError: true,
			tag: '0001_bad_index',
			applied: ['0000_widget'],
			tables: ['widget']
		});
	});
});

describe('admitMigrationSource', () => {
	const bundle: MigrationBundle = {
		journal: {
			entries: [
				{ idx: 0, when: 1, tag: '0000_widget' },
				{ idx: 1, when: 2, tag: '0001_gadget' }
			]
		},
		migrations: {
			m0000: 'CREATE TABLE widget (id text PRIMARY KEY);',
			m0001: 'CREATE TABLE gadget (id text PRIMARY KEY);'
		}
	};
	async function admissionOf(
		storage: Storage,
		source: MigrationBundle = bundle
	): Promise<{ refused: boolean; error: string | undefined }> {
		try {
			await admitMigrationSource(drizzle(storage), source);
			return { refused: false, error: undefined };
		} catch (error) {
			return {
				refused: true,
				error: error instanceof Error ? error.name : String(error)
			};
		}
	}

	it('admits a store with no journal and no application tables', async () => {
		const outcome = await runInDurableObject(
			testServerFor('admit-empty'),
			(_instance, state) => admissionOf(state.storage)
		);

		expect(outcome).toStrictEqual({ refused: false, error: undefined });
	});

	it('refuses an empty journal over application tables', async () => {
		const outcome = await runInDurableObject(
			testServerFor('admit-unrecorded-schema'),
			(_instance, state) => {
				drizzle(state.storage).run(
					sql.raw('CREATE TABLE widget (id text PRIMARY KEY)')
				);

				return admissionOf(state.storage);
			}
		);

		expect(outcome).toStrictEqual({
			refused: true,
			error: 'DurableObjectMigrationJournalError'
		});
	});

	it('refuses a recorded tag this build does not carry at that position', async () => {
		const outcome = await runInDurableObject(
			testServerFor('admit-unknown-tag'),
			(_instance, state) => {
				recordTrackingRow(state.storage, { hash: '0000_sprocket', when: 1 });

				return admissionOf(state.storage);
			}
		);

		expect(outcome).toStrictEqual({
			refused: true,
			error: 'DurableObjectMigrationJournalError'
		});
	});

	it('accepts the legacy empty hash below the Drizzle boundary', async () => {
		const outcome = await runInDurableObject(
			testServerFor('admit-legacy-hash'),
			(_instance, state) => {
				recordTrackingRow(state.storage, { hash: '', when: 1 });

				return admissionOf(state.storage);
			}
		);

		expect(outcome).toStrictEqual({ refused: false, error: undefined });
	});

	it('refuses the legacy empty hash above the Drizzle boundary', async () => {
		const lateBundle: MigrationBundle = {
			journal: { entries: [{ idx: 25, when: 1, tag: '0025_late' }] },
			migrations: { m0025: 'CREATE TABLE late (id text PRIMARY KEY);' }
		};

		const outcome = await runInDurableObject(
			testServerFor('admit-late-legacy-hash'),
			(_instance, state) => {
				recordTrackingRow(state.storage, { hash: '', when: 1 });

				return admissionOf(state.storage, lateBundle);
			}
		);

		expect(outcome).toStrictEqual({
			refused: true,
			error: 'DurableObjectMigrationJournalError'
		});
	});

	it('refuses a recorded digest that no longer matches the migration', async () => {
		const outcome = await runInDurableObject(
			testServerFor('admit-digest-drift'),
			(_instance, state) => {
				recordTrackingRow(state.storage, {
					hash: '0000_widget',
					when: 1,
					digest: 'digest-from-an-older-file',
					verificationState: 'verified'
				});

				return admissionOf(state.storage);
			}
		);

		expect(outcome).toStrictEqual({
			refused: true,
			error: 'DurableObjectMigrationDigestError'
		});
	});

	it('admits verified migrations a newer build applied before this one woke', async () => {
		const outcome = await runInDurableObject(
			testServerFor('admit-verified-successor'),
			async (_instance, state) => {
				const database = drizzle(state.storage);
				await applyMigrations(database, bundle);
				recordTrackingRow(state.storage, {
					hash: '0002_from_a_newer_build',
					when: 3,
					digest: 'digest-0002',
					verificationState: 'verified'
				});

				return admissionOf(state.storage);
			}
		);

		expect(outcome).toStrictEqual({ refused: false, error: undefined });
	});

	it.each(barriers)(
		'refuses a store migrated through $tag to the preceding migration bundle',
		async ({ tag, index }) => {
			const migratedBundle = migrationsThrough(migrations, index);
			const outcome = await runInDurableObject(
				testServerFor(`admit-barrier-${tag}`),
				async (_instance, state) => {
					const database = drizzle(state.storage);
					await applyMigrations(database, migratedBundle);

					return {
						barrier: recordedRows(state.storage).at(-1),
						predecessor: await admissionOf(
							state.storage,
							migrationsThrough(migrations, index - 1)
						),
						current: await admissionOf(state.storage, migratedBundle)
					};
				}
			);

			expect(outcome).toStrictEqual({
				barrier: {
					hash: tag,
					digest: await sha256Hex(migrationSource(migrations, index)),
					verificationState: 'verified-contraction'
				},
				predecessor: {
					refused: true,
					error: 'DurableObjectMigrationJournalError'
				},
				current: { refused: false, error: undefined }
			});
		}
	);

	it.each(barriers)(
		'marks an existing verified $tag before serving it',
		async ({ tag, index }) => {
			const migratedBundle = migrationsThrough(migrations, index);
			const outcome = await runInDurableObject(
				testServerFor(`admit-preview-barrier-${tag}`),
				async (_instance, state) => {
					const database = drizzle(state.storage);
					await applyMigrations(database, migratedBundle);
					database.run(sql`
						UPDATE __drizzle_migrations SET verification_state = 'verified'
						WHERE hash = ${tag}
					`);

					await applyMigrations(database, migratedBundle);

					return {
						barrier: recordedRows(state.storage).at(-1),
						predecessor: await admissionOf(
							state.storage,
							migrationsThrough(migrations, index - 1)
						)
					};
				}
			);

			expect(outcome).toStrictEqual({
				barrier: {
					hash: tag,
					digest: await sha256Hex(migrationSource(migrations, index)),
					verificationState: 'verified-contraction'
				},
				predecessor: {
					refused: true,
					error: 'DurableObjectMigrationJournalError'
				}
			});
		}
	);

	it('refuses an unverified migration beyond the ones this build carries', async () => {
		const outcome = await runInDurableObject(
			testServerFor('admit-unverified-successor'),
			async (_instance, state) => {
				const database = drizzle(state.storage);
				await applyMigrations(database, bundle);
				recordTrackingRow(state.storage, { hash: '0002_unrecorded', when: 3 });

				return admissionOf(state.storage);
			}
		);

		expect(outcome).toStrictEqual({
			refused: true,
			error: 'DurableObjectMigrationJournalError'
		});
	});
});

describe('migration stop boundaries', () => {
	const bundle: MigrationBundle = {
		journal: {
			entries: [
				{ idx: 0, when: 1, tag: '0000_first' },
				{ idx: 1, when: 2, tag: '0001_second' }
			]
		},
		migrations: {
			m0000: 'CREATE TABLE first (id text PRIMARY KEY);',
			m0001: 'CREATE TABLE second (id text PRIMARY KEY);'
		}
	};
	it('stops before a named migration and accepts a store already beyond the boundary', async () => {
		const result = await runInDurableObject(
			testServerFor('migration-stop-boundary'),
			async (_instance, state) => {
				const database = drizzle(state.storage);
				await applyMigrations(database, bundle, { stopBefore: '0001_second' });
				const stopped = {
					tags: appliedTags(state.storage),
					tables: tableNames(state.storage)
				};
				await applyMigrations(database, bundle);
				await applyMigrations(database, bundle, { stopBefore: '0001_second' });
				return {
					stopped,
					completed: {
						tags: appliedTags(state.storage),
						tables: tableNames(state.storage)
					}
				};
			}
		);
		expect(result).toStrictEqual({
			stopped: { tags: ['0000_first'], tables: ['first'] },
			completed: {
				tags: ['0000_first', '0001_second'],
				tables: ['first', 'second']
			}
		});
	});
	it('rejects an unknown boundary before creating a table or tracking row', async () => {
		await runInDurableObject(
			testServerFor('migration-unknown-boundary'),
			async (_instance, state) => {
				await expect(
					applyMigrations(drizzle(state.storage), bundle, {
						stopBefore: 'missing'
					})
				).rejects.toBeInstanceOf(DurableObjectMigrationJournalError);
				expect(
					column(
						state.storage,
						"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'"
					)
				).toStrictEqual([]);
			}
		);
	});
});
