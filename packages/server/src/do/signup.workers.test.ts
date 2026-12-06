import { rootLogger } from '@cupboard/logger';
import { bytesToBase64Url } from '@cupboard/nix-store/encoding';
import {
	issuedAccessTokenType,
	refreshTokenGrantType,
	subjectTokenTypeIdToken,
	tokenExchangeGrantType,
	tokenResponseSchema
} from '@cupboard/protocol/oidc';
import { signupResponseSchema } from '@cupboard/protocol/signup';
import { subjectBindingNonce } from '@cupboard/protocol/subject-binding';
import { env } from 'cloudflare:workers';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { StatusCodes } from 'http-status-codes';
import { decodeJwt, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
	adminJwtTtlSeconds,
	consumedSubjectNonceRetentionSeconds
} from '../auth/auth.ts';
import { controlTokenExchange } from '../control/control-plane.ts';
import { enforceClaimSecret, handleSignup } from '../control/signup.ts';
import * as d1Schema from '../db/d1-schema.ts';
import {
	SignupForbiddenError,
	SignupIssuerUnsupportedError,
	SubjectTokenAudienceInvalidError,
	SubjectTokenIssuerInvalidError,
	SubjectTokenNotJwtError,
	SubjectTokenReplayedError,
	SubjectTokenVerificationFailedError
} from '../errors.ts';
import {
	controlFetch,
	currentOrigin,
	resetTestServer,
	testControlEnv
} from '../test-support.ts';

const claimSecret = 'one-time-claim-secret';
const claimEnv: { readonly CUPBOARD_SIGNUP_SECRET: string } = {
	CUPBOARD_SIGNUP_SECRET: claimSecret
};

const oauthErrorSchema = z.strictObject({
	error: z.string(),
	error_description: z.string().min(1),
	problem: z.string().optional()
});

function oauthErrorShape(value: unknown): z.infer<typeof oauthErrorSchema> {
	return oauthErrorSchema.parse(value);
}

// The binding parameters of each token from `StubIssuer.sign` with a nonce for
// the deployment URL. The request helpers send them with the token, as the CLI
// does, unless the form gives its own.
const tokenBindings = new Map<string, Readonly<Record<string, string>>>();

function withBinding(form: Record<string, string>): Record<string, string> {
	const binding = tokenBindings.get(form.subject_token ?? '');

	return binding === undefined ? form : { ...binding, ...form };
}

function postSignup(
	form: Record<string, string>,
	envOverride: Readonly<Record<string, string>> = claimEnv
): Promise<Response> {
	const body = new URLSearchParams(withBinding(form));
	return controlFetch('/signup', {
		init: {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: body.toString()
		},
		envOverride
	});
}

function postToken(form: Record<string, string>): Promise<Response> {
	return controlFetch('/token', {
		init: {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams(withBinding(form)).toString()
		}
	});
}

function formRequest(path: string, form: Record<string, string>): Request {
	const body = new URLSearchParams(withBinding(form));
	return new Request(new URL(path, currentOrigin()), {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: body.toString()
	});
}

async function signupError(form: Record<string, string>): Promise<unknown> {
	try {
		return await handleSignup(
			formRequest('/signup', form),
			Object.assign({}, env, testControlEnv, claimEnv)
		);
	} catch (error: unknown) {
		return error;
	}
}

type SignupGateOutcome =
	| { readonly allowed: true }
	| {
			readonly allowed: false;
			readonly error: {
				readonly name: string;
				readonly status: number;
			};
	  };

const gateAllowed: SignupGateOutcome = { allowed: true };
const gateForbidden: SignupGateOutcome = {
	allowed: false,
	error: {
		name: 'SignupForbiddenError',
		status: StatusCodes.FORBIDDEN
	}
};

async function gateOutcome(
	secret: string | undefined,
	presented: string | undefined
): Promise<SignupGateOutcome> {
	try {
		await enforceClaimSecret({ CUPBOARD_SIGNUP_SECRET: secret }, presented);

		return gateAllowed;
	} catch (error) {
		if (!(error instanceof SignupForbiddenError)) {
			throw error;
		}

		return {
			allowed: false,
			error: {
				name: error.name,
				status: error.status
			}
		};
	}
}

