import { readdir, readFile } from 'node:fs/promises';
import process from 'node:process';

import {
	oidcAudienceSchema,
	oidcIssuerSchema,
	oidcSubjectSchema
} from '@cupboard/protocol/oidc';
import { ORPCError } from '@orpc/client';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { BoundSignIn, canonicalTarget } from '../auth/bound-sign-in.ts';
import type { CachedSession } from '../auth/token-store.ts';
import { CupboardClient } from '../client/client.ts';
import type { TokenProvider } from '../client/credentials.ts';
import {
	authExitCode,
	CliAbortError,
	CliError,
	CupboardHttpError,
	OwnerLoginRequiredError,
	SessionRenewalExpiredError,
	UnreachableHostError
} from '../errors.ts';

import {
	adminAccessFor,
	AdminCheckFailedError,
	type AdminCheckFailure,
	AdminControlWorkerMissingError,
	AdminDatabaseMismatchError,
	AdminDeploymentUrlMissingError,
	AdminGrantMissingError,
	adminLogin,
	AdminLoginMismatchError,
	AdminNewUrlMissingError,
	AdminTokenForNewUrlRequiredError,
	AdminTokenRequiredError,
	type AuthorityDeployment,
	type AuthorityEffects,
	type BoundDatabase,
	decideAuthority,
	type EstablishedAuthority,
	GlobalAdminRowInvalidError,
	readGlobalAdmin,
	StoredSessionMismatchError
} from './authority.ts';
import type { CloudflareApi } from './cloudflare-api.ts';
import { type DatabaseId, databaseIdSchema } from './identifiers.ts';
import { parseD1Migrations } from './migrations.ts';
import {
	adminLoginCommand,
	ClaimTokenUnusableError,
	type OwnerBinding
} from './owner.ts';
import { claimSecretSchema } from './secrets.ts';

function owner(
	issuer: string,
	subject: string,
	audience?: string
): OwnerBinding {
	return {
		issuer: oidcIssuerSchema.parse(issuer),
		subject: oidcSubjectSchema.parse(subject),
		...(audience !== undefined && {
			audience: oidcAudienceSchema.parse(audience)
		})
	};
}

const admin = owner(
	'https://dash.cloudflare.com',
	'cf-user-1',
	'cupboard-client'
);
const deploymentUrl = new URL('https://cupboard.example.workers.dev');
const newDomainUrl = new URL('https://cache.example.com');

function segment(value: unknown): string {
	return Buffer.from(JSON.stringify(value)).toBase64({
		alphabet: 'base64url',
		omitPadding: true
	});
}

function jwt(claims: Record<string, unknown>): string {
	return `${segment({ alg: 'none' })}.${segment(claims)}.`;
}

async function rejectionOf(pending: Promise<unknown>): Promise<unknown> {
	try {
		await pending;
	} catch (error) {
		return error;
	}

	return undefined;
}

function rows(answers: readonly (readonly string[])[]): {
	queryRows(id: DatabaseId, sql: string): Promise<readonly string[]>;
} {
	const remaining = [...answers];

	return {
		queryRows: () => Promise.resolve(remaining.shift() ?? [])
	};
}

const adminToken = jwt({
	sub: 'cf-user-1',
	authorization_details: [{ type: 'cupboard_wildcard' }]
});
const claimClaims = {
	iss: 'https://dash.cloudflare.com',
	sub: 'cf-user-1',
	aud: 'cupboard-client'
};
const nowMs = Date.parse('2026-09-25T12:00:00Z');

function boundIdToken(claims: Record<string, unknown>, nonce: string): string {
	return jwt({ ...claims, nonce, iat: Math.floor(nowMs / 1000) });
}

/**
A sign-in whose ID tokens have `claims`, the requested nonce and the current
time as `iat`. `issued` receives each ID token.
*/
function signInReturning(
	claims: Record<string, unknown>,
	issued?: (idToken: string) => void
): BoundSignIn {
	return new BoundSignIn(
		{
			signIn: (nonce) => {
				const idToken = boundIdToken(claims, nonce);
				issued?.(idToken);

				return Promise.resolve(idToken);
			}
		},
		() => nowMs
	);
}

const newUrlAdminToken = jwt({
	iss: 'https://cache.example.com',
	sub: 'cf-user-1',
	authorization_details: [{ type: 'cupboard_wildcard' }]
});
const expiredAdminToken = jwt({
	iss: 'https://cache.example.com',
	sub: 'cf-user-1',
	exp: Math.floor(nowMs / 1000) - 60,
	authorization_details: [{ type: 'cupboard_wildcard' }]
});

/**
A control database as the deploy reads it before any change: whether the
database exists, whether it has the `global_admin` table yet, and its row.
*/
interface ControlDatabase {
	readonly exists: boolean;
	readonly hasAdminTable: boolean;
	readonly adminRow: string | undefined;
}

type ApiRead = Pick<CloudflareApi, 'findD1Database' | 'd1QueryRows'>;

const adminColumns = ['id', 'issuer', 'subject', 'claimed_at', 'audience'];

// Each database's id is its name, so the calls identify the database.
function controlDatabaseApi(
	databases: Readonly<Record<string, ControlDatabase>>,
	calls: string[]
): ApiRead {
	return {
		findD1Database: (name) => {
			calls.push(`findD1Database:${name}`);
			return Promise.resolve(
				databases[name]?.exists === true
					? databaseIdSchema.parse(name)
					: undefined
			);
		},
		d1QueryRows: (id, sql) => {
			const isColumnsQuery = sql.includes('pragma_table_info');
			const database = databases[id];
			calls.push(`d1QueryRows:${id}:${isColumnsQuery ? 'columns' : 'admin'}`);

			if (isColumnsQuery) {
				return Promise.resolve(
					database?.hasAdminTable === true ? adminColumns : []
				);
			}

			return Promise.resolve(
				database?.adminRow === undefined ? [] : [database.adminRow]
			);
		}
	};
}

const claimedDatabase: ControlDatabase = {
	exists: true,
	hasAdminTable: true,
	adminRow: JSON.stringify([admin.issuer, admin.subject, admin.audience])
};
const emptyDatabase: ControlDatabase = {
	exists: true,
	hasAdminTable: true,
	adminRow: undefined
};
const claimedReads = [
	'findD1Database:cupboard',
	'd1QueryRows:cupboard:columns',
	'd1QueryRows:cupboard:admin'
];

interface Harness {
	readonly deployment: AuthorityDeployment;
	readonly effects: AuthorityEffects;
	readonly calls: string[];
}

const boundCupboard: BoundDatabase = {
	id: databaseIdSchema.parse('cupboard'),
	name: 'cupboard'
};

