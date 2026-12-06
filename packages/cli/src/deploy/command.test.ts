import { readdir, readFile } from 'node:fs/promises';

import { localStep } from '@cupboard/protocol/deployment';
import {
	oidcAudienceSchema,
	oidcIssuerSchema,
	oidcSubjectSchema
} from '@cupboard/protocol/oidc';
import Cloudflare from 'cloudflare';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { type Audience, audienceSchema } from '../audience.ts';
import { BoundSignIn } from '../auth/bound-sign-in.ts';
import type { TokenProvider } from '../client/credentials.ts';
import {
	CupboardHttpError,
	OwnerLoginRequiredError,
	TransitionIncompleteError,
	UnreachableHostError
} from '../errors.ts';

import type * as ArtifactModule from './artifact.ts';
import { buildArtifactFromTree } from './artifact.ts';
import type * as AuthModule from './auth.ts';
import { resolveCloudflare } from './auth.ts';
import {
	type AdminAccess,
	adminAccessFor,
	AdminControlWorkerMissingError,
	type AdminCredentialSources,
	AdminDatabaseMismatchError,
	AdminTokenRequiredError,
	type AuthorityApi,
	ControlDatabaseAuthorityError,
	type DeployAuthority,
	establishAuthority,
	removeLeftoverClaimSecret,
	tenantMigratorFor,
	withClaimSecret
} from './authority.ts';
import type { CloudflareApi } from './cloudflare-api.ts';
import {
	AccountOptionRequiredError,
	AudienceWithoutGithubOidcError,
	chooseDeployAccount,
	claimServerFault,
	deployAndOnboard,
	DeployCancelledError,
	type DeployCliOptions,
	DeploymentUnclaimedError,
	DomainChangeConfirmationRequiredError,
	endBeforeReady,
	envR2Credentials,
	executeDeploy,
	FirstCacheAccessRequiredError,
	FirstCacheSlugRequiredError,
	isVersionServed,
	obtainR2Credentials,
	planMenuEntries,
	type PlanReviewWorld,
	type PlanState,
	R2CredentialsRejectedError,
	R2CredentialsRequiredError,
	type R2KeyAction,
	r2KeyActionFor,
	requireFirstCacheAccess,
	requireGithubOidcForAudience,
	reviewPlan,
	unclaimedFirstCacheNote,
	verifyR2Credentials
} from './command.ts';
import { parseDeploymentConfig } from './config.ts';
import { collectResources, type DeployOptions } from './deploy-run.ts';
import { deploymentNameSchema } from './deployment-name.ts';
import type { DeploymentTarget, StartingPlan } from './existing-deployment.ts';
import {
	cloudflareAccountIdSchema,
	databaseIdSchema,
	scriptNameSchema
} from './identifiers.ts';
import { parseD1Migrations } from './migrations.ts';
import { DeploymentClaimFailedError, type OnboardOutcome } from './onboard.ts';
import { renameResource } from './overrides.ts';
import { type Claimant, claimantLabel, type OwnerBinding } from './owner.ts';
import {
	DomainServedByOtherWorkerError,
	type PlanCheck
} from './plan-checks.ts';
import {
	UnrecognisedDatabaseError,
	UnrecognisedWorkerError
} from './plan-checks.ts';
import {
	r2AccessKeyIdSchema,
	type R2CredentialCheck,
	type R2Credentials,
	r2SecretAccessKeySchema
} from './r2-credentials.ts';
import { TokenManagementNotPermittedError } from './r2-token.ts';
import { claimSecretSchema } from './secrets.ts';
import type { DeploymentObservation } from './transition.ts';
import type { DeployUi, TextEdit } from './ui.ts';
import * as deployUi from './ui.ts';

vi.mock('./auth.ts', async (importOriginal) => ({
	...(await importOriginal<typeof AuthModule>()),
	resolveCloudflare: vi.fn()
}));

vi.mock('./artifact.ts', async (importOriginal) => ({
	...(await importOriginal<typeof ArtifactModule>()),
	buildArtifactFromTree: vi.fn()
}));

/**
A sign-in whose ID tokens have `claims` and the requested nonce. `onSignIn`
runs for each sign-in.
*/
function signInWith(
	claims: Record<string, unknown>,
	onSignIn?: () => void
): BoundSignIn {
	return new BoundSignIn({
		signIn: (nonce) => {
			onSignIn?.();
			const json = JSON.stringify({
				...claims,
				nonce,
				iat: Math.floor(Date.now() / 1000)
			});
			const payload = Buffer.from(json).toBase64({
				alphabet: 'base64url',
				omitPadding: true
			});

			return Promise.resolve(`e30.${payload}.signature`);
		}
	});
}

// An update never asks for the first tenant's slug.
function noSlugPrompt(): Promise<string | undefined> {
	return Promise.reject(new Error('unexpected slug prompt'));
}

describe('executeDeploy result file', () => {
	it('passes the result-file path into the deployment UI', async () => {
		const failure = new Error('stop before external work');
		const runtime = {
			resultFile: '/tmp/deployment-results.jsonl',
			colour: false
		};
		const uiFactory = vi
			.spyOn(deployUi, 'createDeployUi')
			.mockImplementation(() => {
				throw failure;
			});
		try {
			await expect(
				executeDeploy(
					{ oidcIssuer: 'https://dash.cloudflare.com', clientId: 'client' },
					runtime
				)
			).rejects.toBe(failure);
			expect(uiFactory.mock.calls).toStrictEqual([
				[{ ...runtime, signal: undefined, presentation: undefined }]
			]);
		} finally {
			vi.restoreAllMocks();
		}
	});
});

function principal(
	issuer: string,
	subject: string,
	audience: string
): Required<OwnerBinding> {
	return {
		issuer: oidcIssuerSchema.parse(issuer),
		subject: oidcSubjectSchema.parse(subject),
		audience: oidcAudienceSchema.parse(audience)
	};
}

const firstClaimant: Claimant = {
	...principal('https://dash.cloudflare.com', 'cf-user-1', 'cupboard-client'),
	displayName: undefined
};

const accountId = (value: string) => cloudflareAccountIdSchema.parse(value);

const credentialPair = (id: string, secret: string): R2Credentials => ({
	accessKeyId: r2AccessKeyIdSchema.parse(id),
	secretAccessKey: r2SecretAccessKeySchema.parse(secret)
});

const accounts = [
	{ id: accountId('acc-1'), name: 'Personal' },
	{ id: accountId('acc-2'), name: 'Work' }
];

const config = parseDeploymentConfig(
	`{
		"name": "cupboard",
		"compatibility_date": "2026-05-15",
		"r2_buckets": [{ "binding": "BLOBS", "bucket_name": "cupboard-blobs" }],
		"d1_databases": [{ "binding": "CUPBOARD_DB", "database_name": "cupboard" }],
		"queues": {
			"producers": [{ "binding": "Q", "queue": "cupboard-maintenance" }],
			"consumers": [{ "queue": "cupboard-maintenance" }]
		},
		"triggers": { "crons": ["0 * * * *"] }
	}`,
	`{
		"name": "cupboard-tenant",
		"compatibility_date": "2026-05-15",
		"r2_buckets": [{ "binding": "BLOBS", "bucket_name": "cupboard-blobs" }]
	}`
);

interface UiCall {
	readonly method: string;
}

const recordUiCall =
	(calls: UiCall[], method: string): (() => void) =>
	() => {
		calls.push({ method });
	};

const absentValues: { readonly choice?: never } = {};

function absentString(): string | undefined {
	return undefined;
}

function pickerUi(choice?: string, uiCalls: UiCall[] = []): DeployUi {
	return {
		interactive: true,
		intro: recordUiCall(uiCalls, 'intro'),
		outro: recordUiCall(uiCalls, 'outro'),
		cancelled: recordUiCall(uiCalls, 'cancelled'),
		info: recordUiCall(uiCalls, 'info'),
		success: recordUiCall(uiCalls, 'success'),
		step: recordUiCall(uiCalls, 'step'),
		warn: recordUiCall(uiCalls, 'warn'),
		note: recordUiCall(uiCalls, 'note'),
		data: recordUiCall(uiCalls, 'data'),
		confirm: () => {
			uiCalls.push({ method: 'confirm' });

			return Promise.resolve('no');
		},
		menu: () => {
			uiCalls.push({ method: 'menu' });

			return Promise.resolve(absentValues.choice);
		},
		multiSelect: () => Promise.resolve(undefined),
		editText: () => {
			uiCalls.push({ method: 'editText' });

			return Promise.resolve({ kind: 'cancelled' });
		},
		prefixedText: () => {
			uiCalls.push({ method: 'prefixedText' });

			return Promise.resolve(absentString());
		},
		secret: () => {
			uiCalls.push({ method: 'secret' });

			return Promise.resolve(absentString());
		},
		chooseAccount: () => {
			uiCalls.push({ method: 'chooseAccount' });

			return Promise.resolve(
				choice === undefined ? undefined : accountId(choice)
			);
		},
		openBrowser: recordUiCall(uiCalls, 'openBrowser'),
		reporter: () => ({
			phase: (_label, body) =>
				Promise.resolve(
					body({
						fact: recordUiCall(uiCalls, 'fact'),
						warn: recordUiCall(uiCalls, 'reporter.warn'),
						result: recordUiCall(uiCalls, 'result')
					})
				),
			progress: (_label, _options, body) =>
				Promise.resolve(
					body({
						advance: recordUiCall(uiCalls, 'reporter.progress.advance'),
						fact: recordUiCall(uiCalls, 'reporter.progress.fact'),
						warn: recordUiCall(uiCalls, 'reporter.warn')
					})
				),
			steps: (_label, body) =>
				Promise.resolve(
					body({
						message: recordUiCall(uiCalls, 'reporter.steps.message'),
						group: () => ({
							message: recordUiCall(uiCalls, 'reporter.steps.group.message'),
							success: recordUiCall(uiCalls, 'reporter.steps.group.success'),
							error: recordUiCall(uiCalls, 'reporter.steps.group.error')
						}),
						warn: recordUiCall(uiCalls, 'reporter.warn')
					})
				),
			result: recordUiCall(uiCalls, 'result'),
			data: recordUiCall(uiCalls, 'reporter.data'),
			warn: recordUiCall(uiCalls, 'reporter.warn'),
			info: recordUiCall(uiCalls, 'reporter.info'),
			success: recordUiCall(uiCalls, 'reporter.success'),
			step: recordUiCall(uiCalls, 'reporter.step'),
			error: recordUiCall(uiCalls, 'reporter.error')
		})
	};
}

interface ReviewScript {
	readonly menuChoices?: readonly (string | undefined)[];
	readonly textEdits?: readonly TextEdit[];
	readonly secrets?: readonly (string | undefined)[];
	readonly accountChoice?: string;
}

