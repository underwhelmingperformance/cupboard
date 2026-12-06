import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { MalformedNarInfoLineError } from '@cupboard/nix-store/errors';
import { parseNarInfo } from '@cupboard/nix-store/narinfo';
import {
	type StoreDirectory,
	storeDirectorySchema,
	storePathSchema,
	type StorePathString
} from '@cupboard/nix-store/scalars';
import { z } from 'zod';

import type { UnreachableSubstituter } from '../../packages/nix/src/nix-store.ts';
import {
	openSubstituters,
	SubstituterAnswerUnreadableError,
	SubstituterClient
} from '../../packages/nix/src/substituter.ts';
import { withTemporaryDirectory } from '../support/filesystem.ts';
import { isolatedEnvironment } from '../support/nix.ts';

import type { Oracle } from './oracle.ts';

/**
`nix path-info` reads a narinfo straight from a `file://` cache, which is
why the fixtures are served that way: Nix keeps a disk cache of the narinfos
it has read from a substituter, and a `file://` store bypasses it, so each
case observes the document it just wrote. Reading it needs the `nix-command`
feature, which the isolated configuration does not enable.

`--json-format 1` pins the parsed response shape so a later format cannot
silently change field semantics.
*/
export function pathInfoArguments(
	directory: string,
	storePath: StorePathString,
	experimentalFeatures: readonly string[] = []
): readonly string[] {
	return [
		'--extra-experimental-features',
		['nix-command', ...experimentalFeatures].join(' '),
		'path-info',
		'--store',
		`file://${directory}`,
		'--json',
		'--json-format',
		'1',
		storePath
	];
}

export const servedStoreDirectory: StoreDirectory =
	storeDirectorySchema.parse('/nix/store');

export const fixtureStorePath: StorePathString = storePathSchema.parse(
	'/nix/store/00000000000000000000000000000000-conformance-1.0'
);

export const fixtureNarinfoFile = '00000000000000000000000000000000.narinfo';

// Nix writes a sha256 digest in its own base32 in a narinfo, and reports it
// SRI-encoded in `path-info`. These two are the digests of the empty string
// and `abc`, giving the fixtures known, reproducible hash values.
const narHashBase32 = '0mdqa9w1p6cmli6976v4wi0sw9r4p5prkj7lzfd1877wk11c9c73';
const fileHashBase32 = '0nx24zsppsazlbvgwqkirpmf1gc6as2slq83sf5y78qxgd9hvf1b';

const fixtureSignature =
	'cache.example.org-1:c2lnbmF0dXJlLWJ5dGVzLWhlcmUtZm9yLXRlc3Rpbmct' +
	'cHVycG9zZXMtb25seS1wYWRkaW5nLXh4eHh4eHh4eHh4eHh4eHg=';

/**
A valid narinfo used as the base for every fixture. Fields follow cache
output order, and each fixture specifies only its changes.
*/
const wellFormedFields: readonly (readonly [string, string])[] = [
	['StorePath', fixtureStorePath],
	['URL', 'nar/example.nar.zst'],
	['Compression', 'zstd'],
	['FileHash', `sha256:${fileHashBase32}`],
	['FileSize', '1234'],
	['NarHash', `sha256:${narHashBase32}`],
	['NarSize', '5678'],
	['References', '11111111111111111111111111111111-dep-a'],
	['Deriver', '33333333333333333333333333333333-conformance-1.0.drv'],
	['Sig', fixtureSignature]
];

export interface NarinfoFixture {
	/**
	Values replacing the well-formed document's, keyed by field name.
	`undefined` drops the field.
	*/
	readonly fields?: Readonly<Record<string, string | undefined>>;
	/**
	Whole lines added after the document, for a field written twice.
	*/
	readonly extraLines?: readonly string[];
	readonly served?: boolean;
	/**
	Whether the document ends with a newline, which Nix requires.
	*/
	readonly endsWithNewline?: boolean;
	/**
	The line terminator. Nix ends a record at `\n` only, so a `\r` before it
	becomes part of the value.
	*/
	readonly lineEnding?: '\n' | '\r\n';
	/**
	Text written before the first line.
	*/
	readonly prefix?: string;
	/**
	Experimental features that Nix runs with while it reads the document.
	*/
	readonly experimentalFeatures?: readonly string[];
}