function harness(options: {
	readonly database?: ControlDatabase;
	readonly boundDatabase?: BoundDatabase | undefined;
	readonly plannedDatabaseName?: string;
	readonly interactive?: boolean;
	readonly credential?: TokenProvider;
	readonly url?: URL | undefined;
	readonly newUrl?: URL | undefined;
	readonly storedSessions?: ReadonlyMap<string, CachedSession>;
	// A CI token never reads a stored session.
	readonly isCiToken?: boolean;
	readonly checkAdmin?: () => Promise<void>;
	readonly controlWorkerExists?: boolean;
	readonly servesCupboard?: boolean;
	readonly newUrlServes?: boolean;
	readonly idTokenClaims?: Record<string, unknown>;
	readonly firstTenantSlug?: string;
	// The answer to the slug prompt. Undefined is a cancelled prompt.
	readonly chosenSlug?: string | undefined;
	readonly cloudflareLoginIdToken?: string;
	readonly logInAsAdmin?: () => Promise<void>;
}): Harness {
	const calls: string[] = [];
	const credential = options.credential ?? {
		get: () => Promise.resolve(adminToken),
		refresh: () => Promise.resolve(adminToken)
	};
	const currentUrl = 'url' in options ? options.url : deploymentUrl;
	const database = options.database ?? emptyDatabase;

	return {
		calls,
		deployment: {
			boundDatabase:
				'boundDatabase' in options
					? options.boundDatabase
					: database.exists
						? boundCupboard
						: undefined,
			plannedDatabaseName: options.plannedDatabaseName ?? 'cupboard',
			controlScriptName: 'cupboard',
			isControlDeployed: options.controlWorkerExists ?? true,
			interactive: options.interactive ?? true
		},
		effects: {
			api: controlDatabaseApi({ cupboard: database }, calls),
			servesCupboard: (url) => {
				calls.push(`servesCupboard:${url.href}`);
				return Promise.resolve(
					url.origin === currentUrl?.origin
						? (options.servesCupboard ?? true)
						: (options.newUrlServes ?? false)
				);
			},
			...(options.logInAsAdmin !== undefined && {
				logInAsAdmin: (url, principal) => {
					calls.push(`logInAsAdmin:${url.href}:${principal.subject}`);
					return options.logInAsAdmin?.() ?? Promise.resolve();
				}
			}),
			currentUrl: () => {
				calls.push('currentUrl');
				return Promise.resolve(currentUrl);
			},
			newUrl: () => {
				calls.push('newUrl');
				return Promise.resolve(
					'newUrl' in options ? options.newUrl : currentUrl
				);
			},
			adminAccess: () => ({
				credentialFor: (url) => {
					calls.push(`credentialFor:${url.href}`);
					return credential;
				},
				...(options.isCiToken !== true && {
					storedSessionFor: (url: URL) => {
						calls.push(`storedSessionFor:${url.href}`);
						return Promise.resolve(options.storedSessions?.get(url.origin));
					}
				})
			}),
			checkAdmin: (url) => {
				calls.push(`checkAdmin:${url.href}`);
				return options.checkAdmin?.() ?? Promise.resolve();
			},
			signIn: signInReturning(options.idTokenClaims ?? claimClaims, () => {
				calls.push('login');
			}),
			...(options.firstTenantSlug !== undefined && {
				firstTenantSlug: options.firstTenantSlug
			}),
			...(options.cloudflareLoginIdToken !== undefined && {
				cloudflareLoginIdToken: options.cloudflareLoginIdToken
			}),
			chooseFirstTenantSlug: (url) => {
				calls.push(`chooseFirstTenantSlug:${url.href}`);
				return Promise.resolve(
					'chosenSlug' in options ? options.chosenSlug : 'acme'
				);
			},
			generateClaimSecret: () => {
				calls.push('generateClaimSecret');
				return claimSecretSchema.parse('claim-1');
			},
			now: () => nowMs
		}
	};
}

function describeAuthority(authority: EstablishedAuthority): unknown {
	switch (authority.kind) {
		case 'bootstrap': {
			return {
				kind: authority.kind,
				claimSecret: authority.claimSecret,
				claimant: authority.claimant,
				firstTenantSlug: authority.firstTenantSlug
			};
		}
		case 'admin': {
			return { kind: authority.kind, admin: authority.admin };
		}
		case 'unclaimed':
		case 'declined': {
			return { kind: authority.kind };
		}
	}
}

const claimant = {
	issuer: 'https://dash.cloudflare.com',
	subject: 'cf-user-1',
	audience: 'cupboard-client',
	displayName: 'cf-user-1'
};

const slugPrompt = `chooseFirstTenantSlug:${deploymentUrl.href}`;

function isSignInCall(call: string): boolean {
	return call === 'login' || call === slugPrompt;
}

