import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { Writable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
	type BuildPushPhase,
	buildPushPhases,
	createGithubReporter,
	createReporter,
	formatCount,
	formatDuration,
	formatTimestamp,
	MalformedResultLineError,
	parseReporterResults,
	type Reporter,
	type ReporterMode,
	ResultLink,
	ResultTable,
	wasErrorReported
} from './reporter.ts';

class ReporterTestError extends Error {
	public readonly code: string;
	constructor(code: string) {
		super('reporter test failure');
		this.code = code;
	}
}

function expectReporterTestError(
	error: unknown
): asserts error is ReporterTestError {
	expect(error).toBeInstanceOf(ReporterTestError);
}

// Waits for a phase that either succeeds or fails with a ReporterTestError.
async function settleWithTestError(phase: Promise<unknown>): Promise<void> {
	try {
		await phase;
	} catch (error) {
		expectReporterTestError(error);
	}
}

function twoLevelFailure(): Error {
	return new Error('the step failed', {
		cause: new RangeError('the value is too big', {
			cause: new TypeError('the key has the wrong type')
		})
	});
}

describe('formatDuration', () => {
	it.each([
		[0, '0ms'],
		[750, '750ms'],
		[999, '999ms'],
		[1000, '1.0s'],
		[1500, '1.5s'],
		[59_900, '59.9s'],
		[60_000, '1m 0.0s'],
		[65_000, '1m 5.0s'],
		[90_000, '1m 30.0s']
	])('formats %ims as %s', (milliseconds, expected) => {
		expect(formatDuration(milliseconds)).toBe(expected);
	});
});

describe('formatCount', () => {
	it.each([
		[0, '0'],
		[42, '42'],
		[1000, '1,000'],
		[1_234_567, '1,234,567']
	])('groups %i as %s', (count, expected) => {
		expect(formatCount(count)).toBe(expected);
	});
});

describe('formatTimestamp', () => {
	it.each([
		['2026-06-13T14:30:45.123Z', '2026-06-13 14:30 UTC'],
		['2026-01-02T03:04:05.000Z', '2026-01-02 03:04 UTC'],
		['2026-06-13T14:30:00+02:00', '2026-06-13 12:30 UTC'],
		['not a date', 'not a date']
	])('renders %s as %s', (value, expected) => {
		expect(formatTimestamp(value)).toBe(expected);
	});
});

