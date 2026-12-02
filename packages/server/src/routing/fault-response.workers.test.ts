import { startCapture } from '@cupboard/logger/testing';
import {
	createExecutionContext,
	waitOnExecutionContext
} from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { StatusCodes } from 'http-status-codes';
import { describe, expect, it } from 'vitest';

import { buildControlApp } from '../control/control-app.ts';
import { systemClock } from '../do/deadline.ts';
import { R2UnavailableError } from '../errors.ts';
import { failureRecordCount } from '../http/failure-record.test-support.ts';
import { currentOrigin } from '../test-support.ts';

import { buildApp } from './handler.ts';
import { buildTenantReadApp } from './tenant-read-handler.ts';

const probePath = '/__probe';

interface Served {
	readonly fetch: (
		request: Request,
		env: Env,
		ctx: ExecutionContext
	) => Response | Promise<Response>;
}

/**
Builds an app with a route at {@link probePath} that runs `handler`. Each
builder adds the route to the app that a request to it reaches.
*/
type BuildApp = (handler: () => Response) => Served;

const tenantReadApp: BuildApp = (handler) => {
	const app = buildTenantReadApp(systemClock);
	app.get(probePath, handler);

	return app;
};

const workerApp: BuildApp = (handler) => {
	const app = buildApp(systemClock);
	app.get(probePath, handler);

	return app;
};

const mountedControlApp: BuildApp = (handler) => {
	const control = buildControlApp();
	control.get(probePath, handler);

	return buildApp(systemClock, control);
};

const serviceUnavailable = (): Response =>
	new Response('later', { status: StatusCodes.SERVICE_UNAVAILABLE });

const throwsServerFault = (): Response => {
	throw new R2UnavailableError(new Error('r2 down'));
};

describe('a 503 response from a route', () => {
	it.each(
		[
			{ name: 'the tenant read app', build: tenantReadApp },
			{ name: 'the control Worker app', build: workerApp },
			{
				name: 'the control app that the control Worker app mounts',
				build: mountedControlApp
			}
		].flatMap(({ name, build }) => [
			{
				name: `a response that ${name} returns`,
				build,
				handler: serviceUnavailable
			},
			{
				name: `a server fault that ${name} throws`,
				build,
				handler: throwsServerFault
			}
		])
	)('has one failure record for $name', async ({ build, handler }) => {
		const app = build(handler);
		const ctx = createExecutionContext();
		const capture = startCapture();

		try {
			const request = new Request(new URL(probePath, currentOrigin()));
			const response = await app.fetch(request, env, ctx);
			await waitOnExecutionContext(ctx);

			expect({
				status: response.status,
				failureRecords: failureRecordCount(capture.logs)
			}).toStrictEqual({
				status: StatusCodes.SERVICE_UNAVAILABLE,
				failureRecords: 1
			});
		} finally {
			capture.stop();
		}
	});
});