describe('decideAuthority', () => {
	it.each([
		{
			name: 'a fresh account, with no control Worker or database',
			database: { exists: false, hasAdminTable: false, adminRow: undefined },
			controlWorkerExists: false,
			reads: ['findD1Database:cupboard']
		},
		{
			name: 'a database from before the global_admin table',
			database: { exists: true, hasAdminTable: false, adminRow: undefined },
			controlWorkerExists: true,
			reads: ['findD1Database:cupboard', 'd1QueryRows:cupboard:columns']
		},
		{
			// A deployment uploaded without a claim, or one whose deploy stopped
			// between setting the secret and claiming, has no row in the table.
			name: 'a deployment with Workers but no admin',
			database: emptyDatabase,
			controlWorkerExists: true,
			reads: claimedReads
		}
	])(
		'claims $name, logging in before anything changes',
		async ({ database, controlWorkerExists, reads }) => {
			const { deployment, effects, calls } = harness({
				database,
				controlWorkerExists
			});

			const authority = await decideAuthority(deployment, effects);

			expect({
				authority: describeAuthority(authority),
				calls
			}).toStrictEqual({
				authority: {
					kind: 'bootstrap',
					claimSecret: 'claim-1',
					claimant,
					firstTenantSlug: 'acme'
				},
				calls: [
					...reads,
					'newUrl',
					`chooseFirstTenantSlug:${deploymentUrl.href}`,
					'login',
					'generateClaimSecret'
				]
			});
		}
	);

	it.each([
		{
			name: 'asks for the slug, then signs in for the deployment and the tenant',
			options: {},
			beforeClaim: [slugPrompt, 'login'],
			atClaim: []
		},
		{
			name: 'takes the --cache slug without asking',
			options: { firstTenantSlug: 'acme' },
			beforeClaim: ['login'],
			atClaim: []
		},
		{
			name: 'reads the claimant from the Cloudflare login for the account',
			options: { cloudflareLoginIdToken: jwt(claimClaims) },
			beforeClaim: [slugPrompt],
			atClaim: ['login']
		}
	])('on a first deploy, $name', async ({ options, beforeClaim, atClaim }) => {
		const { deployment, effects, calls } = harness(options);

		const authority = await decideAuthority(deployment, effects);

		if (authority.kind !== 'bootstrap') {
			throw new Error('expected a first deploy');
		}

		const decided = calls.filter((call) => isSignInCall(call));
		await authority.signIn.idTokenFor([
			canonicalTarget(deploymentUrl),
			canonicalTarget(new URL(`${deploymentUrl.origin}/t/acme`))
		]);

		expect({
			authority: describeAuthority(authority),
			beforeClaim: decided,
			atClaim: calls.filter((call) => isSignInCall(call)).slice(decided.length)
		}).toStrictEqual({
			authority: {
				kind: 'bootstrap',
				claimSecret: 'claim-1',
				claimant,
				firstTenantSlug: 'acme'
			},
			beforeClaim,
			atClaim
		});
	});

	it('stops a first deploy before any sign-in when the slug prompt is cancelled', async () => {
		const { deployment, effects, calls } = harness({ chosenSlug: undefined });

		const authority = await decideAuthority(deployment, effects);

		expect({ authority: describeAuthority(authority), calls }).toStrictEqual({
			authority: { kind: 'declined' },
			calls: [...claimedReads, 'newUrl', slugPrompt]
		});
	});

	it('leaves a first deploy without a terminal unclaimed, without a login or a secret', async () => {
		const { deployment, effects, calls } = harness({ interactive: false });

		const authority = await decideAuthority(deployment, effects);

		expect({ authority: describeAuthority(authority), calls }).toStrictEqual({
			authority: { kind: 'unclaimed' },
			calls: claimedReads
		});
	});

	it.each([
		{
			name: 'no issuer',
			claims: { sub: 'founder', aud: 'cupboard-client' },
			problem: 'issuer'
		},
		{
			name: 'an HTTP issuer on a public host',
			claims: {
				iss: 'http://idp.example.test',
				sub: 'founder',
				aud: 'cupboard-client'
			},
			problem: 'issuer'
		},
		{
			// A deployed Worker accepts loopback HTTP only in local development.
			name: 'an HTTP issuer on a loopback host',
			claims: {
				iss: 'http://127.0.0.1:8787',
				sub: 'founder',
				aud: 'cupboard-client'
			},
			problem: 'issuer'
		},
		{
			name: 'no subject',
			claims: { iss: 'https://idp.example.test', aud: 'cupboard-client' },
			problem: 'subject'
		},
		{
			name: 'two audiences',
			claims: {
				iss: 'https://idp.example.test',
				sub: 'founder',
				aud: ['cupboard-client', 'other-client']
			},
			problem: 'audience'
		},
		{
			name: 'no audience',
			claims: { iss: 'https://idp.example.test', sub: 'founder' },
			problem: 'audience'
		}
	])(
		'refuses to claim with an id_token that has $name, before any change',
		async ({ claims, problem }) => {
			const { deployment, effects, calls } = harness({ idTokenClaims: claims });

			const refusal = await rejectionOf(decideAuthority(deployment, effects));

			expect({
				refusal:
					refusal instanceof ClaimTokenUnusableError
						? { problem: refusal.problem }
						: refusal,
				secrets: calls.filter((call) => call === 'generateClaimSecret')
			}).toStrictEqual({ refusal: { problem }, secrets: [] });
		}
	);

	it('updates with an admin token that the deployment accepts', async () => {
		const { deployment, effects, calls } = harness({
			database: claimedDatabase,
			interactive: false
		});

		const authority = await decideAuthority(deployment, effects);

		expect({ authority: describeAuthority(authority), calls }).toStrictEqual({
			authority: { kind: 'admin', admin },
			calls: [
				...claimedReads,
				'currentUrl',
				`credentialFor:${deploymentUrl.href}`,
				`checkAdmin:${deploymentUrl.href}`,
				'newUrl'
			]
		});
	});

	it.each([
		{
			name: 'no cached session',
			credential: {
				get: () => Promise.reject(new OwnerLoginRequiredError()),
				refresh: () => Promise.reject(new OwnerLoginRequiredError())
			},
			checkAdmin: undefined,
			cause: OwnerLoginRequiredError
		},
		{
			name: 'a token without the wildcard grant',
			credential: {
				get: () =>
					Promise.resolve(
						jwt({
							sub: 'ci',
							authorization_details: [
								{ type: 'cupboard_control', actions: ['tenant:list'] }
							]
						})
					),
				refresh: () => Promise.resolve('')
			},
			checkAdmin: undefined,
			cause: AdminGrantMissingError
		},
		{
			name: 'a token that the deployment refuses',
			credential: undefined,
			checkAdmin: () =>
				Promise.reject(new ORPCError('UNAUTHORIZED', { status: 401 })),
			cause: ORPCError
		},
		{
			name: 'a CI token that no control trust rule accepts',
			credential: {
				get: () =>
					Promise.reject(
						new CupboardHttpError(
							'POST',
							'/token',
							400,
							JSON.stringify({
								error: 'invalid_grant',
								error_description: 'No trust rule matches the token'
							})
						)
					),
				refresh: () => Promise.resolve('')
			},
			checkAdmin: undefined,
			cause: CupboardHttpError
		}
	])(
		'refuses an update with $name before any change',
		async ({ credential, checkAdmin, cause }) => {
			const { deployment, effects, calls } = harness({
				database: claimedDatabase,
				interactive: false,
				...(credential !== undefined && { credential }),
				...(checkAdmin !== undefined && { checkAdmin })
			});

			const refusal = await rejectionOf(decideAuthority(deployment, effects));

			expect({
				refusal:
					refusal instanceof AdminTokenRequiredError
						? {
								url: refusal.url.href,
								admin: refusal.admin,
								isExpectedCause: refusal.cause instanceof cause
							}
						: refusal,
				// Only reads ran: no login, no claim secret, nothing written.
				changes: calls.filter(
					(call) =>
						!call.startsWith('findD1Database') &&
						!call.startsWith('d1QueryRows') &&
						!call.startsWith('currentUrl') &&
						!call.startsWith('controlWorkerExists') &&
						!call.startsWith('credentialFor') &&
						!call.startsWith('checkAdmin')
				)
			}).toStrictEqual({
				refusal: { url: deploymentUrl.href, admin, isExpectedCause: true },
				changes: []
			});
		}
	);

	it.each([
		{
			name: 'the deployment answers with a server error',
			error: new ORPCError('SERVICE_UNAVAILABLE', { status: 503 }),
			failure: { kind: 'error-status', status: 503 }
		},
		{
			name: 'the deployment fails with a Cloudflare ray',
			error: new CupboardHttpError('POST', '/control/instance', 500, 'boom', {
				ray: 'ray-1'
			}),
			failure: { kind: 'error-status', status: 500, ray: 'ray-1' }
		},
		{
			name: "the admin's issuer cannot be reached from the token exchange",
			error: new CupboardHttpError(
				'POST',
				'/token',
				503,
				JSON.stringify({
					error: 'temporarily_unavailable',
					error_description: 'the issuer could not be reached'
				})
			),
			failure: {
				kind: 'error-status',
				status: 503,
				oauthDescription: 'the issuer could not be reached'
			}
		},
		{
			name: 'the deployment limits the rate of requests',
			error: new CupboardHttpError('POST', '/token', 429, ''),
			failure: { kind: 'error-status', status: 429 }
		},
		{
			name: 'the deployment cannot be reached',
			error: new UnreachableHostError(
				deploymentUrl.host,
				new TypeError('fetch failed')
			),
			failure: { kind: 'unreachable' }
		},
		{
			name: 'the build has no instance.get procedure',
			error: new ORPCError('NOT_FOUND', { status: 404 }),
			failure: { kind: 'unsupported' }
		},
		{
			name: 'the URL does not serve a Cupboard build',
			error: new ORPCError('NOT_FOUND', { status: 404 }),
			servesCupboard: false,
			failure: { kind: 'not-served' }
		},
		{
			name: 'the token exchange finds no Worker at the URL',
			error: new CupboardHttpError('POST', '/token', 404, ''),
			servesCupboard: false,
			failure: { kind: 'not-served' }
		}
	])(
		'reports that the token could not be checked when $name',
		async ({ error, failure, servesCupboard }) => {
			const { deployment, effects } = harness({
				database: claimedDatabase,
				checkAdmin: () => Promise.reject(error),
				...(servesCupboard !== undefined && { servesCupboard })
			});

			const refusal = await rejectionOf(decideAuthority(deployment, effects));

			expect(
				refusal instanceof AdminCheckFailedError
					? {
							url: refusal.url.href,
							admin: refusal.admin,
							failure: refusal.failure,
							isCause: refusal.cause === error
						}
					: refusal
			).toStrictEqual({
				url: deploymentUrl.href,
				admin,
				failure,
				isCause: true
			});
		}
	);

	it.each<{
		readonly failure: AdminCheckFailure;
		readonly advice: string;
	}>([
		{
			failure: { kind: 'error-status', status: 503 },
			advice:
				`${deploymentUrl.origin} returned HTTP 503. Read the Worker logs with ` +
				'`wrangler tail cupboard --format json` in another terminal and ' +
				're-run `cupboard init` to reproduce the error. Fix the cause, then ' +
				're-run `cupboard init` with the same release and source'
		},
		{
			failure: { kind: 'error-status', status: 500, ray: 'ray-1' },
			advice:
				`${deploymentUrl.origin} returned HTTP 500 (Cloudflare ray ray-1). ` +
				'Read the Worker logs with `wrangler tail cupboard --format json` ' +
				'in another terminal and re-run `cupboard init` to reproduce the ' +
				'error. Fix the cause, then re-run `cupboard init` with the same ' +
				'release and source'
		},
		{
			failure: {
				kind: 'error-status',
				status: 503,
				ray: 'ray-1',
				oauthDescription: 'the issuer could not be reached'
			},
			advice:
				`the token exchange at ${deploymentUrl.origin} failed with HTTP ` +
				'503 (Cloudflare ray ray-1): the issuer could not be reached. ' +
				'Fix the cause, then re-run `cupboard init`'
		},
		{
			failure: { kind: 'unreachable' },
			advice:
				`${deploymentUrl.origin} could not be reached. Check that the ` +
				'control Worker serves at that URL, then re-run `cupboard init`'
		},
		{
			failure: { kind: 'not-served' },
			advice:
				`${deploymentUrl.origin} does not serve the control Worker. Check ` +
				"the Worker's workers.dev route or custom domain in the " +
				'Cloudflare dashboard, then re-run `cupboard init`'
		},
		{
			failure: { kind: 'unsupported' },
			advice:
				`${deploymentUrl.origin} runs a build without the ` +
				'`instance.get` procedure. First update the deployment with a ' +
				'`cupboard` release that is newer than the deployed build and has ' +
				'that procedure, then re-run `cupboard init` with this release'
		}
	])('reports recovery advice for $failure', ({ failure, advice }) => {
		const cause = new Error('admin check failed');
		const refusal = new AdminCheckFailedError(
			deploymentUrl,
			admin,
			failure,
			'cupboard',
			{ cause }
		);

		expect({
			message: refusal.message,
			url: refusal.url.href,
			admin: refusal.admin,
			failure: refusal.failure,
			cause: refusal.cause
		}).toStrictEqual({
			message:
				'This deployment is administered by https://dash.cloudflare.com · ' +
				'cf-user-1, and the deploy could not check the admin token against ' +
				`it: ${advice}. Nothing was changed.`,
			url: deploymentUrl.href,
			admin,
			failure,
			cause
		});
	});

	it('passes an error that is neither a token nor a check failure through unchanged', async () => {
		const failure = new Error('response did not match the contract');
		const { deployment, effects } = harness({
			database: claimedDatabase,
			checkAdmin: () => Promise.reject(failure)
		});

		expect(await rejectionOf(decideAuthority(deployment, effects))).toBe(
			failure
		);
	});

	it("claims with the identity in the operator's id_token", async () => {
		const { deployment, effects } = harness({
			idTokenClaims: {
				iss: 'https://idp.example.test',
				sub: 'founder',
				aud: ['cupboard-cli'],
				email: 'ada@example.com'
			}
		});

		const authority = await decideAuthority(deployment, effects);

		expect(describeAuthority(authority)).toStrictEqual({
			kind: 'bootstrap',
			claimSecret: 'claim-1',
			claimant: {
				issuer: 'https://idp.example.test',
				subject: 'founder',
				audience: 'cupboard-cli',
				displayName: 'ada@example.com'
			},
			firstTenantSlug: 'acme'
		});
	});

	it.each([
		{
			name: 'at a terminal: logs in',
			interactive: true,
			isUpdated: true,
			logins: [`logInAsAdmin:${deploymentUrl.href}:${admin.subject}`],
			unusable: () => new OwnerLoginRequiredError()
		},
		{
			name: 'without a terminal: refuses',
			interactive: false,
			isUpdated: false,
			logins: [],
			unusable: () => new OwnerLoginRequiredError()
		},
		{
			name: 'at a terminal after an expired renewal window: logs in',
			interactive: true,
			isUpdated: true,
			logins: [`logInAsAdmin:${deploymentUrl.href}:${admin.subject}`],
			unusable: () => new SessionRenewalExpiredError(deploymentUrl.host, 30_000)
		}
	])(
		'logs in as the admin when no session is cached ($name)',
		async ({ interactive, isUpdated, logins, unusable }) => {
			let isLoggedIn = false;
			const { deployment, effects, calls } = harness({
				database: claimedDatabase,
				interactive,
				credential: {
					get: () =>
						isLoggedIn
							? Promise.resolve(adminToken)
							: Promise.reject(unusable()),
					refresh: () => Promise.reject(unusable())
				},
				logInAsAdmin: () => {
					isLoggedIn = true;
					return Promise.resolve();
				}
			});

			const refusal = await rejectionOf(decideAuthority(deployment, effects));

			expect({
				isUpdated: refusal === undefined,
				logins: calls.filter((call) => call.startsWith('logInAsAdmin'))
			}).toStrictEqual({ isUpdated, logins });
		}
	);

	it('logs in as the admin when the cached session lacks the wildcard grant', async () => {
		// The cached Cloudflare login of another user can be exchanged for a
		// session with a narrower grant.
		let isLoggedIn = false;
		const { deployment, effects, calls } = harness({
			database: claimedDatabase,
			credential: {
				get: () =>
					Promise.resolve(
						isLoggedIn ? adminToken : jwt({ authorization_details: [] })
					),
				refresh: () => Promise.resolve(adminToken)
			},
			logInAsAdmin: () => {
				isLoggedIn = true;
				return Promise.resolve();
			}
		});

		const authority = await decideAuthority(deployment, effects);

		expect({
			authority: describeAuthority(authority),
			logins: calls.filter((call) => call.startsWith('logInAsAdmin'))
		}).toStrictEqual({
			authority: { kind: 'admin', admin },
			logins: [`logInAsAdmin:${deploymentUrl.href}:${admin.subject}`]
		});
	});

	it('refuses after a login as the admin whose token still lacks the wildcard grant', async () => {
		const { deployment, effects, calls } = harness({
			database: claimedDatabase,
			credential: {
				get: () => Promise.resolve(jwt({ authorization_details: [] })),
				refresh: () => Promise.resolve(jwt({ authorization_details: [] }))
			},
			logInAsAdmin: () => Promise.resolve()
		});

		const refusal = await rejectionOf(decideAuthority(deployment, effects));

		expect({
			refusal:
				refusal instanceof AdminTokenRequiredError
					? {
							isAfterLogin: refusal.isAfterLogin,
							isGrantMissing: refusal.cause instanceof AdminGrantMissingError
						}
					: refusal,
			logins: calls.filter((call) => call.startsWith('logInAsAdmin'))
		}).toStrictEqual({
			refusal: { isAfterLogin: true, isGrantMissing: true },
			logins: [`logInAsAdmin:${deploymentUrl.href}:${admin.subject}`]
		});
	});

	it.each([
		{ name: 'an unexpired token', session: { accessToken: newUrlAdminToken } },
		{
			name: 'an expired token with a refresh token',
			session: { accessToken: expiredAdminToken, refreshToken: 'refresh-1' }
		},
		{
			// The live check accepts any principal with the wildcard grant, and so
			// does the stored-session check.
			name: 'a wildcard token for another principal',
			session: {
				accessToken: jwt({
					iss: 'https://cache.example.com',
					sub: 'ci-workflow',
					authorization_details: [{ type: 'cupboard_wildcard' }]
				})
			}
		}
	])(
		'moves to a new URL with a stored session that has $name',
		async ({ session }) => {
			const { deployment, effects, calls } = harness({
				database: claimedDatabase,
				newUrl: newDomainUrl,
				storedSessions: new Map([[newDomainUrl.origin, session]])
			});

			const authority = await decideAuthority(deployment, effects);

			expect({ authority: describeAuthority(authority), calls }).toStrictEqual({
				authority: { kind: 'admin', admin },
				calls: [
					...claimedReads,
					'currentUrl',
					`credentialFor:${deploymentUrl.href}`,
					`checkAdmin:${deploymentUrl.href}`,
					'newUrl',
					`servesCupboard:${newDomainUrl.href}`,
					`storedSessionFor:${newDomainUrl.href}`
				]
			});
		}
	);

	it('checks the admin token live at a new URL that already serves Cupboard', async () => {
		const { deployment, effects, calls } = harness({
			database: claimedDatabase,
			newUrl: newDomainUrl,
			newUrlServes: true
		});

		const authority = await decideAuthority(deployment, effects);

		expect({
			authority: describeAuthority(authority),
			newUrlCalls: calls.filter((call) => call.includes(newDomainUrl.host))
		}).toStrictEqual({
			authority: { kind: 'admin', admin },
			newUrlCalls: [
				`servesCupboard:${newDomainUrl.href}`,
				`credentialFor:${newDomainUrl.href}`,
				`checkAdmin:${newDomainUrl.href}`
			]
		});
	});

	it.each([
		{
			// The deploy never logs in to obtain a token for the new URL, so a
			// session for the current URL, from any issuer, does not count.
			name: 'only a session for the current URL',
			storedSessions: new Map([
				[deploymentUrl.origin, { accessToken: adminToken }]
			]),
			cause: undefined
		},
		{
			name: 'a CI token, which never reads a stored session',
			storedSessions: new Map([
				[newDomainUrl.origin, { accessToken: adminToken }]
			]),
			isCiToken: true,
			cause: undefined
		},
		{
			name: 'an expired stored token without a refresh token',
			storedSessions: new Map([
				[newDomainUrl.origin, { accessToken: expiredAdminToken }]
			]),
			cause: undefined
		},
		{
			name: 'a stored token without the wildcard grant',
			storedSessions: new Map([
				[
					newDomainUrl.origin,
					{
						accessToken: jwt({
							iss: 'https://cache.example.com',
							sub: 'cf-user-1'
						})
					}
				]
			]),
			cause: AdminGrantMissingError
		},
		{
			name: 'a stored token from a different deployment',
			storedSessions: new Map([
				[
					newDomainUrl.origin,
					{
						accessToken: jwt({
							iss: 'https://elsewhere.example.com',
							sub: 'cf-user-1',
							authorization_details: [{ type: 'cupboard_wildcard' }]
						})
					}
				]
			]),
			cause: StoredSessionMismatchError
		}
	])(
		'refuses to move to a new URL with $name, before any change',
		async ({ storedSessions, isCiToken, cause }) => {
			const { deployment, effects, calls } = harness({
				database: claimedDatabase,
				newUrl: newDomainUrl,
				storedSessions,
				...(isCiToken !== undefined && { isCiToken })
			});

			const refusal = await rejectionOf(decideAuthority(deployment, effects));

			expect({
				refusal:
					refusal instanceof AdminTokenForNewUrlRequiredError
						? {
								url: refusal.url.href,
								newUrl: refusal.newUrl.href,
								admin: refusal.admin,
								readsStoredSessions: refusal.readsStoredSessions,
								isExpectedCause:
									cause === undefined
										? refusal.cause === undefined
										: refusal.cause instanceof cause
							}
						: refusal,
				// The new URL does not serve Cupboard, so it is never sent a
				// credential or checked.
				newUrlCalls: calls.filter(
					(call) =>
						call.includes(newDomainUrl.host) &&
						!call.startsWith('storedSessionFor') &&
						!call.startsWith('servesCupboard')
				)
			}).toStrictEqual({
				refusal: {
					url: deploymentUrl.href,
					newUrl: newDomainUrl.href,
					admin,
					readsStoredSessions: isCiToken !== true,
					isExpectedCause: true
				},
				newUrlCalls: []
			});
		}
	);

	it.each([
		{
			name: 'no URL now',
			url: undefined,
			newUrl: deploymentUrl,
			error: AdminDeploymentUrlMissingError,
			calls: [...claimedReads, 'currentUrl']
		},
		{
			name: 'no URL after this run',
			url: deploymentUrl,
			newUrl: undefined,
			error: AdminNewUrlMissingError,
			calls: [
				...claimedReads,
				'currentUrl',
				`credentialFor:${deploymentUrl.href}`,
				`checkAdmin:${deploymentUrl.href}`,
				'newUrl'
			]
		}
	])(
		'refuses an update when the deployment has $name',
		async ({ url, newUrl, error, calls: expectedCalls }) => {
			const { deployment, effects, calls } = harness({
				database: claimedDatabase,
				url,
				newUrl
			});

			const refusal = await rejectionOf(decideAuthority(deployment, effects));

			expect({
				refusal: refusal instanceof error ? { admin: refusal.admin } : refusal,
				calls
			}).toStrictEqual({ refusal: { admin }, calls: expectedCalls });
		}
	);

	it.each([
		{ name: 'the tenant Worker is still bound', boundDatabase: boundCupboard },
		// Nothing is bound to the database any more, but it keeps the admin.
		{ name: 'both Workers were deleted', boundDatabase: undefined }
	])(
		'refuses an update when the control Worker was deleted and $name, before any request to the deployment',
		async ({ boundDatabase }) => {
			const { deployment, effects, calls } = harness({
				database: claimedDatabase,
				boundDatabase,
				controlWorkerExists: false
			});

			const refusal = await rejectionOf(decideAuthority(deployment, effects));

			expect({
				refusal:
					refusal instanceof AdminControlWorkerMissingError
						? {
								admin: refusal.admin,
								controlScriptName: refusal.controlScriptName,
								adminDatabase: refusal.adminDatabase
							}
						: refusal,
				calls
			}).toStrictEqual({
				refusal: {
					admin,
					controlScriptName: 'cupboard',
					adminDatabase: 'cupboard'
				},
				calls: claimedReads
			});
		}
	);
});

