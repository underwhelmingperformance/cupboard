import { rootLogger } from '@cupboard/logger';
import { type Capture, startCapture } from '@cupboard/logger/testing';
import { tenantIdSchema } from '@cupboard/nix-store/scalars';
import { narInfoInvalidErrorCode } from '@cupboard/protocol/contract';
import { uploadIdSchema } from '@cupboard/protocol/upload';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { Hono } from 'hono';
import { StatusCodes } from 'http-status-codes';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
	d1AccountThrottleMessage,
	d1QueueOverloadMessage
} from '../db/transient.test-support.ts';
import { sharedFactsRefusal } from '../db/transient.ts';
import {
	CommitSessionGrantsUnavailableError,
	InsufficientScopeError,
	InvalidAccessTokenError,
	MetadataNarInfoInvalidError,
	PublicationResendRequiredError,
	R2UnavailableError,
	ServerHttpError,
	SubrequestTimeoutError,
	UnauthenticatedError,
	UploadNotFoundError,
	UploadRequestLimitExceededError
} from '../errors.ts';

import { serverErrorHandler } from './error-response.ts';
import { type FaultHonoEnv, faultResponses } from './fault-response.ts';

class SerializedRpcError extends Error {
	constructor(name: string) {
		super('provider-private-detail');
		this.name = name;
	}
}

function appThatThrows(error: unknown): Hono<FaultHonoEnv> {
	const app = new Hono<FaultHonoEnv>();
	app.use(faultResponses);
	app.onError(serverErrorHandler);
	app.get('/', () => {
		throw error;
	});

	return app;
}

