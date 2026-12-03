import { isConsumerUpstream, substituterBaseUrl } from '@cupboard/nix';
import type { Derivation } from '@cupboard/nix-store/derivation';
import {
	type RootName,
	rootNameSchema,
	storePathSchema,
	type StorePathString
} from '@cupboard/nix-store/scalars';
import { byCodeUnit } from '@cupboard/nix-store/store-path';
import { canonicalHref } from '@cupboard/nix-store/url';
import { joinRoot, type PublishTarget } from '@cupboard/protocol/publish-plan';
import { mapWithConcurrency } from '@cupboard/shared/concurrency';
import { z } from 'zod';

import {
	ClosureCheckOverCapError,
	ClosureReferenceCycleError
} from './errors.ts';

// A re-run of only the closure-check job can use a newer checkout of the
// actions than the job that wrote the record, so a reader checks the version.
export const closureRecordVersion = 1;

const closureRootSchema = z.strictObject({
	name: rootNameSchema,
	targets: z.array(storePathSchema).min(1).readonly(),
	bestEffort: z.boolean()
});

// Document URLs are built by appending to an upstream's URL, so it must have
// no query or fragment. The check sends no credentials to upstreams, so a URL
// must not contain any.
const upstreamUrlSchema = z.url({ protocol: /^https?$/u }).refine((value) => {
	const url = new URL(value);

	return (
		url.search === '' &&
		url.hash === '' &&
		url.username === '' &&
		url.password === ''
	);
});

const localBuildSchema = z.strictObject({
	storePath: storePathSchema,
	buildInputs: z.array(storePathSchema).readonly()
});

/**
What the closure check needs to know about a run's roots. A job that has
evaluated the target manifest writes it from the evaluated derivations,
because the check job has no derivations of its own.

`roots` lists each root with the output paths of its targets. `uncheckedRoots`
lists the roots with a target whose output paths evaluation did not
determine. `localBuilds` lists the outputs of derivations that set
`allowSubstitutes = false`, each with the outputs that its derivation takes
from its input derivations. `sources` lists the paths that evaluation adds to
the store and that no derivation builds. `upstreams` lists the substituters
outside the tenant that the run's Nix configuration uses.
*/
export const closureRecordSchema = z.strictObject({
	version: z.literal(closureRecordVersion),
	roots: z.array(closureRootSchema).readonly(),
	uncheckedRoots: z.array(rootNameSchema).readonly(),
	localBuilds: z.array(localBuildSchema).readonly(),
	sources: z.array(storePathSchema).readonly(),
	upstreams: z.array(upstreamUrlSchema).readonly()
});
export type ClosureRecord = z.output<typeof closureRecordSchema>;
type LocalBuild = ClosureRecord['localBuilds'][number];

/**
The store operations that {@link buildClosureRecord} uses to read the
evaluated derivations.
*/
export interface DerivationGraphReader {
	resolveClosure(
		paths: readonly string[]
	): Promise<readonly { readonly storePath: StorePathString }[]>;
	readDerivation(path: string): Promise<Derivation>;
}

export interface ClosureRecordOptions {
	readonly targets: readonly PublishTarget[];
	readonly rootPrefix: string;
	readonly upstreams: readonly string[];
	readonly reader: DerivationGraphReader;
}

const derivationReadConcurrency = 16;

/**
The target paths of one root while the record is built. A root is unchecked
when evaluation did not determine the output paths of one of its targets.
*/
class RecordedRoot {
	readonly targets = new Set<StorePathString>();
	isBestEffort = true;
	isUnchecked = false;

	constructor(readonly name: RootName) {}

	add(
		target: PublishTarget,
		outputs: readonly (StorePathString | undefined)[]
	) {
		this.isBestEffort &&= target.bestEffort;

		if (outputs.includes(undefined)) {
			this.isUnchecked = true;
			return;
		}

		for (const output of outputs) {
			if (output !== undefined) {
				this.targets.add(output);
			}
		}
	}
}

