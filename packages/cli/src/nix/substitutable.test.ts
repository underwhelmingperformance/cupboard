import {
	type CacheAccess,
	CacheProbeFailedError,
	type NixDaemonOverrides,
	type NixSubstitutablePathInfo,
	type SubstituterSettingsOutcome
} from '@cupboard/nix';
import {
	storePathSchema,
	type StorePathString
} from '@cupboard/nix-store/scalars';
import { formatErrorWithCauses } from '@cupboard/shared/errors';
import { describe, expect, it, vi } from 'vitest';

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
				readCaches: [],
				anonymousAccess: () => Promise.resolve('readable'),
				sessionAccess: () => Promise.resolve('readable'),
				reporter: { warn: vi.fn() },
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

	it('warns about each declared read cache that does not count', async () => {
		const refused = `${tenantUrl.href}/cache/falcon`;
		const gone = `${tenantUrl.href}/cache/gone`;
		const down = `${tenantUrl.href}/cache/down`;
		const failure = new CacheProbeFailedError(new URL(down), undefined, {
			cause: new TypeError('fetch failed', {
				cause: { code: 'ENOTFOUND' }
			})
		});
		const answers = new Map<string, CacheAccess>([
			[refused, 'refused'],
			[gone, 'unusable']
		]);
		const warnings: unknown[] = [];
		const query = consumerSubstitutable({
			substituters: [upstream, refused, gone, down],
			tenantUrl,
			destination,
			readCaches: [new URL(refused), new URL(gone), new URL(down)],
			anonymousAccess: () => Promise.resolve('refused'),
			sessionAccess: (cache) => {
				const answer = answers.get(cache.href);

				return answer === undefined
					? Promise.reject(failure)
					: Promise.resolve(answer);
			},
			reporter: {
				warn: (label, options) => {
					warnings.push({ label, ...options });
				}
			},
			openStore: daemon(honoured).openStore
		});

		await query([fromUpstream]);

		expect(warnings).toStrictEqual([
			{
				label: 'read cache refused',
				value: refused,
				humanMessage: `${refused} refused the job's read credentials, so a path in it does not count as available to consumers.`
			},
			{
				label: 'read cache is not a binary cache',
				value: gone,
				humanMessage: `${gone} does not serve a nix-cache-info, so a path in it does not count as available to consumers.`
			},
			{
				label: 'cannot read a read cache',
				value: formatErrorWithCauses(failure),
				humanMessage: `${formatErrorWithCauses(failure)}\nA path in that read cache does not count as available to consumers.`
			}
		]);
	});
});
