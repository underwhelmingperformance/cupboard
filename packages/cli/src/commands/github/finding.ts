/**
A check's result. A `warning` passes the check but reports something that the
user should change.
*/
export type CheckStatus = 'ok' | 'warning' | 'failed' | 'unverified';

/**
Whether a finding with `status` lets the check pass.
*/
export function isPassingStatus(status: CheckStatus): boolean {
	return status === 'ok' || status === 'warning';
}

export interface SerialisedCheckFinding {
	readonly check: string;
	readonly status: CheckStatus;
	readonly detail?: string;
}

export abstract class CheckFinding {
	abstract readonly status: CheckStatus;
	public readonly check: string;

	constructor(check: string) {
		this.check = check;
	}

	abstract detail(): string | undefined;

	humanDetail(): string | undefined {
		return this.detail();
	}

	render(): string {
		const detail = this.humanDetail();

		return detail === undefined ? this.status : `${this.status}: ${detail}`;
	}

	toJSON(): SerialisedCheckFinding {
		const detail = this.detail();

		return {
			check: this.check,
			status: this.status,
			...(detail !== undefined && { detail })
		};
	}
}

export abstract class FailedCheckFinding extends CheckFinding {
	readonly status = 'failed' as const;
}

export class ReadAuthenticationUnverifiedFinding extends CheckFinding {
	readonly status = 'unverified' as const;
	public readonly resource: 'cache' | 'view';

	constructor(resource: 'cache' | 'view') {
		super('read authentication');
		this.resource = resource;
	}

	detail(): string {
		return `the workflow's ${this.resource} access-key wiring is inherited or ambiguous`;
	}
}

export class ReadAuthenticationConfiguredFinding extends CheckFinding {
	readonly status = 'ok' as const;
	public readonly resource: 'cache' | 'view';
	constructor(resource: 'cache' | 'view') {
		super('read authentication');
		this.resource = resource;
	}

	detail(): string {
		return `the workflow declares a ${this.resource} access key; secret values are not inspected`;
	}
}

export class PassedCheckFinding extends CheckFinding {
	readonly status = 'ok' as const;

	detail(): undefined {
		return;
	}
}

export class BranchWorkflowTrustFinding extends CheckFinding {
	readonly status = 'ok' as const;
	public readonly reference: string;

	constructor(reference: string) {
		super('branch workflow trust');
		this.reference = reference;
	}

	detail(): string {
		return `${this.reference}; trust rules accept future edits to this branch workflow`;
	}
}

export class ReuseViewMissingFinding extends FailedCheckFinding {
	public readonly view: string;
	constructor(check: string, view: string) {
		super(check);
		this.view = view;
	}

	detail(): string {
		return `the ${this.view} view is not defined`;
	}
}

export class ReuseViewSelectorsMismatchFinding extends FailedCheckFinding {
	public readonly cachePrefix: string;
	constructor(check: string, cachePrefix: string) {
		super(check);
		this.cachePrefix = cachePrefix;
	}

	detail(): string {
		return `stored selectors differ from the single ${this.cachePrefix} prefix setup would write`;
	}
}

export class ReuseViewUnreadableFinding extends FailedCheckFinding {
	public readonly view: string;
	constructor(check: string, view: string) {
		super(check);
		this.view = view;
	}

	detail(): string {
		return `could not read nix-cache-info from the ${this.view} view`;
	}
}

export class ReuseViewStoreDirectoryMismatchFinding extends FailedCheckFinding {
	public readonly viewStoreDirectory: string;
	public readonly destinationStoreDirectory: string;
	constructor(
		check: string,
		viewStoreDirectory: string,
		destinationStoreDirectory: string
	) {
		super(check);
		this.viewStoreDirectory = viewStoreDirectory;
		this.destinationStoreDirectory = destinationStoreDirectory;
	}

	detail(): string {
		return `view advertises store directory ${this.viewStoreDirectory}; the destination advertises ${this.destinationStoreDirectory}`;
	}
}

export class ReuseViewPriorityInsufficientFinding extends FailedCheckFinding {
	public readonly viewPriority: number;
	public readonly destinationPriority: number;
	constructor(
		check: string,
		viewPriority: number,
		destinationPriority: number
	) {
		super(check);
		this.viewPriority = viewPriority;
		this.destinationPriority = destinationPriority;
	}