function scriptedUi(script: ReviewScript): DeployUi {
	const menuChoices = [...(script.menuChoices ?? [])];
	const textEdits = [...(script.textEdits ?? [])];
	const secrets = [...(script.secrets ?? [])];
	const infos: string[] = [];
	const warnings: string[] = [];
	const facts: string[] = [];

	return {
		...pickerUi(script.accountChoice),
		info: (message) => {
			infos.push(message);
		},
		warn: (message) => {
			warnings.push(message);
		},
		reporter: () => ({
			phase: (_label, body) =>
				Promise.resolve(
					body({
						fact: (label, value) => {
							facts.push(`${label} ${String(value)}`);
						},
						warn: (label, options) => {
							warnings.push(
								options?.value === undefined
									? label
									: `${label}: ${options.value}`
							);
						},
						result: () => {
							facts.push('result');
						}
					})
				),
			progress: (_label, _options, body) =>
				Promise.resolve(
					body({
						advance: () => {
							return;
						},
						fact: (label, value) => {
							facts.push(`${label} ${String(value)}`);
						},
						warn: (label, options) => {
							warnings.push(
								options?.value === undefined
									? label
									: `${label}: ${options.value}`
							);
						}
					})
				),
			steps: (_label, body) =>
				Promise.resolve(
					body({
						message: () => {
							return;
						},
						warn: (label, options) => {
							warnings.push(
								options?.value === undefined
									? label
									: `${label}: ${options.value}`
							);
						},
						group: () => ({
							message: () => {
								return;
							},
							success: () => {
								return;
							},
							error: () => {
								return;
							}
						})
					})
				),
			result: () => {
				facts.push('result');
			},
			data: () => {
				return;
			},
			warn: (message) => {
				warnings.push(message);
			},
			info: (message) => {
				infos.push(message);
			},
			success: (message) => {
				infos.push(message);
			},
			step: (message) => {
				infos.push(message);
			},
			error: () => {
				return;
			}
		}),
		menu: (_message, entries) => {
			const taken = menuChoices.length > 0 ? [menuChoices.shift()] : [];
			const [scripted] = z.array(z.string().optional()).length(1).parse(taken);

			if (scripted === undefined) {
				return Promise.resolve(absentValues.choice);
			}

			const choice = z
				.custom<(typeof entries)[number]['value']>(
					(value) => value === scripted
				)
				.parse(entries.find((entry) => entry.value === scripted)?.value);

			return Promise.resolve(choice);
		},
		editText: () => {
			const edit = z
				.custom<TextEdit>((value) => value !== undefined)
				.parse(textEdits.shift());

			return Promise.resolve(edit);
		},
		secret: () => {
			const taken = secrets.length > 0 ? [secrets.shift()] : [];
			const [secret] = z.array(z.string().optional()).length(1).parse(taken);

			return Promise.resolve(secret);
		}
	};
}

describe('chooseDeployAccount', () => {
	it('returns the account picked in the terminal', async () => {
		const uiCalls: UiCall[] = [];
		const choice = await chooseDeployAccount(
			pickerUi('acc-2', uiCalls),
			accounts,
			true
		);

		expect({ choice, uiCalls }).toStrictEqual({
			choice: 'acc-2',
			uiCalls: [{ method: 'chooseAccount' }]
		});
	});

	it('treats a cancelled picker as a cancelled deploy', async () => {
		const uiCalls: UiCall[] = [];

		const resolveOutcome = async (): Promise<
			{ choice: unknown } | { error: { name: string } }
		> => {
			try {
				const choice = await chooseDeployAccount(
					pickerUi(undefined, uiCalls),
					accounts,
					true
				);

				return { choice };
			} catch (error_: unknown) {
				expect(error_).toBeInstanceOf(DeployCancelledError);

				if (error_ instanceof DeployCancelledError) {
					return { error: { name: error_.name } };
				}

				throw error_;
			}
		};

		const outcome = await resolveOutcome();

		expect({ outcome, uiCalls }).toStrictEqual({
			outcome: { error: { name: 'DeployCancelledError' } },
			uiCalls: [{ method: 'chooseAccount' }]
		});
	});

	it('instructs non-interactive callers to pass --account, listing them', async () => {
		let rejection: unknown;
		try {
			await chooseDeployAccount(pickerUi('acc-1'), accounts, false);
		} catch (error_) {
			rejection = error_;
		}

		expect(rejection).toBeInstanceOf(AccountOptionRequiredError);

		if (rejection instanceof AccountOptionRequiredError) {
			expect({
				error: {
					name: rejection.name,
					accounts: rejection.accounts,
					exitCode: rejection.exitCode
				}
			}).toStrictEqual({
				error: { name: AccountOptionRequiredError.name, accounts, exitCode: 2 }
			});
		}
	});
});

describe('planMenuEntries', () => {
	it('lists Deploy first, every editable value, then Cancel', () => {
		const state: PlanState = {
			accountId: accountId('acc-1'),
			domain: undefined,
			config
		};

		expect(planMenuEntries(state)).toStrictEqual([
			{ value: 'deploy', label: 'Deploy' },
			{ value: 'account', label: 'Account', hint: 'acc-1' },
			{ value: 'domain', label: 'Custom domain', hint: '(none)' },
			{
				value: 'bucket:cupboard-blobs',
				label: 'R2 bucket',
				hint: 'cupboard-blobs'
			},
			{ value: 'database:cupboard', label: 'D1 database', hint: 'cupboard' },
			{
				value: 'queue:cupboard-maintenance',
				label: 'Maintenance queue',
				hint: 'cupboard-maintenance'
			},
			{ value: 'crons', label: 'Cron triggers', hint: '0 * * * *' },
			{ value: 'cancel', label: 'Cancel' }
		]);
	});

	it('offers replacing the R2 credentials, after the bucket, when already set', () => {
		const base: PlanState = {
			accountId: accountId('acc-1'),
			domain: undefined,
			config
		};

		const keepEntries = planMenuEntries(base, true);
		const bucketIndex = keepEntries.findIndex(
			(entry) => entry.value === 'bucket:cupboard-blobs'
		);

		expect({
			omittedByDefault: planMenuEntries(base).some(
				(entry) => entry.value === 'r2-credentials'
			),
			keepEntry: keepEntries[bucketIndex + 1],
			replaceEntry: planMenuEntries(
				{ ...base, replaceR2Credentials: true },
				true
			)[bucketIndex + 1]
		}).toStrictEqual({
			omittedByDefault: false,
			keepEntry: {
				value: 'r2-credentials',
				label: 'R2 credentials',
				hint: 'keep the current key'
			},
			replaceEntry: {
				value: 'r2-credentials',
				label: 'R2 credentials',
				hint: 'replace the current key'
			}
		});
	});
});

