import { type TenantId } from '@cupboard/nix-store/scalars';
import { cacheContentReadAuthority } from '@cupboard/protocol/contract';

import { type AccessTokenClaims } from '../auth/auth.ts';
import { type PresentedCredential } from '../auth/credential.ts';
import {
	type AccessKeyAuthority,
	type AuthenticatedPrincipal,
	type Principal,
	tokenPrincipal
} from '../auth/principal.ts';
import { boundedSubrequest, unboundedCapMs } from '../do/deadline.ts';
import { InvalidAccessTokenError } from '../errors.ts';
import { AccessKeyReadCache } from '../read/access-key-read-cache.ts';
import { publicReadGrants } from '../read/cache-read-grants.ts';
import { guardRead, type ReadDecision, type ReadScope } from '../read/read.ts';

import { tenantServer } from './durable-object.ts';

const accessKeyReads = new AccessKeyReadCache();

/**
The principal of a read on the control Worker. The Worker keeps only the
authority of an access key that the tenant object has verified.
*/
export type ReadPrincipal = Principal<AccessTokenClaims, AccessKeyAuthority>;

type ReadAuthenticatedPrincipal = AuthenticatedPrincipal<
	AccessTokenClaims,
	AccessKeyAuthority
>;

/**
Returns a function that verifies a credential presented to a read of
`tenant`. The tenant object verifies every access token, and every access
key that this isolate's key cache does not have.
*/
export function readCredentialVerifier(
	env: Env,
	tenant: TenantId
): (credential: PresentedCredential) => Promise<ReadAuthenticatedPrincipal> {
	return async (credential) => {
		const principal = await boundedSubrequest(
			() => verifiedPrincipal(env, tenant, credential),
			'tenant.verifyReadCredential',
			unboundedCapMs
		);

		if (principal === undefined) {
			throw new InvalidAccessTokenError();
		}

		return principal;
	};
}

async function verifiedPrincipal(
	env: Env,
	tenant: TenantId,
	credential: PresentedCredential
): Promise<ReadAuthenticatedPrincipal | undefined> {
	if (credential.kind === 'access-token') {
		const claims = await tenantServer(env, tenant).verifyAccessToken(
			credential.token
		);

		return claims === undefined ? undefined : tokenPrincipal(claims);
	}

	const key = await accessKeyReads.authorityFor(
		tenant,
		credential.secret,
		(presented) => tenantServer(env, tenant).verifyAccessKey(presented)
	);

	return key === undefined ? undefined : { kind: 'access-key', key };
}

/**
Authorises a Nix read of the cache that `scope` selects. A public cache
serves the read without verifying the request's credential.
*/
export function guardCacheRead(
	env: Env,
	tenant: TenantId,
	request: Request,
	scope: ReadScope,
	isAbsent: boolean
): Promise<ReadDecision<ReadAuthenticatedPrincipal>> {
	return guardRead(
		request,
		readCredentialVerifier(env, tenant),
		cacheContentReadAuthority,
		{
			pathCache: { scope: scope.scope, isAbsent },
			publicGrants: () => publicReadGrants(scope)
		}
	);
}
