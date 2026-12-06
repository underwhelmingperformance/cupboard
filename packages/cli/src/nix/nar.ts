import { createHash } from 'node:crypto';
import {
	closeSync,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readlinkSync,
	readSync
} from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import pathModule from 'node:path';
import { setImmediate } from 'node:timers/promises';

import {
	discoverNixArchiveSettings,
	type NixArchiveSettings
} from '@cupboard/nix';
import type { NixSha256Hash } from '@cupboard/nix-store/hash';
import { toNixSha256 } from '@cupboard/nix-store/hash';
import { withIterableCleanup } from '@cupboard/shared/cleanup';

import { ByteAccumulator, byteStream } from '../io/byte-stream.ts';

import type { NarSource } from './nar-source.ts';

export {
	InvalidNixSha256HashError,
	InvalidSha256DigestLengthError
} from '@cupboard/nix-store/errors';
export {
	NixSha256Hash,
	toNixBase32,
	toNixSha256
} from '@cupboard/nix-store/hash';

const textEncoder = new TextEncoder();

export abstract class NarError extends Error {}

export interface NarDigest {
	readonly narHash: NixSha256Hash;
	readonly narSize: number;
}

export class UnsupportedNarPathTypeError extends NarError {
	public readonly path: string;
	constructor(path: string) {
		super(`Unsupported file type in NAR path: ${path}`);
		this.path = path;
		this.name = 'UnsupportedNarPathTypeError';
	}
}

export class InvalidNarStringLengthError extends NarError {
	public readonly length: number;
	constructor(length: number) {
		super(`Invalid NAR string length: ${String(length)}`);
		this.length = length;
		this.name = 'InvalidNarStringLengthError';
	}
}

export class NarFileShrankError extends NarError {
	public readonly path: string;
	public readonly expected: number;
	public readonly actual: number;
	constructor(path: string, expected: number, actual: number) {
		super(
			`File shrank while building NAR for ${path}: expected ${String(expected)} bytes, read ${String(actual)}`
		);
		this.path = path;
		this.expected = expected;
		this.actual = actual;
		this.name = 'NarFileShrankError';
	}
}

export class NarFilenameCollisionError extends NarError {
	public readonly firstPath: string;
	public readonly secondPath: string;
	constructor(firstPath: string, secondPath: string) {
		super(`NAR filename collision between ${firstPath} and ${secondPath}`);
		this.firstPath = firstPath;
		this.secondPath = secondPath;
		this.name = 'NarFilenameCollisionError';
	}
}

const caseHackSuffix = '~nix~case~hack~';

const pieceSize = 1024 * 1024;

const fileChunkSize = 64 * 1024;

// Reading a tree of small files asynchronously costs one thread-pool round
// trip for each file system call, and that latency, not the bytes, decides how
// fast the NAR is produced. `lstat`, `readdir` and `readlink` are therefore
// synchronous, and files up to this size are opened, measured and read
// synchronously on one descriptor. Each call blocks the event loop until the
// kernel returns, which is short only when the file is in the page cache.
const syncReadMaxBytes = fileChunkSize;

// The serialiser lets the event loop run after this many nodes or this many
// bytes of NAR, whichever comes first, so that reads from a cold page cache
// cannot stall other uploads for long.
const nodesBetweenTurns = 64;

const bytesBetweenTurns = pieceSize;

/**
The NAR of a path on the local filesystem. Opening it at an offset walks the
tree's metadata to find the node that contains the offset, without reading
the contents of the files before it.
*/
export class NarArchive implements AsyncIterable<Uint8Array>, NarSource {
	readonly #settings: NixArchiveSettings;
	public readonly path: string;
	constructor(
		path: string,
		settings: NixArchiveSettings = discoverNixArchiveSettings()
	) {
		this.path = path;
		this.#settings = settings;
	}