describe('reviewPlan', () => {
	const initial: PlanState = {
		accountId: accountId('acc-1'),
		domain: undefined,
		config
	};

	function world(
		ui: DeployUi,
		options?: {
			readonly skipReview?: boolean;
			readonly canReplaceR2Credentials?: boolean;
			readonly startingPlan?: StartingPlan;
			readonly requestedDomain?: string;
			readonly observation?: DeploymentObservation;
			readonly allowDomainChange?: boolean;
			readonly check?: (state: PlanState) => PlanCheck;
		}
	): {
		world: PlanReviewWorld;
		rendered: PlanState[];
		targets: DeploymentTarget[];
	} {
		const rendered: PlanState[] = [];
		const targets: DeploymentTarget[] = [];

		return {
			rendered,
			targets,
			world: {
				ui,
				render: (state, target) => {
					rendered.push(state);
					targets.push(target);
					return Promise.resolve(options?.observation ?? { kind: 'offline' });
				},
				check: (state) =>
					Promise.resolve(
						options?.check?.(state) ?? {
							refusal: undefined,
							routeWorkers: []
						}
					),
				accounts: () => Promise.resolve(accounts),
				skipReview: options?.skipReview ?? false,
				startingPlanFor: () =>
					Promise.resolve(
						options?.startingPlan ?? {
							config,
							routedDomains: [],
							isExisting: false
						}
					),
				requestedDomain: options?.requestedDomain,
				allowDomainChange: options?.allowDomainChange ?? false,
				...(options?.canReplaceR2Credentials !== undefined && {
					canReplaceR2Credentials: () =>
						Promise.resolve(options.canReplaceR2Credentials ?? false)
				})
			}
		};
	}

	it('accepts the plan without prompting when the review is skipped', async () => {
		const { world: w, rendered } = world(scriptedUi({}), { skipReview: true });

		expect({
			agreed: await reviewPlan(initial, w),
			rendered
		}).toStrictEqual({ agreed: initial, rendered: [initial] });
	});

	const deployed: StartingPlan = {
		config,
		routedDomains: ['cache.example.com'],
		isExisting: true
	};
	const moved: PlanState = { ...initial, domain: 'scratch.example.com' };
	const movedTarget: DeploymentTarget = {
		isExisting: true,
		domainChange: {
			kind: 'move',
			from: ['cache.example.com'],
			to: 'scratch.example.com'
		}
	};

	it.each<[string, PlanState, boolean, unknown, DeploymentTarget]>([
		[
			'refuses to move an existing deployment to another domain',
			moved,
			false,
			new DomainChangeConfirmationRequiredError(
				scriptNameSchema.parse('cupboard'),
				{
					kind: 'move',
					from: ['cache.example.com'],
					to: 'scratch.example.com'
				}
			),
			movedTarget
		],
		[
			'moves an existing deployment with --allow-domain-change',
			moved,
			true,
			moved,
			movedTarget
		],
		[
			'keeps the domain of an existing deployment',
			{ ...initial, domain: 'cache.example.com' },
			false,
			{ ...initial, domain: 'cache.example.com' },
			{ isExisting: true, domainChange: undefined }
		]
	])(
		'%s when the review is skipped',
		async (_name, state, allowDomainChange, expected, target) => {
			const { world: w, targets } = world(scriptedUi({}), {
				skipReview: true,
				startingPlan: deployed,
				allowDomainChange
			});
			let outcome: unknown;

			try {
				outcome = await reviewPlan(state, w);
			} catch (error) {
				outcome = error;
			}

			expect({ outcome, targets }).toStrictEqual({
				outcome: expected,
				targets: [target]
			});
		}
	);

	const takenDomain = (state: PlanState): PlanCheck => ({
		refusal:
			state.domain === 'cache.example.com'
				? new DomainServedByOtherWorkerError(
						'cache.example.com',
						scriptNameSchema.parse('production')
					)
				: undefined,
		routeWorkers: [scriptNameSchema.parse('router')]
	});

	it('throws the refusal of the account checks before rendering when the review is skipped', async () => {
		const { world: w, rendered } = world(scriptedUi({}), {
			skipReview: true,
			check: takenDomain
		});
		const state = { ...initial, domain: 'cache.example.com' };
		let outcome: unknown;

		try {
			outcome = await reviewPlan(state, w);
		} catch (error) {
			outcome = error;
		}

		expect({ outcome, rendered }).toStrictEqual({
			outcome: takenDomain(state).refusal,
			rendered: []
		});
	});

	it('accepts a plan with route Workers in front of its domain', async () => {
		const { world: w } = world(scriptedUi({}), {
			skipReview: true,
			check: takenDomain
		});
		const state = { ...initial, domain: 'staging.example.com' };

		expect(await reviewPlan(state, w)).toStrictEqual(state);
	});

	it('offers a domain edit while the account checks block the plan', async () => {
		const offered: (readonly string[])[] = [];
		const ui = scriptedUi({
			menuChoices: ['domain', 'deploy'],
			textEdits: [{ kind: 'set', value: 'staging.example.com' }]
		});
		const { world: w } = world(
			{
				...ui,
				menu: (message, entries) => {
					offered.push([
						message,
						String(entries.some((entry) => entry.value === 'deploy'))
					]);
					return ui.menu(message, entries);
				}
			},
			{ check: takenDomain }
		);

		expect({
			agreed: await reviewPlan({ ...initial, domain: 'cache.example.com' }, w),
			offered
		}).toStrictEqual({
			agreed: { ...initial, domain: 'staging.example.com' },
			offered: [
				['The plan above is blocked. Change it or cancel.', 'false'],
				['Deploy to Cloudflare with the plan above?', 'true']
			]
		});
	});

	it('asks whether to remove the other custom domains of an existing deployment', async () => {
		const menus: string[] = [];
		const ui = scriptedUi({ menuChoices: ['deploy'] });
		const { world: w } = world(
			{
				...ui,
				menu: (message, entries) => {
					menus.push(message);
					return ui.menu(message, entries);
				}
			},
			{
				startingPlan: {
					config,
					routedDomains: ['cache.example.com', 'old.example.com'],
					isExisting: true
				}
			}
		);
		const state = { ...initial, domain: 'cache.example.com' };

		expect({ agreed: await reviewPlan(state, w), menus }).toStrictEqual({
			agreed: state,
			menus: [
				"Deploy to Cloudflare with the plan above, and remove the existing deployment's other custom domains?"
			]
		});
	});

	it('asks whether to remove every custom domain when the plan clears the domain', async () => {
		const menus: string[] = [];
		const ui = scriptedUi({ menuChoices: ['deploy'] });
		const { world: w } = world(
			{
				...ui,
				menu: (message, entries) => {
					menus.push(message);
					return ui.menu(message, entries);
				}
			},
			{
				startingPlan: {
					config,
					routedDomains: ['cache.example.com'],
					isExisting: true
				}
			}
		);

		expect({ agreed: await reviewPlan(initial, w), menus }).toStrictEqual({
			agreed: initial,
			menus: [
				"Deploy to Cloudflare with the plan above, and remove the existing deployment's custom domains?"
			]
		});
	});

	it('asks whether to move an existing deployment to another domain', async () => {
		const menus: string[] = [];
		const ui = scriptedUi({ menuChoices: ['deploy'] });
		const { world: w } = world(
			{
				...ui,
				menu: (message, entries) => {
					menus.push(message);
					return ui.menu(message, entries);
				}
			},
			{ startingPlan: deployed }
		);

		expect({ agreed: await reviewPlan(moved, w), menus }).toStrictEqual({
			agreed: moved,
			menus: [
				'Deploy to Cloudflare with the plan above, and move the existing deployment to a new URL?'
			]
		});
	});

	// A deployment where `deployment-transitions` could expand only after the
	// upload, because `cache-identity` is incomplete.
	const blockedObservation: DeploymentObservation = {
		kind: 'existing',
		transitions: new Map([['cache-identity', 'expanded']]),
		readiness: { pending: 0, stragglers: [] },
		blocked: {
			transition: {
				id: 'deployment-transitions',
				expand: ['0031_deployment_transitions.sql'],
				contract: []
			},
			waitsFor: {
				id: 'cache-identity',
				expand: [],
				contract: ['0028_contract.sql'],
				completedBy: 'v0.0.34'
			}
		},
		unrecognised: []
	};
	const blockedError = new TransitionIncompleteError(
		'cache-identity',
		'deployment-transitions',
		'v0.0.34'
	);

	it('throws the blocking error without prompting when the review is skipped', async () => {
		const menus: string[] = [];
		const ui = scriptedUi({});
		const { world: w } = world(
			{
				...ui,
				menu: (message, entries) => {
					menus.push(message);
					return ui.menu(message, entries);
				}
			},
			{ skipReview: true, observation: blockedObservation }
		);

		let caught: unknown;

		try {
			await reviewPlan(initial, w);
		} catch (error) {
			caught = error;
		}

		expect({ caught, menus }).toStrictEqual({
			caught: blockedError,
			menus: []
		});
	});

	// No R2 key or other resource may be created for a blocked plan, so the
	// menu leaves out Deploy until an edit unblocks the plan.
	it('offers only edits and Cancel for a blocked plan, and throws the blocking error on Cancel', async () => {
		const offered: (readonly string[])[] = [];
		const ui = scriptedUi({ menuChoices: ['cancel'] });
		const { world: w } = world(
			{
				...ui,
				menu: (message, entries) => {
					offered.push([message, ...entries.map((entry) => entry.value)]);
					return ui.menu(message, entries);
				}
			},
			{ observation: blockedObservation }
		);

		let caught: unknown;

		try {
			await reviewPlan(initial, w);
		} catch (error) {
			caught = error;
		}

		expect({ caught, offered }).toStrictEqual({
			caught: blockedError,
			offered: [
				[
					'The plan above is blocked. Change it or cancel.',
					...planMenuEntries(initial)
						.map((entry) => entry.value)
						.filter((value) => value !== 'deploy')
				]
			]
		});
	});

	it('deploys with the initial state when chosen straight away', async () => {
		const { world: w } = world(scriptedUi({ menuChoices: ['deploy'] }));

		expect(await reviewPlan(initial, w)).toStrictEqual(initial);
	});

	it.each([
		['cancel was chosen', 'cancel'],
		['the menu prompt was cancelled', undefined]
	])('returns undefined when %s', async (_name, choice) => {
		const { world: w } = world(scriptedUi({ menuChoices: [choice] }));

		expect(await reviewPlan(initial, w)).toBeUndefined();
	});

	it('applies a domain edit and re-renders before deploying', async () => {
		const { world: w, rendered } = world(
			scriptedUi({
				menuChoices: ['domain', 'deploy'],
				textEdits: [{ kind: 'set', value: 'cache.example.com' }]
			})
		);

		const agreed = await reviewPlan(initial, w);

		expect({ agreed, rendered }).toStrictEqual({
			agreed: { ...initial, domain: 'cache.example.com' },
			rendered: [initial, { ...initial, domain: 'cache.example.com' }]
		});
	});

	it('lowers the case of a domain edit', async () => {
		const { world: w } = world(
			scriptedUi({
				menuChoices: ['domain', 'deploy'],
				textEdits: [{ kind: 'set', value: 'Cache.Example.com' }]
			})
		);

		expect(await reviewPlan(initial, w)).toStrictEqual({
			...initial,
			domain: 'cache.example.com'
		});
	});

	it('renames a bucket everywhere both workers reference it', async () => {
		const { world: w } = world(
			scriptedUi({
				menuChoices: ['bucket:cupboard-blobs', 'deploy'],
				textEdits: [{ kind: 'set', value: 'my-cache' }]
			})
		);

		const agreed = await reviewPlan(initial, w);
		const plan = z
			.custom<PlanState>((value) => value !== undefined)
			.parse(agreed);

		expect({
			r2Buckets: collectResources(plan.config).r2Buckets
		}).toStrictEqual({ r2Buckets: ['my-cache'] });
	});

	it('replaces the cron triggers from a comma-separated edit', async () => {
		const { world: w } = world(
			scriptedUi({
				menuChoices: ['crons', 'deploy'],
				textEdits: [{ kind: 'set', value: '*/30 * * * *, 0 4 * * MON' }]
			})
		);

		const agreed = await reviewPlan(initial, w);
		const plan = z
			.custom<PlanState>((value) => value !== undefined)
			.parse(agreed);

		expect({ crons: plan.config.control.crons }).toStrictEqual({
			crons: ['*/30 * * * *', '0 4 * * MON']
		});
	});

	it('switches account from the live account list', async () => {
		const { world: w } = world(
			scriptedUi({
				menuChoices: ['account', 'deploy'],
				accountChoice: 'acc-2'
			})
		);

		expect(await reviewPlan(initial, w)).toStrictEqual({
			...initial,
			accountId: 'acc-2'
		});
	});

	it.each<[string, string | undefined, string | undefined, string | undefined]>(
		[
			[
				"uses the custom domain routed to the other account's control Worker",
				'cache.example.net',
				undefined,
				'cache.example.net'
			],
			[
				"clears the domain when the other account's control Worker has no custom domain",
				undefined,
				undefined,
				undefined
			],
			[
				'keeps the domain given with `--domain`',
				'cache.example.net',
				'flag.example.com',
				'flag.example.com'
			]
		]
	)(
		"restarts from the other account's deployment and %s",
		async (_name, routedDomain, requestedDomain, expectedDomain) => {
			const other = renameResource(config, 'bucket', 'cupboard-blobs', 'other');
			const { world: w } = world(
				scriptedUi({
					menuChoices: ['account', 'deploy'],
					accountChoice: 'acc-2'
				}),
				{
					startingPlan: {
						config: other,
						routedDomains: routedDomain === undefined ? [] : [routedDomain],
						isExisting: true
					},
					...(requestedDomain !== undefined && { requestedDomain })
				}
			);

			expect(
				await reviewPlan({ ...initial, domain: 'cache.example.com' }, w)
			).toStrictEqual({
				...initial,
				accountId: 'acc-2',
				domain: expectedDomain,
				config: other
			});
		}
	);

	it('discards a requested R2 credentials replacement when switching account', async () => {
		const { world: w } = world(
			scriptedUi({
				menuChoices: ['account', 'deploy'],
				accountChoice: 'acc-2'
			})
		);

		expect(
			await reviewPlan({ ...initial, replaceR2Credentials: true }, w)
		).toStrictEqual({ ...initial, accountId: 'acc-2' });
	});

	it('keeps the edits when the same account is chosen again', async () => {
		const edited: PlanState = {
			...initial,
			domain: 'cache.example.com',
			config: renameResource(config, 'bucket', 'cupboard-blobs', 'mine'),
			replaceR2Credentials: true
		};
		const { world: w } = world(
			scriptedUi({
				menuChoices: ['account', 'deploy'],
				accountChoice: 'acc-1'
			})
		);

		expect(await reviewPlan(edited, w)).toStrictEqual(edited);
	});

	it('rejects an empty cron trigger list', async () => {
		const offered: Parameters<DeployUi['editText']>[0][] = [];
		const ui: DeployUi = {
			...scriptedUi({ menuChoices: ['crons', 'deploy'] }),
			editText: (options) => {
				offered.push(options);

				return Promise.resolve({ kind: 'cancelled' });
			}
		};
		const { world: w } = world(ui);

		await reviewPlan(initial, w);

		expect(
			offered.map((options) => ({
				emptyClears: options.emptyClears,
				acceptsBlank: options.problem?.('  ') === undefined
			}))
		).toStrictEqual([{ emptyClears: undefined, acceptsBlank: false }]);
	});

	it('keeps the state when an edit is cancelled', async () => {
		const { world: w } = world(
			scriptedUi({
				menuChoices: ['domain', 'deploy'],
				textEdits: [{ kind: 'cancelled' }]
			})
		);

		expect(await reviewPlan(initial, w)).toStrictEqual(initial);
	});

	it('records a request to replace the R2 credentials', async () => {
		const { world: w } = world(
			scriptedUi({ menuChoices: ['r2-credentials', 'replace', 'deploy'] }),
			{ canReplaceR2Credentials: true }
		);

		expect(await reviewPlan(initial, w)).toStrictEqual({
			...initial,
			replaceR2Credentials: true
		});
	});

	it('keeps the R2 credentials when that is chosen in the submenu', async () => {
		const { world: w } = world(
			scriptedUi({ menuChoices: ['r2-credentials', 'keep', 'deploy'] }),
			{ canReplaceR2Credentials: true }
		);

		expect(await reviewPlan(initial, w)).toStrictEqual({
			...initial,
			replaceR2Credentials: false
		});
	});
});

describe('r2KeyActionFor', () => {
	const existing = renameResource(
		config,
		'bucket',
		'cupboard-blobs',
		'my-blobs'
	);
	const renamed = renameResource(existing, 'bucket', 'my-blobs', 'newer');

	it.each<[string, Parameters<typeof r2KeyActionFor>[0], R2KeyAction]>([
		[
			'keeps the credentials when the plan keeps the existing bucket',
			{
				isAlreadySet: true,
				isReplaceRequested: false,
				existing,
				agreed: existing
			},
			{ kind: 'keep' }
		],
		[
			'offers to keep the credentials when the plan renames the existing bucket',
			{
				isAlreadySet: true,
				isReplaceRequested: false,
				existing,
				agreed: renamed
			},
			{ kind: 'obtain', keep: { previousBucket: 'my-blobs' } }
		],
		[
			'obtains credentials when the Worker has none',
			{
				isAlreadySet: false,
				isReplaceRequested: false,
				existing,
				agreed: existing
			},
			{ kind: 'obtain' }
		],
		[
			'obtains credentials when a replacement was requested',
			{
				isAlreadySet: true,
				isReplaceRequested: true,
				existing,
				agreed: existing
			},
			{ kind: 'obtain' }
		]
	])('%s', (_name, options, expected) => {
		expect(r2KeyActionFor(options)).toStrictEqual(expected);
	});
});

