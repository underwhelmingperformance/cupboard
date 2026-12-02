import { startCapture } from '@cupboard/logger/testing';
import { Hono } from 'hono';
import { StatusCodes } from 'http-status-codes';
import { describe, expect, it, vi } from 'vitest';

import { type DeadlineClock, withDeadlineBudget } from '../do/deadline.ts';
import { SubrequestTimeoutError } from '../errors.ts';
import {
	readRequestBudgetMs,
	tenantWorkerNarBudgetMs
} from '../policy/streaming.ts';

import { serverErrorHandler } from './error-response.ts';
import { type FaultHonoEnv, faultResponses } from './fault-response.ts';
import {
	narReadDeadline,
	readDeadline,
	remainingReadBudgetMs
} from './read-deadline.ts';

describe('remainingReadBudgetMs', () => {
	it('leaves the body what a slow read did not use', async () => {
		vi.useFakeTimers();

		try {
			const remaining = await withDeadlineBudget(
				readRequestBudgetMs,
				async () => {
					// The reads that select the object take 15 seconds.
					await vi.advanceTimersByTimeAsync(15_000);

					return remainingReadBudgetMs();
				}
			);

			expect(remaining).toBe(readRequestBudgetMs - 15_000);
		} finally {
			vi.useRealTimers();
		}
	});

	it('gives the whole budget outside a deadline scope', () => {
		expect(remainingReadBudgetMs()).toBe(readRequestBudgetMs);
	});
});

describe('readDeadline', () => {
	it('keeps the response of a handler that returns after the deadline', async () => {
		vi.useFakeTimers();

		try {
			const app = new Hono();
			app.onError(serverErrorHandler);
			app.get('/', readDeadline, () => {
				// Work that the deadline cannot abort outlasts the budget.
				vi.advanceTimersByTime(readRequestBudgetMs + 1);

				return new Response('served');
			});

			const response = await app.fetch(new Request('https://tenant.invalid/'));

			expect({
				status: response.status,
				body: await response.text()
			}).toStrictEqual({ status: StatusCodes.OK, body: 'served' });
		} finally {
			vi.useRealTimers();
		}
	});
});

function steppedClock(): {
	readonly clock: DeadlineClock;
	readonly advance: (ms: number) => void;
} {
	let nowMs = 0;
	const pending = new Set<{ dueAtMs: number; resolve: () => void }>();

	return {
		clock: {
			now: () => nowMs,
			delay: (ms, signal) =>
				new Promise<void>((resolve) => {
					const entry = { dueAtMs: nowMs + ms, resolve };
					pending.add(entry);
					signal.addEventListener(
						'abort',
						() => {
							pending.delete(entry);
							resolve();
						},
						{ once: true }
					);
				})
		},
		advance: (ms) => {
			nowMs += ms;

			for (const entry of pending) {
				if (!(entry.dueAtMs <= nowMs)) {
					continue;
				}

				pending.delete(entry);
				entry.resolve();
			}
		}
	};
}

describe('narReadDeadline', () => {
	it.each([
		{
			name: 'a 200 response that was already returned',
			handle: () => new Response('streaming'),
			status: StatusCodes.OK,
			logs: [
				{
					level: 'warning',
					category: ['cupboard', 'tenant-worker'],
					message: 'tenant Worker NAR budget passed',
					properties: { budgetMs: tenantWorkerNarBudgetMs }
				}
			]
		},
		{
			name: 'an error that the error handler answers',
			handle: (): Response => {
				throw new SubrequestTimeoutError('read.nar');
			},
			status: StatusCodes.SERVICE_UNAVAILABLE,
			logs: [
				{
					level: 'warning',
					category: ['cupboard', 'tenant-worker'],
					message: 'tenant Worker NAR budget passed',
					properties: { budgetMs: tenantWorkerNarBudgetMs }
				},
				{
					level: 'warning',
					category: ['cupboard'],
					message: 'server fault response',
					properties: {
						errorName: 'SubrequestTimeoutError',
						errorStatus: StatusCodes.SERVICE_UNAVAILABLE,
						status: StatusCodes.SERVICE_UNAVAILABLE
					}
				}
			]
		},
		{
			name: 'a 503 response that the handler returns',
			handle: () =>
				new Response('later', { status: StatusCodes.SERVICE_UNAVAILABLE }),
			status: StatusCodes.SERVICE_UNAVAILABLE,
			logs: [
				{
					level: 'warning',
					category: ['cupboard', 'tenant-worker'],
					message: 'tenant Worker NAR budget passed',
					properties: { budgetMs: tenantWorkerNarBudgetMs }
				},
				{
					level: 'warning',
					category: ['cupboard'],
					message: 'server fault response',
					properties: { status: StatusCodes.SERVICE_UNAVAILABLE }
				}
			]
		}
	])('logs the budget once for $name', async ({ handle, status, logs }) => {
		const { clock, advance } = steppedClock();
		const capture = startCapture();

		try {
			const app = new Hono<FaultHonoEnv>();
			app.use(faultResponses);
			app.onError(serverErrorHandler);
			app.get('/', narReadDeadline(clock), async () => {
				advance(tenantWorkerNarBudgetMs + 1);
				await Promise.resolve();

				return handle();
			});

			const response = await app.fetch(new Request('https://tenant.invalid/'));

			expect({ status: response.status, logs: capture.logs }).toStrictEqual({
				status,
				logs
			});
		} finally {
			capture.stop();
		}
	});
});
