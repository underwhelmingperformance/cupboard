import type { Logger } from '@cupboard/logger';
import type { CacheScope } from '@cupboard/nix-store/scalars';
import type { VerifyReportInput } from '@cupboard/protocol/reports';

import type { AccessIdentityKeyContext } from '../auth/access-identity.ts';
import type { Principal } from '../auth/principal.ts';
import type {
	AccessKeyStore,
	DescribeWebhookKey
} from '../do/access-key-store.ts';
import type { AttestationsService } from '../do/attestations-service.ts';
import type { AuthKeysService } from '../do/auth-keys-service.ts';
import type { BuildInputsService } from '../do/build-inputs-service.ts';
import type { CacheAdminService } from '../do/cache-admin-service.ts';
import type { ConfirmationService } from '../do/confirmation-service.ts';
import type { GarbageCollectionOutcome } from '../do/context.ts';
import type { GarbageCollectionTarget } from '../do/context.ts';
import type { DeletionQueueService } from '../do/deletion-queue-service.ts';
import type { DependencyStatusService } from '../do/dependency-status-service.ts';
import { type GithubWebhookService } from '../do/github-webhook-service.ts';
import type { IntegrityCheckService } from '../do/integrity-check-service.ts';
import type { LegacyRetentionService } from '../do/legacy-retention-service.ts';
import type { NegotiateHints } from '../do/negotiate-hints.ts';
import type { OidcTrustService } from '../do/oidc-trust-service.ts';
import type { RefreshSessionsService } from '../do/refresh-sessions-service.ts';
import type { RetentionService } from '../do/retention-service.ts';
import type { ReuseViewAdminService } from '../do/reuse-view-admin-service.ts';
import type { RootsService } from '../do/roots-service.ts';
import type { SigningKeysService } from '../do/signing-keys-service.ts';
import type { StatsService } from '../do/stats-service.ts';
import type { UploadsService } from '../do/uploads-service.ts';
import type { FaultOutcome } from '../http/fault-response.ts';
import type { RequestOrigin } from '../http/http.ts';

import type {
	AccessKeyAuthorityResolver,
	PendingCacheResolver,
	PublicGrantsResolver
} from './authorise.ts';

/**
The capabilities the contract's procedures need from the Durable Object:
the post-mutation maintenance hook and the domain services.
The object supplies an instance per request through the handler context.
*/
export interface TenantRpcServices {
	pendingCache: PendingCacheResolver;
	// The public grants of the tenant's public caches and reuse views.
	readonly publicGrants: PublicGrantsResolver;
	// Reconcile maintenance eligibility before a mutation returns. Concurrent
	// calls share one reconciliation, and an unchanged wake time avoids a D1 write.
	// With `hasChanged`, reconcile only when it returns true after the body.
	afterMutation<T>(
		scope: CacheScope | undefined,
		body: () => Promise<T>,
		hasChanged?: () => boolean
	): Promise<T>;
	// Takes the Worker-staged negotiate hints the request's token header
	// references, at most once; absent, unknown or expired tokens read as no
	// hints and negotiate falls back to its own D1 reads.
	takeNegotiateHints(request: Request): NegotiateHints | undefined;
	readonly cacheAdmin: CacheAdminService;
	readonly signingKeys: SigningKeysService;
	readonly authKeys: AuthKeysService;
	readonly refreshSessions: RefreshSessionsService;
	// Computes the state of each webhook key in one listing.
	webhookKeyStates(logger: Logger): DescribeWebhookKey;
	readonly accessKeys: AccessKeyStore;
	readonly githubWebhooks: GithubWebhookService;
	// The authority of a stored access key, for procedures that act on one.
	readonly accessKeyAuthority: AccessKeyAuthorityResolver;
	// The key context that opens the sealed identity of the caller's token.
	accessIdentityKeys(): AccessIdentityKeyContext;
	readonly retention: RetentionService;
	readonly legacyRetention: LegacyRetentionService;
	readonly reuseViews: ReuseViewAdminService;
	readonly oidcTrust: OidcTrustService;
	readonly stats: StatsService;
	readonly integrityCheck: IntegrityCheckService;
	readonly roots: RootsService;
	readonly deletionQueue: DeletionQueueService;
	readonly buildInputs: BuildInputsService;
	// Runs an interactive garbage-collection pass, serialised against the cron
	// pass and the alarm resume on this instance, and arms the continuation for
	// any leftover work. The router supplies the cache scope and the caller's purge
	// origin.
	runGarbageCollection(
		logger: Logger,
		target: GarbageCollectionTarget,
		purgeOrigin: RequestOrigin | undefined
	): Promise<GarbageCollectionOutcome>;
	readonly uploads: UploadsService;
	readonly confirmation: ConfirmationService;
	readonly dependencyStatus: DependencyStatusService;
	readonly attestations: AttestationsService;
	// Runs an interactive verification pass, serialised against the cron verify
	// pass on this instance. The router clamps the limit to the batch ceiling.
	runVerification(
		logger: Logger,
		purgeOrigin: RequestOrigin | undefined,
		limit: number
	): Promise<VerifyReportInput>;
}

export interface TenantOrpcContext {
	readonly request: Request;
	// Returns the request's principal, which is the public principal when the
	// request has no valid credential. Every call returns the same result.
	readonly authenticate: () => Promise<Principal>;
	readonly services: TenantRpcServices;
	// The cache the request path selected: the default cache for a bare path,
	// and the named one for a path under `/cache/<name>`.
	readonly cache: CacheScope;
	readonly logger: Logger;
	readonly resHeaders?: Headers;
	// Receives the FaultOutcome that the error bridge reports for a procedure
	// that fails.
	readonly onFaultOutcome?: (outcome: FaultOutcome) => void;
}