describe('R2 credential settlement', () => {
	const pair = credentialPair('a'.repeat(32), 'b'.repeat(64));
	const created = credentialPair('c'.repeat(32), 'd'.repeat(64));

	it('takes both parts from the environment', () => {
		expect(
			envR2Credentials({
				R2_ACCESS_KEY_ID: pair.accessKeyId,
				R2_SECRET_ACCESS_KEY: pair.secretAccessKey
			})
		).toStrictEqual(pair);
	});

	it.each([
		['both absent', {}],
		['the secret absent', { R2_ACCESS_KEY_ID: 'a'.repeat(32) }],
		['the id empty', { R2_ACCESS_KEY_ID: '', R2_SECRET_ACCESS_KEY: 'b' }]
	])('reads the environment as unset with %s', (_name, env) => {
		expect(envR2Credentials(env)).toBeUndefined();
	});

	it('creates a scoped key when chosen', async () => {
		const ui = scriptedUi({ menuChoices: ['create'] });
		const creates: string[] = [];

		const outcome = await obtainR2Credentials({
			ui,
			accountId: accountId('acc-1'),
			bucketName: 'cupboard-blobs',
			creation: {
				kind: 'available',
				isBucketPresent: true,
				create: () => {
					creates.push('create');

					return Promise.resolve(created);
				}
			}
		});

		expect({ outcome, creates }).toStrictEqual({
			outcome: { kind: 'settled', credentials: created, created: true },
			creates: ['create']
		});
	});

	it('falls back to manual entry when token management is not permitted', async () => {
		const ui = scriptedUi({
			menuChoices: ['create'],
			textEdits: [{ kind: 'set', value: pair.accessKeyId }],
			secrets: [pair.secretAccessKey]
		});

		expect(
			await obtainR2Credentials({
				ui,
				accountId: accountId('acc-1'),
				bucketName: 'cupboard-blobs',
				creation: {
					kind: 'available',
					isBucketPresent: true,
					create: () =>
						Promise.reject(
							new TokenManagementNotPermittedError({ cause: undefined })
						)
				}
			})
		).toStrictEqual({ kind: 'settled', credentials: pair, created: false });
	});

	it('accepts an existing pair when chosen', async () => {
		const ui = scriptedUi({
			menuChoices: ['enter'],
			textEdits: [{ kind: 'set', value: pair.accessKeyId }],
			secrets: [pair.secretAccessKey]
		});
		const creates: string[] = [];

		const outcome = await obtainR2Credentials({
			ui,
			accountId: accountId('acc-1'),
			bucketName: 'cupboard-blobs',
			creation: {
				kind: 'available',
				isBucketPresent: true,
				create: () => {
					creates.push('create');

					return Promise.resolve(created);
				}
			}
		});

		expect({ outcome, creates }).toStrictEqual({
			outcome: {
				kind: 'settled',
				credentials: pair,
				created: false
			},
			creates: []
		});
	});

	it('keeps the current key when the user says so after a bucket rename', async () => {
		const ui = scriptedUi({ menuChoices: ['keep'] });
		const creates: string[] = [];

		const outcome = await obtainR2Credentials({
			ui,
			accountId: accountId('acc-1'),
			bucketName: 'pantry',
			creation: {
				kind: 'available',
				isBucketPresent: false,
				create: () => {
					creates.push('create');

					return Promise.resolve(created);
				}
			},
			keep: { previousBucket: 'cupboard-blobs' }
		});

		expect({ outcome, creates }).toStrictEqual({
			outcome: { kind: 'keep' },
			creates: []
		});
	});

	it('offers keeping the key even when creation is unavailable', async () => {
		const ui = scriptedUi({ menuChoices: ['keep'] });

		expect(
			await obtainR2Credentials({
				ui,
				accountId: accountId('acc-1'),
				bucketName: 'pantry',
				creation: { kind: 'unavailable' },
				keep: { previousBucket: 'cupboard-blobs' }
			})
		).toStrictEqual({ kind: 'keep' });
	});

	it('goes straight to manual entry when creation is unavailable', async () => {
		const ui = scriptedUi({
			textEdits: [{ kind: 'set', value: pair.accessKeyId }],
			secrets: [pair.secretAccessKey]
		});

		expect(
			await obtainR2Credentials({
				ui,
				accountId: accountId('acc-1'),
				bucketName: 'cupboard-blobs',
				creation: { kind: 'unavailable' }
			})
		).toStrictEqual({ kind: 'settled', credentials: pair, created: false });
	});

	it('cancels cleanly from the settle menu', async () => {
		const ui = scriptedUi({ menuChoices: ['cancel'] });
		const creates: string[] = [];

		const outcome = await obtainR2Credentials({
			ui,
			accountId: accountId('acc-1'),
			bucketName: 'cupboard-blobs',
			creation: {
				kind: 'available',
				isBucketPresent: true,
				create: () => {
					creates.push('create');

					return Promise.resolve(created);
				}
			}
		});

		expect({ outcome, creates }).toStrictEqual({
			outcome: { kind: 'cancelled' },
			creates: []
		});
	});
});

describe('verifyR2Credentials', () => {
	const pair = credentialPair('a'.repeat(32), 'b'.repeat(64));

	const base = {
		interactive: true,
		accountId: accountId('acc-1'),
		bucketName: 'cupboard-blobs',
		initial: pair,
		sleep: () => Promise.resolve()
	};

	it('returns the pair once the probe accepts it', async () => {
		const ui = scriptedUi({});

		expect(
			await verifyR2Credentials({
				...base,
				ui,
				check: () => Promise.resolve({ kind: 'valid' })
			})
		).toStrictEqual(pair);
	});

	it('retries a freshly created key while it propagates', async () => {
		const ui = scriptedUi({});
		const checks: R2CredentialCheck[] = [
			{ kind: 'rejected', status: 403 },
			{ kind: 'rejected', status: 403 },
			{ kind: 'valid' }
		];
		const sleeps: number[] = [];

		const verified = await verifyR2Credentials({
			...base,
			ui,
			attempts: 5,
			check: () => {
				const taken = checks.length > 0 ? [checks.shift()] : [];
				const [check] = z.tuple([z.custom<R2CredentialCheck>()]).parse(taken);

				return Promise.resolve(check);
			},
			sleep: (milliseconds) => {
				sleeps.push(milliseconds);

				return Promise.resolve();
			}
		});

		expect({ verified, sleeps }).toStrictEqual({
			verified: pair,
			sleeps: [5000, 5000]
		});
	});

	it('lets a rejection be overridden with deploy-anyway', async () => {
		const ui = scriptedUi({ menuChoices: ['continue'] });

		expect(
			await verifyR2Credentials({
				...base,
				ui,
				check: () => Promise.resolve({ kind: 'rejected', status: 403 })
			})
		).toStrictEqual(pair);
	});

	it('verifies a re-entered pair before accepting it', async () => {
		const replacement = credentialPair('e'.repeat(32), 'f'.repeat(64));
		const ui = scriptedUi({
			menuChoices: ['reenter'],
			textEdits: [{ kind: 'set', value: replacement.accessKeyId }],
			secrets: [replacement.secretAccessKey]
		});

		const verified = await verifyR2Credentials({
			...base,
			ui,
			check: ({ credentials }) =>
				Promise.resolve(
					credentials.accessKeyId === replacement.accessKeyId
						? { kind: 'valid' }
						: { kind: 'rejected', status: 403 }
				)
		});

		expect(verified).toStrictEqual(replacement);
	});

	it('cancels cleanly from the rejection menu', async () => {
		const ui = scriptedUi({ menuChoices: ['cancel'] });

		expect(
			await verifyR2Credentials({
				...base,
				ui,
				check: () => Promise.resolve({ kind: 'rejected', status: 403 })
			})
		).toBeUndefined();
	});

	it('is fatal without a terminal', async () => {
		const ui = scriptedUi({});

		const resolveOutcome = async (): Promise<
			{ credentials: unknown } | { error: { name: string; status: number } }
		> => {
			try {
				const credentials = await verifyR2Credentials({
					...base,
					interactive: false,
					ui,
					check: () => Promise.resolve({ kind: 'rejected', status: 403 })
				});

				return { credentials };
			} catch (error_: unknown) {
				expect(error_).toBeInstanceOf(R2CredentialsRejectedError);

				if (error_ instanceof R2CredentialsRejectedError) {
					return {
						error: {
							name: error_.name,
							status: error_.status
						}
					};
				}

				throw error_;
			}
		};

		const outcome = await resolveOutcome();

		expect(outcome).toStrictEqual({
			error: {
				name: R2CredentialsRejectedError.name,
				status: 403
			}
		});
	});
});

describe('withClaimSecret', () => {
	const options: DeployOptions = {
		domain: undefined,
		githubWebhookKey: { during: 'A', after: 'A' },
		secrets: {
			control: [{ name: 'CONTROL_KEY_WRAP_SECRET', text: 'wrap' }],
			tenant: [{ name: 'R2_BUCKET_NAME', text: 'cupboard-blobs' }]
		}
	};
	const adminAccess = {
		credentialFor: (): TokenProvider => ({
			get: () => Promise.resolve('admin-jwt'),
			refresh: () => Promise.resolve('admin-jwt')
		}),
		storedSessionFor: () => Promise.resolve(undefined)
	};

	it.each<[string, DeployAuthority, typeof options]>([
		[
			'adds the claim secret to the control Worker on a first deploy',
			{
				kind: 'bootstrap',
				claimSecret: claimSecretSchema.parse('claim-1'),
				signIn: new BoundSignIn(undefined),
				claimant: firstClaimant
			},
			{
				...options,
				secrets: {
					...options.secrets,
					control: [
						...options.secrets.control,
						{ name: 'CUPBOARD_SIGNUP_SECRET', text: 'claim-1' }
					]
				}
			}
		],
		[
			'leaves the options unchanged on an update',
			{
				kind: 'admin',
				admin: principal('https://idp.example', 'a', 'c'),
				access: adminAccess
			},
			options
		],
		[
			'leaves the options unchanged on an unclaimed deploy',
			{ kind: 'unclaimed' },
			options
		]
	])('%s', (_name, authority, expected) => {
		expect(withClaimSecret(options, authority)).toStrictEqual(expected);
	});
});

function labelledProvider(label: string): TokenProvider {
	return {
		get: () => Promise.resolve(label),
		refresh: () => Promise.resolve(label)
	};
}

/**
Credential sources that record each call and return a provider whose token
shows which source created it and for which origin.
*/
function recordingSources(): {
	readonly calls: string[];
	readonly sources: AdminCredentialSources;
} {
	const calls: string[] = [];

	return {
		calls,
		sources: {
			session: (url) => {
				calls.push(`session:${url.href}`);
				return labelledProvider(`session:${url.origin}`);
			},
			storedSession: (url) => {
				calls.push(`storedSession:${url.href}`);
				return Promise.resolve({ accessToken: `stored:${url.origin}` });
			},
			githubOidc: (url, audience: Audience) => {
				calls.push(`githubOidc:${url.href}:${audience}`);
				return labelledProvider(`github:${url.origin}`);
			}
		}
	};
}

async function rejectionOf(pending: Promise<unknown>): Promise<unknown> {
	try {
		await pending;
	} catch (error) {
		return error;
	}

	return undefined;
}

