import { rootLogger } from '@cupboard/logger';
import { type Capture, startCapture } from '@cupboard/logger/testing';
import {
	cacheNameSchema,
	signingKeyIdSchema,
	storePathSchema,
	tenantIdSchema
} from '@cupboard/nix-store/scalars';
import {
	attestationListInvalidErrorCode,
	candidateBudgetExceededErrorCode,
	narInfoInvalidErrorCode,
	narInfoTooLargeErrorCode,
	readScopeChangedErrorCode
} from '@cupboard/protocol/contract';
import { uploadIdSchema } from '@cupboard/protocol/upload';
import { ORPCError, ValidationError } from '@orpc/server';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { StatusCodes } from 'http-status-codes';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
	d1AccountThrottleMessage,
	d1QueueOverloadMessage
} from '../db/transient.test-support.ts';
import {
	AccessKeyExpiryPastError,
	AccessKeyLimitError,
	AccessKeyRefusedError,
	AttestationInfoHttpError,
	CacheAlreadyExistsError,
	CacheClosedError,
	CacheNotEmptyError,
	CacheRetentionRuleLimitExceededError,
	CommitSessionLimitError,
	DatabaseOverloadedError,
	MetadataCandidateBudgetExceededError,
	MetadataNarInfoInvalidError,
	MetadataNarInfoTooLargeError,
	MetadataScopeChangedError,
	R2UnavailableError,
	RelayedReadRefusal,
	ServerHttpError,
	SigningKeyBackfillIncompleteError,
	SigningKeyRotationAbortNotAllowedError,
	SigningKeyRotationInProgressError,
	SubrequestTimeoutError,
	TenantAdmissionUnavailableError,
	TenantMembershipUnpublishedError,
	TenantOffboardingError,
	UploadNotFoundError,
	UploadRequestLimitExceededError
} from '../errors.ts';
import { type FaultOutcome } from '../http/fault-response.ts';

import { bridgedError, readProbeErrorResponse } from './error-bridge.ts';

