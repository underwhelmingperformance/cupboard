import { Derivation } from '@cupboard/nix-store/derivation';
import {
	type RootName,
	rootNameSchema,
	storePathSchema,
	type StorePathString
} from '@cupboard/nix-store/scalars';
import {
	type PublishTarget,
	publishTargetSchema
} from '@cupboard/protocol/publish-plan';
import { describe, expect, it } from 'vitest';

import {
	buildClosureRecord,
	checkClosures,
	type ClosureAvailability,
	type ClosureRecord,
	closureRecordVersion,
	type ReferenceLookup,
	type UpstreamLookup,
	upstreamSubstituters
} from './closure-check.ts';
import {
	ClosureCheckOverCapError,
	ClosureReferenceCycleError
} from './errors.ts';

function path(letter: string, name: string): StorePathString {
	return storePathSchema.parse(`/nix/store/${letter.repeat(32)}-${name}`);
}

const nixBase32 = '0123456789abcdfghijklmnpqrsvwxyz';

/**
Returns a distinct store path for each positive `index`.
*/
function chainPath(index: number): StorePathString {
	let hash = '';

	for (let rest = index; rest > 0; rest = Math.floor(rest / 32)) {
		hash = `${nixBase32.charAt(rest % 32)}${hash}`;
	}

	return storePathSchema.parse(`/nix/store/${hash.padStart(32, '0')}-link`);
}

function root(name: string): RootName {
	return rootNameSchema.parse(name);
}

const appPath = path('a', 'app');
const appDrv = path('b', 'app.drv');
const libraryPath = path('c', 'library');
const libraryDrv = path('d', 'library.drv');
const profilePath = path('f', 'home-manager-path');
const profileDrv = path('g', 'home-manager-path.drv');
const toolPath = path('h', 'tool');
const toolDrv = path('i', 'tool.drv');
const sourcePath = path('j', 'source');
const floatingDrv = path('k', 'floating.drv');
const glibcPath = path('l', 'glibc');
const configPath = path('m', 'hm_config');
const wrapperPath = path('n', 'wrapper');
const wrapperDrv = path('p', 'wrapper.drv');

function quoted(names: readonly string[]): string {
	return names.map((name) => `"${name}"`).join(',');
}

function aterm(options: {
	readonly outputs: readonly (readonly [string, StorePathString | ''])[];
	readonly inputs?: readonly (readonly [StorePathString, readonly string[]])[];
	readonly inputSources?: readonly StorePathString[];
	readonly allowSubstitutes?: boolean;
}): string {
	const outputs = options.outputs
		.map(([name, storePath]) => `("${name}","${storePath}","","")`)
		.join(',');
	const inputs = (options.inputs ?? [])
		.map(([drvPath, names]) => `("${drvPath}",[${quoted(names)}])`)
		.join(',');
	const environment =
		options.allowSubstitutes === false ? '[("allowSubstitutes","")]' : '[]';

	return `Derive([${outputs}],[${inputs}],[${quoted(options.inputSources ?? [])}],"x86_64-linux","/bin/sh",[],${environment})`;
}

const derivations = new Map<StorePathString, string>([
	[
		appDrv,
		aterm({
			outputs: [['out', appPath]],
			inputs: [[libraryDrv, ['out']]],
			inputSources: [sourcePath]
		})
	],
	[libraryDrv, aterm({ outputs: [['out', libraryPath]] })],
	[
		profileDrv,
		aterm({
			outputs: [['out', profilePath]],
			inputs: [
				[toolDrv, ['out']],
				[libraryDrv, ['out']]
			],
			allowSubstitutes: false
		})
	],
	[toolDrv, aterm({ outputs: [['out', toolPath]] })],
	[floatingDrv, aterm({ outputs: [['out', '']] })],
	[
		wrapperDrv,
		aterm({
			outputs: [['out', wrapperPath]],
			inputs: [
				[floatingDrv, ['out']],
				[toolDrv, ['out']]
			],
			allowSubstitutes: false
		})
	]
]);

const closures = new Map<StorePathString, readonly StorePathString[]>([
	[appDrv, [appDrv, libraryDrv, sourcePath]],
	[profileDrv, [profileDrv, toolDrv, libraryDrv]],
	[floatingDrv, [floatingDrv]],
	[toolDrv, [toolDrv]],
	[wrapperDrv, [wrapperDrv, floatingDrv, toolDrv]]
]);