// The value that `pending` resolves to, or the error that it rejects with.
async function settled(pending: Promise<unknown>): Promise<unknown> {
	try {
		return await pending;
	} catch (error) {
		return error;
	}
}

describe('adminAccessFor', () => {
	const deployment = new URL('https://cupboard.example.workers.dev');
	const sameOrigin = new URL('https://cupboard.example.workers.dev/t/builds');

	it.each([
		{
			name: 'the cached session',
			options: {},
			tokens: ['session:https://cupboard.example.workers.dev'],
			stored: { accessToken: 'stored:https://cupboard.example.workers.dev' },
			calls: [
				'session:https://cupboard.example.workers.dev/',
				'storedSession:https://cupboard.example.workers.dev/'
			]
		},
		{
			name: 'a CI token for the deployment URL',
			options: { githubOidc: true },
			tokens: ['github:https://cupboard.example.workers.dev'],
			stored: undefined,
			calls: [
				'githubOidc:https://cupboard.example.workers.dev/:https://cupboard.example.workers.dev'
			]
		},
		{
			name: 'a CI token for --audience',
			options: {
				githubOidc: true,
				audience: audienceSchema.parse('cupboard-ci')
			},
			tokens: ['github:https://cupboard.example.workers.dev'],
			stored: undefined,
			calls: ['githubOidc:https://cupboard.example.workers.dev/:cupboard-ci']
		}
	])(
		'uses $name, with one provider for each origin',
		async ({ options, tokens, stored, calls: expectedCalls }) => {
			const { calls, sources } = recordingSources();
			const access = adminAccessFor(options, sources)(deployment);

			const first = access.credentialFor(deployment);
			const second = access.credentialFor(sameOrigin);

			expect({
				isSameProvider: first === second,
				tokens: [await first.get()],
				stored: await access.storedSessionFor?.(deployment),
				calls
			}).toStrictEqual({
				isSameProvider: true,
				tokens,
				stored,
				calls: expectedCalls
			});
		}
	);
});

function describeResult(result: unknown): unknown {
	if (result instanceof AdminTokenRequiredError) {
		return {
			kind: 'admin-token',
			admin: result.admin,
			url: result.url.href
		};
	}

	if (result instanceof AdminDatabaseMismatchError) {
		return {
			kind: 'database',
			boundDatabase: result.boundDatabase,
			plannedDatabase: result.plannedDatabase
		};
	}

	if (result instanceof AdminControlWorkerMissingError) {
		return {
			kind: 'control-worker',
			admin: result.admin,
			adminDatabase: result.adminDatabase
		};
	}

	return result;
}

describe('establishAuthority', () => {
	const deployedConfig = parseDeploymentConfig(
		`{
			"name": "cupboard",
			"compatibility_date": "2026-05-15",
			"d1_databases": [{ "binding": "CUPBOARD_DB", "database_name": "cupboard" }]
		}`,
		`{
			"name": "cupboard-tenant",
			"compatibility_date": "2026-05-15",
			"d1_databases": [{ "binding": "CUPBOARD_DB", "database_name": "cupboard" }]
		}`
	);
	const admin = principal(
		'https://dash.cloudflare.com',
		'cf-user-1',
		'cupboard-client'
	);

	/**
	A Cloudflare account whose `cupboard` database has an admin and whose
	`fresh` database has none. The Workers are bound to `cupboard`, and the
	control Worker has `recordedUrl` as its recorded deployment URL when that
	is given. `routedDomain` is the only custom domain routed to the control
	Worker. With `isControlDeleted`, only the tenant Worker exists. Every read
	is recorded.
	*/
	function claimedAccount(
		calls: string[],
		options: {
			readonly routedDomain?: string;
			readonly recordedUrl?: string;
			readonly isControlDeleted?: boolean;
		} = {}
	): AuthorityApi {
		const claimedId = databaseIdSchema.parse('cupboard-id');
		const freshId = databaseIdSchema.parse('fresh-id');

		return {
			findD1Database: (name) => {
				calls.push(`findD1Database:${name}`);
				return Promise.resolve(name === 'cupboard' ? claimedId : freshId);
			},
			findD1DatabaseName: (id) => {
				calls.push(`findD1DatabaseName:${id}`);
				return Promise.resolve(id === claimedId ? 'cupboard' : 'fresh');
			},
			d1QueryRows: (id, sql) => {
				calls.push(`d1QueryRows:${id}`);

				if (sql.includes('pragma_table_info')) {
					return Promise.resolve(['issuer', 'subject', 'audience']);
				}

				return Promise.resolve(
					id === claimedId
						? [JSON.stringify([admin.issuer, admin.subject, admin.audience])]
						: []
				);
			},
			findCustomDomain: () => {
				calls.push('findCustomDomain');
				return Promise.resolve(options.routedDomain);
			},
			listCustomDomains: () => {
				calls.push('listCustomDomains');
				return Promise.resolve(
					options.routedDomain === undefined ? [] : [options.routedDomain]
				);
			},
			getWorkersDevSubdomain: () => {
				calls.push('getWorkersDevSubdomain');
				return Promise.resolve('example');
			},
			getScriptConfiguration: (scriptName) => {
				calls.push(`getScriptConfiguration:${scriptName}`);

				if (scriptName === 'cupboard' && options.isControlDeleted === true) {
					return Promise.resolve(undefined);
				}

				return Promise.resolve({
					bindings: [
						{ type: 'd1', name: 'CUPBOARD_DB', database_id: claimedId },
						...(options.recordedUrl === undefined
							? []
							: [
									{
										type: 'plain_text',
										name: 'CUPBOARD_DEPLOYMENT_URL',
										text: options.recordedUrl
									}
								])
					],
					cacheEnabled: false,
					crossVersionCache: false,
					logSamplingRate: 1,
					traceSamplingRate: 1,
					tracesEnabled: false,
					observabilityEnabled: true,
					logsEnabled: true,
					invocationLogs: false
				});
			}
		};
	}

	const freshDatabaseName: TextEdit = { kind: 'set', value: 'fresh' };

	it.each([
		{
			name: 'a matching frozen copy',
			state: 'copying' as const,
			result: 'admin'
		},
		{ name: 'a matching ready copy', state: 'ready' as const, result: 'admin' },
		{
			name: 'a completed shared transition with retained markers',
			state: 'ready' as const,
			transitionState: 'complete',
			result: 'admin-token'
		},
		{ name: 'no target marker', marker: false, result: 'admin-token' },
		{ name: 'no source freeze marker', frozen: false, result: 'admin-token' },
		{
			name: 'no shared contract timestamp',
			contracted: false,
			result: 'admin-token'
		},
		{
			name: 'another recorded source',
			source: 'other-id',
			result: 'database-authority'
		},
		{
			name: 'another recorded target',
			target: 'other-id',
			result: 'admin-token'
		},
		{
			name: 'another planned target',
			plannedTarget: 'fresh',
			result: 'database-authority'
		},
		{
			name: 'another planned shared database',
			plannedShared: 'fresh',
			result: 'database'
		},
		{
			name: 'another deployment URL',
			domain: 'cache.example.com',
			result: 'database-authority'
		}
	])('checks the provider recovery proof with $name', async (options) => {
		const sharedId = databaseIdSchema.parse('cupboard-id');
		const controlId = databaseIdSchema.parse('control-id');
		const freshId = databaseIdSchema.parse('fresh-id');
		const calls: string[] = [];
		const base = claimedAccount(calls);
		const splitConfig = parseDeploymentConfig(
			JSON.stringify({
				name: 'cupboard',
				compatibility_date: '2026-05-15',
				d1_databases: [
					{
						binding: 'CUPBOARD_DB',
						database_name: options.plannedShared ?? 'cupboard'
					},
					{
						binding: 'CONTROL_DB',
						database_name: options.plannedTarget ?? 'control'
					}
				]
			}),
			JSON.stringify({
				name: 'cupboard-tenant',
				compatibility_date: '2026-05-15'
			})
		);
		const api: AuthorityApi = {
			...base,
			findD1Database: (name) =>
				Promise.resolve(
					name === 'cupboard'
						? sharedId
						: name === 'control'
							? controlId
							: freshId
				),
			findD1DatabaseName: (id) =>
				Promise.resolve(id === sharedId ? 'cupboard' : 'control'),
			getScriptConfiguration: async (script) => {
				const configuration = await base.getScriptConfiguration(script);

				return configuration === undefined
					? undefined
					: {
							...configuration,
							bindings: [
								...configuration.bindings,
								{ type: 'd1', name: 'CONTROL_DB', database_id: controlId }
							]
						};
			},
			d1QueryRows: (id, sql) => {
				if (sql.includes('control_database_ready')) {
					return Promise.resolve(
						options.marker === false
							? []
							: sql.includes('pragma_table_info')
								? ['id', 'source_database_id', 'state']
								: [
										JSON.stringify([
											options.source ?? sharedId,
											options.state ?? 'copying'
										])
									]
					);
				}

				if (sql.includes('control_database_split')) {
					if (sql.includes('pragma_table_info')) {
						return Promise.resolve(['id', 'target_database_id', 'frozen_at']);
					}

					return Promise.resolve(
						options.frozen === false ||
							options.contracted === false ||
							(options.transitionState === 'complete' &&
								sql.includes("state = 'expanded'"))
							? []
							: [options.target ?? controlId]
					);
				}

				return base.d1QueryRows(id === controlId ? sharedId : id, sql);
			}
		};
		const getToken = vi.fn(() => Promise.reject(new OwnerLoginRequiredError()));
		const checkAdmin = vi.fn(() => Promise.resolve());
		const result = await settled(
			establishAuthority(
				{ agreed: { config: splitConfig, domain: options.domain } },
				{
					ui: pickerUi(),
					api,
					adminAccess: () => ({
						credentialFor: () => ({ get: getToken, refresh: getToken })
					}),
					checkAdmin,
					signIn: new BoundSignIn(undefined),
					chooseFirstTenantSlug: noSlugPrompt,
					servesCupboard: () => Promise.resolve(true),
					confirmClaim: () => Promise.resolve(true),
					interactive: false
				}
			)
		);
		const described =
			result instanceof ControlDatabaseAuthorityError
				? { kind: 'database-authority' }
				: describeResult(result);
		const kind = z.object({ kind: z.string() }).parse(described).kind;

		expect({
			kind,
			tokenRequests: getToken.mock.calls.length,
			adminChecks: checkAdmin.mock.calls.length
		}).toStrictEqual({
			kind: options.result,
			tokenRequests: options.result === 'admin-token' ? 1 : 0,
			adminChecks: 0
		});
	});

	it.each([
		{
			name: 'the deployed database, without an admin token',
			menuChoices: ['deploy'],
			textEdits: [],
			result: {
				kind: 'admin-token',
				admin,
				url: 'https://cupboard.example.workers.dev/'
			},
			calls: [
				'getScriptConfiguration:cupboard',
				'findD1DatabaseName:cupboard-id',
				'findD1Database:cupboard',
				'd1QueryRows:cupboard-id',
				'd1QueryRows:cupboard-id',
				'findCustomDomain',
				'getWorkersDevSubdomain'
			]
		},
		{
			name: 'another database selected in the plan',
			menuChoices: ['database:cupboard', 'deploy'],
			textEdits: [freshDatabaseName],
			result: {
				kind: 'database',
				boundDatabase: 'cupboard',
				plannedDatabase: 'fresh'
			},
			calls: [
				'getScriptConfiguration:cupboard',
				'findD1DatabaseName:cupboard-id',
				'findD1Database:fresh',
				'd1QueryRows:fresh-id',
				'd1QueryRows:fresh-id',
				'd1QueryRows:cupboard-id',
				'd1QueryRows:cupboard-id'
			]
		}
	])(
		'reads the admin of a claimed deployment from both databases, with $name',
		async ({
			menuChoices,
			textEdits,
			result: expectedResult,
			calls: expectedCalls
		}) => {
			const ui = scriptedUi({ menuChoices, textEdits });
			const agreed = z
				.custom<PlanState>((value) => value !== undefined)
				.parse(
					await reviewPlan(
						{
							accountId: accountId('acc-1'),
							domain: undefined,
							config: deployedConfig
						},
						{
							ui,
							render: () => Promise.resolve({ kind: 'offline' }),
							accounts: () => Promise.resolve(accounts),
							skipReview: false,
							startingPlanFor: () =>
								Promise.resolve({
									config: deployedConfig,
									routedDomains: [],
									isExisting: true
								}),
							requestedDomain: undefined,
							allowDomainChange: false,
							check: () =>
								Promise.resolve({ refusal: undefined, routeWorkers: [] })
						}
					)
				);
			const calls: string[] = [];

			const result = await settled(
				establishAuthority(
					{ agreed },
					{
						ui,
						api: claimedAccount(calls),
						adminAccess: () => ({
							credentialFor: () => ({
								get: () => Promise.reject(new OwnerLoginRequiredError()),
								refresh: () => Promise.reject(new OwnerLoginRequiredError())
							}),
							storedSessionFor: () => Promise.resolve(undefined)
						}),
						checkAdmin: () => {
							calls.push('checkAdmin');
							return Promise.resolve();
						},
						signIn: signInWith({}, () => {
							calls.push('login');
						}),
						chooseFirstTenantSlug: noSlugPrompt,
						servesCupboard: () => Promise.resolve(true),
						confirmClaim: () => {
							calls.push('confirmClaim');
							return Promise.resolve(true);
						},
						interactive: true
					}
				)
			);

			expect({
				agreedDatabase: collectResources(agreed.config).d1Databases,
				result: describeResult(result),
				// Only reads ran. The run did not log in or create a claim secret.
				calls
			}).toStrictEqual({
				agreedDatabase: [menuChoices.length > 1 ? 'fresh' : 'cupboard'],
				result: expectedResult,
				calls: expectedCalls
			});
		}
	);

	it.each([
		{
			name: 'the deployment record, not from a domain routed in the dashboard',
			recordedUrl: 'https://cupboard.example.workers.dev',
			currentUrl: 'https://cupboard.example.workers.dev/',
			// The plan's domain already serves the deployment, so the move is
			// checked there too.
			checks: [
				'checkAdmin:https://cupboard.example.workers.dev/',
				'servesCupboard:https://cache.example.com/',
				'checkAdmin:https://cache.example.com/'
			],
			warnings: 0
		},
		{
			// The upload recorded the new URL, and the move failed before the
			// new custom domain was routed.
			name: 'the routed domain when nothing routes the recorded URL',
			recordedUrl: 'https://new.example.com',
			currentUrl: 'https://cache.example.com/',
			checks: ['checkAdmin:https://cache.example.com/'],
			warnings: 1
		}
	])(
		'takes the current URL from $name',
		async ({
			recordedUrl,
			currentUrl,
			checks: expectedChecks,
			warnings: expectedWarnings
		}) => {
			const calls: string[] = [];
			const accessBases: string[] = [];
			const warnings: string[] = [];
			const wildcardToken = `e30.${Buffer.from(
				JSON.stringify({
					authorization_details: [{ type: 'cupboard_wildcard' }]
				})
			).toBase64({ alphabet: 'base64url', omitPadding: true })}.signature`;

			const authority = await establishAuthority(
				{
					agreed: { config: deployedConfig, domain: 'cache.example.com' }
				},
				{
					ui: {
						...pickerUi(),
						warn: (message) => {
							warnings.push(message);
						}
					},
					api: claimedAccount(calls, {
						routedDomain: 'cache.example.com',
						recordedUrl
					}),
					adminAccess: (deploymentUrl) => {
						accessBases.push(deploymentUrl.href);

						return {
							credentialFor: () => ({
								get: () => Promise.resolve(wildcardToken),
								refresh: () => Promise.resolve(wildcardToken)
							}),
							storedSessionFor: () => Promise.resolve(undefined)
						};
					},
					checkAdmin: (url) => {
						calls.push(`checkAdmin:${url.href}`);
						return Promise.resolve();
					},
					signIn: new BoundSignIn(undefined),
					chooseFirstTenantSlug: noSlugPrompt,
					servesCupboard: (url) => {
						calls.push(`servesCupboard:${url.href}`);
						return Promise.resolve(true);
					},
					confirmClaim: () => Promise.resolve(true),
					interactive: false
				}
			);

			expect({
				kind: authority.kind,
				accessBases,
				checks: calls.filter(
					(call) =>
						call.startsWith('checkAdmin') || call.startsWith('servesCupboard')
				),
				warnings: warnings.length
			}).toStrictEqual({
				kind: 'admin',
				accessBases: [currentUrl],
				checks: expectedChecks,
				warnings: expectedWarnings
			});
		}
	);

	it.each([
		{
			name: 'another database in the plan',
			database: 'fresh',
			result: { kind: 'control-worker', admin, adminDatabase: 'cupboard' }
		},
		{
			name: 'the same database in the plan',
			database: 'cupboard',
			result: { kind: 'control-worker', admin, adminDatabase: 'cupboard' }
		}
	])(
		"reads the admin from the tenant Worker's database when the control Worker was deleted, with $name",
		async ({ database, result: expectedResult }) => {
			const config = parseDeploymentConfig(
				`{
					"name": "cupboard",
					"compatibility_date": "2026-05-15",
					"d1_databases": [{ "binding": "CUPBOARD_DB", "database_name": "${database}" }]
				}`,
				`{
					"name": "cupboard-tenant",
					"compatibility_date": "2026-05-15",
					"d1_databases": [{ "binding": "CUPBOARD_DB", "database_name": "${database}" }]
				}`
			);
			const calls: string[] = [];

			const result = await settled(
				establishAuthority(
					{ agreed: { config, domain: undefined } },
					{
						ui: pickerUi(),
						api: claimedAccount(calls, { isControlDeleted: true }),
						adminAccess: () => updateAccess,
						checkAdmin: () => {
							calls.push('checkAdmin');
							return Promise.resolve();
						},
						signIn: signInWith({}, () => {
							calls.push('login');
						}),
						chooseFirstTenantSlug: noSlugPrompt,
						servesCupboard: () => Promise.resolve(true),
						confirmClaim: () => Promise.resolve(true),
						interactive: true
					}
				)
			);

			expect({
				result: describeResult(result),
				calls: calls.filter(
					(call) =>
						call.startsWith('getScriptConfiguration') ||
						call === 'login' ||
						call === 'checkAdmin'
				)
			}).toStrictEqual({
				result: expectedResult,
				calls: [
					'getScriptConfiguration:cupboard',
					'getScriptConfiguration:cupboard-tenant'
				]
			});
		}
	);
});