	[Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
		return narFromPath(this.path, { offset: 0, settings: this.#settings })[
			Symbol.asyncIterator
		]();
	}

	open(offset: number): AsyncIterable<Uint8Array> {
		return narFromPath(this.path, { offset, settings: this.#settings });
	}

	stream(): ReadableStream<Uint8Array> {
		return byteStream(
			narFromPath(this.path, { offset: 0, settings: this.#settings })
		);
	}

	hash(): Promise<NarDigest> {
		return hashNar(this.path, this.#settings);
	}
}

/**
Serialises the tree at `path` as a NAR and yields its bytes from `offset`.
*/
export async function* narFromPath(
	path: string,
	options: {
		readonly offset?: number;
		readonly settings?: NixArchiveSettings;
	} = {}
): AsyncIterable<Uint8Array> {
	const offset = options.offset ?? 0;
	const settings = options.settings ?? discoverNixArchiveSettings();
	const writer = new NarWriter(offset);
	const turns = new EventLoopTurns();
	const directories: OpenDirectory[] = [];
	let next: NarPath | undefined = new NarPath(Buffer.from(path));

	writer.string('nix-archive-1');

	for (;;) {
		if (next !== undefined) {
			yield* narNode(writer, next, directories, settings);
			await turns.afterNode(writer.written);
		}

		const directory = directories.at(-1);

		if (directory === undefined) {
			break;
		}

		next = directory.nextEntry(writer);

		if (next !== undefined) {
			continue;
		}

		directories.pop();
		closeNode(writer, directories);
	}

	yield* writer.finish();
}

export async function hashNar(
	path: string,
	settings: NixArchiveSettings = discoverNixArchiveSettings()
): Promise<NarDigest> {
	const hash = createHash('sha256');
	let size = 0;
	const nar = narFromPath(path, { offset: 0, settings });

	for await (const chunk of nar) {
		hash.update(chunk);
		size += chunk.byteLength;
	}

	return {
		narHash: toNixSha256(hash.digest()),
		narSize: size
	};
}

class EventLoopTurns {
	private nodes = 0;

	private bytesAtLastTurn = 0;

	async afterNode(bytesWritten: number): Promise<void> {
		this.nodes += 1;

		if (
			this.nodes < nodesBetweenTurns &&
			bytesWritten - this.bytesAtLastTurn < bytesBetweenTurns
		) {
			return;
		}

		this.nodes = 0;
		this.bytesAtLastTurn = bytesWritten;
		await setImmediate();
	}
}

class NarPath {
	public readonly bytes: Buffer;
	constructor(bytes: Buffer) {
		this.bytes = bytes;
	}

	child(name: Buffer): NarPath {
		return new NarPath(
			Buffer.concat([this.bytes, Buffer.from(pathModule.sep), name])
		);
	}

	toString(): string {
		return this.bytes.toString();
	}
}

interface NarDirectoryEntry {
	readonly archiveName: Buffer;
	readonly fileName: Buffer;
}

/**
A directory whose entries are being written, in archive filename order.
*/
class OpenDirectory {
	private index = 0;
	readonly #path: NarPath;
	readonly #entries: readonly NarDirectoryEntry[];

	constructor(path: NarPath, entries: readonly NarDirectoryEntry[]) {
		this.#path = path;
		this.#entries = entries;
	}

	/**
	Writes the start of the next entry and returns the path of its node, or
	returns `undefined` once every entry has been written.
	*/
	nextEntry(writer: NarWriter): NarPath | undefined {
		const entry = this.#entries[this.index];

		if (entry === undefined) {
			return undefined;
		}

		this.index += 1;

		writer.strings('entry', '(', 'name');
		writer.bytes(entry.archiveName);
		writer.string('node');

		return this.#path.child(entry.fileName);
	}
}

function directoryEntries(
	directory: NarPath,
	settings: NixArchiveSettings
): readonly NarDirectoryEntry[] {
	const entries = readdirSync(directory.bytes, { encoding: 'buffer' })
		.map((fileName): NarDirectoryEntry => {
			const marker = settings.useCaseHack
				? fileName.indexOf(caseHackSuffix)
				: -1;

			return {
				archiveName: marker === -1 ? fileName : fileName.subarray(0, marker),
				fileName
			};
		})
		.toSorted(
			(left, right) =>
				Buffer.compare(left.archiveName, right.archiveName) ||
				Buffer.compare(left.fileName, right.fileName)
		);

	for (const [index, entry] of entries.entries()) {
		const previous = entries[index - 1];

		if (previous?.archiveName.equals(entry.archiveName)) {
			throw new NarFilenameCollisionError(
				directory.child(previous.fileName).toString(),
				directory.child(entry.fileName).toString()
			);
		}
	}

	return entries;
}

// Writes one node. For a directory, this writes only the node's type and
// pushes the directory onto `directories`; `narFromPath` writes its entries.
async function* narNode(
	writer: NarWriter,
	path: NarPath,
	directories: OpenDirectory[],
	settings: NixArchiveSettings
): AsyncIterable<Uint8Array> {
	const stats = lstatSync(path.bytes);

	if (!stats.isDirectory() && !stats.isFile() && !stats.isSymbolicLink()) {
		throw new UnsupportedNarPathTypeError(path.toString());
	}

	writer.string('(');

	if (stats.isDirectory()) {
		writer.strings('type', 'directory');

		directories.push(new OpenDirectory(path, directoryEntries(path, settings)));

		return;
	}

	if (stats.isSymbolicLink()) {
		writer.strings('type', 'symlink', 'target');
		writer.bytes(readlinkSync(path.bytes, { encoding: 'buffer' }));
		closeNode(writer, directories);
		yield* writer.complete();
		return;
	}

	writer.strings('type', 'regular');

	if ((stats.mode & 0o111) !== 0) {
		writer.strings('executable', '');
	}

	writer.string('contents');

	if (writer.skips(stats.size + 8 + paddingLength(stats.size))) {
		writer.length(stats.size);
		writer.skip(stats.size);
		writer.padding(stats.size);
		closeNode(writer, directories);
		yield* writer.complete();
		return;
	}

	const contents =
		stats.size <= syncReadMaxBytes ? readSmallFile(path) : undefined;

	if (contents === undefined) {
		yield* narLargeFile(writer, path);
	} else {
		writer.bytes(contents);
	}

	closeNode(writer, directories);
	yield* writer.complete();
}

// Closes a node, and then the directory entry that contains it, if any.
function closeNode(
	writer: NarWriter,
	directories: readonly OpenDirectory[]
): void {
	writer.string(')');

	if (directories.length > 0) {
		writer.string(')');
	}
}

// Returns `undefined` when the opened file is larger than `syncReadMaxBytes`.
function readSmallFile(path: NarPath): Buffer | undefined {
	// One descriptor for the size and the bytes, so `fstat` measures the file
	// that is read even if the path is replaced on disk.
	const descriptor = openSync(path.bytes, 'r');

	try {
		const { size } = fstatSync(descriptor);

		if (size > syncReadMaxBytes) {
			return undefined;
		}

		const contents = Buffer.allocUnsafe(size);

		for (let position = 0; position < size;) {
			const bytesRead = readSync(
				descriptor,
				contents,
				position,
				size - position,
				position
			);

			if (bytesRead === 0) {
				throw new NarFileShrankError(path.toString(), size, position);
			}

			position += bytesRead;
		}

		return contents;
	} finally {
		closeSync(descriptor);
	}
}

async function* narLargeFile(
	writer: NarWriter,
	path: NarPath
): AsyncIterable<Uint8Array> {
	// One handle for the size and the bytes, as in `readSmallFile`.
	const file = await open(path.bytes, 'r');

	yield* withIterableCleanup(narFileContents(writer, file, path), () =>
		file.close()
	);
}

async function* narFileContents(
	writer: NarWriter,
	file: FileHandle,
	path: NarPath
): AsyncIterable<Uint8Array> {
	const { size } = await file.stat();
	const buffer = Buffer.allocUnsafe(Math.min(fileChunkSize, size));

	writer.length(size);

	for (let position = writer.skip(size); position < size;) {
		const { bytesRead } = await file.read(
			buffer,
			0,
			Math.min(buffer.byteLength, size - position),
			position
		);

		if (bytesRead === 0) {
			throw new NarFileShrankError(path.toString(), size, position);
		}

		position += bytesRead;
		writer.raw(buffer.subarray(0, bytesRead));
		yield* writer.complete();
	}

	writer.padding(size);
}

// Copies the NAR's bytes into pieces of `pieceSize` bytes, so a consumer
// receives one 1 MiB piece in place of many short length prefixes, strings and
// paddings. The bytes before `start` are counted and discarded.
class NarWriter {
	private readonly pieces = new ByteAccumulator(pieceSize);

	private position = 0;
	readonly #start: number;

	constructor(start: number) {
		this.#start = start;
	}

	/**
	The NAR offset after the bytes written so far.
	*/
	get written(): number {
		return this.position;
	}

	/**
	Whether the next `length` bytes are all before the start.
	*/
	skips(length: number): boolean {
		return this.position + length <= this.#start;
	}

	/**
	Counts up to `length` of the next bytes without writing them, as far as
	the start, and returns how many it counted.
	*/
	skip(length: number): number {
		const skipped = Math.max(0, Math.min(length, this.#start - this.position));
		this.position += skipped;

		return skipped;
	}

	// Writes the length, the bytes and the padding of a NAR byte string.
	bytes(value: Uint8Array): void {
		this.length(value.byteLength);
		this.raw(value);
		this.padding(value.byteLength);
	}

	string(value: string): void {
		this.bytes(textEncoder.encode(value));
	}

	strings(...values: readonly string[]): void {
		for (const value of values) {
			this.string(value);
		}
	}

	length(length: number): void {
		this.raw(createLengthPrefix(length));
	}

	padding(length: number): void {
		this.raw(zeroPadding.subarray(0, paddingLength(length)));
	}

	raw(bytes: Uint8Array): void {
		const skipped = this.skip(bytes.byteLength);

		this.position += bytes.byteLength - skipped;
		this.pieces.write(skipped === 0 ? bytes : bytes.subarray(skipped));
	}

	complete(): Iterable<Uint8Array> {
		return this.pieces.takeComplete();
	}

	finish(): Iterable<Uint8Array> {
		return this.pieces.takeAll();
	}
}

const zeroPadding = new Uint8Array(8);

function createLengthPrefix(length: number): Uint8Array {
	if (!Number.isSafeInteger(length) || length < 0) {
		throw new InvalidNarStringLengthError(length);
	}

	const prefix = Buffer.alloc(8);
	prefix.writeBigUInt64LE(BigInt(length));

	return prefix;
}

function paddingLength(length: number): number {
	return (8 - (length % 8)) % 8;
}
