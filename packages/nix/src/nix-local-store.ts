import { open } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import type { DatabaseSync } from 'node:sqlite';

import { Derivation } from '@cupboard/nix-store/derivation';
import { NixSha256Hash } from '@cupboard/nix-store/hash';
import {
	type StoreDirectory,
	storeDirectorySchema,
	type StorePathString
} from '@cupboard/nix-store/scalars';
import { byCodeUnit } from '@cupboard/nix-store/store-path';
import { withCleanup } from '@cupboard/shared/cleanup';

import { maxNarFileByteLength } from './nar-file.ts';
import {
	type NixBuildResult,
	type NixDerivedPathString,
	type NixMissingPartition,
	type NixStoreClient,
	NixStoreDatabaseError,
	NixStoreError,
	NixStorePathNotFoundError,
	type NixSubstituterOffer,
	type NixValidPathInfo,
	requireStorePath,
	resolveClosureBy,
	type UnreachableSubstituter,
	UnsupportedNixStoreOperationError
} from './nix-store.ts';
import { queryMissingOver } from './realisation-partition.ts';
import type { SubstituterClient } from './substituter.ts';

export interface NixStoreDatabase {
	pathRow(storePath: string): NixStoreRow | undefined;
	references(id: number): readonly string[];
	/**
	Returns registered paths in database order.
	*/
	validPaths(storePaths: readonly string[]): readonly string[];
	/**
	Returns registered output paths for the given derivations, deduplicated and
	sorted.
	*/
	derivationOutputs(drvPaths: readonly string[]): readonly string[];
	close(): void;
}

export type ReadStoreFile = (filePath: string) => Promise<string>;

const defaultReadStoreFile: ReadStoreFile = async (filePath) => {
	const file = await open(filePath, 'r');

	return withCleanup(
		async () => {
			const { size } = await file.stat();

			if (size > maxNarFileByteLength) {
				throw new StoreFileTooLargeError(filePath, size, maxNarFileByteLength);
			}

			return file.readFile('utf8');
		},
		() => file.close()
	);
};

export class StoreFileTooLargeError extends NixStoreError {
	public readonly filePath: string;
	public readonly byteLength: number;
	public readonly maxByteLength: number;
	constructor(filePath: string, byteLength: number, maxByteLength: number) {
		super(
			`${filePath} is ${String(byteLength)} bytes, more than the ${String(maxByteLength)}-byte limit for reading a derivation`
		);
		this.filePath = filePath;
		this.byteLength = byteLength;
		this.maxByteLength = maxByteLength;
		this.name = 'StoreFileTooLargeError';
	}
}

const defaultStoreDirectory = storeDirectorySchema.parse('/nix/store');

export interface NixStoreRow {
	readonly id: number;
	/**
	Stored in the database as `sha256:<base16>`.
	*/
	readonly hash: string;
	readonly narSize: number;
	readonly deriver: string | undefined;
	readonly ultimate: boolean;
	readonly sigs: string | undefined;
	readonly ca: string | undefined;
}

export interface NixLocalStoreOptions {
	readonly storeDirectory?: StoreDirectory;
	/**
	Reads derivations from this physical store directory. A rooted store retains
	its logical store paths while placing their contents below the root.
	*/
	readonly realStoreDirectory?: string;
	readonly readStoreFile?: ReadStoreFile;
	/**
	Queries configured substituters. Without this dependency, operations that
	require substituter availability are unsupported.
	*/
	readonly substituters?: SubstituterClient;
	/**
	Aborts a missing-path traversal between levels with the signal's reason.
	*/
	readonly signal?: AbortSignal;
	readonly substitution?: {
		readonly substitute: boolean;
		readonly alwaysAllowSubstitutes: boolean;
	};
}

/**
Reads path validity and metadata directly from the local store database, as
Nix's `LocalStore` does. Closure and path queries therefore work without a
running daemon. When configured with substituter queries, the client also
performs the availability operations that libstore handles in-process.
*/
export class NixLocalStoreClient implements NixStoreClient {
	private readonly storeDirectory: StoreDirectory;

	private readonly realStoreDirectory: string;

	private readonly readStoreFile: ReadStoreFile;

	private readonly substituters?: SubstituterClient;

	private readonly signal?: AbortSignal;

	private readonly substitution: {
		readonly substitute: boolean;
		readonly alwaysAllowSubstitutes: boolean;
	};
	readonly #open: () => NixStoreDatabase;

	constructor(
		open: () => NixStoreDatabase,
		options: NixLocalStoreOptions = {}
	) {
		this.#open = open;
		this.storeDirectory = options.storeDirectory ?? defaultStoreDirectory;
		this.realStoreDirectory = options.realStoreDirectory ?? this.storeDirectory;
		this.readStoreFile = options.readStoreFile ?? defaultReadStoreFile;
		this.substituters = options.substituters;
		this.signal = options.signal;
		this.substitution = options.substitution ?? {
			substitute: true,
			alwaysAllowSubstitutes: false
		};
	}