const updateAccess: AdminAccess = {
	credentialFor: () => labelledProvider('admin-jwt'),
	storedSessionFor: () => Promise.resolve(undefined)
};
const updateAuthority: DeployAuthority = {
	kind: 'admin',
	admin: principal('https://idp.example.test', 'a', 'c'),
	access: updateAccess
};
const bootstrapAuthority: DeployAuthority = {
	kind: 'bootstrap',
	claimSecret: claimSecretSchema.parse('claim-1'),
	signIn: new BoundSignIn(undefined),
	claimant: firstClaimant
};
const unclaimedAuthority: DeployAuthority = { kind: 'unclaimed' };

type FirstCacheOptions = Pick<DeployCliOptions, 'cache' | 'access'>;

describe('requireFirstCacheAccess', () => {
	it.each([
		{
			name: 'with --cache and --access',
			options: {
				cache: 'builds',
				access: 'public'
			} satisfies FirstCacheOptions,
			interactive: false,
			refusal: undefined
		},
		{
			name: 'with --cache alone',
			options: { cache: 'builds' },
			interactive: false,
			refusal: FirstCacheAccessRequiredError
		},
		{
			name: 'with --access alone',
			options: { access: 'public' } satisfies FirstCacheOptions,
			interactive: false,
			refusal: FirstCacheSlugRequiredError
		},
		{
			name: 'with --cache alone at a terminal',
			options: { cache: 'builds' },
			interactive: true,
			refusal: undefined
		},
		{
			name: 'with --access alone at a terminal',
			options: { access: 'public' } satisfies FirstCacheOptions,
			interactive: true,
			refusal: undefined
		},
		{
			name: 'without --cache',
			options: {},
			interactive: false,
			refusal: undefined
		}
	])('checks a run $name', ({ options, interactive, refusal: expected }) => {
		let refusal: unknown;

		try {
			requireFirstCacheAccess(options, interactive);
		} catch (error) {
			refusal = error;
		}

		expect(refusal?.constructor).toBe(expected);
	});
});

describe('unclaimedFirstCacheNote', () => {
	it.each([
		{
			name: 'an unclaimed run with --cache',
			authority: unclaimedAuthority,
			options: { cache: 'builds' },
			hasNote: true
		},
		{
			name: 'an unclaimed run with --access',
			authority: unclaimedAuthority,
			options: { access: 'private' } satisfies FirstCacheOptions,
			hasNote: true
		},
		{
			name: 'an unclaimed run without either',
			authority: unclaimedAuthority,
			options: {},
			hasNote: false
		},
		{
			name: 'a first deploy at a terminal',
			authority: bootstrapAuthority,
			options: { cache: 'builds' },
			hasNote: false
		},
		{
			name: 'an update',
			authority: updateAuthority,
			options: { cache: 'builds' },
			hasNote: false
		}
	])(
		'returns the ignored-options note only for an unclaimed run ($name)',
		({ authority, options, hasNote }) => {
			const note = unclaimedFirstCacheNote(authority, options);

			if (hasNote) {
				expect({
					mentionsCache: note?.includes('--cache'),
					mentionsAccess: note?.includes('--access')
				}).toStrictEqual({ mentionsCache: true, mentionsAccess: true });
			} else {
				expect(note).toBeUndefined();
			}
		}
	);
});

describe('tenantMigratorFor', () => {
	it.each([
		{ name: 'a first deploy', authority: bootstrapAuthority },
		{ name: 'an unclaimed deploy', authority: unclaimedAuthority }
	])('migrates no tenants on $name', ({ authority }) => {
		expect(
			tenantMigratorFor(authority, () => Promise.resolve())
		).toBeUndefined();
	});

	it('migrates tenants on an update with its admin access', async () => {
		const steps: unknown[] = [];
		const migrate = tenantMigratorFor(updateAuthority, (access, step) => {
			steps.push({
				isUpdateAccess: access === updateAccess,
				step
			});
			return Promise.resolve();
		});

		await migrate?.(localStep(3));

		expect(steps).toStrictEqual([{ isUpdateAccess: true, step: localStep(3) }]);
	});
});

