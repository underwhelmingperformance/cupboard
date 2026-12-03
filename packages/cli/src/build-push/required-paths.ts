import { consumerBuildInputs, type LocalBuildGraph } from '@cupboard/nix';
import type { StorePathString } from '@cupboard/nix-store/scalars';
import { mapWithConcurrency } from '@cupboard/shared/concurrency';

/**
The paths of a publication from which {@link publishRequiredPaths} starts.
*/
export interface RequiredPathStart {
	/**
	The paths that the publication uploaded.
	*/
	readonly uploaded: readonly StorePathString[];
	/**
	The targets that the publication published, whether it uploaded them or
	the destination already had them.
	*/
	readonly targets: readonly StorePathString[];
	/**
	The local builds of the targets' derivations.
	*/
	readonly graph: LocalBuildGraph;
	/**
	The paths that the publication published.
	*/
	readonly published: ReadonlySet<StorePathString>;
	/**
	The published paths whose copy in the destination differs from the local
	copy, because the destination kept its own copy. Consumers fetch the
	destination's copy, so the walk reads its references from the destination.
	*/
	readonly diverged: ReadonlySet<StorePathString>;
}

/**
The store, cache and publication operations of {@link publishRequiredPaths}.
*/
export interface RequiredPathSources {
	/**
	The runtime references of a path in the local store.
	*/
	readonly references: (
		storePath: StorePathString
	) => Promise<readonly StorePathString[]>;
	/**
	The runtime references of the destination's copy of each path, from its
	narinfo. The map has an entry only for each path whose narinfo the
	destination returned.
	*/
	readonly destinationReferences: (
		paths: readonly StorePathString[]
	) => Promise<ReadonlyMap<StorePathString, readonly StorePathString[]>>;
	/**
	The paths that the substituters selected by `consumerSubstituters` serve,
	each with the runtime references that the substituter reports.
	*/
	readonly upstreamServed: (
		paths: readonly StorePathString[]
	) => Promise<ReadonlyMap<StorePathString, readonly StorePathString[]>>;
	readonly validPaths: (
		paths: readonly StorePathString[]
	) => Promise<ReadonlySet<StorePathString>>;
	/**
	Publishes paths from the local store to the destination. A path that the
	destination already has is published without an upload. Returns the paths
	whose copy in the destination differs from the local copy, because the
	destination kept its own copy.
	*/
	readonly publish: (
		paths: readonly StorePathString[]
	) => Promise<ReadonlySet<StorePathString>>;
}

export interface RequiredPaths {
	/**
	The paths that the function published, in the order in which it found
	them.
	*/
	readonly published: readonly StorePathString[];
	/**
	The required paths that a substituter serves, which the function left
	there.
	*/
	readonly upstream: readonly StorePathString[];
	/**
	The required paths that the destination has and the local store does not,
	when no substituter selected by `consumerSubstituters` serves them. The
	function follows the references of the destination's copy.
	*/
	readonly inDestination: readonly StorePathString[];
	/**
	The required paths that no substituter serves and that neither the
	destination nor the local store has, so the function could not publish
	them.
	*/
	readonly unavailable: readonly StorePathString[];
	/**
	The published paths whose destination copy differs from the local copy
	and whose narinfo the destination did not return. The function read the
	references of the local copy of each one that the local store has.
	*/
	readonly undescribed: readonly StorePathString[];
}

const referenceConcurrency = 8;