describe('serverErrorHandler', () => {
	it('returns a typed nonretryable upload request limit at the Worker boundary', async () => {
		const error = new UploadRequestLimitExceededError(100);
		const response = await appThatThrows(error).request('/');
		expect({
			status: response.status,
			headers: Object.fromEntries(response.headers),
			body: await response.json()
		}).toStrictEqual({
			status: 413,
			headers: {
				'cache-control': 'no-store',
				'content-type': 'application/json',
				'x-cupboard-upload-max-paths': '100'
			},
			body: {
				defined: true,
				code: 'UPLOAD_REQUEST_LIMIT_EXCEEDED',
				status: 413,
				message: error.message,
				data: { maxPaths: 100 }
			}
		});
	});

	let capture: Capture;

	beforeEach(() => {
		capture = startCapture();
	});

	afterEach(() => {
		capture.stop();
	});

	it.each<{
		name: string;
		error: ServerHttpError;
		status: number;
		challenge: string;
		cacheControl: string;
		body: string;
	}>([
		{
			name: 'a missing credential',
			error: new UnauthenticatedError(),
			status: StatusCodes.UNAUTHORIZED,
			challenge: 'Bearer realm="cupboard"',
			cacheControl: 'no-store',
			body: 'Unauthorised\n'
		},
		{
			name: 'an invalid access token',
			error: new InvalidAccessTokenError(),
			status: 401,
			challenge: 'Bearer realm="cupboard", error="invalid_token"',
			cacheControl: 'no-store',
			body: 'Unauthorised\n'
		},
		{
			name: 'an insufficiently scoped token',
			error: new InsufficientScopeError(),
			status: StatusCodes.FORBIDDEN,
			challenge: 'Bearer realm="cupboard", error="insufficient_scope"',
			cacheControl: 'no-store',
			body: 'Forbidden\n'
		}
	])(
		'maps $name to its Bearer response',
		async ({ error, status, challenge, cacheControl, body }) => {
			const response = await appThatThrows(error).request('/');

			expect({
				status: response.status,
				challenge: response.headers.get('www-authenticate'),
				cacheControl: response.headers.get('cache-control'),
				body: await response.text(),
				logged: capture.logs
			}).toStrictEqual({
				status,
				challenge,
				cacheControl,
				body,
				logged: []
			});
		}
	);

	it.each([
		'LocalSchemaMigrationPendingError',
		'CacheCatalogueMigrationPendingError'
	])(
		'translates a serialized %s without exposing its message',
		async (name) => {
			const error = new SerializedRpcError(name);
			const response = await appThatThrows(error).request('/');
			expect({
				status: response.status,
				retryAfter: response.headers.get('retry-after'),
				cacheControl: response.headers.get('cache-control'),
				body: await response.text(),
				logged: capture.logs
			}).toStrictEqual({
				status: 503,
				retryAfter: '1',
				cacheControl: 'no-store',
				body: 'Tenant migration is still in progress; retry shortly\n',
				logged: [
					{
						level: 'warning',
						category: ['cupboard'],
						message: 'server fault response',
						properties: {
							errorName: 'TenantMigrationPendingError',
							errorStatus: StatusCodes.SERVICE_UNAVAILABLE,
							status: StatusCodes.SERVICE_UNAVAILABLE
						}
					}
				]
			});
		}
	);

	it.each([
		{
			name: 'carrying the request ray when present',
			headers: { 'cf-ray': 'ray-123' } as Record<string, string>,
			expectedBody: { error: 'internal_error', ray: 'ray-123' }
		},
		{
			name: 'omitting the ray when the request carries none',
			headers: {},
			expectedBody: { error: 'internal_error' }
		}
	])(
		'returns a no-store 500 for an unmodelled error, $name',
		async ({ headers, expectedBody }) => {
			const response = await appThatThrows(new Error('boom')).request('/', {
				headers
			});

			expect({
				status: response.status,
				cacheControl: response.headers.get('cache-control'),
				body: await response.json()
			}).toStrictEqual({
				status: 500,
				cacheControl: 'no-store',
				body: expectedBody
			});
		}
	);

	it('logs the full error against the ray for an unmodelled fault', async () => {
		const boom = new Error('boom');

		await appThatThrows(boom).request('/', { headers: { 'cf-ray': 'ray-9' } });

		expect(capture.logs).toHaveLength(1);
		expect(capture.logs[0]).toMatchObject({
			level: 'error',
			message: 'unhandled server error',
			properties: { ray: 'ray-9', error: boom }
		});
	});

	it.each([
		{ flag: 'retryable' },
		{ flag: 'durableObjectReset' },
		{ flag: 'overloaded' }
	])(
		'returns a retryable 503 for a runtime fault marked $flag',
		async ({ flag }) => {
			const fault = Object.assign(new Error('dispatch died'), {
				[flag]: true
			});

			const response = await appThatThrows(fault).request('/', {
				headers: { 'cf-ray': 'ray-77' }
			});

			expect({
				status: response.status,
				retryAfter: response.headers.get('retry-after'),
				cacheControl: response.headers.get('cache-control'),
				body: await response.text(),
				errorLogged: capture.logs.filter((entry) => entry.level === 'error')
			}).toStrictEqual({
				status: 503,
				retryAfter: '5',
				cacheControl: 'no-store',
				body: 'The service was temporarily unavailable\n',
				errorLogged: []
			});
		}
	);

	it('does not treat a false runtime flag as retryable', async () => {
		const fault = Object.assign(new Error('dispatch died'), {
			retryable: false
		});

		const response = await appThatThrows(fault).request('/');

		expect(response.status).toBe(500);
	});

	it.each([
		{
			name: 'direct overload message',
			error: new Error(d1QueueOverloadMessage)
		},
		{
			name: 'overload message in cause chain',
			error: new Error('query failed', {
				cause: new Error(d1QueueOverloadMessage)
			})
		},
		{
			name: 'account throttle message',
			error: new Error(d1AccountThrottleMessage)
		},
		{
			name: 'account throttle message in cause chain',
			error: new Error('query failed', {
				cause: new Error(d1AccountThrottleMessage)
			})
		}
	])(
		'returns a retryable 503 for a D1 overload ($name) and logs it',
		async ({ error }) => {
			const response = await appThatThrows(error).request('/');

			expect({
				status: response.status,
				retryAfter: response.headers.get('retry-after'),
				cacheControl: response.headers.get('cache-control'),
				body: await response.text(),
				logs: capture.logs
			}).toStrictEqual({
				status: 503,
				retryAfter: '5',
				cacheControl: 'no-store',
				body: 'Database is temporarily overloaded\n',
				logs: [
					{
						level: 'warning',
						category: ['cupboard'],
						message: 'request refused: database overloaded',
						properties: { error }
					},
					{
						level: 'warning',
						category: ['cupboard'],
						message: 'server fault response',
						properties: {
							errorName: 'DatabaseOverloadedError',
							errorStatus: StatusCodes.SERVICE_UNAVAILABLE,
							status: StatusCodes.SERVICE_UNAVAILABLE
						}
					}
				]
			});
		}
	);
});

describe('serverErrorHandler for a runtime fault', () => {
	it('returns a retryable 503 and logs the status', async () => {
		const capture = startCapture();
		const error = Object.assign(new Error('Durable Object reset'), {
			retryable: true
		});

		const response = await appThatThrows(error).request('/');
		capture.stop();

		expect({ status: response.status, logs: capture.logs }).toStrictEqual({
			status: StatusCodes.SERVICE_UNAVAILABLE,
			logs: [
				{
					level: 'warning',
					category: ['cupboard'],
					message: 'retryable dispatch fault',
					properties: { error }
				},
				{
					level: 'warning',
					category: ['cupboard'],
					message: 'server fault response',
					properties: {
						errorName: 'TenantDispatchInterruptedError',
						errorStatus: StatusCodes.SERVICE_UNAVAILABLE,
						status: StatusCodes.SERVICE_UNAVAILABLE
					}
				}
			]
		});
	});
});