const migrationsDirectory = new URL(
	'../../../server/drizzle-d1/',
	import.meta.url
);

/**
An in-memory SQLite database with the D1 migrations applied up to, but not
including, `before`.
*/
async function migratedDatabase(
	before: string
): Promise<import('node:sqlite').DatabaseSync> {
	const entries = await readdir(migrationsDirectory);
	const names = entries.filter(
		(name) => name.endsWith('.sql') && name < before
	);
	const files = await Promise.all(
		names.map(async (name) => ({
			name,
			sql: await readFile(new URL(name, migrationsDirectory), 'utf8')
		}))
	);
	const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
	const database = new DatabaseSync(':memory:');

	for (const migration of parseD1Migrations(files)) {
		for (const statement of migration.statements) {
			database.exec(statement);
		}
	}

	return database;
}

/**
Runs each query on `database` and returns the first column of each row as
`d1QueryRows` does.
*/
function sqliteRows(database: import('node:sqlite').DatabaseSync): {
	queryRows(id: DatabaseId, sql: string): Promise<readonly string[]>;
} {
	return {
		queryRows: (_id, sql) =>
			Promise.resolve(
				database
					.prepare(sql)
					.all()
					.flatMap((row) => {
						const [value] = Object.values(row);

						return typeof value === 'string' ? value : [];
					})
			)
	};
}

