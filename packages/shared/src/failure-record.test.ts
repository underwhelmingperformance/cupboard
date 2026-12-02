import { StatusCodes } from 'http-status-codes';
import { describe, expect, it } from 'vitest';

import { isFailureRecord } from './failure-record.ts';

describe('isFailureRecord', () => {
	it.each([
		{ name: 'an error record', record: { level: 'error' }, expected: true },
		{ name: 'a fatal record', record: { level: 'fatal' }, expected: true },
		{
			name: 'a warning with a 503 status',
			record: { level: 'warning', status: StatusCodes.SERVICE_UNAVAILABLE },
			expected: true
		},
		{
			name: 'an error record with a 200 status',
			record: { level: 'error', status: StatusCodes.OK },
			expected: true
		},
		{
			name: 'a debug cost record with a 500 status',
			record: { level: 'debug', status: StatusCodes.INTERNAL_SERVER_ERROR },
			expected: false
		},
		{
			name: 'an info record with a 503 status',
			record: { level: 'info', status: StatusCodes.SERVICE_UNAVAILABLE },
			expected: false
		},
		{
			name: 'a record without a level and with a 500 status',
			record: { status: StatusCodes.INTERNAL_SERVER_ERROR },
			expected: false
		},
		{
			name: 'a warning with a 429 status',
			record: { level: 'warning', status: StatusCodes.TOO_MANY_REQUESTS },
			expected: false
		},
		{
			name: 'a warning without a status',
			record: { level: 'warning' },
			expected: false
		}
	])('is $expected for $name', ({ record, expected }) => {
		expect(isFailureRecord(record)).toBe(expected);
	});
});
