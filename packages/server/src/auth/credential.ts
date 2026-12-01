import { accessKeySecretPrefix } from '@cupboard/protocol/access-keys';
import { readTokenPasswordPrefix } from '@cupboard/protocol/read-access';
import {
	parseAuthenticationHeader,
	parseBasicAuthHeader
} from '@cupboard/shared/http';

import { AmbiguousAuthorizationError } from '../errors.ts';

/**
The credential that a request presents, before verification. A secret with
the access-key prefix is an access key; verification refuses one that is not
well formed.
*/
export type PresentedCredential =
	| { readonly kind: 'access-token'; readonly token: string }
	| { readonly kind: 'access-key'; readonly secret: string };

/**
Reads the credential from `Authorization: Bearer`, or from the password of
`Authorization: Basic`, whose username is ignored. A Basic password is a
credential only when it is an access key or starts with the read-token
prefix. For any other password the function returns `undefined`, and the
request is anonymous.

Throws {@link AmbiguousAuthorizationError} for a request with more than one
`Authorization` header.
*/
export function presentedCredential(
	request: Request
): PresentedCredential | undefined {
	const authorization = request.headers.get('authorization') ?? undefined;

	if (authorization?.includes(',') === true) {
		throw new AmbiguousAuthorizationError();
	}

	const bearer = parseAuthenticationHeader(authorization, 'Bearer');

	if (bearer !== undefined) {
		return bearer.startsWith(accessKeySecretPrefix)
			? { kind: 'access-key', secret: bearer }
			: { kind: 'access-token', token: bearer };
	}

	const parsed = parseBasicAuthHeader(authorization);

	if (!parsed.ok) {
		return undefined;
	}

	const { password } = parsed.credential;

	if (password.startsWith(accessKeySecretPrefix)) {
		return { kind: 'access-key', secret: password };
	}

	return password.startsWith(readTokenPasswordPrefix)
		? {
				kind: 'access-token',
				token: password.slice(readTokenPasswordPrefix.length)
			}
		: undefined;
}