	private async withDatabase<T>(
		use: (database: NixStoreDatabase) => T
	): Promise<Awaited<T>> {
		const database = this.#open();

		return withCleanup(
			() => Promise.resolve(use(database)),
			() => {
				database.close();

				return Promise.resolve();
			}
		);
	}

	resolveClosure(
		storePaths: readonly StorePathString[]
	): Promise<readonly NixValidPathInfo[]> {
		return this.withDatabase((database) =>
			resolveClosureBy(storePaths, (storePath) =>
				Promise.resolve(requirePathInfo(database, storePath))
			)
		);
	}

	queryPathInfo(storePath: StorePathString): Promise<NixValidPathInfo> {
		return this.withDatabase((database) =>
			requirePathInfo(database, storePath)
		);
	}

	queryPathsInfo(
		storePaths: readonly StorePathString[]
	): Promise<readonly NixValidPathInfo[]> {
		return this.withDatabase((database) =>
			storePaths.map((storePath) => requirePathInfo(database, storePath))
		);
	}

	queryValidPathsInfo(
		storePaths: readonly StorePathString[]
	): Promise<readonly NixValidPathInfo[]> {
		return this.withDatabase((database) =>
			storePaths.flatMap((storePath) => {
				const row = database.pathRow(storePath);

				return row === undefined
					? []
					: [pathInfoFromRow(database, storePath, row)];
			})
		);
	}

	queryValidPaths(
		storePaths: readonly StorePathString[]
	): Promise<readonly StorePathString[]> {
		return this.withDatabase((database) => {
			const candidates = [...new Set(storePaths)];
			const valid = new Set(database.validPaths(candidates));

			return candidates
				.filter((storePath) => valid.has(storePath))
				.toSorted(byCodeUnit);
		});
	}

	querySubstitutablePaths(
		storePaths: readonly StorePathString[]
	): Promise<readonly StorePathString[]> {
		if (this.substituters === undefined) {
			return Promise.reject(
				new UnsupportedNixStoreOperationError('substitutable-path queries')
			);
		}

		return this.substituters.querySubstitutablePaths(storePaths);
	}

	querySubstitutablePathInfos(
		storePaths: readonly StorePathString[]
	): Promise<readonly NixSubstituterOffer[]> {
		if (this.substituters === undefined) {
			return Promise.reject(
				new UnsupportedNixStoreOperationError('substitutable-path-info queries')
			);
		}

		return this.substituters.querySubstitutablePathInfos(storePaths);
	}

	async unreachableSubstituters(): Promise<readonly UnreachableSubstituter[]> {
		return (await this.substituters?.unreachable()) ?? [];
	}

	queryDerivationOutputPaths(
		drvPaths: readonly StorePathString[]
	): Promise<readonly StorePathString[]> {
		return this.withDatabase((database) =>
			database
				.derivationOutputs([...new Set(drvPaths)])
				.map((outputPath) => requireStorePath(outputPath))
		);
	}

	queryMissing(
		targets: readonly NixDerivedPathString[]
	): Promise<NixMissingPartition> {
		const substituters = this.substituters;

		if (substituters === undefined) {
			return Promise.reject(
				new UnsupportedNixStoreOperationError('missing-path queries')
			);
		}

		return queryMissingOver(targets, {
			...this.substitution,
			...(this.signal !== undefined && { signal: this.signal }),
			validPaths: (storePaths) => this.queryValidPaths(storePaths),
			readDerivation: async (drvPath) =>
				Derivation.parse(await this.readDerivation(drvPath)),
			substitutablePathInfos: (storePaths) =>
				substituters.querySubstitutablePathInfos(storePaths)
		});
	}

	async readDerivation(drvPath: StorePathString): Promise<string> {
		try {
			return await this.readStoreFile(
				path.join(this.realStoreDirectory, path.basename(drvPath))
			);
		} catch (error) {
			// Keep validation failures such as StoreFileTooLargeError. Only filesystem
			// read failures become missing-path errors.
			if (error instanceof NixStoreError) {
				throw error;
			}

			throw new NixStorePathNotFoundError(drvPath, { cause: error });
		}
	}

	narFromPath(_storePath: StorePathString): AsyncIterable<Uint8Array> {
		throw new UnsupportedNixStoreOperationError('NAR streaming');
	}

	buildPathsWithResults(
		_targets: readonly NixDerivedPathString[]
	): Promise<readonly NixBuildResult[]> {
		return Promise.reject(
			new UnsupportedNixStoreOperationError('build requests')
		);
	}
}

function requirePathInfo(
	database: NixStoreDatabase,
	storePath: StorePathString
): NixValidPathInfo {
	const row = database.pathRow(storePath);

	if (row === undefined) {
		throw new NixStorePathNotFoundError(storePath);
	}

	return pathInfoFromRow(database, storePath, row);
}