/**
An OIDC issuer served through the stubbed fetch, recording every request.
*/
interface StubIssuer {
	readonly issuer: string;
	readonly fetched: string[];
	sign(claims: {
		readonly subject: string;
		readonly audience: string | readonly string[];
		readonly claims?: Readonly<Record<string, unknown>>;
		readonly issuedAt?: number;
		/**
		False for a token without the default nonce for the deployment URL. A
		token whose audience is the deployment URL never has it.
		*/
		readonly isNonceBound?: boolean;
	}): Promise<string>;
}

async function stubIssuer(
	issuer = `https://idp-${crypto.randomUUID()}.example.test`
): Promise<StubIssuer> {
	const { publicKey, privateKey } = await generateKeyPair('RS256', {
		extractable: true
	});
	const publicJwk = await exportJWK(publicKey);
	const fetched: string[] = [];

	vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
		const url = input instanceof Request ? input.url : String(input);
		fetched.push(url);

		if (url === `${issuer}/.well-known/openid-configuration`) {
			return Promise.resolve(
				Response.json({
					issuer,
					jwks_uri: `${issuer}/jwks`,
					id_token_signing_alg_values_supported: ['RS256']
				})
			);
		}

		if (url === `${issuer}/jwks`) {
			return Promise.resolve(
				Response.json({
					keys: [{ ...publicJwk, kid: 'idp', alg: 'RS256', use: 'sig' }]
				})
			);
		}

		return Promise.resolve(
			new Response(undefined, { status: StatusCodes.NOT_FOUND })
		);
	});

	return {
		issuer,
		fetched,
		sign: async ({ subject, audience, claims, issuedAt, isNonceBound }) => {
			const audiences = typeof audience === 'string' ? [audience] : audience;
			const binding =
				isNonceBound === false || audiences.includes(currentOrigin())
					? undefined
					: await subjectTokenBinding([currentOrigin()]);
			const signed = await new SignJWT({
				...(binding !== undefined && { nonce: binding.nonce }),
				...claims
			})
				.setProtectedHeader({ alg: 'RS256', kid: 'idp' })
				.setIssuer(issuer)
				.setAudience([...audiences])
				.setSubject(subject)
				.setIssuedAt(issuedAt)
				.setExpirationTime('5m')
				.sign(privateKey);

			if (binding !== undefined) {
				tokenBindings.set(signed, binding.form);
			}

			return signed;
		}
	};
}

const accessClaimsSchema = z.object({
	iss: z.string(),
	sub: z.string(),
	aud: z.string(),
	cb_rule: z.string()
});

function signupShape(value: unknown) {
	const {
		access_token: accessToken,
		refresh_token: refreshToken,
		...rest
	} = signupResponseSchema.parse(value);

	return {
		...rest,
		accessToken: accessClaimsSchema.parse(decodeJwt(accessToken)),
		hasRefreshToken: refreshToken !== undefined
	};
}

function jwtSegment(value: unknown): string {
	return new TextEncoder()
		.encode(JSON.stringify(value))
		.toBase64({ alphabet: 'base64url', omitPadding: true });
}

async function seededAdmin(): Promise<{
	readonly admin:
		undefined | { issuer: string; subject: string; audience: string };
	readonly trust: { issuer: string; audience: string; claimsJson: string }[];
}> {
	const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
	const admin = await database
		.select({
			issuer: d1Schema.globalAdmin.issuer,
			subject: d1Schema.globalAdmin.subject,
			audience: d1Schema.globalAdmin.audience
		})
		.from(d1Schema.globalAdmin)
		.get();
	const trust = await database
		.select({
			issuer: d1Schema.controlTrust.issuer,
			audience: d1Schema.controlTrust.audience,
			claimsJson: d1Schema.controlTrust.claimsJson
		})
		.from(d1Schema.controlTrust)
		.all();

	return { admin, trust };
}

