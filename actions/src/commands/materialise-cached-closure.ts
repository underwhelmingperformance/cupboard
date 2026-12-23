import {
	type NixDaemonSession,
	type NixValidPathInfo,
	withReadAuthentication
} from '@cupboard/nix';
import {
	CachedClosureIdentityMismatchError,
	CachedClosureLocalStoreRequiredError,
	type CachedClosureOffer,
	CachedClosureReader,
	type CachedClosureReference,
	CachedClosureReferenceUnavailableError,
	type CachedClosureSource,
	CachedClosureSourceUnavailableError,
	requireSourceUrl
} from '@cupboard/nix/cache-metadata';
import type { StorePathString } from '@cupboard/nix-store/scalars';
import { byCodeUnit } from '@cupboard/nix-store/store-path';
import { retryingFetcher } from '@cupboard/shared/retry';

import { copyNixPaths, type NixCopyOptions } from '../nix-copy.ts';
export type {
	CachedClosureReference,
	CachedClosureSource
} from '@cupboard/nix/cache-metadata';
export {
	CachedClosureIdentityMismatchError,
	CachedClosureLocalStoreRequiredError,
	CachedClosureMetadataBudgetError,
	CachedClosureMetadataTooLargeError,
	CachedClosureMetadataUnavailableError,
	CachedClosureReferenceUnavailableError,
	CachedClosureSourceChangedError,
	CachedClosureSourceInvalidError,
	CachedClosureSourceUnavailableError
} from '@cupboard/nix/cache-metadata';

export type LocalStoreUri = 'daemon' | 'local';

interface CachedClosureOptions {
	readonly sources: readonly CachedClosureSource[];
	readonly signal?: AbortSignal;
	readonly fetch?: typeof fetch;
}

export interface MaterialiseCachedClosureOptions extends CachedClosureOptions {
	readonly store: string;
	readonly localStore: LocalStoreUri;
	readonly nix: Pick<
		NixDaemonSession,
		'addTempRoot' | 'buildPathsWithResults' | 'resolveClosure'
	> &
		Partial<Pick<NixDaemonSession, 'queryValidPaths'>>;
	readonly localNix?: Pick<
		NixDaemonSession,
		'addTempRoot' | 'buildPathsWithResults'
	>;
	readonly runCopy?: (
		options: NixCopyOptions,
		signal?: AbortSignal
	) => Promise<void>;
	readonly onReferenced: (
		source: URL,
		paths: readonly CachedClosureReference[]
	) => void;
}

function haveSameReferences(
	left: readonly StorePathString[],
	right: readonly StorePathString[]
): boolean {
	return (
		[...new Set(left)].toSorted(byCodeUnit).join('\n') ===
		[...new Set(right)].toSorted(byCodeUnit).join('\n')
	);
}

function hasSameIdentity(
	info: NixValidPathInfo,
	offer: CachedClosureOffer
): boolean {
	return (
		info.narHash.toString() === offer.narHash.toString() &&
		haveSameReferences(info.references, offer.references)
	);
}

async function substituteReferences(
	references: readonly StorePathString[],
	nix: Pick<NixDaemonSession, 'addTempRoot' | 'buildPathsWithResults'>
): Promise<void> {
	if (references.length === 0) {
		return;
	}

	for (const reference of references) {
		await nix.addTempRoot(reference);
	}

	const results = await nix.buildPathsWithResults(references);
	const byPath = new Map(results.map((result) => [result.target, result]));

	for (const reference of references) {
		const outcome = byPath.get(reference)?.outcome;

		if (
			outcome?.kind === 'substituted' ||
			outcome?.kind === 'already-valid' ||
			outcome?.kind === 'resolves-to-already-valid'
		) {
			continue;
		}

		throw new CachedClosureReferenceUnavailableError(
			reference,
			outcome === undefined
				? 'Nix returned no result'
				: 'message' in outcome
					? outcome.message
					: `Nix reported ${outcome.kind}`
		);
	}
}

async function copyReferences(
	references: readonly StorePathString[],
	options: MaterialiseCachedClosureOptions
): Promise<void> {
	if (references.length === 0 || options.store === '') {
		return;
	}

	for (const reference of references) {
		await options.nix.addTempRoot(reference);
	}

	await (options.runCopy ?? copyNixPaths)(
		{ paths: references, from: options.localStore, to: options.store },
		options.signal
	);
}

interface ResolvedPath {
	readonly source: CachedClosureSource;
	readonly storePath: StorePathString;
	readonly offer: CachedClosureOffer;
}