	detail(): string {
		return `view priority ${String(this.viewPriority)} does not exceed the destination's ${String(this.destinationPriority)}`;
	}
}

export class ReuseViewCacheAccessMismatchFinding extends FailedCheckFinding {
	public readonly viewName: string;
	public readonly viewAccess: string;
	public readonly cacheNames: readonly string[];
	public readonly cacheAccess: string;
	constructor(
		check: string,
		viewName: string,
		viewAccess: string,
		cacheNames: readonly string[],
		cacheAccess: string
	) {
		super(check);
		this.viewName = viewName;
		this.viewAccess = viewAccess;
		this.cacheNames = cacheNames;
		this.cacheAccess = cacheAccess;
	}

	detail(): string {
		return `${this.cacheNames.join(', ')} ${this.cacheNames.length === 1 ? 'is' : 'are'} ${this.cacheAccess}; the ${this.viewName} view aggregates only ${this.viewAccess} caches, so the view never serves ${this.cacheNames.length === 1 ? 'it' : 'them'}`;
	}
}

export class ReuseViewAccessModeMismatchFinding extends FailedCheckFinding {
	public readonly viewName: string;
	public readonly viewAccess: string;
	public readonly requestedAccess: string;
	public readonly source: 'workflow-input' | 'tenant-default';
	constructor(
		check: string,
		viewName: string,
		viewAccess: string,
		requestedAccess: string,
		source: 'workflow-input' | 'tenant-default' = 'workflow-input'
	) {
		super(check);
		this.viewName = viewName;
		this.viewAccess = viewAccess;
		this.requestedAccess = requestedAccess;
		this.source = source;
	}

	detail(): string {
		const selection =
			this.source === 'workflow-input'
				? `the workflow's cache-access-mode input selects ${this.requestedAccess}. Use a view with ${this.requestedAccess} access, or set cache-access-mode to ${this.viewAccess}`
				: `the tenant's default cache is ${this.requestedAccess}, so the workflow expects a ${this.requestedAccess} reuse view. Use a view with ${this.requestedAccess} access, or change the tenant's default cache access`;
		return `reuse view ${this.viewName} is ${this.viewAccess}; ${selection}.`;
	}
}

export class RootPrefixUnspecifiedFinding extends CheckFinding {
	readonly status = 'unverified' as const;

	detail(): string {
		return "no --root-prefix given; pass the value from the caller's workflow";
	}
}

export class RootPrefixOutsideGrantFinding extends FailedCheckFinding {
	public readonly rootPrefix: string;
	public readonly grantedPrefix: string;
	constructor(check: string, rootPrefix: string, grantedPrefix: string) {
		super(check);
		this.rootPrefix = rootPrefix;
		this.grantedPrefix = grantedPrefix;
	}

	detail(): string {
		return `${this.rootPrefix} does not nest under the granted ${this.grantedPrefix}`;
	}
}

export class RootGrantPrefixUnverifiedFinding extends CheckFinding {
	readonly status = 'unverified' as const;
	public readonly root: string;

	constructor(check: string, root: string) {
		super(check);
		this.root = root;
	}

	detail(): string {
		return `the selected rule permits only ${this.root}; the job also creates roots below its root prefix, and no grant covers them`;
	}
}

/**
How `cupboard github check --fix` can add `build-inputs:record` for a case:
`extend` when it can extend the one rule that accepts the case, and otherwise
why it cannot.
*/
export type BuildInputsGrantRepair =
	'extend' | 'ambiguous' | 'release-coverage';

/**
Why the repair leaves the rules without `build-inputs:record` for a case.
`probe-failed` means that the repair could not ask the server whether it can
grant the operation.
*/
export type BuildInputsGrantCause =
	Exclude<BuildInputsGrantRepair, 'extend'> | 'probe-failed';