const seededAdmin =
	"INSERT INTO global_admin (id, issuer, subject, claimed_at, audience) VALUES ('singleton', 'https://dash.cloudflare.com', 'cf-user-1', '2026-06-01T00:00:00Z', 'cupboard-client')";

// The deployed Workers are bound to `cupboard`, and the plan selects `fresh`.
async function decideWith(seeded: {
	readonly bound: boolean;
	readonly planned: boolean;
	readonly isControlDeployed?: boolean;
}): Promise<unknown> {
	const bound = await migratedDatabase('0042');
	const planned = await migratedDatabase('0042');

	try {
		if (seeded.bound) {
			bound.exec(seededAdmin);
		}

		if (seeded.planned) {
			planned.exec(seededAdmin);
		}

		const databases = new Map([
			['cupboard', sqliteRows(bound)],
			['fresh', sqliteRows(planned)]
		]);
		const { deployment, effects } = harness({
			boundDatabase: boundCupboard,
			plannedDatabaseName: 'fresh',
			controlWorkerExists: seeded.isControlDeployed ?? true
		});

		try {
			return describeAuthority(
				await decideAuthority(deployment, {
					...effects,
					api: {
						findD1Database: (name) =>
							Promise.resolve(databaseIdSchema.parse(name)),
						d1QueryRows: async (id, sql) => [
							...((await databases.get(id)?.queryRows(id, sql)) ?? [])
						]
					}
				})
			);
		} catch (error) {
			return error instanceof AdminDatabaseMismatchError
				? {
						boundDatabase: error.boundDatabase,
						plannedDatabase: error.plannedDatabase,
						admin: error.admin,
						recordedIn: error.recordedIn
					}
				: error;
		}
	} finally {
		bound.close();
		planned.close();
	}
}

