import type { Derivation } from '@cupboard/nix-store/derivation';
import type {
	StorePathBasename,
	StorePathString
} from '@cupboard/nix-store/scalars';
import { byCodeUnit, StorePath } from '@cupboard/nix-store/store-path';
import { mapWithConcurrency } from '@cupboard/shared/concurrency';

import {
	defaultDerivationReadConcurrency,
	defaultRealisationWalkCap,
	RealisationWalkOverCapError,
	UndeclaredOutputError
} from './realisation-partition.ts';

export interface DependencyOutput {
	readonly storePath: StorePathString;
	readonly requiredBy: readonly StorePathString[];
}

export interface DependencyOutputOptions {
	readonly readDerivation: (path: StorePathString) => Promise<Derivation>;
	readonly signal?: AbortSignal;
	readonly maxPaths?: number;
}

/**
The version of the rule in {@link dependencyGraph} that decides which outputs
are the build inputs of an output. A client sends it with every set of build
inputs that it records. A change to the rule must raise it, so a cache can
tell which of its paths have build inputs from the new rule.
*/
export const buildInputsAlgorithmVersion = 1;

/**
The dependency outputs of a set of root derivations, and the direct build
inputs of the roots' outputs and of each dependency output.
*/
export interface DependencyGraph {
	readonly dependencyOutputs: readonly DependencyOutput[];
	/**
	The direct build inputs of each output whose path is known before it is
	built, each list in code-unit order. The map lists every output after its
	build inputs, so a client that records them in this order records a path's
	inputs before the path. The build inputs of an input-addressed output
	are the outputs that its derivation requests from its input derivations,
	when their paths are known before they are built; its input sources are
	not build inputs. A fixed-output derivation's outputs have none. The
	outputs of a floating content-addressed or impure derivation, and of a
	derivation that depends on one, have no known path and no entry.
	*/
	readonly buildInputs: ReadonlyMap<
		StorePathString,
		readonly StorePathString[]
	>;
}

/**
The local builds that consumers of a set of derivations build themselves. A
local build is an output of a derivation that sets `allowSubstitutes = false`.
A consumer builds it from its build inputs even when a cache serves it, so it
needs every one of those build inputs.
*/
export interface LocalBuildGraph {
	/**
	The direct build inputs of each local build that the walk entered, in
	code-unit order: the outputs that its derivation takes from its input
	derivations.
	*/
	readonly buildInputs: ReadonlyMap<
		StorePathString,
		readonly StorePathString[]
	>;
	/**
	The local builds in `buildInputs`.
	*/
	readonly localBuilds: ReadonlySet<StorePathString>;
	/**
	The derivation of each local build that the walk entered, mapped to its
	input derivations that refuse substitution too.
	*/
	readonly localInputs: ReadonlyMap<
		StorePathString,
		readonly StorePathString[]
	>;
	/**
	The derivations of local builds that the walk left out: a build input has a
	path that is known only after that input is built, or the build's own
	output has such a path and the store has not realised it.
	*/
	readonly unresolved: ReadonlySet<StorePathString>;
}

export interface LocalBuildGraphOptions extends DependencyOutputOptions {
	/**
	Returns the realised output paths of a derivation, such as
	`Nix.queryDerivationOutputPaths`. The walk uses it for a local build whose
	own outputs have paths that are known only after the build, and keys the
	build's inputs by those paths. Every output of a derivation has the same
	build inputs. Without this option, such a build is unresolved.
	*/
	readonly realisedOutputs?: (
		derivation: StorePathString
	) => Promise<readonly StorePathString[]>;
}

/**
Required derivation outputs, including build-only inputs, grouped by target.
*/
export async function dependencyOutputs(
	roots: readonly StorePathString[],
	options: DependencyOutputOptions
): Promise<readonly DependencyOutput[]> {
	const graph = await dependencyGraph(roots, options);

	return graph.dependencyOutputs;
}

