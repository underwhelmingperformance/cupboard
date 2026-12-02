import { tenantIdSchema } from '@cupboard/nix-store/scalars';
import { describe, expect, it } from 'vitest';

import {
	type GithubWebhookKey,
	githubWebhookVerificationKeys
} from './webhook-keys.ts';
import { deriveGithubWebhookSecret } from './webhook-secret.ts';
import {
	isGithubSignatureValid,
	signatureDigest
} from './webhook-signature.ts';

const textEncoder = new TextEncoder();

function testKey(value: string): GithubWebhookKey {
	const [key] = githubWebhookVerificationKeys({ GITHUB_WEBHOOK_KEY_A: value });

	if (key === undefined) {
		throw new Error('the test key did not parse');
	}

	return key;
}

describe('GitHub webhook signatures', () => {
	// GitHub's published example in "Validating webhook deliveries".
	it('verifies the GitHub test vector', async () => {
		const digest = signatureDigest(
			'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17'
		);

		expect({
			digest,
			valid: await isGithubSignatureValid(
				"It's a Secret to Everybody",
				textEncoder.encode('Hello, World!'),
				digest ?? ''
			),
			tampered: await isGithubSignatureValid(
				"It's a Secret to Everybody",
				textEncoder.encode('Hello, World?'),
				digest ?? ''
			)
		}).toStrictEqual({
			digest:
				'757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17',
			valid: true,
			tampered: false
		});
	});

	it.each([
		{ name: 'a missing header', header: undefined },
		{
			name: 'a digest without its prefix',
			header: '757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17'
		},
		{
			name: 'uppercase hexadecimal',
			header:
				'sha256=757107EA0EB2509FC211221CCE984B8A37570B6D7586C22C46F4379C8B043E17'
		},
		{
			name: '63 digits',
			header:
				'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e1'
		},
		{
			name: '65 digits',
			header:
				'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e170'
		},
		{
			name: 'a SHA-1 signature',
			header: 'sha1=2ab2a8b3b7e1fbd2c9f0e1a6c1d3e8f6a7b9c0d1'
		}
	])('refuses $name', ({ header }) => {
		expect(signatureDigest(header)).toBeUndefined();
	});

	it('derives the secret of a repository and signs with it', async () => {
		const secret = await deriveGithubWebhookSecret(
			testKey('cupboard-test-github-webhook-key'),
			{ tenant: tenantIdSchema.parse('acme'), repositoryId: '1234' }
		);
		const body = textEncoder.encode(
			'{"action":"closed","number":7,"repository":{"id":1234}}'
		);

		expect({
			secret,
			valid: await isGithubSignatureValid(
				secret,
				body,
				'094654d0ba07ad29546c16575ab49afa427c0601a7c65f826427656745c408a4'
			)
		}).toStrictEqual({
			secret:
				'566ecf9b562a24aeb9d793ea7b8b51697c5bab1ea13a90b8f22dd638e8c80b83',
			valid: true
		});
	});
});

describe('githubWebhookVerificationKeys', () => {
	it.each([
		{
			name: 'only slot A by default',
			env: { GITHUB_WEBHOOK_KEY_A: 'a' },
			slots: ['A']
		},
		{
			name: 'the current slot first',
			env: {
				GITHUB_WEBHOOK_KEY_A: 'a',
				GITHUB_WEBHOOK_KEY_B: 'b',
				GITHUB_WEBHOOK_KEY_CURRENT: 'B'
			},
			slots: ['B', 'A']
		},
		{
			name: 'no empty slot',
			env: {
				GITHUB_WEBHOOK_KEY_A: '',
				GITHUB_WEBHOOK_KEY_B: 'b',
				GITHUB_WEBHOOK_KEY_CURRENT: 'B'
			},
			slots: ['B']
		},
		{ name: 'no key without any slot', env: {}, slots: [] }
	])('returns $name', ({ env, slots }) => {
		expect(
			githubWebhookVerificationKeys(env).map(({ slot }) => slot)
		).toStrictEqual(slots);
	});
});