const wellFormedValues = new Map(wellFormedFields);

export function narinfoDocument(fixture: NarinfoFixture): string {
	const changed = fixture.fields ?? {};
	const names = [
		...wellFormedValues.keys(),
		...Object.keys(changed).filter((name) => !wellFormedValues.has(name))
	];
	const lines = names.flatMap((name) => {
		const value = Object.hasOwn(changed, name)
			? changed[name]
			: wellFormedValues.get(name);

		return value === undefined ? [] : `${name}: ${value}`;
	});

	const lineEnding = fixture.lineEnding ?? '\n';
	const document = [...lines, ...(fixture.extraLines ?? [])].join(lineEnding);
	const terminated =
		fixture.endsWithNewline === false ? document : `${document}${lineEnding}`;

	return `${fixture.prefix ?? ''}${terminated}`;
}

export type NarinfoVerdict = 'accepted' | 'absent' | 'rejected';

export interface OfferFields {
	readonly narHash: string;
	readonly narSize: number;
	readonly downloadSize: number;
	readonly references: readonly string[];
	readonly deriver: string | undefined;
	readonly signatures: readonly string[];
}

/**
The fields that `parseNarInfo` reports. Nix also reports the content address,
which the substituter client does not read.
*/
export interface ParsedFields extends OfferFields {
	readonly ca: string | undefined;
}

export interface NarinfoOutcome {
	readonly oracle: NarinfoVerdict;
	readonly client: NarinfoVerdict;
	readonly oracleStderr: string;
	readonly fields: { oracle: OfferFields; client: OfferFields } | undefined;
	readonly clientError: unknown;
	/**
	The fields from `nix path-info` and from `parseNarInfo`. Each is
	`undefined` when that reader rejected the document.
	*/
	readonly parsed: {
		oracle: ParsedFields | undefined;
		parser: ParsedFields | undefined;
	};
}

// When `FileSize` is absent, Nix omits the download-size field while our client
// reports zero. Normalise the two representations before comparison.
const pathInfoEntrySchema = z.object({
	narHash: z.string(),
	narSize: z.number(),
	downloadSize: z.number().optional(),
	references: z.array(z.string()),
	deriver: z.string().nullable(),
	signatures: z.array(z.string()),
	ca: z.string().nullable().optional()
});

const pathInfoSchema = z.record(
	z.string(),
	pathInfoEntrySchema.nullable().optional()
);

export class UnparsablePathInfoError extends Error {
	public readonly output: string;
	constructor(output: string, options: { cause: unknown }) {
		super('nix path-info did not print JSON', options);
		this.output = output;
		this.name = 'UnparsablePathInfoError';
	}
}

export class InvalidPathInfoError extends Error {
	public readonly issues: readonly z.core.$ZodIssue[];
	constructor(issues: readonly z.core.$ZodIssue[]) {
		super('nix path-info did not print the expected entry structure');
		this.issues = issues;
		this.name = 'InvalidPathInfoError';
	}
}

type PathInfoEntry = z.infer<typeof pathInfoEntrySchema>;

function oracleEntry(
	output: string,
	storePath: StorePathString
): PathInfoEntry | undefined {
	let parsed: unknown;

	try {
		parsed = JSON.parse(output);
	} catch (error) {
		throw new UnparsablePathInfoError(output, { cause: error });
	}

	const result = pathInfoSchema.safeParse(parsed);

	if (!result.success) {
		throw new InvalidPathInfoError(result.error.issues);
	}

	return result.data[storePath] ?? undefined;
}

function offerFields(entry: PathInfoEntry): OfferFields {
	return {
		narHash: entry.narHash,
		narSize: entry.narSize,
		downloadSize: entry.downloadSize ?? 0,
		references: sorted(entry.references),
		deriver: entry.deriver ?? undefined,
		signatures: sorted(entry.signatures)
	};
}

