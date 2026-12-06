import { describe, expect, it } from 'vitest';

import {
	assembleSecrets,
	generateClaimSecret,
	generatePushIdSigningKey,
	generateWrapSecret,
	settlePushIdSigningKey
} from './secrets.ts';

const fullEnv = {
	CONTROL_KEY_WRAP_SECRET: 'wrap',
	CUPBOARD_SIGNUP_SECRET: 'signup',
	R2_ACCESS_KEY_ID: 'akid',
	R2_SECRET_ACCESS_KEY: 'secret',
	PUSH_ID_SIGNING_KEY: 'push'
};

describe('assembleSecrets', () => {
	it('derives R2 account/bucket and pulls sensitive values from the env, except the claim secret', () => {
		expect(
			assembleSecrets({
				env: fullEnv,
				accountId: 'acc-1',
				bucketName: 'cupboard-blobs'
			})
		).toStrictEqual({
			missing: [],
			secrets: {
				control: [
					{ name: 'CONTROL_KEY_WRAP_SECRET', text: 'wrap' },
					{ name: 'PUSH_ID_SIGNING_KEY', text: 'push' }
				],
				tenant: [
					{ name: 'R2_ACCOUNT_ID', text: 'acc-1' },
					{ name: 'R2_BUCKET_NAME', text: 'cupboard-blobs' },
					{ name: 'R2_ACCESS_KEY_ID', text: 'akid' },
					{ name: 'R2_SECRET_ACCESS_KEY', text: 'secret' },
					{ name: 'PUSH_ID_SIGNING_KEY', text: 'push' }
				]
			}
		});
	});

	it('reports required secrets that are absent or empty and omits optional ones', () => {
		const result = assembleSecrets({
			env: { CONTROL_KEY_WRAP_SECRET: '', R2_ACCESS_KEY_ID: 'akid' },
			accountId: 'acc-1',
			bucketName: 'cupboard-blobs'
		});

		expect(result.missing).toStrictEqual([
			'CONTROL_KEY_WRAP_SECRET',
			'R2_SECRET_ACCESS_KEY',
			'PUSH_ID_SIGNING_KEY'
		]);
		expect(result.secrets.control).toStrictEqual([]);
		expect(result.secrets.tenant).toStrictEqual([
			{ name: 'R2_ACCOUNT_ID', text: 'acc-1' },
			{ name: 'R2_BUCKET_NAME', text: 'cupboard-blobs' },
			{ name: 'R2_ACCESS_KEY_ID', text: 'akid' }
		]);
	});
});

describe('settlePushIdSigningKey', () => {
	const key = 'PUSH_ID_SIGNING_KEY';

	it.each([
		['keeps matching keys', 'keep', { control: [key], tenant: [key] }],
		['generates the first key', 'generate', { control: [], tenant: [] }],
		[
			'rotates when only the tenant Worker has a key',
			'rotate',
			{
				control: [],
				tenant: [key]
			}
		],
		[
			'rotates when only the control Worker has a key',
			'rotate',
			{
				control: [key],
				tenant: []
			}
		]
	] as const)('%s', (_name, expected, existing) => {
		expect(settlePushIdSigningKey(existing)).toBe(expected);
	});
});

describe.each([
	['generateWrapSecret', generateWrapSecret],
	['generatePushIdSigningKey', generatePushIdSigningKey]
])('%s', (_name, generate) => {
	it('produces a fresh high-entropy base64 key each call', () => {
		const first = generate();
		const second = generate();

		expect({
			firstBytes: Uint8Array.fromBase64(first).byteLength,
			secondBytes: Uint8Array.fromBase64(second).byteLength,
			distinct: first !== second
		}).toStrictEqual({
			firstBytes: 32,
			secondBytes: 32,
			distinct: true
		});
	});
});

describe('generateClaimSecret', () => {
	it('produces a fresh high-entropy base64url secret each call', () => {
		const first = generateClaimSecret();
		const second = generateClaimSecret();

		expect({
			firstBytes: Uint8Array.fromBase64(first, {
				alphabet: 'base64url'
			}).byteLength,
			urlSafe: /^[\w-]+$/.test(first),
			distinct: first !== second
		}).toStrictEqual({ firstBytes: 32, urlSafe: true, distinct: true });
	});
});