export function pathInfoIn(
	database: NixStoreDatabase,
	storePath: StorePathString
): NixValidPathInfo | undefined {
	const row = database.pathRow(storePath);

	return row === undefined
		? undefined
		: pathInfoFromRow(database, storePath, row);
}

function pathInfoFromRow(
	database: NixStoreDatabase,
	storePath: StorePathString,
	row: NixStoreRow
): NixValidPathInfo {
	const deriver = present(row.deriver);
	const ca = present(row.ca);

	return {
		storePath,
		narHash: NixSha256Hash.parsePrefixed(row.hash),
		narSize: row.narSize,
		references: database
			.references(row.id)
			.map((reference) => requireStorePath(reference)),
		signatures: splitSignatures(row.sigs),
		ultimate: row.ultimate,
		...(deriver !== undefined && { deriver }),
		...(ca !== undefined && { ca })
	};
}

function splitSignatures(sigs: string | undefined): readonly string[] {
	if (sigs === undefined) {
		return [];
	}

	return sigs.split(/\s+/u).filter(Boolean);
}

function present(value: string | undefined): string | undefined {
	return value === undefined || value === '' ? undefined : value;
}

const queryPathInfoSql =
	'select id, hash, registrationTime, deriver, narSize, ultimate, sigs, ca from ValidPaths where path = ?';
const queryReferencesSql =
	'select path from Refs join ValidPaths on reference = id where referrer = ?';
// SQLite caps the number of bound placeholders per statement, so batched
// membership queries stay well under it.
const placeholderBatchSize = 500;

/**
Open the local store database read-only. The shipped binary embeds a Node
runtime with `node:sqlite`, loaded here so a daemon-backed run never loads it
and never prints its experimental-feature warning.
*/
export function openLocalStoreDatabase(
	stateDirectory: string
): NixStoreDatabase {
	const sqlite = process.getBuiltinModule('node:sqlite');
	const databasePath = path.join(stateDirectory, 'db', 'db.sqlite');

	return nixStoreDatabaseFromSqlite(
		new sqlite.DatabaseSync(databasePath, { readOnly: true })
	);
}

export function nixStoreDatabaseFromSqlite(
	database: DatabaseSync
): NixStoreDatabase {
	const pathStatement = database.prepare(queryPathInfoSql);
	const referencesStatement = database.prepare(queryReferencesSql);

	return {
		pathRow(storePath) {
			const row = pathStatement.get(storePath);

			if (row === undefined) {
				return;
			}

			return {
				id: integer(row.id),
				hash: text(row.hash, 'hash'),
				narSize: optionalInteger(row.narSize) ?? 0,
				deriver: optionalText(row.deriver),
				ultimate: optionalInteger(row.ultimate) === 1,
				sigs: optionalText(row.sigs),
				ca: optionalText(row.ca)
			};
		},
		references: (id) =>
			referencesStatement.all(id).map((row) => text(row.path, 'path')),
		derivationOutputs(drvPaths) {
			const outputs = new Set<string>();

			for (
				let offset = 0;
				offset < drvPaths.length;
				offset += placeholderBatchSize
			) {
				const batch = drvPaths.slice(offset, offset + placeholderBatchSize);
				const placeholders = batch.map(() => '?').join(', ');
				const statement = database.prepare(
					`select DerivationOutputs.path
					 from DerivationOutputs
					 join ValidPaths on DerivationOutputs.drv = ValidPaths.id
					 where ValidPaths.path in (${placeholders})`
				);
				const rows = statement.all(...batch);

				for (const row of rows) {
					outputs.add(text(row.path, 'path'));
				}
			}

			return [...outputs].toSorted(byCodeUnit);
		},
		validPaths(storePaths) {
			const valid: string[] = [];

			for (
				let offset = 0;
				offset < storePaths.length;
				offset += placeholderBatchSize
			) {
				const batch = storePaths.slice(offset, offset + placeholderBatchSize);
				const placeholders = batch.map(() => '?').join(', ');
				const statement = database.prepare(
					`select path from ValidPaths where path in (${placeholders})`
				);
				const rows = statement.all(...batch);

				for (const row of rows) {
					valid.push(text(row.path, 'path'));
				}
			}

			return valid;
		},
		close() {
			database.close();
		}
	};
}

function integer(value: unknown): number {
	const parsed = optionalInteger(value);

	if (parsed === undefined) {
		throw new NixStoreDatabaseError(
			`expected an integer column, got ${typeof value}`
		);
	}

	return parsed;
}

function optionalInteger(value: unknown): number | undefined {
	if (typeof value === 'number') {
		return value;
	}

	if (typeof value === 'bigint') {
		return Number(value);
	}

	return undefined;
}

function text(value: unknown, column: string): string {
	if (typeof value === 'string') {
		return value;
	}

	throw new NixStoreDatabaseError(
		`expected a text value in column '${column}', got ${typeof value}`
	);
}

function optionalText(value: unknown): string | undefined {
	return typeof value === 'string' ? value : undefined;
}
