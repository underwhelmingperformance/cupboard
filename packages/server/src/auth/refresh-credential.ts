import {
	bytesToBase64Url,
	bytesToHex,
	hexToBytes
} from '@cupboard/nix-store/encoding';
import { type TenantId, tenantIdSchema } from '@cupboard/nix-store/scalars';
import { grantsWithoutRetiredOperationsSchema } from '@cupboard/protocol/grants';
import { type VerifiedOidcClaims } from '@cupboard/protocol/oidc-trust-match';
import { isoTimestampSchema } from '@cupboard/protocol/scalars';
import { z } from 'zod';

import { type PushIdSigningKey } from '../blob/push-id.ts';
import { isConstantTimeEqual, sha256Hex } from '../crypto/crypto.ts';
import { RefreshCredentialSizeLimitError } from '../errors.ts';

import {
	oidcPolicyIdentitySchema,
	verifiedPolicyIdentity
} from './oidc-identity.ts';
import {
	base64UrlToBytes,
	decryptOrUndefined,
	deriveSealingKey
} from './sealing.ts';

export const refreshCredentialMaxBytes = 64 * 1024;

const authorityClaimsShape = {
	familyId: z.uuid(),
	memberId: z.uuid(),
	generation: z.number().int().nonnegative(),
	expiresAt: z.iso.datetime().pipe(isoTimestampSchema),
	identity: oidcPolicyIdentitySchema,
	grants: grantsWithoutRetiredOperationsSchema.refine(
		(grants) => grants.length > 0
	)
};

const tenantAuthoritySchema = z.strictObject({
	purpose: z.literal('cupboard-refresh'),
	version: z.union([z.literal(1), z.literal(2)]),
	tenant: tenantIdSchema,
	...authorityClaimsShape
});

const controlAuthoritySchema = z.strictObject({
	purpose: z.literal('cupboard-control-refresh'),
	version: z.literal(2),
	...authorityClaimsShape
});

/**
The claims that every refresh credential seals, whichever authority issued it.
*/
export type RefreshAuthorityClaims = Omit<
	z.output<typeof controlAuthoritySchema>,
	'purpose' | 'version'
>;
export type RefreshAuthority =
	| z.output<typeof tenantAuthoritySchema>
	| z.output<typeof controlAuthoritySchema>;
type RefreshCredentialVersion = RefreshAuthority['version'];

const credentialPattern =
	/^(?<id>[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})\.(?<secret>[\da-f]{64})\.(?<authority>[\w-]+(?:\.[\w-]+)?)$/u;

export type AuthenticatedRefreshAuthority = Omit<
	RefreshAuthority,
	'identity'
> & {
	readonly identity: VerifiedOidcClaims;
};

/**
The control plane derives its keys from `CONTROL_KEY_WRAP_SECRET`, which the
tenant Worker never has.
*/
export type RefreshKeyContext =
	| {
			readonly kind: 'tenant';
			readonly signingKey: PushIdSigningKey;
			readonly tenant: TenantId;
	  }
	| { readonly kind: 'control'; readonly wrappingSecret: string };

/**
A bounded opaque credential whose complete value is authenticated by member
state. Version 2 seals the authority with AES-GCM, so a client cannot read
the identity or the grants. Version 1 contains the authority as readable
JSON. The server still accepts version 1 but issues only version 2.
*/
export class RefreshCredential {
	static async issue(
		authority: RefreshAuthorityClaims,
		context: RefreshKeyContext
	): Promise<RefreshCredential> {
		const validated = boundAuthority(authority, context);
		const json = JSON.stringify(validated);

		if (json.length > refreshCredentialMaxBytes) {
			throw new RefreshCredentialSizeLimitError();
		}

		const secret = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
		const iv = crypto.getRandomValues(new Uint8Array(12));
		const key = await refreshAuthorityKey(context, validated.memberId, secret);
		const ciphertext = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv },
			key,
			new TextEncoder().encode(json)
		);
		const sealed = `${bytesToBase64Url(iv)}.${bytesToBase64Url(new Uint8Array(ciphertext))}`;
		const value = `${validated.memberId}.${secret}.${sealed}`;

		if (value.length > refreshCredentialMaxBytes) {
			throw new RefreshCredentialSizeLimitError();
		}

		return new RefreshCredential(value, validated.memberId, secret, 2, sealed);
	}

	static parse(value: string): RefreshCredential | undefined {
		if (value.length > refreshCredentialMaxBytes) {
			return undefined;
		}

		const match = credentialPattern.exec(value);
		const { id, secret, authority } = match?.groups ?? {};

		if (id === undefined || secret === undefined || authority === undefined) {
			return undefined;
		}

		const version = authority.includes('.') ? 2 : 1;

		return new RefreshCredential(value, id, secret, version, authority);
	}
	readonly #version: RefreshCredentialVersion;
	readonly #encodedAuthority: string;
	public readonly value: string;
	public readonly id: string;
	public readonly secret: string;

	private constructor(
		value: string,
		id: string,
		secret: string,
		version: RefreshCredentialVersion,
		encodedAuthority: string
	) {
		this.value = value;
		this.id = id;
		this.secret = secret;
		this.#version = version;
		this.#encodedAuthority = encodedAuthority;
	}

	private async authorityBytes(
		context: RefreshKeyContext
	): Promise<Uint8Array | undefined> {
		if (this.#version === 1) {
			return base64UrlToBytes(this.#encodedAuthority);
		}

		const [iv, ciphertext] = this.#encodedAuthority
			.split('.', 2)
			.map((segment) => base64UrlToBytes(segment));

		if (iv === undefined || ciphertext === undefined) {
			return undefined;
		}

		const key = await refreshAuthorityKey(context, this.id, this.secret);

		return decryptOrUndefined(key, iv, ciphertext);
	}

	async authenticate(
		credentialHash: string,
		context: RefreshKeyContext
	): Promise<AuthenticatedRefreshAuthority | undefined> {
		if (
			!(await isConstantTimeEqual(
				credentialHash,
				await sha256Hex(this.value),
				64
			))
		) {
			return undefined;
		}

		const bytes = await this.authorityBytes(context);

		if (bytes === undefined) {
			return undefined;
		}

		let authority: unknown;

		try {
			const json = new TextDecoder('utf-8', {
				fatal: true,
				ignoreBOM: true
			}).decode(bytes);
			authority = JSON.parse(json);
		} catch {
			return undefined;
		}

		const parsed = parseBoundAuthority(authority, context);

		if (parsed?.version !== this.#version || parsed.memberId !== this.id) {
			return undefined;
		}

		return {
			...parsed,
			identity: verifiedPolicyIdentity(parsed.identity)
		};
	}
}

