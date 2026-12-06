import {
	type AuthorizationDetail,
	type AuthorizationDetails
} from '@cupboard/protocol/grants';
import {
	type ClaimMismatch,
	isRuleInteractive,
	type OidcTrustRule
} from '@cupboard/protocol/oidc-trust-match';
import { type OidcTrustSelection } from '@cupboard/protocol/oidc-trust-selection';

import { cacheLabel } from '../../client/client.ts';
import { humanOperation } from '../../human-permissions.ts';

import { type CheckFinding, FailedCheckFinding } from './finding.ts';

export function describeAuthorizationDetail(
	detail: AuthorizationDetail
): string {
	if (detail.type === 'cupboard_view') {
		return `${detail.actions.join(', ')} on view ${detail.view}`;
	}

	if (detail.type !== 'cupboard_cache') {
		return detail.type;
	}

	const root = detail.root === undefined ? '' : ` with root ${detail.root}`;
	const cache = cacheLabel(detail.cache);

	return `${detail.actions.join(', ')} on cache ${cache}${root}`;
}

function humanAuthorizationDetail(detail: AuthorizationDetail): string {
	if (detail.type === 'cupboard_view') {
		return `${detail.actions.map((operation) => humanOperation(operation)).join(', ')} on view ${detail.view}`;
	}

	if (detail.type !== 'cupboard_cache') {
		return detail.type;
	}

	const root = detail.root === undefined ? '' : ` with root ${detail.root}`;
	const cache = cacheLabel(detail.cache);

	return `${detail.actions.map((operation) => humanOperation(operation)).join(', ')} on cache ${cache}${root}`;
}

export class RepositoryTrustRuleMissingFinding extends FailedCheckFinding {
	detail(): string {
		return 'no rule pins this repository';
	}
}

export class TrustRuleIssuerMismatchFinding extends FailedCheckFinding {
	public readonly rule: OidcTrustRule;
	public readonly presentedIssuer: unknown;
	constructor(check: string, rule: OidcTrustRule, presentedIssuer: unknown) {
		super(check);
		this.rule = rule;
		this.presentedIssuer = presentedIssuer;
	}

	detail(): string {
		return `rule ${this.rule.id} expects issuer ${this.rule.issuer}; the modelled run uses ${String(this.presentedIssuer)}`;
	}
}

export class TrustRuleAudienceMismatchFinding extends FailedCheckFinding {
	public readonly rule: OidcTrustRule;
	public readonly presentedAudience: unknown;
	constructor(check: string, rule: OidcTrustRule, presentedAudience: unknown) {
		super(check);
		this.rule = rule;
		this.presentedAudience = presentedAudience;
	}

	detail(): string {
		return `rule ${this.rule.id} expects audience ${this.rule.audience}; the modelled run uses ${String(this.presentedAudience)}`;
	}
}

export class TrustRuleClaimMismatchFinding extends FailedCheckFinding {
	public readonly rule: OidcTrustRule;
	public readonly mismatch: ClaimMismatch;
	constructor(check: string, rule: OidcTrustRule, mismatch: ClaimMismatch) {
		super(check);
		this.rule = rule;
		this.mismatch = mismatch;
	}

	detail(): string {
		const presented =
			this.mismatch.presented === undefined
				? 'the modelled run has no value for this claim'
				: `the modelled run uses ${this.mismatch.presented}`;

		return `rule ${this.rule.id} expects ${this.mismatch.claim} to match ${this.mismatch.expected}; ${presented}`;
	}
}

export class AmbiguousTrustRulesFinding extends FailedCheckFinding {
	public readonly rules: readonly OidcTrustRule[];
	public readonly request: AuthorizationDetails;
	constructor(
		check: string,
		rules: readonly OidcTrustRule[],
		request: AuthorizationDetails
	) {
		super(check);
		this.rules = rules;
		this.request = request;
	}

	override humanDetail(): string {
		const ids = this.rules.map(({ id }) => id).join(', ');
		return `rules ${ids} match this job identity, so the job must request specific permissions or the rules must use different identity restrictions`;
	}
	detail(): string {
		const ids = this.rules.map(({ id }) => id).join(', ');
		return `rules ${ids} match the modelled claims but implicit authority requires one rule; request explicit grants or distinguish their claims`;
	}
}

export class TrustRuleGrantMissingFinding extends FailedCheckFinding {
	public readonly rules: readonly [OidcTrustRule, ...OidcTrustRule[]];
	public readonly refused: AuthorizationDetail;
	constructor(
		check: string,
		rules: readonly [OidcTrustRule, ...OidcTrustRule[]],
		refused: AuthorizationDetail
	) {
		super(check);
		this.rules = rules;
		this.refused = refused;
	}

	override humanDetail(): string {
		const [rule, ...rest] = this.rules;
		const grant = humanAuthorizationDetail(this.refused);

		if (rest.length === 0) {
			return `rule ${rule.id} matches the job identity but does not permit ${grant}; add a rule with the required grant, or add a corrected rule and remove this one`;
		}

		const ids = this.rules.map(({ id }) => id).join(', ');

		return `rules ${ids} match the job identity but none permits ${grant}; add the grant to one rule`;
	}
	detail(): string {
		const [rule, ...rest] = this.rules;
		const grant = describeAuthorizationDetail(this.refused);

		if (rest.length === 0) {
			return `rule ${rule.id} matches the modelled claims but does not permit ${grant}; add a rule with the required grant, or add a corrected rule and remove this one`;
		}

		const ids = this.rules.map(({ id }) => id).join(', ');

		return `rules ${ids} match the modelled claims but none permits ${grant}; add the grant to one rule`;
	}
}

export class InteractiveTrustRuleFinding extends FailedCheckFinding {
	public readonly rule: OidcTrustRule;
	constructor(check: string, rule: OidcTrustRule) {
		super(check);
		this.rule = rule;
	}

	override humanDetail(): string {
		return `rule ${this.rule.id} grants access for a person, but matches this job identity; workflows must use a rule with specific CI permissions`;
	}
	detail(): string {
		return `interactive rule ${this.rule.id} matches the modelled claims; workflows must use a scoped CI rule`;
	}
}

export function trustSelectionFinding(
	check: string,
	request: AuthorizationDetails,
	selection: Exclude<
		OidcTrustSelection,
		{ readonly outcome: 'identity-unmatched' }
	>
): CheckFinding | undefined {
	if (selection.outcome === 'ambiguous') {
		return new AmbiguousTrustRulesFinding(check, selection.rules, request);
	}

	if (selection.outcome === 'authority-unmatched') {
		const [refused] = selection.uncovered;

		return new TrustRuleGrantMissingFinding(check, selection.rules, refused);
	}

	const interactive = selection.rule;
	if (interactive !== undefined && isRuleInteractive(interactive)) {
		return new InteractiveTrustRuleFinding(check, interactive);
	}

	return undefined;
}
