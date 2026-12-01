import { StatusCodes } from 'http-status-codes';
import { describe, expect, it } from 'vitest';

import { RelayedReadRefusal } from '../errors.ts';

import { relayedReadRefusal } from './relayed-refusal.ts';

const nonEmptyMessage: unknown = expect.stringMatching(/\S/u);
const unrelayedBody: unknown = expect.not.stringContaining('xx');

describe('relayedReadRefusal', () => {
	it.each([
		[
			'keeps the status, retry advice and body',
			new Response('later\n', {
				status: StatusCodes.SERVICE_UNAVAILABLE,
				headers: { 'retry-after': '5' }
			}),
			{
				status: StatusCodes.SERVICE_UNAVAILABLE,
				retryAfterSeconds: 5,
				message: 'later'
			}
		],
		[
			'keeps the status of a refusal with an empty body',
			new Response('', { status: StatusCodes.TOO_MANY_REQUESTS }),
			{
				status: StatusCodes.TOO_MANY_REQUESTS,
				retryAfterSeconds: undefined,
				message: nonEmptyMessage
			}
		],
		[
			'does not relay a body over the limit',
			new Response('x'.repeat(8193), { status: StatusCodes.BAD_GATEWAY }),
			{
				status: StatusCodes.BAD_GATEWAY,
				retryAfterSeconds: undefined,
				message: unrelayedBody
			}
		]
	])('%s', async (_description, response, expected) => {
		const refusal = await relayedReadRefusal(response);

		expect({
			isRelayedReadRefusal: refusal instanceof RelayedReadRefusal,
			status: refusal.status,
			retryAfterSeconds: refusal.retryAfterSeconds,
			message: refusal.message
		}).toStrictEqual({ isRelayedReadRefusal: true, ...expected });
	});
});