function boundAuthority(
	authority: RefreshAuthorityClaims,
	context: RefreshKeyContext
): RefreshAuthority {
	const claims = {
		familyId: authority.familyId,
		memberId: authority.memberId,
		generation: authority.generation,
		expiresAt: authority.expiresAt,
		identity: authority.identity,
		grants: authority.grants
	};

	if (context.kind === 'control') {
		return controlAuthoritySchema.parse({
			purpose: 'cupboard-control-refresh',
			version: 2,
			...claims
		});
	}

	return tenantAuthoritySchema.parse({
		purpose: 'cupboard-refresh',
		version: 2,
		tenant: context.tenant,
		...claims
	});
}

function parseBoundAuthority(
	value: unknown,
	context: RefreshKeyContext
): RefreshAuthority | undefined {
	if (context.kind === 'control') {
		return controlAuthoritySchema.safeParse(value).data;
	}

	const parsed = tenantAuthoritySchema.safeParse(value);

	return parsed.data?.tenant === context.tenant ? parsed.data : undefined;
}

function deriveRefreshKey(
	context: RefreshKeyContext,
	salt: string,
	info: readonly string[]
): Promise<CryptoKey> {
	return deriveSealingKey(
		context.kind === 'tenant' ? context.signingKey : context.wrappingSecret,
		salt,
		info
	);
}

function refreshAuthorityKey(
	context: RefreshKeyContext,
	memberId: string,
	secret: string
): Promise<CryptoKey> {
	return deriveRefreshKey(
		context,
		secret,
		context.kind === 'tenant'
			? ['cupboard/refresh-authority/v1', context.tenant, memberId]
			: ['cupboard/control-refresh-authority/v1', memberId]
	);
}

function refreshEnvelopeKey(
	context: RefreshKeyContext,
	presented: RefreshCredential,
	successorId: string
): Promise<CryptoKey> {
	return deriveRefreshKey(
		context,
		presented.secret,
		context.kind === 'tenant'
			? [
					'cupboard/refresh-envelope/v3',
					context.tenant,
					presented.id,
					successorId
				]
			: ['cupboard/control-refresh-envelope/v1', presented.id, successorId]
	);
}

/**
Encrypts a successor credential for the spent member that it replaces. A
retry that presents the spent credential within the grace window can then
recover the successor.
*/
export async function sealRefreshSuccessor(
	context: RefreshKeyContext,
	presented: RefreshCredential,
	successor: RefreshCredential
): Promise<string> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const key = await refreshEnvelopeKey(context, presented, successor.id);
	const ciphertext = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv },
		key,
		new TextEncoder().encode(successor.value)
	);

	return `${bytesToHex(iv)}.${bytesToHex(new Uint8Array(ciphertext))}`;
}

/**
Decrypts a successor envelope with the spent credential that sealed it.
Returns undefined for a missing, malformed or unauthenticated envelope.
*/
export async function openRefreshSuccessor(
	context: RefreshKeyContext,
	presented: RefreshCredential,
	successorId: string,
	envelope: string | undefined
): Promise<string | undefined> {
	if (envelope === undefined) {
		return undefined;
	}

	const [ivHex, ciphertextHex, extra] = envelope.split('.', 3);

	if (
		ivHex === undefined ||
		ciphertextHex === undefined ||
		extra !== undefined ||
		!/^[\da-f]{24}$/iu.test(ivHex) ||
		ciphertextHex.length > (refreshCredentialMaxBytes + 16) * 2 ||
		!/^(?:[\da-f]{2}){17,}$/u.test(ciphertextHex)
	) {
		return undefined;
	}

	const key = await refreshEnvelopeKey(context, presented, successorId);
	const secret = await decryptOrUndefined(
		key,
		hexToBytes(ivHex),
		hexToBytes(ciphertextHex)
	);

	return secret === undefined ? undefined : new TextDecoder().decode(secret);
}
