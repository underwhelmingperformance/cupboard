import { describe, expect, it } from 'vitest';

import {
	type CacheAccess,
	cacheAccess,
	CacheProbeFailedError,
	consumerReadCaches,
	consumerSubstituters,
	isConsumerUpstream
} from './consumer-substituters.ts';

const tenantUrl = new URL('https://cupboard.example.workers.dev/t/acme');
const destination = new URL(`${tenantUrl.href}/cache/main`);
const publicCache = `${tenantUrl.href}/cache/shared`;
const privateCache = `${tenantUrl.href}/cache/falcon`;
const downCache = `${tenantUrl.href}/cache/down`;
const goneCache = `${tenantUrl.href}/cache/gone`;
const referenceSource = `${tenantUrl.href}/cache/gh-1-pr-42`;
const reuseView = `${tenantUrl.href}/reuse/main`;
const publicUpstream = 'https://cache.nixos.org/?priority=40';
const netrcUpstream = 'https://acme-private.cachix.org';
const failingUpstream = 'https://flaky.example.org';
const parkedUpstream = 'https://parked.example.org';
const lanCache = 'http://10.0.0.5:5000';
const manySlashes = '/'.repeat(100_000);

describe('isConsumerUpstream', () => {
	it.each([
		{ substituter: 'https://cache.nixos.org', expected: true },
		{ substituter: publicUpstream, expected: true },
		{ substituter: lanCache, expected: false },
		{ substituter: 'http://localhost:8080', expected: false },
		{ substituter: 'https://user:secret@cache.example.org', expected: false },
		{ substituter: 'file:///var/cache/nix', expected: false },
		{ substituter: destination.href, expected: false },
		{
			substituter: 'https://cupboard.example.workers.dev/t/other',
			expected: true
		}
	])('accepts $substituter: $expected', ({ substituter, expected }) => {
		expect(isConsumerUpstream(substituter, tenantUrl)).toBe(expected);
	});

	it.each([
		{
			name: 'a tenant URL',
			substituter: `${tenantUrl.href}${manySlashes}`,
			expected: false
		},
		{
			name: 'an upstream URL',
			substituter: `https://cache.example.org${manySlashes}x`,
			expected: true
		}
	])(
		'accepts $name with many repeated slashes: $expected',
		({ substituter, expected }) => {
			expect(isConsumerUpstream(substituter, tenantUrl)).toBe(expected);
		}
	);
});

// The answer of each cache to a probe: an access, or no answer.
type Answers = ReadonlyMap<string, CacheAccess | 'fails'>;

function probe(answers: Answers, asked: string[] = []) {
	return (cache: URL): Promise<CacheAccess> => {
		const key = cache.href.replace(/\/$/u, '').replace(/\/\?.*$/u, '');
		const found = answers.get(key) ?? 'refused';
		asked.push(key);

		return found === 'fails'
			? Promise.reject(new CacheProbeFailedError(cache, 503))
			: Promise.resolve(found);
	};
}

async function outcomeOf<T>(operation: Promise<T>): Promise<unknown> {
	try {
		return await operation;
	} catch (error) {
		return error instanceof CacheProbeFailedError
			? { cache: error.cache.href, status: error.status }
			: error;
	}
}

const anonymousUpstreams: Answers = new Map([
	['https://cache.nixos.org', 'readable'],
	[netrcUpstream, 'refused'],
	[parkedUpstream, 'unusable']
]);

describe('consumerReadCaches', () => {
	const readCaches = [
		new URL(`${publicCache}?priority=20`),
		new URL(privateCache),
		new URL(downCache),
		new URL(goneCache),
		destination
	];

	it.each([
		{
			name: 'the read caches that answer without credentials when the destination is public',
			anonymous: new Map([
				[destination.href, 'readable'],
				[publicCache, 'readable'],
				[privateCache, 'refused'],
				[downCache, 'fails'],
				[goneCache, 'unusable']
			]),
			session: new Map(),
			expected: {
				counted: [new URL(publicCache)],
				refused: [],
				unusable: [new URL(goneCache)],
				unanswered: [{ cache: downCache, status: 503 }]
			}
		},
		{
			name: 'the read caches that the job can read when the destination is private',
			anonymous: new Map([[destination.href, 'refused']]),
			session: new Map([
				[publicCache, 'readable'],
				[privateCache, 'refused'],
				[downCache, 'fails'],
				[goneCache, 'unusable']
			]),
			expected: {
				counted: [new URL(publicCache)],
				refused: [new URL(privateCache)],
				unusable: [new URL(goneCache)],
				unanswered: [{ cache: downCache, status: 503 }]
			}
		}
	] satisfies readonly {
		readonly name: string;
		readonly anonymous: Answers;
		readonly session: Answers;
		readonly expected: unknown;
	}[])('counts $name', async ({ anonymous, session, expected }) => {
		const selected = await consumerReadCaches({
			destination,
			readCaches,
			anonymousAccess: probe(anonymous),
			sessionAccess: probe(session)
		});

		expect({
			...selected,
			unanswered: selected.unanswered.map((error) => ({
				cache: error.cache.href,
				status: error.status
			}))
		}).toStrictEqual(expected);
	});

	it('does not probe the destination when the only declared read cache is the destination', async () => {
		const asked: string[] = [];
		const access = probe(new Map(), asked);
		const selected = await consumerReadCaches({
			destination,
			readCaches: [destination],
			anonymousAccess: access,
			sessionAccess: access
		});

		expect({ selected, asked }).toStrictEqual({
			selected: { counted: [], refused: [], unusable: [], unanswered: [] },
			asked: []
		});
	});

	it('fails when the destination gives no answer', async () => {
		const anonymousAccess = probe(new Map([[destination.href, 'fails']]));
		const sessionAccess = probe(new Map([[publicCache, 'readable']]));
		const outcome = await outcomeOf(
			consumerReadCaches({
				destination,
				readCaches,
				anonymousAccess,
				sessionAccess
			})
		);

		expect(outcome).toStrictEqual({ cache: destination.href, status: 503 });
	});
});

