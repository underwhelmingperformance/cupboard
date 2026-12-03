import type { LocalBuildGraph } from '@cupboard/nix';
import {
	storePathSchema,
	type StorePathString
} from '@cupboard/nix-store/scalars';
import { describe, expect, it } from 'vitest';

import {
	publishRequiredPaths,
	type RequiredPathSources
} from './required-paths.ts';

const path = (digit: string, name: string): StorePathString =>
	storePathSchema.parse(`/nix/store/${digit.repeat(32)}-${name}`);

const check = path('a', 'check');
const tool = path('b', 'tool');
const input = path('c', 'input');
const toolInput = path('d', 'tool-input');
const library = path('f', 'library');
const libraryData = path('g', 'library-data');

interface Store {
	readonly references?: ReadonlyMap<
		StorePathString,
		readonly StorePathString[]
	>;
	/**
	The paths that an upstream serves. The upstream reports each with its
	entry in `references`.
	*/
	readonly upstream?: readonly StorePathString[];
	/**
	The paths in the local store, besides the uploaded paths.
	*/
	readonly valid?: readonly StorePathString[];
	/**
	The references of the destination's copy of each path that it describes.
	*/
	readonly destination?: ReadonlyMap<
		StorePathString,
		readonly StorePathString[]
	>;
	/**
	The paths whose destination copy differs from the local copy when the walk
	publishes them.
	*/
	readonly conceded?: readonly StorePathString[];
}

interface Publication {
	readonly uploaded: readonly StorePathString[];
	readonly targets?: readonly StorePathString[];
	readonly graph?: LocalBuildGraph;
	readonly published?: readonly StorePathString[];
	readonly diverged?: readonly StorePathString[];
}

interface Recorded {
	readonly result: Awaited<ReturnType<typeof publishRequiredPaths>>;
	readonly pushes: readonly (readonly StorePathString[])[];
}

const noLocalBuilds: LocalBuildGraph = {
	buildInputs: new Map(),
	localBuilds: new Set(),
	localInputs: new Map(),
	unresolved: new Set()
};

async function run(publication: Publication, store: Store): Promise<Recorded> {
	const pushes: StorePathString[][] = [];
	const upstream = new Set(store.upstream);
	const conceded = new Set(store.conceded);
	const valid = new Set([...(store.valid ?? []), ...publication.uploaded]);
	const referencesOf = (storePath: StorePathString) =>
		store.references?.get(storePath) ?? [];
	const sources: RequiredPathSources = {
		references: (storePath) => Promise.resolve(referencesOf(storePath)),
		destinationReferences: (paths) =>
			Promise.resolve(
				new Map(
					paths.flatMap((candidate) => {
						const references = store.destination?.get(candidate);

						return references === undefined ? [] : [[candidate, references]];
					})
				)
			),
		upstreamServed: (paths) =>
			Promise.resolve(
				new Map(
					paths
						.filter((candidate) => upstream.has(candidate))
						.map((candidate) => [candidate, referencesOf(candidate)])
				)
			),
		validPaths: (paths) =>
			Promise.resolve(
				new Set(paths.filter((candidate) => valid.has(candidate)))
			),
		publish: (paths) => {
			pushes.push([...paths]);

			return Promise.resolve(
				new Set(paths.filter((candidate) => conceded.has(candidate)))
			);
		}
	};
	const result = await publishRequiredPaths(
		{
			uploaded: publication.uploaded,
			targets: publication.targets ?? [],
			graph: publication.graph ?? noLocalBuilds,
			published: new Set(publication.published ?? publication.uploaded),
			diverged: new Set(publication.diverged)
		},
		sources
	);

	return { result, pushes };
}

const localCheck: LocalBuildGraph = {
	buildInputs: new Map([[check, [input]]]),
	localBuilds: new Set([check]),
	localInputs: new Map(),
	unresolved: new Set()
};

