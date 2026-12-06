import { readFileSync } from 'node:fs';
import path from 'node:path';

import { afterAll, describe, it } from 'vitest';

import {
	type NixOptions,
	type NixResult,
	type NixSettingTable,
	oracleFileName,
	oracleFilePath,
	type OracleRecord,
	type OracleSystem,
	parseOracleRecord,
	readNixSettingTable,
	readNixSystem,
	readNixVersion,
	resolveConformanceNixBinary,
	runNix
} from '../../scripts/conformance-oracle.ts';
import { withTemporaryDirectory } from '../support/filesystem.ts';
import { isolatedEnvironment } from '../support/nix.ts';

const repositoryRoot = path.resolve(import.meta.dirname, '..', '..');

export const recordedOracle: OracleRecord = parseOracleRecord(
	readFileSync(path.join(import.meta.dirname, oracleFileName), 'utf8')
);

export class OracleVersionDriftError extends Error {
	public readonly system: OracleSystem;
	public readonly recorded: string;
	public readonly resolved: string;
	constructor(system: OracleSystem, recorded: string, resolved: string) {
		super(
			`${oracleFilePath} records Nix version ${recorded} for ${system}, but ` +
				`the flake builds ${resolved}. Run \`pnpm update:conformance-oracle ` +
				`--system ${system}\` to refresh it.`
		);
		this.system = system;
		this.recorded = recorded;
		this.resolved = resolved;
		this.name = 'OracleVersionDriftError';
	}
}

/**
The Nix binary used as the reference for a conformance case. Every invocation
uses an environment supplied by the caller to select the fixture
configuration.
*/
export class Oracle {
	readonly #binary: string;
	public readonly outLink: string;
	public readonly system: OracleSystem;
	public readonly version: string;
	constructor(
		binary: string,
		/**
		The root owned by this test run.
		*/
		outLink: string,
		system: OracleSystem,
		version: string
	) {
		this.#binary = binary;
		this.outLink = outLink;
		this.system = system;
		this.version = version;
	}

	run(
		arguments_: readonly string[],
		options: NixOptions = {}
	): Promise<NixResult> {
		return runNix(this.#binary, arguments_, options);
	}

	/**
	Reads the setting types and infers the integer widths for this Nix.
	*/
	readSettingTable(): Promise<NixSettingTable> {
		return readNixSettingTable(this.#binary);
	}

	/**
	Runs a sibling tool from the resolved Nix installation, such as
	`nix-store`. Resolving the tool beside the `nix` binary avoids using a
	different Nix installation from `PATH`.
	*/
	runTool(
		tool: string,
		arguments_: readonly string[],
		options: NixOptions = {}
	): Promise<NixResult> {
		return runNix(
			path.join(path.dirname(this.#binary), tool),
			arguments_,
			options
		);
	}
}

type OracleResolution = {
	readonly releaseOutLink: () => void;
} & (
	| { readonly kind: 'available'; readonly oracle: Oracle }
	| { readonly kind: 'drifted'; readonly error: OracleVersionDriftError }
);

async function resolveOracle(): Promise<OracleResolution> {
	const { binary, outLink, releaseOutLink } =
		await resolveConformanceNixBinary(repositoryRoot);

	try {
		const { system, version } = await withTemporaryDirectory(
			'cupboard-conformance-version-',
			async (home) => {
				const environment = await isolatedEnvironment(home);
				const [system, version] = await Promise.all([
					readNixSystem(binary, environment),
					readNixVersion(binary, environment)
				]);

				return { system, version };
			}
		);

		if (version !== recordedOracle.versions[system]) {
			return {
				kind: 'drifted',
				releaseOutLink,
				error: new OracleVersionDriftError(
					system,
					recordedOracle.versions[system],
					version
				)
			};
		}

		return {
			kind: 'available',
			releaseOutLink,
			oracle: new Oracle(binary, outLink, system, version)
		};
	} catch (error) {
		releaseOutLink();
		throw error;
	}
}

// Resolving costs a flake build, so each test file does it once and every case
// in the file shares the resolved binary.
const resolution = await resolveOracle();

/**
Declares a suite that uses the pinned oracle and releases its root when the
suite ends. Each test file must declare exactly one such suite.

Use the test hook for cleanup. Vitest can terminate its forked workers with
SIGTERM, which does not run a process exit handler.

A machine that cannot build the oracle fails the suite, so a missing oracle
cannot produce a false pass. A machine that builds a version not in the record
reports a single failure instead: comparing our client against an unrecorded
`nix` would invalidate the recorded comparison target.
*/
export function describeConformance(
	name: string,
	body: (oracle: Oracle) => void
): void {
	if (resolution.kind === 'drifted') {
		const { error } = resolution;

		describe(name, () => {
			afterAll(resolution.releaseOutLink);

			it('uses the Nix version recorded by the oracle', () => {
				throw error;
			});
		});

		return;
	}

	const { oracle } = resolution;

	describe(name, () => {
		afterAll(resolution.releaseOutLink);

		body(oracle);
	});
}