describe('bridgedError', () => {
	it('maps a closed cache to its declared conflict', () => {
		const error = new CacheClosedError({
			kind: 'named',
			name: cacheNameSchema.parse('pr-1')
		});
		const bridged = bridgedError(rootLogger(), error);
		if (!(bridged instanceof ORPCError)) {
			throw new TypeError('Expected an oRPC error');
		}
		expect(bridged.toJSON()).toStrictEqual({
			defined: true,
			code: 'CACHE_CLOSED',
			status: StatusCodes.CONFLICT,
			message: error.message,
			data: { cache: { kind: 'named', name: 'pr-1' } }
		});
	});

	it.each([
		{
			name: 'a refusal to the declared forbidden error',
			error: new AccessKeyRefusedError('expiry-required'),
			expected: {
				code: 'ACCESS_KEY_REFUSED',
				status: StatusCodes.FORBIDDEN,
				data: { problem: 'expiry-required' }
			}
		},
		{
			name: 'a limit to the declared conflict',
			error: new AccessKeyLimitError('tenant', 1000),
			expected: {
				code: 'ACCESS_KEY_LIMIT',
				status: StatusCodes.CONFLICT,
				data: { limit: 'tenant', maximum: 1000 }
			}
		},
		{
			name: 'an expiry that has passed to a bad request',
			error: new AccessKeyExpiryPastError(),
			expected: {
				code: 'BAD_REQUEST',
				status: StatusCodes.BAD_REQUEST,
				data: undefined
			}
		}
	])('maps an access-key $name', ({ error, expected }) => {
		const bridged = bridgedError(rootLogger(), error);
		if (!(bridged instanceof ORPCError)) {
			throw new TypeError('Expected an oRPC error');
		}
		expect(bridged.toJSON()).toStrictEqual({
			defined: expected.code !== 'BAD_REQUEST',
			message: error.message,
			...expected
		});
	});

	it('maps upload request limits to the declared nonretryable error', () => {
		const error = new UploadRequestLimitExceededError(100);
		const headers = new Headers();
		const bridged = bridgedError(rootLogger(), error, {
			responseHeaders: headers
		});
		if (!(bridged instanceof ORPCError)) {
			throw new TypeError('Expected an oRPC error');
		}
		expect({
			body: bridged.toJSON(),
			headers: Object.fromEntries(headers)
		}).toStrictEqual({
			body: {
				defined: true,
				code: 'UPLOAD_REQUEST_LIMIT_EXCEEDED',
				status: 413,
				message: error.message,
				data: { maxPaths: 100 }
			},
			headers: { 'x-cupboard-upload-max-paths': '100' }
		});
	});

	let capture: Capture;
	const incomingKeyId = signingKeyIdSchema.parse(
		'123e4567-e89b-12d3-a456-426614174000'
	);

	beforeEach(() => {
		capture = startCapture();
	});

	afterEach(() => {
		capture.stop();
	});

	it('returns CACHE_NOT_EMPTY with the cache name', () => {
		const bridged = bridgedError(
			rootLogger(),
			new CacheNotEmptyError({
				kind: 'named',
				name: cacheNameSchema.parse('builds')
			})
		);

		expect(bridged).toBeInstanceOf(ORPCError);
		expect(bridged).toMatchObject({
			code: 'CACHE_NOT_EMPTY',
			status: StatusCodes.CONFLICT,
			message:
				'The cache contains store paths. Set force to true to delete it.',
			data: { cache: { kind: 'named', name: 'builds' } }
		});
		expect(capture.logs).toStrictEqual([]);
	});

	it('returns TENANT_OFFBOARDING with the tenant being removed', () => {
		const bridged = bridgedError(
			rootLogger(),
			new TenantOffboardingError(tenantIdSchema.parse('beta'))
		);

		expect(bridged).toBeInstanceOf(ORPCError);
		expect(
			z
				.object({ code: z.string(), status: z.number(), data: z.unknown() })
				.parse(bridged)
		).toStrictEqual({
			code: 'TENANT_OFFBOARDING',
			status: StatusCodes.CONFLICT,
			data: { id: 'beta' }
		});
		expect(capture.logs).toStrictEqual([]);
	});

	it('returns TENANT_MEMBERSHIP_UNPUBLISHED with the tenant and the retry delay, and sets Retry-After', () => {
		const error = new TenantMembershipUnpublishedError(
			tenantIdSchema.parse('beta'),
			new Error('KV refused the filter')
		);
		const headers = new Headers();

		const bridged = bridgedError(rootLogger(), error, {
			responseHeaders: headers
		});
		if (!(bridged instanceof ORPCError)) {
			throw new TypeError('Expected an oRPC error');
		}

		expect({
			error: bridged.toJSON(),
			retryAfter: headers.get('retry-after'),
			logs: capture.logs
		}).toStrictEqual({
			error: {
				defined: false,
				code: 'TENANT_MEMBERSHIP_UNPUBLISHED',
				status: StatusCodes.SERVICE_UNAVAILABLE,
				message: error.message,
				data: { id: 'beta', retryAfterSeconds: 5 }
			},
			retryAfter: '5',
			logs: []
		});
	});

	it('returns CACHE_ALREADY_EXISTS with the cache scope', () => {
		const bridged = bridgedError(
			rootLogger(),
			new CacheAlreadyExistsError({ kind: 'default' })
		);

		expect(bridged).toBeInstanceOf(ORPCError);
		expect(bridged).toMatchObject({
			code: 'CACHE_ALREADY_EXISTS',
			status: StatusCodes.CONFLICT,
			message: 'The requested cache already exists',
			data: { cache: { kind: 'default' } }
		});
		expect(capture.logs).toStrictEqual([]);
	});

	it('returns a typed error when a cache exceeds the retention rule limit', () => {
		const bridged = bridgedError(
			rootLogger(),
			new CacheRetentionRuleLimitExceededError(4096)
		);

		expect(bridged).toMatchObject({
			code: 'CACHE_RETENTION_RULE_LIMIT_EXCEEDED',
			status: StatusCodes.CONFLICT,
			message:
				'A cache supports at most 4096 root retention overrides. Remove an override before adding another.'
		});
		expect(capture.logs).toStrictEqual([]);
	});

	it('preserves the status and message of a generic ServerHttpError', () => {
		const bridged = bridgedError(
			rootLogger(),
			new UploadNotFoundError(uploadIdSchema.parse('upload-1'))
		);

		expect(bridged).toBeInstanceOf(ORPCError);
		expect(bridged).toMatchObject({
			code: 'NOT_FOUND',
			status: StatusCodes.NOT_FOUND,
			message: 'Upload not found'
		});
		expect(capture.logs).toStrictEqual([]);
	});

	it.each([
		{ name: 'an R2 503', error: new R2UnavailableError(new Error('r2 down')) },
		{
			name: 'a 500 server fault',
			error: new MetadataNarInfoInvalidError(undefined, new Error('bad'))
		},
		{
			name: 'a 502 attestation list refusal',
			error: new AttestationInfoHttpError(
				attestationListInvalidErrorCode,
				'The attestation list is invalid'
			)
		}
	])('reports $name as rendered and logs nothing', ({ error }) => {
		const outcomes: FaultOutcome[] = [];

		bridgedError(rootLogger(), error, {
			onOutcome: (outcome) => {
				outcomes.push(outcome);
			}
		});

		expect({ outcomes, logs: capture.logs }).toStrictEqual({
			outcomes: [{ kind: 'rendered', error }],
			logs: []
		});
	});

	it('reports the DatabaseOverloadedError that it renders for a raw D1 overload', () => {
		const outcomes: FaultOutcome[] = [];

		bridgedError(rootLogger(), new Error(d1QueueOverloadMessage), {
			onOutcome: (outcome) => {
				outcomes.push(outcome);
			}
		});

		expect(outcomes).toStrictEqual([
			{
				kind: 'rendered',
				error: new DatabaseOverloadedError(new Error(d1QueueOverloadMessage))
			}
		]);
	});

	it('reports an unmapped error as reported because it logs an error-level record itself', () => {
		const outcomes: FaultOutcome[] = [];

		bridgedError(rootLogger(), new Error('boom'), {
			onOutcome: (outcome) => {
				outcomes.push(outcome);
			}
		});

		expect({
			outcomes,
			messages: capture.logs.map((log) => log.message)
		}).toStrictEqual({
			outcomes: [{ kind: 'reported' }],
			messages: ['unhandled server error']
		});
	});

	it('reports as forwarded a refusal that a read probe relays', () => {
		const outcomes: FaultOutcome[] = [];

		bridgedError(
			rootLogger(),
			new RelayedReadRefusal(StatusCodes.SERVICE_UNAVAILABLE, 'later', 5),
			{
				onOutcome: (outcome) => {
					outcomes.push(outcome);
				}
			}
		);

		expect({ outcomes, logs: capture.logs }).toStrictEqual({
			outcomes: [{ kind: 'forwarded' }],
			logs: []
		});
	});

	it.each([d1QueueOverloadMessage, d1AccountThrottleMessage])(
		'maps the D1 overload %j to a retryable 503 and logs it',
		(message) => {
			const headers = new Headers();
			const overload = new Error(message);

			const bridged = bridgedError(rootLogger(), overload, {
				responseHeaders: headers
			});

			expect(bridged).toBeInstanceOf(ORPCError);
			expect({
				bridged: bridged instanceof ORPCError ? bridged.toJSON() : bridged,
				headers: Object.fromEntries(headers),
				logs: capture.logs
			}).toStrictEqual({
				bridged: {
					defined: false,
					code: 'SERVICE_UNAVAILABLE',
					status: StatusCodes.SERVICE_UNAVAILABLE,
					message: 'Database is temporarily overloaded',
					data: { retryAfterSeconds: 5 }
				},
				headers: { 'cache-control': 'no-store', 'retry-after': '5' },
				logs: [
					{
						level: 'warning',
						category: ['cupboard'],
						message: 'request refused: database overloaded',
						properties: { error: overload }
					}
				]
			});
		}
	);

	it.each([
		{
			name: 'a typed server error',
			error: new TenantAdmissionUnavailableError(
				new Error(d1AccountThrottleMessage)
			),
			expected: {
				defined: false,
				code: 'SERVICE_UNAVAILABLE',
				status: StatusCodes.SERVICE_UNAVAILABLE,
				message: 'Tenant admission is temporarily unavailable',
				data: { retryAfterSeconds: 5 }
			},
			logs: []
		},
		{
			name: 'a defined oRPC error',
			error: new ORPCError('CACHE_CLOSED', {
				defined: true,
				status: StatusCodes.CONFLICT,
				message: 'The cache is closed',
				data: { cache: 'pr-1' },
				cause: new Error(d1AccountThrottleMessage)
			}),
			expected: {
				defined: true,
				code: 'CACHE_CLOSED',
				status: StatusCodes.CONFLICT,
				message: 'The cache is closed',
				data: { cache: 'pr-1' }
			},
			logs: []
		}
	])(
		'keeps $name whose cause is a D1 overload',
		({ error, expected, logs }) => {
			const bridged = bridgedError(rootLogger(), error);

			expect(bridged).toBeInstanceOf(ORPCError);
			expect({
				bridged: bridged instanceof ORPCError ? bridged.toJSON() : bridged,
				logs: capture.logs
			}).toStrictEqual({ bridged: expected, logs });
		}
	);

	it('renders a subrequest timeout inside a Drizzle query error as a retryable 503', () => {
		const timeout = new SubrequestTimeoutError('d1.raw');
		const headers = new Headers();
		const outcomes: FaultOutcome[] = [];

		const bridged = bridgedError(
			rootLogger(),
			new DrizzleQueryError('select 1', [], timeout),
			{
				responseHeaders: headers,
				onOutcome: (outcome) => {
					outcomes.push(outcome);
				}
			}
		);

		expect({
			bridged,
			headers: Object.fromEntries(headers),
			outcomes,
			logs: capture.logs
		}).toStrictEqual({
			bridged: new ORPCError('SERVICE_UNAVAILABLE', {
				status: StatusCodes.SERVICE_UNAVAILABLE,
				message: timeout.message,
				data: { retryAfterSeconds: timeout.retryAfterSeconds }
			}),
			headers: { 'cache-control': 'no-store', 'retry-after': '5' },
			outcomes: [{ kind: 'rendered', error: timeout }],
			logs: []
		});
	});

	it('preserves retry metadata in the oRPC response headers', () => {
		const headers = new Headers();

		bridgedError(rootLogger(), new CommitSessionLimitError(10), {
			responseHeaders: headers
		});

		expect(Object.fromEntries(headers)).toStrictEqual({
			'cache-control': 'no-store',
			'retry-after': '5'
		});
	});

	it.each<{
		name: string;
		error: ServerHttpError;
		code: string;
		message: string;
	}>([
		{
			name: 'an active rotation',
			error: new SigningKeyRotationInProgressError(incomingKeyId),
			code: 'SIGNING_KEY_ROTATION_IN_PROGRESS',
			message: 'A signing key backfill is already in progress'
		},
		{
			name: 'an incomplete backfill',
			error: new SigningKeyBackfillIncompleteError(incomingKeyId),
			code: 'SIGNING_KEY_BACKFILL_INCOMPLETE',
			message: 'The signing key cannot be retired until backfill is complete'
		},
		{
			name: 'a rotation which cannot be aborted',
			error: new SigningKeyRotationAbortNotAllowedError(incomingKeyId),
			code: 'SIGNING_KEY_ROTATION_ABORT_NOT_ALLOWED',
			message: 'Only an incomplete incoming signing key can be aborted'
		}
	])('maps $name to its defined contract error', ({ error, code, message }) => {
		const bridged = bridgedError(rootLogger(), error);

		expect(bridged).toBeInstanceOf(ORPCError);
		expect(bridged).toMatchObject({
			code,
			status: StatusCodes.CONFLICT,
			message,
			data: { id: incomingKeyId }
		});
		expect(capture.logs).toStrictEqual([]);
	});

	it('passes an ORPCError through untouched and does not log it', () => {
		const orpcError = new ORPCError('UNAUTHORIZED');

		const bridged = bridgedError(rootLogger(), orpcError);

		expect(bridged).toBe(orpcError);
		expect(capture.logs).toStrictEqual([]);
	});

	it('restores the full issues of an input validation failure', () => {
		const parsed = z
			.object({
				narHash: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
				sources: z.array(z.string()).max(16)
			})
			.safeParse({
				narHash: 'sha256:not-a-valid-hash',
				sources: Array.from({ length: 17 }, () => 'source')
			});

		if (parsed.success) {
			throw new TypeError('Expected the input to fail validation');
		}

		// oRPC 1.17 narrows the failure's `data.issues` to the public shape
		// (`message` and `path`); the full issues stay on the cause.
		const orpcError = new ORPCError('BAD_REQUEST', {
			message: 'Input validation failed',
			data: {
				issues: parsed.error.issues.map((issue) => ({
					message: issue.message,
					path: issue.path
				}))
			},
			cause: new ValidationError({
				message: 'Input validation failed',
				issues: parsed.error.issues,
				data: { narHash: 'sha256:not-a-valid-hash' }
			})
		});

		const bridged = bridgedError(rootLogger(), orpcError);

		if (!(bridged instanceof ORPCError)) {
			throw new TypeError('Expected an oRPC error');
		}

		expect(bridged.toJSON()).toStrictEqual({
			defined: false,
			code: 'BAD_REQUEST',
			status: StatusCodes.BAD_REQUEST,
			message: 'Input validation failed',
			data: { issues: parsed.error.issues }
		});
		expect(capture.logs).toStrictEqual([]);
	});

	it('logs an unexpected fault with the logger fields and returns it unchanged', () => {
		const fault = new Error('Too many subrequests');
		const logger = rootLogger().with({ ray: 'a113b23c78faf6c2' });

		const bridged = bridgedError(logger, fault);

		expect(bridged).toBe(fault);
		expect(capture.logs).toHaveLength(1);
		expect(capture.logs[0]).toMatchObject({
			level: 'error',
			message: 'unhandled server error',
			properties: { ray: 'a113b23c78faf6c2', error: fault }
		});
	});
});

