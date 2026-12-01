import { tenantIdSchema } from '@cupboard/nix-store/scalars';
import {
	charactersRead,
	unsafeRegularExpressions
} from '@cupboard/shared/scan-cost.test-support';
import { ORPCError } from '@orpc/client';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { AuthorizationAccessDeniedError } from './auth/oidc-login.ts';
import {
	CliError,
	CommitSocketCapabilityMismatchError,
	CupboardHttpError,
	InvalidCacheAccessKeysError,
	ReferenceSourceReadRefusedError,
	ScopeForbiddenError,
	SessionRejectedError,
	SessionRenewalExpiredError,
	SessionRenewalUnconfirmedError,
	TenantCreateIncompleteError,
	TenantMembershipUnpublishedError,
	TransitionIncompleteError,
	UnreachableHostError
} from './errors.ts';
import { formatHumanError } from './human-errors.ts';

const target = new URL('https://cupboard.example.workers.dev/t/acme');
const refusedReadResources = JSON.stringify([
	{
		type: 'cupboard_cache',
		cache: { kind: 'named', name: 'gh-1234-pr-42' },
		actions: ['cache:content-read']
	},
	{
		type: 'cupboard_cache',
		cache: { kind: 'default' },
		actions: ['cache:content-read']
	},
	{
		type: 'cupboard_view',
		view: 'pull-requests-1234',
		actions: ['view:content-read']
	}
]);