/**
Walks the derivations of `roots` and their input derivations. Returns the
outputs that the roots require, each with the roots that require it, and
the direct build inputs of every output of a root and of every required
output.
*/
export async function dependencyGraph(
	roots: readonly StorePathString[],
	options: DependencyOutputOptions
): Promise<DependencyGraph> {
	const graph = new Map<StorePathString, Derivation>();
	const scheduled = new Set(roots);
	const outputs = new Map<StorePathString, Set<StorePathString>>();
	let pending = [...scheduled];
	const maximum = options.maxPaths ?? defaultRealisationWalkCap;
	if (scheduled.size > maximum) {
		throw new RealisationWalkOverCapError(maximum);
	}

	while (pending.length > 0) {
		options.signal?.throwIfAborted();
		const level = pending;
		pending = [];
		const parsed = await mapWithConcurrency(
			level,
			defaultDerivationReadConcurrency,
			async (path) => ({ path, term: await options.readDerivation(path) })
		);
		for (const { path, term } of parsed) {
			graph.set(path, term);
			for (const input of term.inputDerivations.keys()) {
				if (scheduled.has(input)) {
					continue;
				}
				if (scheduled.size >= maximum) {
					throw new RealisationWalkOverCapError(maximum);
				}
				scheduled.add(input);
				pending.push(input);
			}
		}
	}

	const incoming = new Map<StorePathString, number>();
	const owners = new Map<StorePathString, Set<StorePathString>>(
		[...new Set(roots)].map((root) => [root, new Set([root])])
	);
	for (const term of graph.values()) {
		for (const input of term.inputDerivations.keys()) {
			incoming.set(input, (incoming.get(input) ?? 0) + 1);
		}
	}
	const ready = graph
		.keys()
		.filter((path) => !incoming.has(path))
		.toArray();
	let next = 0;
	while (next < ready.length) {
		options.signal?.throwIfAborted();
		const path = ready[next];
		next += 1;
		const term = path === undefined ? undefined : graph.get(path);
		if (path === undefined || term === undefined) {
			continue;
		}
		const requiredBy = owners.get(path) ?? new Set<StorePathString>();
		for (const [input, names] of term.inputDerivations) {
			const derivation = graph.get(input);
			if (derivation === undefined) {
				continue;
			}
			for (const name of names) {
				if (!derivation.outputs.has(name)) {
					throw new UndeclaredOutputError(input, name);
				}
				const output = derivation.outputs.get(name);
				if (output === undefined) {
					continue;
				}
				if (!outputs.has(output) && outputs.size >= maximum) {
					throw new RealisationWalkOverCapError(maximum);
				}
				const outputOwners = outputs.get(output) ?? new Set<StorePathString>();
				for (const root of requiredBy) {
					outputOwners.add(root);
				}
				outputs.set(output, outputOwners);
			}
			const inputOwners = owners.get(input) ?? new Set<StorePathString>();
			for (const root of requiredBy) {
				inputOwners.add(root);
			}
			owners.set(input, inputOwners);
			const remaining = (incoming.get(input) ?? 1) - 1;
			incoming.set(input, remaining);
			if (remaining === 0) {
				ready.push(input);
			}
		}
	}
	if (ready.length !== graph.size) {
		throw new DependencyGraphCycleError();
	}

	const dependencies = [...outputs]
		.toSorted(([left], [right]) => byCodeUnit(left, right))
		.map(([storePath, owners]) => ({
			storePath,
			requiredBy: [...owners].toSorted(byCodeUnit)
		}));
	const rootSet = new Set(roots);
	const required = new Set(outputs.keys());
	const buildInputs = new Map<StorePathString, readonly StorePathString[]>();

	// `ready` lists each derivation after every derivation that depends on it,
	// so its reverse lists inputs first.
	for (const path of ready.toReversed()) {
		const term = graph.get(path);

		if (term === undefined) {
			continue;
		}

		const isRoot = rootSet.has(path);
		const keyed = term.outputs
			.values()
			.filter(
				(output): output is StorePathString =>
					output !== undefined && (isRoot || required.has(output))
			)
			.toArray();

		if (keyed.length === 0) {
			continue;
		}

		const inputs = term.isSandboxed ? directBuildInputs(term, graph) : [];

		for (const output of keyed) {
			buildInputs.set(output, inputs);
		}
	}

	return { dependencyOutputs: dependencies, buildInputs };
}

/**
Walks the derivations of `roots` that refuse substitution and, through their
input derivations, every local build that a consumer of the roots builds. It
reads only those derivations and their direct input derivations, so a root's
substitutable dependencies cost one read each and their own inputs none.

When a local build has a build input whose path is known only after that
input is built, the walk leaves the build out, as the closure check does, and
records it in `unresolved`, so a caller can tell that it did not check the
build's inputs. Cupboard serves no realisations, so a consumer cannot
substitute such an input from it, even when the runner's store has realised
the input.
*/
export async function localBuildGraph(
	roots: readonly StorePathString[],
	options: LocalBuildGraphOptions
): Promise<LocalBuildGraph> {
	const maximum = options.maxPaths ?? defaultRealisationWalkCap;
	const terms = new Map<StorePathString, Promise<Derivation>>();
	const read = (path: StorePathString): Promise<Derivation> => {
		const known = terms.get(path);

		if (known !== undefined) {
			return known;
		}

		if (terms.size >= maximum) {
			throw new RealisationWalkOverCapError(maximum);
		}

		const term = options.readDerivation(path);
		terms.set(path, term);

		return term;
	};
	const buildInputs = new Map<StorePathString, readonly StorePathString[]>();
	const localBuilds = new Set<StorePathString>();
	const localInputs = new Map<StorePathString, readonly StorePathString[]>();
	const unresolved = new Set<StorePathString>();
	const entered = new Set(roots);
	let pending = [...entered];

	while (pending.length > 0) {
		options.signal?.throwIfAborted();
		const level = pending;
		pending = [];
		const walked = await mapWithConcurrency(
			level,
			defaultDerivationReadConcurrency,
			async (path) =>
				localBuildStep(path, await read(path), read, options.realisedOutputs)
		);

		for (const [index, step] of walked.entries()) {
			const derivation = level[index];

			if (step === undefined || derivation === undefined) {
				continue;
			}

			if (step === 'unresolved') {
				unresolved.add(derivation);
				continue;
			}

			if (!step.isResolved) {
				unresolved.add(derivation);
			}

			localInputs.set(derivation, step.localInputs);

			for (const output of step.outputs) {
				buildInputs.set(output, step.inputs);
				localBuilds.add(output);
			}

			for (const input of step.localInputs) {
				if (entered.has(input)) {
					continue;
				}

				entered.add(input);
				pending.push(input);
			}
		}
	}

	return { buildInputs, localBuilds, localInputs, unresolved };
}