describe('decideAuthority with two control databases', () => {
	it.each([
		{
			name: 'the bound database',
			bound: true,
			planned: false,
			recordedIn: 'bound'
		},
		{
			name: 'the planned database',
			bound: false,
			planned: true,
			recordedIn: 'planned'
		},
		{ name: 'both databases', bound: true, planned: true, recordedIn: 'both' }
	])(
		'refuses when $name records an admin, before any change',
		async ({ bound, planned, recordedIn }) => {
			expect(await decideWith({ bound, planned })).toStrictEqual({
				boundDatabase: 'cupboard',
				plannedDatabase: 'fresh',
				admin,
				recordedIn
			});
		}
	);

	it('reads the admin from the planned database when no Worker is bound to a database', async () => {
		const { deployment, effects } = harness({
			database: claimedDatabase,
			boundDatabase: undefined
		});

		expect(
			describeAuthority(await decideAuthority(deployment, effects))
		).toStrictEqual({ kind: 'admin', admin });
	});

	it("refuses when the control Worker was deleted and the tenant Worker's database records an admin", async () => {
		// A deployment whose database has a non-default name keeps that name in
		// the tenant Worker's binding, so the run is not a first deploy. The
		// refusal names that database, which the redeployed control Worker needs.
		const refusal = await decideWith({
			bound: true,
			planned: false,
			isControlDeployed: false
		});

		expect(
			refusal instanceof AdminControlWorkerMissingError
				? { admin: refusal.admin, adminDatabase: refusal.adminDatabase }
				: refusal
		).toStrictEqual({ admin, adminDatabase: 'cupboard' });
	});

	it('deploys as a first deploy when neither database records an admin', async () => {
		expect(await decideWith({ bound: false, planned: false })).toStrictEqual({
			kind: 'bootstrap',
			claimSecret: 'claim-1',
			claimant,
			firstTenantSlug: 'acme'
		});
	});
});

describe('readGlobalAdmin', () => {
	it('reads the claimed principal', async () => {
		expect(
			await readGlobalAdmin(
				rows([adminColumns, [claimedDatabase.adminRow ?? '']]),
				databaseIdSchema.parse('cupboard')
			)
		).toStrictEqual(admin);
	});

	it.each([['not json'], [JSON.stringify(['only-one'])]])(
		'refuses an unreadable row %j',
		async (row) => {
			await expect(
				readGlobalAdmin(
					rows([adminColumns, [row]]),
					databaseIdSchema.parse('cupboard')
				)
			).rejects.toBeInstanceOf(GlobalAdminRowInvalidError);
		}
	);

	it.each([
		{
			name: 'no global_admin table',
			before: '0005',
			seed: [],
			expected: undefined
		},
		{
			name: 'an empty global_admin table without the audience column',
			before: '0016',
			seed: [],
			expected: undefined
		},
		{
			name: 'an admin without the audience column or a bootstrap rule',
			before: '0016',
			seed: [
				"INSERT INTO global_admin (id, issuer, subject, claimed_at) VALUES ('singleton', 'https://dash.cloudflare.com', 'cf-user-1', '2026-06-01T00:00:00Z')"
			],
			expected: owner('https://dash.cloudflare.com', 'cf-user-1')
		},
		{
			name: 'an admin without the audience column, with a bootstrap rule',
			before: '0016',
			seed: [
				"INSERT INTO global_admin (id, issuer, subject, claimed_at) VALUES ('singleton', 'https://dash.cloudflare.com', 'cf-user-1', '2026-06-01T00:00:00Z')",
				"INSERT INTO control_trust (id, issuer, audience, created_at) VALUES ('signup', 'https://dash.cloudflare.com', 'cupboard-client', '2026-06-01T00:00:00Z')"
			],
			expected: admin
		},
		{
			name: 'an admin whose audience migration 0016 could not fill',
			before: '0017',
			seed: [
				"INSERT INTO global_admin (id, issuer, subject, claimed_at) VALUES ('singleton', 'https://dash.cloudflare.com', 'cf-user-1', '2026-06-01T00:00:00Z')"
			],
			expected: owner('https://dash.cloudflare.com', 'cf-user-1')
		},
		{
			name: 'an admin with the audience column',
			before: '0017',
			seed: [seededAdmin],
			expected: admin
		}
	])('reads a database with $name', async ({ before, seed, expected }) => {
		const database = await migratedDatabase(before);

		try {
			for (const statement of seed) {
				database.exec(statement);
			}

			expect(
				await readGlobalAdmin(
					sqliteRows(database),
					databaseIdSchema.parse('cupboard')
				)
			).toStrictEqual(expected);
		} finally {
			database.close();
		}
	});
});

