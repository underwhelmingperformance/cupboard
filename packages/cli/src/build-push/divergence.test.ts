import type { NixValidPathInfo } from '@cupboard/nix';
import { NixSha256Hash } from '@cupboard/nix-store/hash';
import { storePathSchema } from '@cupboard/nix-store/scalars';
import { describe, expect, it } from 'vitest';

import {
	BuildOutputDivergences,
	BuiltPaths,
	type DivergencePolicy
} from './divergence.ts';

const built = storePathSchema.parse(
	'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-built'
);
const fetched = storePathSchema.parse(
	'/nix/store/1123456789abcdfghijklmnpqrsvwxyz-fetched'
);

function info(storePath: typeof built): NixValidPathInfo {
	return {
		storePath,
		narHash: NixSha256Hash.fromDigest(Buffer.alloc(32, 0xaa)),
		narSize: 1,
		references: [],
		signatures: [],
		ultimate: false
	};
}

describe('BuildOutputDivergences.isUnderFailPolicy', () => {
	it.each([
		{ policy: 'fail', storePath: built, expected: true },
		{ policy: 'fail', storePath: fetched, expected: false },
		{ policy: 'concede', storePath: built, expected: false }
	] satisfies readonly {
		readonly policy: DivergencePolicy;
		readonly storePath: typeof built;
		readonly expected: boolean;
	}[])(
		'applies the fail policy to $storePath under $policy: $expected',
		({ policy, storePath, expected }) => {
			const builtPaths = new BuiltPaths();
			builtPaths.addPaths([built]);
			const divergences = new BuildOutputDivergences(policy, (candidate) =>
				builtPaths.has(candidate)
			);

			expect(divergences.isUnderFailPolicy(info(storePath))).toBe(expected);
		}
	);
});