/**
Publishes the paths that consumers of a publication need when no cache that
they can use serves them. A consumer needs the runtime closure of every path
that it fetches. It builds a target that is a local build, so it needs the
target's build inputs, and those of each local build among them,
recursively. It fetches every other published path, including a local build
among the intermediates, so it needs no build inputs of that path.

A path in the destination or on an upstream cache does not show that its
references are there too. An earlier run can fail after it uploads a path and
before it uploads the path's references, and an upstream cache can lack a
reference or delete it. The function therefore reads the runtime references
of every published path that the local store has, of every path that it
publishes, and of every required path that an upstream serves. For an upstream
path, it uses the references that the substituter reports. When the
destination copy of a published path differs from the local copy, the
function uses the references of the destination's copy, which consumers
fetch. This applies whether the publication or the function published the
path. When the destination returns no narinfo for such a path, the function
reads the local references and lists the path in `undescribed`. A required
path that the local store lacks is looked up in the destination before the
function reports it as unavailable. The walk follows only references,
starting from the published paths and the build inputs of the local-build
targets, so it stays within their runtime closure. It reads the references of
each path at most once.
*/
export async function publishRequiredPaths(
	start: RequiredPathStart,
	sources: RequiredPathSources
): Promise<RequiredPaths> {
	const seen = new Set([...start.published, ...start.uploaded]);
	const local = new Set(
		seen.size === 0 ? [] : await sources.validPaths([...seen])
	);
	const walked = new Set<StorePathString>();
	const publishedPaths: StorePathString[] = [];
	const upstream: StorePathString[] = [];
	const inDestination: StorePathString[] = [];
	const unavailable: StorePathString[] = [];
	const undescribed: StorePathString[] = [];
	const destinationFirst = async (
		paths: readonly StorePathString[],
		diverged: ReadonlySet<StorePathString>,
		isLocal: (storePath: StorePathString) => boolean
	): Promise<{
		readonly frontier: readonly StorePathString[];
		readonly offered: readonly StorePathString[];
	}> => {
		const differing = paths.filter((storePath) => diverged.has(storePath));
		const copies =
			differing.length === 0
				? new Map<StorePathString, readonly StorePathString[]>()
				: await sources.destinationReferences(differing);
		const frontier: StorePathString[] = [];
		const offered: StorePathString[] = [];

		for (const storePath of paths) {
			const references = copies.get(storePath);

			if (references !== undefined) {
				for (const reference of references) {
					if (reference !== storePath) {
						offered.push(reference);
					}
				}

				continue;
			}

			if (diverged.has(storePath)) {
				undescribed.push(storePath);
			}

			if (isLocal(storePath)) {
				frontier.push(storePath);
			}
		}

		return { frontier, offered };
	};
	const first = await destinationFirst([...seen], start.diverged, (storePath) =>
		local.has(storePath)
	);
	let frontier = first.frontier;
	const consider = (
		candidates: StorePathString[],
		storePath: StorePathString
	): void => {
		if (seen.has(storePath)) {
			return;
		}

		seen.add(storePath);
		candidates.push(storePath);
	};
	let candidates: StorePathString[] = [];

	for (const target of start.targets) {
		const inputs = consumerBuildInputs(target, start.graph, walked);

		for (const input of inputs) {
			consider(candidates, input);
		}
	}

	let offered: readonly StorePathString[] = first.offered;

	for (;;) {
		const references = await mapWithConcurrency(
			frontier,
			referenceConcurrency,
			(storePath) => sources.references(storePath)
		);

		for (const [index, storePath] of frontier.entries()) {
			const pathReferences = references[index] ?? [];

			for (const reference of pathReferences) {
				if (reference !== storePath) {
					consider(candidates, reference);
				}
			}
		}

		for (const reference of offered) {
			consider(candidates, reference);
		}

		if (candidates.length === 0) {
			break;
		}

		const served = await sources.upstreamServed(candidates);
		const unserved = candidates.filter((candidate) => !served.has(candidate));
		const valid =
			unserved.length === 0
				? new Set<StorePathString>()
				: await sources.validPaths(unserved);
		const nextOffered: StorePathString[] = [];

		for (const candidate of candidates) {
			const servedReferences = served.get(candidate);

			if (servedReferences === undefined) {
				continue;
			}

			upstream.push(candidate);

			for (const reference of servedReferences) {
				if (reference !== candidate) {
					nextOffered.push(reference);
				}
			}
		}

		const missing = unserved.filter((candidate) => !valid.has(candidate));
		const held =
			missing.length === 0
				? new Map<StorePathString, readonly StorePathString[]>()
				: await sources.destinationReferences(missing);

		for (const candidate of missing) {
			const heldReferences = held.get(candidate);

			if (heldReferences === undefined) {
				unavailable.push(candidate);
				continue;
			}

			inDestination.push(candidate);

			for (const reference of heldReferences) {
				if (reference !== candidate) {
					nextOffered.push(reference);
				}
			}
		}

		const publishable = unserved.filter((candidate) => valid.has(candidate));

		candidates = [];
		offered = nextOffered;
		frontier = [];

		if (publishable.length === 0) {
			continue;
		}

		const conceded = await sources.publish(publishable);
		const next = await destinationFirst(publishable, conceded, () => true);

		frontier = next.frontier;
		offered = [...offered, ...next.offered];

		for (const storePath of publishable) {
			publishedPaths.push(storePath);
		}
	}

	return {
		published: publishedPaths,
		upstream,
		inDestination,
		unavailable,
		undescribed
	};
}
