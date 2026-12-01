import { type AccessKeyId } from '@cupboard/protocol/access-keys';
import { type AuthorizationDetails } from '@cupboard/protocol/grants';
import { type OidcSubject, type TrustRuleId } from '@cupboard/protocol/oidc';
import { type VerifiedOidcClaims } from '@cupboard/protocol/oidc-trust-match';

import { InvalidAccessTokenError, UnauthenticatedError } from '../errors.ts';

import {
	type AccessClaims,
	type AccessTokenClaims,
	writeJwtTtlSeconds
} from './auth.ts';
import { type PresentedCredential } from './credential.ts';

/**
The parts of a verified access key that authorisation reads. A key without
`expiresAt` does not expire.
*/
export interface AccessKeyAuthority {
	readonly id: AccessKeyId;
	readonly grants: AuthorizationDetails;
	readonly expiresAt?: Date;
}

/**
An access key that the tenant object has verified. The record stays in the
tenant object. `rootIdentity` and `rootRule` are the identity and trust rule
at the root of the key's lineage.
*/
export interface VerifiedAccessKey extends AccessKeyAuthority {
	readonly creatorSubject: OidcSubject;
	readonly rootIdentity: VerifiedOidcClaims;
	readonly rootRule?: TrustRuleId;
}

/**
The verified credential that a request presents: an access token, whose
grants are in the signed claims, or an access key, whose grants are in its
stored record. The control plane has only access tokens, with its own
claims. The control Worker keeps only the authority of a key that the tenant
object has verified.
*/
export type AuthenticatedPrincipal<
	Claims extends AccessTokenClaims = AccessClaims,
	Key extends AccessKeyAuthority = VerifiedAccessKey
> =
	| { readonly kind: 'access-token'; readonly claims: Claims }
	| { readonly kind: 'access-key'; readonly key: Key };

/**
The principal of a request that presents no credential, or whose credential
fails verification. It has no grants of its own. A resource's public grants,
which the authoriser adds, are the only authority that it has. `credential`
records which of the two cases applies, so a refusal can report an invalid
credential.
*/
export interface PublicPrincipal {
	readonly kind: 'public';
	readonly credential: 'absent' | 'refused';
}

export type Principal<
	Claims extends AccessTokenClaims = AccessClaims,
	Key extends AccessKeyAuthority = VerifiedAccessKey
> = AuthenticatedPrincipal<Claims, Key> | PublicPrincipal;

/**
A principal of any route: the authoriser reads only the parts that every
route has.
*/
export type AnyPrincipal = Principal<AccessTokenClaims, AccessKeyAuthority>;

export type AnyAuthenticatedPrincipal = AuthenticatedPrincipal<
	AccessTokenClaims,
	AccessKeyAuthority
>;

export const anonymousPrincipal: PublicPrincipal = {
	kind: 'public',
	credential: 'absent'
};

export function tokenPrincipal<Claims extends AccessTokenClaims>(
	claims: Claims
): AuthenticatedPrincipal<Claims, never> {
	return { kind: 'access-token', claims };
}

/**
Verifies the credential that a request presents and returns its principal.
A request without a credential, or with one that `verify` refuses as
unauthenticated, has the public principal. The authoriser still refuses that
principal anything that the resource's public grants do not cover.
*/
export async function resolvePrincipal<
	Authenticated extends AnyAuthenticatedPrincipal
>(
	credential: PresentedCredential | undefined,
	verify: (credential: PresentedCredential) => Promise<Authenticated>
): Promise<Authenticated | PublicPrincipal> {
	if (credential === undefined) {
		return anonymousPrincipal;
	}

	try {
		return await verify(credential);
	} catch (error) {
		if (error instanceof UnauthenticatedError) {
			return { kind: 'public', credential: 'refused' };
		}

		throw error;
	}
}

/**
The refusal for a public principal that its grants do not authorise. No
narrower grant can help a request without a valid credential, so the refusal
is a 401. It reports an invalid token when the request presented a
credential that failed verification.
*/
export function publicPrincipalRefusal(
	principal: PublicPrincipal
): UnauthenticatedError {
	return principal.credential === 'refused'
		? new InvalidAccessTokenError()
		: new UnauthenticatedError();
}

/**
Returns `principal` when a credential authenticated it, and throws
{@link publicPrincipalRefusal} for the public principal.
*/
export function requireAuthenticated<
	Claims extends AccessTokenClaims,
	Key extends AccessKeyAuthority
>(principal: Principal<Claims, Key>): AuthenticatedPrincipal<Claims, Key> {
	if (principal.kind === 'public') {
		throw publicPrincipalRefusal(principal);
	}

	return principal;
}

export function principalGrants(principal: AnyPrincipal): AuthorizationDetails {
	switch (principal.kind) {
		case 'access-token': {
			return principal.claims.grants;
		}
		case 'access-key': {
			return principal.key.grants;
		}
		case 'public': {
			return [];
		}
	}
}

/**
The instant at which a principal stops being valid, or undefined for an
access key without an expiry.
*/
export function principalExpiresAt(
	principal: AnyAuthenticatedPrincipal
): Date | undefined {
	return principal.kind === 'access-token'
		? principal.claims.expiresAt
		: principal.key.expiresAt;
}

/**
How long work that one request authorises may rely on the principal without
checking it again, such as a commit session or a staging credential. A token
is valid until it expires. A key is checked again after at most the longest
access-token lifetime, so deleting it takes effect within the same time as
revoking a session does.
*/
export function principalAuthorityHorizon(
	principal: AnyAuthenticatedPrincipal,
	now: Date
): Date {
	if (principal.kind === 'access-token') {
		return principal.claims.expiresAt;
	}

	const recheckAt = new Date(now.getTime() + writeJwtTtlSeconds * 1000);
	const { expiresAt } = principal.key;

	return expiresAt !== undefined && expiresAt < recheckAt
		? expiresAt
		: recheckAt;
}
