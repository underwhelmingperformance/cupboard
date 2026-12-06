import type { StorePathString } from './scalars.ts';

export abstract class ProtocolError extends Error {}

export class MalformedNarInfoLineError extends ProtocolError {
	public readonly line: string;
	constructor(line: string) {
		super(`Malformed narinfo line: ${line}`);
		this.line = line;
		this.name = 'MalformedNarInfoLineError';
	}
}

export class CorruptNarInfoError extends ProtocolError {
	public readonly storePath: StorePathString;
	constructor(storePath: StorePathString) {
		super(`The narinfo served for ${storePath} is missing required fields`);
		this.storePath = storePath;
		this.name = 'CorruptNarInfoError';
	}
}

export class MismatchedNarInfoPathError extends ProtocolError {
	public readonly storePath: StorePathString;
	constructor(storePath: StorePathString) {
		super(`The narinfo served does not describe ${storePath}`);
		this.storePath = storePath;
		this.name = 'MismatchedNarInfoPathError';
	}
}

export class InvalidStorePathError extends ProtocolError {
	public readonly storePath: string;
	constructor(storePath: string) {
		super(`Invalid store path: ${storePath}`);
		this.storePath = storePath;
		this.name = 'InvalidStorePathError';
	}
}

export class InvalidNixSha256HashError extends ProtocolError {
	public readonly value: string;
	constructor(value: string) {
		super(`Invalid Nix SHA-256 hash: ${value}`);
		this.value = value;
		this.name = 'InvalidNixSha256HashError';
	}
}

export class InvalidSha256DigestLengthError extends ProtocolError {
	public readonly length: number;
	constructor(length: number) {
		super(`Invalid SHA-256 digest length: ${String(length)}`);
		this.length = length;
		this.name = 'InvalidSha256DigestLengthError';
	}
}

// A cache or view name that cannot form a whole URL path segment: the empty
// string, `.` or `..` would collapse or climb the path rather than address a
// child of the cache base.
export class InvalidCacheUrlSegmentError extends ProtocolError {
	public readonly segment: string;
	constructor(segment: string) {
		super(`Invalid cache URL segment: ${segment}`);
		this.segment = segment;
		this.name = 'InvalidCacheUrlSegmentError';
	}
}

// A base URL with credentials, a query or a fragment. The URL builders use only
// the origin and path, so accepting these components would silently discard or
// misdirect them.
export class InvalidCacheUrlBaseError extends ProtocolError {
	constructor() {
		super('Cache base URL must contain only an origin and path');
		this.name = 'InvalidCacheUrlBaseError';
	}
}

// Requests to a tenant cache URL can contain tokens and access keys, so
// plain HTTP is accepted only for a loopback host.
export class InsecureCacheUrlError extends ProtocolError {
	public readonly url: string;
	constructor(url: string) {
		super(
			'Tenant cache URL must use https://, or http:// with localhost, 127.0.0.1 or [::1]'
		);
		this.url = url;
		this.name = 'InsecureCacheUrlError';
	}
}

export class InvalidTenantCacheUrlError extends ProtocolError {
	public readonly url: string;
	constructor(url: string, options?: { readonly cause?: unknown }) {
		super(
			'Tenant cache URL must end with /t/<tenant> or /t/<tenant>/cache/<name>',
			options
		);
		this.url = url;
		this.name = 'InvalidTenantCacheUrlError';
	}
}

// A rendered Nix public key that is not `<name>:<base64>`. Both halves are
// required: the name identifies the signer, and the decoded material contains
// the public key used for verification.
export class InvalidNixPublicKeyError extends ProtocolError {
	public readonly value: string;
	constructor(value: string) {
		super(`Invalid Nix public key: ${value}`);
		this.value = value;
		this.name = 'InvalidNixPublicKeyError';
	}
}

export class InvalidNixPublicKeySetError extends ProtocolError {
	public readonly detail: string;
	constructor(detail: string) {
		super(`Invalid Nix public key set: ${detail}`);
		this.detail = detail;
		this.name = 'InvalidNixPublicKeySetError';
	}
}

// A narinfo signature that is not `<name>:<base64>`. Both halves are required:
// the name selects the key the signature is checked against, and the material
// is the detached signature itself.
export class InvalidNixSignatureError extends ProtocolError {
	public readonly value: string;
	constructor(value: string) {
		super(`Invalid Nix signature: ${value}`);
		this.value = value;
		this.name = 'InvalidNixSignatureError';
	}
}

// A netrc credential carrying a control character, which no quoting can encode
// into a single netrc token.
export class NetrcControlCharacterError extends ProtocolError {
	constructor() {
		super('Netrc credentials must not contain control characters');
		this.name = 'NetrcControlCharacterError';
	}
}

// A nix-cache-info document missing or mis-typing one of its fields. `field`
// names the first field that failed, so a consumer that must not guess a
// default, such as one comparing priorities, can report which field was wrong.
export class CacheInfoParseError extends ProtocolError {
	public readonly field: string;
	constructor(field: string) {
		super(`Invalid nix-cache-info: ${field}`);
		this.field = field;
		this.name = 'CacheInfoParseError';
	}
}

// A derivation whose ATerm cannot be read. `reason` names what was wrong at
// the point the read stopped, so a caller can tell a term in an unsupported
// shape from bytes that are not a derivation at all.
export class MalformedDerivationError extends ProtocolError {
	public readonly reason: string;
	constructor(reason: string) {
		super(`Malformed derivation: ${reason}`);
		this.reason = reason;
		this.name = 'MalformedDerivationError';
	}
}

// Raised when a zstd stream cannot be decoded because its bytes are not a valid
// frame, distinct from an error reading the underlying source. The server treats
// this as a definitive verification failure (the bytes can never decode to the
// claimed hash), not a transient fault to retry.
export class ZstdDecodeError extends Error {
	constructor(options?: { readonly cause?: unknown }) {
		super('Failed to decode zstd stream', options);
		this.name = 'ZstdDecodeError';
	}
}
