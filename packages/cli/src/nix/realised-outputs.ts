import type { Nix } from '@cupboard/nix';
import {
	storePathSchema,
	type StorePathString
} from '@cupboard/nix-store/scalars';

/**
Returns the realised output paths of a derivation in `store`, for the
`realisedOutputs` option of `localBuildGraph`.
*/
export function storeRealisedOutputs(
	store: Pick<Nix, 'queryDerivationOutputPaths'>
): (derivation: StorePathString) => Promise<readonly StorePathString[]> {
	return async (derivation) => {
		const outputs = await store.queryDerivationOutputPaths([derivation]);

		return outputs.map((output) => storePathSchema.parse(output));
	};
}
