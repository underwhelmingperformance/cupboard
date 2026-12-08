/**
GitHub Actions run the bundled actions on Node 24 (every action's
`action.yml` sets `using: node24`), which predates the `Uint8Array` base64
methods that Node 26 added. The shared base64 helpers and the direct
calls in the action bundles use those methods, so on Node 24 a
signature or key parse fails because the methods do not exist. Install
manual implementations when the runtime does not provide them; a
runtime that has the native methods keeps them.

The implementations follow the native default (`lastChunkHandling:
'loose'`): a missing final-chunk padding is tolerated, while a
character outside the alphabet or a malformed final chunk throws a
`SyntaxError`, as the native methods do. No `Buffer`, `atob` or `btoa`
is used here, so the `unicorn/prefer-uint8array-base64` rule stays
quiet when this is linted on a runtime that has the native methods.
*/
const base64Alphabet =
	'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const base64UrlAlphabet =
	'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

type Base64Alphabet = 'base64' | 'base64url';
type Base64LastChunkHandling = 'loose' | 'strict' | 'stop-before-partial';

function alphabetFor(alphabet: Base64Alphabet | undefined): string {
	return alphabet === 'base64url' ? base64UrlAlphabet : base64Alphabet;
}

export function encodeBase64Fallback(
	bytes: Uint8Array,
	options?: { alphabet?: Base64Alphabet; omitPadding?: boolean }
): string {
	const alphabet = alphabetFor(options?.alphabet);
	let encoded = '';
	for (let index = 0; index < bytes.length; index += 3) {
		const first = bytes[index] ?? 0;
		const second = bytes[index + 1];
		const third = bytes[index + 2];
		encoded += alphabet.charAt(first >> 2);
		encoded += alphabet.charAt(((first & 0x03) << 4) | ((second ?? 0) >> 4));
		encoded +=
			second === undefined
				? '='
				: alphabet.charAt(((second & 0x0f) << 2) | ((third ?? 0) >> 6));
		encoded += third === undefined ? '=' : alphabet.charAt(third & 0x3f);
	}
	if (options?.omitPadding === true) {
		return stripBase64Padding(encoded);
	}
	return encoded;
}

export function decodeBase64Fallback(
	value: string,
	options?: {
		alphabet?: Base64Alphabet;
		lastChunkHandling?: Base64LastChunkHandling;
	}
): Uint8Array<ArrayBuffer> {
	const alphabet = alphabetFor(options?.alphabet);
	const lastChunkHandling = options?.lastChunkHandling ?? 'loose';
	if (!isDecodableBase64(value, alphabet, lastChunkHandling)) {
		throw new SyntaxError('Invalid base64 string');
	}
	const data = stripBase64Padding(value);
	const quartets = Math.floor(data.length / 4) * 4;
	const bytes = new Uint8Array(
		Math.floor(
			((lastChunkHandling === 'stop-before-partial' ? quartets : data.length) *
				3) /
				4
		)
	);
	let offset = 0;
	for (let index = 0; index < quartets; index += 4) {
		const first = alphabet.indexOf(data.charAt(index));
		const second = alphabet.indexOf(data.charAt(index + 1));
		const third = alphabet.indexOf(data.charAt(index + 2));
		const fourth = alphabet.indexOf(data.charAt(index + 3));
		bytes[offset] = (first << 2) | (second >> 4);
		offset += 1;
		bytes[offset] = ((second & 0x0f) << 4) | (third >> 2);
		offset += 1;
		bytes[offset] = ((third & 0x03) << 6) | fourth;
		offset += 1;
	}
	const remainder = data.length - quartets;
	if (remainder === 2 && lastChunkHandling !== 'stop-before-partial') {
		const first = alphabet.indexOf(data.charAt(quartets));
		const second = alphabet.indexOf(data.charAt(quartets + 1));
		bytes[offset] = (first << 2) | (second >> 4);
		offset += 1;
	} else if (remainder === 3 && lastChunkHandling !== 'stop-before-partial') {
		const first = alphabet.indexOf(data.charAt(quartets));
		const second = alphabet.indexOf(data.charAt(quartets + 1));
		const third = alphabet.indexOf(data.charAt(quartets + 2));
		bytes[offset] = (first << 2) | (second >> 4);
		offset += 1;
		bytes[offset] = ((second & 0x0f) << 4) | (third >> 2);
		offset += 1;
	}
	return bytes.subarray(0, offset);
}

function isDecodableBase64(
	value: string,
	alphabet: string,
	lastChunkHandling: Base64LastChunkHandling
): boolean {
	const padding = countBase64Padding(value);
	if (padding > 2) {
		return false;
	}
	const data = value.slice(0, value.length - padding);
	if (padding > 0) {
		// Padding only completes a final quartet: one pad after three data
		// characters, two pads after two.
		const remainder = data.length % 4;
		if (
			(padding === 1 && remainder !== 3) ||
			(padding === 2 && remainder !== 2)
		) {
			return false;
		}
	}
	for (const character of data) {
		if (!alphabet.includes(character)) {
			return false;
		}
	}
	if (lastChunkHandling === 'strict') {
		return padding > 0 || data.length % 4 === 0;
	}
	return data.length % 4 !== 1;
}

function countBase64Padding(value: string): number {
	let padding = 0;
	while (
		padding < value.length &&
		value.charAt(value.length - 1 - padding) === '='
	) {
		padding += 1;
	}
	return padding;
}

function stripBase64Padding(value: string): string {
	return value.slice(0, value.length - countBase64Padding(value));
}

export function installBase64Polyfill(): void {
	if (typeof Uint8Array.prototype.toBase64 !== 'function') {
		Uint8Array.prototype.toBase64 = function (
			this: Uint8Array,
			options?: { alphabet?: Base64Alphabet; omitPadding?: boolean }
		): string {
			return encodeBase64Fallback(this, options);
		};
	}
	if (typeof Uint8Array.fromBase64 !== 'function') {
		Uint8Array.fromBase64 = decodeBase64Fallback;
	}
}
