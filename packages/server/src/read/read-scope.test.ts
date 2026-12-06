import {
	cacheNameSchema,
	type CacheScope,
	firstCacheGeneration
} from '@cupboard/nix-store/scalars';
import { accessKeyIdSchema } from '@cupboard/protocol/access-keys';
import { cacheContentReadAuthority } from '@cupboard/protocol/contract';
import { type AuthorizationDetails } from '@cupboard/protocol/grants';
import { oidcSubjectSchema } from '@cupboard/protocol/oidc';
import {
	readTokenBasicUser,
	readTokenPasswordPrefix
} from '@cupboard/protocol/read-access';
import { StatusCodes } from 'http-status-codes';
import { describe, expect, it } from 'vitest';

import { type PresentedCredential } from '../auth/credential.ts';
import {
	type AnyAuthenticatedPrincipal,
	tokenPrincipal
} from '../auth/principal.ts';
import { InvalidAccessTokenError } from '../errors.ts';

import { publicReadGrants } from './cache-read-grants.ts';
import { guardRead, type ReadScope } from './read.ts';

const keySecret = `cupboard_ak_00000000-0000-4000-8000-000000000001_${'a'.repeat(64)}`;

const defaultCache: CacheScope = { kind: 'default' };
const namedCache: CacheScope = {
	kind: 'named',
	name: cacheNameSchema.parse('builds')
};
const publicScope: ReadScope = {
	scope: defaultCache,
	access: 'public',
	generation: firstCacheGeneration
};
const privateScope: ReadScope = {
	scope: namedCache,
	access: 'private',
	generation: firstCacheGeneration
};
const readsNamedCache: AuthorizationDetails = [
	{ type: 'cupboard_cache', cache: namedCache, actions: ['cache:content-read'] }
];

function request(credential?: readonly [string, string]): Request {
	if (credential === undefined) {
		return new Request('https://cupboard.test/nix-cache-info');
	}

	const [user, password] = credential;

	return new Request('https://cupboard.test/nix-cache-info', {
		headers: {
			authorization: `Basic ${new TextEncoder().encode(`${user}:${password}`).toBase64()}`
		}
	});
}

// Accepts the token `signed-token` and `keySecret`, both with a content read
// of the named cache, and the token `ungranted` without grants.
function verifier(verified: PresentedCredential[] = []) {
	return (
		credential: PresentedCredential
	): Promise<AnyAuthenticatedPrincipal> => {
		verified.push(credential);

		if (credential.kind === 'access-key') {
			return credential.secret === keySecret
				? Promise.resolve({
						kind: 'access-key',
						key: {
							id: accessKeyIdSchema.parse(
								'00000000-0000-4000-8000-000000000001'
							),
							grants: readsNamedCache
						}
					})
				: Promise.reject(new InvalidAccessTokenError());
		}

		const grants =
			credential.token === 'signed-token'
				? readsNamedCache
				: credential.token === 'ungranted'
					? []
					: undefined;

		return grants === undefined
			? Promise.reject(new InvalidAccessTokenError())
			: Promise.resolve(
					tokenPrincipal({
						subject: oidcSubjectSchema.parse('reader'),
						grants,
						expiresAt: new Date('2030-01-01T00:00:00.000Z')
					})
				);
	};
}

function guard(
	incoming: Request,
	scope: ReadScope,
	verified: PresentedCredential[] = []
) {
	return guardRead(incoming, verifier(verified), cacheContentReadAuthority, {
		pathCache: { scope: scope.scope, isAbsent: false },
		publicGrants: () => publicReadGrants(scope)
	});
}

// Which credential the reader presents. `password` is a Basic password that is
// neither an access token nor an access key.
type Offered = 'none' | 'password' | 'token' | 'ungranted' | 'key';

const credentials: Record<Offered, undefined | readonly [string, string]> = {
	none: undefined,
	password: ['cupboard', 'a-static-password'],
	token: [readTokenBasicUser, `${readTokenPasswordPrefix}signed-token`],
	ungranted: [readTokenBasicUser, `${readTokenPasswordPrefix}ungranted`],
	key: ['cupboard', keySecret]
};

interface Row {
	readonly name: string;
	readonly scope: ReadScope;
	readonly offered: Offered;
	readonly expected: 'served' | 'refused';
}

const rows: readonly Row[] = [
	{
		name: 'serves an unauthenticated public cache',
		scope: publicScope,
		offered: 'none',
		expected: 'served'
	},
	{
		name: 'serves a public cache whatever the Basic password is',
		scope: publicScope,
		offered: 'password',
		expected: 'served'
	},
	{
		name: 'refuses an unauthenticated private cache',
		scope: privateScope,
		offered: 'none',
		expected: 'refused'
	},
	{
		name: 'refuses a private cache to a password that is neither a token nor a key',
		scope: privateScope,
		offered: 'password',
		expected: 'refused'
	},
	{
		name: 'refuses a private cache to a token without its grant',
		scope: privateScope,
		offered: 'ungranted',
		expected: 'refused'
	},
	{
		name: 'serves a private cache to an authorised access token',
		scope: privateScope,
		offered: 'token',
		expected: 'served'
	},
	{
		name: 'serves a private cache to an authorised access key',
		scope: privateScope,
		offered: 'key',
		expected: 'served'
	}
];

describe('guardRead', () => {
	it.each(rows)('$name', async (row) => {
		const decision = await guard(request(credentials[row.offered]), row.scope);

		expect({
			name: row.name,
			outcome: decision.kind === 'authorised' ? 'served' : 'refused'
		}).toStrictEqual({ name: row.name, outcome: row.expected });
	});

	it('refuses with a Basic challenge marked as private', async () => {
		const decision = await guard(request(), privateScope);
		const response =
			decision.kind === 'refused' ? decision.response : undefined;

		expect({
			status: response?.status,
			challenge: response?.headers.get('www-authenticate'),
			cacheControl: response?.headers.get('cache-control')
		}).toStrictEqual({
			status: StatusCodes.UNAUTHORIZED,
			challenge: 'Basic realm="cupboard"',
			cacheControl: 'no-store'
		});
	});

	it('reads a token from Basic with any username or from Bearer, and a key from Basic', async () => {
		const verified: PresentedCredential[] = [];

		const decisions = [
			await guard(
				request(['anyone', `${readTokenPasswordPrefix}signed-token`]),
				privateScope,
				verified
			),
			await guard(
				new Request('https://cupboard.test/nix-cache-info', {
					headers: { authorization: 'Bearer signed-token' }
				}),
				privateScope,
				verified
			),
			await guard(request(['machine-7', keySecret]), privateScope, verified)
		];

		expect({
			outcomes: decisions.map((decision) => decision.kind),
			verified
		}).toStrictEqual({
			outcomes: ['authorised', 'authorised', 'authorised'],
			verified: [
				{ kind: 'access-token', token: 'signed-token' },
				{ kind: 'access-token', token: 'signed-token' },
				{ kind: 'access-key', secret: keySecret }
			]
		});
	});

	it('does not verify a credential that a public cache does not need', async () => {
		const verified: PresentedCredential[] = [];

		const decision = await guard(
			request(credentials.token),
			publicScope,
			verified
		);

		expect({ outcome: decision.kind, verified }).toStrictEqual({
			outcome: 'authorised',
			verified: []
		});
	});
});