const reader = {
	resolveClosure: (paths: readonly string[]) =>
		Promise.resolve(
			[
				...new Set(
					paths.flatMap(
						(drvPath) => closures.get(storePathSchema.parse(drvPath)) ?? []
					)
				)
			].map((storePath) => ({ storePath }))
		),
	readDerivation: (drvPath: string) => {
		const contents = derivations.get(storePathSchema.parse(drvPath));

		if (contents === undefined) {
			return Promise.reject(new Error(`no derivation ${drvPath}`));
		}

		return Promise.resolve(Derivation.parse(contents));
	}
};

function target(
	fields: Partial<PublishTarget> & Pick<PublishTarget, 'attr' | 'rootSuffix'>
): PublishTarget {
	return publishTargetSchema.parse({
		system: 'x86_64-linux',
		os: 'ubuntu-latest',
		...fields
	});
}

describe('buildClosureRecord', () => {
	it('records each root with its target paths and classifies the paths that consumers build or evaluate locally', async () => {
		const record = await buildClosureRecord({
			targets: [
				target({ attr: 'app', rootSuffix: 'app', rootDrvPath: appDrv }),
				target({
					attr: 'home',
					rootSuffix: 'home',
					rootDrvPath: profileDrv,
					bestEffort: true
				}),
				target({ attr: 'unevaluated', rootSuffix: 'unevaluated' }),
				target({
					attr: 'floating',
					rootSuffix: 'floating',
					rootDrvPath: floatingDrv
				})
			],
			rootPrefix: 'github:acme/app/main',
			upstreams: ['https://cache.nixos.org'],
			reader
		});

		expect(record).toStrictEqual({
			version: closureRecordVersion,
			roots: [
				{
					name: 'github:acme/app/main/app',
					targets: [appPath],
					bestEffort: false
				},
				{
					name: 'github:acme/app/main/home',
					targets: [profilePath],
					bestEffort: true
				}
			],
			uncheckedRoots: [
				'github:acme/app/main/floating',
				'github:acme/app/main/unevaluated'
			],
			localBuilds: [
				{ storePath: profilePath, buildInputs: [libraryPath, toolPath] }
			],
			sources: [sourcePath],
			upstreams: ['https://cache.nixos.org']
		});
	});

	it('joins the targets that share a root, which is best-effort only when all of them are', async () => {
		const record = await buildClosureRecord({
			targets: [
				target({ attr: 'app', rootSuffix: 'system', rootDrvPath: appDrv }),
				target({
					attr: 'tool',
					rootSuffix: 'system',
					rootDrvPath: toolDrv,
					bestEffort: true
				})
			],
			rootPrefix: 'github:acme/app/main',
			upstreams: [],
			reader
		});

		expect(record).toStrictEqual({
			version: closureRecordVersion,
			roots: [
				{
					name: 'github:acme/app/main/system',
					targets: [appPath, toolPath],
					bestEffort: false
				}
			],
			uncheckedRoots: [],
			localBuilds: [],
			sources: [sourcePath],
			upstreams: []
		});
	});

	it('leaves out a local build with a build input whose path is known only after the build', async () => {
		const record = await buildClosureRecord({
			targets: [
				target({
					attr: 'wrapper',
					rootSuffix: 'wrapper',
					rootDrvPath: wrapperDrv
				})
			],
			rootPrefix: 'github:acme/app/main',
			upstreams: [],
			reader
		});

		expect(record).toStrictEqual({
			version: closureRecordVersion,
			roots: [
				{
					name: 'github:acme/app/main/wrapper',
					targets: [wrapperPath],
					bestEffort: false
				}
			],
			uncheckedRoots: [],
			localBuilds: [],
			sources: [],
			upstreams: []
		});
	});
});

