import type { NixDerivedPathString } from '@cupboard/nix';
import type { StorePathString } from '@cupboard/nix-store/scalars';

import {
	type AvailabilityTarget,
	classify,
	type DestinationProbes,
	probeServedPaths
} from './availability-partition.ts';

export type WithdrawnOutcome =
	'attachOnly' | 'baseServed' | 'publishByReference';

export interface WithdrawnTarget {
	readonly installable: NixDerivedPathString;
	readonly storePath: StorePathString;
	readonly outcome: WithdrawnOutcome;
}

export interface AvailabilityReprobeOptions {
	readonly targets: readonly AvailabilityTarget[];
	readonly destinationProbes: DestinationProbes;
}

export interface AvailabilityReprobe {
	readonly buildSet: readonly NixDerivedPathString[];
	readonly withdrawn: readonly WithdrawnTarget[];
}

// Only the initial partition may leave a target with an upstream substituter.
// That decision compares the offered NAR with the local path and applies the
// consumer's signature policy. This probe does not repeat that confirmation.
const noSubstitutableExternal: ReadonlySet<StorePathString> = new Set();

/**
Immediately before dispatch, queries the predictable output paths in the
destination, the base cache and the reuse view. It removes a target when the
destination or the base cache now serves its path, or when the reuse view can
now supply it for publication by reference. All other targets remain. If availability changes again after
this query, Nix reports any resulting build failure normally.
*/
export async function reprobeAvailability(
	options: AvailabilityReprobeOptions
): Promise<AvailabilityReprobe> {
	const knownPaths = options.targets
		.map((target) => target.expectedPath)
		.filter((path): path is StorePathString => path !== undefined);

	if (knownPaths.length === 0) {
		return {
			buildSet: options.targets.map((target) => target.installable),
			withdrawn: []
		};
	}

	const served = await probeServedPaths(options.destinationProbes, knownPaths);

	const buildSet: NixDerivedPathString[] = [];
	const withdrawn: WithdrawnTarget[] = [];

	for (const target of options.targets) {
		const classification = classify(target, served, noSubstitutableExternal);

		if (
			classification.bucket === 'buildSet' ||
			classification.bucket === 'leftUpstream'
		) {
			buildSet.push(target.installable);
			continue;
		}

		withdrawn.push({
			installable: target.installable,
			storePath: classification.path,
			outcome: classification.bucket
		});
	}

	return { buildSet, withdrawn };
}
