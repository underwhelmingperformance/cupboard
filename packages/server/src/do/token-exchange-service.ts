import { type Logger } from '@cupboard/logger';
import { CacheInfo } from '@cupboard/nix-store/cache-info';
import {
	type CacheScope,
	isSameCacheScope,
	type TtlSeconds
} from '@cupboard/nix-store/scalars';
import {
	type AuthorizationDetails,
	uploadActions
} from '@cupboard/protocol/grants';
import {
	issuedAccessTokenType,
	oidcIssuerSchema,
	type OidcSubject,
	oidcSubjectSchema,
	type RefreshTokenGrantRequest,
	refreshTokenGrantRequestSchema,
	refreshTokenGrantType,
	refreshTokenRetryGraceMs,
	subjectTokenTypeIdToken,
	type TokenExchangeGrantRequest,
	tokenExchangeGrantRequestSchema,
	tokenExchangeGrantType,
	tokenRequestSchema,
	type TokenResponse,
	tokenRevocationRequestSchema
} from '@cupboard/protocol/oidc';
import {
	firstClaimMismatch,
	hasMatchingOidcTrustIdentity,
	type OidcClaims,
	type OidcTrustRule,
	oidcTrustVerificationTarget,
	trustedAudiences,
	type VerifiedOidcClaims
} from '@cupboard/protocol/oidc-trust-match';
import { selectOidcTrust } from '@cupboard/protocol/oidc-trust-selection';
import {
	type PlanArchiveGrantRequest,
	planArchiveGrantRequestSchema,
	planArchiveGrantType
} from '@cupboard/protocol/plan-archive';
import {
	type ReadAccessGrantRequest,
	readAccessGrantRequestSchema,
	readAccessGrantType,
	type ReadAccessResponse,
	type ReadResource,
	readResourcesSchema,
	type ReadResourceState,
	readResourceStateSchema,
	selectReadTrust
} from '@cupboard/protocol/read-access';
import { isoTimestamp } from '@cupboard/protocol/scalars';
import {
	type RefreshSessionId,
	refreshSessionIdSchema
} from '@cupboard/protocol/sessions';
import { and, eq, sql } from 'drizzle-orm';

import {
	type AccessIdentityKeyContext,
	SealedAccessIdentity
} from '../auth/access-identity.ts';
import {
	type AccessClaims,
	adminJwtTtlSeconds,
	issueTenantAccessJwt,
	maxRefreshTokenFamilyMembers,
	refreshTokenFamilyTtlSeconds,
	verifyTenantAccessJwt,
	writeJwtTtlSeconds
} from '../auth/auth.ts';
import { oidcPolicyIdentity } from '../auth/oidc-identity.ts';
import { planArchiveBinding } from '../auth/plan-archive.ts';
import {
	type AuthenticatedRefreshAuthority,
	openRefreshSuccessor,
	RefreshCredential,
	type RefreshKeyContext,
	sealRefreshSuccessor
} from '../auth/refresh-credential.ts';
import {
	hasSameAuthority,
	isRefreshStateMatching,
	isWithinRefreshRetryGrace,
	unknownMemberCredentialHash
} from '../auth/refresh-rotation.ts';
import {
	attenuatedGrants,
	issueAttenuatedAccessToken,
	parseRequestedGrants,
	resolveRequestedGrants
} from '../authz/issuance.ts';
import { pushIdSigningKey } from '../blob/push-credential.ts';
import { sha256Hex } from '../crypto/crypto.ts';
import * as schema from '../db/schema.ts';
import {
	InvalidAuthorizationDetailsError,
	InvalidReadResourcesError,
	OAuthError,
	ReadResourcesNotPermittedError,
	RefreshTokenReplayedError,
	RefreshTokenRequiredError,
	StaleRefreshTokenError,
	SubjectTokenReplayedError,
	SubjectTokenRequiredError,
	type SubjectTokenUntrustedError,
	SubjectTokenVerificationFailedError,
	TenantSubjectTokenClaimMismatchError,
	TenantSubjectTokenUntrustedError,
	UnsupportedGrantTypeError,
	UnsupportedSubjectTokenTypeError,
	UnsupportedTokenTypeError
} from '../errors.ts';
import {
	oauthEmptyResponse,
	oauthJsonResponse
} from '../http/oauth-response.ts';
import { parseFormBody, parseFormValue } from '../http/parse.ts';
import { errorFacts } from '../observability/refusal-log.ts';
import { annotateActiveSpan } from '../observability/span.ts';
import { isAudienceBound } from '../oidc/audience-binding.ts';
import {
	type SubjectBinding,
	subjectBinding,
	type SubjectNonce,
	subjectTokenLimits
} from '../oidc/subject-binding.ts';
import { warnUnpinnedGithubMatches } from '../oidc/unpinned-github-rule.ts';

import { countAccessKeysBelow } from './access-key-store.ts';
import { type AuthKeysService } from './auth-keys-service.ts';
import { type SchemaWriter, type ServerContext } from './context.ts';
import {
	type OidcTrustRuleSnapshot,
	type OidcTrustService
} from './oidc-trust-service.ts';
import {
	deleteRefreshFamily,
	markFamilyReplayed,
	type RefreshFamilyRemoval
} from './refresh-sessions-service.ts';

interface PreparedRefreshToken {
	readonly token: string;
	readonly family: typeof schema.refreshTokenFamilies.$inferInsert;
	readonly member: typeof schema.refreshTokenMembers.$inferInsert;
}

