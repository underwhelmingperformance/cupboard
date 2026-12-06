import { createHash } from 'node:crypto';
import { readFile as nodeReadFile } from 'node:fs/promises';

import { cacheUrl, publicKeyUrl } from '@cupboard/nix-store/cache-url';
import { NixSha256Hash } from '@cupboard/nix-store/hash';
import { NarInfo } from '@cupboard/nix-store/narinfo';
import {
	NixPublicKey,
	parsePublishedNixPublicKeys
} from '@cupboard/nix-store/public-key';
import { type CacheScope } from '@cupboard/nix-store/scalars';
import { NixSignature } from '@cupboard/nix-store/signature';
import { canonicalHref } from '@cupboard/nix-store/url';
import { type AccessKeySecret } from '@cupboard/protocol/access-keys';
import { attestationListSchema } from '@cupboard/protocol/attestations';
import { discardResponseBody } from '@cupboard/shared/cleanup';
import { basicAuthHeader } from '@cupboard/shared/http';
import { keepAliveFetch } from '@cupboard/shared/keep-alive-fetch';
import {
	readResponseBytes,
	readResponseJson,
	readResponseText,
	RemoteBodyTooLargeError
} from '@cupboard/shared/response-body';
import {
	type AttestationPolicyOptions,
	type BundleVerifyOptions,
	bundleVerifyOptions,
	identityPolicy,
	resultFor,
	type VerifiedBundle,
	type VerifiedIdentityPolicy,
	verifyBundle,
	type VerifyResult
} from '@cupboard/shared/sigstore';

import { basicCredentialForAccessKey } from '../access-key-options.ts';
import { cacheReadFetcher, resilientFetcher } from '../client/transport.ts';
import { CliUsageError } from '../errors.ts';

export interface LocalAttestationVerifyOptions extends AttestationPolicyOptions {
	readonly bundles: readonly string[];
	readonly narHash: string;
}

export interface RemoteAttestationVerifyOptions extends AttestationPolicyOptions {
	readonly url: URL;
	readonly storePathHash: string;
	readonly cache: CacheScope;
	readonly bundleDigest?: string;
	readonly accessKey?: AccessKeySecret;
	readonly trustedPublicKey?: string;
	readonly trustCachePubkey?: boolean;
	readonly signal?: AbortSignal;
}

export interface AttestationVerifyDependencies {
	readonly readFile?: (path: string) => Promise<Uint8Array>;
	readonly fetch?: typeof fetch;
	readonly verify?: (
		bundle: Uint8Array,
		policy: VerifiedIdentityPolicy,
		options: BundleVerifyOptions
	) => Promise<VerifiedBundle>;
}

export class RemoteNarInfoStorePathMismatchError extends Error {
	public readonly expectedStorePathHash: string;
	public readonly actualStorePathHash: string;
	public readonly storePath: string;
	constructor(
		expectedStorePathHash: string,
		actualStorePathHash: string,
		storePath: string
	) {
		super('Remote narinfo store path does not match the requested hash');
		this.expectedStorePathHash = expectedStorePathHash;
		this.actualStorePathHash = actualStorePathHash;
		this.storePath = storePath;
		this.name = 'RemoteNarInfoStorePathMismatchError';
	}
}

export class RemoteAttestationTrustModeError extends CliUsageError {
	constructor(detail: string) {
		super(detail);
		this.name = 'RemoteAttestationTrustModeError';
	}
}

function validateRemoteTrustOptions(
	options: RemoteAttestationVerifyOptions
): void {
	if (options.trustedPublicKey !== undefined && options.trustCachePubkey) {
		throw new RemoteAttestationTrustModeError(
			'Pass only one of --trusted-public-key or --trust-cache-pubkey'
		);
	}

	if (options.trustedPublicKey === undefined && !options.trustCachePubkey) {
		throw new RemoteAttestationTrustModeError(
			'Remote verification requires --trusted-public-key or --trust-cache-pubkey'
		);
	}
}

export class RemoteAttestationBundleSizeMismatchError extends Error {
	public readonly digest: string;
	public readonly expectedBytes: number;
	public readonly actualBytes: number;
	constructor(digest: string, expectedBytes: number, actualBytes: number) {
		super('Remote attestation bundle size does not match its descriptor');
		this.digest = digest;
		this.expectedBytes = expectedBytes;
		this.actualBytes = actualBytes;
		this.name = 'RemoteAttestationBundleSizeMismatchError';
	}
}