/**
Builds the closure record for a manifest's targets. The caller expands
aggregate targets into their components first. Every target that has a
`rootDrvPath` contributes its derivation's closure to the classification of
local builds and sources.
*/
export async function buildClosureRecord(
	options: ClosureRecordOptions
): Promise<ClosureRecord> {
	const rootDerivations = options.targets
		.map((target) => target.rootDrvPath)
		.filter((drvPath) => drvPath !== undefined)
		.map((drvPath) => storePathSchema.parse(drvPath));
	const closure = await derivationClosure(
		[...new Set(rootDerivations)].toSorted(byCodeUnit),
		options.reader
	);
	const terms = await readDerivations(
		closure.filter((storePath) => storePath.endsWith('.drv')),
		options.reader
	);
	const roots = new Map<RootName, RecordedRoot>();

	for (const target of options.targets) {
		const name = rootNameSchema.parse(
			joinRoot(options.rootPrefix, target.rootSuffix)
		);
		const root = roots.get(name) ?? new RecordedRoot(name);
		const term =
			target.rootDrvPath === undefined
				? undefined
				: terms.get(storePathSchema.parse(target.rootDrvPath));

		roots.set(name, root);
		root.add(
			target,
			target.outputs.map((output) => term?.outputs.get(output))
		);
	}

	const sortedRoots = roots
		.values()
		.toArray()
		.toSorted((left, right) => byCodeUnit(left.name, right.name));

	return {
		version: closureRecordVersion,
		roots: sortedRoots
			.filter((root) => !root.isUnchecked)
			.map((root) => ({
				name: root.name,
				targets: [...root.targets].toSorted(byCodeUnit),
				bestEffort: root.isBestEffort
			})),
		uncheckedRoots: sortedRoots
			.filter((root) => root.isUnchecked)
			.map((root) => root.name),
		localBuilds: localBuilds(terms),
		sources: closure
			.filter((storePath) => !storePath.endsWith('.drv'))
			.toSorted(byCodeUnit),
		upstreams: [...options.upstreams]
	};
}

async function derivationClosure(
	derivations: readonly StorePathString[],
	reader: DerivationGraphReader
): Promise<readonly StorePathString[]> {
	if (derivations.length === 0) {
		return [];
	}

	const infos = await reader.resolveClosure(derivations);

	return infos.map((info) => info.storePath);
}

async function readDerivations(
	derivations: readonly StorePathString[],
	reader: DerivationGraphReader
): Promise<ReadonlyMap<StorePathString, Derivation>> {
	const parsed = await mapWithConcurrency(
		derivations,
		derivationReadConcurrency,
		async (derivationPath): Promise<[StorePathString, Derivation]> => [
			derivationPath,
			await reader.readDerivation(derivationPath)
		]
	);

	return new Map(parsed);
}

/**
Returns the outputs of the derivations that refuse substitution, each with
its build inputs. A derivation with a build input whose path is known only
after the build is left out: the check cannot walk that input, so it treats
the derivation's outputs like any other path.
*/
function localBuilds(
	terms: ReadonlyMap<StorePathString, Derivation>
): readonly LocalBuild[] {
	const builds = terms
		.values()
		.filter((term) => !term.allowsSubstitutes)
		.flatMap((term) => {
			const buildInputs = directBuildInputs(term, terms);

			if (buildInputs.includes(undefined)) {
				return [];
			}

			const resolved = [
				...new Set(buildInputs.filter((input) => input !== undefined))
			].toSorted(byCodeUnit);

			return term.outputs
				.values()
				.filter((storePath) => storePath !== undefined)
				.map((storePath) => ({ storePath, buildInputs: resolved }));
		})
		.toArray();

	return builds.toSorted((left, right) =>
		byCodeUnit(left.storePath, right.storePath)
	);
}

function directBuildInputs(
	term: Derivation,
	terms: ReadonlyMap<StorePathString, Derivation>
): readonly (StorePathString | undefined)[] {
	return term.inputDerivations
		.entries()
		.flatMap(([input, names]) =>
			names.map((name) => terms.get(input)?.outputs.get(name))
		)
		.toArray();
}

/**
Returns the substituters that a consumer outside the tenant can also use, as
{@link isConsumerUpstream} decides. Each URL appears once, without its
parameters or a trailing slash.
*/
export function upstreamSubstituters(
	substituters: readonly string[],
	tenantUrl: URL
): readonly string[] {
	const upstreams = substituters
		.filter((substituter) => isConsumerUpstream(substituter, tenantUrl))
		.map((substituter) => URL.parse(substituter))
		.filter((url) => url !== null)
		.map((url) => canonicalHref(substituterBaseUrl(url)));

	return [...new Set(upstreams)];
}

