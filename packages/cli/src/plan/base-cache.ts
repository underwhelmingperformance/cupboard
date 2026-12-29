import type { ServedPathsLookup } from '@cupboard/nix';
import { type AccessKeySecret } from '@cupboard/protocol/access-keys';
import { Option } from 'commander';

import {
	accessKeyFor,
	basicCredentialForAccessKey
} from '../access-key-options.ts';
import type { CacheTarget } from '../cache-target.ts';
import { parseWorkerUrl } from '../client/transport.ts';

import { baseCacheScope, sourceServedPaths } from './destination-probe.ts';

/**
Creates the `--base-cache` option. `effect` completes its description with what
the command does with the paths that the base cache serves.
*/
export function baseCacheOption(
	effect: string,
	conflicts: readonly string[]
): Option {
	return new Option(
		'--base-cache <url>',
		`cache of the same tenant that every consumer of this cache also uses as a substituter; ${effect}`
	)
		.argParser(parseWorkerUrl)
		.conflicts([...conflicts]);
}

/**
Returns a lookup of the paths that the base cache serves, or `undefined`
without a base cache. The lookup uses the view access key when there is one,
and otherwise the job's read session.
*/
export function baseServedLookup(
	target: CacheTarget,
	options: {
		readonly baseCache?: URL;
		readonly viewAccessKey?: AccessKeySecret;
	}
): ServedPathsLookup | undefined {
	if (options.baseCache === undefined) {
		return undefined;
	}

	const cache = baseCacheScope(target, options.baseCache);
	const accessKey = accessKeyFor(options, 'view');

	return (paths) =>
		sourceServedPaths({
			baseUrl: target.tenantUrl,
			cache,
			paths,
			...(accessKey !== undefined && {
				credentials: basicCredentialForAccessKey(accessKey)
			})
		});
}
