import { type TenantId } from '@cupboard/nix-store/scalars';
import { type AccessKeyId } from '@cupboard/protocol/access-keys';
import { z } from 'zod';

import { type GithubWebhookKey, hmacSha256Hex } from './webhook-keys.ts';

const secretLabel = 'cupboard/github-webhook-secret/v1';

/**
What one hook's secret is derived for: the tenant, the hook's webhook key
and the key's secret version. The handler reads them from the request path,
and the tenant object reads them from the key, so a secret verifies
deliveries only at its own URL.
*/
export interface GithubWebhookSubject {
	readonly tenant: TenantId;
	readonly accessKeyId: AccessKeyId;
	readonly secretVersion: number;
}

export const githubWebhookSecretSchema = z
	.string()
	.regex(/^[0-9a-f]{64}$/u)
	.brand('GithubWebhookSecret');
export type GithubWebhookSecret = z.infer<typeof githubWebhookSecretSchema>;

/**
Derives a hook's secret: the hexadecimal HMAC-SHA256 of the subject, keyed
with a deployment key. In the terms of NIST SP 800-108, the first element
of the message is the label and the others are the context. The message is
a JSON array of strings, which serialises different inputs to different
bytes, so the parts cannot run into each other. GitHub uses the 64
hexadecimal characters as the key of its own HMAC.
*/
export async function deriveGithubWebhookSecret(
	key: GithubWebhookKey,
	subject: GithubWebhookSubject
): Promise<GithubWebhookSecret> {
	const message = JSON.stringify([
		secretLabel,
		subject.tenant,
		subject.accessKeyId,
		String(subject.secretVersion)
	]);

	return githubWebhookSecretSchema.parse(
		await hmacSha256Hex(key.value, new TextEncoder().encode(message))
	);
}
