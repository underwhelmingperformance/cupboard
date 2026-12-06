import { randomBytes } from 'node:crypto';

import { z } from 'zod';

import { CliUsageError } from '../errors.ts';

import { type WorkerSecret } from './cloudflare-api.ts';

/**
The two Worker secrets that can contain a GitHub webhook key. Two slots let
an operator rotate the key in stages: the new key goes into the other slot,
and the old key keeps verifying deliveries until the operator retires it.
*/
export const githubWebhookKeySlotSchema = z.enum(['A', 'B']);
export type GithubWebhookKeySlot = z.infer<typeof githubWebhookKeySlotSchema>;

/**
The plain-text Worker variable that selects the slot from which the tenant
object derives webhook secrets. Deploy reads it from the live Workers and
uploads it with every Worker, so a redeploy keeps the slot.
*/
export const githubWebhookKeyCurrentVariable = 'GITHUB_WEBHOOK_KEY_CURRENT';

export function githubWebhookKeySecretName(slot: GithubWebhookKeySlot): string {
	return `GITHUB_WEBHOOK_KEY_${slot}`;
}

function otherSlot(slot: GithubWebhookKeySlot): GithubWebhookKeySlot {
	return slot === 'A' ? 'B' : 'A';
}

export interface SuppliedGithubWebhookKey {
	readonly slot: GithubWebhookKeySlot;
	readonly secret: WorkerSecret;
}

/**
The GitHub webhook keys that the environment supplies, in
`GITHUB_WEBHOOK_KEY_A` and `GITHUB_WEBHOOK_KEY_B`. An operator sets one to
restore a saved key on a Worker that has lost it.
*/
export function suppliedGithubWebhookKeySecrets(
	env: Readonly<Record<string, string | undefined>>
): SuppliedGithubWebhookKey[] {
	return githubWebhookKeySlotSchema.options.flatMap((slot) => {
		const name = githubWebhookKeySecretName(slot);
		const text = env[name];

		return text === undefined || text === ''
			? []
			: { slot, secret: { name, text } };
	});
}

/**
Generates a GitHub webhook key: a high-entropy base64 secret.
*/
export function generateGithubWebhookKey(): string {
	return randomBytes(32).toString('base64');
}

/**
What a deploy does with the GitHub webhook key. `keep` generates the current
slot's key only when neither Worker has it.
*/
export type GithubWebhookKeyAction = 'keep' | 'rotate' | 'retire';

/**
The slot that each Worker's live `GITHUB_WEBHOOK_KEY_CURRENT` selects, or
undefined for a Worker without the variable.
*/
export interface LiveGithubWebhookKeySlots {
	readonly control: GithubWebhookKeySlot | undefined;
	readonly tenant: GithubWebhookKeySlot | undefined;
}

/**
The changes that one deploy makes to the GitHub webhook key.

The Workers select `during` while the deploy uploads them and writes
secrets, and `after` once it has written the secrets. A rotation writes the
new key to both Workers before either selects its slot. The deploy writes a
new key for the `generate` slot to both Workers, writes the value from the
environment for each `restore` slot to both, and deletes the key of the
`retire` slot from both.
*/
export interface GithubWebhookKeyPlan {
	readonly during: GithubWebhookKeySlot;
	readonly after: GithubWebhookKeySlot;
	readonly generate?: GithubWebhookKeySlot;
	readonly restore?: readonly GithubWebhookKeySlot[];
	readonly retire?: GithubWebhookKeySlot;
}

export class GithubWebhookKeyRotationRefusedError extends CliUsageError {
	public readonly slot: GithubWebhookKeySlot;
	/**
	`slot` is the slot that is not current, which a retirement deletes.
	*/
	constructor(slot: GithubWebhookKeySlot) {
		super(
			`Both GitHub webhook key slots are set. Re-run \`cupboard github setup\` for every repository whose hook still uses slot ${slot}. ` +
				'`cupboard github deliveries` shows the slot of each delivery. ' +
				`Then retire slot ${slot} with \`cupboard deploy --retire-github-webhook-key\` before rotating again.`
		);
		this.slot = slot;
		this.name = 'GithubWebhookKeyRotationRefusedError';
	}
}

export class GithubWebhookKeyMissingError extends CliUsageError {
	public readonly slot: GithubWebhookKeySlot;
	constructor(slot: GithubWebhookKeySlot) {
		super(
			`Neither Worker has the current GitHub webhook key, slot ${slot}. Run \`cupboard deploy\` without a key option first, which generates it.`
		);
		this.slot = slot;
		this.name = 'GithubWebhookKeyMissingError';
	}
}