describe('publishRequiredPaths', () => {
	it.each([
		{
			name: 'served by a substituter that consumers can use',
			store: { upstream: [input], valid: [input] },
			expected: {
				result: {
					published: [],
					upstream: [input],
					unavailable: [],
					undescribed: [],
					inDestination: []
				},
				pushes: []
			}
		},
		{
			name: 'valid in the store and in no cache',
			store: { valid: [input] },
			expected: {
				result: {
					published: [input],
					upstream: [],
					unavailable: [],
					undescribed: [],
					inDestination: []
				},
				pushes: [[input]]
			}
		},
		{
			name: 'missing from the store and from every cache',
			store: {},
			expected: {
				result: {
					published: [],
					upstream: [],
					unavailable: [input],
					undescribed: [],
					inDestination: []
				},
				pushes: []
			}
		}
	])(
		'publishes a build input of a local-build target when it is $name',
		async ({ store, expected }) => {
			expect(
				await run(
					{ uploaded: [check], targets: [check], graph: localCheck },
					store
				)
			).toStrictEqual(expected);
		}
	);

	it('publishes a build input of a local-build target that the destination already had', async () => {
		expect(
			await run(
				{
					uploaded: [],
					targets: [check],
					graph: localCheck,
					published: [check]
				},
				{ valid: [input] }
			)
		).toStrictEqual({
			result: {
				published: [input],
				upstream: [],
				unavailable: [],
				undescribed: [],
				inDestination: []
			},
			pushes: [[input]]
		});
	});

	it("follows the references of the destination's copy of a published path that diverged", async () => {
		expect(
			await run(
				{ uploaded: [], published: [check], diverged: [check] },
				{
					references: new Map([[check, [library]]]),
					destination: new Map([[check, [libraryData]]]),
					valid: [check, library, libraryData]
				}
			)
		).toStrictEqual({
			result: {
				published: [libraryData],
				upstream: [],
				unavailable: [],
				undescribed: [],
				inDestination: []
			},
			pushes: [[libraryData]]
		});
	});

	it("follows the references of the destination's copy of a path that it publishes and the destination kept", async () => {
		expect(
			await run(
				{ uploaded: [check] },
				{
					references: new Map([
						[check, [library]],
						[library, [input]]
					]),
					destination: new Map([[library, [libraryData]]]),
					conceded: [library],
					valid: [library, input, libraryData]
				}
			)
		).toStrictEqual({
			result: {
				published: [library, libraryData],
				upstream: [],
				unavailable: [],
				undescribed: [],
				inDestination: []
			},
			pushes: [[library], [libraryData]]
		});
	});

	it("reports a reference of the destination's copy that the destination has and the local store lacks as in the destination", async () => {
		expect(
			await run(
				{ uploaded: [check] },
				{
					references: new Map([[check, [library]]]),
					destination: new Map([
						[library, [libraryData]],
						[libraryData, []]
					]),
					conceded: [library],
					valid: [library]
				}
			)
		).toStrictEqual({
			result: {
				published: [library],
				upstream: [],
				inDestination: [libraryData],
				unavailable: [],
				undescribed: []
			},
			pushes: [[library]]
		});
	});

	it('follows the local references of a diverged path whose narinfo the destination does not return, and lists it', async () => {
		expect(
			await run(
				{ uploaded: [], published: [check], diverged: [check] },
				{
					references: new Map([[check, [library]]]),
					valid: [check, library]
				}
			)
		).toStrictEqual({
			result: {
				published: [library],
				upstream: [],
				unavailable: [],
				undescribed: [check],
				inDestination: []
			},
			pushes: [[library]]
		});
	});

	it('reads the references of a published build input only once', async () => {
		const reads: StorePathString[] = [];
		const result = await publishRequiredPaths(
			{
				uploaded: [check],
				targets: [check],
				graph: localCheck,
				published: new Set([check]),
				diverged: new Set()
			},
			{
				references: (storePath) => {
					reads.push(storePath);

					return Promise.resolve([]);
				},
				destinationReferences: () => Promise.resolve(new Map()),
				upstreamServed: () => Promise.resolve(new Map()),
				validPaths: (paths) =>
					Promise.resolve(
						new Set(
							paths.filter(
								(candidate) => candidate === check || candidate === input
							)
						)
					),
				publish: () => Promise.resolve(new Set())
			}
		);

		expect({ result, reads }).toStrictEqual({
			result: {
				published: [input],
				upstream: [],
				unavailable: [],
				undescribed: [],
				inDestination: []
			},
			reads: [check, input]
		});
	});

	it('leaves out a build input that the run already published', async () => {
		expect(
			await run(
				{
					uploaded: [check],
					targets: [check],
					graph: localCheck,
					published: [check, input]
				},
				{ valid: [input] }
			)
		).toStrictEqual({
			result: {
				published: [],
				upstream: [],
				unavailable: [],
				undescribed: [],
				inDestination: []
			},
			pushes: []
		});
	});

	it('leaves out the build inputs of an uploaded local build that is not a target', async () => {
		expect(
			await run({ uploaded: [check], graph: localCheck }, { valid: [input] })
		).toStrictEqual({
			result: {
				published: [],
				upstream: [],
				unavailable: [],
				undescribed: [],
				inDestination: []
			},
			pushes: []
		});
	});

	it('follows build inputs through a local build that it does not publish', async () => {
		expect(
			await run(
				{
					uploaded: [check],
					targets: [check],
					graph: {
						buildInputs: new Map([
							[check, [tool, input]],
							[tool, [toolInput]]
						]),
						localBuilds: new Set([check, tool]),
						localInputs: new Map(),
						unresolved: new Set()
					}
				},
				{ valid: [tool, input, toolInput] }
			)
		).toStrictEqual({
			result: {
				published: [input, toolInput],
				upstream: [],
				unavailable: [],
				undescribed: [],
				inDestination: []
			},
			pushes: [[input, toolInput]]
		});
	});

	it('publishes the runtime references of each path that it uploads', async () => {
		expect(
			await run(
				{ uploaded: [check] },
				{
					references: new Map([
						[check, [check, library]],
						[library, [libraryData, input]]
					]),
					upstream: [input],
					valid: [library, libraryData, input]
				}
			)
		).toStrictEqual({
			result: {
				published: [library, libraryData],
				upstream: [input],
				unavailable: [],
				undescribed: [],
				inDestination: []
			},
			pushes: [[library], [libraryData]]
		});
	});

	it('follows the references of a published path that the destination already had', async () => {
		expect(
			await run(
				{ uploaded: [], published: [check] },
				{
					references: new Map([
						[check, [library]],
						[library, [libraryData]]
					]),
					valid: [check, library, libraryData]
				}
			)
		).toStrictEqual({
			result: {
				published: [library, libraryData],
				upstream: [],
				unavailable: [],
				undescribed: [],
				inDestination: []
			},
			pushes: [[library], [libraryData]]
		});
	});

	it.each([
		{
			name: 'publishes a reference that the store has',
			valid: [libraryData],
			expected: {
				result: {
					published: [libraryData],
					upstream: [library],
					unavailable: [],
					undescribed: [],
					inDestination: []
				},
				pushes: [[libraryData]]
			}
		},
		{
			name: 'reports a reference that the store lacks',
			valid: [],
			expected: {
				result: {
					published: [],
					upstream: [library],
					unavailable: [libraryData],
					undescribed: [],
					inDestination: []
				},
				pushes: []
			}
		}
	])(
		'follows the references of a path that an upstream serves and $name',
		async ({ valid, expected }) => {
			expect(
				await run(
					{ uploaded: [check] },
					{
						references: new Map([
							[check, [library]],
							[library, [libraryData]]
						]),
						upstream: [library],
						valid
					}
				)
			).toStrictEqual(expected);
		}
	);
});