describe('removeLeftoverClaimSecret', () => {
	it.each([
		{
			name: 'an update with a leftover secret',
			authority: updateAuthority,
			secrets: ['CUPBOARD_SIGNUP_SECRET'],
			deleted: ['cupboard:CUPBOARD_SIGNUP_SECRET'],
			reads: 1
		},
		{
			name: 'an update without a leftover secret',
			authority: updateAuthority,
			secrets: ['CONTROL_KEY_WRAP_SECRET'],
			deleted: [],
			reads: 1
		},
		{
			name: 'a first deploy',
			authority: bootstrapAuthority,
			secrets: ['CUPBOARD_SIGNUP_SECRET'],
			deleted: [],
			reads: 0
		},
		{
			name: 'an unclaimed deploy',
			authority: unclaimedAuthority,
			secrets: ['CUPBOARD_SIGNUP_SECRET'],
			deleted: ['cupboard:CUPBOARD_SIGNUP_SECRET'],
			reads: 1
		}
	])(
		'removes a leftover claim secret except on a first deploy ($name)',
		async ({
			authority,
			secrets,
			deleted: expectedDeleted,
			reads: expectedReads
		}) => {
			const deleted: string[] = [];
			let reads = 0;

			await removeLeftoverClaimSecret(authority, {
				ui: pickerUi(),
				api: {
					deleteSecret: (scriptName, name) => {
						deleted.push(`${scriptName}:${name}`);
						return Promise.resolve();
					}
				},
				controlScriptName: scriptNameSchema.parse('cupboard'),
				controlSecrets: () => {
					reads += 1;
					return Promise.resolve(secrets);
				}
			});

			expect({ deleted, reads }).toStrictEqual({
				deleted: expectedDeleted,
				reads: expectedReads
			});
		}
	);
});

describe('removeLeftoverClaimSecret failures', () => {
	it('warns and continues when the leftover secret cannot be removed', async () => {
		const warnings: string[] = [];

		await removeLeftoverClaimSecret(updateAuthority, {
			ui: {
				...pickerUi(),
				warn: (message) => {
					warnings.push(message);
				}
			},
			api: {
				deleteSecret: () =>
					Promise.reject(new Error('Cloudflare is unavailable'))
			},
			controlScriptName: scriptNameSchema.parse('cupboard'),
			controlSecrets: () => Promise.resolve(['CUPBOARD_SIGNUP_SECRET'])
		});

		expect({
			count: warnings.length,
			namesSecret: warnings[0]?.includes('CUPBOARD_SIGNUP_SECRET'),
			namesWorker: warnings[0]?.includes('cupboard')
		}).toStrictEqual({ count: 1, namesSecret: true, namesWorker: true });
	});
});

describe('requireGithubOidcForAudience', () => {
	it.each([
		{
			name: '--audience with --github-oidc',
			options: { audience: audienceSchema.parse('ci'), githubOidc: true },
			isRefused: false
		},
		{
			name: '--audience alone',
			options: { audience: audienceSchema.parse('ci') },
			isRefused: true
		},
		{ name: 'neither option', options: {}, isRefused: false }
	])('checks a run with $name', ({ options, isRefused }) => {
		let refusal: unknown;

		try {
			requireGithubOidcForAudience(options);
		} catch (error) {
			refusal = error;
		}

		if (isRefused) {
			expect(refusal).toBeInstanceOf(AudienceWithoutGithubOidcError);
		} else {
			expect(refusal).toBeUndefined();
		}
	});
});

describe('claimantLabel', () => {
	it.each([
		{
			name: 'a display name',
			claimant: {
				...principal('https://dash.cloudflare.com', 'cf-1', 'cupboard-client'),
				displayName: 'ada@example.com'
			},
			label:
				'ada@example.com (issuer https://dash.cloudflare.com, subject cf-1, audience cupboard-client)'
		},
		{
			name: 'no display name',
			claimant: {
				...principal('https://idp.example.test', 'founder', 'cupboard-cli'),
				displayName: undefined
			},
			label:
				'founder (issuer https://idp.example.test, subject founder, audience cupboard-cli)'
		}
	])('shows a claimant with $name', ({ claimant, label }) => {
		expect(claimantLabel(claimant)).toBe(label);
	});
});

describe('isVersionServed', () => {
	const serverError = new CupboardHttpError('GET', '/_version', 503, '');

	it.each([
		{ name: 'a build', version: () => Promise.resolve('v-1'), result: true },
		{
			name: 'an unreachable host',
			version: () =>
				Promise.reject(
					new UnreachableHostError(
						'cache.example.com',
						new TypeError('fetch failed')
					)
				),
			result: false
		},
		{
			name: 'a 404',
			version: () =>
				Promise.reject(new CupboardHttpError('GET', '/_version', 404, '')),
			result: false
		},
		{
			name: 'a server error',
			version: () => Promise.reject(serverError),
			result: serverError
		}
	])('reports $name', async ({ version, result }) => {
		expect(await settled(isVersionServed(version))).toBe(result);
	});
});

describe('endBeforeReady', () => {
	it.each([
		{
			name: 'fails a first deploy, which leaves the deployment without an admin',
			authority: bootstrapAuthority,
			result: {
				url: 'https://cache.example.com',
				reason: 'stopped-before-claim'
			},
			outros: []
		},
		{
			name: 'succeeds for an update',
			authority: updateAuthority,
			result: undefined,
			outros: ['Uploaded; deployment availability has not been confirmed.']
		}
	])('$name', ({ authority, result, outros: expectedOutros }) => {
		const outros: string[] = [];
		let failure: unknown;

		try {
			endBeforeReady(
				{
					outro: (message) => {
						outros.push(message);
					}
				},
				authority,
				'https://cache.example.com'
			);
		} catch (error) {
			failure = error;
		}

		expect({
			result:
				failure instanceof DeploymentUnclaimedError
					? { url: failure.url, reason: failure.reason }
					: failure,
			outros
		}).toStrictEqual({ result, outros: expectedOutros });
	});
});

describe('claimServerFault', () => {
	const url = new URL('https://cache.example.com');

	it.each([
		{
			name: 'a 500',
			error: new DeploymentClaimFailedError(url, 'HTTP 500', 500, 'ray-1'),
			fault: 'from the error'
		},
		{
			name: 'a 409',
			error: new DeploymentClaimFailedError(url, 'HTTP 409', 409, undefined),
			fault: undefined
		},
		{ name: 'another error', error: new Error('boom'), fault: undefined }
	])(
		'returns a log lookup only for a 5xx claim failure ($name)',
		({ error, fault }) => {
			expect(claimServerFault(error)).toStrictEqual(
				fault === undefined
					? undefined
					: {
							message: error.message,
							ray: 'ray-1',
							url: 'https://cache.example.com'
						}
			);
		}
	);
});

describe('establishAuthority on a first deploy', () => {
	const firstConfig = parseDeploymentConfig(
		`{
			"name": "cupboard",
			"compatibility_date": "2026-05-15",
			"d1_databases": [{ "binding": "CUPBOARD_DB", "database_name": "cupboard" }]
		}`,
		`{
			"name": "cupboard-tenant",
			"compatibility_date": "2026-05-15",
			"d1_databases": [{ "binding": "CUPBOARD_DB", "database_name": "cupboard" }]
		}`
	);
	const claimantClaims = {
		iss: 'https://idp.example.test',
		sub: 'founder',
		aud: 'cupboard-cli',
		name: 'Ada'
	};

	it.each([
		{ name: 'confirmed', isConfirmed: true, kind: 'bootstrap' },
		{ name: 'declined', isConfirmed: false, kind: 'declined' }
	])(
		'shows the claimant before the claim, then continues or stops ($name)',
		async ({ isConfirmed, kind }) => {
			const infos: string[] = [];
			const asked: unknown[] = [];

			const authority = await establishAuthority(
				{
					agreed: { config: firstConfig, domain: undefined }
				},
				{
					ui: {
						...pickerUi(),
						info: (message) => {
							infos.push(message);
						}
					},
					api: {
						findD1Database: () => Promise.resolve(undefined),
						findD1DatabaseName: () => Promise.resolve(undefined),
						d1QueryRows: () => Promise.resolve([]),
						findCustomDomain: () => Promise.resolve(undefined),
						listCustomDomains: () => Promise.resolve([]),
						getWorkersDevSubdomain: () => Promise.resolve('example'),
						getScriptConfiguration: () => Promise.resolve(undefined)
					},
					adminAccess: () => updateAccess,
					checkAdmin: () => Promise.resolve(),
					servesCupboard: () => Promise.resolve(true),
					signIn: signInWith(claimantClaims),
					chooseFirstTenantSlug: () => Promise.resolve('acme'),
					confirmClaim: (claimant) => {
						asked.push(claimant);
						return Promise.resolve(isConfirmed);
					},
					interactive: true
				}
			);

			const claimant = {
				...principal('https://idp.example.test', 'founder', 'cupboard-cli'),
				displayName: 'Ada'
			};

			expect({
				kind: authority.kind,
				infoCount: infos.length,
				showsClaimant: infos[0]?.includes(claimantLabel(claimant)),
				asked
			}).toStrictEqual({
				kind,
				infoCount: 1,
				showsClaimant: true,
				asked: [claimant]
			});
		}
	);
});

describe('deployAndOnboard', () => {
	const cancelled: OnboardOutcome = {
		kind: 'cancelled',
		url: 'https://cache.example.com'
	};

	type FailingStep =
		| 'removing a leftover secret'
		| 'the upload'
		| 'onboarding before the claim'
		| 'nothing';
	const authorities: readonly (readonly [string, DeployAuthority])[] = [
		['a first deploy', bootstrapAuthority],
		['an update', updateAuthority],
		['an unclaimed deploy', unclaimedAuthority]
	];
	const failingSteps: readonly FailingStep[] = [
		'removing a leftover secret',
		'the upload',
		'onboarding before the claim',
		'nothing'
	];

	it.each(
		authorities.flatMap(([authorityName, authority]) =>
			failingSteps.map((failingStep) => ({
				name: `${authorityName} when ${failingStep} fails`,
				authority,
				failingStep
			}))
		)
	)('removes the claim secret on $name', async ({ authority, failingStep }) => {
		const calls: string[] = [];
		const injected = new Error(`${failingStep} failed`);
		const step = (name: FailingStep, call: string): Promise<void> => {
			calls.push(call);
			return name === failingStep
				? Promise.reject(injected)
				: Promise.resolve();
		};

		const result = await rejectionOf(
			deployAndOnboard(authority, {
				removeLeftoverClaimSecret: () =>
					step('removing a leftover secret', 'removeLeftover'),
				deploy: () => step('the upload', 'deploy'),
				removeClaimSecret: () => {
					calls.push('removeClaimSecret');
					return Promise.resolve();
				},
				onboard: async (removeClaimSecretOnce) => {
					await step('onboarding before the claim', 'onboard');

					// The claim on a first deploy removes the secret itself, so the
					// `finally` must not remove it a second time.
					if (authority.kind === 'bootstrap') {
						await removeClaimSecretOnce();
					}

					return cancelled;
				}
			})
		);

		const expectedSteps = {
			'removing a leftover secret': ['removeLeftover'],
			'the upload': ['removeLeftover', 'deploy'],
			'onboarding before the claim': ['removeLeftover', 'deploy', 'onboard'],
			nothing: ['removeLeftover', 'deploy', 'onboard']
		}[failingStep];
		const secretRemovals =
			authority.kind === 'bootstrap' ? ['removeClaimSecret'] : [];

		// The run fails with the injected error itself, so a `finally` that
		// replaced it would fail the test.
		expect({
			rejection: result === injected ? 'injected' : result,
			calls
		}).toStrictEqual({
			rejection: failingStep === 'nothing' ? undefined : 'injected',
			calls: [...expectedSteps, ...secretRemovals]
		});
	});

	it('fails a deploy that leaves the deployment without an admin', async () => {
		const calls: string[] = [];
		const record = (call: string) => (): Promise<void> => {
			calls.push(call);
			return Promise.resolve();
		};

		const result = await rejectionOf(
			deployAndOnboard(unclaimedAuthority, {
				removeLeftoverClaimSecret: record('removeLeftover'),
				deploy: record('deploy'),
				removeClaimSecret: record('removeClaimSecret'),
				onboard: () => {
					calls.push('onboard');
					return Promise.resolve({
						kind: 'unclaimed',
						url: 'https://cache.example.com'
					});
				}
			})
		);

		expect({
			result:
				result instanceof DeploymentUnclaimedError
					? { url: result.url, reason: result.reason }
					: result,
			calls
		}).toStrictEqual({
			result: { url: 'https://cache.example.com', reason: 'no-terminal' },
			calls: ['removeLeftover', 'deploy', 'onboard']
		});
	});
});