/**
Looks up a page of store paths in one cache. The answer has one entry for each
requested path, in request order: the path's references when the cache serves
it, or `undefined` when it does not.
*/
export type ReferenceLookup = (
	paths: readonly StorePathString[]
) => Promise<readonly (readonly StorePathString[] | undefined)[]>;

/**
One upstream substituter's answer for a page of store paths. `answers` has the
same form as a {@link ReferenceLookup} answer. `statuses` has one entry for
each requested path, in request order. The entry is the HTTP status of the
narinfo response when the substituter answered with a status other than 200 or
404 that the check counts as unserved, and `undefined` otherwise.
*/
export interface UpstreamPage {
	readonly answers: readonly (readonly StorePathString[] | undefined)[];
	readonly statuses: readonly (number | undefined)[];
}

export interface UpstreamLookup {
	readonly url: string;
	readonly lookup: (paths: readonly StorePathString[]) => Promise<UpstreamPage>;
}

/**
The caches that the check asks about each path, in order: the destination
cache first, then each upstream substituter for the paths that the caches
before it do not serve.
*/
export interface ClosureAvailability {
	readonly destination: ReferenceLookup;
	/**
	The other caches of the tenant that the run reads, such as the flake
	workflow's `read-caches`, as `consumerSubstituters` selects them.
	*/
	readonly readCaches?: readonly ReferenceLookup[];
	readonly upstreams: readonly UpstreamLookup[];
}

/**
The number of paths for which an upstream substituter answered the narinfo
request with `status`, and which the check therefore counted as not served by
that substituter.
*/
export interface UpstreamStatusCount {
	readonly upstream: string;
	readonly status: number;
	readonly paths: number;
}

/**
How the check accounted for one path of a closure. `local-build` and
`evaluation-source` are paths that no cache serves and that consumers produce
themselves: a derivation with `allowSubstitutes = false`, or a path that
evaluation adds to the store.
*/
export type ClosurePathState =
	| 'destination'
	| 'read-cache'
	| 'upstream'
	| 'local-build'
	| 'evaluation-source'
	| 'missing';

/**
A path that no cache serves and that consumers would have to build, with the
roots whose closures need it.
*/
export interface ClosureGap {
	readonly storePath: StorePathString;
	readonly roots: readonly RootName[];
}

export interface ClosureCheckReport {
	readonly checkedRoots: number;
	readonly uncheckedRoots: readonly RootName[];
	/**
	Best-effort roots with a target that no cache serves. Their targets failed,
	so the run left these roots as they were.
	*/
	readonly unpublishedRoots: readonly RootName[];
	readonly upstreamStatuses: readonly UpstreamStatusCount[];
	readonly paths: Readonly<Record<ClosurePathState, number>>;
	readonly gaps: readonly ClosureGap[];
}

/**
The most distinct paths that one check visits. A NixOS system closure has a
few thousand paths, and the build inputs of its local builds add the
toolchains that build them. A walk past this limit across all roots means
that the record or a cache is wrong, or that the targets belong in several
runs.
*/
export const maximumClosureCheckPaths = 250_000;

/**
Walks the closure of every recorded root and accounts for each path.

A path that the destination, a read cache of the tenant or an upstream
substituter serves contributes the references from that cache's narinfo. Nix
builds a local build from its build inputs, even when a cache serves the
output, when the local build is a root's target or a build input of another
local build that the consumer builds. The walk follows the build inputs of
those local builds and of every local build that no cache serves, and
attributes a served local build's build inputs only to the roots that need it
through a derivation goal. A path that no cache serves is a gap, with two
exceptions: a local build, which consumers build, and an evaluation source,
which consumers create when they evaluate the flake. When an unserved local
build is a target of best-effort roots alone, those roots failed, so the walk
follows its build inputs only after another path reaches it.

The walk does not model one fallback in Nix. When a consumer substitutes a
target and a local build in the target's closure has no substitute, Nix
realises the target's input derivations and then retries the substitution.
Nix builds every local build among those input derivations from its build
inputs, including one that a cache serves. The record has no build inputs for
derivations that allow substitution, so the walk sees such a local build only
as a runtime reference and does not require its build inputs.

The walk visits each path once. It asks the destination about every path,
and asks each read cache and then each upstream only about the paths that the
caches before it do not serve. The upstream lookups decide which narinfo
responses count as unserved, and the walk asks the next upstream about those
paths.
*/
export async function checkClosures(
	record: ClosureRecord,
	availability: ClosureAvailability,
	options: { readonly maxPaths?: number; readonly signal?: AbortSignal } = {}
): Promise<ClosureCheckReport> {
	const walk = new ClosureWalk(
		record,
		options.maxPaths ?? maximumClosureCheckPaths
	);

	for (let level = walk.nextLevel(); level.length > 0;) {
		options.signal?.throwIfAborted();
		const unserved = await walk.servedBy(level, availability);

		walk.accountUnserved(unserved);
		level = walk.nextLevel();
	}

	return walk.report();
}

