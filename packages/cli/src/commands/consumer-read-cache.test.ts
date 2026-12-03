import { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { consumerReadCacheOption } from './consumer-read-cache.ts';

const shared = 'https://cupboard.example.workers.dev/t/acme/cache/shared';
const falcon = 'https://cupboard.example.workers.dev/t/acme/cache/falcon';

afterEach(() => {
	vi.unstubAllEnvs();
});

describe('consumerReadCacheOption', () => {
	it.each([
		{
			name: 'repeated options',
			argv: ['--consumer-read-cache', shared, '--consumer-read-cache', falcon],
			environment: undefined,
			expected: [shared, falcon]
		},
		{
			name: 'one URL per line from the environment',
			argv: [],
			environment: `${shared}\n${falcon}\n`,
			expected: [shared, falcon]
		},
		{
			name: 'an empty environment variable',
			argv: [],
			environment: '',
			expected: []
		}
	])('reads $name', ({ argv, environment, expected }) => {
		if (environment !== undefined) {
			vi.stubEnv('CUPBOARD_CONSUMER_READ_CACHES', environment);
		}

		const command = new Command()
			.addOption(consumerReadCacheOption())
			.exitOverride()
			.parse(argv, { from: 'user' });

		expect(
			command
				.opts<{ consumerReadCache: readonly URL[] }>()
				.consumerReadCache.map((url) => url.href)
		).toStrictEqual(expected);
	});
});
