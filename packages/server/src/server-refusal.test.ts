import { rootLogger } from '@cupboard/logger';
import { startCapture } from '@cupboard/logger/testing';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { describe, expect, it } from 'vitest';

import { d1QueueOverloadMessage } from './db/transient.test-support.ts';
import {
	DatabaseOverloadedError,
	R2UnavailableError,
	SubrequestTimeoutError
} from './errors.ts';
import { serverRefusal } from './server-refusal.ts';

const timeout = new SubrequestTimeoutError('d1.raw');
const overload = new Error(d1QueueOverloadMessage);
const r2Failure = new Error(
	'head: We encountered an internal error. Please try again. (10001)'
);

describe('serverRefusal', () => {
	it.each([
		{ name: 'a typed error', error: timeout, refusal: timeout, warnings: [] },
		{
			name: 'a typed error inside a Drizzle query error',
			error: new DrizzleQueryError('select 1', [], timeout),
			refusal: timeout,
			warnings: []
		},
		{
			name: 'a D1 overload inside a Drizzle query error',
			error: new DrizzleQueryError('select 1', [], overload),
			refusal: new DatabaseOverloadedError(
				new DrizzleQueryError('select 1', [], overload)
			),
			warnings: ['request refused: database overloaded']
		},
		{
			name: 'a transient R2 failure',
			error: r2Failure,
			refusal: new R2UnavailableError(r2Failure),
			warnings: []
		},
		{
			name: 'an unknown error',
			error: new Error('boom'),
			refusal: undefined,
			warnings: []
		}
	])('classifies $name', ({ error, refusal, warnings }) => {
		const capture = startCapture();
		let classified;
		try {
			classified = serverRefusal(rootLogger(), error);
		} finally {
			capture.stop();
		}

		expect({
			classified,
			warnings: capture.logs.map((log) => log.message)
		}).toStrictEqual({ classified: refusal, warnings });
	});
});