async function readCachedClosure(
	options: CachedClosureOptions,
	order: 'source-first' | 'destination-first'
) {
	interface PendingPath {
		readonly storePath: StorePathString;
		readonly source: CachedClosureSource;
		readonly target: boolean;
	}
	interface ReadAttempt {
		readonly entry: PendingPath;
		readonly index: number;
		readonly sources: readonly CachedClosureSource[];
		readonly sourceIndex: number;
	}
	const readers = new Map<CachedClosureSource, CachedClosureReader>();
	const known = new Map<StorePathString, ResolvedPath>();
	const missing: StorePathString[] = [];
	const seen = new Set<StorePathString>();
	let pending: PendingPath[] = [];
	const enqueue = (entry: PendingPath): void => {
		if (seen.has(entry.storePath)) {
			return;
		}
		seen.add(entry.storePath);
		pending.push(entry);
	};

	for (const source of options.sources) {
		requireSourceUrl(source.url);
		for (const storePath of source.paths) {
			enqueue({ source, storePath, target: true });
		}
	}

	while (pending.length > 0) {
		options.signal?.throwIfAborted();
		const batch = pending;
		pending = [];
		const resolved: (ResolvedPath | undefined)[] = Array.from({
			length: batch.length
		});
		let attempts: ReadAttempt[] = batch.map((entry, index) => ({
			entry,
			index,
			sources:
				order === 'destination-first'
					? options.sources
					: entry.target
						? [entry.source]
						: [
								entry.source,
								...options.sources.filter((source) => source !== entry.source)
							],
			sourceIndex: 0
		}));
		while (attempts.length > 0) {
			const groups = new Map<CachedClosureSource, ReadAttempt[]>();
			for (const attempt of attempts) {
				const source = attempt.sources[attempt.sourceIndex];
				if (source === undefined) {
					continue;
				}
				const entries = groups.get(source) ?? [];
				entries.push(attempt);
				groups.set(source, entries);
			}
			attempts = [];
			for (const [source, entries] of groups) {
				let reader = readers.get(source);
				if (reader === undefined) {
					const fetcher = retryingFetcher(
						withReadAuthentication(options.fetch ?? fetch, {
							tenantUrl: source.url
						}),
						'replay-safe',
						{ trustedOrigin: source.url.origin }
					);
					reader = new CachedClosureReader(source, fetcher, {
						signal: options.signal
					});
					readers.set(source, reader);
				}
				const offers = await reader.offers(
					entries.map((attempt) => attempt.entry.storePath)
				);
				for (const [index, attempt] of entries.entries()) {
					const offer = offers[index];
					if (offer !== undefined) {
						resolved[attempt.index] = {
							source,
							storePath: attempt.entry.storePath,
							offer
						};
						continue;
					}
					if (attempt.sourceIndex + 1 < attempt.sources.length) {
						attempts.push({ ...attempt, sourceIndex: attempt.sourceIndex + 1 });
						continue;
					}
					if (attempt.entry.target) {
						throw new CachedClosureSourceUnavailableError(
							attempt.entry.storePath,
							source.url,
							404
						);
					}
				}
			}
		}
		for (const [index, entry] of resolved.entries()) {
			if (entry === undefined) {
				const requested = batch[index];
				if (requested !== undefined) {
					missing.push(requested.storePath);
				}
				continue;
			}
			known.set(entry.storePath, entry);
			for (const storePath of entry.offer.references) {
				enqueue({ source: entry.source, storePath, target: false });
			}
		}
	}

	return { known, missing };
}

function reportReferences(
	paths: Iterable<ResolvedPath>,
	onReferenced: MaterialiseCachedClosureOptions['onReferenced']
): void {
	const grouped = Map.groupBy(paths, (entry) => entry.source);
	for (const [source, entries] of grouped) {
		onReferenced(
			source.url,
			entries.map(({ storePath, offer }) => ({
				storePath,
				narinfo: offer.narinfo
			}))
		);
	}
}

/**
Capture the target metadata that determines which runtime references to
publish. A target may already be in the destination by the time we read it.
*/
export async function cachedRuntimeReferences(options: {
	readonly destination: CachedClosureSource;
	readonly reference: CachedClosureSource;
	readonly fetch?: typeof fetch;
	readonly signal?: AbortSignal;
	readonly onReferenced: MaterialiseCachedClosureOptions['onReferenced'];
}): Promise<void> {
	const { destination, reference, onReferenced, ...rest } = options;
	const { known } = await readCachedClosure(
		{ ...rest, sources: [destination, reference] },
		'destination-first'
	);
	const targets = new Set(reference.paths);
	reportReferences(
		known
			.values()
			.filter(
				(entry) => entry.source === reference || targets.has(entry.storePath)
			),
		onReferenced
	);
}

/**
The caller keeps the session and temporary roots live through publication.
*/
export async function materialiseCachedClosure(
	options: MaterialiseCachedClosureOptions
): Promise<readonly StorePathString[]> {
	const { known, missing } = await readCachedClosure(options, 'source-first');
	const paths: StorePathString[] = [];
	if (missing.length > 0) {
		for (const storePath of missing) {
			await options.nix.addTempRoot(storePath);
		}
		const valid =
			options.nix.queryValidPaths === undefined
				? new Set<StorePathString>()
				: new Set(await options.nix.queryValidPaths(missing));
		const needed = missing.filter((storePath) => !valid.has(storePath));
		if (needed.length > 0) {
			const local = options.store === '' ? options.nix : options.localNix;
			if (local === undefined) {
				throw new CachedClosureLocalStoreRequiredError();
			}
			await substituteReferences(needed, local);
			await copyReferences(needed, options);
		}
		const infos = await options.nix.resolveClosure(missing);
		const present = new Set(infos.map((info) => info.storePath));
		for (const storePath of missing) {
			if (!present.has(storePath)) {
				throw new CachedClosureReferenceUnavailableError(
					storePath,
					'the selected store did not return the realised path'
				);
			}
		}
		for (const info of infos) {
			const cached = known.get(info.storePath);
			if (cached !== undefined) {
				if (!hasSameIdentity(info, cached.offer)) {
					throw new CachedClosureIdentityMismatchError(
						info.storePath,
						cached.source.url
					);
				}
				continue;
			}
			paths.push(info.storePath);
		}
	}
	reportReferences(known.values(), options.onReferenced);
	return [...new Set(paths)].toSorted(byCodeUnit);
}
