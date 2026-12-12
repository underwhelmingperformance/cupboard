import { readFileSync } from 'node:fs';
import path from 'node:path';

import type { WorkerOptions } from 'miniflare';

/**
The `env` bindings of a Miniflare 5 Worker, keyed by binding name.
*/
export type WorkerEnv = NonNullable<WorkerOptions['config']['env']>;

/**
The triggers of a Miniflare 5 Worker.
*/
export type WorkerTriggers = NonNullable<WorkerOptions['config']['triggers']>;

/**
Plain string bindings as Miniflare 5 text `env` entries.
*/
export function textEnv(bindings: Readonly<Record<string, string>>): WorkerEnv {
	return Object.fromEntries(
		Object.entries(bindings).map(([name, value]) => [
			name,
			{ type: 'text', value }
		])
	);
}

/**
A single-module manifest for a bundled Worker script held in memory.
*/
export function scriptManifest(
	script: string
): NonNullable<WorkerOptions['config']['manifest']> {
	return {
		mainModule: 'worker.mjs',
		modules: { 'worker.mjs': { type: 'esm', contents: script } }
	};
}

/**
A single-module manifest for a bundled Worker entrypoint on disk. The bundle
directory stays the modules root, as it was for `scriptPath` in Miniflare 4.
*/
export function bundleManifest(
	directory: string,
	entrypoint: string
): NonNullable<WorkerOptions['config']['manifest']> {
	return {
		mainModule: entrypoint,
		modulesRoot: directory,
		modules: {
			[entrypoint]: {
				type: 'esm',
				contents: readFileSync(path.join(directory, entrypoint), 'utf8')
			}
		}
	};
}
