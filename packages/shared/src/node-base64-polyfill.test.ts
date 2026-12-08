import { describe, expect, it, onTestFinished } from 'vitest';

import {
	decodeBase64Fallback,
	encodeBase64Fallback,
	installBase64Polyfill
} from './node-base64-polyfill.ts';

const bytes = Uint8Array.from([0, 1, 2, 250, 251, 255]);
const hasNativeBase64 =
	typeof Uint8Array.prototype.toBase64 === 'function' &&
	typeof Uint8Array.fromBase64 === 'function';

describe('node-base64-polyfill', () => {
	it('round-trips standard base64', () => {
		expect(decodeBase64Fallback(encodeBase64Fallback(bytes))).toStrictEqual(
			bytes
		);
	});

	it('round-trips every byte value', () => {
		const all = Uint8Array.from({ length: 256 }, (_, index) => index);
		expect(decodeBase64Fallback(encodeBase64Fallback(all))).toStrictEqual(all);
	});

	it.each([
		['no bytes', [], ''],
		['one byte', [104], 'aA=='],
		['two bytes', [104, 105], 'aGk='],
		['three bytes', [104, 105, 106], 'aGlq']
	])(
		'encodes standard base64 with padding for %s',
		(_name, input, expected) => {
			expect(encodeBase64Fallback(Uint8Array.from(input))).toBe(expected);
		}
	);

	it('tolerates missing padding, as the native methods do', () => {
		expect(decodeBase64Fallback('aGk')).toStrictEqual(
			Uint8Array.from([104, 105])
		);
		expect(decodeBase64Fallback('aA')).toStrictEqual(Uint8Array.from([104]));
	});

	it('uses the URL-safe base64 alphabet and omits padding', () => {
		expect(
			encodeBase64Fallback(Uint8Array.from([251, 255, 191]), {
				alphabet: 'base64url',
				omitPadding: true
			})
		).toBe('-_-_');
		expect(
			encodeBase64Fallback(Uint8Array.from([255, 255, 255]), {
				alphabet: 'base64url',
				omitPadding: true
			})
		).toBe('____');
		expect(
			decodeBase64Fallback('____', { alphabet: 'base64url' })
		).toStrictEqual(Uint8Array.from([255, 255, 255]));
	});

	it.each([
		['a single trailing character', 'a'],
		['a padding character in the middle', 'ab=c'],
		['padding in the middle', 'ab==cd'],
		['three padding characters', 'a==='],
		['only padding characters', '===='],
		['one pad after two data characters', 'ab='],
		['two pads after three data characters', 'abc=='],
		['a character outside the alphabet', 'aGk!'],
		['whitespace', 'aG k=']
	])('rejects %s', (_name, input) => {
		expect(() => decodeBase64Fallback(input)).toThrow(SyntaxError);
	});

	it('rejects a character outside the URL-safe alphabet', () => {
		expect(() =>
			decodeBase64Fallback('////', { alphabet: 'base64url' })
		).toThrow(SyntaxError);
	});

	it('rejects unpadded input when strict chunk handling is requested', () => {
		expect(() =>
			decodeBase64Fallback('aGk', { lastChunkHandling: 'strict' })
		).toThrow(SyntaxError);
		expect(
			decodeBase64Fallback('aGk=', { lastChunkHandling: 'strict' })
		).toStrictEqual(Uint8Array.from([104, 105]));
	});

	it('drops the final partial chunk when stop-before-partial is requested', () => {
		expect(
			decodeBase64Fallback('aGk', { lastChunkHandling: 'stop-before-partial' })
		).toStrictEqual(new Uint8Array());
		expect(
			decodeBase64Fallback('aGlqaGk', {
				lastChunkHandling: 'stop-before-partial'
			})
		).toStrictEqual(Uint8Array.from([104, 105, 106]));
	});

	it.skipIf(!hasNativeBase64)('matches the native encoder and decoder', () => {
		const all = Uint8Array.from({ length: 256 }, (_, index) => index);
		expect(encodeBase64Fallback(all)).toBe(all.toBase64());
		expect(decodeBase64Fallback(all.toBase64())).toStrictEqual(all);
		expect(Uint8Array.fromBase64(encodeBase64Fallback(all))).toStrictEqual(all);
		expect(
			encodeBase64Fallback(Uint8Array.from([251, 255, 191]), {
				alphabet: 'base64url',
				omitPadding: true
			})
		).toBe(
			Uint8Array.from([251, 255, 191]).toBase64({
				alphabet: 'base64url',
				omitPadding: true
			})
		);
	});

	it('installs working methods when the runtime lacks them', () => {
		const hasNativeToBase64 =
			typeof Uint8Array.prototype.toBase64 === 'function';
		const hasNativeFromBase64 = typeof Uint8Array.fromBase64 === 'function';
		onTestFinished(() => {
			// Restore the runtime to the state this test found it in.
			if (!hasNativeToBase64) {
				delete (Uint8Array.prototype as unknown as Record<string, unknown>)
					.toBase64;
			}
			if (!hasNativeFromBase64) {
				delete (Uint8Array as unknown as Record<string, unknown>).fromBase64;
			}
		});

		installBase64Polyfill();

		expect(new Uint8Array([104, 105]).toBase64()).toBe('aGk=');
		expect(Uint8Array.fromBase64('aGk=')).toStrictEqual(
			Uint8Array.from([104, 105])
		);
	});
});