describe('createReporter', () => {
	it('emits a successful phase with its facts and return value', async () => {
		const { events, reporter } = jsonReporter();

		const value = await reporter.phase('Building', (phase) => {
			phase.fact('files', 3);
			return 'done';
		});

		expect(value).toBe('done');
		expect(withoutDurations(events())).toStrictEqual([
			{
				durationMs: 'number',
				event: 'phase',
				facts: { files: '3' },
				label: 'Building',
				status: 'ok'
			}
		]);
	});

	it('emits throttled interim progress events while a long phase runs', async () => {
		let clock = 0;
		const { events, reporter } = jsonReporter(() => clock);

		const value = await reporter.phase('Fetching', (phase) => {
			phase.fact('rows', '1k');
			clock = 2000;
			phase.fact('rows', '2k');
			clock = 2500;
			phase.fact('rows', '3k');
			clock = 4000;
			phase.fact('rows', '4k');
			return 'done';
		});

		expect(value).toBe('done');
		expect(withoutDurations(events())).toStrictEqual([
			{
				event: 'progress',
				label: 'Fetching',
				durationMs: 'number',
				facts: { rows: '2k' }
			},
			{
				event: 'progress',
				label: 'Fetching',
				durationMs: 'number',
				facts: { rows: '4k' }
			},
			{
				durationMs: 'number',
				event: 'phase',
				facts: { rows: '4k' },
				label: 'Fetching',
				status: 'ok'
			}
		]);
	});

	it('emits a warning raised inside a phase as its own warn event', async () => {
		const { events, reporter } = jsonReporter();

		const value = await reporter.phase('Uploading', (phase) => {
			phase.warn('upload failed', { value: 'abc: timeout' });
			phase.fact('paths', 1);
			return 'done';
		});

		expect(value).toBe('done');
		expect(withoutDurations(events())).toStrictEqual([
			{ event: 'warn', label: 'upload failed', value: 'abc: timeout' },
			{
				durationMs: 'number',
				event: 'phase',
				facts: { paths: '1' },
				label: 'Uploading',
				status: 'ok'
			}
		]);
	});

	it('emits a warning raised inside a steps task as its own warn event', async () => {
		const { events, reporter } = jsonReporter();

		await reporter.steps('Attestations', (log) => {
			log.warn('pending verification');
			return 0;
		});

		expect(withoutDurations(events())).toStrictEqual([
			{ event: 'warn', label: 'pending verification' },
			{
				durationMs: 'number',
				event: 'phase',
				groups: [],
				label: 'Attestations',
				status: 'ok'
			}
		]);
	});

	it('emits a failed phase and rethrows', async () => {
		const { events, reporter } = jsonReporter();
		const failure = new ReporterTestError('build-failed');

		let error: unknown;
		try {
			await reporter.phase('Building', () => Promise.reject(failure));
		} catch (error_: unknown) {
			error = error_;
		}

		expectReporterTestError(error);
		expect({
			error: { code: error.code },
			events: withoutErrorDetail(events())
		}).toStrictEqual({
			error: { code: 'build-failed' },
			events: [
				{
					durationMs: 'number',
					error: 'string',
					event: 'phase',
					label: 'Building',
					status: 'failed'
				}
			]
		});
	});

	it('emits a progress phase with its total, completed count and facts', async () => {
		const { events, reporter } = jsonReporter();

		const value = await reporter.progress(
			'Uploading',
			{ total: 100 },
			(bar) => {
				bar.advance(40);
				bar.advance(60);
				bar.fact('blobs', '2/2');
				return 'uploaded';
			}
		);

		expect(value).toBe('uploaded');
		expect(withoutDurations(events())).toStrictEqual([
			{
				durationMs: 'number',
				event: 'phase',
				label: 'Uploading',
				status: 'ok',
				total: 100,
				completed: 100,
				facts: { blobs: '2/2' }
			}
		]);
	});

	it('emits throttled interim progress events while a long phase runs', async () => {
		let clock = 0;
		const { events, reporter } = jsonReporter(() => clock);

		const value = await reporter.progress(
			'Preparing',
			{ total: 100 },
			(bar) => {
				bar.advance(10);
				clock = 2000;
				bar.advance(10);
				clock = 2500;
				bar.advance(10);
				clock = 4000;
				bar.fact('rate', '5/s');
				bar.advance(10);
				return 'prepared';
			}
		);

		expect(value).toBe('prepared');
		expect(withoutDurations(events())).toStrictEqual([
			{
				event: 'progress',
				label: 'Preparing',
				durationMs: 'number',
				total: 100,
				completed: 20,
				facts: {}
			},
			{
				event: 'progress',
				label: 'Preparing',
				durationMs: 'number',
				total: 100,
				completed: 40,
				facts: { rate: '5/s' }
			},
			{
				event: 'phase',
				label: 'Preparing',
				status: 'ok',
				durationMs: 'number',
				total: 100,
				completed: 40,
				facts: { rate: '5/s' }
			}
		]);
	});

	it('emits a failed progress phase with the bytes completed so far', async () => {
		const { events, reporter } = jsonReporter();
		const failure = new ReporterTestError('progress-failed');

		let error: unknown;
		try {
			await reporter.progress('Uploading', { total: 100 }, (bar) => {
				bar.advance(30);
				throw failure;
			});
		} catch (error_: unknown) {
			error = error_;
		}

		expectReporterTestError(error);
		expect({
			error: { code: error.code },
			events: withoutErrorDetail(events())
		}).toStrictEqual({
			error: { code: 'progress-failed' },
			events: [
				{
					durationMs: 'number',
					event: 'phase',
					label: 'Uploading',
					status: 'failed',
					total: 100,
					completed: 30,
					facts: {},
					error: 'string'
				}
			]
		});
	});

	it('emits a steps phase with its groups and messages', async () => {
		const { events, reporter } = jsonReporter();

		const value = await reporter.steps('Attestations', (log) => {
			const read = log.group('read');
			read.message('opening');
			read.success('3 bundles');

			const upload = log.group('upload');
			upload.error('network down');

			log.message('done');
			return 7;
		});

		expect(value).toBe(7);
		expect(withoutDurations(events())).toStrictEqual([
			{
				durationMs: 'number',
				event: 'phase',
				label: 'Attestations',
				status: 'ok',
				groups: [
					{ name: 'read', status: 'ok', messages: ['opening', '3 bundles'] },
					{ name: 'upload', status: 'failed', messages: ['network down'] }
				],
				messages: ['done']
			}
		]);
	});

	it('emits a failed steps phase and rethrows', async () => {
		const { events, reporter } = jsonReporter();
		const failure = new ReporterTestError('steps-failed');

		let error: unknown;
		try {
			await reporter.steps('Attestations', (log) => {
				log.group('read').message('opening');
				throw failure;
			});
		} catch (error_: unknown) {
			error = error_;
		}

		expectReporterTestError(error);
		expect({
			error: { code: error.code },
			events: withoutErrorDetail(events())
		}).toStrictEqual({
			error: { code: 'steps-failed' },
			events: [
				{
					durationMs: 'number',
					event: 'phase',
					label: 'Attestations',
					status: 'failed',
					groups: [{ name: 'read', status: 'open', messages: ['opening'] }],
					error: 'string'
				}
			]
		});
	});

	it('emits result, warn, and info events', () => {
		const { events, reporter } = jsonReporter();

		reporter.result({
			kind: 'push-summary',
			data: { uploaded: 5, bytes: 1024 },
			rows: [
				{ label: 'paths', value: '5' },
				{ label: 'bytes', value: '1,024' }
			]
		});
		reporter.warn('skipped', { value: 'already present' });
		reporter.warn('detached');
		reporter.info('all done');

		expect(events()).toStrictEqual([
			{
				event: 'result',
				kind: 'push-summary',
				data: { uploaded: 5, bytes: 1024 }
			},
			{ event: 'warn', label: 'skipped', value: 'already present' },
			{ event: 'warn', label: 'detached' },
			{ event: 'info', message: 'all done' }
		]);
	});

	it.each([
		{
			outcome: 'ok',
			run: () => 'created',
			phaseEvent: { facts: {} }
		},
		{
			outcome: 'failed',
			run: () => {
				throw new ReporterTestError('create-failed');
			},
			phaseEvent: { error: expect.any(String) as unknown }
		}
	])(
		'emits the result of a phase that ends $outcome after the phase event',
		async ({ outcome, run, phaseEvent }) => {
			const { events, reporter } = jsonReporter();

			await settleWithTestError(
				reporter.phase('Creating cache', (phase) => {
					phase.result({
						kind: 'cache',
						title: 'Cache',
						data: { name: 'pr-454' },
						rows: [{ label: 'Cache', value: 'pr-454' }]
					});

					return run();
				})
			);

			expect(withoutDurations(events())).toStrictEqual([
				{
					durationMs: 'number',
					event: 'phase',
					label: 'Creating cache',
					status: outcome,
					...phaseEvent
				},
				{ event: 'result', kind: 'cache', data: { name: 'pr-454' } }
			]);
		}
	);

	const buildPushPhaseCases: readonly {
		readonly phase: BuildPushPhase;
		readonly label: string;
		readonly facts: Readonly<Record<string, string | number>>;
		readonly expected: Readonly<Record<string, string>>;
	}[] = [
		{
			phase: 'build',
			label: 'Building',
			facts: { store: 'daemon', 'exit status': 0 },
			expected: { store: 'daemon', 'exit status': '0' }
		},
		{
			phase: 'queue',
			label: 'Queueing completed paths',
			facts: { depth: 4 },
			expected: { depth: '4' }
		},
		{
			phase: 'upload',
			label: 'Uploading missing NARs',
			facts: { uploaded: 3, skipped: 2 },
			expected: { uploaded: '3', skipped: '2' }
		},
		{
			phase: 'reconcile',
			label: 'Reconciling build results',
			facts: { targets: 2, intermediates: 5 },
			expected: { targets: '2', intermediates: '5' }
		},
		{
			phase: 'retention',
			label: 'Recording retention',
			facts: { roots: 1 },
			expected: { roots: '1' }
		}
	];

	it.each(buildPushPhaseCases)(
		'emits the build-push $phase phase under its label',
		async ({ phase, label, facts, expected }) => {
			const { events, reporter } = jsonReporter();

			const value = await reporter.phase(buildPushPhases[phase], (context) => {
				for (const [factLabel, factValue] of Object.entries(facts)) {
					context.fact(factLabel, factValue);
				}

				return 'done';
			});

			expect({ value, events: withoutDurations(events()) }).toStrictEqual({
				value: 'done',
				events: [
					{
						durationMs: 'number',
						event: 'phase',
						facts: expected,
						label,
						status: 'ok'
					}
				]
			});
		}
	);

	it('emits the build summary result with only its machine fields', () => {
		const { events, reporter } = jsonReporter();
		const summary = {
			store: 'daemon',
			targetPaths: 2,
			intermediatePaths: 5,
			queueDepth: 3,
			uploadedPaths: 4,
			skipped: 3,
			childExitStatus: 0,
			unconfirmedPaths: [`/nix/store/${'0'.repeat(32)}-app`]
		};

		reporter.result({
			kind: 'build-summary',
			data: summary,
			rows: [
				{ label: 'Uploaded paths', value: '4' },
				{ label: 'Skipped', value: '3' }
			]
		});

		expect(events()).toStrictEqual([
			{ event: 'result', kind: 'build-summary', data: summary }
		]);
	});

	it('writes data to out and errors to the event stream', () => {
		const { events, payloads, reporter } = jsonReporter();

		reporter.data('{"public_key":"abc"}');
		reporter.error(new RangeError('too big'));

		expect({ payloads: payloads(), events: events() }).toStrictEqual({
			payloads: ['{"public_key":"abc"}\n'],
			events: [{ event: 'error', name: 'RangeError', message: 'too big' }]
		});
	});

	it('includes the cause chain in the JSON error event', () => {
		const { events, reporter } = jsonReporter();

		reporter.error(twoLevelFailure());

		expect(events()).toStrictEqual([
			{
				event: 'error',
				name: 'Error',
				message: 'the step failed',
				causes: [
					'RangeError: the value is too big',
					'TypeError: the key has the wrong type'
				]
			}
		]);
	});

	it('preserves a machine-readable error code in JSON', () => {
		const { events, reporter } = jsonReporter();

		reporter.error(new ReporterTestError('parser.optionMissingArgument'));

		expect(events()).toStrictEqual([
			{
				event: 'error',
				name: 'Error',
				message: 'reporter test failure',
				code: 'parser.optionMissingArgument'
			}
		]);
	});
});