export class RemoteAttestationBundleDigestMismatchError extends Error {
	public readonly expectedDigest: string;
	public readonly actualDigest: string;
	constructor(expectedDigest: string, actualDigest: string) {
		super('Remote attestation bundle digest does not match its descriptor');
		this.expectedDigest = expectedDigest;
		this.actualDigest = actualDigest;
		this.name = 'RemoteAttestationBundleDigestMismatchError';
	}
}

const maximumRemoteNarInfoBytes = 1024 * 1024;
const maximumRemoteAttestationListBytes = 16 * 1024 * 1024;
const maximumRemoteAttestationBundleBytes = 1024 * 1024;
const maximumRemotePublicKeyBytes = 64 * 1024;

export async function verifyLocalAttestations(
	options: LocalAttestationVerifyOptions,
	dependencies: AttestationVerifyDependencies = {}
): Promise<readonly VerifyResult[]> {
	const policy = identityPolicy(options);
	const expectedSubject = NixSha256Hash.parse(options.narHash).digestHex();
	const read = dependencies.readFile ?? nodeReadFile;
	const verify = dependencies.verify ?? verifyBundle;
	const results: VerifyResult[] = [];

	for (const bundlePath of options.bundles) {
		const verified = await verify(
			await read(bundlePath),
			policy,
			bundleVerifyOptions(options)
		);
		results.push(
			resultFor(bundlePath, verified, expectedSubject, options.predicateType)
		);
	}

	return results;
}

export async function verifyRemoteAttestations(
	options: RemoteAttestationVerifyOptions,
	dependencies: AttestationVerifyDependencies = {}
): Promise<readonly VerifyResult[]> {
	const policy = identityPolicy(options);
	validateRemoteTrustOptions(options);
	const fetcher =
		dependencies.fetch ??
		resilientFetcher('replay-safe', keepAliveFetch, options.url.origin);
	const readFetcher = cacheReadFetcher(options.url, {
		fetcher: dependencies.fetch,
		trustedOrigin: options.url.origin
	});
	const base = canonicalHref(cacheUrl(options.url, options.cache));
	const readHeaders = readAuthHeaders(options);
	const narInfo = await fetchNarInfo(
		readFetcher,
		`${base}/${options.storePathHash}.narinfo`,
		readHeaders,
		options.signal
	);
	const publicKeys = await remoteTrustKeys(options, fetcher);

	if (!(await isNarInfoSignatureValid(narInfo, publicKeys))) {
		throw new Error('Remote narinfo signature did not verify');
	}

	const actualStorePathHash = narInfo.storePath.hash;

	if (actualStorePathHash !== options.storePathHash) {
		throw new RemoteNarInfoStorePathMismatchError(
			options.storePathHash,
			actualStorePathHash,
			narInfo.storePath.value
		);
	}

	const expectedSubject = narInfo.narHash.digestHex();
	const descriptors = await fetchAttestationList(
		readFetcher,
		`${base}/attestations/${options.storePathHash}`,
		readHeaders,
		options.signal
	);
	const predicateDescriptors = descriptors.filter(
		(item) => item.predicateType === options.predicateType
	);
	const selected =
		options.bundleDigest === undefined
			? predicateDescriptors
			: predicateDescriptors.filter(
					(item) => item.digest === options.bundleDigest
				);

	if (selected.length === 0) {
		throw new Error('No matching attestation bundle was found');
	}

	if (options.bundleDigest === undefined && selected.length > 1) {
		throw new Error('Multiple attestations found; pass --bundle-digest');
	}

	const verify = dependencies.verify ?? verifyBundle;

	return Promise.all(
		selected.map(async (descriptor) => {
			if (descriptor.size > maximumRemoteAttestationBundleBytes) {
				throw new RemoteBodyTooLargeError(
					`attestation bundle ${descriptor.digest}`,
					maximumRemoteAttestationBundleBytes,
					descriptor.size
				);
			}

			const bundleUrl = `${base}/attestation-bundles/${descriptor.digest}`;
			const response = await readFetcher(bundleUrl, {
				headers: readHeaders,
				signal: options.signal
			});

			if (!response.ok) {
				await discardResponseBody(response);
				throw new Error(
					`Could not fetch attestation bundle ${descriptor.digest}`
				);
			}
			const bundle = await readResponseBytes(response, {
				description: `attestation bundle ${descriptor.digest}`,
				maximumBytes: maximumRemoteAttestationBundleBytes,
				...(options.signal !== undefined && { signal: options.signal })
			});

			if (bundle.byteLength !== descriptor.size) {
				throw new RemoteAttestationBundleSizeMismatchError(
					descriptor.digest,
					descriptor.size,
					bundle.byteLength
				);
			}

			const actualDigest = createHash('sha256').update(bundle).digest('hex');

			if (actualDigest !== descriptor.digest) {
				throw new RemoteAttestationBundleDigestMismatchError(
					descriptor.digest,
					actualDigest
				);
			}

			const verified = await verify(
				bundle,
				policy,
				bundleVerifyOptions(options)
			);

			return resultFor(
				descriptor.digest,
				verified,
				expectedSubject,
				options.predicateType
			);
		})
	);
}