describe('consumerSubstituters', () => {
	it('keeps the upstreams that answer without credentials, the destination and the counted read caches', async () => {
		const anonymousAccess = probe(
			new Map([...anonymousUpstreams, [destination.href, 'refused']])
		);
		const sessionAccess = probe(
			new Map([
				[publicCache, 'readable'],
				[privateCache, 'refused'],
				[referenceSource, 'readable'],
				[reuseView, 'readable']
			])
		);

		expect(
			await consumerSubstituters({
				substituters: [
					publicUpstream,
					netrcUpstream,
					parkedUpstream,
					lanCache,
					`${destination.href}?priority=30`,
					publicCache,
					privateCache,
					referenceSource,
					reuseView
				],
				tenantUrl,
				destination,
				readCaches: [new URL(publicCache), new URL(privateCache)],
				anonymousAccess,
				sessionAccess
			})
		).toStrictEqual({
			configured: [
				publicUpstream,
				`${destination.href}?priority=30`,
				publicCache
			],
			readCaches: {
				counted: [new URL(publicCache)],
				refused: [new URL(privateCache)],
				unusable: [],
				unanswered: []
			}
		});
	});

	it('fails when an upstream gives no answer', async () => {
		const anonymousAccess = probe(
			new Map([...anonymousUpstreams, [failingUpstream, 'fails']])
		);
		const sessionAccess = probe(new Map());
		const outcome = await outcomeOf(
			consumerSubstituters({
				substituters: [publicUpstream, failingUpstream],
				tenantUrl,
				destination,
				readCaches: [],
				anonymousAccess,
				sessionAccess
			})
		);

		expect(outcome).toStrictEqual({
			cache: `${failingUpstream}/`,
			status: 503
		});
	});
});

// Each request of a probe gets the next answer: a status, or a network error.
function answering(answers: readonly (number | 'network')[]) {
	const requests: string[] = [];
	const fetcher = (input: Parameters<typeof fetch>[0]): Promise<Response> => {
		requests.push(input instanceof Request ? input.url : input.toString());
		const answer = answers[Math.min(requests.length, answers.length) - 1];

		return answer === 'network'
			? Promise.reject(networkError)
			: Promise.resolve(new Response('', { status: answer }));
	};

	return { requests, fetcher };
}

const networkError = new TypeError('fetch failed', {
	cause: { code: 'ECONNRESET' }
});
const info = `${privateCache}/nix-cache-info`;

describe('cacheAccess', () => {
	it.each([
		{ answers: [200], expected: 'readable' },
		{ answers: [401], expected: 'refused' },
		{ answers: [403], expected: 'refused' },
		{ answers: [404], expected: 'unusable' },
		{ answers: [410], expected: 'unusable' },
		{ answers: [503, 200], expected: 'readable' },
		{ answers: [408, 200], expected: 'readable' },
		{ answers: ['network', 401], expected: 'refused' }
	] satisfies readonly {
		readonly answers: readonly (number | 'network')[];
		readonly expected: CacheAccess;
	}[])(
		'reads a cache that answers $answers as $expected',
		async ({ answers, expected }) => {
			const { requests, fetcher } = answering(answers);
			const access = await cacheAccess(new URL(`${privateCache}?priority=10`), {
				fetch: fetcher,
				random: () => 0
			});

			expect({ access, requests }).toStrictEqual({
				access: expected,
				requests: answers.map(() => info)
			});
		}
	);

	it('asks for the nix-cache-info of a cache URL that ends with many slashes', async () => {
		const { requests, fetcher } = answering([200]);
		const access = await cacheAccess(new URL(`${privateCache}${manySlashes}`), {
			fetch: fetcher,
			random: () => 0
		});

		expect({ access, requests }).toStrictEqual({
			access: 'readable',
			requests: [info]
		});
	});

	it.each([
		{ answers: [500], status: 500, requests: 1 },
		{ answers: [503], status: 503, requests: 5 },
		{ answers: [429], status: 429, requests: 5 },
		{ answers: [408], status: 408, requests: 5 },
		{ answers: ['network'], status: undefined, requests: 5 }
	] satisfies readonly {
		readonly answers: readonly (number | 'network')[];
		readonly status: number | undefined;
		readonly requests: number;
	}[])(
		'fails after $requests requests when a cache answers $answers',
		async ({ answers, status, requests: count }) => {
			const cache = new URL(privateCache);
			const { requests, fetcher } = answering(answers);
			let outcome: unknown;

			try {
				outcome = await cacheAccess(cache, { fetch: fetcher, random: () => 0 });
			} catch (error) {
				outcome =
					error instanceof CacheProbeFailedError
						? { cache: error.cache, status: error.status, cause: error.cause }
						: error;
			}

			expect({ outcome, requests }).toStrictEqual({
				outcome: {
					cache,
					status,
					cause: status === undefined ? networkError : undefined
				},
				requests: Array.from({ length: count }, () => info)
			});
		}
	);
});