describe('createGithubReporter', () => {
	it('prints a deferred child failure without an error annotation', () => {
		const sink = captureStream();
		const reporter = createGithubReporter({
			stream: sink.stream,
			environment: { CUPBOARD_DEFER_ERROR_ANNOTATIONS: '1' }
		});
		reporter.error(new Error('target builder failed'));
		expect(sink.lines()).toStrictEqual(['target builder failed\n']);
	});

	it('projects human labels and hides diagnostic facts without changing JSON', async () => {
		const human = captureStream();
		const machine = captureStream();
		const github = createGithubReporter({ stream: human.stream });
		const json = createReporter({ stream: machine.stream });

		for (const reporter of [github, json]) {
			await reporter.phase(
				'Negotiating',
				(phase) => {
					phase.fact('credits', 5, { level: 'debug' });
					phase.fact('servable', 3, { humanLabel: 'Available paths' });
				},
				{ humanLabel: 'Checking paths' }
			);
			reporter.info('internal continuation', {
				humanMessage: 'Work continues'
			});
			reporter.info('cursor 42', { level: 'debug' });
		}

		expect(human.lines().join('')).toContain('Checking paths');
		expect(human.lines().join('')).toContain('Available paths: 3');
		expect(human.lines().join('')).toContain('Work continues');
		expect(human.lines().join('')).not.toMatch(
			/credits|cursor|internal continuation/
		);
		expect(
			withoutDurations(
				machine
					.lines()
					.join('')
					.trim()
					.split('\n')
					.map((line): unknown => JSON.parse(line))
			)
		).toStrictEqual([
			{
				event: 'phase',
				label: 'Negotiating',
				status: 'ok',
				durationMs: 'number',
				facts: { credits: '5', servable: '3' }
			},
			{ event: 'info', message: 'internal continuation' },
			{ event: 'info', message: 'cursor 42' }
		]);
	});
	let written: string[];
	let captured: string[];

	beforeEach(() => {
		written = [];
		captured = [];
		vi.stubEnv('GITHUB_ACTIONS', 'true');
		vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
			written.push(String(chunk));
			return true;
		});
		vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
			captured.push(String(chunk));
			return true;
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	it.each([
		{
			name: 'writes a warning annotation with a value',
			run: (reporter: Reporter) => {
				reporter.warn('skipped', { value: 'already present' });
			},
			expected: ['::warning::skipped: already present\n']
		},
		{
			name: 'writes a warning annotation without a value',
			run: (reporter: Reporter) => {
				reporter.warn('detached');
			},
			expected: ['::warning::detached\n']
		},
		{
			name: 'writes info as a plain line',
			run: (reporter: Reporter) => {
				reporter.info('all done');
			},
			expected: ['all done\n']
		},
		{
			name: 'writes success as a notice annotation',
			run: (reporter: Reporter) => {
				reporter.success('saved');
			},
			expected: ['::notice::saved\n']
		},
		{
			name: 'writes a step as a plain line',
			run: (reporter: Reporter) => {
				reporter.step('queued');
			},
			expected: ['queued\n']
		},
		{
			name: 'writes result rows as label: value lines',
			run: (reporter: Reporter) => {
				reporter.result({
					kind: 'push-summary',
					data: { uploaded: 5 },
					rows: [
						{ label: 'paths', value: '5' },
						{ label: 'bytes', value: '1,024' }
					]
				});
			},
			expected: ['paths: 5\n', 'bytes: 1,024\n']
		},
		{
			name: 'writes the empty message for an empty result',
			run: (reporter: Reporter) => {
				reporter.result({
					kind: 'tenant-list',
					data: [],
					rows: [],
					empty: 'No tenants.'
				});
			},
			expected: ['No tenants.\n']
		},
		{
			name: 'writes the empty message for a result whose table has no rows',
			run: (reporter: Reporter) => {
				reporter.result({
					kind: 'cohort',
					data: [],
					rows: [],
					table: ResultTable.of([{ key: 'attribute', label: 'Attribute' }], []),
					empty: 'No targets.'
				});
			},
			expected: ['No targets.\n']
		}
	])('$name', ({ run, expected }) => {
		run(createGithubReporter());

		expect({ written, captured }).toStrictEqual({
			written: expected,
			captured: []
		});
	});

	it('writes data alone to stdout, apart from the rendering', async () => {
		const reporter = createGithubReporter();

		await reporter.phase('Reading public key', () => {
			reporter.data('cupboard-acme-1:abc');
		});

		expect({ written, captured }).toStrictEqual({
			written: ['::group::Reading public key\n', '::endgroup::\n'],
			captured: ['cupboard-acme-1:abc\n']
		});
	});

	it('writes a phase as a group with its final facts', async () => {
		const value = await createGithubReporter().phase('Building', (phase) => {
			phase.fact('files', 3);
			return 'done';
		});

		expect(value).toBe('done');
		expect(written).toStrictEqual([
			'::group::Building\n',
			'files: 3\n',
			'::endgroup::\n'
		]);
	});

	it('writes throttled phase facts before the phase completes', async () => {
		let clock = 0;
		const finished = Promise.withResolvers<string>();
		const report = Promise.withResolvers<(checked: string) => void>();
		const pending = createGithubReporter({ now: () => clock }).phase(
			'Checking tenant dependency metadata',
			(phase) => {
				phase.fact('source', 'https://cache.example/t/acme');
				report.resolve((checked) => {
					phase.fact('checked', checked);
				});
				return finished.promise;
			}
		);
		const update = await report.promise;
		clock = 1999;
		update('1/3');
		expect(written).toStrictEqual([
			'::group::Checking tenant dependency metadata\n'
		]);
		clock = 2000;
		update('2/3');
		await Promise.resolve();
		expect(written).toStrictEqual([
			'::group::Checking tenant dependency metadata\n',
			'source: https://cache.example/t/acme\n',
			'checked: 2/3\n',
			'Elapsed: 2.0s\n'
		]);
		clock = 2500;
		update('3/3');
		finished.resolve('done');
		expect(await pending).toBe('done');
		expect(written).toStrictEqual([
			'::group::Checking tenant dependency metadata\n',
			'source: https://cache.example/t/acme\n',
			'checked: 2/3\n',
			'Elapsed: 2.0s\n',
			'source: https://cache.example/t/acme\n',
			'checked: 3/3\n',
			'::endgroup::\n'
		]);
	});

	it('writes the complete synchronous progress snapshot before phase completion', async () => {
		let clock = 0;
		const finished = Promise.withResolvers<string>();
		const initial = {
			source: 'cache-a',
			mode: 'discovering',
			checked: '0/2',
			found: 0
		};
		type SnapshotUpdate = (snapshot: typeof initial) => void;
		const report = Promise.withResolvers<SnapshotUpdate>();
		const pending = createGithubReporter({ now: () => clock }).phase(
			'Checking tenant dependency metadata',
			(phase) => {
				const update = (snapshot: typeof initial): void => {
					phase.fact('traceId', 'client-trace');
					phase.fact('source', snapshot.source);
					phase.fact('mode', snapshot.mode);
					phase.fact('checked', snapshot.checked);
					phase.fact('found', snapshot.found);
					phase.fact('requests', snapshot.found + 1);
				};
				update(initial);
				report.resolve(update);
				return finished.promise;
			}
		);
		const update = await report.promise;

		clock = 2000;
		update({ source: 'cache-b', mode: 'bulk', checked: '1/2', found: 1 });
		await Promise.resolve();
		expect(written).toStrictEqual([
			'::group::Checking tenant dependency metadata\n',
			'traceId: client-trace\n',
			'source: cache-b\n',
			'mode: bulk\n',
			'checked: 1/2\n',
			'found: 1\n',
			'requests: 2\n',
			'Elapsed: 2.0s\n'
		]);

		finished.resolve('done');
		await pending;
	});

	it('cancels a queued progress snapshot when the phase throws synchronously', async () => {
		let clock = 0;
		const failure = new ReporterTestError('metadata-failed');

		await expect(
			createGithubReporter({ now: () => clock }).phase('Checking', (phase) => {
				clock = 2000;
				phase.fact('source', 'cache-a');
				phase.fact('checked', '1/2');
				throw failure;
			})
		).rejects.toBe(failure);
		await Promise.resolve();

		expect(normaliseErrors(written)).toStrictEqual([
			'::group::Checking\n',
			'source: cache-a\n',
			'checked: 1/2\n',
			'::error::\n',
			'::endgroup::\n'
		]);
	});

	it.each([
		{
			outcome: 'ok',
			run: () => 'created',
			annotations: []
		},
		{
			outcome: 'failed',
			run: () => {
				throw new ReporterTestError('create-failed');
			},
			annotations: ['::error::\n']
		}
	])(
		'writes the result of a phase that ends $outcome inside its group',
		async ({ run, annotations }) => {
			await settleWithTestError(
				createGithubReporter().phase('Creating cache', (phase) => {
					phase.fact('access', 'private');
					phase.result({
						kind: 'cache',
						title: 'Cache',
						data: { name: 'pr-454' },
						rows: [
							{ label: 'Cache', value: 'pr-454' },
							{ label: 'Access', value: 'private' }
						]
					});

					return run();
				})
			);

			expect(normaliseErrors(written)).toStrictEqual([
				'::group::Creating cache\n',
				'access: private\n',
				'Cache\n',
				'Cache: pr-454\n',
				'Access: private\n',
				...annotations,
				'::endgroup::\n'
			]);
		}
	);

	it.each([
		{
			name: 'phase',
			run: (reporter: Reporter, advance: () => void) =>
				reporter.phase('Checking retention roots', (phase) => {
					phase.fact('cursor', 42, { level: 'debug' });
					advance();
				})
		},
		{
			name: 'steps',
			run: (reporter: Reporter, advance: () => void) =>
				reporter.steps('Checking retention roots', (log) => {
					log.message('cursor 42', { level: 'debug' });
					advance();
				})
		}
	])(
		'writes the duration of a $name that has nothing else to show',
		async ({ run }) => {
			let clock = 0;

			await run(createGithubReporter({ now: () => clock }), () => {
				clock = 1500;
			});

			expect(written).toStrictEqual([
				'::group::Checking retention roots\n',
				'Completed in 1.5s\n',
				'::endgroup::\n'
			]);
		}
	);

	it('writes a result table as aligned columns after the rows', () => {
		createGithubReporter().result({
			kind: 'cohort',
			title: 'Cohort',
			data: {},
			rows: [{ label: 'System', value: 'x86_64-linux' }],
			table: ResultTable.of(
				[
					{ key: 'attribute', label: 'Attribute' },
					{ key: 'outcome', label: 'Outcome' }
				],
				[
					{ attribute: 'hello', outcome: 'published' },
					{ attribute: 'checks.fmt', outcome: 'failed' }
				]
			)
		});

		expect(written).toStrictEqual([
			'Cohort\n',
			'System: x86_64-linux\n',
			'Attribute   Outcome\n',
			'hello       published\n',
			'checks.fmt  failed\n'
		]);
	});

	it('writes a link cell as its text and URL, and code after the table', () => {
		const release = new URL('https://github.com/acme/app/releases/tag/vX.Y.Z');

		createGithubReporter().result({
			kind: 'settings',
			title: 'Settings',
			data: {},
			rows: [],
			table: ResultTable.of(
				[
					{ key: 'setting', label: 'Setting' },
					{ key: 'value', label: 'Value' }
				],
				[
					{
						setting: 'Cupboard',
						value: new ResultLink('vX.Y.Z', release)
					},
					{ setting: 'Cache', value: 'default' }
				]
			),
			code: 'extra-substituters = https://cupboard.example.workers.dev/acme\n'
		});

		expect(written).toStrictEqual([
			'Settings\n',
			'Setting   Value\n',
			'Cupboard  vX.Y.Z (https://github.com/acme/app/releases/tag/vX.Y.Z)\n',
			'Cache     default\n',
			'extra-substituters = https://cupboard.example.workers.dev/acme\n'
		]);
	});

	it('writes a note after the code, with each link as its text and URL', () => {
		const guide = new URL('https://github.com/acme/app/blob/main/guide.md');

		createGithubReporter().result({
			kind: 'nix-config',
			title: 'nix.conf',
			data: {},
			rows: [],
			code: 'extra-substituters = https://cupboard.example.workers.dev/acme',
			note: [
				'Readers also need a credential. See ',
				new ResultLink('the guide', guide),
				'.'
			]
		});

		expect(written).toStrictEqual([
			'nix.conf\n',
			'extra-substituters = https://cupboard.example.workers.dev/acme\n',
			'Readers also need a credential. See the guide (https://github.com/acme/app/blob/main/guide.md).\n'
		]);
	});

	it('writes a phase error before closing its group', async () => {
		const failure = new ReporterTestError('build-failed');

		let error: unknown;
		try {
			await createGithubReporter().phase('Building', () =>
				Promise.reject(failure)
			);
		} catch (error_: unknown) {
			error = error_;
		}

		expectReporterTestError(error);
		expect({
			alreadyReported: wasErrorReported(error),
			output: normaliseErrors(written)
		}).toStrictEqual({
			alreadyReported: true,
			output: ['::group::Building\n', '::error::\n', '::endgroup::\n']
		});
	});

	it('marks a primitive failure as already reported', async () => {
		const failure = 'build failed';
		const rejected = Promise.withResolvers<never>();
		rejected.reject(failure);

		let error: unknown;
		try {
			await createGithubReporter().phase('Building', () => rejected.promise);
		} catch (error_: unknown) {
			error = error_;
		}

		expect({
			alreadyReported: wasErrorReported(error),
			message: error instanceof Error ? error.message : undefined,
			output: written
		}).toStrictEqual({
			alreadyReported: true,
			message: failure,
			output: [
				'::group::Building\n',
				'::error::build failed\n',
				'::endgroup::\n'
			]
		});
	});

	it('reports independent primitive failures with the same value', async () => {
		const reporter = createGithubReporter();

		for (const label of ['Building', 'Publishing']) {
			const rejected = Promise.withResolvers<never>();
			rejected.reject('same failure');

			try {
				await reporter.phase(label, () => rejected.promise);
			} catch {
				// Each phase reports its own failure before propagating it.
			}
		}

		expect(written).toStrictEqual([
			'::group::Building\n',
			'::error::same failure\n',
			'::endgroup::\n',
			'::group::Publishing\n',
			'::error::same failure\n',
			'::endgroup::\n'
		]);
	});

	it('emits workflow syntax when GitHub mode was explicitly selected', () => {
		vi.stubEnv('GITHUB_ACTIONS', '');

		createGithubReporter().warn('still annotated');

		expect(written).toStrictEqual(['::warning::still annotated\n']);
	});

	it.each([
		{
			name: 'progress',
			run: (reporter: Reporter, failure: Error) =>
				reporter.progress('Uploading', { total: 1 }, () => {
					throw failure;
				})
		},
		{
			name: 'steps',
			run: (reporter: Reporter, failure: Error) =>
				reporter.steps('Attestations', () => {
					throw failure;
				})
		}
	])(
		'marks a failure annotated by $name as already reported',
		async ({ run }) => {
			const failure = new ReporterTestError('failed');

			await expect(run(createGithubReporter(), failure)).rejects.toBe(failure);

			expect(wasErrorReported(failure)).toBe(true);
		}
	);

	it('emits throttled interim lines and a final summary for progress', async () => {
		let clock = 0;
		const value = await createGithubReporter({ now: () => clock }).progress(
			'Uploading',
			{ total: 100 },
			(bar) => {
				bar.advance(10);
				clock = 2000;
				bar.advance(10);
				clock = 2500;
				bar.advance(10);
				clock = 4000;
				bar.advance(10);
				return 'uploaded';
			}
		);

		expect(value).toBe('uploaded');
		expect(written).toStrictEqual([
			'::group::Uploading\n',
			'Uploading: 20/100\n',
			'Uploading: 40/100\n',
			'::endgroup::\n'
		]);
	});

	it('does not repeat progress when no more units have completed', async () => {
		let clock = 0;

		await createGithubReporter({ now: () => clock }).progress(
			'Uploading',
			{ total: 100 },
			(bar) => {
				clock = 2000;
				bar.advance(10);
				clock = 4000;
				bar.advance(0);
			}
		);

		expect(written).toStrictEqual([
			'::group::Uploading\n',
			'Uploading: 10/100\n',
			'::endgroup::\n'
		]);
	});

	it('writes step groups and messages as nested lines', async () => {
		const value = await createGithubReporter().steps('Attestations', (log) => {
			const read = log.group('read');
			read.message('opening');
			read.success('3 bundles');
			log.message('done');
			return 7;
		});

		expect(value).toBe(7);
		expect(written).toStrictEqual([
			'::group::Attestations\n',
			'read:\n',
			'  opening\n',
			'  3 bundles\n',
			'done\n',
			'::endgroup::\n'
		]);
	});

	it('writes an error annotation', () => {
		createGithubReporter().error(new RangeError('too big'));

		expect(normaliseErrors(written)).toStrictEqual(['::error::\n']);
	});

	// With `GITHUB_ACTIONS=true`, newlines are escaped so GitHub receives the
	// complete cause chain in one annotation.
	it('annotates the cause chain of a failure as one escaped line', () => {
		createGithubReporter().error(twoLevelFailure());

		expect(written).toStrictEqual([
			'::error::the step failed' +
				'%0A  RangeError: the value is too big' +
				'%0A  TypeError: the key has the wrong type\n'
		]);
	});
});

