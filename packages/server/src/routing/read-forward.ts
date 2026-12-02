import { type Context } from 'hono';

import { withinReadDeadline, withoutForwardDeadline } from '../do/deadline.ts';
import { recordForwarded } from '../http/fault-response.ts';

import { type WorkerHonoEnv } from './hono-env.ts';

/**
How long a forwarded read waits for the tenant object's response headers.
`admission-budget`: what admission left of the 20-second read budget, so
admission, the check of a read token and the forwarded read together end
before the CLI's attempt. Choose it only when the capped worst case of the
object's work fits within that budget. `none`: no deadline, for a read whose
work grows with the request or whose capped worst case exceeds the budget.
*/
export type ReadDeadline = 'admission-budget' | 'none';

/**
Runs `send`, which forwards a replay-safe read to the tenant Durable Object,
with the deadline that `deadline` chooses, and returns what `send` resolves
to. It does not mark the response of `context`. A caller that returns the
`Response` of `send` unchanged calls {@link forwardRead} instead. A caller that
builds its response from the result calls {@link recordForwarded} when that
response comes from the tenant Durable Object.
*/
export function withForwardDeadline<T>(
	context: Context<WorkerHonoEnv>,
	deadline: ReadDeadline,
	send: () => Promise<T>
): Promise<T> {
	return deadline === 'admission-budget'
		? withinReadDeadline(context.get('admissionDeadline'), send)
		: withoutForwardDeadline(send);
}

/**
Runs `send`, which forwards a replay-safe read to the tenant Durable Object
and resolves to its `Response`, with the deadline that `deadline` chooses. The
tenant Durable Object logs the failure record of its own 5xx response, so the
response of `send` is marked as forwarded.
*/
export function forwardRead(
	context: Context<WorkerHonoEnv>,
	deadline: ReadDeadline,
	send: () => Promise<Response>
): Promise<Response> {
	return withForwardDeadline(context, deadline, async () => {
		const response = await send();
		recordForwarded(context);

		return response;
	});
}