describe('upstreamSubstituters', () => {
	it('keeps public HTTP caches outside the tenant and drops credentials and local stores', () => {
		expect(
			upstreamSubstituters(
				[
					'https://cache.nixos.org/',
					'https://cupboard.example.workers.dev/t/acme',
					'https://cupboard.example.workers.dev/t/acme/cache/gh-1-pr-2',
					'https://cupboard.example.workers.dev/t/other',
					'https://user:secret@private.example.com',
					'http://localhost:8080',
					'daemon',
					'https://nix-community.cachix.org',
					'https://cache.nixos.org'
				],
				new URL('https://cupboard.example.workers.dev/t/acme')
			)
		).toStrictEqual([
			'https://cache.nixos.org',
			'https://cupboard.example.workers.dev/t/other',
			'https://nix-community.cachix.org'
		]);
	});

	it.each([
		{
			substituter: 'https://nix-community.cachix.org?priority=41',
			upstream: 'https://nix-community.cachix.org'
		},
		{
			substituter: 'https://cache.nixos.org/?want-mass-query=1',
			upstream: 'https://cache.nixos.org'
		},
		{
			substituter: 'https://cache.example.com/nix?trusted=1#fragment',
			upstream: 'https://cache.example.com/nix'
		}
	])(
		'removes the store parameters from $substituter',
		({ substituter, upstream }) => {
			expect(
				upstreamSubstituters(
					[substituter],
					new URL('https://cupboard.example.workers.dev/t/acme')
				)
			).toStrictEqual([upstream]);
		}
	);
});

function lookup(
	served: ReadonlyMap<StorePathString, readonly StorePathString[]>,
	requests: StorePathString[][] = []
): ReferenceLookup {
	return (paths) => {
		requests.push([...paths]);

		return Promise.resolve(paths.map((storePath) => served.get(storePath)));
	};
}

function upstream(
	served: ReadonlyMap<StorePathString, readonly StorePathString[]>,
	options: {
		readonly url?: string;
		readonly statuses?: ReadonlyMap<StorePathString, number>;
		readonly requests?: StorePathString[][];
	} = {}
): UpstreamLookup {
	const references = lookup(served, options.requests);

	return {
		url: options.url ?? 'https://cache.nixos.org',
		lookup: async (paths) => ({
			answers: await references(paths),
			statuses: paths.map((storePath) => options.statuses?.get(storePath))
		})
	};
}

function localBuild(
	storePath: StorePathString,
	buildInputs: readonly StorePathString[]
): ClosureRecord['localBuilds'][number] {
	return { storePath, buildInputs };
}

const appRoot = root('github:acme/app/main/app');
const homeRoot = root('github:acme/app/main/home');

function record(fields: Partial<ClosureRecord> = {}): ClosureRecord {
	return {
		version: closureRecordVersion,
		roots: [
			{ name: appRoot, targets: [appPath], bestEffort: false },
			{ name: homeRoot, targets: [profilePath], bestEffort: false }
		],
		uncheckedRoots: [],
		localBuilds: [],
		sources: [],
		upstreams: [],
		...fields
	};
}

const noPaths = {
	destination: 0,
	'read-cache': 0,
	upstream: 0,
	'local-build': 0,
	'evaluation-source': 0,
	missing: 0
};