/**
The state of one closure walk. It records each visited path with its state,
and the paths through which the walk reached it.
*/
class ClosureWalk {
	readonly #record: ClosureRecord;
	readonly #maxPaths: number;
	readonly #builds: ReadonlyMap<StorePathString, readonly StorePathString[]>;
	readonly #sources: ReadonlySet<StorePathString>;
	readonly #bestEffortRoots: ReadonlySet<RootName>;
	readonly #referenceParents: ParentMap = new Map();
	readonly #buildParents: ParentMap = new Map();
	readonly #rootsOfTarget = new Map<StorePathString, Set<RootName>>();
	readonly #states = new Map<StorePathString, ClosurePathState>();
	readonly #claimed = new Set<StorePathString>();
	/**
	The paths that some root's consumer reaches through a derivation goal: the
	roots' targets, and the build inputs of each local build that a consumer
	builds. Nix builds a local build that a cache serves only when it reaches
	the local build this way.
	*/
	readonly #goalPaths = new Set<StorePathString>();
	/**
	Unserved local builds that are targets of best-effort roots alone. Their
	roots failed, so the walk visits their build inputs only when another path
	reaches them.
	*/
	readonly #deferred = new Set<StorePathString>();
	readonly #upstreamStatuses = new Map<string, Map<number, number>>();
	#frontier: StorePathString[] = [];

	constructor(record: ClosureRecord, maxPaths: number) {
		this.#record = record;
		this.#maxPaths = maxPaths;
		this.#builds = localBuildInputs(record.localBuilds);
		this.#sources = new Set(record.sources);
		this.#bestEffortRoots = new Set(
			record.roots.filter((root) => root.bestEffort).map((root) => root.name)
		);