describe('adminLoginCommand', () => {
	const url = new URL('https://cache.example.com');

	it.each([
		{
			name: 'the default issuer and client',
			admin: owner(
				'https://dash.cloudflare.com',
				'cf-user-1',
				'6c915db1f16ece47255821ee6ca1d538'
			),
			command: 'cupboard login https://cache.example.com'
		},
		{
			name: 'an admin from before migration 0016 without an audience',
			admin: owner('https://dash.cloudflare.com', 'cf-user-1'),
			command: 'cupboard login https://cache.example.com'
		},
		{
			name: 'another issuer',
			admin: owner(
				'https://idp.example.test/realms/a',
				'founder',
				'cupboard-cli'
			),
			command:
				'cupboard login https://cache.example.com --oidc-issuer https://idp.example.test/realms/a --client-id cupboard-cli'
		},
		{
			name: 'an audience that the shell would split',
			admin: owner(
				'https://idp.example.test',
				'founder',
				"api://cupboard cli's"
			),
			command: String.raw`cupboard login https://cache.example.com --oidc-issuer https://idp.example.test --client-id 'api://cupboard cli'\''s'`
		}
	])('builds the login command for $name', ({ admin: principal, command }) => {
		expect(adminLoginCommand(url, principal)).toBe(command);
	});
});

describe('adminLogin', () => {
	const url = new URL('https://cache.example.com');

	it.each([
		{
			status: 400,
			body: {
				error: 'invalid_grant',
				error_description: 'No trust rule matches the token'
			}
		},
		{
			status: 400,
			body: {
				error: 'invalid_authorization_details',
				error_description: 'The wildcard grant is not permitted',
				problem: 'not-permitted'
			}
		},
		{
			status: 401,
			body: {
				error: 'invalid_grant',
				error_description: 'The identity token was refused'
			}
		},
		{
			status: 403,
			body: {
				error: 'invalid_grant',
				error_description: 'The control trust rule refuses this identity'
			}
		}
	])(
		'corrects trust-rule advice after admin sign-in and an HTTP $status exchange refusal: $body.error_description',
		async ({ status, body }) => {
			const calls: unknown[] = [];
			const issued: string[] = [];
			let exchangeError: unknown;
			const client = new CupboardClient(deploymentUrl, {
				fetcher: (input, init) => {
					if (typeof init?.body !== 'string') {
						throw new TypeError('The token exchange must send an encoded form');
					}

					const requestUrl =
						input instanceof Request ? input.url : input.toString();
					const form = Object.fromEntries(new URLSearchParams(init.body));

					calls.push({
						url: requestUrl,
						method: init.method,
						form
					});
					return Promise.resolve(
						Response.json(body, {
							status,
							headers: { 'cf-ray': 'ray-exchange' }
						})
					);
				},
				cache: { kind: 'default' }
			});
			const login = adminLogin({
				info: () => {
					calls.push('info');
				},
				signInFor: (issuer, clientId) => {
					calls.push({ issuer, clientId });
					return signInReturning(claimClaims, (idToken) => {
						issued.push(idToken);
					});
				},
				exchange: async (_url, token) => {
					try {
						return await client.tokenExchange(
							token.idToken,
							'urn:ietf:params:oauth:token-type:id_token',
							{ binding: token.binding }
						);
					} catch (error) {
						exchangeError = error;
						throw error;
					}
				},
				cacheSession: () => {
					calls.push('cacheSession');
					return Promise.resolve();
				},
				defaultClientId: 'default-client'
			});
			const { deployment, effects } = harness({
				database: claimedDatabase,
				credential: {
					get: () => Promise.reject(new OwnerLoginRequiredError()),
					refresh: () => Promise.resolve('')
				},
				logInAsAdmin: () => login(deploymentUrl, admin)
			});

			const refusal = await rejectionOf(decideAuthority(deployment, effects));
			const seed = z
				.object({ form: z.object({ cupboard_binding_seed: z.string() }) })
				.parse(calls.at(-1)).form.cupboard_binding_seed;

			expect({
				refusal:
					refusal instanceof AdminTokenRequiredError
						? {
								url: refusal.url.href,
								admin: refusal.admin,
								isAfterLogin: refusal.isAfterLogin,
								exitCode: refusal.exitCode,
								isOriginalCause: refusal.cause === exchangeError,
								message: refusal.message
							}
						: refusal,
				calls
			}).toStrictEqual({
				refusal: {
					url: deploymentUrl.href,
					admin,
					isAfterLogin: true,
					exitCode: authExitCode,
					isOriginalCause: true,
					message: `This deployment is administered by https://dash.cloudflare.com · cf-user-1. Updating it needs an admin token, and the token exchange was refused: ${body.error_description}. The login as the admin succeeded, but the deployment refused the token exchange. Check the reported refusal and correct the admin's control trust rule so it accepts this identity and gives the wildcard grant (see "Restoring the admin's wildcard grant" in docs/operator/operators.md). Then re-run \`cupboard init\`. Nothing was changed.`
				},
				calls: [
					'info',
					{ issuer: admin.issuer, clientId: admin.audience },
					{
						url: `${deploymentUrl.origin}/token`,
						method: 'POST',
						form: {
							grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
							subject_token: issued[0],
							subject_token_type: 'urn:ietf:params:oauth:token-type:id_token',
							cupboard_binding_seed: seed,
							cupboard_binding_targets: JSON.stringify([deploymentUrl.origin])
						}
					}
				]
			});
		}
	);

	it.each([
		{
			name: 'temporary OAuth refusal at HTTP400',
			stage: 'exchange',
			error: new CupboardHttpError(
				'POST',
				'/token',
				400,
				JSON.stringify({
					error: 'temporarily_unavailable',
					error_description: 'The issuer is unavailable'
				}),
				{ ray: 'ray-1' }
			),
			failure: {
				kind: 'error-status',
				status: 400,
				ray: 'ray-1',
				oauthDescription: 'The issuer is unavailable'
			}
		},
		{
			name: 'temporary OAuth refusal at HTTP503',
			stage: 'exchange',
			error: new CupboardHttpError(
				'POST',
				'/token',
				503,
				JSON.stringify({
					error: 'temporarily_unavailable',
					error_description: 'The issuer is unavailable'
				}),
				{ ray: 'ray-1' }
			),
			failure: {
				kind: 'error-status',
				status: 503,
				ray: 'ray-1',
				oauthDescription: 'The issuer is unavailable'
			}
		},
		{
			name: 'server failure',
			stage: 'exchange',
			error: new CupboardHttpError('POST', '/token', 500, 'server failed', {
				ray: 'ray-1'
			}),
			failure: { kind: 'error-status', status: 500, ray: 'ray-1' }
		},
		{
			name: 'rate limit',
			stage: 'exchange',
			error: new CupboardHttpError('POST', '/token', 429, 'retry later'),
			failure: { kind: 'error-status', status: 429 }
		},
		{
			name: 'unreachable exchange',
			stage: 'exchange',
			error: new UnreachableHostError(
				deploymentUrl.host,
				new TypeError('fetch failed')
			),
			failure: { kind: 'unreachable' }
		},
		{
			name: 'cancelled identity login',
			stage: 'login',
			error: new CliAbortError(),
			failure: undefined
		},
		{
			name: 'cancelled exchange',
			stage: 'exchange',
			error: new CliAbortError(),
			failure: undefined
		},
		{
			name: 'identity provider failure',
			stage: 'login',
			error: new Error('identity provider failed'),
			failure: undefined
		}
	])(
		'preserves $name after requesting an admin sign-in',
		async ({ stage, error, failure }) => {
			const calls: string[] = [];
			const login = adminLogin({
				info: () => {
					calls.push('info');
				},
				signInFor: () =>
					new BoundSignIn({
						signIn: (nonce) => {
							calls.push('login');

							return stage === 'login'
								? Promise.reject(error)
								: Promise.resolve(boundIdToken(claimClaims, nonce));
						}
					}),
				exchange: () => {
					calls.push('exchange');
					return Promise.reject(error);
				},
				cacheSession: () => {
					calls.push('cacheSession');
					return Promise.resolve();
				},
				defaultClientId: 'default-client'
			});
			const { deployment, effects } = harness({
				database: claimedDatabase,
				credential: {
					get: () => Promise.reject(new OwnerLoginRequiredError()),
					refresh: () => Promise.resolve('')
				},
				logInAsAdmin: () => login(deploymentUrl, admin)
			});

			const refusal = await rejectionOf(decideAuthority(deployment, effects));

			expect({
				refusal:
					refusal instanceof AdminCheckFailedError
						? {
								failure: refusal.failure,
								isOriginalCause: refusal.cause === error,
								exitCode: refusal.exitCode
							}
						: { isOriginalError: refusal === error },
				calls
			}).toStrictEqual({
				refusal:
					failure === undefined
						? { isOriginalError: true }
						: {
								failure,
								isOriginalCause: true,
								exitCode: error instanceof CliError ? error.exitCode : 1
							},
				calls:
					stage === 'login' ? ['info', 'login'] : ['info', 'login', 'exchange']
			});
		}
	);

	it.each([
		{
			name: 'caches a session when the login returns the admin',
			idTokenClaims: { iss: admin.issuer, sub: admin.subject },
			refusal: undefined,
			cached: 1
		},
		{
			name: 'refuses a login that returns another Cloudflare user',
			idTokenClaims: { iss: admin.issuer, sub: 'someone-else' },
			refusal: AdminLoginMismatchError,
			cached: 0
		}
	])('$name', async ({ idTokenClaims, refusal, cached }) => {
		const calls: string[] = [];
		const logIn = adminLogin({
			info: () => {
				calls.push('info');
			},
			signInFor: (issuer, clientId) => {
				calls.push(`login:${issuer}:${clientId}`);
				return signInReturning(idTokenClaims);
			},
			exchange: () => {
				calls.push('exchange');
				return Promise.resolve({
					access_token: 'admin-jwt',
					token_type: 'Bearer',
					expires_in: 900,
					issued_token_type: 'urn:ietf:params:oauth:token-type:access_token'
				});
			},
			cacheSession: () => {
				calls.push('cacheSession');
				return Promise.resolve();
			},
			defaultClientId: 'default-client'
		});

		const error = await rejectionOf(logIn(url, admin));

		expect({
			isExpectedRefusal:
				refusal === undefined ? error === undefined : error instanceof refusal,
			cacheCalls: calls.filter((call) => call === 'cacheSession').length,
			logins: calls.filter((call) => call.startsWith('login:'))
		}).toStrictEqual({
			isExpectedRefusal: true,
			cacheCalls: cached,
			logins: [`login:${admin.issuer}:cupboard-client`]
		});
	});
});

