import { describe, expect, it } from 'vitest';

import {
	type GithubWebhookKeyAction,
	GithubWebhookKeyMissingError,
	GithubWebhookKeyPartialError,
	type GithubWebhookKeyPlan,
	GithubWebhookKeyRotationRefusedError,
	type GithubWebhookKeySlot,
	liveGithubWebhookKeySlot,
	type LiveGithubWebhookKeySlots,
	planGithubWebhookKey,
	restoredGithubWebhookKeySecrets,
	suppliedGithubWebhookKeySecrets
} from './github-webhook-key.ts';

const none: readonly string[] = [];
const slotA = ['GITHUB_WEBHOOK_KEY_A'];
const slotB = ['GITHUB_WEBHOOK_KEY_B'];
const both = ['GITHUB_WEBHOOK_KEY_A', 'GITHUB_WEBHOOK_KEY_B'];
const neither: LiveGithubWebhookKeySlots = {
	control: undefined,
	tenant: undefined
};
const onA: LiveGithubWebhookKeySlots = { control: 'A', tenant: 'A' };
const onB: LiveGithubWebhookKeySlots = { control: 'B', tenant: 'B' };

describe('planGithubWebhookKey', () => {
	it.each<{
		name: string;
		action: GithubWebhookKeyAction;
		control: readonly string[];
		tenant: readonly string[];
		live: LiveGithubWebhookKeySlots;
		restored?: readonly GithubWebhookKeySlot[];
		plan: GithubWebhookKeyPlan;
	}>([
		{
			name: 'generates slot A on a first deploy',
			action: 'keep',
			control: none,
			tenant: none,
			live: neither,
			plan: { during: 'A', after: 'A', generate: 'A' }
		},
		{
			name: 'keeps the slot that a redeploy finds',
			action: 'keep',
			control: slotB,
			tenant: slotB,
			live: onB,
			plan: { during: 'B', after: 'B' }
		},
		{
			name: 'restores the current slot from the environment when one Worker lacks it',
			action: 'keep',
			control: slotA,
			tenant: none,
			live: onA,
			restored: ['A'],
			plan: { during: 'A', after: 'A', restore: ['A'] }
		},
		{
			name: 'rotates into the other slot when one Worker lacks the current slot',
			action: 'rotate',
			control: none,
			tenant: slotA,
			live: onA,
			plan: { during: 'A', after: 'B', generate: 'B' }
		},
		{
			name: 'continues with the control Worker slot after a stopped rotation',
			action: 'keep',
			control: both,
			tenant: both,
			live: { control: 'B', tenant: 'A' },
			plan: { during: 'B', after: 'B' }
		},
		{
			name: 'rotates into the other slot',
			action: 'rotate',
			control: slotA,
			tenant: slotA,
			live: onA,
			plan: { during: 'A', after: 'B', generate: 'B' }
		},
		{
			name: 'retires the other slot',
			action: 'retire',
			control: both,
			tenant: both,
			live: onB,
			plan: { during: 'B', after: 'B', retire: 'A' }
		},
		{
			name: 'retires a slot that only one Worker has',
			action: 'retire',
			control: both,
			tenant: slotB,
			live: onB,
			plan: { during: 'B', after: 'B', retire: 'A' }
		},
		{
			name: 'has nothing to retire with one slot',
			action: 'retire',
			control: slotA,
			tenant: slotA,
			live: onA,
			plan: { during: 'A', after: 'A' }
		}
	])('$name', ({ action, control, tenant, live, restored, plan }) => {
		expect(
			planGithubWebhookKey({
				secrets: { control, tenant },
				live,
				action,
				...(restored !== undefined && { restored })
			})
		).toStrictEqual(plan);
	});

	it.each<{
		name: string;
		action: GithubWebhookKeyAction;
		control: readonly string[];
		tenant: readonly string[];
		live: LiveGithubWebhookKeySlots;
		error: Error;
	}>([
		{
			name: 'a rotation while both slots are set',
			action: 'rotate',
			control: both,
			tenant: both,
			live: onB,
			error: new GithubWebhookKeyRotationRefusedError('A')
		},
		{
			name: 'a rotation while one Worker has the other slot',
			action: 'rotate',
			control: slotA,
			tenant: both,
			live: onA,
			error: new GithubWebhookKeyRotationRefusedError('B')
		},
		{
			name: 'a rotation without the current key',
			action: 'rotate',
			control: none,
			tenant: none,
			live: onA,
			error: new GithubWebhookKeyMissingError('A')
		},
		{
			name: 'a retirement without the current key',
			action: 'retire',
			control: slotB,
			tenant: slotB,
			live: onA,
			error: new GithubWebhookKeyMissingError('A')
		},
		{
			name: 'a deploy when only the control Worker has the current key',
			action: 'keep',
			control: slotA,
			tenant: none,
			live: onA,
			error: new GithubWebhookKeyPartialError('A', 'control')
		},
		{
			name: 'a retirement when only the tenant Worker has the current key',
			action: 'retire',
			control: slotA,
			tenant: both,
			live: onB,
			error: new GithubWebhookKeyPartialError('B', 'tenant')
		}
	])('refuses $name', ({ action, control, tenant, live, error }) => {
		const thrown = refusal(() =>
			planGithubWebhookKey({ secrets: { control, tenant }, live, action })
		);

		expect(refusalFields(thrown)).toStrictEqual(refusalFields(error));
	});
});