		for (const root of record.roots) {
			for (const storePath of root.targets) {
				const owners =
					this.#rootsOfTarget.get(storePath) ?? new Set<RootName>();
				owners.add(root.name);
				this.#rootsOfTarget.set(storePath, owners);
				this.#goalPaths.add(storePath);
				this.#visit(storePath);
			}
		}
	}

	#hasUnservedTarget(root: ClosureRecord['roots'][number]): boolean {
		return root.targets.some((target) => {
			const state = this.#states.get(target);

			return state === 'missing' || state === 'local-build';
		});
	}

	/**
	Visits the build inputs of a local build that a consumer builds. A local
	build among the inputs that a cache serves, and that the walk first reached
	as a reference, is built too, so its own build inputs are visited at once.
	*/
	#visitBuildInputs(storePath: StorePathString): void {
		const pending = [
			{ parent: storePath, inputs: this.#buildInputsOf(storePath) }
		];

		for (
			let frame = pending.at(-1);
			frame !== undefined;
			frame = pending.at(-1)
		) {
			const next = frame.inputs.next();

			if (next.done === true) {
				pending.pop();
				continue;
			}

			const input = next.value;
			const wasGoal = this.#goalPaths.has(input);

			this.#goalPaths.add(input);
			this.#visit(input, { parent: frame.parent, edges: this.#buildParents });

			if (!wasGoal && this.#isServed(input)) {
				pending.push({ parent: input, inputs: this.#buildInputsOf(input) });
			}
		}
	}

	#buildInputsOf(storePath: StorePathString): Iterator<StorePathString> {
		return (this.#builds.get(storePath) ?? []).values();
	}

	#isServed(storePath: StorePathString): boolean {
		const state = this.#states.get(storePath);

		return (
			state === 'destination' || state === 'read-cache' || state === 'upstream'
		);
	}

	#isBestEffortTargetAlone(storePath: StorePathString): boolean {
		const owners = this.#rootsOfTarget.get(storePath);
		const isReached =
			this.#referenceParents.has(storePath) ||
			this.#buildParents.has(storePath);

		if (owners === undefined || isReached) {
			return false;
		}

		return [...owners].every((name) => this.#bestEffortRoots.has(name));
	}

	#visit(
		storePath: StorePathString,
		edge?: { readonly parent: StorePathString; readonly edges: ParentMap }
	): void {
		if (edge !== undefined && storePath !== edge.parent) {
			const known = edge.edges.get(storePath) ?? new Set<StorePathString>();
			known.add(edge.parent);
			edge.edges.set(storePath, known);

			if (this.#deferred.delete(storePath)) {
				this.#visitBuildInputs(storePath);
			}
		}

		if (this.#claimed.has(storePath)) {
			return;
		}

		if (this.#claimed.size >= this.#maxPaths) {
			throw new ClosureCheckOverCapError(this.#maxPaths);
		}

		this.#claimed.add(storePath);
		this.#frontier.push(storePath);
	}

	async #servedByUpstream(
		paths: readonly StorePathString[],
		upstream: UpstreamLookup
	): Promise<readonly StorePathString[]> {
		if (paths.length === 0) {
			return paths;
		}

		const page = await upstream.lookup(paths);
		const counts =
			this.#upstreamStatuses.get(upstream.url) ?? new Map<number, number>();

		for (const status of page.statuses) {
			if (status !== undefined) {
				counts.set(status, (counts.get(status) ?? 0) + 1);
			}
		}

		this.#upstreamStatuses.set(upstream.url, counts);

		return this.#served(paths, page.answers, 'upstream');
	}

	async #servedByCache(
		paths: readonly StorePathString[],
		lookup: ReferenceLookup,
		state: 'destination' | 'read-cache'
	): Promise<readonly StorePathString[]> {
		if (paths.length === 0) {
			return paths;
		}

		return this.#served(paths, await lookup(paths), state);
	}

	#served(
		paths: readonly StorePathString[],
		answers: readonly (readonly StorePathString[] | undefined)[],
		state: 'destination' | 'read-cache' | 'upstream'
	): readonly StorePathString[] {
		const unserved: StorePathString[] = [];

		for (const [index, storePath] of paths.entries()) {
			const references = answers[index];

			if (references === undefined) {
				unserved.push(storePath);
				continue;
			}

			this.#states.set(storePath, state);
			for (const reference of references) {
				this.#visit(reference, {
					parent: storePath,
					edges: this.#referenceParents
				});
			}
			if (this.#goalPaths.has(storePath)) {
				this.#visitBuildInputs(storePath);
			}
		}

		return unserved;
	}

	nextLevel(): StorePathString[] {
		const level = this.#frontier;
		this.#frontier = [];

		return level;
	}

	/**
	Asks each cache in turn about the paths that the caches before it do not
	serve. Returns the paths that no cache serves.
	*/
	async servedBy(
		paths: readonly StorePathString[],
		availability: ClosureAvailability
	): Promise<readonly StorePathString[]> {
		let unserved = await this.#servedByCache(
			paths,
			availability.destination,
			'destination'
		);

		const readCaches = availability.readCaches ?? [];

		for (const readCache of readCaches) {
			unserved = await this.#servedByCache(unserved, readCache, 'read-cache');
		}

		for (const upstream of availability.upstreams) {
			unserved = await this.#servedByUpstream(unserved, upstream);
		}

		return unserved;
	}

	accountUnserved(paths: readonly StorePathString[]): void {
		for (const storePath of paths) {
			if (this.#builds.has(storePath)) {
				this.#states.set(storePath, 'local-build');

				if (this.#isBestEffortTargetAlone(storePath)) {
					this.#deferred.add(storePath);
					continue;
				}

				this.#visitBuildInputs(storePath);
				continue;
			}

			this.#states.set(
				storePath,
				this.#sources.has(storePath) ? 'evaluation-source' : 'missing'
			);
		}
	}

	report(): ClosureCheckReport {
		const unpublished = new Set(
			this.#record.roots
				.filter((root) => root.bestEffort && this.#hasUnservedTarget(root))
				.map((root) => root.name)
		);
		const attribution = new RootAttribution({
			referenceParents: this.#referenceParents,
			buildParents: this.#buildParents,
			rootsOfTarget: this.#rootsOfTarget,
			isServed: (storePath) => this.#isServed(storePath)
		});
		const gaps = this.#states
			.entries()
			.filter(([, state]) => state === 'missing')
			.map(([storePath]) => ({
				storePath,
				roots: [...attribution.rootsNeeding(storePath)]
					.filter((name) => !unpublished.has(name))
					.toSorted(byCodeUnit)
			}))
			.filter((gap) => gap.roots.length > 0)
			.toArray()
			.toSorted((left, right) => byCodeUnit(left.storePath, right.storePath));
		const counts: Record<ClosurePathState, number> = {
			destination: 0,
			'read-cache': 0,
			upstream: 0,
			'local-build': 0,
			'evaluation-source': 0,
			missing: 0
		};

		for (const state of this.#states.values()) {
			counts[state] += 1;
		}

		return {
			checkedRoots: this.#record.roots.length,
			uncheckedRoots: [...this.#record.uncheckedRoots],
			unpublishedRoots: [...unpublished].toSorted(byCodeUnit),
			upstreamStatuses: this.#upstreamStatuses
				.entries()
				.flatMap(([upstream, counts]) =>
					counts
						.entries()
						.map(([status, paths]) => ({ upstream, status, paths }))
				)
				.toArray()
				.toSorted(
					(left, right) =>
						byCodeUnit(left.upstream, right.upstream) ||
						left.status - right.status
				),
			paths: counts,
			gaps
		};
	}
}

/**
The build inputs of each local build's output. Two fixed-output derivations
with `allowSubstitutes = false` can produce one output path from different
build inputs. The record does not say which of them a root reaches, so the walk
deliberately requires the build inputs of both. A gap in one derivation's
inputs can then be attributed to a root whose consumers build the other.
*/
function localBuildInputs(
	builds: readonly LocalBuild[]
): ReadonlyMap<StorePathString, readonly StorePathString[]> {
	const inputs = Map.groupBy(builds, (build) => build.storePath);

	return new Map(
		inputs
			.entries()
			.map(([storePath, entries]): [StorePathString, StorePathString[]] => [
				storePath,
				[...new Set(entries.flatMap((entry) => entry.buildInputs))].toSorted(
					byCodeUnit
				)
			])
	);
}

/**
For each path that the walk visited, the paths through which it reached the
path along one kind of edge.
*/
type ParentMap = Map<StorePathString, Set<StorePathString>>;

/**
The roots that need one path. `needing` lists every root whose consumers
need the path. `viaGoal` lists the roots whose consumers need it through a
derivation goal: as a target, or as a build input of a local build that they
build. Only `viaGoal` passes along the build inputs of a served local build.
*/
interface RootSets {
	readonly needing: ReadonlySet<RootName>;
	readonly viaGoal: ReadonlySet<RootName>;
}

interface AttributionGraph {
	readonly referenceParents: ReadonlyMap<
		StorePathString,
		ReadonlySet<StorePathString>
	>;
	readonly buildParents: ReadonlyMap<
		StorePathString,
		ReadonlySet<StorePathString>
	>;
	readonly rootsOfTarget: ReadonlyMap<StorePathString, ReadonlySet<RootName>>;
	readonly isServed: (storePath: StorePathString) => boolean;
}

const noRoots: ReadonlySet<RootName> = new Set();

/**
A parent of a path, with the kind of edge through which the walk reached the
path from it.
*/
interface ParentEdge {
	readonly storePath: StorePathString;
	readonly kind: 'reference' | 'build';
}

/**
The paths whose parents attribution is resolving, from a gap upwards. Each
entry keeps the number of build-input edges between it and the gap.
*/
class ResolutionPath {
	readonly #positions = new Map<StorePathString, number>();
	readonly #entries: {
		readonly storePath: StorePathString;
		readonly buildEdges: number;
	}[] = [];

	push(edge: ParentEdge): void {
		const below = this.#entries.at(-1)?.buildEdges ?? 0;

		this.#positions.set(edge.storePath, this.#entries.length);
		this.#entries.push({
			storePath: edge.storePath,
			buildEdges: below + (edge.kind === 'build' ? 1 : 0)
		});
	}

	pop(): void {
		const entry = this.#entries.pop();

		if (entry !== undefined) {
			this.#positions.delete(entry.storePath);
		}
	}

	/**
	Returns the kind of cycle that `parent` closes with the path: `reference`
	when every edge of the cycle is a reference, `mixed` when one is a
	build-input edge, and `undefined` when `parent` is not on the path.
	*/
	cycleTo(parent: ParentEdge): 'reference' | 'mixed' | undefined {
		const position = this.#positions.get(parent.storePath);
		const top = this.#entries.at(-1);

		if (position === undefined || top === undefined) {
			return undefined;
		}

		const atParent = this.#entries[position]?.buildEdges ?? 0;
		const closing = parent.kind === 'build' ? 1 : 0;

		return top.buildEdges - atParent + closing === 0 ? 'reference' : 'mixed';
	}
}