describe('adminAccessFor', () => {
	it('requests the current URL as the CI audience at every URL', () => {
		const requested: string[] = [];
		const access = adminAccessFor(
			{ githubOidc: true },
			{
				session: () => {
					throw new Error('no session expected');
				},
				storedSession: () => Promise.resolve(undefined),
				githubOidc: (url, audience) => {
					requested.push(`${url.origin}:${audience}`);
					return {
						get: () => Promise.resolve(''),
						refresh: () => Promise.resolve('')
					};
				}
			}
		)(deploymentUrl);

		access.credentialFor(deploymentUrl);
		access.credentialFor(newDomainUrl);

		expect(requested).toStrictEqual([
			'https://cupboard.example.workers.dev:https://cupboard.example.workers.dev',
			'https://cache.example.com:https://cupboard.example.workers.dev'
		]);
	});
});

describe('legacy control database transfer authority', () => {
	it.each([undefined, emptyDatabase, claimedDatabase])(
		'authorises the existing administrator before importing target %j',
		async (targetDatabase) => {
			const world = harness({
				database: claimedDatabase,
				plannedDatabaseName: 'cupboard-control',
				interactive: false
			});
			const authority = await decideAuthority(
				{ ...world.deployment, legacyTransfer: true },
				{
					...world.effects,
					api: controlDatabaseApi(
						{
							cupboard: claimedDatabase,
							...(targetDatabase !== undefined && {
								'cupboard-control': targetDatabase
							})
						},
						world.calls
					)
				}
			);
			expect(describeAuthority(authority)).toStrictEqual({
				kind: 'admin',
				admin
			});
			expect(world.calls.some((call) => call.startsWith('checkAdmin:'))).toBe(
				true
			);
		}
	);

	it('refuses a copied target administrator whose identity differs', async () => {
		const world = harness({
			database: claimedDatabase,
			plannedDatabaseName: 'cupboard-control',
			interactive: false
		});
		const other = {
			...claimedDatabase,
			adminRow: JSON.stringify([
				admin.issuer,
				'another-operator',
				admin.audience
			])
		};
		await expect(
			decideAuthority(
				{ ...world.deployment, legacyTransfer: true },
				{
					...world.effects,
					api: controlDatabaseApi(
						{ cupboard: claimedDatabase, 'cupboard-control': other },
						world.calls
					)
				}
			)
		).rejects.toBeInstanceOf(AdminDatabaseMismatchError);
	});
});

it('resumes irreversible transfer without renewing a frozen source credential', async () => {
	const world = harness({
		database: claimedDatabase,
		interactive: false,
		credential: {
			get: () => Promise.reject(new OwnerLoginRequiredError()),
			refresh: () => Promise.reject(new OwnerLoginRequiredError())
		}
	});
	const authority = await decideAuthority(
		{ ...world.deployment, controlTransferRecovery: true },
		world.effects
	);
	expect({
		authority: describeAuthority(authority),
		authentication: world.calls.filter(
			(call) =>
				call.startsWith('checkAdmin:') || call.startsWith('credentialFor:')
		)
	}).toStrictEqual({ authority: { kind: 'admin', admin }, authentication: [] });
});

it('refuses a deployment URL change during forward recovery', async () => {
	const world = harness({
		database: claimedDatabase,
		interactive: false,
		newUrl: newDomainUrl
	});
	await expect(
		decideAuthority(
			{ ...world.deployment, controlTransferRecovery: true },
			world.effects
		)
	).rejects.toThrow('resume must keep');
});