describe('signup claim secret', () => {
	it.each([
		{
			name: 'accepts the matching secret',
			secret: claimSecret,
			presented: claimSecret,
			expected: gateAllowed
		},
		{
			name: 'refuses a wrong secret',
			secret: claimSecret,
			presented: 'nope',
			expected: gateForbidden
		},
		{
			name: 'refuses a missing secret',
			secret: claimSecret,
			presented: undefined,
			expected: gateForbidden
		},
		{
			name: 'refuses every claim when the Worker has no secret',
			secret: undefined,
			presented: claimSecret,
			expected: gateForbidden
		},
		{
			name: 'refuses an empty secret on the Worker',
			secret: '',
			presented: '',
			expected: gateForbidden
		}
	])('$name', async ({ secret, presented, expected }) => {
		expect(await gateOutcome(secret, presented)).toStrictEqual(expected);
	});
});

describe('control plane POST /signup', () => {
	beforeEach(resetTestServer);
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it.each<{
		readonly name: string;
		readonly form: Readonly<Record<string, string>>;
	}>([
		{ name: 'a wrong', form: { claim_secret: 'wrong' } },
		{ name: 'a missing', form: {} }
	])(
		'refuses $name claim secret before any discovery fetch',
		async ({ form }) => {
			const idp = await stubIssuer();
			const subjectToken = await idp.sign({
				subject: 'founder',
				audience: 'cupboard-client'
			});

			const response = await postSignup({
				subject_token: subjectToken,
				...form
			});
			const body = await response.text();

			expect({
				status: response.status,
				body,
				fetched: idp.fetched,
				...(await seededAdmin())
			}).toStrictEqual({
				status: StatusCodes.FORBIDDEN,
				body: 'The signup claim was refused. Check that CUPBOARD_SIGNUP_SECRET is set on the control Worker and that claim_secret contains the same value.\n',
				fetched: [],
				admin: undefined,
				trust: []
			});
		}
	);

	it('refuses every claim on a local Worker without a secret', async () => {
		const idp = await stubIssuer();
		const subjectToken = await idp.sign({
			subject: 'founder',
			audience: 'cupboard-client'
		});

		const response = await postSignup(
			{ subject_token: subjectToken, claim_secret: claimSecret },
			{ CUPBOARD_SIGNUP_SECRET: '', CUPBOARD_LOCAL_DEV: '1' }
		);
		const body = await response.text();

		expect({
			status: response.status,
			body,
			fetched: idp.fetched,
			...(await seededAdmin())
		}).toStrictEqual({
			status: StatusCodes.FORBIDDEN,
			body: 'The signup claim was refused. Check that CUPBOARD_SIGNUP_SECRET is set on the control Worker and that claim_secret contains the same value.\n',
			fetched: [],
			admin: undefined,
			trust: []
		});
	});

	it.each([
		{ name: 'Cloudflare', issuer: 'https://dash.cloudflare.com' },
		{ name: 'another issuer', issuer: undefined }
	])('seeds the admin from a token issued by $name', async ({ issuer }) => {
		const idp = await stubIssuer(issuer);
		const response = await postSignup({
			subject_token: await idp.sign({
				subject: 'founder',
				audience: 'cupboard-client'
			}),
			claim_secret: claimSecret
		});

		expect({
			status: response.status,
			cacheControl: response.headers.get('cache-control'),
			body: signupShape(await response.json()),
			...(await seededAdmin())
		}).toStrictEqual({
			status: StatusCodes.OK,
			cacheControl: 'no-store',
			body: {
				issuer: idp.issuer,
				subject: 'founder',
				audience: 'cupboard-client',
				claimed: true,
				accessToken: {
					iss: currentOrigin(),
					sub: 'founder',
					aud: testControlEnv.CUPBOARD_CONTROL_AUDIENCE,
					cb_rule: 'signup'
				},
				token_type: 'Bearer',
				expires_in: adminJwtTtlSeconds,
				issued_token_type: issuedAccessTokenType,
				hasRefreshToken: true,
				authorization_details: [{ type: 'cupboard_wildcard' }]
			},
			admin: {
				issuer: idp.issuer,
				subject: 'founder',
				audience: 'cupboard-client'
			},
			trust: [
				{
					issuer: idp.issuer,
					audience: 'cupboard-client',
					claimsJson: JSON.stringify({ sub: 'founder' })
				}
			]
		});
	});

	it('seeds the audience from an aud array with one value', async () => {
		const idp = await stubIssuer();
		const response = await postSignup({
			subject_token: await idp.sign({
				subject: 'founder',
				audience: ['cupboard-client']
			}),
			claim_secret: claimSecret
		});

		const { admin } = await seededAdmin();

		expect({
			status: response.status,
			admin
		}).toStrictEqual({
			status: StatusCodes.OK,
			admin: {
				issuer: idp.issuer,
				subject: 'founder',
				audience: 'cupboard-client'
			}
		});
	});

	it('refuses a second principal once the admin is claimed', async () => {
		const idp = await stubIssuer();
		const first = await postSignup({
			subject_token: await idp.sign({
				subject: 'founder',
				audience: 'cupboard-client'
			}),
			claim_secret: claimSecret
		});
		const repeat = await postSignup({
			subject_token: await idp.sign({
				subject: 'founder',
				audience: 'cupboard-client'
			}),
			claim_secret: claimSecret
		});
		const intruder = await postSignup({
			subject_token: await idp.sign({
				subject: 'intruder',
				audience: 'cupboard-client'
			}),
			claim_secret: claimSecret
		});
		await Promise.all([first.text(), repeat.text(), intruder.text()]);

		const { admin } = await seededAdmin();

		expect({
			first: first.status,
			repeat: repeat.status,
			intruder: intruder.status,
			admin
		}).toStrictEqual({
			first: StatusCodes.OK,
			repeat: StatusCodes.OK,
			intruder: StatusCodes.CONFLICT,
			admin: {
				issuer: idp.issuer,
				subject: 'founder',
				audience: 'cupboard-client'
			}
		});
	});

	it('refuses an aud array with more than one value, before discovery', async () => {
		const idp = await stubIssuer();
		const form = {
			subject_token: await idp.sign({
				subject: 'founder',
				audience: ['cupboard-client', 'another-client']
			}),
			claim_secret: claimSecret
		};
		const response = await postSignup(form);
		const body = oauthErrorShape(await response.json());
		const { admin } = await seededAdmin();
		const error = await signupError(form);

		expect({
			status: response.status,
			problem: body.problem,
			isAudienceError: error instanceof SubjectTokenAudienceInvalidError,
			fetched: idp.fetched,
			admin
		}).toStrictEqual({
			status: StatusCodes.BAD_REQUEST,
			problem: 'subject-token-invalid',
			isAudienceError: true,
			fetched: [],
			admin: undefined
		});
	});

	it('refuses a GitHub Actions identity as the admin, before discovery', async () => {
		const idp = await stubIssuer('https://token.actions.githubusercontent.com');
		const form = {
			subject_token: await idp.sign({
				subject: 'repo:acme/infra:ref:refs/heads/main',
				audience: currentOrigin(),
				claims: { repository_id: '1234', repository_owner_id: '5678' }
			}),
			claim_secret: claimSecret
		};
		const response = await postSignup(form);
		const body = oauthErrorShape(await response.json());
		const { admin } = await seededAdmin();
		const error = await signupError(form);

		expect({
			status: response.status,
			error: body.error,
			problem: body.problem,
			isIssuerRefusal: error instanceof SignupIssuerUnsupportedError,
			fetched: idp.fetched,
			admin
		}).toStrictEqual({
			status: StatusCodes.BAD_REQUEST,
			error: 'invalid_request',
			problem: 'signup-issuer-unsupported',
			isIssuerRefusal: true,
			fetched: [],
			admin: undefined
		});
	});

	it.each<{ readonly name: string; readonly aud: unknown }>([
		{ name: 'a number', aud: 123 },
		{ name: 'an object', aud: {} },
		{ name: 'a boolean', aud: false },
		{ name: 'an empty array', aud: [] },
		{ name: 'an empty string', aud: '' },
		{ name: 'an array with an empty string', aud: [''] },
		{ name: 'an array with a number', aud: [123] },
		{ name: 'an array with a string and a number', aud: ['cupboard-client', 7] }
	])(
		'refuses an aud claim that is $name, before discovery',
		async ({ aud }) => {
			const idp = await stubIssuer();
			const subjectToken = [
				jwtSegment({ alg: 'RS256', kid: 'idp' }),
				jwtSegment({ iss: idp.issuer, sub: 'founder', aud }),
				'signature'
			].join('.');

			const form = { subject_token: subjectToken, claim_secret: claimSecret };
			const response = await postSignup(form);
			const body = oauthErrorShape(await response.json());
			const { admin } = await seededAdmin();
			const error = await signupError(form);

			expect({
				status: response.status,
				problem: body.problem,
				isAudienceError: error instanceof SubjectTokenAudienceInvalidError,
				fetched: idp.fetched,
				admin
			}).toStrictEqual({
				status: StatusCodes.BAD_REQUEST,
				problem: 'subject-token-invalid',
				isAudienceError: true,
				fetched: [],
				admin: undefined
			});
		}
	);

	it.each([
		{ name: 'plain HTTP', issuer: 'http://issuer.example.test' },
		{
			// Loopback HTTP is allowed only under CUPBOARD_LOCAL_DEV, which the
			// default environment of this suite does not set.
			name: 'loopback HTTP without CUPBOARD_LOCAL_DEV',
			issuer: 'http://127.0.0.1:8787'
		},
		{ name: 'not a URL', issuer: 'issuer' },
		{
			name: 'a URL with a query string',
			issuer: 'https://issuer.example.test?x=1'
		}
	])(
		'refuses a token whose issuer is $name, before discovery',
		async ({ issuer }) => {
			const idp = await stubIssuer();
			const { privateKey } = await generateKeyPair('RS256');
			const subjectToken = await new SignJWT({})
				.setProtectedHeader({ alg: 'RS256', kid: 'idp' })
				.setIssuer(issuer)
				.setAudience('cupboard-client')
				.setSubject('founder')
				.setIssuedAt()
				.setExpirationTime('5m')
				.sign(privateKey);

			const form = { subject_token: subjectToken, claim_secret: claimSecret };
			const response = await postSignup(form);
			const body = oauthErrorShape(await response.json());
			const error = await signupError(form);

			expect({
				status: response.status,
				problem: body.problem,
				isIssuerError: error instanceof SubjectTokenIssuerInvalidError,
				fetched: idp.fetched
			}).toStrictEqual({
				status: StatusCodes.BAD_REQUEST,
				problem: 'subject-token-invalid',
				isIssuerError: true,
				fetched: []
			});
		}
	);

	it.each<{ readonly name: string; readonly claims: object }>([
		{ name: 'no iss claim', claims: {} },
		{ name: 'a numeric iss claim', claims: { iss: 42 } },
		{
			name: 'an array iss claim',
			claims: { iss: ['https://idp.example.test'] }
		}
	])('refuses a token with $name, before discovery', async ({ claims }) => {
		const idp = await stubIssuer();
		const subjectToken = [
			jwtSegment({ alg: 'RS256', kid: 'idp' }),
			jwtSegment({ ...claims, sub: 'founder', aud: 'cupboard-client' }),
			'signature'
		].join('.');

		const form = { subject_token: subjectToken, claim_secret: claimSecret };
		const response = await postSignup(form);
		const body = oauthErrorShape(await response.json());
		const error = await signupError(form);

		expect({
			status: response.status,
			problem: body.problem,
			isIssuerError: error instanceof SubjectTokenIssuerInvalidError,
			fetched: idp.fetched
		}).toStrictEqual({
			status: StatusCodes.BAD_REQUEST,
			problem: 'subject-token-invalid',
			isIssuerError: true,
			fetched: []
		});
	});

	it('seeds the admin from a loopback HTTP issuer under CUPBOARD_LOCAL_DEV', async () => {
		const idp = await stubIssuer('http://127.0.0.1:8787');
		const response = await postSignup(
			{
				subject_token: await idp.sign({
					subject: 'founder',
					audience: 'cupboard-client'
				}),
				claim_secret: claimSecret
			},
			{ ...claimEnv, CUPBOARD_LOCAL_DEV: '1' }
		);
		await response.text();

		const { admin } = await seededAdmin();

		expect({ status: response.status, admin }).toStrictEqual({
			status: StatusCodes.OK,
			admin: {
				issuer: 'http://127.0.0.1:8787',
				subject: 'founder',
				audience: 'cupboard-client'
			}
		});
	});

	it('refuses a token signed by another key', async () => {
		const idp = await stubIssuer();
		const { privateKey } = await generateKeyPair('RS256');
		const forged = await new SignJWT({})
			.setProtectedHeader({ alg: 'RS256', kid: 'idp' })
			.setIssuer(idp.issuer)
			.setAudience('cupboard-client')
			.setSubject('founder')
			.setIssuedAt()
			.setExpirationTime('5m')
			.sign(privateKey);

		const form = { subject_token: forged, claim_secret: claimSecret };
		const response = await postSignup(form);
		const body = oauthErrorShape(await response.json());

		const { admin } = await seededAdmin();
		const error = await signupError(form);

		expect({
			status: response.status,
			problem: body.problem,
			isVerificationError: error instanceof SubjectTokenVerificationFailedError,
			admin
		}).toStrictEqual({
			status: StatusCodes.BAD_REQUEST,
			problem: 'subject-token-invalid',
			isVerificationError: true,
			admin: undefined
		});
	});

	it('rejects a subject token that is not a JWT', async () => {
		const error = await signupError({
			subject_token: 'not-a-jwt',
			claim_secret: claimSecret
		});

		expect(error).toBeInstanceOf(SubjectTokenNotJwtError);
	});

	it('renders an OAuth error as a no-store envelope', async () => {
		const response = await postSignup({
			subject_token: 'not-a-jwt',
			claim_secret: claimSecret
		});
		const body = oauthErrorShape(await response.json());

		expect({
			status: response.status,
			cacheControl: response.headers.get('cache-control'),
			error: body.error,
			problem: body.problem
		}).toStrictEqual({
			status: StatusCodes.BAD_REQUEST,
			cacheControl: 'no-store',
			error: 'invalid_request',
			problem: 'subject-token-invalid'
		});
	});

	it('retries one issuer fetch failure and claims the admin', async () => {
		const idp = await stubIssuer();
		const subjectToken = await idp.sign({
			subject: 'founder',
			audience: 'cupboard-client'
		});
		const served = fetch;
		let remainingFailures = 1;
		vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
			if (remainingFailures > 0) {
				remainingFailures -= 1;

				return Promise.reject(new Error('issuer fetch blip'));
			}

			return served(input, init);
		});

		const response = await postSignup({
			subject_token: subjectToken,
			claim_secret: claimSecret
		});
		const { admin } = await seededAdmin();

		expect({ status: response.status, admin }).toStrictEqual({
			status: StatusCodes.OK,
			admin: {
				issuer: idp.issuer,
				subject: 'founder',
				audience: 'cupboard-client'
			}
		});
	});

	it('reports 503 when the token issuer is unavailable', async () => {
		const issuer = `https://idp-${crypto.randomUUID()}.example.test`;
		const { privateKey } = await generateKeyPair('RS256');
		const subjectToken = await new SignJWT({})
			.setProtectedHeader({ alg: 'RS256', kid: 'idp' })
			.setIssuer(issuer)
			.setAudience('cupboard-client')
			.setSubject('founder')
			.setIssuedAt()
			.setExpirationTime('5m')
			.sign(privateKey);
		vi.stubGlobal('fetch', () =>
			Promise.reject(new Error('issuer is unavailable'))
		);

		const response = await postSignup({
			subject_token: subjectToken,
			claim_secret: claimSecret
		});
		await response.text();

		expect(response.status).toBe(StatusCodes.SERVICE_UNAVAILABLE);
	});
});