export function buildInputsGrantCause(cause: BuildInputsGrantCause): string {
	switch (cause) {
		case 'ambiguous': {
			return 'several trust rules with the same number of claims accept these runs, so github check --fix cannot choose one to extend; add build-inputs:record to the rule that should accept them';
		}
		case 'release-coverage': {
			return 'the check cannot tell which trust rule accepts every release tag, so github check --fix cannot extend one; add build-inputs:record to the rule that accepts the release runs';
		}
		case 'probe-failed': {
			return 'the repair could not ask the server whether it can grant build-inputs:record, so it leaves the rules unchanged; run the repair again';
		}
	}
}

/**
The trust rule permits the publication but not `build-inputs:record`. The
flake workflow then keeps dependency outputs through the run root, and the
publication still succeeds, so the finding does not fail the job.
*/
export class BuildInputsGrantMissingFinding extends CheckFinding {
	readonly status = 'ok' as const;
	public readonly repair: BuildInputsGrantRepair;

	constructor(
		repair: BuildInputsGrantRepair = 'extend',
		check = 'build inputs grant'
	) {
		super(check);
		this.repair = repair;
	}

	detail(): string {
		return `warning: the trust rule does not grant build-inputs:record, so the run root keeps the dependency outputs whose build inputs the workflow cannot record; ${
			this.repair === 'extend'
				? 'run github check with --fix to add the grant'
				: buildInputsGrantCause(this.repair)
		}`;
	}
}

/**
The check cannot ask the server whether it knows `build-inputs:record`. The
grant only affects which build inputs the cache records, so the finding does
not fail the job.
*/
export class BuildInputsGrantUnverifiedFinding extends CheckFinding {
	readonly status = 'ok' as const;
	public readonly reason: unknown;

	constructor(reason: unknown) {
		super('build inputs grant');
		this.reason = reason;
	}

	detail(): string {
		return 'warning: the check cannot tell whether the server can grant build-inputs:record, so it does not check the grant';
	}
}

/**
The check cannot read the flake workflow at the job's pinned reference, so it
cannot tell whether the job's runs request `build-inputs:record`. The grant
only affects which build inputs the cache records, so the finding does not
fail the job.
*/
export class BuildInputsRecordingUnverifiedFinding extends CheckFinding {
	readonly status = 'ok' as const;
	public readonly workflowReference: string;
	public readonly reason: string;

	constructor(workflowReference: string, reason: string) {
		super('build inputs grant');
		this.workflowReference = workflowReference;
		this.reason = reason;
	}

	detail(): string {
		return `warning: the check cannot read ${this.workflowReference}, so it cannot tell whether these runs request build-inputs:record: ${this.reason}`;
	}
}

export class TrustedContributorReuseFinding extends CheckFinding {
	readonly status = 'ok' as const;
	public readonly isEnabled: boolean;
	constructor(isEnabled: boolean) {
		super('reuse direction');
		this.isEnabled = isEnabled;
	}
	detail(): string {
		return this.isEnabled
			? 'branch runs reuse only the merged PR cache; enable only for trusted contributors because a PR controls its Nix configuration and builders'
			: 'PR runs reuse the default cache; branch runs build outputs without PR-cache reuse';
	}
}

export class PullRequestsReadPermissionFinding extends CheckFinding {
	readonly status: CheckStatus;
	public readonly permission: 'granted' | 'missing' | 'unknown';
	constructor(permission: 'granted' | 'missing' | 'unknown') {
		super('pull request lookup permission');
		this.permission = permission;
		this.status =
			permission === 'granted'
				? 'ok'
				: permission === 'missing'
					? 'failed'
					: 'unverified';
	}
	detail(): string {
		return this.permission === 'granted'
			? 'the trusted-contributor caller grants pull-requests: read'
			: 'set permissions.pull-requests: read on the job that calls cupboard-flake-publish-trusted.yml';
	}
}

export class PullRequestCacheAccessMismatchFinding extends FailedCheckFinding {
	public readonly caches: readonly string[];
	public readonly expectedAccess: string;
	constructor(caches: readonly string[], expectedAccess: string) {
		super('pull-request cache access');
		this.caches = caches;
		this.expectedAccess = expectedAccess;
	}
	detail(): string {
		return `${this.caches.join(', ')} has access that differs from the selected ${this.expectedAccess} mode`;
	}
}
