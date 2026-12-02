import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseDeploymentConfig } from '../packages/cli/src/deploy/config.ts';
import { finalGithubWebhookDeliveryAttempt } from '../packages/server/src/github/webhook-delivery-attempts.ts';

const repositoryRoot = path.resolve(import.meta.dirname, '..');

function source(file: string): string {
	return readFileSync(path.join(repositoryRoot, file), 'utf8');
}

describe('the final GitHub webhook delivery attempt', () => {
	it('follows the retries of the maintenance queue consumer', () => {
		const config = parseDeploymentConfig(
			source('packages/server/wrangler.jsonc'),
			source('packages/server/wrangler.tenant.jsonc')
		);
		const consumer = config.control.queueConsumers.find(
			(candidate) => candidate.queue === 'cupboard-maintenance'
		);

		expect(finalGithubWebhookDeliveryAttempt).toBe(
			(consumer?.maxRetries ?? NaN) + 1
		);
	});
});