interface PreparedIssuedResponse {
	readonly body: TokenResponse;
	readonly refreshToken?: PreparedRefreshToken;
}

type IssuanceAuthority =
	| {
			readonly kind: 'external';
			readonly identity: VerifiedOidcClaims;
			readonly rule?: OidcTrustRule;
			readonly grants: AuthorizationDetails;
	  }
	| {
			readonly kind: 'refresh';
			readonly identity: VerifiedOidcClaims;
			readonly grants: AuthorizationDetails;
	  };

interface TokenHolder {
	readonly identity: VerifiedOidcClaims;
	readonly subject: OidcSubject;
	readonly sessionId?: RefreshSessionId;
}

type RefreshTokenFamily = typeof schema.refreshTokenFamilies.$inferSelect;
type RefreshTokenMember = typeof schema.refreshTokenMembers.$inferSelect;
type RefreshTokenDatabase = SchemaWriter;
type RefreshTokenRotationOutcome =
	'rotated' | 'policy-changed' | 'stale-member';

// Whether the row exists and no replay has ended the family. An absent row
// gives undefined, which is not null, so the comparison covers both cases.
function isUnreplayedFamily(
	family: RefreshTokenFamily | undefined
): family is RefreshTokenFamily {
	return family?.replayedAt === null;
}

export class TokenExchangeService {
	readonly #context: ServerContext;
	readonly #authKeys: AuthKeysService;
	readonly #oidcTrust: OidcTrustService;
	readonly #maintenanceStateChanged?: () => Promise<void>;
	constructor(
		context: ServerContext,
		authKeys: AuthKeysService,
		oidcTrust: OidcTrustService,
		maintenanceStateChanged?: () => Promise<void>
	) {
		this.#context = context;
		this.#authKeys = authKeys;
		this.#oidcTrust = oidcTrust;
		this.#maintenanceStateChanged = maintenanceStateChanged;
	}

	private async exchange(
		logger: Logger,
		body:
			| TokenExchangeGrantRequest
			| ReadAccessGrantRequest
			| PlanArchiveGrantRequest
	): Promise<Response> {
		if (
			body.subject_token_type !== subjectTokenTypeIdToken &&
			body.subject_token_type !== issuedAccessTokenType
		) {
			throw new UnsupportedSubjectTokenTypeError(body.subject_token_type);
		}

		// Verify the signature before deciding whether this is a self-issued access
		// token. The declared type cannot route a self-issued token through external
		// trust or make an external token eligible for attenuation.
		const presented = await this.verifySelfIssued(body.subject_token);

		if (presented !== undefined) {
			if (body.subject_token_type !== issuedAccessTokenType) {
				throw new UnsupportedSubjectTokenTypeError(body.subject_token_type);
			}

			return this.attenuatedResponse(
				presented,
				parseRequestedGrants(
					'authorization_details' in body
						? body.authorization_details
						: undefined
				)
			);
		}

		if (body.subject_token_type !== subjectTokenTypeIdToken) {
			throw new UnsupportedSubjectTokenTypeError(body.subject_token_type);
		}

		// Decode only to choose a configured issuer and audience for verification
		// and to refuse a token when its claims match no rule. Policy selection
		// below uses only verified claims.
		const decoded = this.#oidcTrust.decodeInbound(body.subject_token);
		const enabled = this.#oidcTrust.enabledOidcTrustRuleSnapshots(logger);
		const rules = enabled.rules;
		const target = oidcTrustVerificationTarget(rules, decoded);

		if (target === undefined || !hasMatchingOidcTrustIdentity(rules, decoded)) {
			throw await this.untrustedRefusal(rules, decoded, body.subject_token);
		}

		let verified: VerifiedOidcClaims;

		try {
			verified = await this.#oidcTrust.verifyInbound(
				target,
				body.subject_token,
				trustedAudiences(rules, target.issuer),
				subjectTokenLimits(body)
			);
		} catch (error) {
			// Expose claim-mismatch diagnostics only after successful verification,
			// even if the decoded claims identify a configured repository.
			// Token-verification failures therefore remain generic. Propagate
			// issuer-availability errors unchanged because they are retryable and
			// do not indicate invalid tokens.
			if (
				error instanceof SubjectTokenVerificationFailedError &&
				this.repositoryPinnedCandidate(rules, decoded) !== undefined
			) {
				throw new TenantSubjectTokenUntrustedError();
			}

			throw error;
		}

		enabled.requireReadableFor(verified);

		const binding = await subjectBinding(
			verified,
			this.#authKeys.authIssuer(),
			body
		);

		if (body.grant_type === planArchiveGrantType) {
			return this.planArchiveResponse(logger, verified, binding, body);
		}

		if (body.grant_type === readAccessGrantType) {
			return this.readAccessResponse(
				logger,
				enabled.snapshots,
				verified,
				binding,
				body
			);
		}

		const requested = parseRequestedGrants(body.authorization_details);
		const selection = selectOidcTrust(rules, verified, requested);

		switch (selection.outcome) {
			case 'authority-unmatched': {
				throw new InvalidAuthorizationDetailsError('not-permitted');
			}
			case 'identity-unmatched':
			case 'ambiguous': {
				throw this.verifiedUntrustedRefusal(rules, verified);
			}
			case 'selected': {
				break;
			}
		}

		const verifiedSubject =
			typeof verified.sub === 'string' && verified.sub !== ''
				? verified.sub
				: undefined;

		if (verifiedSubject === undefined) {
			throw new SubjectTokenVerificationFailedError();
		}