describe('checkClosures', () => {
	it('passes a closure that the destination serves completely', async () => {
		const availability: ClosureAvailability = {
			destination: lookup(
				new Map([
					[appPath, [appPath, libraryPath]],
					[libraryPath, []],
					[profilePath, [libraryPath]]
				])
			),
			upstreams: []
		};

		expect(await checkClosures(record(), availability)).toStrictEqual({
			checkedRoots: 2,
			uncheckedRoots: [],
			unpublishedRoots: [],
			upstreamStatuses: [],
			paths: { ...noPaths, destination: 3 },
			gaps: []
		});
	});

	it('passes a path that an upstream substituter serves and asks upstream only for the paths that the destination lacks', async () => {
		const upstreamRequests: StorePathString[][] = [];
		const availability: ClosureAvailability = {
			destination: lookup(
				new Map([
					[appPath, [libraryPath, glibcPath]],
					[libraryPath, [glibcPath]],
					[profilePath, []]
				])
			),
			upstreams: [
				upstream(new Map([[glibcPath, []]]), { requests: upstreamRequests })
			]
		};

		expect({
			report: await checkClosures(record(), availability),
			upstreamRequests
		}).toStrictEqual({
			report: {
				checkedRoots: 2,
				uncheckedRoots: [],
				unpublishedRoots: [],
				upstreamStatuses: [],
				paths: { ...noPaths, destination: 3, upstream: 1 },
				gaps: []
			},
			upstreamRequests: [[glibcPath]]
		});
	});

	it('counts a path that a read cache serves and asks upstreams only about the rest', async () => {
		const upstreamRequests: StorePathString[][] = [];
		const availability: ClosureAvailability = {
			destination: lookup(
				new Map([
					[appPath, [libraryPath, glibcPath]],
					[profilePath, []]
				])
			),
			readCaches: [lookup(new Map([[libraryPath, []]]))],
			upstreams: [
				upstream(new Map([[glibcPath, []]]), { requests: upstreamRequests })
			]
		};

		expect({
			report: await checkClosures(record(), availability),
			upstreamRequests
		}).toStrictEqual({
			report: {
				checkedRoots: 2,
				uncheckedRoots: [],
				unpublishedRoots: [],
				upstreamStatuses: [],
				paths: { ...noPaths, destination: 2, 'read-cache': 1, upstream: 1 },
				gaps: []
			},
			upstreamRequests: [[glibcPath]]
		});
	});

	it('reports a missing path with every root whose closure needs it', async () => {
		const availability: ClosureAvailability = {
			destination: lookup(
				new Map([
					[appPath, [libraryPath]],
					[profilePath, [toolPath, libraryPath]],
					[toolPath, []]
				])
			),
			upstreams: [upstream(new Map())]
		};

		expect(await checkClosures(record(), availability)).toStrictEqual({
			checkedRoots: 2,
			uncheckedRoots: [],
			unpublishedRoots: [],
			upstreamStatuses: [],
			paths: { ...noPaths, destination: 3, missing: 1 },
			gaps: [
				{
					storePath: libraryPath,
					roots: ['github:acme/app/main/app', 'github:acme/app/main/home']
				}
			]
		});
	});

	it('skips a missing path that consumers build locally and checks its build inputs instead', async () => {
		const availability: ClosureAvailability = {
			destination: lookup(new Map([[appPath, []]])),
			upstreams: [upstream(new Map([[libraryPath, []]]))]
		};
		const localBuilds = [localBuild(profilePath, [libraryPath, toolPath])];

		expect(
			await checkClosures(
				record({
					localBuilds
				}),
				availability
			)
		).toStrictEqual({
			checkedRoots: 2,
			uncheckedRoots: [],
			unpublishedRoots: [],
			upstreamStatuses: [],
			paths: {
				...noPaths,
				destination: 1,
				upstream: 1,
				'local-build': 1,
				missing: 1
			},
			gaps: [{ storePath: toolPath, roots: ['github:acme/app/main/home'] }]
		});
	});

	it('skips a missing path that consumers create by evaluating the flake', async () => {
		const availability: ClosureAvailability = {
			destination: lookup(
				new Map([
					[appPath, [configPath, sourcePath]],
					[profilePath, []]
				])
			),
			upstreams: []
		};
		const localBuilds = [localBuild(configPath, [])];

		expect(
			await checkClosures(
				record({
					sources: [sourcePath],
					localBuilds
				}),
				availability
			)
		).toStrictEqual({
			checkedRoots: 2,
			uncheckedRoots: [],
			unpublishedRoots: [],
			upstreamStatuses: [],
			paths: {
				...noPaths,
				destination: 2,
				'local-build': 1,
				'evaluation-source': 1
			},
			gaps: []
		});
	});

	it.each([
		{
			name: 'a target in no cache',
			localBuilds: [],
			paths: { ...noPaths, destination: 1, missing: 1 }
		},
		{
			name: 'a local-build target, such as a NixOS system, in no cache',
			localBuilds: [localBuild(profilePath, [toolPath])],
			paths: { ...noPaths, destination: 1, 'local-build': 1 }
		}
	])(
		'reports a best-effort root with $name as unpublished, not as a gap',
		async ({ localBuilds, paths }) => {
			const availability: ClosureAvailability = {
				destination: lookup(new Map([[appPath, []]])),
				upstreams: []
			};
			const roots = [
				{ name: appRoot, targets: [appPath], bestEffort: false },
				{ name: homeRoot, targets: [profilePath], bestEffort: true }
			];
			const uncheckedRoots = [root('github:acme/app/main/unevaluated')];

			expect(
				await checkClosures(
					record({ roots, uncheckedRoots, localBuilds }),
					availability
				)
			).toStrictEqual({
				checkedRoots: 2,
				uncheckedRoots: ['github:acme/app/main/unevaluated'],
				unpublishedRoots: ['github:acme/app/main/home'],
				upstreamStatuses: [],
				paths,
				gaps: []
			});
		}
	);

	it('leaves out the build inputs of a served local build that only a runtime reference reaches', async () => {
		const availability: ClosureAvailability = {
			destination: lookup(
				new Map([
					[appPath, [configPath]],
					[configPath, []],
					[profilePath, []]
				])
			),
			upstreams: []
		};
		const localBuilds = [localBuild(configPath, [toolPath])];

		expect(
			await checkClosures(
				record({
					localBuilds
				}),
				availability
			)
		).toStrictEqual({
			checkedRoots: 2,
			uncheckedRoots: [],
			unpublishedRoots: [],
			upstreamStatuses: [],
			paths: { ...noPaths, destination: 3 },
			gaps: []
		});
	});

	it('checks the build inputs of a served local build that the walk reached as a reference before a local build needed it', async () => {
		// The destination serves `config`, a runtime reference of the app, in
		// the second level. The walk reaches `profile`, which builds from
		// `config`, only in the third.
		const availability: ClosureAvailability = {
			destination: lookup(
				new Map([
					[appPath, [configPath, libraryPath]],
					[configPath, []],
					[libraryPath, [profilePath]]
				])
			),
			upstreams: []
		};
		const roots = [{ name: homeRoot, targets: [appPath], bestEffort: false }];
		const localBuilds = [
			localBuild(configPath, [toolPath]),
			localBuild(profilePath, [configPath])
		];

		expect(
			await checkClosures(record({ roots, localBuilds }), availability)
		).toStrictEqual({
			checkedRoots: 1,
			uncheckedRoots: [],
			unpublishedRoots: [],
			upstreamStatuses: [],
			paths: { ...noPaths, destination: 3, 'local-build': 1, missing: 1 },
			gaps: [{ storePath: toolPath, roots: ['github:acme/app/main/home'] }]
		});
	});

	it('checks the build inputs of every derivation that produces a local build', async () => {
		const availability: ClosureAvailability = {
			destination: lookup(
				new Map([
					[appPath, []],
					[profilePath, []],
					[libraryPath, []]
				])
			),
			upstreams: []
		};
		const localBuilds = [
			localBuild(profilePath, [libraryPath]),
			localBuild(profilePath, [toolPath])
		];

		expect(
			await checkClosures(record({ localBuilds }), availability)
		).toStrictEqual({
			checkedRoots: 2,
			uncheckedRoots: [],
			unpublishedRoots: [],
			upstreamStatuses: [],
			paths: { ...noPaths, destination: 3, missing: 1 },
			gaps: [{ storePath: toolPath, roots: ['github:acme/app/main/home'] }]
		});
	});

	it('counts the paths that an upstream answers with an unserved status as not served by it, and keeps asking it', async () => {
		const bucketRequests: StorePathString[][] = [];
		const availability: ClosureAvailability = {
			destination: lookup(
				new Map([
					[appPath, [libraryPath]],
					[profilePath, [toolPath]]
				])
			),
			upstreams: [
				upstream(new Map([[libraryPath, [glibcPath]]]), {
					url: 'https://bucket.example.com',
					statuses: new Map([
						[toolPath, 401],
						[glibcPath, 403]
					]),
					requests: bucketRequests
				}),
				upstream(
					new Map([
						[glibcPath, []],
						[toolPath, []]
					])
				)
			]
		};

		expect({
			report: await checkClosures(record(), availability),
			bucketRequests
		}).toStrictEqual({
			report: {
				checkedRoots: 2,
				uncheckedRoots: [],
				unpublishedRoots: [],
				upstreamStatuses: [
					{ upstream: 'https://bucket.example.com', status: 401, paths: 1 },
					{ upstream: 'https://bucket.example.com', status: 403, paths: 1 }
				],
				paths: { ...noPaths, destination: 2, upstream: 3 },
				gaps: []
			},
			bucketRequests: [[libraryPath, toolPath], [glibcPath]]
		});
	});

	it('leaves the build inputs of a failed best-effort target out of the path limit', async () => {
		const availability: ClosureAvailability = {
			destination: lookup(new Map([[appPath, []]])),
			upstreams: []
		};
		const roots = [
			{ name: appRoot, targets: [appPath], bestEffort: false },
			{ name: homeRoot, targets: [profilePath], bestEffort: true }
		];
		const localBuilds = [
			localBuild(profilePath, [libraryPath, toolPath, glibcPath])
		];

		expect(
			await checkClosures(record({ roots, localBuilds }), availability, {
				maxPaths: 3
			})
		).toStrictEqual({
			checkedRoots: 2,
			uncheckedRoots: [],
			unpublishedRoots: ['github:acme/app/main/home'],
			upstreamStatuses: [],
			paths: { ...noPaths, destination: 1, 'local-build': 1 },
			gaps: []
		});
	});

	it('checks the build inputs of a failed best-effort target that another root needs', async () => {
		const availability: ClosureAvailability = {
			destination: lookup(
				new Map([
					[appPath, [libraryPath]],
					[libraryPath, [profilePath]]
				])
			),
			upstreams: []
		};
		const roots = [
			{ name: appRoot, targets: [appPath], bestEffort: false },
			{ name: homeRoot, targets: [profilePath], bestEffort: true }
		];
		const localBuilds = [localBuild(profilePath, [toolPath])];

		expect(
			await checkClosures(record({ roots, localBuilds }), availability)
		).toStrictEqual({
			checkedRoots: 2,
			uncheckedRoots: [],
			unpublishedRoots: ['github:acme/app/main/home'],
			upstreamStatuses: [],
			paths: { ...noPaths, destination: 2, 'local-build': 1, missing: 1 },
			gaps: [{ storePath: toolPath, roots: ['github:acme/app/main/app'] }]
		});
	});

	it('refuses a reference cycle above a gap', async () => {
		const availability: ClosureAvailability = {
			destination: lookup(
				new Map([
					[appPath, [libraryPath]],
					[libraryPath, [appPath, toolPath]],
					[profilePath, []]
				])
			),
			upstreams: []
		};

		await expect(checkClosures(record(), availability)).rejects.toStrictEqual(
			new ClosureReferenceCycleError(libraryPath)
		);
	});

	it('reports a gap above a cycle that a merged build input closes', async () => {
		// Two derivations produce `profile`. One takes `app` and `tool` as build
		// inputs, and `app` references `profile`.
		const availability: ClosureAvailability = {
			destination: lookup(
				new Map([
					[profilePath, []],
					[appPath, [profilePath]]
				])
			),
			upstreams: []
		};
		const roots = [
			{ name: homeRoot, targets: [profilePath], bestEffort: false }
		];
		const localBuilds = [
			localBuild(profilePath, []),
			localBuild(profilePath, [appPath, toolPath])
		];

		expect(
			await checkClosures(record({ roots, localBuilds }), availability)
		).toStrictEqual({
			checkedRoots: 1,
			uncheckedRoots: [],
			unpublishedRoots: [],
			upstreamStatuses: [],
			paths: { ...noPaths, destination: 2, missing: 1 },
			gaps: [{ storePath: toolPath, roots: ['github:acme/app/main/home'] }]
		});
	});

	it('follows a long chain of served local builds', async () => {
		// The app references every link, so the destination has served them all
		// before `profile`, which no cache serves, starts the chain of build inputs.
		const links = Array.from({ length: 20_000 }, (_, index) =>
			chainPath(index + 1)
		);
		const availability: ClosureAvailability = {
			destination: lookup(
				new Map([
					[appPath, [...links, wrapperPath]],
					[wrapperPath, [profilePath]],
					...links.map((link): [StorePathString, StorePathString[]] => [
						link,
						[]
					])
				])
			),
			upstreams: []
		};
		const roots = [{ name: homeRoot, targets: [appPath], bestEffort: false }];
		const localBuilds = [
			localBuild(profilePath, links.slice(0, 1)),
			...links.map((link, index) =>
				localBuild(link, [links[index + 1] ?? toolPath])
			)
		];

		expect(
			await checkClosures(record({ roots, localBuilds }), availability)
		).toStrictEqual({
			checkedRoots: 1,
			uncheckedRoots: [],
			unpublishedRoots: [],
			upstreamStatuses: [],
			paths: {
				...noPaths,
				destination: links.length + 2,
				'local-build': 1,
				missing: 1
			},
			gaps: [{ storePath: toolPath, roots: ['github:acme/app/main/home'] }]
		});
	});

	it.each([
		{
			name: 'a best-effort root whose target failed',
			isHomeBestEffort: true,
			served: [appPath, configPath],
			unpublishedRoots: ['github:acme/app/main/home'],
			paths: { ...noPaths, destination: 2, 'local-build': 1 },
			gaps: []
		},
		{
			name: 'an ordinary root',
			isHomeBestEffort: false,
			served: [appPath, configPath, profilePath],
			unpublishedRoots: [],
			paths: { ...noPaths, destination: 3, missing: 1 },
			gaps: [{ storePath: toolPath, roots: ['github:acme/app/main/home'] }]
		}
	])(
		"does not attribute a served local build's build inputs to a root that only references it, when the building root is $name",
		async ({ isHomeBestEffort, served, unpublishedRoots, paths, gaps }) => {
			const references = new Map<StorePathString, readonly StorePathString[]>([
				[appPath, [configPath]],
				[configPath, []],
				[profilePath, []]
			]);
			const availability: ClosureAvailability = {
				destination: lookup(
					new Map(
						served.map((storePath) => [
							storePath,
							references.get(storePath) ?? []
						])
					)
				),
				upstreams: []
			};
			const roots = [
				{ name: appRoot, targets: [appPath], bestEffort: false },
				{
					name: homeRoot,
					targets: [profilePath],
					bestEffort: isHomeBestEffort
				}
			];
			const localBuilds = [
				localBuild(configPath, [toolPath]),
				localBuild(profilePath, [configPath])
			];

			expect(
				await checkClosures(record({ roots, localBuilds }), availability)
			).toStrictEqual({
				checkedRoots: 2,
				uncheckedRoots: [],
				unpublishedRoots,
				upstreamStatuses: [],
				paths,
				gaps
			});
		}
	);

	it('checks the build inputs of a served local build that is a target', async () => {
		const availability: ClosureAvailability = {
			destination: lookup(
				new Map([
					[appPath, []],
					[profilePath, []],
					[libraryPath, []]
				])
			),
			upstreams: []
		};
		const localBuilds = [localBuild(profilePath, [libraryPath, toolPath])];

		expect(
			await checkClosures(
				record({
					localBuilds
				}),
				availability
			)
		).toStrictEqual({
			checkedRoots: 2,
			uncheckedRoots: [],
			unpublishedRoots: [],
			upstreamStatuses: [],
			paths: { ...noPaths, destination: 3, missing: 1 },
			gaps: [{ storePath: toolPath, roots: ['github:acme/app/main/home'] }]
		});
	});

	it.each([
		{
			name: 'before the cohort repairs it',
			served: [],
			expected: {
				paths: { ...noPaths, destination: 1, missing: 1 },
				gaps: [{ storePath: toolPath, roots: ['github:acme/app/main/home'] }]
			}
		},
		{
			name: 'after the cohort repairs it',
			served: [toolPath],
			expected: { paths: { ...noPaths, destination: 2 }, gaps: [] }
		}
	])(
		'checks the missing build input of a retained local-build target $name',
		async ({ served, expected }) => {
			const availability: ClosureAvailability = {
				destination: lookup(
					new Map([
						[profilePath, []],
						...served.map((storePath): [StorePathString, StorePathString[]] => [
							storePath,
							[]
						])
					])
				),
				upstreams: [upstream(new Map())]
			};

			const retained = record({
				roots: [{ name: homeRoot, targets: [profilePath], bestEffort: false }],
				localBuilds: [localBuild(profilePath, [toolPath])]
			});

			expect(await checkClosures(retained, availability)).toStrictEqual({
				checkedRoots: 1,
				uncheckedRoots: [],
				unpublishedRoots: [],
				upstreamStatuses: [],
				...expected
			});
		}
	);

	it('refuses a closure with more paths than the limit', async () => {
		const availability: ClosureAvailability = {
			destination: lookup(
				new Map([
					[appPath, [libraryPath, toolPath]],
					[profilePath, []]
				])
			),
			upstreams: []
		};

		await expect(
			checkClosures(record(), availability, { maxPaths: 3 })
		).rejects.toStrictEqual(new ClosureCheckOverCapError(3));
	});
});