describe('ResultTable', () => {
	it('orders each row by the columns', () => {
		const table = ResultTable.of(
			[
				{ key: 'outcome', label: 'Outcome' },
				{ key: 'attribute', label: 'Attribute' }
			],
			[
				{ attribute: 'hello', outcome: 'published' },
				{ outcome: 'failed', attribute: 'checks.fmt' }
			]
		);

		expect({ columns: table.columns, rows: table.rows }).toStrictEqual({
			columns: ['Outcome', 'Attribute'],
			rows: [
				['published', 'hello'],
				['failed', 'checks.fmt']
			]
		});
	});
});

const summaryFile = '/runner/_temp/_runner_file_commands/step_summary';

function summaryReporter(
	environment: Readonly<Record<string, string | undefined>>
): {
	readonly appended: { readonly path: string; readonly text: string }[];
	readonly reporter: Reporter;
} {
	const appended: { readonly path: string; readonly text: string }[] = [];

	return {
		appended,
		reporter: createGithubReporter({
			stream: captureStream().stream,
			environment,
			appendFile: (file, text) => {
				appended.push({ path: file, text });
			}
		})
	};
}

describe('job summary', () => {
	it('appends a marked result as a heading and markdown tables', () => {
		const { appended, reporter } = summaryReporter({
			GITHUB_STEP_SUMMARY: summaryFile
		});

		reporter.result({
			kind: 'cohort',
			title: 'Cohort x86_64-linux',
			data: {},
			jobSummary: true,
			rows: [
				{ label: 'Runner', value: 'nixbuild.net' },
				{ label: '', value: '' },
				{ label: 'Duration', value: '4m 2.0s' }
			],
			table: ResultTable.of(
				[
					{ key: 'attribute', label: 'Attribute' },
					{ key: 'outcome', label: 'Outcome' }
				],
				[
					{ attribute: 'hello', outcome: 'published' },
					{ attribute: 'checks.fmt', outcome: 'failed' }
				]
			)
		});

		expect(appended).toStrictEqual([
			{
				path: summaryFile,
				text: [
					String.raw`### Cohort x86\_64-linux`,
					'',
					'|  |  |',
					'| --- | --- |',
					'| Runner | nixbuild.net |',
					'| Duration | 4m 2.0s |',
					'',
					'| Attribute | Outcome |',
					'| --- | --- |',
					'| hello | published |',
					'| checks.fmt | failed |',
					'',
					''
				].join('\n')
			}
		]);
	});

	it('renders a link cell as a markdown link and escapes only its text', () => {
		const { appended, reporter } = summaryReporter({
			GITHUB_STEP_SUMMARY: summaryFile
		});
		const release = new URL(
			'https://github.com/acme/app_x/releases/tag/v1.2.3_rc1?a=b|c&d'
		);

		reporter.result({
			kind: 'settings',
			title: 'Settings',
			data: {},
			jobSummary: true,
			rows: [],
			table: ResultTable.of(
				[
					{ key: 'setting', label: 'Setting' },
					{ key: 'value', label: 'Value' }
				],
				[
					{
						setting: 'Cupboard',
						value: new ResultLink('v1.2.3_rc1', release)
					}
				]
			)
		});

		expect(appended).toStrictEqual([
			{
				path: summaryFile,
				text: [
					'### Settings',
					'',
					'| Setting | Value |',
					'| --- | --- |',
					String.raw`| Cupboard | [v1.2.3\_rc1](<https://github.com/acme/app_x/releases/tag/v1.2.3_rc1?a=b%7Cc&d>) |`,
					'',
					''
				].join('\n')
			}
		]);
	});

	it.each([
		{
			name: 'code',
			code: 'extra-substituters = https://cupboard.example.workers.dev/acme\nextra-trusted-public-keys = cupboard-acme-1:abc=\n',
			block: [
				'```',
				'extra-substituters = https://cupboard.example.workers.dev/acme',
				'extra-trusted-public-keys = cupboard-acme-1:abc=',
				'```'
			]
		},
		{
			name: 'code that contains a fence',
			code: 'a\n````\nb',
			block: ['`````', 'a', '````', 'b', '`````']
		}
	])('appends $name as a fenced block after the tables', ({ code, block }) => {
		const { appended, reporter } = summaryReporter({
			GITHUB_STEP_SUMMARY: summaryFile
		});

		reporter.result({
			kind: 'nix-config',
			title: 'nix.conf',
			data: {},
			jobSummary: true,
			rows: [{ label: 'Cache', value: 'default' }],
			code
		});

		expect(appended).toStrictEqual([
			{
				path: summaryFile,
				text: [
					'### nix.conf',
					'',
					'|  |  |',
					'| --- | --- |',
					'| Cache | default |',
					'',
					...block,
					'',
					''
				].join('\n')
			}
		]);
	});

	it('appends a note after the code block as a paragraph with markdown links', () => {
		const { appended, reporter } = summaryReporter({
			GITHUB_STEP_SUMMARY: summaryFile
		});
		const guide = new URL('https://github.com/acme/app/blob/main/guide.md');

		reporter.result({
			kind: 'nix-config',
			title: 'nix.conf',
			data: {},
			jobSummary: true,
			rows: [],
			code: 'extra-substituters = https://cupboard.example.workers.dev/acme',
			note: [
				'A read_credential is needed. See ',
				new ResultLink('the guide', guide),
				'.'
			]
		});

		expect(appended).toStrictEqual([
			{
				path: summaryFile,
				text: [
					'### nix.conf',
					'',
					'```',
					'extra-substituters = https://cupboard.example.workers.dev/acme',
					'```',
					'',
					String.raw`A read\_credential is needed. See [the guide](<https://github.com/acme/app/blob/main/guide.md>).`,
					'',
					''
				].join('\n')
			}
		]);
	});

	it('appends the empty message for a marked result without rows', () => {
		const { appended, reporter } = summaryReporter({
			GITHUB_STEP_SUMMARY: summaryFile
		});

		reporter.result({
			kind: 'cohort',
			title: 'Cohort',
			data: [],
			jobSummary: true,
			rows: [],
			empty: 'No targets.'
		});

		expect(appended).toStrictEqual([
			{ path: summaryFile, text: '### Cohort\n\nNo targets.\n\n' }
		]);
	});

	it.each([
		{ value: 'github:acme/app|main', cell: String.raw`github:acme/app\|main` },
		{ value: 'line one\nline two', cell: 'line one<br>line two' },
		{ value: 'line one\r\nline two', cell: 'line one<br>line two' },
		{
			value: '/nix/store/`hash`-name',
			cell: String.raw`/nix/store/\`hash\`-name`
		},
		{ value: String.raw`C:\store`, cell: String.raw`C:\\store` },
		{ value: '<b>&amp;</b>', cell: String.raw`\<b\>\&amp;\</b\>` },
		{
			value: '*a* _b_ [c](d) ~e~',
			cell: String.raw`\*a\* \_b\_ \[c\](d) \~e\~`
		}
	])('escapes $value in a markdown table cell', ({ value, cell }) => {
		const { appended, reporter } = summaryReporter({
			GITHUB_STEP_SUMMARY: summaryFile
		});

		reporter.result({
			kind: 'paths',
			title: 'Paths',
			data: {},
			jobSummary: true,
			rows: [],
			table: ResultTable.of([{ key: 'path', label: 'Path' }], [{ path: value }])
		});

		expect(appended).toStrictEqual([
			{
				path: summaryFile,
				text: `### Paths\n\n| Path |\n| --- |\n| ${cell} |\n\n`
			}
		]);
	});

	it.each([
		{
			name: 'a result that is not marked for it',
			environment: { GITHUB_STEP_SUMMARY: summaryFile },
			jobSummary: false
		},
		{
			name: 'a marked result when GITHUB_STEP_SUMMARY is unset',
			environment: {},
			jobSummary: true
		},
		{
			name: 'a marked result when GITHUB_STEP_SUMMARY is empty',
			environment: { GITHUB_STEP_SUMMARY: '' },
			jobSummary: true
		}
	])(
		'does not append $name to the job summary',
		({ environment, jobSummary }) => {
			const { appended, reporter } = summaryReporter(environment);

			reporter.result({
				kind: 'cache',
				title: 'Cache',
				data: {},
				jobSummary,
				rows: [{ label: 'Cache', value: 'pr-454' }]
			});

			expect(appended).toStrictEqual([]);
		}
	);

	it('appends a marked result recorded inside a phase', async () => {
		const { appended, reporter } = summaryReporter({
			GITHUB_STEP_SUMMARY: summaryFile
		});

		await reporter.phase('Creating cache', (phase) => {
			phase.result({
				kind: 'cache',
				title: 'Cache',
				data: {},
				jobSummary: true,
				rows: [{ label: 'Cache', value: 'pr-454' }]
			});
		});

		expect(appended).toStrictEqual([
			{
				path: summaryFile,
				text: '### Cache\n\n|  |  |\n| --- | --- |\n| Cache | pr-454 |\n\n'
			}
		]);
	});
});