/**
Parses the `nix path-info` result for the path. Nix prints a null entry and
exits zero when no substituter has the path, so absence is a normal result.
*/
export function oracleOffer(
	output: string,
	storePath: StorePathString
): OfferFields | undefined {
	const entry = oracleEntry(output, storePath);

	return entry === undefined ? undefined : offerFields(entry);
}

function oracleParsedFields(
	output: string,
	storePath: StorePathString
): ParsedFields | undefined {
	const entry = oracleEntry(output, storePath);

	return entry === undefined
		? undefined
		: { ...offerFields(entry), ca: entry.ca ?? undefined };
}

/**
Reads the document with `parseNarInfo`, which is stricter than Nix. The result
is `undefined` when it refuses the document, and the fields are in the form
that `nix path-info` reports them.
*/
function parserFields(document: string): ParsedFields | undefined {
	try {
		const info = parseNarInfo(document);
		const inStore = (basename: string): string =>
			`${servedStoreDirectory}/${basename}`;

		return {
			narHash: `sha256-${info.narHash.digestBase64()}`,
			narSize: info.narSize,
			downloadSize: info.fileSize,
			references: sorted(info.references.map((basename) => inStore(basename))),
			deriver: info.deriver === undefined ? undefined : inStore(info.deriver),
			signatures: sorted(info.sigs),
			ca: info.ca
		};
	} catch (error) {
		if (
			error instanceof z.ZodError ||
			error instanceof MalformedNarInfoLineError
		) {
			return;
		}

		throw error;
	}
}

function compareStrings(left: string, right: string): number {
	if (left === right) {
		return 0;
	}

	return left < right ? -1 : 1;
}

// Nix keeps both of these as sets and prints them sorted, so both sides are
// sorted before they are compared and it is the members that are compared.
function sorted(values: readonly string[]): readonly string[] {
	return values.toSorted(compareStrings);
}

export interface ClientAnswer {
	readonly offer: OfferFields | undefined;
	/**
	The configured caches the client could not query.
	*/
	readonly unreachable: readonly UnreachableSubstituter[];
}

/**
Opens the directory as the client's only substituter and queries the fixture
path using the store URI parameters configured for both sides.
*/
export async function askClient(
	directory: string,
	parameters = ''
): Promise<ClientAnswer> {
	const { substituters, unreachable } = await openSubstituters(
		[`file://${directory}${parameters}`],
		{ storeDirectory: servedStoreDirectory }
	);
	const client = new SubstituterClient(substituters, {
		storeDirectory: servedStoreDirectory,
		substitute: true,
		// A malformed document must remain an error. With fallback enabled,
		// continuing past the error would incorrectly report an absence.
		fallback: false
	});
	const offers = await client.querySubstitutablePathInfos([fixtureStorePath]);
	const [offer] = offers;

	if (offer === undefined) {
		return { offer: undefined, unreachable };
	}

	return {
		offer: {
			// Nix reports a NAR hash in SRI form. Render the client's digest in the
			// same form before comparing it.
			narHash: `sha256-${offer.narHash.digestBase64()}`,
			narSize: offer.narSize,
			downloadSize: offer.downloadSize,
			references: sorted(offer.references),
			deriver: offer.deriver,
			signatures: sorted(offer.signatures)
		},
		unreachable
	};
}

interface ClientOutcome {
	readonly verdict: NarinfoVerdict;
	readonly offer: OfferFields | undefined;
	readonly error: unknown;
}

async function readAsClient(directory: string): Promise<ClientOutcome> {
	try {
		const { offer } = await askClient(directory);

		return {
			verdict: offer === undefined ? 'absent' : 'accepted',
			offer,
			error: undefined
		};
	} catch (error) {
		if (error instanceof SubstituterAnswerUnreadableError) {
			return { verdict: 'rejected', offer: undefined, error };
		}

		throw error;
	}
}