/**
Decides which roots need each path, from the edges that the walk followed.

A reference passes on every root that needs the path that references it. A
build input of a local build that no cache serves is needed by every root
that needs the local build, because those consumers all build it. A build
input of a local build that a cache serves is needed only by the roots that
need the local build through a derivation goal. The others substitute it.

Each path's sets are computed once, after its parents'. A valid store has no
reference cycle between distinct paths, so a cycle of references among the
ancestors of a gap means that a cache served a wrong narinfo. A cycle with a
build-input edge can come from merging the build inputs of two derivations
that produce one path. Attribution leaves out the edge that closes such a
cycle, so the path at the start of that edge does not take roots from it.
*/
class RootAttribution {
	readonly #graph: AttributionGraph;
	readonly #sets = new Map<StorePathString, RootSets>();

	constructor(graph: AttributionGraph) {
		this.#graph = graph;
	}

	#parentsOf(storePath: StorePathString): readonly ParentEdge[] {
		return [
			...[...(this.#graph.referenceParents.get(storePath) ?? [])].map(
				(parent): ParentEdge => ({ storePath: parent, kind: 'reference' })
			),
			...[...(this.#graph.buildParents.get(storePath) ?? [])].map(
				(parent): ParentEdge => ({ storePath: parent, kind: 'build' })
			)
		];
	}

	#resolve(start: StorePathString): RootSets {
		const path = new ResolutionPath();
		const pending: {
			readonly edge: ParentEdge;
			readonly isExpanded: boolean;
		}[] = [
			{ edge: { storePath: start, kind: 'reference' }, isExpanded: false }
		];

		for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
			const { storePath } = next.edge;

			if (this.#sets.has(storePath)) {
				continue;
			}

			if (next.isExpanded) {
				this.#sets.set(storePath, this.#compute(storePath));
				path.pop();
				continue;
			}

			path.push(next.edge);
			pending.push({ edge: next.edge, isExpanded: true });

			for (const parent of this.#parentsOf(storePath)) {
				const cycle = path.cycleTo(parent);

				if (cycle === 'reference') {
					throw new ClosureReferenceCycleError(parent.storePath);
				}

				if (cycle === undefined && !this.#sets.has(parent.storePath)) {
					pending.push({ edge: parent, isExpanded: false });
				}
			}
		}

