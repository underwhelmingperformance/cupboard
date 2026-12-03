import type {
	NixDaemonOverrides,
	NixSubstitutablePathInfo,
	SubstituterSettingsOutcome
} from '@cupboard/nix';
import {
	storePathSchema,
	type StorePathString
} from '@cupboard/nix-store/scalars';
import { describe, expect, it } from 'vitest';

import { consumerSubstitutable } from './substitutable.ts';

const tenantUrl = new URL('https://cupboard.example.workers.dev/t/acme');
const destination = new URL(`${tenantUrl.href}/cache/main`);
const lanCache = 'http://10.0.0.5:5000';
const upstream = 'https://cache.nixos.org';
const fromLan = storePathSchema.parse(
	'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-input'
);
const fromUpstream = storePathSchema.parse(
	'/nix/store/1123456789abcdfghijklmnpqrsvwxyz-glibc'
);

// A daemon that offers each path from the substituters that the override
// lists, and records each override and query.
function daemon(settings: SubstituterSettingsOutcome) {
	const offers = new Map<string, readonly StorePathString[]>([
		[lanCache, [fromLan]],
		[upstream, [fromUpstream]]
	]);
	const overrides: NixDaemonOverrides[] = [];
	const queries: (readonly string[])[] = [];
	const isOffered = (
		substituters: readonly string[],
		path: StorePathString
	): boolean =>
		substituters.some((substituter) => offers.get(substituter)?.includes(path));

	return {
		overrides,
		queries,
		openStore: (requested: NixDaemonOverrides) => {
			overrides.push(requested);
			const substituters = (requested.substituters ?? '').split(' ');

			return {
				honoursSubstituterSettings: () => Promise.resolve(settings),
				querySubstitutablePathInfos: (paths: readonly string[]) => {
					queries.push(paths);
					const storePaths = paths.map((path) => storePathSchema.parse(path));

					return Promise.resolve(
						storePaths
							.filter((path) => isOffered(substituters, path))
							.map((storePath): NixSubstitutablePathInfo => ({
								source: 'daemon',
								storePath,
								references: [],
								narSize: 1,
								downloadSize: 1
							}))
					);
				}
			};
		}
	};
}

const honoured: SubstituterSettingsOutcome = { isHonoured: true };
const untrusted: SubstituterSettingsOutcome = {
	isHonoured: false,
	reason: 'daemon-trust',
	trust: 'not-trusted'
};

describe('consumerSubstitutable', () => {
	it.each([
		{
			name: 'applies',
			settings: honoured,
			served: [fromUpstream],
			queries: [[fromLan], [fromUpstream]]
		},
		{ name: 'does not apply', settings: untrusted, served: [], queries: [] }
	])(
		'counts only offers that consumers can reach when the daemon $name the override',
		async ({ settings, served, queries }) => {
			const fake = daemon(settings);
			const query = consumerSubstitutable({
				substituters: [lanCache, upstream],
				tenantUrl,
				destination,
				anonymousAccess: () => Promise.resolve('readable'),
				openStore: fake.openStore,
				pageSize: 1
			});
			const answer = await query([fromLan, fromUpstream]);

			expect({
				served: answer.keys().toArray(),
				overrides: fake.overrides,
				queries: fake.queries
			}).toStrictEqual({
				served,
				overrides: [
					{ substituters: upstream, 'narinfo-cache-positive-ttl': '0' }
				],
				queries
			});
		}
	);
});
