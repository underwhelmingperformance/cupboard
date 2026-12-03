import {
	cacheNameSchema,
	type CacheScope,
	rootNameSchema
} from '@cupboard/nix-store/scalars';
import { accessKeyIdSchema } from '@cupboard/protocol/access-keys';
import { type AuthzMeta, tenantContract } from '@cupboard/protocol/contract';
import {
	type AuthorizationDetail,
	authorizationDetailSchema,
	type Operation,
	type PermittedGrant,
	permittedGrantSchema
} from '@cupboard/protocol/grants';
import { oidcSubjectSchema } from '@cupboard/protocol/oidc';
import { type VerifiedOidcClaims } from '@cupboard/protocol/oidc-trust-match';
import { reuseViewNameSchema } from '@cupboard/protocol/reuse-views';
import { describe, expect, it } from 'vitest';

import { type AccessTokenClaims } from '../auth/auth.ts';
import { type PresentedCredential } from '../auth/credential.ts';
import { recordedOidcIdentity } from '../auth/oidc-identity.ts';
import {
	anonymousPrincipal,
	type AnyAuthenticatedPrincipal,
	type AnyPrincipal,
	type Principal,
	tokenPrincipal
} from '../auth/principal.ts';
import {
	AccessKeyRefusedError,
	InsufficientScopeError,
	InvalidAccessTokenError,
	UnauthenticatedError
} from '../errors.ts';

import {
	type AccessKeyAuthority,
	type AccessKeyAuthorityResolver,
	authoriseCredential,
	authoriseRequest,
	MissingPathCacheError
} from './authorise.ts';

describe('authoriseRequest', () => {
	const wildcardClaims: AccessTokenClaims = {
		subject: oidcSubjectSchema.parse('ci'),
		grants: [{ type: 'cupboard_wildcard' }],
		expiresAt: new Date('2030-01-01T00:00:00Z')
	};

	it('refuses a procedure that reads its cache from the path when the router supplies none', async () => {
		await expect(
			authoriseRequest(
				tokenPrincipal(wildcardClaims),
				{ requires: 'stats:read', resource: { cache: { fromPath: true } } },
				{}
			)
		).rejects.toThrow(MissingPathCacheError);
	});

	const everyRootMeta: AuthzMeta = {
		requires: 'root:set',
		resource: {
			cache: { fromPath: true },
			root: { eachIn: 'roots', field: 'name' }
		}
	};
	const rootGrants: AccessTokenClaims['grants'] = [
		{
			type: 'cupboard_cache',
			actions: ['root:set'],
			cache: { kind: 'default' },
			root: rootNameSchema.parse('main/')
		}
	];
	const cacheGrants: AccessTokenClaims['grants'] = [
		{
			type: 'cupboard_cache',
			actions: ['root:set'],
			cache: { kind: 'default' }
		}
	];

	it.each([
		{
			name: 'every root within a root grant',
			grants: rootGrants,
			roots: ['main/a', 'main/b'],
			outcome: 'authorised'
		},
		{
			name: 'one root outside a root grant',
			grants: rootGrants,
			roots: ['main/a', 'other'],
			outcome: 'refused'
		},
		{
			name: 'an invalid root name and a root grant',
			grants: rootGrants,
			roots: ['main/a', ''],
			outcome: 'refused'
		},
		{
			name: 'an invalid root name and a wildcard',
			grants: wildcardClaims.grants,
			roots: ['main/a', ''],
			outcome: 'authorised'
		},
		{
			name: 'no roots and a root grant',
			grants: rootGrants,
			roots: [],
			outcome: 'refused'
		},
		{
			name: 'no roots and a cache-wide grant',
			grants: cacheGrants,
			roots: [],
			outcome: 'authorised'
		}
	])(
		'authorises each root of an input array: $name',
		async ({ grants, roots, outcome }) => {
			const claims = tokenPrincipal({ ...wildcardClaims, grants });
			let result: unknown = 'authorised';

			try {
				await authoriseRequest(
					claims,
					everyRootMeta,
					{ roots: roots.map((name) => ({ name, targets: [] })) },
					{ pathCache: { scope: { kind: 'default' }, isAbsent: false } }
				);
			} catch (error) {
				result = error instanceof InsufficientScopeError ? 'refused' : error;
			}

			expect(result).toBe(outcome);
		}
	);
});