/**
Whether `derivation`, or a local build that a consumer of it builds, is in
`graph.unresolved`. The walk did not check the build inputs of such a build.
*/
export function hasUnresolvedLocalBuild(
	derivation: StorePathString,
	graph: LocalBuildGraph
): boolean {
	const visited = new Set([derivation]);
	const pending = [derivation];

	for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
		if (graph.unresolved.has(next)) {
			return true;
		}

		const inputs = graph.localInputs.get(next) ?? [];

		for (const input of inputs) {
			if (visited.has(input)) {
				continue;
			}

			visited.add(input);
			pending.push(input);
		}
	}

	return false;
}

/**
One local build of {@link localBuildGraph}: its outputs, its build inputs and
the input derivations that are local builds too. A derivation that allows
substitution gives `undefined`, and one with a build input whose path is
unknown gives `unresolved`.
*/
async function localBuildStep(
	derivation: StorePathString,
	term: Derivation,
	read: (path: StorePathString) => Promise<Derivation>,
	realisedOutputs:
		| ((derivation: StorePathString) => Promise<readonly StorePathString[]>)
		| undefined
): Promise<
	| 'unresolved'
	| undefined
	| {
			readonly outputs: readonly StorePathString[];
			readonly inputs: readonly StorePathString[];
			readonly localInputs: readonly StorePathString[];
			readonly isResolved: boolean;
	  }
> {
	if (term.allowsSubstitutes) {
		return undefined;
	}

	const inputs = new Set<StorePathString>();
	const localInputs: StorePathString[] = [];

	for (const [input, names] of term.inputDerivations) {
		const inputTerm = await read(input);

		for (const name of names) {
			const output = inputTerm.outputs.get(name);

			if (output === undefined) {
				return 'unresolved';
			}

			inputs.add(output);
		}

		if (!inputTerm.allowsSubstitutes) {
			localInputs.push(input);
		}
	}

	const known = term.outputs
		.values()
		.filter((output) => output !== undefined)
		.toArray();
	const outputs =
		realisedOutputs === undefined || known.length === term.outputs.size
			? known
			: await realisedOutputs(derivation);

	return {
		outputs,
		inputs: [...inputs].toSorted(byCodeUnit),
		localInputs,
		isResolved:
			outputs.length > 0 &&
			(realisedOutputs !== undefined || known.length === term.outputs.size)
	};
}

/**
Returns the build inputs that a consumer needs to build `storePath` when it is
one of `graph`'s local builds, and nothing otherwise, each input once. A
build input that is itself a local build is not returned: the consumer builds
it too, so the walk continues into its build inputs. `walked` records the
local builds that the walk has entered. A caller that passes the same set to
several calls enters each local build once.
*/
export function* consumerBuildInputs(
	storePath: StorePathString,
	graph: LocalBuildGraph,
	walked = new Set<StorePathString>()
): Generator<StorePathString> {
	if (!graph.localBuilds.has(storePath) || walked.has(storePath)) {
		return;
	}

	walked.add(storePath);
	const pending = [storePath];
	const returned = new Set<StorePathString>();

	for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
		const inputs = graph.buildInputs.get(next) ?? [];

		for (const input of inputs) {
			if (!graph.localBuilds.has(input)) {
				if (!returned.has(input)) {
					returned.add(input);
					yield input;
				}

				continue;
			}

			if (walked.has(input)) {
				continue;
			}

			walked.add(input);
			pending.push(input);
		}
	}
}

/**
Returns `buildInputs` in the same order with each build input as a store path
basename, the form in which a client sends build inputs to a cache.
*/
export function buildInputBasenames(
	buildInputs: DependencyGraph['buildInputs']
): ReadonlyMap<StorePathString, readonly StorePathBasename[]> {
	return new Map(
		buildInputs
			.entries()
			.map(([output, inputs]) => [
				output,
				inputs.map((input) => StorePath.basename(input))
			])
	);
}

function directBuildInputs(
	term: Derivation,
	graph: ReadonlyMap<StorePathString, Derivation>
): readonly StorePathString[] {
	const inputs = new Set<StorePathString>();

	for (const [input, names] of term.inputDerivations) {
		const derivation = graph.get(input);

		for (const name of names) {
			const output = derivation?.outputs.get(name);

			if (output !== undefined) {
				inputs.add(output);
			}
		}
	}

	return [...inputs].toSorted(byCodeUnit);
}

class DependencyGraphCycleError extends Error {
	constructor() {
		super('Required dependency derivations contain a cycle');
		this.name = 'DependencyGraphCycleError';
	}
}