		return this.#sets.get(start) ?? { needing: noRoots, viaGoal: noRoots };
	}

	#compute(storePath: StorePathString): RootSets {
		const own = this.#graph.rootsOfTarget.get(storePath) ?? noRoots;
		const fromBuilds = [...(this.#graph.buildParents.get(storePath) ?? [])].map(
			(parent) => {
				const sets = this.#setsOf(parent);

				return this.#graph.isServed(parent) ? sets.viaGoal : sets.needing;
			}
		);
		const fromReferences = [
			...(this.#graph.referenceParents.get(storePath) ?? [])
		].map((parent) => this.#setsOf(parent).needing);

		return {
			needing: union([own, ...fromBuilds, ...fromReferences]),
			viaGoal: union([own, ...fromBuilds])
		};
	}

	#setsOf(storePath: StorePathString): RootSets {
		return this.#sets.get(storePath) ?? { needing: noRoots, viaGoal: noRoots };
	}

	rootsNeeding(storePath: StorePathString): ReadonlySet<RootName> {
		return this.#resolve(storePath).needing;
	}
}

/**
The union of `sets`. When only one set is not empty, the union is that set, so
a path that inherits its roots from one parent shares the parent's set.
*/
function union(sets: readonly ReadonlySet<RootName>[]): ReadonlySet<RootName> {
	const nonEmpty = sets.filter((set) => set.size > 0);
	const [only] = nonEmpty;

	if (only === undefined) {
		return noRoots;
	}

	if (nonEmpty.length === 1) {
		return only;
	}

	return new Set(nonEmpty.flatMap((set) => [...set]));
}
