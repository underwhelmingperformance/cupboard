import { rootLogger } from '@cupboard/logger';
import { startCapture } from '@cupboard/logger/testing';
import { tenantIdSchema } from '@cupboard/nix-store/scalars';
import { narInfoInvalidErrorCode } from '@cupboard/protocol/contract';
import { uploadIdSchema } from '@cupboard/protocol/upload';
import { StatusCodes } from 'http-status-codes';
import { describe, expect, it } from 'vitest';

import {
	MetadataNarInfoInvalidError,
	PublicationResendRequiredError,
	PublicationStagingDeletePendingError,
	QuotaExceededError,
	ResponseBodyDeadlineError,
	ServerHttpError,
	SharedFactsUnavailableError,
	SubrequestTimeoutError,
	TenantObjectTimeoutError,
	UploadNotFoundError
} from '../errors.ts';

import {
	errorFacts,
	isServerFault,
	warnOfFailure,
	warnOfServerFault
} from './refusal-log.ts';

describe('errorFacts', () => {
	it.each([
		{
			name: 'a typed error without a code',
			error: new SharedFactsUnavailableError(new Error('cause')),
			facts: {
				errorName: 'SharedFactsUnavailableError',
				errorStatus: StatusCodes.SERVICE_UNAVAILABLE
			}
		},
		{
			name: 'a typed error with a code',
			error: new MetadataNarInfoInvalidError(undefined, new Error('cause')),
			facts: {
				errorName: 'MetadataNarInfoInvalidError',
				errorCode: narInfoInvalidErrorCode,
				errorStatus: StatusCodes.INTERNAL_SERVER_ERROR
			}
		},
		{
			name: 'a plain error',
			error: new Error('https://r2.example/secret?signature=abc'),
			facts: { errorName: 'Error' }
		},
		{
			name: 'an error with a string code',
			error: Object.assign(new Error('failed'), { code: 'ECONNRESET' }),
			facts: { errorName: 'Error', errorCode: 'ECONNRESET' }
		},
		{ name: 'a string', error: 'https://r2.example', facts: {} },
		{ name: 'undefined', error: undefined, facts: {} }
	])('returns the class name, code and status of $name', ({ error, facts }) => {
		expect(errorFacts(error)).toStrictEqual(facts);
	});
});

describe('isServerFault', () => {
	it.each<{
		name: string;
		error: ServerHttpError;
		isFault: boolean;
	}>([
		{
			name: 'a 503',
			error: new SharedFactsUnavailableError(new Error('cause')),
			isFault: true
		},
		{
			name: 'a 500',
			error: new MetadataNarInfoInvalidError(undefined, new Error('cause')),
			isFault: true
		},
		{
			name: 'a 507 expected refusal',
			error: new QuotaExceededError(tenantIdSchema.parse('acme')),
			isFault: false
		},
		{
			name: 'a 503 expected refusal',
			error: new PublicationResendRequiredError(),
			isFault: false
		},
		{
			name: 'a 503 race with a delete',
			error: new PublicationStagingDeletePendingError(),
			isFault: false
		},
		{
			name: 'a 404',
			error: new UploadNotFoundError(uploadIdSchema.parse('upload')),
			isFault: false
		}
	])('is $isFault for $name', ({ error, isFault }) => {
		expect(isServerFault(error)).toBe(isFault);
	});
});

describe('warnOfFailure', () => {
	it('logs a warning with the status of the error', () => {
		const capture = startCapture();

		warnOfFailure(
			rootLogger(),
			'something failed',
			new SharedFactsUnavailableError(new Error('cause')),
			{ status: StatusCodes.OK, step: 'read' }
		);
		capture.stop();

		expect(capture.logs).toStrictEqual([
			{
				level: 'warning',
				category: ['cupboard'],
				message: 'something failed',
				properties: { step: 'read', status: StatusCodes.SERVICE_UNAVAILABLE }
			}
		]);
	});
});

describe('warnOfServerFault', () => {
	it.each([
		{
			name: 'a 503',
			error: new SubrequestTimeoutError('read.nar'),
			status: StatusCodes.SERVICE_UNAVAILABLE
		},
		{
			name: 'a 504',
			error: new TenantObjectTimeoutError(),
			status: StatusCodes.GATEWAY_TIMEOUT
		}
	])('logs the status of $name', ({ error, status }) => {
		const capture = startCapture();

		warnOfServerFault(rootLogger(), error);
		capture.stop();

		expect(capture.logs).toStrictEqual([
			{
				level: 'warning',
				category: ['cupboard'],
				message: 'server fault response',
				properties: {
					errorName: error.name,
					errorStatus: status,
					status
				}
			}
		]);
	});

	it('logs the same error each time that it is passed', () => {
		const capture = startCapture();
		const error = new SubrequestTimeoutError('read.nar');
		const record = {
			level: 'warning',
			category: ['cupboard'],
			message: 'server fault response',
			properties: {
				errorName: 'SubrequestTimeoutError',
				errorStatus: StatusCodes.SERVICE_UNAVAILABLE,
				status: StatusCodes.SERVICE_UNAVAILABLE
			}
		};

		warnOfServerFault(rootLogger(), error);
		warnOfServerFault(rootLogger(), error);
		capture.stop();

		expect(capture.logs).toStrictEqual([record, record]);
	});

	it.each([
		{
			name: 'a response body deadline error',
			build: (timeout: SubrequestTimeoutError) =>
				new ResponseBodyDeadlineError(timeout)
		},
		{
			name: 'an error that wraps a response body deadline error',
			build: (timeout: SubrequestTimeoutError) =>
				new SharedFactsUnavailableError(new ResponseBodyDeadlineError(timeout))
		}
	])('logs nothing for $name, which the stream has logged', ({ build }) => {
		const capture = startCapture();

		warnOfServerFault(
			rootLogger(),
			build(new SubrequestTimeoutError('read.nar'))
		);
		capture.stop();

		expect(capture.logs).toStrictEqual([]);
	});

	it('logs nothing for an expected refusal', () => {
		const capture = startCapture();

		warnOfServerFault(rootLogger(), new PublicationResendRequiredError());
		capture.stop();

		expect(capture.logs).toStrictEqual([]);
	});
});

describe('warnOfServerFault with a cyclic cause', () => {
	it('ends and logs the fault', () => {
		const capture = startCapture();
		const first = new SharedFactsUnavailableError(undefined);
		const second = new SharedFactsUnavailableError(first);
		Object.defineProperty(first, 'cause', { value: second });

		warnOfServerFault(rootLogger(), second);
		capture.stop();

		expect(capture.logs).toStrictEqual([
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
		]);
	});
});
