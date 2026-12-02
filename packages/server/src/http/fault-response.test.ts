import { startCapture } from '@cupboard/logger/testing';
import { Hono } from 'hono';
import { StatusCodes } from 'http-status-codes';
import { describe, expect, it } from 'vitest';

import { R2UnavailableError } from '../errors.ts';

import { serverErrorHandler } from './error-response.ts';
import {
	type FaultHonoEnv,
	faultResponses,
	forwardedResponse,
	recordFaultOutcome,
	recordForwarded
} from './fault-response.ts';

describe('faultResponses', () => {
	it.each([
		{
			name: 'a 503 response that a route returns',
			status: StatusCodes.SERVICE_UNAVAILABLE,
			isForwarded: false,
			logs: [
				{
					level: 'warning',
					category: ['cupboard'],
					message: 'server fault response',
					properties: { status: StatusCodes.SERVICE_UNAVAILABLE }
				}
			]
		},
		{
			name: 'a 404 response that a route returns',
			status: StatusCodes.NOT_FOUND,
			isForwarded: false,
			logs: []
		},
		{
			name: 'a 503 response that a route forwards from another app',
			status: StatusCodes.SERVICE_UNAVAILABLE,
			isForwarded: true,
			logs: []
		}
	])(
		'logs the failure records of $name',
		async ({ status, isForwarded, logs }) => {
			const capture = startCapture();
			const app = new Hono<FaultHonoEnv>();
			app.use(faultResponses);
			app.onError(serverErrorHandler);
			app.get('/', (context) => {
				if (isForwarded) {
					recordForwarded(context);
				}

				return new Response('answer', { status });
			});

			const response = await app.request('/');
			capture.stop();

			expect({ status: response.status, logs: capture.logs }).toStrictEqual({
				status,
				logs
			});
		}
	);

	it('logs one record for each of two concurrent requests that render the same error', async () => {
		const capture = startCapture();
		const error = new R2UnavailableError(new Error('r2 down'));
		const app = new Hono<FaultHonoEnv>();
		app.use(faultResponses);
		app.onError(serverErrorHandler);
		app.get('/', async () => {
			await Promise.resolve();

			throw error;
		});

		const responses = await Promise.all([app.request('/'), app.request('/')]);
		capture.stop();

		const record = {
			level: 'warning',
			category: ['cupboard'],
			message: 'server fault response',
			properties: {
				errorName: 'R2UnavailableError',
				errorStatus: StatusCodes.SERVICE_UNAVAILABLE,
				status: StatusCodes.SERVICE_UNAVAILABLE
			}
		};

		expect({
			statuses: responses.map((response) => response.status),
			logs: capture.logs
		}).toStrictEqual({
			statuses: [
				StatusCodes.SERVICE_UNAVAILABLE,
				StatusCodes.SERVICE_UNAVAILABLE
			],
			logs: [record, record]
		});
	});

	it('does not replace a recorded outcome with the forwarded mark', async () => {
		const capture = startCapture();
		const error = new R2UnavailableError(new Error('r2 down'));
		const app = new Hono<FaultHonoEnv>();
		app.use(faultResponses);
		app.get('/', async (context) => {
			recordFaultOutcome(context, { kind: 'rendered', error });
			await forwardedResponse(
				context,
				Promise.resolve(
					new Response('later', { status: StatusCodes.SERVICE_UNAVAILABLE })
				)
			);

			return new Response('refused', {
				status: StatusCodes.SERVICE_UNAVAILABLE
			});
		});

		const response = await app.request('/');
		capture.stop();

		expect({ status: response.status, logs: capture.logs }).toStrictEqual({
			status: StatusCodes.SERVICE_UNAVAILABLE,
			logs: [
				{
					level: 'warning',
					category: ['cupboard'],
					message: 'server fault response',
					properties: {
						errorName: 'R2UnavailableError',
						errorStatus: StatusCodes.SERVICE_UNAVAILABLE,
						status: StatusCodes.SERVICE_UNAVAILABLE
					}
				}
			]
		});
	});
});