describe('serverErrorHandler failure records', () => {
	it.each([
		{
			name: 'a subrequest timeout inside a Drizzle query error',
			error: new DrizzleQueryError(
				'select 1',
				[],
				new SubrequestTimeoutError('d1.raw')
			),
			retryAfter: '5',
			errorName: 'SubrequestTimeoutError'
		},
		{
			name: 'a typed error whose cause is a subrequest timeout',
			error: new CommitSessionGrantsUnavailableError(
				new SubrequestTimeoutError('d1.raw')
			),
			retryAfter: undefined,
			errorName: 'CommitSessionGrantsUnavailableError'
		}
	])(
		'renders the outermost typed error for $name',
		async ({ error, retryAfter, errorName }) => {
			const capture = startCapture();
			const response = await appThatThrows(error).request('/');
			capture.stop();

			expect({
				status: response.status,
				retryAfter: response.headers.get('retry-after') ?? undefined,
				logs: capture.logs
			}).toStrictEqual({
				status: StatusCodes.SERVICE_UNAVAILABLE,
				retryAfter,
				logs: [
					{
						level: 'warning',
						category: ['cupboard'],
						message: 'server fault response',
						properties: {
							errorName,
							errorStatus: StatusCodes.SERVICE_UNAVAILABLE,
							status: StatusCodes.SERVICE_UNAVAILABLE
						}
					}
				]
			});
		}
	);

	it.each([
		{
			name: 'an R2 503',
			error: new R2UnavailableError(new Error('r2 down')),
			properties: {
				errorName: 'R2UnavailableError',
				errorStatus: StatusCodes.SERVICE_UNAVAILABLE,
				status: StatusCodes.SERVICE_UNAVAILABLE
			}
		},
		{
			name: 'a 500 server fault',
			error: new MetadataNarInfoInvalidError(undefined, new Error('bad')),
			properties: {
				errorName: 'MetadataNarInfoInvalidError',
				errorCode: narInfoInvalidErrorCode,
				errorStatus: StatusCodes.INTERNAL_SERVER_ERROR,
				status: StatusCodes.INTERNAL_SERVER_ERROR
			}
		}
	])('logs one failure record for $name', async ({ error, properties }) => {
		const capture = startCapture();
		const response = await appThatThrows(error).request('/');
		capture.stop();

		expect({ status: response.status, logs: capture.logs }).toStrictEqual({
			status: properties.status,
			logs: [
				{
					level: 'warning',
					category: ['cupboard'],
					message: 'server fault response',
					properties
				}
			]
		});
	});

	it('logs one failure record for a raw control database migration error', async () => {
		const capture = startCapture();
		const error = new Error('trigger failed', {
			cause: new Error('control database migration pending')
		});
		const response = await appThatThrows(error).request('/');
		capture.stop();

		expect({ status: response.status, logs: capture.logs }).toStrictEqual({
			status: StatusCodes.SERVICE_UNAVAILABLE,
			logs: [
				{
					level: 'warning',
					category: ['cupboard'],
					message: 'server fault response',
					properties: {
						errorName: 'ControlDatabaseMigrationPendingError',
						errorStatus: StatusCodes.SERVICE_UNAVAILABLE,
						status: StatusCodes.SERVICE_UNAVAILABLE
					}
				}
			]
		});
	});

	it('adds one record with the status to the warning that a site logged', async () => {
		const capture = startCapture();
		const cause = new Error('d1 outage');
		const error = sharedFactsRefusal(
			rootLogger(),
			tenantIdSchema.parse('acme'),
			'attestation-list-read',
			cause
		);
		const response = await appThatThrows(error).request('/');
		capture.stop();

		expect({ status: response.status, logs: capture.logs }).toStrictEqual({
			status: StatusCodes.SERVICE_UNAVAILABLE,
			logs: [
				{
					level: 'warning',
					category: ['cupboard'],
					message: 'request refused: cache facts unavailable',
					properties: {
						tenant: 'acme',
						step: 'attestation-list-read',
						error: cause
					}
				},
				{
					level: 'warning',
					category: ['cupboard'],
					message: 'server fault response',
					properties: {
						errorName: 'SharedFactsUnavailableError',
						errorStatus: StatusCodes.SERVICE_UNAVAILABLE,
						status: StatusCodes.SERVICE_UNAVAILABLE
					}
				}
			]
		});
	});

	it.each([
		{
			name: 'an expected 503 refusal',
			error: new PublicationResendRequiredError()
		},
		{
			name: 'a 404',
			error: new UploadNotFoundError(uploadIdSchema.parse('upload'))
		}
	])('logs nothing for $name', async ({ error }) => {
		const capture = startCapture();
		await appThatThrows(error).request('/');
		capture.stop();

		expect(capture.logs).toStrictEqual([]);
	});
});
