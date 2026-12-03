import {
	rootNameSchema,
	storePathSchema,
	tenantIdSchema
} from '@cupboard/nix-store/scalars';
import { type TenantStatus } from '@cupboard/protocol/tenants';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { StatusCodes } from 'http-status-codes';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
	CommitSessionGrantsUnavailableError,
	ControlSubjectTokenUntrustedError,
	knownServerError,
	OAuthError,
	RefreshTokenRequiredError,
	RootTargetsUnavailableError,
	type ServerHttpError,
	StaleRefreshTokenError,
	SubjectTokenAudienceInvalidError,
	SubjectTokenIssuerInvalidError,
	SubjectTokenNotJwtError,
	SubjectTokenRequiredError,
	SubjectTokenSubjectMissingError,
	SubjectTokenVerificationFailedError,
	SubrequestTimeoutError,
	TenantSubjectTokenUntrustedError,
	TenantWritesStoppedError,
	TokenRequestBodyInvalidError,
	UnsupportedGrantTypeError,
	UnsupportedSubjectTokenTypeError
} from './errors.ts';

describe('OAuth errors', () => {
	it.each<{
		error: OAuthError;
		name: string;
		code: string;
		problem: string;
	}>([
		{
			error: new SubjectTokenRequiredError(),
			name: 'SubjectTokenRequiredError',
			code: 'invalid_request',
			problem: 'subject-token-required'
		},
		{
			error: new UnsupportedSubjectTokenTypeError('urn:example:token'),
			name: 'UnsupportedSubjectTokenTypeError',
			code: 'invalid_request',
			problem: 'unsupported-subject-token-type'
		},
		{
			error: new RefreshTokenRequiredError(),
			name: 'RefreshTokenRequiredError',
			code: 'invalid_request',
			problem: 'refresh-token-required'
		},
		{
			error: new TokenRequestBodyInvalidError(new z.ZodError([])),
			name: 'TokenRequestBodyInvalidError',
			code: 'invalid_request',
			problem: 'schema-mismatch'
		},
		{
			error: new StaleRefreshTokenError(),
			name: 'StaleRefreshTokenError',
			code: 'invalid_grant',
			problem: 'stale-refresh-token'
		},
		{
			error: new SubjectTokenNotJwtError(),
			name: 'SubjectTokenNotJwtError',
			code: 'invalid_request',
			problem: 'subject-token-invalid'
		},
		{
			error: new SubjectTokenVerificationFailedError(),
			name: 'SubjectTokenVerificationFailedError',
			code: 'invalid_request',
			problem: 'subject-token-invalid'
		},
		{
			error: new SubjectTokenSubjectMissingError(),
			name: 'SubjectTokenSubjectMissingError',
			code: 'invalid_request',
			problem: 'subject-token-invalid'
		},
		{
			error: new SubjectTokenIssuerInvalidError(),
			name: 'SubjectTokenIssuerInvalidError',
			code: 'invalid_request',
			problem: 'subject-token-invalid'
		},
		{
			error: new SubjectTokenAudienceInvalidError(),
			name: 'SubjectTokenAudienceInvalidError',
			code: 'invalid_request',
			problem: 'subject-token-invalid'
		},
		{
			error: new TenantSubjectTokenUntrustedError(),
			name: 'TenantSubjectTokenUntrustedError',
			code: 'invalid_request',
			problem: 'subject-token-untrusted'
		},
		{
			error: new ControlSubjectTokenUntrustedError(),
			name: 'ControlSubjectTokenUntrustedError',
			code: 'invalid_request',
			problem: 'subject-token-untrusted'
		}
	])(
		'$name sets error to $code and problem to $problem',
		({ error, name, code, problem }) => {
			expect({
				name: error.name,
				code: error.error,
				problem: error.problem,
				status: error.status
			}).toStrictEqual({
				name,
				code,
				problem,
				status: StatusCodes.BAD_REQUEST
			});
		}
	);

	it('UnsupportedGrantTypeError records the grant type and leaves problem undefined', () => {
		const error = new UnsupportedGrantTypeError('authorization_code');

		expect({
			name: error.name,
			code: error.error,
			grantType: error.grantType,
			problem: error.problem,
			status: error.status
		}).toStrictEqual({
			name: 'UnsupportedGrantTypeError',
			code: 'unsupported_grant_type',
			grantType: 'authorization_code',
			problem: undefined,
			status: StatusCodes.BAD_REQUEST
		});
	});
});

describe('tenant write and root errors', () => {
	const tenant = tenantIdSchema.parse('acme');

	it.each<{ readonly tenantStatus: TenantStatus | undefined }>([
		{ tenantStatus: 'suspended' },
		{ tenantStatus: 'offboarding' },
		{ tenantStatus: 'offboarded' },
		{ tenantStatus: undefined }
	])(
		'TenantWritesStoppedError records registry status $tenantStatus',
		({ tenantStatus }) => {
			const error = new TenantWritesStoppedError(tenant, tenantStatus);

			expect({
				name: error.name,
				tenant: error.tenant,
				tenantStatus: error.tenantStatus,
				status: error.status
			}).toStrictEqual({
				name: 'TenantWritesStoppedError',
				tenant,
				tenantStatus,
				status: StatusCodes.FORBIDDEN
			});
		}
	);

	it('RootTargetsUnavailableError records the root name and unavailable paths', () => {
		const rootName = rootNameSchema.parse('ci');
		const targets = [
			storePathSchema.parse(
				'/nix/store/00000000000000000000000000000000-alpha'
			),
			storePathSchema.parse('/nix/store/11111111111111111111111111111111-beta')
		];
		const error = new RootTargetsUnavailableError(rootName, targets);

		expect({
			name: error.name,
			rootName: error.rootName,
			targets: error.targets,
			status: error.status
		}).toStrictEqual({
			name: 'RootTargetsUnavailableError',
			rootName,
			targets,
			status: StatusCodes.CONFLICT
		});
	});
});

describe('knownServerError', () => {
	const timeout = new SubrequestTimeoutError('d1.raw');
	const grants = new CommitSessionGrantsUnavailableError(timeout);

	it.each<{
		readonly name: string;
		readonly error: unknown;
		readonly known: ServerHttpError | undefined;
	}>([
		{ name: 'a typed error', error: timeout, known: timeout },
		{
			name: 'a typed error inside a Drizzle query error',
			error: new DrizzleQueryError('select 1', [], timeout),
			known: timeout
		},
		{
			name: 'an untyped error inside a Drizzle query error',
			error: new DrizzleQueryError('select 1', [], new Error('disk')),
			known: undefined
		},
		{
			name: 'a typed error inside an untyped wrapper',
			error: new Error('wrapped', { cause: timeout }),
			known: undefined
		},
		{
			name: 'a typed error inside another typed error',
			error: grants,
			known: grants
		}
	])('finds the expected error for $name', ({ error, known }) => {
		expect(knownServerError(error)).toBe(known);
	});
});