export async function readNarinfo(
	oracle: Oracle,
	fixture: NarinfoFixture
): Promise<NarinfoOutcome> {
	return withTemporaryDirectory(
		'cupboard-conformance-narinfo-',
		async (home) => {
			const environment = await isolatedEnvironment(home);
			const directory = path.join(home, 'cache');

			await mkdir(directory, { recursive: true });
			await writeFile(
				path.join(directory, 'nix-cache-info'),
				`StoreDir: ${servedStoreDirectory}\nWantMassQuery: 1\nPriority: 30\n`
			);

			const document = narinfoDocument(fixture);

			if (fixture.served !== false) {
				await writeFile(path.join(directory, fixtureNarinfoFile), document);
			}

			const shown = await oracle.run(
				pathInfoArguments(
					directory,
					fixtureStorePath,
					fixture.experimentalFeatures
				),
				{ env: environment }
			);
			const entry =
				shown.status === 0
					? oracleOffer(shown.stdout, fixtureStorePath)
					: undefined;
			const client = await readAsClient(directory);
			const oracleVerdict = oracleVerdictOf(shown.status, entry);
			const parsedOracle =
				shown.status === 0
					? oracleParsedFields(shown.stdout, fixtureStorePath)
					: undefined;

			return {
				oracle: oracleVerdict,
				client: client.verdict,
				oracleStderr: shown.stderr,
				clientError: client.error,
				parsed: {
					oracle: parsedOracle,
					parser: parserFields(document)
				},
				fields:
					entry === undefined || client.offer === undefined
						? undefined
						: { oracle: entry, client: client.offer }
			};
		}
	);
}

function oracleVerdictOf(
	status: number | null,
	entry: OfferFields | undefined
): NarinfoVerdict {
	if (status !== 0) {
		return 'rejected';
	}

	return entry === undefined ? 'absent' : 'accepted';
}

/**
Reports whether our client accepts a document rejected by the oracle. Our
client targets the stricter behaviour of Nix master, so rejecting an extra
document is allowed. Accepting a document rejected by the oracle is a
conformance failure because Nix would decline to fetch that path.
*/
export function looserThanOracle(outcome: NarinfoOutcome): readonly string[] {
	return outcome.oracle === 'rejected' && outcome.client !== 'rejected'
		? [`our client reported ${outcome.client}, but Nix rejected the document`]
		: [];
}

export class NarinfoNotComparedError extends Error {
	public readonly outcome: NarinfoOutcome;
	constructor(outcome: NarinfoOutcome) {
		super('only one client parsed fields from the document');
		this.outcome = outcome;
		this.name = 'NarinfoNotComparedError';
	}
}

export function comparedFields(outcome: NarinfoOutcome): {
	oracle: OfferFields;
	client: OfferFields;
} {
	if (outcome.fields === undefined) {
		throw new NarinfoNotComparedError(outcome);
	}

	return outcome.fields;
}

/**
The fields from the oracle and from `parseNarInfo`, for a property: the parser
either refuses the document or reports exactly the fields that Nix reports.
When the parser refuses a document, the result is the oracle's own fields, so a
refusal cannot fail the comparison. When the parser accepts a document that
Nix rejects, the oracle's fields are `undefined`, which fails it.
*/
export function parserAgainstOracle(outcome: NarinfoOutcome): {
	readonly parser: ParsedFields | undefined;
	readonly oracle: ParsedFields | undefined;
} {
	const { oracle, parser = oracle } = outcome.parsed;

	return { parser, oracle };
}

export class NarinfoRefusedByParserError extends Error {
	public readonly outcome: NarinfoOutcome;
	constructor(outcome: NarinfoOutcome) {
		super('parseNarInfo refused a document that it must read');
		this.outcome = outcome;
		this.name = 'NarinfoRefusedByParserError';
	}
}

/**
The fields from the oracle and from `parseNarInfo` for a document that the
parser must accept.
*/
export function parsedFields(outcome: NarinfoOutcome): {
	readonly parser: ParsedFields;
	readonly oracle: ParsedFields | undefined;
} {
	const { oracle, parser } = outcome.parsed;

	if (parser === undefined) {
		throw new NarinfoRefusedByParserError(outcome);
	}

	return { parser, oracle };
}
