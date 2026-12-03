import type { NixDerivedPathString } from '@cupboard/nix';
import { formatCount, type Reporter } from '@cupboard/reporter';

/**
The most targets that the warning lists by name.
*/
const listedTargets = 10;

export interface UncheckedBuildInputs {
	/**
	The command that could not check the build inputs, as the warning names it.
	*/
	readonly actor: 'build-push' | 'the plan';
	/**
	What the warning calls each target.
	*/
	readonly noun: 'target' | 'retained target';
	readonly targets: readonly NixDerivedPathString[];
}

/**
Warns that the build inputs of `targets` were not checked. Each target refuses
substitution and needs a local build that has a build input or output whose
path is known only after a build. The walk leaves such a build out, as the
closure check does, so it checks none of that build's inputs.
*/
export function warnUncheckedBuildInputs(
	reporter: Pick<Reporter, 'warn'>,
	unchecked: UncheckedBuildInputs
): void {
	const { actor, noun, targets } = unchecked;

	if (targets.length === 0) {
		return;
	}

	const subject =
		targets.length === 1
			? `1 ${noun} that refuses substitution needs`
			: `${formatCount(targets.length)} ${noun}s that refuse substitution need`;
	const listed = targets.slice(0, listedTargets).join(' ');
	const others = targets.length - listedTargets;

	reporter.warn('cannot check every build input', {
		value: `${subject} a local build that has a build input or output whose path is known only after a build. Cupboard serves no realisations, so consumers build such a path themselves, and ${actor} checks none of the build inputs of such a local build, including the ones whose paths are known: ${listed}${others > 0 ? `, and ${formatCount(others)} more` : ''}`
	});
}
