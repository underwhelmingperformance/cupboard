import { type TenantId } from '@cupboard/nix-store/scalars';
import { z } from 'zod';

import { type GithubWebhookKey, hmacSha256Hex } from './webhook-keys.ts';

const secretLabel = 'cupboard/github-webhook-secret/v1';

/**
What one hook's secret is derived for. The handler reads it from the request
path, and setup reads it from the hook that it configures, so each hook has
a secret of its own and a secret verifies deliveries only at its own URL.
*/
export interface GithubWebhookSubject {
	readonly tenant: TenantId;
	readonly repositoryId: string;
}

export const githubWebhookSecretSchema = z
	.string()
	.regex(/^[0-9a-f]{64}$/u)
	.brand('GithubWebhookSecret');
export type GithubWebhookSecret = z.infer<typeof githubWebhookSecretSchema>;

/**
Derives a hook's secret: the hexadecimal HMAC-SHA256 of the subject, keyed
with a deployment key. The message is a JSON array so that the parts cannot
run into each other. GitHub uses the 64 hexadecimal characters as the key of
its own HMAC.
*/
export async function deriveGithubWebhookSecret(
	key: GithubWebhookKey,
	subject: GithubWebhookSubject
): Promise<GithubWebhookSecret> {
	const message = JSON.stringify([
		secretLabel,
		subject.tenant,
		subject.repositoryId
	]);

	return githubWebhookSecretSchema.parse(
		await hmacSha256Hex(key.value, new TextEncoder().encode(message))
	);
}