function refusal(plan: () => unknown): unknown {
	try {
		plan();
	} catch (error) {
		return error;
	}

	return undefined;
}

function refusalFields(error: unknown): unknown {
	if (error instanceof GithubWebhookKeyPartialError) {
		return { type: error.constructor, slot: error.slot, worker: error.worker };
	}

	if (
		error instanceof GithubWebhookKeyRotationRefusedError ||
		error instanceof GithubWebhookKeyMissingError
	) {
		return { type: error.constructor, slot: error.slot };
	}

	return error;
}

describe('suppliedGithubWebhookKeySecrets', () => {
	it('reads each slot that the environment sets to a value', () => {
		expect(
			suppliedGithubWebhookKeySecrets({
				GITHUB_WEBHOOK_KEY_A: '',
				GITHUB_WEBHOOK_KEY_B: 'saved-key',
				OTHER: 'value'
			})
		).toStrictEqual([
			{
				slot: 'B',
				secret: { name: 'GITHUB_WEBHOOK_KEY_B', text: 'saved-key' }
			}
		]);
	});
});

describe('restoredGithubWebhookKeySecrets', () => {
	const savedA = { name: 'GITHUB_WEBHOOK_KEY_A', text: 'saved-a' };
	const savedB = { name: 'GITHUB_WEBHOOK_KEY_B', text: 'saved-b' };

	it.each<{
		name: string;
		action: GithubWebhookKeyAction;
		secrets: { control: readonly string[]; tenant: readonly string[] };
		env: Record<string, string>;
		restored: { name: string; text: string }[];
	}>([
		{
			name: 'the current key that the tenant Worker lost',
			action: 'keep',
			secrets: { control: slotA, tenant: none },
			env: { GITHUB_WEBHOOK_KEY_A: 'saved-a' },
			restored: [savedA]
		},
		{
			name: 'only the current key during a retirement of the other slot',
			action: 'retire',
			secrets: { control: both, tenant: both },
			env: { GITHUB_WEBHOOK_KEY_A: 'saved-a', GITHUB_WEBHOOK_KEY_B: 'saved-b' },
			restored: [savedA]
		},
		{
			name: 'both slots that the environment sets',
			action: 'keep',
			secrets: { control: slotA, tenant: slotB },
			env: { GITHUB_WEBHOOK_KEY_A: 'saved-a', GITHUB_WEBHOOK_KEY_B: 'saved-b' },
			restored: [savedA, savedB]
		},
		{
			name: 'nothing without a value in the environment',
			action: 'keep',
			secrets: { control: slotA, tenant: slotA },
			env: {},
			restored: []
		}
	])('restores $name', ({ action, secrets, env, restored }) => {
		const supplied = suppliedGithubWebhookKeySecrets(env);
		const plan = planGithubWebhookKey({
			secrets,
			live: onA,
			action,
			restored: supplied.map(({ slot }) => slot)
		});

		expect(restoredGithubWebhookKeySecrets(plan, supplied)).toStrictEqual(
			restored
		);
	});
});

describe('liveGithubWebhookKeySlot', () => {
	it.each([
		{
			name: 'the slot of the variable',
			bindings: [
				{ type: 'secret_text', name: 'GITHUB_WEBHOOK_KEY_B' },
				{ type: 'plain_text', name: 'GITHUB_WEBHOOK_KEY_CURRENT', text: 'B' }
			],
			slot: 'B'
		},
		{
			name: 'no slot without the variable',
			bindings: [{ type: 'plain_text', name: 'OTHER', text: 'A' }],
			slot: undefined
		},
		{
			name: 'no slot for an unknown value',
			bindings: [
				{ type: 'plain_text', name: 'GITHUB_WEBHOOK_KEY_CURRENT', text: 'C' }
			],
			slot: undefined
		},
		{
			name: 'no slot for a Worker that is not deployed',
			bindings: undefined,
			slot: undefined
		}
	])('reads $name', ({ bindings, slot }) => {
		expect(liveGithubWebhookKeySlot(bindings)).toBe(slot);
	});
});
