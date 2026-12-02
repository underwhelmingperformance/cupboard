import { bytesToHex } from '@cupboard/nix-store/encoding';
import { z } from 'zod';

/**
The two Worker secrets that can contain a GitHub webhook key. Deploy
rotates the key into the slot that is not current, and the old key keeps
verifying deliveries until the operator retires it.
*/
export const githubWebhookKeySlotSchema = z.enum(['A', 'B']);
export type GithubWebhookKeySlot = z.infer<typeof githubWebhookKeySlotSchema>;

// The key from a `GITHUB_WEBHOOK_KEY_*` binding. The brand stops a caller
// from passing an arbitrary string where a deployment key is required.
const githubWebhookKeyValueSchema = z.string().min(1).brand('GithubWebhookKey');

export interface GithubWebhookKey {
	readonly slot: GithubWebhookKeySlot;
	readonly value: z.infer<typeof githubWebhookKeyValueSchema>;
}

/**
The bindings that configure the GitHub webhook keys. Both Workers bind them.
*/
export interface GithubWebhookKeyBindings {
	readonly GITHUB_WEBHOOK_KEY_A?: string;
	readonly GITHUB_WEBHOOK_KEY_B?: string;
	readonly GITHUB_WEBHOOK_KEY_CURRENT?: string;
}

/**
The slot that `GITHUB_WEBHOOK_KEY_CURRENT` selects. A deployment that
predates the variable has only slot A, so a missing or unknown value selects
slot A.
*/
function currentSlot(env: GithubWebhookKeyBindings): GithubWebhookKeySlot {
	return (
		githubWebhookKeySlotSchema.safeParse(env.GITHUB_WEBHOOK_KEY_CURRENT).data ??
		'A'
	);
}

function keyIn(
	env: GithubWebhookKeyBindings,
	slot: GithubWebhookKeySlot
): GithubWebhookKey | undefined {
	const value = githubWebhookKeyValueSchema.safeParse(
		slot === 'A' ? env.GITHUB_WEBHOOK_KEY_A : env.GITHUB_WEBHOOK_KEY_B
	);

	return value.success ? { slot, value: value.data } : undefined;
}

/**
The key from which the tenant object derives the secrets that setup gives
to new and updated hooks, or undefined when the current slot is not set.
*/
export function currentGithubWebhookKey(
	env: GithubWebhookKeyBindings
): GithubWebhookKey | undefined {
	return keyIn(env, currentSlot(env));
}

/**
The keys that verify a delivery, current slot first. The other slot is
included while it is set, so hooks that setup has not yet updated after a
rotation keep working.
*/
export function githubWebhookVerificationKeys(
	env: GithubWebhookKeyBindings
): GithubWebhookKey[] {
	const current = currentSlot(env);

	return [current, current === 'A' ? 'B' : 'A']
		.map((slot) => keyIn(env, githubWebhookKeySlotSchema.parse(slot)))
		.filter((key) => key !== undefined);
}

const textEncoder = new TextEncoder();

/**
Returns the lowercase hexadecimal HMAC-SHA256 of `message` keyed with the
UTF-8 bytes of `key`.
*/
export async function hmacSha256Hex(
	key: string,
	message: Uint8Array
): Promise<string> {
	const imported = await crypto.subtle.importKey(
		'raw',
		textEncoder.encode(key),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	);
	const signature = await crypto.subtle.sign('HMAC', imported, message);

	return bytesToHex(new Uint8Array(signature));
}