interface BoundSignup {
	readonly form: Readonly<Record<string, string>>;
	readonly binding: Readonly<Record<string, string>>;
	readonly nonce: string;
	readonly token: string;
}

interface SubjectTokenBinding {
	readonly nonce: string;
	readonly form: Readonly<Record<string, string>>;
}

async function subjectTokenBinding(
	targets: readonly string[]
): Promise<SubjectTokenBinding> {
	const seed = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));

	return {
		nonce: await subjectBindingNonce(targets, seed),
		form: {
			cupboard_binding_seed: seed,
			cupboard_binding_targets: JSON.stringify(targets)
		}
	};
}

async function boundSignup(
	idp: StubIssuer,
	targets: readonly string[],
	options: { readonly hasNonce?: boolean; readonly issuedAt?: number } = {}
): Promise<BoundSignup> {
	const seed = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
	const nonce = await subjectBindingNonce(targets, seed);
	const token = await idp.sign({
		subject: 'founder',
		audience: 'cupboard-client',
		isNonceBound: false,
		...(options.hasNonce !== false && { claims: { nonce } }),
		...(options.issuedAt !== undefined && { issuedAt: options.issuedAt })
	});

	const binding = {
		cupboard_binding_seed: seed,
		cupboard_binding_targets: JSON.stringify(targets)
	};

	return {
		form: { subject_token: token, claim_secret: claimSecret, ...binding },
		binding,
		nonce,
		token
	};
}