/**
The release's Workers configuration and D1 migrations, with empty bundles.
*/
async function releaseArtifact(): Promise<
	Awaited<ReturnType<typeof buildArtifactFromTree>>
> {
	const server = new URL('../../../server/', import.meta.url);
	const source = (file: string) => readFile(new URL(file, server), 'utf8');
	const migrations = async (directory: string) => {
		const entries = await readdir(new URL(directory, server));
		const names = entries.filter((name) => name.endsWith('.sql'));

		return parseD1Migrations(
			await Promise.all(
				names.map(async (name) => ({
					name,
					sql: await source(`${directory}/${name}`)
				}))
			)
		);
	};
	const shared = await migrations('drizzle-d1');

	return {
		config: parseDeploymentConfig(
			await source('wrangler.jsonc'),
			await source('wrangler.tenant.jsonc')
		),
		controlBundle: { mainModule: 'worker.js', code: '' },
		tenantBundle: { mainModule: 'tenant-worker.js', code: '' },
		d1Migrations: shared,
		d1MigrationSets: {
			CUPBOARD_DB: shared,
			CONTROL_DB: await migrations('drizzle-control-d1')
		},
		buildVersion: 'v0.0.0-test'
	};
}

describe('executeDeploy plan checks', () => {
	interface FlowAccount {
		readonly scripts?: Readonly<Record<string, readonly unknown[]>>;
		/**
		Each existing D1 database, by name: its tables, and the names that its
		`d1_migrations` table records.
		*/
		readonly databases?: Readonly<
			Record<
				string,
				{
					readonly tables: readonly string[];
					readonly migrations?: readonly string[];
					/**
					The columns of the `tenant` table. A query of a column that
					it does not have fails, as D1 does.
					*/
					readonly tenantColumns?: readonly string[];
				}
			>
		>;
		readonly customDomainWorker?: string;
	}

	/**
	A Cloudflare account that answers the deploy's reads from `account` and
	records every script it reads and every write that the deploy attempts.
	*/
	function flowApi(account: FlowAccount): {
		api: CloudflareApi;
		reads: string[];
		writes: string[];
	} {
		const reads: string[] = [];
		const writes: string[] = [];
		const write = (method: string) => () => {
			writes.push(method);
			return Promise.reject(new Error(`unexpected write ${method}`));
		};
		const api: CloudflareApi = {
			listAccounts: () => Promise.resolve(accounts),
			listAccountSubscriptions: () =>
				Promise.resolve({ kind: 'listed' as const, subscriptions: [] }),
			r2BucketExists: () => Promise.resolve(false),
			findR2Bucket: () => Promise.resolve(undefined),
			findKvNamespace: () => Promise.resolve(undefined),
			findQueue: () => Promise.resolve(undefined),
			listScriptNames: () =>
				Promise.resolve(
					Object.keys(account.scripts ?? {}).map((name) =>
						scriptNameSchema.parse(name)
					)
				),
			ensureR2Bucket: write('ensureR2Bucket'),
			ensureStagingLifecycleRule: write('ensureStagingLifecycleRule'),
			findD1Database: (name) =>
				Promise.resolve(
					account.databases?.[name] === undefined
						? undefined
						: databaseIdSchema.parse(name)
				),
			findD1DatabaseName: () => Promise.resolve(undefined),
			ensureD1Database: write('ensureD1Database'),
			ensureKvNamespace: write('ensureKvNamespace'),
			ensureQueue: write('ensureQueue'),
			findConsumerDeadLetterQueue: () => Promise.resolve(undefined),
			d1QueryBatch: write('d1QueryBatch'),
			d1QueryRows: (id, sql) => {
				const database = account.databases?.[id];

				if (
					sql.startsWith("SELECT name FROM sqlite_master WHERE type = 'table'")
				) {
					return Promise.resolve([...(database?.tables ?? [])]);
				}

				if (sql.includes("pragma_table_info('tenant')")) {
					return Promise.resolve([...(database?.tenantColumns ?? [])]);
				}

				if (
					sql.includes('FROM tenant WHERE status') &&
					database?.tenantColumns?.includes('status') !== true
				) {
					return Promise.reject(new Error('no such column: status'));
				}

				if (sql.includes('FROM tenant')) {
					return Promise.resolve(['1']);
				}

				return Promise.resolve(
					sql === 'SELECT name FROM d1_migrations;'
						? [...(database?.migrations ?? [])]
						: []
				);
			},
			getScriptConfiguration: (scriptName) => {
				reads.push(scriptName);
				const bindings = account.scripts?.[scriptName];

				return Promise.resolve(
					bindings === undefined
						? undefined
						: {
								bindings,
								cacheEnabled: false,
								crossVersionCache: false,
								logSamplingRate: 1,
								traceSamplingRate: 1,
								tracesEnabled: false,
								observabilityEnabled: true,
								logsEnabled: true,
								invocationLogs: false
							}
				);
			},
			uploadScript: write('uploadScript'),
			listDeployedVersions: () => Promise.resolve([]),
			ensureQueueConsumer: write('ensureQueueConsumer'),
			listSchedules: () => Promise.resolve([]),
			ensureSchedules: write('ensureSchedules'),
			putSecret: write('putSecret'),
			deleteSecret: write('deleteSecret'),
			listScriptSecrets: (scriptName) => {
				reads.push(scriptName);
				return Promise.resolve([]);
			},
			findZoneId: () => Promise.resolve(undefined),
			findCustomDomain: () => Promise.resolve(undefined),
			listCustomDomains: (scriptName) =>
				Promise.resolve(
					account.customDomainWorker === scriptName ? ['cache.example.com'] : []
				),
			findHostnameWorkers: (_hostname, zoneId) =>
				Promise.resolve({
					customDomain:
						account.customDomainWorker === undefined
							? undefined
							: scriptNameSchema.parse(account.customDomainWorker),
					routes: zoneId === undefined ? { kind: 'zone-unavailable' } : []
				}),
			setCustomDomain: write('setCustomDomain'),
			listTokenPermissionGroups: () => Promise.resolve([]),
			findApiTokenId: () => Promise.resolve(undefined),
			createApiToken: write('createApiToken'),
			rollApiTokenSecret: write('rollApiTokenSecret'),
			getWorkersDevSubdomain: () => Promise.resolve('example'),
			setWorkersDevRoutes: write('setWorkersDevRoutes'),
			queryWorkerLogs: () => Promise.resolve([])
		};

		return { api, reads, writes };
	}

	/**
	Runs the deploy against `account` until it fails, and returns the error,
	the scripts that it read, the writes that it attempted and the warnings
	that it printed. `flowApi` rejects every write.
	*/
	async function deployAgainst(
		account: FlowAccount,
		options: Partial<DeployCliOptions>
	): Promise<{
		outcome: unknown;
		reads: string[];
		writes: string[];
		warnings: string[];
	}> {
		const warnings: string[] = [];
		const { api, reads, writes } = flowApi(account);
		vi.mocked(buildArtifactFromTree).mockResolvedValue(await releaseArtifact());
		vi.mocked(resolveCloudflare).mockResolvedValue({
			client: new Cloudflare({ apiToken: 'test' }),
			clientWithSignal: () => new Cloudflare({ apiToken: 'test' }),
			api,
			accountId: accountId('acc-1'),
			credentialSource: 'environment',
			subject: undefined,
			loginIdToken: undefined
		});
		vi.spyOn(deployUi, 'createDeployUi').mockReturnValue({
			...scriptedUi({}),
			interactive: false,
			warn: (message) => {
				warnings.push(message);
			}
		});
		let outcome: unknown;

		try {
			await executeDeploy({
				oidcIssuer: 'https://dash.cloudflare.com',
				clientId: 'client',
				yes: true,
				workersPlan: 'paid',
				...options
			});
		} catch (error) {
			outcome = error;
		} finally {
			vi.restoreAllMocks();
		}

		return { outcome, reads, writes, warnings };
	}

	const staging = { deploymentName: deploymentNameSchema.parse('staging') };
	const stagingScripts = ['staging', 'staging-tenant'];

	it.each<
		[string, Partial<DeployCliOptions>, FlowAccount, Error, readonly string[]]
	>([
		[
			'an unrelated Worker with the derived control Worker name',
			staging,
			{ scripts: { staging: [{ type: 'kv_namespace', name: 'CACHE' }] } },
			new UnrecognisedWorkerError(scriptNameSchema.parse('staging')),
			stagingScripts
		],
		[
			'an unrelated Worker with the derived tenant Worker name',
			{ deploymentName: deploymentNameSchema.parse('api') },
			{ scripts: { 'api-tenant': [{ type: 'kv_namespace', name: 'CACHE' }] } },
			new UnrecognisedWorkerError(scriptNameSchema.parse('api-tenant')),
			['api', 'api-tenant']
		],
		[
			'an unrelated database with the derived database name',
			staging,
			{ databases: { staging: { tables: ['users'] } } },
			new UnrecognisedDatabaseError('staging', '0000_blob_state.sql'),
			stagingScripts
		],
		[
			'an unrelated database whose tenant table the plan cannot read',
			staging,
			{
				databases: {
					staging: { tables: ['tenant'], tenantColumns: ['id'] }
				}
			},
			new UnrecognisedDatabaseError('staging', '0000_blob_state.sql'),
			stagingScripts
		],
		[
			'a database that Wrangler migrated with other migrations',
			staging,
			{
				databases: {
					staging: {
						tables: ['d1_migrations', 'users'],
						migrations: ['0000_users.sql']
					}
				}
			},
			new UnrecognisedDatabaseError('staging', '0000_blob_state.sql'),
			stagingScripts
		],
		[
			"another Worker's custom domain",
			{ ...staging, domain: 'cache.example.com' },
			{ customDomainWorker: 'cupboard' },
			new DomainServedByOtherWorkerError(
				'cache.example.com',
				scriptNameSchema.parse('cupboard')
			),
			stagingScripts
		]
	])(
		'refuses %s once, before any change to the account',
		async (_name, options, account, expected, scripts) => {
			const { outcome, reads, writes, warnings } = await deployAgainst(
				account,
				options
			);

			expect({
				outcome,
				writes,
				scripts: [...new Set(reads)].toSorted((left, right) =>
					left.localeCompare(right)
				),
				repeated: warnings.filter((warning) => warning === expected.message)
			}).toStrictEqual({
				outcome: expected,
				writes: [],
				scripts,
				repeated: []
			});
		}
	);

	it('warns that the routes were not checked for a kept domain in a zone that the token cannot see', async () => {
		const { outcome, writes, warnings } = await deployAgainst(
			{ customDomainWorker: 'cupboard' },
			{ domain: 'cache.example.com' }
		);

		// The plan is accepted, so the deploy goes on to the R2 credentials,
		// which this run does not have.
		expect({
			outcome,
			writes,
			routeWarnings: warnings.filter((warning) =>
				warning.startsWith('The Cloudflare token')
			)
		}).toStrictEqual({
			outcome: new R2CredentialsRequiredError(),
			writes: [],
			routeWarnings: [
				'The Cloudflare token cannot see a zone for cache.example.com, so the plan cannot show which Workers run in front of the deployment. Give the token Zone: Read and Workers Routes: Read on that zone so that the plan can check the routes.'
			]
		});
	});
});