/**
Only one Worker has the current slot's key. A new key would replace the key
that the other Worker still has and invalidate every installed hook, so the
deploy refuses.
*/
export class GithubWebhookKeyPartialError extends CliUsageError {
	public readonly slot: GithubWebhookKeySlot;
	public readonly worker: 'control' | 'tenant';
	constructor(slot: GithubWebhookKeySlot, worker: 'control' | 'tenant') {
		const name = githubWebhookKeySecretName(slot);

		super(
			`Only the ${worker} Worker has ${name}, the current GitHub webhook key. Set ${name} in the environment to the saved value and deploy again, which restores it on both Workers. Without the value, rotate the key with \`cupboard deploy --rotate-github-webhook-key\` and re-run \`cupboard github setup\` for every repository.`
		);
		this.slot = slot;
		this.worker = worker;
		this.name = 'GithubWebhookKeyPartialError';
	}
}

/**
Which Workers have a slot's key: both, neither, or only one of them.
*/
type SlotPresence = 'both' | 'neither' | 'control' | 'tenant';

function slotPresence(
	slot: GithubWebhookKeySlot,
	secrets: {
		readonly control: readonly string[];
		readonly tenant: readonly string[];
	},
	restored: readonly GithubWebhookKeySlot[]
): SlotPresence {
	const name = githubWebhookKeySecretName(slot);
	const isOnControl = restored.includes(slot) || secrets.control.includes(name);
	const isOnTenant = restored.includes(slot) || secrets.tenant.includes(name);

	if (isOnControl && isOnTenant) {
		return 'both';
	}

	if (isOnControl) {
		return 'control';
	}

	return isOnTenant ? 'tenant' : 'neither';
}

/**
Decides how a deploy changes the GitHub webhook key, from the secret names
on each Worker, the slot that each Worker selects, and the slots whose value
the environment supplies. The deploy writes a supplied value to both Workers
and plans as if both Workers had it.

When only one Worker has the current slot's key, a plain deploy and a
retirement refuse, because a new key would invalidate every installed hook.
A rotation continues, because it writes the new key into the other slot and
leaves the surviving copy of the current key in place.

The Workers normally select the same slot. They can differ only when a
rotation stopped after one Worker selected the new slot. Both Workers then
have both keys, so either slot verifies deliveries, and the deploy continues
with the control Worker's slot.
*/
export function planGithubWebhookKey(input: {
	readonly secrets: {
		readonly control: readonly string[];
		readonly tenant: readonly string[];
	};
	readonly live: LiveGithubWebhookKeySlots;
	readonly action: GithubWebhookKeyAction;
	readonly restored?: readonly GithubWebhookKeySlot[];
}): GithubWebhookKeyPlan {
	const restored = input.restored ?? [];
	const current = input.live.control ?? input.live.tenant ?? 'A';
	const other = otherSlot(current);
	const currentPresence = slotPresence(current, input.secrets, restored);
	const hasOther = slotPresence(other, input.secrets, restored) !== 'neither';
	const restoring = (retired?: GithubWebhookKeySlot) => {
		const slots = restored.filter((slot) => slot !== retired);

		return slots.length === 0 ? {} : { restore: slots };
	};

	switch (input.action) {
		case 'keep': {
			if (currentPresence === 'control' || currentPresence === 'tenant') {
				throw new GithubWebhookKeyPartialError(current, currentPresence);
			}

			return {
				during: current,
				after: current,
				...(currentPresence === 'neither' && { generate: current }),
				...restoring()
			};
		}
		case 'rotate': {
			if (currentPresence === 'neither') {
				throw new GithubWebhookKeyMissingError(current);
			}

			if (hasOther) {
				throw new GithubWebhookKeyRotationRefusedError(other);
			}

			return { during: current, after: other, generate: other, ...restoring() };
		}
		case 'retire': {
			if (currentPresence === 'neither') {
				throw new GithubWebhookKeyMissingError(current);
			}

			if (currentPresence !== 'both') {
				throw new GithubWebhookKeyPartialError(current, currentPresence);
			}

			const retire = hasOther ? other : undefined;

			return {
				during: current,
				after: current,
				...(retire !== undefined && { retire }),
				...restoring(retire)
			};
		}
	}
}

/**
The supplied keys that a deploy writes to both Workers: the environment's
value for every slot that `plan` restores. A slot that the plan retires is
left out.
*/
export function restoredGithubWebhookKeySecrets(
	plan: GithubWebhookKeyPlan,
	supplied: readonly SuppliedGithubWebhookKey[]
): WorkerSecret[] {
	return supplied.flatMap(({ slot, secret }) =>
		plan.restore?.includes(slot) === true ? [secret] : []
	);
}

const plainTextBindingSchema = z.looseObject({
	type: z.literal('plain_text'),
	name: z.literal(githubWebhookKeyCurrentVariable),
	text: githubWebhookKeySlotSchema
});

/**
The slot that a Worker's live bindings select, or undefined when the Worker
has no valid `GITHUB_WEBHOOK_KEY_CURRENT` variable.
*/
export function liveGithubWebhookKeySlot(
	bindings: readonly unknown[] | undefined
): GithubWebhookKeySlot | undefined {
	const candidates = bindings ?? [];

	for (const binding of candidates) {
		const parsed = plainTextBindingSchema.safeParse(binding);

		if (parsed.success) {
			return parsed.data.text;
		}
	}

	return undefined;
}
