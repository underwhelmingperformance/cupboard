import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

import { byCodeUnit } from '@cupboard/nix-store/store-path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { z } from 'zod';

import { nixSystemRunners } from '../packages/nix/src/nix-systems.ts';

const run = promisify(execFile);
const dependencies = [
	'static',
	'unit',
	'server',
	'actions',
	'scripts',
	'e2e',
	'e2e-remote-store',
	'conformance'
];
const stepSchema = z.looseObject({
	run: z.string().optional(),
	env: z.record(z.string(), z.string()).optional()
});
const platformSchema = z.object({ system: z.string(), runner: z.string() });
const matrixSchema = z.object({ include: z.array(platformSchema) });
const strategySchema = z.looseObject({ matrix: matrixSchema });
const jobSchema = z.looseObject({
	if: z.string().optional(),
	'timeout-minutes': z.number().optional(),
	needs: z.array(z.string()).optional(),
	steps: z.array(stepSchema).optional(),
	strategy: strategySchema.optional()
});
const workflowSchema = z.object({ jobs: z.record(z.string(), jobSchema) });

async function workflow() {
	const source = await readFile(
		new URL('../.github/workflows/ci.yml', import.meta.url),
		'utf8'
	);
	const parsed: unknown = parse(source);
	return workflowSchema.parse(parsed);
}

describe('required source check', () => {
	it('requires every source tier and all conformance platforms without rerunning suites', async () => {
		const { jobs } = await workflow();
		expect({
			condition: jobs.check?.if,
			timeoutMinutes: jobs.check?.['timeout-minutes'],
			dependencies: jobs.check?.needs,
			conformanceNeeds: jobs.conformance?.needs,
			platforms: jobs.conformance?.strategy?.matrix.include
		}).toStrictEqual({
			condition: 'always()',
			timeoutMinutes: 1,
			dependencies,
			conformanceNeeds: ['static'],
			platforms: nixSystemRunners
		});
		expect(jobs.check?.steps).toStrictEqual([
			{
				env: { JOB_RESULTS: '${{ toJSON(needs) }}' },
				run: 'jq -e \'length > 0 and all(.[]; .result == "success")\' <<< "$JOB_RESULTS"'
			}
		]);
		for (const tier of dependencies) {
			expect(jobs[tier]).toBeDefined();
		}
		expect(
			Object.keys(jobs)
				.filter((job) =>
					[
						'binary',
						'flake',
						'pipeline-e2e',
						'action-e2e',
						'action-e2e-no-project'
					].includes(job)
				)
				.toSorted(byCodeUnit)
		).toStrictEqual([
			'action-e2e',
			'action-e2e-no-project',
			'binary',
			'flake',
			'pipeline-e2e'
		]);
	});

	it('prints the complete oracle failure in the job log', async () => {
		const { jobs } = await workflow();
		const step = jobs.conformance?.steps?.find((candidate) =>
			candidate.run?.startsWith('pnpm update:conformance-oracle')
		);

		expect(step).toStrictEqual({
			name: 'Check the generated oracle data',
			env: {
				NIX_SYSTEM: '${{ matrix.system }}',
				CUPBOARD_DEFER_ERROR_ANNOTATIONS: '1'
			},
			'timeout-minutes': 15,
			run: [
				'pnpm update:conformance-oracle --system "$NIX_SYSTEM"',
				'git diff --exit-code -- \\',
				'  tests/conformance/oracle.json \\',
				'  "packages/nix/src/setting-types.${NIX_SYSTEM}.generated.ts"',
				''
			].join('\n')
		});
	});

	it('limits every job to less than the merge queue check timeout', async () => {
		const { jobs } = await workflow();
		const mergeQueueCheckTimeoutMinutes = 60;

		expect(
			Object.entries(jobs)
				.filter(
					([, job]) =>
						(job['timeout-minutes'] ?? Infinity) >=
						mergeQueueCheckTimeoutMinutes
				)
				.map(([name]) => name)
		).toStrictEqual([]);
	});

	it.each(['success', 'failure', 'cancelled', 'skipped'])(
		'accepts only successful prerequisites (%s)',
		async (result) => {
			const { jobs } = await workflow();
			const command = jobs.check?.steps?.[0]?.run;
			if (command === undefined) {
				throw new Error('Missing required-check aggregation command');
			}
			let outcome = 'success';
			try {
				await run('bash', ['-e', '-c', command], {
					env: {
						...process.env,
						JOB_RESULTS: JSON.stringify({
							static: { result: 'success' },
							e2e: { result }
						})
					}
				});
			} catch {
				outcome = 'failure';
			}
			expect(outcome).toBe(result === 'success' ? 'success' : 'failure');
		}
	);
});