describe('human error presentation', () => {
	it.each([undefined, 'v0.0.34'])(
		'keeps blocked-upgrade recovery safe at each presentation level (%s)',
		(completedBy) => {
			const error = new TransitionIncompleteError(
				'cache-identity',
				'blob-reference-read-authority',
				completedBy
			);
			const summary =
				'An earlier upgrade must complete before this release can be deployed. Run again with --debug to check which releases can complete the upgrade before choosing an intermediate release. ' +
				(completedBy === undefined
					? 'Do not deploy a release older than the currently deployed release. '
					: `The intermediate release must be ${completedBy} or later and must not be older than the currently deployed release. `) +
				'If the currently deployed release is compatible, rerun it with the same source to finish the earlier upgrade, then deploy this release.';

			expect({
				summary: formatHumanError(error),
				details: formatHumanError(error, { debug: false }),
				debug: formatHumanError(error, { debug: true })
			}).toStrictEqual({
				summary,
				details: summary,
				debug: `${summary}\n${error.message}`
			});
		}
	);

	it.each<{
		error: Error;
		expected: string;
	}>([
		{
			error: new AuthorizationAccessDeniedError(),
			expected:
				'Sign-in was declined. Run `cupboard login https://cupboard.example.workers.dev/t/acme` again to authorise access.'
		},
		{
			error: new ScopeForbiddenError(),
			expected:
				'You do not have permission to publish for https://cupboard.example.workers.dev/t/acme. Ask the tenant administrator or deployment operator to grant this access.'
		},
		{
			error: new SessionRejectedError({
				cause: new Error('UNAUTHORIZED internals')
			}),
			expected:
				'Your saved sign-in was refused. Run `cupboard login https://cupboard.example.workers.dev/t/acme` to sign in again.'
		},
		{
			error: new SessionRenewalUnconfirmedError(
				'cupboard.example.workers.dev',
				5,
				30_000,
				new Error('server internals')
			),
			expected:
				'The CLI could not confirm the renewal of your saved sign-in, and the server may already have replaced it. Run the command again straight away: the CLI can repeat the renewal until 30 seconds after its first attempt. If the command then reports that the sign-in can no longer be renewed, run `cupboard login https://cupboard.example.workers.dev/t/acme`.'
		},
		{
			error: new SessionRenewalExpiredError(
				'cupboard.example.workers.dev',
				30_000
			),
			expected:
				'The CLI could not confirm the renewal of your saved sign-in within 30 seconds of its first attempt, so it can no longer renew it. Run `cupboard login https://cupboard.example.workers.dev/t/acme` to sign in again.'
		},
		{
			error: new UnreachableHostError(
				'cupboard.example.workers.dev',
				new Error('fetch failed')
			),
			expected:
				'Could not connect to cupboard.example.workers.dev. Check the deployment URL and your network connection, then retry.'
		},
		{
			error: new CupboardHttpError(
				'POST',
				'/upload/negotiate',
				500,
				'<html>provider internals</html>'
			),
			expected:
				'The server could not complete the request. Publication may be incomplete. Check its status before retrying.'
		},
		{
			error: new ReferenceSourceReadRefusedError(
				[new URL('https://cupboard.example.workers.dev/t/acme/reuse/prs')],
				{
					cause: new CupboardHttpError(
						'POST',
						'/t/acme/oauth/token',
						400,
						'{"error":"invalid_authorization_details","problem":"not-permitted"}'
					)
				}
			),
			expected:
				'The trust rule refused this push token request, which includes read access to the private reference source https://cupboard.example.workers.dev/t/acme/reuse/prs. Run `cupboard github check` to check the source read grants and destination publication grants.'
		},
		{
			error: new CupboardHttpError(
				'POST',
				'/t/acme/oauth/token',
				400,
				JSON.stringify({
					error: 'invalid_authorization_details',
					error_description: 'server wording',
					problem: 'read-resources-not-permitted',
					detail: { read_resources: refusedReadResources }
				})
			),
			expected:
				"The trust rules do not permit reading cache 'gh-1234-pr-42', the default cache and reuse view 'pull-requests-1234'. Run `cupboard github check` to review the read grants, or ask the tenant administrator to grant read access."
		},
		{
			error: new CupboardHttpError(
				'POST',
				'/t/acme/oauth/token',
				400,
				JSON.stringify({
					error: 'invalid_authorization_details',
					problem: 'read-resources-not-permitted',
					detail: { read_resources: 'not JSON' }
				})
			),
			expected:
				'The requested permissions could not be accepted. Review the job permissions and trust-rule restrictions. Use --debug for diagnostic information.'
		},
		{
			error: new CommitSocketCapabilityMismatchError(
				'/t/acme/commit',
				'publication-v1'
			),
			expected:
				'The upload credential advertised a publication capability that the commit socket did not. A proxy between the CLI and the deployment may remove the x-cupboard-commit-capabilities header from the WebSocket handshake, or the deployment may have changed during the push. Check that the header reaches the CLI, then run the push again.'
		},
		{
			error: new ORPCError('UNRECOGNISED', {
				message: 'private SQL internals'
			}),
			expected:
				'Could not publish for https://cupboard.example.workers.dev/t/acme. Run again with --debug for diagnostic information.'
		}
	])(
		'describes $error.name without protocol details',
		({ error, expected }) => {
			expect(formatHumanError(error, { action: 'publish', target })).toBe(
				expected
			);
		}
	);

	it('keeps field constraints without rendering validator issues', () => {
		const parsed = z
			.object({ accessKey: z.string() })
			.safeParse({ accessKey: 42 });

		if (parsed.success) {
			throw new Error('Expected invalid access keys');
		}

		expect(
			formatHumanError(new InvalidCacheAccessKeysError({ cause: parsed.error }))
		).toBe('Invalid cache access keys. accessKey: expected string.');
	});

	it('includes original error diagnostics only when requested', () => {
		const error = new SessionRejectedError({
			cause: new Error('provider refused request')
		});

		expect(formatHumanError(error, { debug: true, target })).toContain(
			'provider refused request'
		);
		expect(formatHumanError(error, { target })).not.toContain(
			'provider refused request'
		);
	});

	const sessionRefusedSummary =
		'Your saved sign-in was refused. Run `cupboard login <url>` to sign in again.\nThe server refused your session; it may have expired. Run `cupboard login <url>` to sign in again.';

	function renderedWithCause(message: string): string {
		const error = new SessionRejectedError({ cause: new Error(message) });

		return formatHumanError(error, { debug: true });
	}

	it('redacts credentials in diagnostic causes without changing the error', () => {
		const cause = new Error(
			'Authorization: Bearer sensitive-token; https://user:password@cupboard.example.workers.dev?access_token=secret&attempt=2'
		);
		const error = new SessionRejectedError({ cause });
		const rendered = formatHumanError(error, { debug: true });

		expect({ rendered, cause: error.cause }).toStrictEqual({
			rendered: `${sessionRefusedSummary}\n  Error: Authorization: Bearer [redacted]; https://[redacted]@cupboard.example.workers.dev?access_token=[redacted]&attempt=2`,
			cause
		});
	});

	it.each([
		[
			'a user name and password',
			'https://user:password@host/path',
			'https://[redacted]@host/path'
		],
		['another scheme', 'postgres://u:p@h', 'postgres://[redacted]@h'],
		[
			'an upper-case scheme and user',
			'HTTPS://User:Pw@host',
			'HTTPS://[redacted]@host'
		],
		['a scheme with punctuation', 'a+b.c-d://u:p@h', 'a+b.c-d://[redacted]@h'],
		['an empty password', 'https://u:@host', 'https://[redacted]@host'],
		[
			'a password with a colon',
			'https://u:p:q@host',
			'https://[redacted]@host'
		],
		['a scheme after a digit', '1http://u:p@h', '1http://[redacted]@h'],
		[
			'two addresses',
			'see https://u:p@h and http://x:y@z',
			'see https://[redacted]@h and http://[redacted]@z'
		],
		[
			'a scheme inside the user information',
			'a://b://c:d@e',
			'a://b://[redacted]@e'
		],
		[
			'a user name without a password',
			'https://user@host',
			'https://user@host'
		],
		['a password without a user name', 'https://:pw@host', 'https://:pw@host'],
		['a slash before the at sign', 'https://a:b/path@x', 'https://a:b/path@x'],
		['a space before the at sign', 'https://u:p @h', 'https://u:p @h'],
		['no scheme', '://u:p@h', '://u:p@h'],
		['a scheme that starts with a digit', '9://u:p@h', '9://u:p@h'],
		['a run of letters', 'aaaaaaaa', 'aaaaaaaa'],
		['repeated scheme separators', 'a://a://a://', 'a://a://a://'],
		['colons without an at sign', 'x://:a:a:a:a', 'x://:a:a:a:a'],
		['colons before an at sign', 'x://a:a:a:a:@h', 'x://[redacted]@h']
	])(
		'redacts credentials in an address with %s',
		(_name, message, expected) => {
			expect(renderedWithCause(message)).toBe(
				`${sessionRefusedSummary}\n  Error: ${expected}`
			);
		}
	);

	it('executes only regular expressions that recheck proves safe', async () => {
		const unsafe = await unsafeRegularExpressions(() => {
			renderedWithCause('see https://u:p@h and Authorization: Bearer t');
		});

		expect(unsafe).toStrictEqual([]);
	});

	it.each([
		['a run of letters', '', 'a'],
		['repeated scheme separators', '', 'a://'],
		['colons without an at sign', 'x://', ':a'],
		['colons before an at sign', 'x://', 'a:']
	])(
		'reads each character of %s a bounded number of times',
		(_name, prefix, unit) => {
			const readsPerCharacter = [1000, 4000].map((length) => {
				const message = `${prefix}${unit.repeat(length / unit.length)}`;

				return (
					charactersRead(() => renderedWithCause(message)) / message.length
				);
			});

			expect(Math.max(...readsPerCharacter)).toBeLessThanOrEqual(3);
		}
	);

	it.each([
		[
			'CACHE_ACCESS_MIGRATION_PENDING',
			'The cache access change is still being applied. Check the cache settings before retrying.'
		],
		[
			'CACHE_RETENTION_MIGRATION_PENDING',
			'The cache retention change is still being applied. Check the cache settings before retrying.'
		],
		[
			'OIDC_TRUST_RULE_CHANGED',
			'The trust rule changed while this command was running. Review the current rule and run the command again.'
		],
		[
			'TENANT_OWNER_ISSUER_UNSUPPORTED',
			"A tenant's owner must be a person who signs in with cupboard login, not a GitHub Actions workflow. Create the tenant with the person's identity. The owner can then let the workflow publish with cupboard github setup."
		],
		[
			'OIDC_TRUST_REPOSITORY_PIN_REQUIRED',
			'A trust rule for GitHub Actions must require an exact repository_id claim, or an exact repository_owner_id claim to trust every repository of one owner. Add the claim, then add the rule again. To extend a rule without either claim, add a replacement rule that has one and remove the old rule.'
		],
		[
			'CACHE_NOT_EMPTY',
			'The cache still contains published paths. Review the contents and remove the paths before removing the cache, or use --force after reviewing the consequences.'
		]
	])('explains %s without backend mechanisms', (code, expected) => {
		expect(
			formatHumanError(new ORPCError(code, { message: 'projection SQL' }))
		).toBe(expected);
	});

	// Both errors have their own operator text, which tells the operator that
	// the tenant exists and how to publish its membership. The default output
	// shows that text instead of the generic advice to run with --debug.
	it.each([
		{
			error: new TenantMembershipUnpublishedError(
				tenantIdSchema.parse('acme'),
				5
			)
		},
		{
			error: new TenantCreateIncompleteError(tenantIdSchema.parse('acme'), 3)
		}
	])('renders $error.name with its own operator text', ({ error }) => {
		expect(formatHumanError(error, { action: 'create tenant', target })).toBe(
			error.humanMessage
		);
	});

	it('does not treat an unmapped CLI subclass as approved operator prose', () => {
		class InternalFailure extends CliError {}
		const error = new InternalFailure('Private database implementation');
		expect(
			formatHumanError(error, { action: 'check the deployment', target })
		).toBe(
			'Could not check the deployment for https://cupboard.example.workers.dev/t/acme. Run again with --debug for diagnostic information.'
		);
	});

	it.each([
		'SIGNING_KEY_ROTATION_IN_PROGRESS',
		'SIGNING_KEY_BACKFILL_INCOMPLETE',
		'SIGNING_KEY_ROTATION_ABORT_NOT_ALLOWED'
	])('uses the selected target in %s recovery instructions', (code) => {
		expect(formatHumanError(new ORPCError(code), { target })).toContain(
			'`cupboard key status https://cupboard.example.workers.dev/t/acme`'
		);
	});

	it('describes a typed OAuth refusal without copying provider diagnostics', () => {
		const error = new CupboardHttpError(
			'POST',
			'/oauth/token',
			400,
			JSON.stringify({
				error: 'invalid_request',
				problem: 'subject-token-untrusted',
				error_description: 'private provider internals'
			})
		);
		expect(formatHumanError(error, { target })).toBe(
			'This sign-in identity is not trusted for the requested access. Ask the tenant administrator or deployment operator to review the trust rules for the identity provider.'
		);
	});
});