describe('result file', () => {
	it.each(['json', 'github'] as const)(
		'appends a JSONL result event for every result in %s mode',
		(mode: ReporterMode) => {
			const directory = mkdtempSync(path.join(tmpdir(), 'cupboard-reporter-'));
			const resultFile = path.join(directory, 'results.jsonl');
			const sink = captureStream();

			try {
				const reporter =
					mode === 'json'
						? createReporter({
								stream: sink.stream,
								out: sink.stream,
								resultFile
							})
						: createGithubReporter({
								stream: sink.stream,
								out: sink.stream,
								resultFile
							});

				reporter.result({
					kind: 'push-summary',
					data: { uploaded: 5 },
					rows: [{ label: 'paths', value: '5' }]
				});
				reporter.result({
					kind: 'tenant-list',
					data: [],
					rows: [],
					empty: 'No tenants.'
				});

				expect(
					parseReporterResults(readFileSync(resultFile, 'utf8'))
				).toStrictEqual([
					{ kind: 'push-summary', data: { uploaded: 5 } },
					{ kind: 'tenant-list', data: [] }
				]);
			} finally {
				rmSync(directory, { recursive: true, force: true });
			}
		}
	);

	it('emits the result event when no result file is configured', () => {
		const sink = captureStream();

		createReporter({ stream: sink.stream, out: sink.stream }).result({
			kind: 'push-summary',
			data: { uploaded: 5 },
			rows: []
		});

		expect(sink.lines().map((line): unknown => JSON.parse(line))).toStrictEqual(
			[{ event: 'result', kind: 'push-summary', data: { uploaded: 5 } }]
		);
	});
});