		const subject = oidcSubjectSchema.parse(verifiedSubject);

		const grants =
			selection.grants ??
			this.implicitGrants(selection.rule, verified, requested);

		const response = await this.issuedResponse(
			logger,
			verified,
			binding,
			selection.rule,
			subject,
			grants,
			{
				issued_token_type: issuedAccessTokenType
			}
		);

		this.logUnpinnedGithubMatches(logger, rules, verified);

		return response;
	}

	private async planArchiveResponse(
		logger: Logger,
		verified: VerifiedOidcClaims,
		binding: SubjectBinding,
		body: PlanArchiveGrantRequest
	): Promise<Response> {
		const archive = planArchiveBinding(
			this.#context.requireTenant(),
			this.#authKeys.authIssuer(),
			verified,
			body.cache
		);
		const cache: CacheScope =
			body.cache === undefined
				? { kind: 'default' }
				: { kind: 'named', name: body.cache };
		const requested: AuthorizationDetails = [
			{ type: 'cupboard_cache', cache, actions: [...uploadActions] }
		];
		const audit = logger.with({
			tenant: archive.tenant,
			issuer: archive.issuer,
			repository: archive.repository,
			run: archive.run,
			workflow: archive.workflow,
			revision: archive.revision,
			cache
		});
		const requirePublisher = (): Logger => {
			const rules = this.#oidcTrust.enabledOidcTrustRulesFor(logger, verified);
			const selection = selectOidcTrust(rules, verified, requested);
			if (selection.outcome === 'authority-unmatched') {
				throw new InvalidAuthorizationDetailsError('not-permitted');
			}
			if (selection.outcome !== 'selected') {
				throw this.verifiedUntrustedRefusal(rules, verified);
			}
			return audit.with(
				selection.rule
					? { ruleId: selection.rule.id }
					: { composed: true, ruleIds: selection.ruleIds }
			);
		};
		if (body.ticket === undefined) {
			const publisher = requirePublisher();
			const recipient = this.#context.db.transaction((transaction) => {
				if (binding.kind === 'nonce-bound') {
					this.consumeNonce(transaction, binding.nonce);
				}
				return this.#context.planArchives.issue(archive, transaction);
			});
			const digest = await sha256Hex(recipient.ticket);
			publisher.info('plan archive ticket issued', {
				ticketHash: digest.slice(0, 16)
			});
			await this.#maintenanceStateChanged?.();
			return oauthJsonResponse(recipient);
		}
		if (binding.kind === 'nonce-bound') {
			requirePublisher();
			this.consumeNonce(this.#context.db, binding.nonce);
			await this.#maintenanceStateChanged?.();
		}
		const publisher = requirePublisher();
		const identity = this.#context.planArchives.redeem(archive, body.ticket);
		publisher.info('plan archive identity released');
		return oauthJsonResponse(identity);
	}

	private logUnpinnedGithubMatches(
		logger: Logger,
		rules: readonly OidcTrustRule[],
		verified: VerifiedOidcClaims
	): void {
		warnUnpinnedGithubMatches(logger, rules, verified, {
			plane: 'tenant',
			tenant: this.#context.tenant()
		});
	}

	private implicitGrants(
		rule: OidcTrustRule | undefined,
		verified: VerifiedOidcClaims,
		requested: AuthorizationDetails | undefined
	): AuthorizationDetails {
		if (rule === undefined) {
			throw new TenantSubjectTokenUntrustedError();
		}
		return resolveRequestedGrants(rule, verified, requested);
	}

	private resourceState(resource: ReadResource): ReadResourceState {
		if (resource.type === 'cupboard_view') {
			const view = this.#context.db
				.select({
					access: schema.reuseViews.access,
					priority: schema.reuseViews.priority
				})
				.from(schema.reuseViews)
				.where(eq(schema.reuseViews.name, resource.view))
				.get();

			return readResourceStateSchema.parse({
				...resource,
				state:
					view === undefined
						? { kind: 'absent' }
						: { kind: 'existing', ...view }
			});
		}

		const cache = this.#context.cacheRepository.resolve(resource.cache);

		if (cache === undefined) {
			const defaults =
				resource.cache.kind === 'named'
					? this.#context.cacheRepository.require({ kind: 'default' })
					: undefined;

			return readResourceStateSchema.parse({
				...resource,
				state: {
					kind: 'absent',
					...(defaults !== undefined && {
						firstWrite: {
							access: defaults.access,
							priority: CacheInfo.default.priority
						}
					})
				}
			});
		}

		const row = this.#context.db
			.select({ priority: schema.cacheIdentities.priority })
			.from(schema.cacheIdentities)
			.where(eq(schema.cacheIdentities.id, cache.id))
			.get();

		return readResourceStateSchema.parse({
			...resource,
			state: { kind: 'existing', access: cache.access, priority: row?.priority }
		});
	}

	private async readAccessResponse(
		logger: Logger,
		snapshots: readonly OidcTrustRuleSnapshot[],
		verified: VerifiedOidcClaims,
		binding: SubjectBinding,
		body: ReadAccessGrantRequest
	): Promise<Response> {
		let resources: ReadResource[];

		try {
			resources = readResourcesSchema.parse(JSON.parse(body.read_resources));
		} catch {
			throw new InvalidReadResourcesError();
		}

		const facts = resources.map((resource) => this.resourceState(resource));
		const selection = selectReadTrust(
			snapshots.map(({ rule }) => rule),
			verified,
			facts
		);

		if (selection.outcome === 'authority-unmatched') {
			throw new ReadResourcesNotPermittedError(selection.uncovered);
		}

		if (
			selection.outcome !== 'selected' ||
			typeof verified.sub !== 'string' ||
			verified.sub === ''
		) {
			throw new TenantSubjectTokenUntrustedError();
		}

		const token = await this.issueRuleToken(
			selection.rule,
			{ identity: verified, subject: oidcSubjectSchema.parse(verified.sub) },
			selection.grants,
			writeJwtTtlSeconds
		);

		const currentRules = this.#oidcTrust.enabledOidcTrustRulesFor(
			logger,
			verified
		);
		const currentFacts = resources.map((resource) =>
			this.resourceState(resource)
		);
		const current = selectReadTrust(
			currentRules,
			verified,
			currentFacts,
			selection.grants
		);
		if (current.outcome === 'authority-unmatched') {
			throw new ReadResourcesNotPermittedError(current.uncovered);
		}
		if (current.outcome !== 'selected') {
			throw new TenantSubjectTokenUntrustedError();
		}
		const exact = selectOidcTrust(currentRules, verified, selection.grants);
		if (
			selection.grants.length > 0 &&
			exact.outcome === 'authority-unmatched'
		) {
			throw new ReadResourcesNotPermittedError(exact.uncovered);
		}
		if (selection.grants.length > 0 && exact.outcome !== 'selected') {
			throw new TenantSubjectTokenUntrustedError();
		}

		if (binding.kind === 'nonce-bound') {
			this.consumeNonce(this.#context.db, binding.nonce);
			await this.#maintenanceStateChanged?.();
		}

		this.logUnpinnedGithubMatches(logger, currentRules, verified);
		annotateActiveSpan({ 'cupboard.access.resources': facts.length });

		return oauthJsonResponse({
			access_token: token,
			token_type: 'Bearer',
			issued_token_type: issuedAccessTokenType,
			expires_in: writeJwtTtlSeconds,
			authorization_details: selection.grants,
			read_resources: currentFacts.map((fact) =>
				withheldOptionalState(fact, selection.grants)
			)
		} satisfies ReadAccessResponse);
	}

	// Return a generic refusal unless both claimed repository IDs exactly match an
	// enabled rule and the token passes signature, issuer, and audience verification
	// for that rule. The caller then receives the first binding mismatch. This
	// allows a caller from that repository to diagnose stale branch or workflow
	// claims. Forged tokens and tokens from other repositories receive no details
	// about the rule.
	private async untrustedRefusal(
		rules: readonly OidcTrustRule[],
		claims: OidcClaims,
		subjectToken: string
	): Promise<SubjectTokenUntrustedError> {
		const candidate = this.repositoryPinnedCandidate(rules, claims);

		if (candidate === undefined) {
			return new TenantSubjectTokenUntrustedError();
		}

		let verified: VerifiedOidcClaims;
		try {
			verified = await this.#oidcTrust.verifyInbound(
				candidate,
				subjectToken,
				trustedAudiences(rules, candidate.issuer)
			);
		} catch {
			// Collapse signature failures and issuer outages to the same generic
			// refusal. Neither failure can expose a claim value. Candidate verification
			// adds latency, so callers can infer whether the claimed repository IDs
			// selected a rule. PLAN.md records this diagnostic timing leak as accepted.
			return new TenantSubjectTokenUntrustedError();
		}

		return this.claimRefusal(candidate, verified);
	}

	private verifiedUntrustedRefusal(
		rules: readonly OidcTrustRule[],
		claims: OidcClaims
	): SubjectTokenUntrustedError {
		const candidate = this.repositoryPinnedCandidate(rules, claims);

		return candidate === undefined
			? new TenantSubjectTokenUntrustedError()
			: this.claimRefusal(candidate, claims);
	}

	private claimRefusal(
		candidate: OidcTrustRule,
		claims: OidcClaims
	): SubjectTokenUntrustedError {
		const mismatch = firstClaimMismatch(candidate, claims);

		return mismatch === undefined
			? new TenantSubjectTokenUntrustedError()
			: new TenantSubjectTokenClaimMismatchError(candidate.id, mismatch);
	}

	// Prefer the rule with more claim bindings so a broad repository rule cannot
	// hide a narrower branch or workflow mismatch. Rule IDs make ties deterministic.
	private repositoryPinnedCandidate(
		rules: readonly OidcTrustRule[],
		claims: OidcClaims
	): OidcTrustRule | undefined {
		const pins = ['repository_id', 'repository_owner_id'];

		return rules
			.filter((rule) =>
				pins.every((name) => {
					const expected = rule.claims[name];

					return typeof expected === 'string' && expected === claims[name];
				})
			)
			.toSorted(
				(left, right) =>
					Object.keys(right.claims).length - Object.keys(left.claims).length ||
					left.id.localeCompare(right.id)
			)
			.at(0);
	}

	private async verifySelfIssued(
		token: string
	): Promise<AccessClaims | undefined> {
		const keys = await this.#authKeys.authVerificationKeys();

		try {
			return await verifyTenantAccessJwt(
				keys,
				token,
				{
					issuer: this.#authKeys.authIssuer(),
					audience: this.#authKeys.authAudience()
				},
				new Date()
			);
		} catch {
			return undefined;
		}
	}

	// Attenuation creates no refresh token because the presented token already
	// authenticates an existing session.
	private async attenuatedResponse(
		presented: AccessClaims,
		requested: AuthorizationDetails | undefined
	): Promise<Response> {
		const key = await this.#authKeys.activeAuthKey();
		const response = await issueAttenuatedAccessToken(
			{
				privateJwk: key.privateJwk,
				kid: key.kid,
				issuer: this.#authKeys.authIssuer(),
				audience: this.#authKeys.authAudience(),
				presented: { plane: 'tenant', claims: presented },
				requested
			},
			new Date()
		);

		return oauthJsonResponse(response);
	}

	private currentRefreshPolicy(
		logger: Logger,
		authority: AuthenticatedRefreshAuthority,
		grants: AuthorizationDetails
	) {
		return this.#oidcTrust.currentSelection(logger, authority.identity, grants);
	}

	private async refresh(
		logger: Logger,
		body: RefreshTokenGrantRequest
	): Promise<Response> {
		const presented = RefreshCredential.parse(body.refresh_token);
		if (presented === undefined) {
			throw new StaleRefreshTokenError();
		}
		const member = this.#context.db
			.select()
			.from(schema.refreshTokenMembers)
			.where(eq(schema.refreshTokenMembers.id, presented.id))
			.get();
		if (member === undefined) {
			throw new StaleRefreshTokenError();
		}
		const authority = await presented.authenticate(
			member.credentialHash,
			this.refreshKeyContext()
		);
		const family = this.#context.db
			.select()
			.from(schema.refreshTokenFamilies)
			.where(eq(schema.refreshTokenFamilies.id, member.familyId))
			.get();
		if (authority === undefined || !isUnreplayedFamily(family)) {
			throw new StaleRefreshTokenError();
		}
		if (family.expiresAt <= isoTimestamp(new Date())) {
			this.removeFamily(family.id, 'ending');
			throw new StaleRefreshTokenError();
		}
		if (!isRefreshStateMatching(authority, family, member)) {
			throw new StaleRefreshTokenError();
		}
		if (
			family.activeMemberId !== member.id ||
			family.generation !== member.generation
		) {
			return this.retryConsumedToken(logger, presented, member, body);
		}
		const grants = attenuatedGrants(
			authority.grants,
			parseRequestedGrants(body.authorization_details)
		);
		const selection = this.currentRefreshPolicy(logger, authority, grants);
		if (selection.outcome !== 'selected') {
			this.removeFamily(family.id, 'ending');
			throw new StaleRefreshTokenError();
		}
		if (family.generation >= maxRefreshTokenFamilyMembers - 1) {
			this.removeFamily(family.id, 'ending');
			this.logFamilyRevocation(logger, 'member-limit');
			throw new StaleRefreshTokenError();
		}
		const prepared = await this.prepareIssuedResponse(
			selection.rule,
			oidcSubjectSchema.parse(authority.identity.sub),
			{ kind: 'refresh', identity: authority.identity, grants },
			undefined,
			{},
			family
		);
		if (prepared.refreshToken === undefined) {
			throw new StaleRefreshTokenError();
		}
		const successor = RefreshCredential.parse(prepared.refreshToken.token);
		if (successor === undefined) {
			throw new StaleRefreshTokenError();
		}
		const envelope = await sealRefreshSuccessor(
			this.refreshKeyContext(),
			presented,
			successor
		);
		const rotation = this.rotateFamily(
			logger,
			authority,
			grants,
			family,
			member,
			prepared.refreshToken,
			envelope
		);
		if (rotation === 'stale-member') {
			return this.retryConsumedToken(logger, presented, member, body);
		}
		if (rotation === 'policy-changed') {
			throw new StaleRefreshTokenError();
		}
		await this.#maintenanceStateChanged?.();
		return oauthJsonResponse(prepared.body);
	}

	private async retryConsumedToken(
		logger: Logger,
		presented: RefreshCredential,
		member: RefreshTokenMember,
		body: RefreshTokenGrantRequest
	): Promise<Response> {
		const family = this.#context.db
			.select()
			.from(schema.refreshTokenFamilies)
			.where(eq(schema.refreshTokenFamilies.id, member.familyId))
			.get();
		if (!isUnreplayedFamily(family)) {
			throw new StaleRefreshTokenError();
		}
		const successor = this.#context.db
			.select()
			.from(schema.refreshTokenMembers)
			.where(eq(schema.refreshTokenMembers.id, family.activeMemberId))
			.get();
		const spent = this.#context.db
			.select()
			.from(schema.refreshTokenMembers)
			.where(eq(schema.refreshTokenMembers.id, member.id))
			.get();
		const nowIso = isoTimestamp(new Date());
		if (family.expiresAt <= nowIso) {
			this.removeFamily(family.id, 'ending');
			throw new StaleRefreshTokenError();
		}
		if (
			spent?.familyId !== family.id ||
			spent.credentialHash !== member.credentialHash ||
			successor?.familyId !== family.id ||
			successor.generation !== member.generation + 1 ||
			family.generation !== successor.generation ||
			!isWithinRefreshRetryGrace(successor.createdAt, nowIso)
		) {
			this.endReplayedFamily(logger, family.id);
			throw new RefreshTokenReplayedError();
		}
		const value = await openRefreshSuccessor(
			this.refreshKeyContext(),
			presented,
			successor.id,
			spent.successorEnvelope ?? undefined
		);
		const credential =
			value === undefined ? undefined : RefreshCredential.parse(value);
		const authority = await credential?.authenticate(
			successor.credentialHash,
			this.refreshKeyContext()
		);
		if (
			authority === undefined ||
			credential === undefined ||
			!isRefreshStateMatching(authority, family, successor)
		) {
			throw new StaleRefreshTokenError();
		}
		const requested = parseRequestedGrants(body.authorization_details);
		if (
			requested !== undefined &&
			!hasSameAuthority(requested, authority.grants)
		) {
			throw new StaleRefreshTokenError();
		}
		const selection = this.currentRefreshPolicy(
			logger,
			authority,
			authority.grants
		);
		if (selection.outcome !== 'selected') {
			this.removeFamily(family.id, 'ending');
			throw new StaleRefreshTokenError();
		}
		const accessToken = await this.issueRuleToken(
			selection.rule,
			{
				identity: authority.identity,
				subject: oidcSubjectSchema.parse(authority.identity.sub),
				sessionId: refreshSessionIdSchema.parse(family.id)
			},
			authority.grants,
			adminJwtTtlSeconds
		);
		const outcome = this.#context.db.transaction((transaction) => {
			const current = transaction
				.select()
				.from(schema.refreshTokenFamilies)
				.where(eq(schema.refreshTokenFamilies.id, family.id))
				.get();
			if (!isUnreplayedFamily(current)) {
				return 'stale';
			}
			const transactionTime = isoTimestamp(new Date());
			if (
				current.expiresAt <= transactionTime ||
				this.currentRefreshPolicy(logger, authority, authority.grants)
					.outcome !== 'selected'
			) {
				this.removeFamily(family.id, 'ending', transaction);
				return 'stale';
			}
			if (
				current.activeMemberId !== successor.id ||
				current.generation !== successor.generation ||
				!isWithinRefreshRetryGrace(successor.createdAt, transactionTime)
			) {
				this.endReplayedFamily(logger, family.id, transaction);
				return 'replayed';
			}
			return 'current';
		});
		if (outcome === 'replayed') {
			throw new RefreshTokenReplayedError();
		}
		if (outcome === 'stale') {
			throw new StaleRefreshTokenError();
		}
		return oauthJsonResponse({
			access_token: accessToken,
			token_type: 'Bearer',
			expires_in: adminJwtTtlSeconds,
			refresh_token: credential.value,
			authorization_details: authority.grants
		} satisfies TokenResponse);
	}

	private async issuedResponse(
		logger: Logger,
		verified: VerifiedOidcClaims,
		binding: SubjectBinding,
		rule: OidcTrustRule | undefined,
		subject: OidcSubject,
		grants: AuthorizationDetails,
		extra: Pick<TokenResponse, 'issued_token_type'>
	): Promise<Response> {
		const prepared = await this.prepareIssuedResponse(
			rule,
			subject,
			{ kind: 'external', identity: verified, rule, grants },
			undefined,
			extra
		);

		const hasIssuedRefresh = this.#context.db.transaction((transaction) => {
			const currentRules = this.#oidcTrust.enabledOidcTrustRulesFor(
				logger,
				verified
			);
			const current = selectOidcTrust(currentRules, verified, grants);
			if (current.outcome !== 'selected') {
				throw new TenantSubjectTokenUntrustedError();
			}

			if (binding.kind === 'nonce-bound') {
				this.consumeNonce(transaction, binding.nonce);
			}

			const refreshToken = prepared.refreshToken;

			if (refreshToken === undefined) {
				return false;
			}

			transaction
				.insert(schema.refreshTokenFamilies)
				.values(refreshToken.family)
				.run();
			transaction
				.insert(schema.refreshTokenMembers)
				.values(refreshToken.member)
				.run();
			return true;
		});

		if (hasIssuedRefresh || binding.kind === 'nonce-bound') {
			await this.#maintenanceStateChanged?.();
		}
		return oauthJsonResponse({
			...prepared.body,
			refresh_token: hasIssuedRefresh ? prepared.body.refresh_token : undefined
		});
	}

	private async prepareIssuedResponse(
		rule: OidcTrustRule | undefined,
		subject: OidcSubject,
		authority: IssuanceAuthority,
		requested: AuthorizationDetails | undefined,
		extra: Pick<TokenResponse, 'issued_token_type'>,
		family?: RefreshTokenFamily
	): Promise<PreparedIssuedResponse> {
		const granted =
			authority.kind === 'external'
				? authority.grants
				: attenuatedGrants(authority.grants, requested);
		const isContentReadOnly =
			granted.length > 0 &&
			granted.every(
				(detail) =>
					(detail.type === 'cupboard_cache' &&
						detail.actions.every(
							(action) => action === 'cache:content-read'
						)) ||
					(detail.type === 'cupboard_view' &&
						detail.actions.every((action) => action === 'view:content-read'))
			);
		const isInteractive =
			authority.kind === 'refresh' ||
			(!isAudienceBound(authority.identity, this.#authKeys.authIssuer()) &&
				!isContentReadOnly);
		const ttlSeconds = isInteractive ? adminJwtTtlSeconds : writeJwtTtlSeconds;
		// A CI job's token has the tenant URL as its audience, and the job exchanges
		// a fresh token for each run. A refresh token would turn one federated CI
		// exchange into a persistent session, so an audience-bound exchange gets
		// none.
		const sessionId = isInteractive
			? refreshSessionIdSchema.parse(family?.id ?? crypto.randomUUID())
			: undefined;
		const accessToken = await this.issueRuleToken(
			rule,
			{ identity: authority.identity, subject, sessionId },
			granted,
			ttlSeconds
		);
		const refreshToken =
			sessionId === undefined
				? undefined
				: await this.prepareRefreshToken(
						authority.identity,
						subject,
						rule,
						granted,
						{ id: sessionId, current: family }
					);

		return {
			body: {
				access_token: accessToken,
				token_type: 'Bearer',
				expires_in: ttlSeconds,
				...extra,
				...(refreshToken !== undefined && {
					refresh_token: refreshToken.token
				}),
				authorization_details: granted
			} satisfies TokenResponse,
			refreshToken
		};
	}

	private async prepareRefreshToken(
		identity: VerifiedOidcClaims,
		subject: OidcSubject,
		rule: OidcTrustRule | undefined,
		grants: AuthorizationDetails,
		session: {
			readonly id: RefreshSessionId;
			readonly current: RefreshTokenFamily | undefined;
		}
	): Promise<PreparedRefreshToken> {
		const { current } = session;
		const familyId = session.id;
		const generation = current === undefined ? 0 : current.generation + 1;
		const id = crypto.randomUUID();
		const now = new Date();
		const createdAt = isoTimestamp(now);
		const expiresAt =
			current?.expiresAt ??
			isoTimestamp(
				new Date(now.getTime() + refreshTokenFamilyTtlSeconds * 1000)
			);

		const policyIdentity = oidcPolicyIdentity(identity);
		const credential = await RefreshCredential.issue(
			{
				familyId,
				memberId: id,
				generation,
				expiresAt,
				identity: policyIdentity,
				grants
			},
			this.refreshKeyContext()
		);
		return {
			token: credential.value,
			family: {
				id: familyId,
				activeMemberId: id,
				generation,
				createdAt: current?.createdAt ?? createdAt,
				expiresAt,
				issuer: oidcIssuerSchema.parse(policyIdentity.iss),
				subject,
				...(rule !== undefined && { rule: rule.id })
			},
			member: {
				id,
				familyId,
				generation,
				credentialHash: await sha256Hex(credential.value),
				createdAt
			}
		};
	}

	private rotateFamily(
		logger: Logger,
		authority: AuthenticatedRefreshAuthority,
		grants: AuthorizationDetails,
		family: RefreshTokenFamily,
		member: RefreshTokenMember,
		successor: PreparedRefreshToken,
		envelope: string
	): RefreshTokenRotationOutcome {
		return this.#context.db.transaction((transaction) => {
			if (
				family.expiresAt <= isoTimestamp(new Date()) ||
				this.currentRefreshPolicy(logger, authority, grants).outcome !==
					'selected'
			) {
				this.removeFamily(family.id, 'ending', transaction);
				return 'policy-changed';
			}

			const advancedRows = transaction
				.update(schema.refreshTokenFamilies)
				.set({
					activeMemberId: successor.family.activeMemberId,
					generation: successor.family.generation,
					issuer: successor.family.issuer,
					subject: successor.family.subject,
					rule: successor.family.rule ?? sql`NULL`
				})
				.where(
					and(
						eq(schema.refreshTokenFamilies.id, family.id),
						eq(schema.refreshTokenFamilies.activeMemberId, member.id),
						eq(schema.refreshTokenFamilies.generation, member.generation)
					)
				)
				.returning({ id: schema.refreshTokenFamilies.id })
				.all();
			const [advanced] = advancedRows;

			if (advanced === undefined) {
				return 'stale-member';
			}

			transaction
				.insert(schema.refreshTokenMembers)
				.values(successor.member)
				.run();
			const successorDeadline = new Date(
				Date.parse(successor.member.createdAt) + refreshTokenRetryGraceMs
			);
			transaction
				.update(schema.refreshTokenMembers)
				.set({
					successorEnvelope: envelope,
					successorExpiresAt: isoTimestamp(successorDeadline)
				})
				.where(eq(schema.refreshTokenMembers.id, member.id))
				.run();
			transaction
				.update(schema.refreshTokenMembers)
				.set({ successorEnvelope: sql`NULL`, successorExpiresAt: sql`NULL` })
				.where(
					and(
						eq(schema.refreshTokenMembers.familyId, family.id),
						eq(schema.refreshTokenMembers.generation, member.generation - 1)
					)
				)
				.run();

			return 'rotated';
		});
	}

	private consumeNonce(database: SchemaWriter, nonce: SubjectNonce): void {
		const inserted = database
			.insert(schema.consumedSubjectNonces)
			.values(nonce)
			.onConflictDoNothing()
			.returning({ nonce: schema.consumedSubjectNonces.nonce })
			.all();

		if (inserted.length === 0) {
			throw new SubjectTokenReplayedError();
		}
	}

	private removeFamily(
		familyId: string,
		removal: RefreshFamilyRemoval,
		database?: RefreshTokenDatabase
	): void {
		const remove = (transaction: RefreshTokenDatabase): void => {
			deleteRefreshFamily(
				transaction,
				refreshSessionIdSchema.parse(familyId),
				removal
			);
		};

		if (database !== undefined) {
			remove(database);
			return;
		}

		this.#context.db.transaction(remove);
	}

	private logFamilyRevocation(logger: Logger, reason: 'member-limit'): void {
		logger.warn('refresh-token family revoked', { reason });
	}

	/**
	Ends a family whose refresh token was presented again outside the retry
	grace. A replay follows a lost refresh response as well as a stolen token,
	so it ends the session and leaves the access keys below it. The family row
	remains, marked as ended by a replay, so that `session list` shows the
	session with the number of keys below it and `session revoke` can delete
	them. The log records the same.
	*/
	private endReplayedFamily(
		logger: Logger,
		familyId: string,
		database?: RefreshTokenDatabase
	): void {
		const session = refreshSessionIdSchema.parse(familyId);
		const accessKeysBelow = countAccessKeysBelow(database ?? this.#context.db, {
			kind: 'session',
			id: session
		});

		const replay = (transaction: RefreshTokenDatabase): void => {
			markFamilyReplayed(transaction, session, isoTimestamp(new Date()));
		};

		if (database === undefined) {
			this.#context.db.transaction(replay);
		} else {
			replay(database);
		}

		logger.warn('refresh-token replay ended a session', {
			tenant: this.#context.tenant(),
			session,
			accessKeysBelow
		});
	}

	private async issueRuleToken(
		rule: OidcTrustRule | undefined,
		holder: TokenHolder,
		grants: AuthorizationDetails,
		ttlSeconds: TtlSeconds
	): Promise<string> {
		const key = await this.#authKeys.activeAuthKey();

		return issueTenantAccessJwt(
			key.privateJwk,
			{
				issuer: this.#authKeys.authIssuer(),
				audience: this.#authKeys.authAudience(),
				subject: holder.subject,
				grants,
				kid: key.kid,
				ttlSeconds,
				identity: await SealedAccessIdentity.seal(
					holder.identity,
					holder.subject,
					this.accessIdentityKeys()
				),
				...(rule !== undefined && { ruleId: rule.id }),
				...(holder.sessionId !== undefined && { sessionId: holder.sessionId })
			},
			new Date()
		);
	}

	private accessIdentityKeys(): AccessIdentityKeyContext {
		return {
			signingKey: pushIdSigningKey(this.#context.env),
			tenant: this.#context.requireTenant()
		};
	}

	private refreshKeyContext(): RefreshKeyContext {
		return {
			kind: 'tenant',
			signingKey: pushIdSigningKey(this.#context.env),
			tenant: this.#context.requireTenant()
		};
	}

	private async revokePresented(
		logger: Logger,
		presented: RefreshCredential
	): Promise<void> {
		const member = this.#context.db
			.select()
			.from(schema.refreshTokenMembers)
			.where(eq(schema.refreshTokenMembers.id, presented.id))
			.get();
		const authority = await presented.authenticate(
			member?.credentialHash ?? unknownMemberCredentialHash,
			this.refreshKeyContext()
		);

		if (member === undefined || authority?.familyId !== member.familyId) {
			return;
		}

		this.removeFamily(member.familyId, 'ending');
		logger.info('refresh-token family revoked', {
			reason: 'revocation-request'
		});
	}

	async handleToken(logger: Logger, request: Request): Promise<Response> {
		const body = await parseFormBody(tokenRequestSchema, request);

		if (body.grant_type === planArchiveGrantType) {
			const grant = parseFormValue(planArchiveGrantRequestSchema, body);
			if (grant.ticket === undefined) {
				return this.exchange(logger, grant);
			}
			const digest = await sha256Hex(grant.ticket);
			const audit = logger.with({
				tenant: this.#context.requireTenant(),
				ticketHash: digest.slice(0, 16)
			});
			try {
				return await this.exchange(audit, grant);
			} catch (error) {
				audit.info(
					'plan archive redemption failed',
					error instanceof OAuthError
						? { error: error.error, problem: error.problem }
						: { ...errorFacts(error) }
				);
				throw error;
			}
		}

		if (body.grant_type === readAccessGrantType) {
			return this.exchange(
				logger,
				parseFormValue(readAccessGrantRequestSchema, body)
			);
		}

		if (body.grant_type === tokenExchangeGrantType) {
			if (body.subject_token === undefined) {
				throw new SubjectTokenRequiredError();
			}

			return this.exchange(
				logger,
				parseFormValue(tokenExchangeGrantRequestSchema, body)
			);
		}

		if (body.grant_type === refreshTokenGrantType) {
			if (body.refresh_token === undefined) {
				throw new RefreshTokenRequiredError();
			}

			return this.refresh(
				logger,
				parseFormValue(refreshTokenGrantRequestSchema, body)
			);
		}

		throw new UnsupportedGrantTypeError(body.grant_type);
	}

	async handleRevoke(logger: Logger, request: Request): Promise<Response> {
		const body = await parseFormBody(tokenRevocationRequestSchema, request);
		const presented = RefreshCredential.parse(body.token);

		if (presented !== undefined) {
			await this.revokePresented(logger, presented);
			return oauthEmptyResponse();
		}

		if ((await this.verifySelfIssued(body.token)) !== undefined) {
			throw new UnsupportedTokenTypeError();
		}

		return oauthEmptyResponse();
	}
}

// An optional cache that the session omits is reported as unavailable. Its
// real state would show whether a private cache of that name exists. A
// public cache is readable without a grant, so its state is kept.
function withheldOptionalState(
	fact: ReadResourceState,
	grants: AuthorizationDetails
): ReadResourceState {
	if (
		fact.type !== 'cupboard_cache' ||
		fact.optional !== true ||
		(fact.state.kind === 'existing' && fact.state.access === 'public') ||
		grants.some(
			(grant) =>
				grant.type === 'cupboard_cache' &&
				isSameCacheScope(grant.cache, fact.cache)
		)
	) {
		return fact;
	}

	return { ...fact, state: { kind: 'unavailable' } };
}