function cacheGrant(
	name: string,
	actions: readonly Operation[]
): AuthorizationDetail {
	return authorizationDetailSchema.parse({
		type: 'cupboard_cache',
		cache: { kind: 'named', name },
		actions
	});
}

// Runs the authoriser and reports which decision it made.
async function decision(authorising: Promise<unknown>): Promise<string> {
	try {
		await authorising;

		return 'authorised';
	} catch (error) {
		return refusal(error);
	}
}

// Returns a name for the authoriser's refusal.
function refusal(error: unknown): string {
	if (error instanceof AccessKeyRefusedError) {
		return error.problem;
	}

	if (error instanceof InsufficientScopeError) {
		return 'insufficient-scope';
	}

	if (error instanceof InvalidAccessTokenError) {
		return 'invalid-credential';
	}

	if (error instanceof UnauthenticatedError) {
		return 'unauthenticated';
	}

	throw error;
}

function ciIdentity(): VerifiedOidcClaims {
	const identity = recordedOidcIdentity({
		iss: 'https://idp.test',
		sub: 'ci',
		aud: 'cupboard-aud'
	});

	if (identity === undefined) {
		throw new Error('The fixture identity is not a policy identity');
	}

	return identity;
}

describe('authoriseRequest for access keys', () => {
	const expiresAt = new Date('2030-01-01T00:15:00.000Z');
	const withinToken = '2030-01-01T00:10:00.000Z';
	const beyondToken = '2030-01-01T01:00:00.000Z';
	const readBuilds = cacheGrant('builds', ['cache:content-read']);
	const readRelease = cacheGrant('release', ['cache:content-read']);
	const keyCreationInBuilds = cacheGrant('builds', [
		'cache:content-read',
		'access-key:create'
	]);
	const derivation: AuthzMeta = tenantContract.accessKeys.create['~orpc'].meta;

	function claimsWith(
		grants: AuthorizationDetail[]
	): Principal<AccessTokenClaims> {
		return tokenPrincipal({
			subject: oidcSubjectSchema.parse('ci'),
			grants,
			expiresAt
		});
	}

	function keyWith(
		grants: AuthorizationDetail[],
		keyExpiresAt?: Date
	): Principal<AccessTokenClaims> {
		return {
			kind: 'access-key',
			key: {
				id: accessKeyIdSchema.parse('00000000-0000-4000-8000-000000000009'),
				grants,
				...(keyExpiresAt !== undefined && { expiresAt: keyExpiresAt }),
				creatorSubject: oidcSubjectSchema.parse('ci'),
				rootIdentity: ciIdentity()
			}
		};
	}

	it.each<{
		readonly name: string;
		readonly principal: Principal<AccessTokenClaims>;
		readonly input: unknown;
		readonly outcome: string;
	}>([
		{
			name: 'no expiry from a key without one and without access-key:create',
			principal: keyWith([readBuilds]),
			input: { grants: [readBuilds] },
			outcome: 'authorised'
		},
		{
			name: 'any expiry from a key without one and without access-key:create',
			principal: keyWith([readBuilds]),
			input: { grants: [readBuilds], expiresAt: beyondToken },
			outcome: 'authorised'
		},
		{
			name: 'no expiry from an expiring key without access-key:create',
			principal: keyWith([readBuilds], expiresAt),
			input: { grants: [readBuilds] },
			outcome: 'expiry-required'
		},
		{
			name: 'an expiry beyond an expiring key without access-key:create',
			principal: keyWith([readBuilds], expiresAt),
			input: { grants: [readBuilds], expiresAt: beyondToken },
			outcome: 'expiry-beyond-creator'
		},
		{
			name: 'a grant that the key does not have',
			principal: keyWith([readBuilds]),
			input: { grants: [readRelease] },
			outcome: 'grants-not-covered'
		}
	])(
		'decides a key derived by a key with $name',
		async ({ principal, input, outcome }) => {
			const authorised = authoriseRequest(principal, derivation, input);

			expect(await decision(authorised)).toBe(outcome);
		}
	);

	it.each<{
		readonly name: string;
		readonly grants: AuthorizationDetail[];
		readonly input: unknown;
		readonly outcome: string;
	}>([
		{
			name: 'an expiry within the token without access-key:create',
			grants: [readBuilds],
			input: { grants: [readBuilds], expiresAt: withinToken },
			outcome: 'authorised'
		},
		{
			name: 'an expiry beyond the token without access-key:create',
			grants: [readBuilds],
			input: { grants: [readBuilds], expiresAt: beyondToken },
			outcome: 'expiry-beyond-creator'
		},
		{
			name: 'no expiry without access-key:create',
			grants: [readBuilds],
			input: { grants: [readBuilds] },
			outcome: 'expiry-required'
		},
		{
			name: 'an expiry beyond the token with access-key:create',
			grants: [keyCreationInBuilds],
			input: { grants: [readBuilds], expiresAt: beyondToken },
			outcome: 'authorised'
		},
		{
			name: 'no expiry with access-key:create',
			grants: [keyCreationInBuilds],
			input: { grants: [readBuilds] },
			outcome: 'authorised'
		},
		{
			name: 'no expiry with access-key:create for only some grants',
			grants: [keyCreationInBuilds, readRelease],
			input: { grants: [readBuilds, readRelease] },
			outcome: 'expiry-required'
		},
		{
			name: 'a grant that the token does not have',
			grants: [keyCreationInBuilds],
			input: { grants: [readBuilds, readRelease] },
			outcome: 'grants-not-covered'
		},
		{
			name: 'an action that the token does not have',
			grants: [keyCreationInBuilds],
			input: {
				grants: [cacheGrant('builds', ['upload:commit'])],
				expiresAt: withinToken
			},
			outcome: 'grants-not-covered'
		},
		{
			name: 'malformed grants and a scoped token',
			grants: [keyCreationInBuilds],
			input: { grants: [{ type: 'unknown' }] },
			outcome: 'insufficient-scope'
		}
	])('decides a key with $name', async ({ grants, input, outcome }) => {
		const authorised = authoriseRequest(claimsWith(grants), derivation, input);

		expect(await decision(authorised)).toBe(outcome);
	});

	function closeTemplate(cache: Record<string, unknown>): PermittedGrant {
		return permittedGrantSchema.parse({
			type: 'cupboard_cache',
			actions: ['cache:close'],
			resources: { cache: { kind: 'named', ...cache, validate: 'cacheName' } }
		});
	}

	const pullRequestFamily = closeTemplate({
		equalsTemplate: 'gh-1-pr-{pr}',
		substitutions: { pr: { claim: 'pull_request_number' } }
	});
	const pullRequest7 = closeTemplate({ exact: 'gh-1-pr-7' });
	const closePullRequest7 = cacheGrant('gh-1-pr-7', ['cache:close']);
	const closeAndCreateInPullRequest7 = cacheGrant('gh-1-pr-7', [
		'cache:close',
		'access-key:create'
	]);

	function webhookKeyRequest(
		grantTemplates: unknown[]
	): Record<string, unknown> {
		return {
			kind: 'webhook',
			actor: { kind: 'github-repository-webhook', repositoryId: '1' },
			grantTemplates
		};
	}

	it.each<{
		readonly name: string;
		readonly principal: Principal<AccessTokenClaims>;
		readonly input: unknown;
		readonly outcome: string;
	}>([
		{
			name: "a concrete template, for an expiring caller with access-key:create on the template's cache",
			principal: claimsWith([closeAndCreateInPullRequest7]),
			input: webhookKeyRequest([pullRequest7]),
			outcome: 'authorised'
		},
		{
			name: 'a concrete template, for an expiring caller without access-key:create',
			principal: claimsWith([closePullRequest7]),
			input: webhookKeyRequest([pullRequest7]),
			outcome: 'expiry-required'
		},
		{
			name: 'a concrete template, for a caller key without an expiry or access-key:create',
			principal: keyWith([closePullRequest7]),
			input: webhookKeyRequest([pullRequest7]),
			outcome: 'authorised'
		},
		{
			name: "a substituted template, for a caller with grants on one cache of the template's family",
			principal: claimsWith([closeAndCreateInPullRequest7]),
			input: webhookKeyRequest([pullRequestFamily]),
			outcome: 'grants-not-covered'
		},
		{
			name: 'a substituted template, for a wildcard caller',
			principal: claimsWith([
				authorizationDetailSchema.parse({ type: 'cupboard_wildcard' })
			]),
			input: webhookKeyRequest([pullRequestFamily]),
			outcome: 'authorised'
		},
		{
			name: 'malformed templates, for a scoped caller',
			principal: claimsWith([closeAndCreateInPullRequest7]),
			input: webhookKeyRequest([{ type: 'unknown' }]),
			outcome: 'insufficient-scope'
		},
		{
			name: 'both templates and grants, for a scoped caller',
			principal: claimsWith([closeAndCreateInPullRequest7]),
			input: {
				...webhookKeyRequest([pullRequest7]),
				grants: [closeAndCreateInPullRequest7]
			},
			outcome: 'insufficient-scope'
		}
	])(
		'decides a webhook key request with $name',
		async ({ principal, input, outcome }) => {
			const authorised = authoriseRequest(principal, derivation, input);

			expect(await decision(authorised)).toBe(outcome);
		}
	);

	const keyGrants = [readBuilds, readRelease];
	const authorities: Record<string, AccessKeyAuthority> = {
		known: { kind: 'grants', grants: keyGrants },
		webhook: { kind: 'templates', templates: [pullRequestFamily] },
		'concrete-webhook': { kind: 'templates', templates: [pullRequest7] }
	};
	const resolver: AccessKeyAuthorityResolver = (id) =>
		Promise.resolve(authorities[id]);

	it.each<{
		readonly name: string;
		readonly grants: AuthorizationDetail[];
		readonly id: string;
		readonly outcome: string;
	}>([
		{
			name: 'a caller who can delete every grant of the key',
			grants: [
				cacheGrant('builds', ['access-key:delete']),
				cacheGrant('release', ['access-key:delete'])
			],
			id: 'known',
			outcome: 'authorised'
		},
		{
			name: 'a caller who can delete only some grants of the key',
			grants: [cacheGrant('builds', ['access-key:delete'])],
			id: 'known',
			outcome: 'insufficient-scope'
		},
		{
			name: 'an unknown key and a caller with access-key:delete',
			grants: [cacheGrant('builds', ['access-key:delete'])],
			id: 'unknown',
			outcome: 'authorised'
		},
		{
			name: 'an unknown key and a caller without access-key:delete',
			grants: [readBuilds],
			id: 'unknown',
			outcome: 'insufficient-scope'
		},
		{
			name: "a webhook key with a substituted template and a caller with access-key:delete on one cache of the template's family",
			grants: [cacheGrant('gh-1-pr-7', ['access-key:delete'])],
			id: 'webhook',
			outcome: 'insufficient-scope'
		},
		{
			name: "a webhook key with a concrete template and a caller with access-key:delete on the template's cache",
			grants: [cacheGrant('gh-1-pr-7', ['access-key:delete'])],
			id: 'concrete-webhook',
			outcome: 'authorised'
		},
		{
			name: 'a webhook key and a wildcard caller',
			grants: [authorizationDetailSchema.parse({ type: 'cupboard_wildcard' })],
			id: 'webhook',
			outcome: 'authorised'
		}
	])('decides a deletion for $name', async ({ grants, id, outcome }) => {
		const authorised = authoriseRequest(
			claimsWith(grants),
			{
				requires: 'access-key:delete',
				resource: { accessKey: { field: 'id' } }
			},
			{ id },
			{ accessKeyAuthority: resolver }
		);

		expect(await decision(authorised)).toBe(outcome);
	});

	it.each([
		{
			name: 'its own id',
			id: '00000000-0000-4000-8000-000000000009',
			outcome: 'authorised'
		},
		{ name: 'another key', id: 'known', outcome: 'insufficient-scope' }
	])(
		'decides a key without access-key:delete deleting $name',
		async ({ id, outcome }) => {
			const authorised = authoriseRequest(
				keyWith([readBuilds]),
				{
					requires: 'access-key:delete',
					resource: { accessKey: { field: 'id', self: true } }
				},
				{ id },
				{ accessKeyAuthority: resolver }
			);

			expect(await decision(authorised)).toBe(outcome);
		}
	);

	it.each([
		{
			name: 'a caller with access-key:list for one cache',
			grants: [cacheGrant('builds', ['access-key:list'])],
			outcome: 'authorised'
		},
		{
			name: 'a caller without access-key:list',
			grants: [readBuilds],
			outcome: 'insufficient-scope'
		}
	])('decides a listing for $name', async ({ grants, outcome }) => {
		const authorised = authoriseRequest(
			claimsWith(grants),
			{
				requires: 'access-key:list',
				resource: { accessKey: { listed: true } }
			},
			{}
		);

		expect(await decision(authorised)).toBe(outcome);
	});
});

