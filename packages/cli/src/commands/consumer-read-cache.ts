import { Option } from 'commander';

import { parseWorkerUrl } from '../client/transport.ts';

/**
The repeatable `--consumer-read-cache` option. Its value is the list of read
caches that the command passes to `consumerSubstituters`. The environment
variable lists URLs separated by white space, so the flake workflow's
`read-caches` input can be passed unchanged.
*/
export function consumerReadCacheOption(): Option {
	return new Option(
		'--consumer-read-cache <url>',
		"a read cache of the tenant that consumers of the destination also substitute from, such as one in the flake workflow's read-caches. When the destination is public, a path in it counts as available if the cache answers without credentials. When the destination is private, a path in it counts if the job's credentials can read the cache (repeatable; the environment variable lists URLs separated by white space)"
	)
		.env('CUPBOARD_CONSUMER_READ_CACHES')
		.argParser((value: string, previous: readonly URL[]) => [
			...previous,
			...value
				.split(/\s+/u)
				.filter((entry) => entry !== '')
				.map((entry) => parseWorkerUrl(entry))
		])
		.default([]);
}