async function consumedControlNonces(): Promise<
	{ nonce: string; familyId: string | undefined; expiresAt: string }[]
> {
	const rows = await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
		.select()
		.from(d1Schema.controlConsumedSubjectNonce)
		.all();

	return rows.map((row) => ({ ...row, familyId: row.familyId ?? undefined }));
}

function controlRefreshFamilies(): Promise<
	(typeof d1Schema.controlRefreshSessionFamily.$inferSelect)[]
> {
	return drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
		.select()
		.from(d1Schema.controlRefreshSessionFamily)
		.all();
}

async function refusalOf(
	response: Response
): Promise<{ status: number; error: string; problem: string | undefined }> {
	const body = oauthErrorShape(await response.json());

	return { status: response.status, error: body.error, problem: body.problem };
}

const nonceConsumedAt = new Date('2026-01-01T00:00:00.000Z');

describe('target-bound signup', () => {
	beforeEach(async () => {
		vi.useFakeTimers({ now: nonceConsumedAt, toFake: ['Date'] });
		await resetTestServer();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it('claims the admin with a nonce-bound token and records its nonce with the session', async () => {
		const idp = await stubIssuer();
		const bound = await boundSignup(idp, [
			currentOrigin(),
			`${currentOrigin()}/t/acme`
		]);
		const response = await postSignup(bound.form);
		const { admin } = await seededAdmin();
		const families = await controlRefreshFamilies();

		expect({
			status: response.status,
			admin: admin?.subject,
			families: families.length,
			consumed: await consumedControlNonces()
		}).toStrictEqual({
			status: StatusCodes.OK,
			admin: 'founder',
			families: 1,
			consumed: [
				{
					nonce: bound.nonce,
					familyId: families[0]?.id,
					expiresAt: new Date(
						nonceConsumedAt.getTime() +
							consumedSubjectNonceRetentionSeconds * 1000
					).toISOString()
				}
			]
		});
	});

	it('returns a control session whose refresh token rotates on use', async () => {
		const idp = await stubIssuer();
		const bound = await boundSignup(idp, [currentOrigin()]);
		const response = await postSignup(bound.form);
		const session = signupResponseSchema.parse(await response.json());
		const refresh = await postToken({
			grant_type: refreshTokenGrantType,
			refresh_token: session.refresh_token ?? ''
		});
		const refreshed = tokenResponseSchema.parse(await refresh.json());
		const families = await controlRefreshFamilies();

		expect({
			signup: response.status,
			refresh: refresh.status,
			isRotated:
				refreshed.refresh_token !== undefined &&
				refreshed.refresh_token !== session.refresh_token,
			grants: refreshed.authorization_details,
			families: families.map(({ generation }) => generation)
		}).toStrictEqual({
			signup: StatusCodes.OK,
			refresh: StatusCodes.OK,
			isRotated: true,
			grants: [{ type: 'cupboard_wildcard' }],
			families: [1]
		});
	});

	it('refuses the signup token at /token once signup has consumed its nonce', async () => {
		const idp = await stubIssuer();
		const bound = await boundSignup(idp, [currentOrigin()]);
		const signup = await postSignup(bound.form);
		await signup.text();
		const issued = await controlRefreshFamilies();
		let refusal: unknown;

		try {
			await controlTokenExchange(
				formRequest('/token', {
					grant_type: tokenExchangeGrantType,
					subject_token: bound.token,
					subject_token_type: subjectTokenTypeIdToken,
					...bound.binding
				}),
				Object.assign({}, env, testControlEnv),
				rootLogger()
			);
		} catch (error: unknown) {
			refusal = error;
		}

		const consumed = await consumedControlNonces();

		expect({
			signup: signup.status,
			isReplayed: refusal instanceof SubjectTokenReplayedError,
			issued: issued.length,
			families: await controlRefreshFamilies(),
			consumed: consumed.map(({ nonce }) => nonce)
		}).toStrictEqual({
			signup: StatusCodes.OK,
			isReplayed: true,
			issued: 1,
			families: issued,
			consumed: [bound.nonce]
		});
	});

	it('refuses a second signup with the same nonce-bound token', async () => {
		const idp = await stubIssuer();
		const bound = await boundSignup(idp, [currentOrigin()]);
		const first = await postSignup(bound.form);
		const replay = await postSignup(bound.form);
		const consumed = await consumedControlNonces();

		expect({
			first: first.status,
			replay: await refusalOf(replay),
			consumed: consumed.map(({ nonce }) => nonce)
		}).toStrictEqual({
			first: StatusCodes.OK,
			replay: {
				status: StatusCodes.BAD_REQUEST,
				error: 'invalid_grant',
				problem: 'subject-token-replayed'
			},
			consumed: [bound.nonce]
		});
	});

	it.each([
		{
			name: "a token bound to another deployment's URL",
			targets: () => ['https://elsewhere.example.test'],
			hasNonce: true
		},
		{
			name: 'a target that is not in canonical form',
			targets: () => [`${currentOrigin()}/`],
			hasNonce: true
		},
		{
			name: 'a token without a nonce claim',
			targets: () => [currentOrigin()],
			hasNonce: false
		}
	])('refuses $name', async ({ targets, hasNonce }) => {
		const idp = await stubIssuer();
		const bound = await boundSignup(idp, targets(), { hasNonce });
		const response = await postSignup(bound.form);

		expect({
			refusal: await refusalOf(response),
			...(await seededAdmin()),
			consumed: await consumedControlNonces()
		}).toStrictEqual({
			refusal: {
				status: StatusCodes.BAD_REQUEST,
				error: 'invalid_grant',
				problem: 'subject-token-unbound'
			},
			admin: undefined,
			trust: [],
			consumed: []
		});
	});

	it('refuses a nonce-bound token issued more than five minutes ago', async () => {
		const idp = await stubIssuer();
		const bound = await boundSignup(idp, [currentOrigin()], {
			issuedAt: Math.floor(Date.now() / 1000) - 6 * 60
		});
		const response = await postSignup(bound.form);
		const { admin } = await seededAdmin();

		expect({
			refusal: await refusalOf(response),
			admin,
			consumed: await consumedControlNonces()
		}).toStrictEqual({
			refusal: {
				status: StatusCodes.BAD_REQUEST,
				error: 'invalid_grant',
				problem: 'subject-token-too-old'
			},
			admin: undefined,
			consumed: []
		});
	});

	it.each([
		{
			name: 'a nonce-bound token sent without its binding parameters',
			hasNonce: true
		},
		{ name: 'a token with neither binding', hasNonce: false }
	])('refuses $name', async ({ hasNonce }) => {
		const idp = await stubIssuer();
		const bound = await boundSignup(idp, [currentOrigin()], { hasNonce });
		const response = await postSignup({
			subject_token: bound.token,
			claim_secret: claimSecret
		});

		expect({
			refusal: await refusalOf(response),
			...(await seededAdmin()),
			consumed: await consumedControlNonces()
		}).toStrictEqual({
			refusal: {
				status: StatusCodes.BAD_REQUEST,
				error: 'invalid_grant',
				problem: 'subject-token-unbound'
			},
			admin: undefined,
			trust: [],
			consumed: []
		});
	});

	it('accepts an audience-bound signup without a session', async () => {
		const idp = await stubIssuer();
		const subjectToken = await idp.sign({
			subject: 'founder',
			audience: currentOrigin()
		});
		const response = await postSignup({
			subject_token: subjectToken,
			claim_secret: claimSecret
		});
		const { hasRefreshToken } = signupShape(await response.json());

		expect({
			status: response.status,
			hasRefreshToken,
			families: await controlRefreshFamilies(),
			consumed: await consumedControlNonces()
		}).toStrictEqual({
			status: StatusCodes.OK,
			hasRefreshToken: false,
			families: [],
			consumed: []
		});
	});
});
