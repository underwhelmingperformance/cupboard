import {
	accessKeyLimitSchema,
	accessKeyRefusalProblemSchema
} from '@cupboard/protocol/access-keys';
import { transientExitCode } from '@cupboard/shared/errors';
import { ORPCError } from '@orpc/client';
import { describe, expect, it } from 'vitest';

import {
	AccessKeyLimitExceededError,
	AccessKeyRefusedError,
	AdminApiTransientError,
	type AdminApiTransientStatus,
	CacheRemovedError,
	QuotaBelowUsageError,
	QuotaExceededError,
	ScopeForbiddenError,
	SessionRejectedError,
	TenantMembershipUnpublishedError,
	TenantOffboardingError
} from '../errors.ts';

import { isRpcNotFoundError, translateRpcError } from './rpc-errors.ts';

describe('isRpcNotFoundError', () => {
	it.each([
		['NOT_FOUND', 404, true],
		['INTERNAL_SERVER_ERROR', 404, false],
		['NOT_FOUND', 503, false]
	])('classifies $code at HTTP $status', (code, status, expected) => {
		expect(isRpcNotFoundError(new ORPCError(code, { status }))).toBe(expected);
	});
});

describe('translateRpcError', () => {
	it.each([
		{ code: 'UNAUTHORIZED', expected: SessionRejectedError },
		{ code: 'FORBIDDEN', expected: ScopeForbiddenError },
		{ code: 'INSUFFICIENT_STORAGE', expected: QuotaExceededError }
	])('translates $code into its CLI error type', ({ code, expected }) => {
		const translated = translateRpcError(
			new ORPCError(code, { status: 400, message: 'raw' })
		);

		expect(translated).toBeInstanceOf(expected);
	});

	it('uses the INSUFFICIENT_STORAGE message as the quota error detail', () => {
		const translated = translateRpcError(
			new ORPCError('INSUFFICIENT_STORAGE', {
				status: 507,
				message: 'Cache builds is over its 10 GB quota.'
			})
		);

		expect(translated).toBeInstanceOf(QuotaExceededError);

		if (translated instanceof QuotaExceededError) {
			expect({
				name: translated.name,
				detail: translated.detail
			}).toStrictEqual({
				name: 'QuotaExceededError',
				detail: 'Cache builds is over its 10 GB quota.'
			});
		}
	});

	it.each<{
		code: string;
		status: number;
		keepAuthCause: boolean;
		expected: (cause: ORPCError<string, unknown>) => Error;
	}>([
		{
			code: 'UNAUTHORIZED',
			status: 401,
			keepAuthCause: false,
			expected: () => new SessionRejectedError()
		},
		{
			code: 'UNAUTHORIZED',
			status: 401,
			keepAuthCause: true,
			expected: (cause: ORPCError<string, unknown>) =>
				new SessionRejectedError({ cause })
		},
		{
			code: 'FORBIDDEN',
			status: 403,
			keepAuthCause: false,
			expected: () => new ScopeForbiddenError()
		},
		{
			code: 'FORBIDDEN',
			status: 403,
			keepAuthCause: true,
			expected: (cause: ORPCError<string, unknown>) =>
				new ScopeForbiddenError({ cause })
		},
		{
			code: 'INSUFFICIENT_STORAGE',
			status: 507,
			keepAuthCause: true,
			expected: () => new QuotaExceededError('Over quota')
		}
	])(
		'converts $code with keepAuthCause $keepAuthCause',
		({ code, status, keepAuthCause, expected }) => {
			const error = new ORPCError(code, { status, message: 'Over quota' });
			const translated = translateRpcError(error, { keepAuthCause });
			const expectedError = expected(error);

			expect({ translated, cause: causeOf(translated) }).toStrictEqual({
				translated: expectedError,
				cause: expectedError.cause
			});
		}
	);

	it.each<{ code: string; status: AdminApiTransientStatus }>([
		{ code: 'TIMEOUT', status: 408 },
		{ code: 'TOO_MANY_REQUESTS', status: 429 },
		{ code: 'CACHE_LISTING_PROJECTION_PENDING', status: 503 }
	])(
		'converts a $status oRPC error into a transient admin-API error',
		({ code, status }) => {
			const error = new ORPCError(code, { status });

			expect(translateRpcError(error)).toStrictEqual(
				new AdminApiTransientError(status, code, { cause: error })
			);
		}
	);

	it('keeps the retry delay of a transient oRPC error', () => {
		const error = new ORPCError('SERVICE_UNAVAILABLE', {
			status: 503,
			data: { retryAfterSeconds: 5 }
		});
		const translated = translateRpcError(error);

		expect({
			translated,
			retryAfterSeconds:
				translated instanceof AdminApiTransientError
					? translated.retryAfterSeconds
					: undefined
		}).toStrictEqual({
			translated: new AdminApiTransientError(503, 'SERVICE_UNAVAILABLE', {
				cause: error,
				retryAfterSeconds: 5
			}),
			retryAfterSeconds: 5
		});
	});

	it('converts a 507 without an oRPC error envelope into a quota error', () => {
		const error = new ORPCError('MALFORMED_ORPC_ERROR_RESPONSE', {
			status: 507
		});

		expect(translateRpcError(error)).toStrictEqual(
			new QuotaExceededError('', { cause: error })
		);
	});

	it('translates TENANT_MEMBERSHIP_UNPUBLISHED into TenantMembershipUnpublishedError with the tenant and the retry delay', () => {
		const error = new ORPCError('TENANT_MEMBERSHIP_UNPUBLISHED', {
			status: 503,
			message: 'raw',
			data: { id: 'beta', retryAfterSeconds: 5 }
		});
		const translated = translateRpcError(error);

		expect(
			translated instanceof TenantMembershipUnpublishedError
				? {
						name: translated.name,
						tenant: translated.tenant,
						retryAfterSeconds: translated.retryAfterSeconds,
						cause: translated.cause,
						exitCode: translated.exitCode
					}
				: translated
		).toStrictEqual({
			name: 'TenantMembershipUnpublishedError',
			tenant: 'beta',
			retryAfterSeconds: 5,
			cause: error,
			exitCode: transientExitCode
		});
	});

	it('translates TENANT_OFFBOARDING into TenantOffboardingError with the tenant ID', () => {
		const translated = translateRpcError(
			new ORPCError('TENANT_OFFBOARDING', {
				status: 409,
				message: 'raw',
				data: { id: 'beta' }
			})
		);

		expect(
			translated instanceof TenantOffboardingError
				? { name: translated.name, tenant: translated.tenant }
				: translated
		).toStrictEqual({ name: 'TenantOffboardingError', tenant: 'beta' });
	});

	it.each([
		{ cache: { kind: 'named', name: 'builds' }, expected: 'builds' },
		{ cache: { kind: 'default' }, expected: '(default)' }
	])(
		'translates CACHE_REMOVED into CacheRemovedError for the cache $expected',
		({ cache, expected }) => {
			const translated = translateRpcError(
				new ORPCError('CACHE_REMOVED', {
					status: 410,
					message: 'raw',
					data: { cache }
				})
			);

			expect(translated).toStrictEqual(new CacheRemovedError(expected));
		}
	);

	it('returns CACHE_REMOVED unchanged when its data does not identify a cache', () => {
		const error = new ORPCError('CACHE_REMOVED', {
			status: 410,
			message: 'raw',
			data: { cache: 'builds' }
		});

		expect(translateRpcError(error)).toBe(error);
	});

	it('reports the charged bytes when a quota would be below them', () => {
		const translated = translateRpcError(
			new ORPCError('TENANT_QUOTA_BELOW_USAGE', {
				status: 409,
				message: 'raw',
				data: { id: 'beta', usedBytes: 2_000_000 }
			})
		);

		expect(
			translated instanceof QuotaBelowUsageError
				? {
						name: translated.name,
						tenant: translated.tenant,
						usedBytes: translated.usedBytes
					}
				: translated
		).toStrictEqual({
			name: 'QuotaBelowUsageError',
			tenant: 'beta',
			usedBytes: 2_000_000
		});
	});

	it('returns an unrecognised oRPC code unchanged', () => {
		const error = new ORPCError('NOT_FOUND', {
			status: 404,
			message: 'unchanged'
		});

		expect(translateRpcError(error)).toBe(error);
	});

	it('returns a non-oRPC error unchanged', () => {
		const error = new Error('boom');

		expect(translateRpcError(error)).toBe(error);
	});
});

function causeOf(error: unknown): unknown {
	return error instanceof Error ? error.cause : undefined;
}

describe('translateRpcError for access keys', () => {
	it.each(accessKeyLimitSchema.options)(
		'translates the %s limit with its maximum',
		(limit) => {
			const translated = translateRpcError(
				new ORPCError('ACCESS_KEY_LIMIT', {
					status: 409,
					data: { limit, maximum: 256 }
				})
			);

			expect(
				translated instanceof AccessKeyLimitExceededError
					? { limit: translated.limit, maximum: translated.maximum }
					: translated
			).toStrictEqual({ limit, maximum: 256 });
		}
	);

	it.each(accessKeyRefusalProblemSchema.options)(
		'translates the refusal %s',
		(problem) => {
			const translated = translateRpcError(
				new ORPCError('ACCESS_KEY_REFUSED', { status: 403, data: { problem } })
			);

			expect(
				translated instanceof AccessKeyRefusedError
					? translated.problem
					: translated
			).toBe(problem);
		}
	);
});