const builds: CacheScope = {
	kind: 'named',
	name: cacheNameSchema.parse('builds')
};

describe('authoriseRequest with public grants', () => {
	const contentRead: AuthzMeta = {
		requires: 'cache:content-read',
		whileCacheAbsent: 'cache:read',
		resource: { cache: { fromPath: true } }
	};
	const publicBuilds = [cacheGrant('builds', ['cache:content-read'])];
	const refused: AnyPrincipal = { kind: 'public', credential: 'refused' };

	function tokenWith(grants: AuthorizationDetail[]): AnyPrincipal {
		return tokenPrincipal({
			subject: oidcSubjectSchema.parse('ci'),
			grants,
			expiresAt: new Date('2030-01-01T00:00:00.000Z')
		});
	}

	it.each<{
		readonly name: string;
		readonly principal: AnyPrincipal;
		readonly publicGrants: AuthorizationDetail[];
		readonly isAbsent: boolean;
		readonly outcome: string;
	}>([
		{
			name: 'an anonymous read of a public cache',
			principal: anonymousPrincipal,
			publicGrants: publicBuilds,
			isAbsent: false,
			outcome: 'authorised'
		},
		{
			name: 'an anonymous read of a private cache',
			principal: anonymousPrincipal,
			publicGrants: [],
			isAbsent: false,
			outcome: 'unauthenticated'
		},
		{
			name: 'a refused credential on a public cache',
			principal: refused,
			publicGrants: publicBuilds,
			isAbsent: false,
			outcome: 'authorised'
		},
		{
			name: 'a refused credential on a private cache',
			principal: refused,
			publicGrants: [],
			isAbsent: false,
			outcome: 'invalid-credential'
		},
		{
			name: 'a token for another cache on a public cache',
			principal: tokenWith([cacheGrant('release', ['cache:content-read'])]),
			publicGrants: publicBuilds,
			isAbsent: false,
			outcome: 'authorised'
		},
		{
			name: 'a metadata token on a present private cache',
			principal: tokenWith([cacheGrant('builds', ['cache:read'])]),
			publicGrants: [],
			isAbsent: false,
			outcome: 'insufficient-scope'
		},
		{
			name: 'a metadata token on an absent private cache',
			principal: tokenWith([cacheGrant('builds', ['cache:read'])]),
			publicGrants: [],
			isAbsent: true,
			outcome: 'authorised'
		}
	])(
		'decides $name',
		async ({ principal, publicGrants, isAbsent, outcome }) => {
			const authorised = authoriseRequest(
				principal,
				contentRead,
				{},
				{
					pathCache: { scope: builds, isAbsent },
					publicGrants: () => publicGrants
				}
			);

			expect(await decision(authorised)).toBe(outcome);
		}
	);

	it.each<{ readonly name: string; readonly meta: AuthzMeta }>([
		{
			name: 'a pending cache',
			meta: {
				requires: 'upload:status',
				resource: { cache: { pending: true } }
			}
		},
		{
			name: 'a stored access key',
			meta: {
				requires: 'access-key:delete',
				resource: { accessKey: { field: 'id' } }
			}
		}
	])(
		'refuses the public principal on a procedure with $name without looking it up',
		async ({ meta }) => {
			const lookups: string[] = [];

			const authorised = authoriseRequest(
				anonymousPrincipal,
				meta,
				{ id: 'known' },
				{
					publicGrants: () => publicBuilds,
					pendingCache: (id) => {
						lookups.push(`pending ${id}`);

						return Promise.resolve(builds);
					},
					accessKeyAuthority: (id) => {
						lookups.push(`access key ${id}`);

						return Promise.resolve({ kind: 'grants', grants: publicBuilds });
					}
				}
			);

			expect({ outcome: await decision(authorised), lookups }).toStrictEqual({
				outcome: 'unauthenticated',
				lookups: []
			});
		}
	);

	it('refuses the public principal a derivation whatever the public grants are', async () => {
		const authorised = authoriseRequest(
			anonymousPrincipal,
			{ derives: { grantsIn: 'grants', expiresAtIn: 'expiresAt' } },
			{ grants: [] },
			{ publicGrants: () => publicBuilds }
		);

		expect(await decision(authorised)).toBe('unauthenticated');
	});

	it('authorises an anonymous read of a public reuse view', async () => {
		const view = reuseViewNameSchema.parse('shared');
		const authorised = authoriseRequest(
			anonymousPrincipal,
			{ requires: 'view:content-read', resource: { view: { fromPath: true } } },
			{},
			{
				pathView: view,
				publicGrants: () => [
					{ type: 'cupboard_view', actions: ['view:content-read'], view }
				]
			}
		);

		expect(await decision(authorised)).toBe('authorised');
	});
});

