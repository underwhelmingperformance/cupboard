import { isConstantTimeEqual } from '../crypto/crypto.ts';

import { hmacSha256Hex } from './webhook-keys.ts';

const signaturePattern = /^sha256=([0-9a-f]{64})$/u;
const signatureHexLength = 64;

/**
Returns the hexadecimal digest of an `X-Hub-Signature-256` header, or
undefined unless the header is exactly `sha256=` followed by 64 lowercase
hexadecimal digits.
*/
export function signatureDigest(
	header: string | undefined
): string | undefined {
	return header === undefined ? undefined : signaturePattern.exec(header)?.[1];
}

/**
Whether `digest` is the HMAC-SHA256 of the exact body bytes keyed with
`secret`, compared in constant time.
*/
export async function isGithubSignatureValid(
	secret: string,
	body: Uint8Array,
	digest: string
): Promise<boolean> {
	const expected = await hmacSha256Hex(secret, body);

	return isConstantTimeEqual(expected, digest, signatureHexLength);
}