async function fetchNarInfo(
	fetcher: typeof fetch,
	url: string,
	headers: Headers,
	signal: AbortSignal | undefined
): Promise<NarInfo> {
	const response = await fetcher(url, { headers, signal });

	if (!response.ok) {
		await discardResponseBody(response);
		throw new Error('Could not fetch remote narinfo');
	}

	return NarInfo.parse(
		await readResponseText(response, {
			description: 'remote narinfo',
			maximumBytes: maximumRemoteNarInfoBytes,
			ignoreBOM: true,
			...(signal !== undefined && { signal })
		})
	);
}

async function fetchAttestationList(
	fetcher: typeof fetch,
	url: string,
	headers: Headers,
	signal: AbortSignal | undefined
) {
	const response = await fetcher(url, { headers, signal });

	if (!response.ok) {
		await discardResponseBody(response);
		throw new Error('Could not fetch remote attestation list');
	}

	return attestationListSchema.parse(
		await readResponseJson(response, {
			description: 'remote attestation list',
			maximumBytes: maximumRemoteAttestationListBytes,
			...(signal !== undefined && { signal })
		})
	).attestations;
}

async function remoteTrustKeys(
	options: RemoteAttestationVerifyOptions,
	fetcher: typeof fetch
): Promise<readonly string[]> {
	if (options.trustedPublicKey !== undefined) {
		return trustedPublicKeys(options.trustedPublicKey);
	}

	const response = await fetcher(publicKeyUrl(options.url), {
		signal: options.signal
	});

	if (!response.ok) {
		await discardResponseBody(response);
		throw new Error('Could not fetch cache public key');
	}

	return trustedPublicKeys(
		await readResponseText(response, {
			description: 'cache public key',
			maximumBytes: maximumRemotePublicKeyBytes,
			...(options.signal !== undefined && { signal: options.signal })
		})
	);
}

function trustedPublicKeys(source: string): readonly string[] {
	return parsePublishedNixPublicKeys(source).map((key) => key.value);
}

function readAuthHeaders(options: RemoteAttestationVerifyOptions): Headers {
	const headers = new Headers();

	if (options.accessKey !== undefined) {
		headers.set(
			'authorization',
			basicAuthHeader(basicCredentialForAccessKey(options.accessKey))
				.authorization
		);
	}

	return headers;
}

async function isNarInfoSignatureValid(
	narInfo: NarInfo,
	publicKeys: readonly string[]
): Promise<boolean> {
	const signatures = NixSignature.parseAll(narInfo.sigs);

	if (signatures.length === 0) {
		return false;
	}

	const encoder = new TextEncoder();
	const fingerprint = encoder.encode(narInfo.fingerprint());

	for (const publicKey of publicKeys) {
		const key = new NixPublicKey(publicKey);
		// Nix selects a verification key by the name claimed in the signature.
		// Verify only signatures whose claimed name matches this public key.
		const claimed = signatures.filter(
			(signature) => signature.name === key.name
		);

		if (claimed.length === 0) {
			continue;
		}

		const imported = await crypto.subtle.importKey(
			'raw',
			toArrayBuffer(key.bytes),
			'Ed25519',
			false,
			['verify']
		);

		for (const signature of claimed) {
			const isVerified = await crypto.subtle.verify(
				'Ed25519',
				imported,
				toArrayBuffer(signature.bytes),
				fingerprint
			);

			if (isVerified) {
				return true;
			}
		}
	}

	return false;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	return bytes.buffer.slice(
		bytes.byteOffset,
		bytes.byteOffset + bytes.byteLength
	) as ArrayBuffer;
}