describe('parseReporterResults', () => {
	it('parses events and skips blank lines', () => {
		const contents =
			'{"kind":"a","data":{"n":1}}\n\n{"kind":"b","data":"raw"}\n';

		expect(parseReporterResults(contents)).toStrictEqual([
			{ kind: 'a', data: { n: 1 } },
			{ kind: 'b', data: 'raw' }
		]);
	});

	it.each([
		{
			name: 'a line that is not JSON',
			contents: 'not json\n',
			line: 'not json'
		},
		{
			name: 'a JSON line that is not a result event',
			contents: '{"kind":123}\n',
			line: '{"kind":123}'
		}
	])('throws a typed error on $name', ({ contents, line }) => {
		let error: unknown;
		try {
			parseReporterResults(contents);
		} catch (error_: unknown) {
			error = error_;
		}

		expectMalformedResultLine(error);
		expect(error.line).toBe(line);
	});
});

function normaliseErrors(lines: readonly string[]): string[] {
	return lines.map((line) =>
		line.startsWith('::error::') ? '::error::\n' : line
	);
}

function expectMalformedResultLine(
	error: unknown
): asserts error is MalformedResultLineError {
	expect(error).toBeInstanceOf(MalformedResultLineError);
}

function captureStream(): {
	readonly lines: () => string[];
	readonly stream: Writable;
} {
	const lines: string[] = [];

	return {
		lines: () => lines,
		stream: new Writable({
			write(chunk: Buffer | string, _encoding, callback) {
				lines.push(String(chunk));
				callback();
			}
		})
	};
}