describe('authoriseCredential', () => {
	const contentRead: AuthzMeta = {
		requires: 'cache:content-read',
		resource: { cache: { fromPath: true } }
	};
	const token: PresentedCredential = { kind: 'access-token', token: 'signed' };
	const reader = tokenPrincipal({
		subject: oidcSubjectSchema.parse('ci'),
		grants: [cacheGrant('builds', ['cache:content-read'])],
		expiresAt: new Date('2030-01-01T00:00:00.000Z')
	});

	it.each<{
		readonly name: string;
		readonly credential: PresentedCredential | undefined;
		readonly isPublic: boolean;
		readonly isValid: boolean;
		readonly expected: { readonly outcome: string; readonly verified: number };
	}>([
		{
			name: 'serves a public cache without verifying the credential',
			credential: token,
			isPublic: true,
			isValid: true,
			expected: { outcome: 'public', verified: 0 }
		},
		{
			name: 'verifies a credential for a private cache',
			credential: token,
			isPublic: false,
			isValid: true,
			expected: { outcome: 'access-token', verified: 1 }
		},
		{
			name: 'refuses a private cache to a credential that fails verification',
			credential: token,
			isPublic: false,
			isValid: false,
			expected: { outcome: 'invalid-credential', verified: 1 }
		},
		{
			name: 'refuses a private cache to a request without a credential',
			credential: undefined,
			isPublic: false,
			isValid: true,
			expected: { outcome: 'unauthenticated', verified: 0 }
		}
	])('$name', async ({ credential, isPublic, isValid, expected }) => {
		let verified = 0;
		const verify = (): Promise<AnyAuthenticatedPrincipal> => {
			verified += 1;

			return isValid
				? Promise.resolve(reader)
				: Promise.reject(new InvalidAccessTokenError());
		};
		const outcome = await principalKind(
			authoriseCredential(
				() => credential,
				verify,
				contentRead,
				{},
				{
					pathCache: { scope: builds, isAbsent: false },
					publicGrants: () =>
						isPublic ? [cacheGrant('builds', ['cache:content-read'])] : []
				}
			)
		);

		expect({ outcome, verified }).toStrictEqual(expected);
	});
});

// Returns the kind of the principal that authorised a request, or a name for
// the refusal.
async function principalKind(
	authorising: Promise<{ readonly kind: string }>
): Promise<string> {
	try {
		const principal = await authorising;

		return principal.kind;
	} catch (error) {
		return refusal(error);
	}
}
