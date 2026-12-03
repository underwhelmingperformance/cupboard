import { describe, expect, it } from 'vitest';

import { contendedRetryDelayMs } from './contended-retry.ts';

const createdAtMs = Date.parse('2026-01-01T00:00:00.000Z');
const minute = 60 * 1000;

describe('contendedRetryDelayMs', () => {
	it.each([
		{ upload: 'a new upload', waitedMs: 0, delayMs: 10 * 1000 },
		{ upload: 'a minute-old upload', waitedMs: minute, delayMs: 15 * 1000 },
		{
			upload: 'a 20-minute-old upload',
			waitedMs: 20 * minute,
			delayMs: 5 * minute
		},
		{
			upload: 'a day-old upload',
			waitedMs: 24 * 60 * minute,
			delayMs: 10 * minute
		}
	])('waits $delayMs ms for $upload', ({ waitedMs, delayMs }) => {
		expect(contendedRetryDelayMs(createdAtMs, createdAtMs + waitedMs)).toBe(
			delayMs
		);
	});
});