describe('readProbeErrorResponse', () => {
	const storePath = storePathSchema.parse(
		`/nix/store/${'3'.repeat(32)}-metadata`
	);

	it.each([
		{
			name: 'an oversized narinfo',
			error: new MetadataNarInfoTooLargeError(storePath, 1024),
			status: StatusCodes.REQUEST_TOO_LONG,
			code: narInfoTooLargeErrorCode,
			data: { storePath }
		},
		{
			name: 'an invalid narinfo',
			error: new MetadataNarInfoInvalidError(storePath, new Error('invalid')),
			status: StatusCodes.INTERNAL_SERVER_ERROR,
			code: narInfoInvalidErrorCode,
			data: { storePath }
		},
		{
			name: 'an invalid narinfo of an unknown path',
			error: new MetadataNarInfoInvalidError(undefined, new Error('invalid')),
			status: StatusCodes.INTERNAL_SERVER_ERROR,
			code: narInfoInvalidErrorCode,
			data: {}
		},
		{
			name: 'a candidate budget refusal',
			error: new MetadataCandidateBudgetExceededError(2, 1024),
			status: StatusCodes.REQUEST_TOO_LONG,
			code: candidateBudgetExceededErrorCode,
			data: undefined
		},
		{
			name: 'a changed scope',
			error: new MetadataScopeChangedError(),
			status: StatusCodes.CONFLICT,
			code: readScopeChangedErrorCode,
			data: undefined
		}
	])(
		'renders $name as a typed error',
		async ({ error, status, code, data }) => {
			const response = readProbeErrorResponse(error);

			expect({
				status: response.status,
				cacheControl: response.headers.get('cache-control'),
				body: await response.json()
			}).toStrictEqual({
				status,
				cacheControl: 'no-store',
				body: {
					defined: true,
					code,
					status,
					message: error.message,
					...(data !== undefined && { data })
				}
			});
		}
	);

	it('renders a retryable refusal with its delay in the data and the header', async () => {
		const error = new SubrequestTimeoutError('path-info.body');
		const response = readProbeErrorResponse(error);

		expect({
			status: response.status,
			retryAfter: response.headers.get('retry-after'),
			body: await response.json()
		}).toStrictEqual({
			status: StatusCodes.SERVICE_UNAVAILABLE,
			retryAfter: '5',
			body: {
				defined: false,
				code: 'SERVICE_UNAVAILABLE',
				status: StatusCodes.SERVICE_UNAVAILABLE,
				message: error.message,
				data: { retryAfterSeconds: 5 }
			}
		});
	});
});