function jsonReporter(now?: () => number): {
	readonly events: () => readonly unknown[];
	readonly payloads: () => string[];
	readonly reporter: ReturnType<typeof createReporter>;
} {
	const diagnostics = captureStream();
	const payloads = captureStream();

	return {
		events: () => diagnostics.lines().map((line): unknown => JSON.parse(line)),
		payloads: payloads.lines,
		reporter: createReporter({
			stream: diagnostics.stream,
			out: payloads.stream,
			...(now !== undefined && { now })
		})
	};
}

const durationEventSchema = z.looseObject({ durationMs: z.number() });

function withoutDurations(events: readonly unknown[]): readonly unknown[] {
	return events.map((event) => {
		const parsed = durationEventSchema.safeParse(event);

		return parsed.success ? { ...parsed.data, durationMs: 'number' } : event;
	});
}

const errorEventSchema = z.looseObject({ error: z.unknown().optional() });

function withoutErrorDetail(events: readonly unknown[]): readonly unknown[] {
	const durationless = withoutDurations(events);

	return durationless.map((event) => {
		const parsed = errorEventSchema.safeParse(event);

		return parsed.success
			? {
					...parsed.data,
					error:
						parsed.data.error === undefined
							? undefined
							: typeof parsed.data.error
				}
			: event;
	});
}
