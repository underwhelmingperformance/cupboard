import { tenantUrl } from '@cupboard/nix-store/cache-url';
import type { LocalStep } from '@cupboard/protocol/deployment';
import {
	oidcAudienceSchema,
	oidcIssuerSchema,
	oidcSubjectSchema,
	type TokenResponse
} from '@cupboard/protocol/oidc';
import { ORPCError } from '@orpc/client';
import { StatusCodes } from 'http-status-codes';
import { z } from 'zod';

import { isAbortError, throwIfAborted } from '../abort.ts';
import { type Audience, audienceSchema } from '../audience.ts';
import {
	cachedOwnerProvider,
	githubOidcTokenProvider,
	isAccessTokenExpired
} from '../auth/auth.ts';
import {
	type BoundIdToken,
	type BoundSignIn,
	type CanonicalTarget,
	canonicalTarget
} from '../auth/bound-sign-in.ts';
import { decodeJwtPayload } from '../auth/jwt.ts';
import { type CachedSession, readCachedSession } from '../auth/token-store.ts';
import { CupboardClient } from '../client/client.ts';
import type { TokenProvider } from '../client/credentials.ts';
import {
	authExitCode,
	CliError,
	CupboardHttpError,
	OwnerLoginRequiredError,
	UnreachableHostError
} from '../errors.ts';
import { principalLabel } from '../principal.ts';

import { removeClaimSecret } from './claim-secret.ts';
import {
	type CloudflareApi,
	liveD1BindingSchema,
	type ScriptConfiguration
} from './cloudflare-api.ts';
import { cloudflareDashIssuer } from './cloudflare-oauth.ts';
import type { DeploymentConfig } from './config.ts';
import type { DeployOptions } from './deploy-run.ts';
import {
	deploymentUrl,
	deploymentUrlVariable,
	recordedDeploymentUrl
} from './deployment-url.ts';
import type { DatabaseId, ScriptName } from './identifiers.ts';
import {
	adminLoginCommand,
	type Claimant,
	claimantLabel,
	claimantOf,
	isSamePrincipal,
	type OwnerBinding,
	type Principal,
	principalOf
} from './owner.ts';
import {
	type ClaimSecret,
	claimSecretName,
	generateClaimSecret
} from './secrets.ts';
import type { DeployUi } from './ui.ts';

/**
Who may change the deployment in this run, determined before any change:

- `bootstrap`: the control database has no admin and this run has a
  terminal, so this run claims the deployment for the operator with a
  claim secret and the operator's id_token. `claimant` is the identity
  that the operator confirmed, which becomes the admin. `firstTenantSlug`
  is the first tenant's slug, chosen before any change. Absent when the
  deployment had no URL at that point. The claim signs in with `signIn`,
  which reuses an earlier sign-in only while {@link BoundSignIn} allows it;
- `unclaimed`: no admin and no terminal to log in from, so this run
  provisions and uploads but leaves the claim to a run with a terminal;
- `admin`: an admin exists, and this run has an admin token for it.
*/
export type DeployAuthority =
	| {
			readonly kind: 'bootstrap';
			readonly claimSecret: ClaimSecret;
			readonly signIn: BoundSignIn;
			readonly claimant: Claimant;
			readonly firstTenantSlug?: string;
	  }
	| { readonly kind: 'unclaimed' }
	| {
			readonly kind: 'admin';
			readonly admin: OwnerBinding;
			readonly access: AdminAccess;
	  };

/**
The authority for this run, or `declined` when the operator cancelled the
first tenant's slug prompt or declined the claim at the confirmation prompt.
*/
export type EstablishedAuthority =
	DeployAuthority | { readonly kind: 'declined' };

/**
The admin credential for a deployment URL: the session cached by
`cupboard login`, or a CI token exchanged through a control trust rule.
Each provider renews its token as it nears expiry, so the token stays valid
while the deploy migrates tenants.
*/
export interface AdminAccess {
	credentialFor(url: URL): TokenProvider;
	/**
	The admin session that this machine has stored for `url`, read without
	contacting `url`. Undefined when there is none. Absent for a CI token,
	which never uses a stored session.
	*/
	storedSessionFor?(url: URL): Promise<CachedSession | undefined>;
}

/**
Creates the admin access for a deployment whose URL before this run is
`deploymentUrl`. The deploy requests a CI token whose audience is that URL
at every URL that the deploy contacts, because the workflow's control trust
rule pins one audience.
*/
export type AdminAccessFactory = (deploymentUrl: URL) => AdminAccess;

const unauthorisedStatus: number = StatusCodes.UNAUTHORIZED;
const forbiddenStatus: number = StatusCodes.FORBIDDEN;
const badRequestStatus: number = StatusCodes.BAD_REQUEST;
const notFoundStatus: number = StatusCodes.NOT_FOUND;

function isRefusedStatus(status: number): boolean {
	return status === unauthorisedStatus || status === forbiddenStatus;
}

function tokenProblemText(url: URL, cause: unknown): string {
	if (cause instanceof OwnerLoginRequiredError) {
		return `this machine has no usable admin session for ${url.origin}`;
	}

	if (cause instanceof AdminGrantMissingError) {
		return 'the token does not include the wildcard grant';
	}

	if (cause instanceof CupboardHttpError && cause.oauthError !== undefined) {
		return (
			'the token exchange was refused: ' +
			(cause.oauthError.error_description ?? cause.oauthError.error)
		);
	}

	if (cause instanceof CupboardHttpError || cause instanceof ORPCError) {
		return `${url.origin} refused the token (HTTP ${String(cause.status)})`;
	}

	return 'no usable token was found';
}

const ciUpdateAdvice =
	'or in CI pass `--github-oidc`; the workflow needs a control trust rule ' +
	'that gives it the wildcard grant (see "Updating from CI" in ' +
	'docs/operator/upgrading.md)';

export class AdminTokenRequiredError extends CliError {
	override readonly humanMessage: string;
	/**
	True when the run logged in as the admin at a terminal before this
	refusal.
	*/
	readonly isAfterLogin: boolean;
	public readonly url: URL;
	public readonly admin: OwnerBinding;

	constructor(
		url: URL,
		admin: OwnerBinding,
		options: { readonly cause: unknown; readonly isAfterLogin?: boolean }
	) {
		const afterLoginAdvice =
			options.cause instanceof AdminGrantMissingError
				? 'The login as the admin succeeded, but the token still lacks the ' +
					"wildcard grant: the admin's control trust rule no longer gives " +
					'it. Restore the rule as described under "Restoring the ' +
					'admin\'s wildcard grant" in docs/operator/operators.md: a ' +
					'principal whose token may add control ' +
					'trust rules adds it, or, if no principal may, you restore it ' +
					'in the control database. Then re-run `cupboard init`'
				: 'The login as the admin succeeded, but the deployment refused the ' +
					"token exchange. Check the reported refusal and correct the admin's " +
					'control trust rule so it accepts this identity and gives the wildcard ' +
					'grant (see "Restoring the admin\'s wildcard grant" in ' +
					'docs/operator/operators.md). Then re-run `cupboard init`';
		const advice =
			options.isAfterLogin === true
				? afterLoginAdvice
				: `Log in as the admin with \`${adminLoginCommand(url, admin)}\` ` +
					`and re-run \`cupboard init\`, ${ciUpdateAdvice}`;

		super(
			`This deployment is administered by ${principalLabel(admin)}. ` +
				'Updating it needs an admin token, and ' +
				`${tokenProblemText(url, options.cause)}. ${advice}. Nothing was ` +
				'changed.',
			{ cause: options.cause }
		);
		this.url = url;
		this.admin = admin;
		this.name = 'AdminTokenRequiredError';
		this.humanMessage = `Updating this deployment requires its administrator. Sign in with \`${adminLoginCommand(url, admin)}\`. If access is still refused, restore the administrator’s permissions as described in docs/operator/operators.md, then rerun cupboard deploy. Nothing was changed.`;
		this.isAfterLogin = options.isAfterLogin === true;
	}

	override get exitCode(): number {
		return authExitCode;
	}
}

/**
The plan leaves the deployment without a URL, for example by removing its
custom domain on an account without a workers.dev subdomain.
*/
export class AdminNewUrlMissingError extends CliError {
	override readonly humanMessage = this.message;
	public readonly admin: OwnerBinding;
	constructor(admin: OwnerBinding) {
		super(
			`This deployment is administered by ${principalLabel(admin)}, and the ` +
				'plan leaves it without a URL, so the deploy would not be able to ' +
				'migrate tenants or initialise the instance after the upload. Keep a ' +
				'custom domain in the plan, or register a workers.dev subdomain in ' +
				'the Cloudflare dashboard (Workers & Pages), then re-run ' +
				'`cupboard init`. Nothing was changed.'
		);
		this.admin = admin;
		this.name = 'AdminNewUrlMissingError';
	}
}

/**
A session stored for a URL was issued by a different deployment.
*/
export class StoredSessionMismatchError extends CliError {
	override readonly humanMessage: string;
	constructor() {
		super('the stored session was issued by a different deployment');
		this.name = 'StoredSessionMismatchError';
		this.humanMessage =
			'The saved sign-in belongs to a different deployment. Sign in to this deployment again.';
	}
}

export class AdminDeploymentUrlMissingError extends CliError {
	override readonly humanMessage: string;
	public readonly admin: OwnerBinding;
	constructor(admin: OwnerBinding) {
		super(
			`This deployment is administered by ${principalLabel(admin)}, but it ` +
				'has no URL to check an admin token against. Register a ' +
				'workers.dev subdomain in the Cloudflare dashboard (Workers & ' +
				'Pages) or route a custom domain to the control Worker, then ' +
				're-run `cupboard init`. Nothing was changed.'
		);
		this.admin = admin;
		this.name = 'AdminDeploymentUrlMissingError';
		this.humanMessage =
			'This deployment has an administrator but no reachable URL for checking administrator access. Register a workers.dev subdomain or configure a custom domain in Cloudflare, then rerun cupboard deploy. Nothing was changed.';
	}
}

/**
Which of the two databases records the admin when the plan selects a
database other than the deployed Workers' database.
*/
export type AdminRecordedIn = 'bound' | 'planned' | 'both';

/**
The plan selects a D1 database other than the database of the deployed
Workers, and one of the two databases records an admin. Deploying would
either run as a first deploy while a database records an admin, or leave
the admin in a database that the Workers are no longer bound to.
*/
export class AdminDatabaseMismatchError extends CliError {
	override readonly humanMessage: string;
	public readonly boundDatabase: string;
	public readonly plannedDatabase: string | undefined;
	public readonly admin: OwnerBinding;
	public readonly recordedIn: AdminRecordedIn;
	constructor(
		boundDatabase: string,
		plannedDatabase: string | undefined,
		admin: OwnerBinding,
		recordedIn: AdminRecordedIn
	) {
		const bound = boundDatabase;
		const planned = plannedDatabase ?? 'no control database';
		const recorder = {
			bound: `the D1 database ${bound} records`,
			planned: `the D1 database ${planned} records`,
			both: 'both databases record'
		}[recordedIn];

		super(
			`The plan selects the D1 database ${planned}, but the deployed ` +
				`Workers use ${bound}, and ${recorder} the admin ` +
				`${principalLabel(admin)}. Select ${bound} in the plan, or bind ` +
				'the control Worker to the selected database first, as described under ' +
				'"Changing the control database" in docs/operator/deploying.md. ' +
				'Nothing was changed.'
		);
		this.boundDatabase = boundDatabase;
		this.plannedDatabase = plannedDatabase;
		this.admin = admin;
		this.recordedIn = recordedIn;
		this.name = 'AdminDatabaseMismatchError';
		this.humanMessage = `The plan selects ${plannedDatabase ?? 'no database'}, but this deployment uses ${boundDatabase}. Select ${boundDatabase} in the plan, or follow the database-change procedure in docs/operator/deploying.md. Nothing was changed.`;
	}
}

/**
The control Worker no longer exists, but a control database records an
admin. No Worker can check an admin token, so the deploy cannot update the
deployment until the control Worker is redeployed.
*/
export class AdminControlWorkerMissingError extends CliError {
	override readonly humanMessage: string;
	public readonly admin: OwnerBinding;
	public readonly controlScriptName: string;
	public readonly adminDatabase: string | undefined;
	constructor(
		admin: OwnerBinding,
		controlScriptName: string,
		adminDatabase: string | undefined
	) {
		const binding =
			adminDatabase === undefined
				? ''
				: ` bound to the D1 database ${adminDatabase}, which records the admin,`;

		super(
			`This deployment is administered by ${principalLabel(admin)}, but ` +
				`its control Worker ${controlScriptName} no longer exists, so no ` +
				`Worker can check an admin token. Redeploy the control Worker${binding} ` +
				'with Wrangler, as described under "If the control Worker was ' +
				'deleted" in docs/operator/deploying.md, then re-run ' +
				'`cupboard init`. Nothing was changed.'
		);
		this.admin = admin;
		this.controlScriptName = controlScriptName;
		this.adminDatabase = adminDatabase;
		this.name = 'AdminControlWorkerMissingError';
		this.humanMessage = `The deployment service ${controlScriptName} was deleted. Restore the service with its existing database using the recovery procedure in docs/operator/deploying.md, then rerun cupboard deploy. Nothing was changed.`;
	}
}

/**
The plan moves the deployment to another URL, and this machine has no
usable admin token for that URL. The new URL does not serve the deployment
until this run moves the deployment there, so the deploy cannot obtain a
token from the new URL beforehand.
*/
export class AdminTokenForNewUrlRequiredError extends CliError {
	override readonly humanMessage = this.message;
	/**
	False for a run with `--github-oidc`, which never reads a stored session.
	*/
	readonly readsStoredSessions: boolean;
	public readonly url: URL;
	public readonly newUrl: URL;
	public readonly admin: OwnerBinding;

	constructor(
		url: URL,
		newUrl: URL,
		admin: OwnerBinding,
		options: {
			readonly cause?: unknown;
			readonly readsStoredSessions: boolean;
		}
	) {
		const problem = options.readsStoredSessions
			? `This machine has no usable admin session for ${newUrl.origin}`
			: `${newUrl.origin} does not serve the deployment yet, and a run ` +
				'with `--github-oidc` does not use stored sessions';
		const advice = options.readsStoredSessions
			? `Route ${newUrl.host} to the control Worker in the Cloudflare ` +
				`dashboard, log in as ${principalLabel(admin)} with ` +
				`\`${adminLoginCommand(newUrl, admin)}\`, and re-run ` +
				'`cupboard init`'
			: `Route ${newUrl.host} to the control Worker in the Cloudflare ` +
				'dashboard and re-run `cupboard init`';

		super(
			`The plan moves the deployment from ${url.origin} to ${newUrl.origin}, ` +
				`and an admin token for ${url.origin} is not accepted at ` +
				`${newUrl.origin}. ${problem}, so migrating tenants and ` +
				'initialising the instance there after the upload would fail. ' +
				`${advice}. Nothing was changed.`,
			options.cause === undefined ? undefined : { cause: options.cause }
		);
		this.url = url;
		this.newUrl = newUrl;
		this.admin = admin;
		this.name = 'AdminTokenForNewUrlRequiredError';
		this.readsStoredSessions = options.readsStoredSessions;
	}
}

/**
Why the deploy could not check an admin token against the deployment: it
could not reach the deployment, the deployment answered with an error
status, the URL does not serve a Cupboard build, or the deployment's build
has no `instance.get` procedure.
*/
export type AdminCheckFailure =
	| { readonly kind: 'unreachable' }
	| {
			readonly kind: 'error-status';
			readonly status: number;
			readonly ray?: string;
			/**
			The OAuth error description when the token exchange failed, for
			example because the admin's issuer could not be reached.
			*/
			readonly oauthDescription?: string;
	  }
	| { readonly kind: 'not-served' }
	| { readonly kind: 'unsupported' };

/**
What an error from the admin check means: the token is unusable, the check
could not run against the deployment, or the error has another cause and is
rethrown unchanged.
*/
type AdminCheckError =
	| { readonly kind: 'token' }
	| { readonly kind: 'check'; readonly failure: AdminCheckFailure }
	| { readonly kind: 'other' };

// A 404 is returned as `unsupported`, which the caller confirms with a
// `/_version` request.
function classifyAdminCheckError(error: unknown): AdminCheckError {
	if (
		error instanceof OwnerLoginRequiredError ||
		error instanceof AdminGrantMissingError
	) {
		return { kind: 'token' };
	}

	if (error instanceof UnreachableHostError) {
		return { kind: 'check', failure: { kind: 'unreachable' } };
	}

	if (error instanceof CupboardHttpError) {
		if (
			isRefusedStatus(error.status) ||
			(error.status === badRequestStatus && error.exitCode === authExitCode)
		) {
			return { kind: 'token' };
		}

		return {
			kind: 'check',
			failure:
				error.status === notFoundStatus
					? { kind: 'unsupported' }
					: {
							kind: 'error-status',
							status: error.status,
							...(error.ray !== undefined && { ray: error.ray }),
							...(error.oauthError !== undefined && {
								oauthDescription:
									error.oauthError.error_description ?? error.oauthError.error
							})
						}
		};
	}

	if (error instanceof ORPCError) {
		if (isRefusedStatus(error.status)) {
			return { kind: 'token' };
		}

		return {
			kind: 'check',
			failure:
				error.status === notFoundStatus
					? { kind: 'unsupported' }
					: { kind: 'error-status', status: error.status }
		};
	}

	return { kind: 'other' };
}

function adminCheckFailureText(
	url: URL,
	controlScriptName: string,
	failure: AdminCheckFailure
): string {
	switch (failure.kind) {
		case 'unreachable': {
			return (
				`${url.origin} could not be reached. Check that the control Worker ` +
				'serves at that URL, then re-run `cupboard init`'
			);
		}
		case 'error-status': {
			const ray =
				failure.ray === undefined ? '' : ` (Cloudflare ray ${failure.ray})`;

			if (failure.oauthDescription !== undefined) {
				return (
					`the token exchange at ${url.origin} failed with HTTP ` +
					`${String(failure.status)}${ray}: ${failure.oauthDescription}. ` +
					'Fix the cause, then re-run `cupboard init`'
				);
			}

			return (
				`${url.origin} returned HTTP ${String(failure.status)}${ray}. Read ` +
				'the Worker logs with ' +
				`\`wrangler tail ${controlScriptName} --format json\` in another ` +
				'terminal and re-run `cupboard init` to reproduce the error. Fix ' +
				'the cause, then re-run `cupboard init` with the same release and source'
			);
		}
		case 'not-served': {
			return (
				`${url.origin} does not serve the control Worker. Check the ` +
				"Worker's workers.dev route or custom domain in the Cloudflare " +
				'dashboard, then re-run `cupboard init`'
			);
		}
		case 'unsupported': {
			return (
				`${url.origin} runs a build without the \`instance.get\` procedure. ` +
				'First update the deployment with a `cupboard` release that is newer ' +
				'than the deployed build and has that procedure, then re-run ' +
				'`cupboard init` with this release'
			);
		}
	}
}

/**
The deploy could not check the admin token because the deployment was
unreachable, answered with an error status, does not serve at its URL, or
has no `instance.get` procedure.
*/
export class AdminCheckFailedError extends CliError {
	override readonly humanMessage: string;
	public readonly url: URL;
	public readonly admin: OwnerBinding;
	public readonly failure: AdminCheckFailure;
	constructor(
		url: URL,
		admin: OwnerBinding,
		failure: AdminCheckFailure,
		controlScriptName: string,
		options: { readonly cause: unknown }
	) {
		super(
			`This deployment is administered by ${principalLabel(admin)}, and ` +
				'the deploy could not check the admin token against it: ' +
				`${adminCheckFailureText(url, controlScriptName, failure)}. Nothing ` +
				'was changed.',
			options
		);
		this.url = url;
		this.admin = admin;
		this.failure = failure;
		this.name = 'AdminCheckFailedError';
		this.humanMessage = `Administrator access could not be checked at ${url.origin}. Check that the deployment is reachable and compatible with this CLI, then rerun cupboard deploy. Nothing was changed. Use --debug for the diagnostic.`;
	}

	override get exitCode(): number {
		return this.cause instanceof CliError
			? this.cause.exitCode
			: super.exitCode;
	}
}

/**
The login as the admin returned an identity other than the admin.
*/
export class AdminLoginMismatchError extends CliError {
	override readonly humanMessage = this.message;
	public readonly admin: OwnerBinding;
	public readonly presented: Principal | undefined;
	constructor(admin: OwnerBinding, presented: Principal | undefined) {
		const presentedText =
			presented === undefined
				? 'an id_token without an issuer and subject'
				: principalLabel(presented);

		super(
			`The login returned ${presentedText}, which is not the admin ` +
				`${principalLabel(admin)} of this deployment. Log in to ` +
				`${admin.issuer} as the admin, switching to the admin's account in ` +
				'the browser first if needed, and re-run `cupboard init`. Nothing ' +
				'was changed.'
		);
		this.admin = admin;
		this.presented = presented;
		this.name = 'AdminLoginMismatchError';
	}
}

/**
Returns the login that an update at a terminal uses when no usable admin
session is cached. It always starts a new login through the admin's issuer,
so the operator can complete it as a different identity from the cached
Cloudflare login. It refuses an id_token for any identity other than the
admin, then exchanges an id_token bound to `url` and caches the session, as
`cupboard login` does. The admin's audience is the client id of the login.
*/
export function adminLogin(dependencies: {
	readonly info: (message: string) => void;
	readonly signInFor: (issuer: string, clientId: string) => BoundSignIn;
	readonly exchange: (url: URL, token: BoundIdToken) => Promise<TokenResponse>;
	readonly cacheSession: (response: TokenResponse, url: URL) => Promise<void>;
	readonly defaultClientId: string;
}): (url: URL, admin: OwnerBinding) => Promise<void> {
	return async (url, admin) => {
		const separateLogin =
			admin.issuer === cloudflareDashIssuer
				? ' This is a new Cloudflare login, separate from the cached one, ' +
					'so you can log in as a different Cloudflare user.'
				: '';

		dependencies.info(
			`No usable admin session for ${url.origin}. Log in through ` +
				`${admin.issuer} as the admin ${principalLabel(admin)}.${separateLogin}`
		);

		const signIn = dependencies.signInFor(
			admin.issuer,
			admin.audience ?? dependencies.defaultClientId
		);
		const target = canonicalTarget(url);
		let session: TokenResponse;

		try {
			session = await signIn.present([target], target, (token) => {
				const presented = principalOf(token.idToken);

				if (!isSamePrincipal(presented, admin)) {
					throw new AdminLoginMismatchError(admin, presented);
				}

				return dependencies.exchange(url, token);
			});
		} catch (error) {
			if (
				isAbortError(error) ||
				error instanceof AdminLoginMismatchError ||
				classifyAdminCheckError(error).kind !== 'token'
			) {
				throw error;
			}

			throw new AdminTokenRequiredError(url, admin, {
				cause: error,
				isAfterLogin: true
			});
		}

		await dependencies.cacheSession(session, url);
	};
}

export class AdminGrantMissingError extends CliError {
	override readonly humanMessage: string;
	constructor() {
		super('the token does not include the wildcard grant');
		this.name = 'AdminGrantMissingError';
		this.humanMessage =
			'The sign-in does not grant deployment administrator access. Restore the administrator’s permissions before deploying.';
	}
}

/**
The control database that the deployed Workers are bound to, identified by
the binding's database id.
*/
export interface BoundDatabase {
	readonly id: DatabaseId;
	readonly name: string;
}

/**
The facts about the deployment and the plan that decide who may change it.
*/
export interface AuthorityDeployment {
	/**
	The database that the deployed Workers are bound to: the control Worker's
	binding, or the tenant Worker's binding when the control Worker was
	deleted. Undefined when neither Worker has the binding, or when the bound
	database no longer exists.
	*/
	readonly boundDatabase: BoundDatabase | undefined;
	/**
	The name of the control database selected in the plan.
	*/
	readonly plannedDatabaseName: string | undefined;
	readonly legacyTransfer?: true;
	readonly controlTransferRecovery?: true;
	readonly controlScriptName: string;
	/**
	Whether the control Worker exists on the account.
	*/
	readonly isControlDeployed: boolean;
	/**
	Whether this run has a terminal, so the operator can log in.
	*/
	readonly interactive: boolean;
}

/**
The reads, requests and logins that deciding the authority performs.
*/
export interface AuthorityEffects {
	readonly api: Pick<CloudflareApi, 'findD1Database' | 'd1QueryRows'>;
	/**
	True when a `/_version` request to `url` succeeds, and false when the host
	cannot be reached or does not serve Cupboard. Any other failure throws.
	*/
	readonly servesCupboard: (url: URL) => Promise<boolean>;
	/**
	Logs the operator in as `admin` and caches the session for `url`, as
	`cupboard login` does. Absent when the run cannot log in, for example
	with `--github-oidc`.
	*/
	readonly logInAsAdmin?: (url: URL, admin: OwnerBinding) => Promise<void>;
	/**
	The URL that the deployment serves on before this run changes anything.
	*/
	readonly currentUrl: () => Promise<URL | undefined>;
	/**
	The URL that the deploy uses after the upload to migrate tenants and to
	initialise the instance.
	*/
	readonly newUrl: () => Promise<URL | undefined>;
	readonly adminAccess: AdminAccessFactory;
	/**
	Checks that the deployment accepts the credential.
	*/
	readonly checkAdmin: (url: URL, credential: TokenProvider) => Promise<void>;
	/**
	Signs the operator in for a first deploy. Without
	`cloudflareLoginIdToken`, its first sign-in also shows who the claim makes
	the admin.
	*/
	readonly signIn: BoundSignIn;
	/**
	The ID token from the Cloudflare browser login that this run opened for
	the Cloudflare API, when the claim signs in with the same issuer and
	client. A first deploy reads the claimant from it and never sends it.
	That login ran before the deployment URL was known, so its nonce does not
	commit to the deployment.
	*/
	readonly cloudflareLoginIdToken?: string;
	/**
	The first tenant's slug from `--cache`.
	*/
	readonly firstTenantSlug?: string;
	/**
	Asks for the first tenant's slug at the deployment URL. Returns undefined
	when the operator cancels the prompt.
	*/
	readonly chooseFirstTenantSlug: (
		deploymentUrl: URL
	) => Promise<string | undefined>;
	readonly generateClaimSecret: () => ClaimSecret;
	readonly now?: () => number;
	readonly signal?: AbortSignal;
}

/**
Decides who may change the deployment and, for an update, obtains and
checks the admin token. Nothing here changes the account, so a refusal
leaves the deployment as it was.

The admin is read from the database that the deployed Workers are bound to
and from the database selected in the plan. When the two differ and either
records an admin, the deploy refuses: without the refusal, it could run as a
first deploy while a database records an admin, or leave the admin in a
database that the Workers are no longer bound to.

Whether the deploy claims or updates the deployment depends on the
`global_admin` row, not on whether Workers are deployed. A deployment
uploaded without a claim, or one whose deploy stopped between setting the
claim secret and claiming, has Workers but no admin, and the next run from a
terminal claims it with a fresh secret.

A first deploy from a terminal asks for the first tenant's slug before it
reads the claimant, so that a sign-in for the check can cover the deployment
and the tenant. When the operator cancels that prompt, the result is
`declined`.
*/
export async function decideAuthority(
	deployment: AuthorityDeployment,
	effects: AuthorityEffects
): Promise<EstablishedAuthority> {
	throwIfAborted(effects.signal);

	const bound = deployment.boundDatabase;
	const plannedName = deployment.plannedDatabaseName;
	const plannedId =
		plannedName === undefined
			? undefined
			: await effects.api.findD1Database(plannedName);
	const isOtherDatabase = bound !== undefined && bound.id !== plannedId;
	const plannedAdmin = await adminRecordedIn(effects, plannedId);
	const boundAdmin = isOtherDatabase
		? await adminRecordedIn(effects, bound.id)
		: undefined;
	const admin = boundAdmin ?? plannedAdmin;

	if (admin === undefined) {
		return firstDeployAuthority(deployment, effects);
	}

	// Check the control Worker first: without it, neither remedy for a database
	// mismatch can be followed.
	if (!deployment.isControlDeployed) {
		throw new AdminControlWorkerMissingError(
			admin,
			deployment.controlScriptName,
			isOtherDatabase && boundAdmin !== undefined ? bound.name : plannedName
		);
	}

	const canTransferLegacy =
		deployment.legacyTransfer === true &&
		boundAdmin !== undefined &&
		(plannedAdmin === undefined ||
			(isSamePrincipal(boundAdmin, plannedAdmin) &&
				boundAdmin.audience === plannedAdmin.audience));

	if (isOtherDatabase && !canTransferLegacy) {
		throw new AdminDatabaseMismatchError(
			bound.name,
			plannedName,
			admin,
			recordedIn(boundAdmin, plannedAdmin)
		);
	}

	const url = await effects.currentUrl();

	if (url === undefined) {
		throw new AdminDeploymentUrlMissingError(admin);
	}

	const access = effects.adminAccess(url);
	if (deployment.controlTransferRecovery !== true) {
		await checkAdminToken(deployment, effects, access, url, admin);
	}

	const newUrl = await effects.newUrl();

	if (newUrl === undefined) {
		throw new AdminNewUrlMissingError(admin);
	}

	if (
		deployment.controlTransferRecovery === true &&
		newUrl.origin !== url.origin
	) {
		throw new ControlDatabaseAuthorityError(
			'resume must keep the current deployment URL'
		);
	}

	if (newUrl.origin === url.origin) {
		return { kind: 'admin', admin, access };
	}

	// A new URL that already serves Cupboard is checked live, as the current URL
	// is. A domain routed to the control Worker in the dashboard serves before
	// the deploy records it as the deployment's URL.
	if (await effects.servesCupboard(newUrl)) {
		await checkAdminToken(deployment, effects, access, newUrl, admin);
	} else {
		await requireStoredAdminToken(effects, access, newUrl, (cause) => {
			return new AdminTokenForNewUrlRequiredError(url, newUrl, admin, {
				cause,
				readsStoredSessions: access.storedSessionFor !== undefined
			});
		});
	}

	return { kind: 'admin', admin, access };
}

function recordedIn(
	boundAdmin: OwnerBinding | undefined,
	plannedAdmin: OwnerBinding | undefined
): AdminRecordedIn {
	if (boundAdmin !== undefined && plannedAdmin !== undefined) {
		return 'both';
	}

	return boundAdmin === undefined ? 'planned' : 'bound';
}

async function adminRecordedIn(
	effects: Pick<AuthorityEffects, 'api'>,
	databaseId: DatabaseId | undefined
): Promise<OwnerBinding | undefined> {
	if (databaseId === undefined) {
		return undefined;
	}

	const { api } = effects;

	return readGlobalAdmin(
		{ queryRows: (id, sql) => api.d1QueryRows(id, sql) },
		databaseId
	);
}

async function firstDeployAuthority(
	deployment: Pick<AuthorityDeployment, 'interactive'>,
	effects: Pick<
		AuthorityEffects,
		| 'signIn'
		| 'cloudflareLoginIdToken'
		| 'firstTenantSlug'
		| 'chooseFirstTenantSlug'
		| 'newUrl'
		| 'generateClaimSecret'
	>
): Promise<EstablishedAuthority> {
	if (!deployment.interactive) {
		return { kind: 'unclaimed' };
	}

	const url = await effects.newUrl();
	const firstTenantSlug =
		url === undefined
			? effects.firstTenantSlug
			: (effects.firstTenantSlug ?? (await effects.chooseFirstTenantSlug(url)));

	if (url !== undefined && firstTenantSlug === undefined) {
		return { kind: 'declined' };
	}

	// Log in before anything changes, so a refused or cancelled login, or an
	// id_token that `/signup` would refuse, leaves the account untouched.
	const claimant = claimantOf(
		await claimantIdToken(
			effects,
			url === undefined ? [] : claimTargets(url, firstTenantSlug)
		)
	);

	return {
		kind: 'bootstrap',
		claimSecret: effects.generateClaimSecret(),
		signIn: effects.signIn,
		claimant,
		...(firstTenantSlug !== undefined && { firstTenantSlug })
	};
}

async function claimantIdToken(
	effects: Pick<AuthorityEffects, 'signIn' | 'cloudflareLoginIdToken'>,
	targets: readonly CanonicalTarget[]
): Promise<string> {
	if (effects.cloudflareLoginIdToken !== undefined) {
		return effects.cloudflareLoginIdToken;
	}

	const { idToken } = await effects.signIn.idTokenFor(targets);

	return idToken;
}

/**
The targets of the sign-in for a claim: the deployment and, once its slug is
known, the first tenant. The control plane and the tenant keep separate
records of consumed nonces, so each accepts the same ID token once.
*/
export function claimTargets(
	deploymentUrl: URL,
	firstTenantSlug: string | undefined
): readonly CanonicalTarget[] {
	const deployment = canonicalTarget(deploymentUrl);

	return firstTenantSlug === undefined
		? [deployment]
		: [deployment, canonicalTarget(tenantUrl(deploymentUrl, firstTenantSlug))];
}

// Checks the admin token against the deployment at `url`. At a terminal, a
// token that cannot be used leads to one login as the admin, after which the
// check runs again. This covers a cached Cloudflare login whose exchange
// returned a session without the wildcard grant.
async function checkAdminToken(
	deployment: Pick<AuthorityDeployment, 'interactive' | 'controlScriptName'>,
	effects: AuthorityEffects,
	access: AdminAccess,
	url: URL,
	admin: OwnerBinding
): Promise<void> {
	const credential = access.credentialFor(url);
	const check = async (): Promise<void> => {
		requireWildcardGrant(await credential.get());
		await effects.checkAdmin(url, credential);
	};
	let isAfterLogin = false;

	try {
		try {
			await check();
		} catch (error) {
			const logIn = deployment.interactive ? effects.logInAsAdmin : undefined;

			if (
				logIn === undefined ||
				classifyAdminCheckError(error).kind !== 'token'
			) {
				throw error;
			}

			await logIn(url, admin);
			isAfterLogin = true;
			await check();
		}
	} catch (error) {
		if (isAbortError(error) || error instanceof AdminLoginMismatchError) {
			throw error;
		}

		const classified = classifyAdminCheckError(error);

		if (classified.kind === 'other') {
			throw error;
		}

		if (classified.kind === 'token') {
			throw new AdminTokenRequiredError(url, admin, {
				cause: error,
				isAfterLogin
			});
		}

		throw new AdminCheckFailedError(
			url,
			admin,
			await confirmedCheckFailure(effects, url, classified.failure),
			deployment.controlScriptName,
			{ cause: error }
		);
	}
}

// A 404 comes from a build without `instance.get` only when the URL serves a
// Cupboard build at all. Otherwise the URL does not serve the control Worker.
async function confirmedCheckFailure(
	effects: Pick<AuthorityEffects, 'servesCupboard'>,
	url: URL,
	failure: AdminCheckFailure
): Promise<AdminCheckFailure> {
	if (failure.kind !== 'unsupported') {
		return failure;
	}

	return (await effects.servesCupboard(url)) ? failure : { kind: 'not-served' };
}

// A session read from this machine and checked without contacting `url`,
// because nothing serves the deployment at `url` yet. The same rule applies as
// for the live check: the access token must come from the control issuer at
// `url` (its origin) and include the wildcard grant. An expired access token
// is accepted only with a refresh token, which the token provider uses to
// renew the access token once `url` serves. The deploy has already checked a
// token live at the current URL, so this check only makes sure that the steps
// after the upload can obtain a token for `url`.
async function requireStoredAdminToken(
	effects: Pick<AuthorityEffects, 'now'>,
	access: AdminAccess,
	url: URL,
	refuse: (cause: unknown) => Error
): Promise<void> {
	const session = await access.storedSessionFor?.(url);
	const now = effects.now ?? Date.now;

	if (
		session === undefined ||
		(session.refreshToken === undefined &&
			isAccessTokenExpired(session.accessToken, now()))
	) {
		throw refuse(undefined);
	}

	try {
		requireIssuer(session.accessToken, url);
		requireWildcardGrant(session.accessToken);
	} catch (error) {
		throw refuse(error);
	}
}

const issuerClaimSchema = z.looseObject({ iss: z.string() });

function requireIssuer(token: string, url: URL): void {
	const parsed = issuerClaimSchema.safeParse(decodeJwtPayload(token));

	if (!parsed.success || parsed.data.iss !== url.origin) {
		throw new StoredSessionMismatchError();
	}
}

const globalAdminColumnsQuery =
	"SELECT name FROM pragma_table_info('global_admin');";

// `queryRows` returns one string per row, so the row is read as a JSON array.
// Migration 0016 fills an unknown audience with an empty string, which the
// query reads as null.
const globalAdminQuery =
	"SELECT json_array(issuer, subject, NULLIF(audience, '')) FROM global_admin WHERE id = 'singleton';";

// Migration 0016 adds the `audience` column and fills it from the bootstrap
// trust rule. On a database without migration 0016, this query reads the
// audience from the same rule.
const globalAdminWithoutAudienceQuery =
	"SELECT json_array(issuer, subject, NULLIF((SELECT audience FROM control_trust WHERE id = 'signup'), '')) FROM global_admin WHERE id = 'singleton';";

const globalAdminRowSchema = z.tuple([
	z.string().min(1).pipe(oidcIssuerSchema),
	z.string().min(1).pipe(oidcSubjectSchema),
	z.string().min(1).pipe(oidcAudienceSchema).nullable()
]);

export class GlobalAdminRowInvalidError extends CliError {
	override readonly humanMessage: string;
	constructor(options?: { readonly cause?: unknown }) {
		super(
			'The global_admin row in D1 has an unexpected shape. Check the control database before retrying.',
			options
		);
		this.name = 'GlobalAdminRowInvalidError';
		this.humanMessage =
			'The recorded deployment administrator could not be read. Investigate with --debug before changing administrator access.';
	}
}

/**
The deployment's global admin, read from the control database before any
migration runs. Undefined when nobody has claimed the deployment, or when
the database predates the `global_admin` table. The audience of an admin
claimed before migration 0016 comes from the bootstrap trust rule, and is
absent when that rule is missing.
*/
export async function readGlobalAdmin(
	api: {
		queryRows(databaseId: DatabaseId, sql: string): Promise<readonly string[]>;
	},
	databaseId: DatabaseId
): Promise<OwnerBinding | undefined> {
	const columns = await api.queryRows(databaseId, globalAdminColumnsQuery);

	if (columns.length === 0) {
		return undefined;
	}

	const [row] = await api.queryRows(
		databaseId,
		columns.includes('audience')
			? globalAdminQuery
			: globalAdminWithoutAudienceQuery
	);

	if (row === undefined) {
		return undefined;
	}

	let decoded: unknown;

	try {
		decoded = JSON.parse(row);
	} catch (error) {
		throw new GlobalAdminRowInvalidError({ cause: error });
	}

	const parsed = globalAdminRowSchema.safeParse(decoded);

	if (!parsed.success) {
		throw new GlobalAdminRowInvalidError();
	}

	const [issuer, subject, audience] = parsed.data;

	return audience === null
		? { issuer, subject }
		: { issuer, subject, audience };
}

const grantTypeSchema = z.looseObject({ type: z.string() });

const grantedDetailsSchema = z.object({
	authorization_details: z.array(grantTypeSchema)
});

// The deploy creates tenants, initialises the instance and migrates every
// tenant, so it needs the wildcard grant. The server still checks the token;
// this check stops a narrower token before any change.
function requireWildcardGrant(token: string): void {
	const parsed = grantedDetailsSchema.safeParse(decodeJwtPayload(token));

	if (
		!parsed.success ||
		parsed.data.authorization_details.every(
			(grant) => grant.type !== 'cupboard_wildcard'
		)
	) {
		throw new AdminGrantMissingError();
	}
}

/**
Adds the claim secret to the control Worker's secrets on a first
deploy, so the claim can present it once the new build serves. For an
update or an unclaimed deploy, it returns the options unchanged.
*/
export function withClaimSecret(
	options: DeployOptions,
	authority: DeployAuthority
): DeployOptions {
	if (authority.kind !== 'bootstrap') {
		return options;
	}

	return {
		...options,
		secrets: {
			...options.secrets,
			control: [
				...options.secrets.control,
				{ name: claimSecretName, text: authority.claimSecret }
			]
		}
	};
}

/**
The function that migrates tenants during an update, with the admin access
that the update checked before any change. Only an admin creates tenants, so
a deployment without an admin has none, and the result is undefined for a
first deploy or an unclaimed deploy.
*/
export function tenantMigratorFor(
	authority: DeployAuthority,
	migrate: (access: AdminAccess, requiredStep: LocalStep) => Promise<void>
): ((requiredStep: LocalStep) => Promise<void>) | undefined {
	if (authority.kind !== 'admin') {
		return undefined;
	}

	return (requiredStep) => migrate(authority.access, requiredStep);
}

/**
Removes a claim secret that an earlier first deploy left on the control
Worker, which happens when that deploy was interrupted or could not delete
the secret. An update and a deploy without a terminal remove it; a first
deploy from a terminal sets and deletes its own secret. A failed removal
produces a warning, and the deploy continues.
*/
export async function removeLeftoverClaimSecret(
	authority: DeployAuthority,
	dependencies: {
		readonly ui: DeployUi;
		readonly api: Pick<CloudflareApi, 'deleteSecret'>;
		readonly controlScriptName: ScriptName;
		readonly controlSecrets: () => Promise<readonly string[]>;
	}
): Promise<void> {
	if (authority.kind === 'bootstrap') {
		return;
	}

	const secrets = await dependencies.controlSecrets();

	if (!secrets.includes(claimSecretName)) {
		return;
	}

	await removeClaimSecret(
		dependencies.ui,
		dependencies.api,
		dependencies.controlScriptName,
		'Removing a leftover claim secret'
	);
}

/**
Where an update's admin credential comes from: the session that
`cupboard login` cached for a URL, or a CI token exchanged through a control
trust rule.
*/
export interface AdminCredentialSources {
	readonly session: (url: URL) => TokenProvider;
	readonly storedSession: (url: URL) => Promise<CachedSession | undefined>;
	readonly githubOidc: (url: URL, audience: Audience) => TokenProvider;
}

export function adminCredentialSources(
	signal: AbortSignal | undefined
): AdminCredentialSources {
	return {
		session: (url) => cachedOwnerProvider(url, { signal }),
		storedSession: readCachedSession,
		githubOidc: (url, audience) =>
			githubOidcTokenProvider(
				CupboardClient.fromUrl(url, { cache: { kind: 'default' }, signal }),
				audience,
				[{ type: 'cupboard_wildcard' }]
			)
	};
}

/**
The admin credential for an update: a CI token exchanged through a control
trust rule with `--github-oidc`, otherwise the session cached by
`cupboard login`. Each origin has one provider, so every request to that
origin uses the token that the provider renews. With `--github-oidc`, the
deploy requests a GitHub token whose audience is `--audience`, or otherwise
the deployment URL from before this run, and `storedSessionFor` does not
read stored sessions.
*/
export function adminAccessFor(
	options: { readonly githubOidc?: boolean; readonly audience?: Audience },
	sources: AdminCredentialSources
): AdminAccessFactory {
	return (currentUrl) => {
		const providers = new Map<string, TokenProvider>();
		const audience = options.audience ?? audienceSchema.parse(currentUrl);
		const create = (url: URL): TokenProvider =>
			options.githubOidc === true
				? sources.githubOidc(url, audience)
				: sources.session(url);

		return {
			credentialFor: (url) => {
				const existing = providers.get(url.origin);

				if (existing !== undefined) {
					return existing;
				}

				const created = create(url);
				providers.set(url.origin, created);

				return created;
			},
			...(options.githubOidc !== true && {
				storedSessionFor: sources.storedSession
			})
		};
	};
}

// The Workers' binding for the control database, which records the admin.
const controlDatabaseBinding = 'CONTROL_DB';
const legacyDatabaseBinding = 'CUPBOARD_DB';

function controlDatabaseName(config: DeploymentConfig): string | undefined {
	return (
		config.control.d1Databases.find(
			(database) => database.binding === controlDatabaseBinding
		) ??
		config.control.d1Databases.find(
			(database) => database.binding === legacyDatabaseBinding
		)
	)?.databaseName;
}

function boundDatabaseId(
	configuration: ScriptConfiguration | undefined,
	bindingName: string = legacyDatabaseBinding
): DatabaseId | undefined {
	return configuration?.bindings.flatMap((binding) => {
		const parsed = liveD1BindingSchema.safeParse(binding);

		return parsed.success && parsed.data.name === bindingName
			? parsed.data.database_id
			: [];
	})[0];
}

/**
The Cloudflare reads that determine who may change the deployment.
*/
export type AuthorityApi = Pick<
	CloudflareApi,
	| 'findD1Database'
	| 'findD1DatabaseName'
	| 'd1QueryRows'
	| 'findCustomDomain'
	| 'listCustomDomains'
	| 'getWorkersDevSubdomain'
	| 'getScriptConfiguration'
>;

export interface AuthorityWorld {
	readonly ui: DeployUi;
	readonly api: AuthorityApi;
	readonly adminAccess: AdminAccessFactory;
	readonly checkAdmin: (url: URL, credential: TokenProvider) => Promise<void>;
	readonly servesCupboard: (url: URL) => Promise<boolean>;
	readonly logInAsAdmin?: (url: URL, admin: OwnerBinding) => Promise<void>;
	readonly signIn: BoundSignIn;
	readonly cloudflareLoginIdToken?: string;
	readonly firstTenantSlug?: string;
	readonly chooseFirstTenantSlug: (
		deploymentUrl: URL
	) => Promise<string | undefined>;
	/**
	Asks whether the claim may make `claimant` the admin.
	*/
	readonly confirmClaim: (claimant: Claimant) => Promise<boolean>;
	readonly interactive: boolean;
	readonly signal?: AbortSignal | undefined;
}

/**
Determines who may change the deployment before anything changes, with the
rules of {@link decideAuthority}, and reports the result. The deployment's
current URL is the URL that the last deploy recorded on the control Worker.
A deployment from an earlier release has no record, and its current URL is
the custom domain routed to the control Worker, or the workers.dev URL. A
record whose URL is no longer routed to the control Worker, which a failed
move leaves, is ignored with a warning, and the routed URL is used. An
update checks its admin token against the current URL. When the plan moves
the deployment, the update also needs a token for the new URL: the deploy
checks it live if the new URL already serves the deployment, and otherwise
reads it from a session stored on this machine. A first deploy asks for the
first tenant's slug and reads the claimant from the Cloudflare login for the
account. When this run opened no such login, or the claim uses another
issuer or client, it signs the operator in with the issuer and client from
`--oidc-issuer` and `--client-id`. It then prints who the claim will make
the admin and asks for confirmation.
*/
export async function establishAuthority(
	plans: {
		readonly agreed: {
			readonly config: DeploymentConfig;
			readonly domain: string | undefined;
		};
	},
	world: AuthorityWorld
): Promise<EstablishedAuthority> {
	const { ui, api } = world;
	const controlName = plans.agreed.config.control.name;
	const urlFor = async (
		domain: string | undefined
	): Promise<URL | undefined> => {
		const url = await deploymentUrl(api, controlName, domain);

		return url === undefined ? undefined : new URL(url);
	};
	const control = await api.getScriptConfiguration(controlName);
	// Without the control Worker, the tenant Worker's binding shows which
	// database the deployment used.
	const legacyConfiguration =
		control ??
		(await api.getScriptConfiguration(plans.agreed.config.tenant.name));
	const legacyId = boundDatabaseId(legacyConfiguration);
	const controlId = boundDatabaseId(control, controlDatabaseBinding);
	const sharedName = plans.agreed.config.control.d1Databases.find(
		(binding) => binding.binding === legacyDatabaseBinding
	)?.databaseName;
	const plannedControlName = plans.agreed.config.control.d1Databases.find(
		(binding) => binding.binding === controlDatabaseBinding
	)?.databaseName;
	const plannedControlId =
		plannedControlName === undefined
			? undefined
			: await api.findD1Database(plannedControlName);
	const targetId = controlId ?? plannedControlId;
	const ready =
		targetId === undefined
			? undefined
			: await controlDatabaseReadiness(api, targetId);
	if (ready !== undefined && ready.source !== legacyId) {
		throw new ControlDatabaseAuthorityError(
			'the control database records another source database'
		);
	}
	if (controlId !== undefined && legacyId === undefined) {
		throw new ControlDatabaseAuthorityError(
			'the deployed control Worker has no shared database binding'
		);
	}
	const boundId =
		controlId !== undefined && ready?.state === 'ready' ? controlId : legacyId;
	const isSameSharedDatabase =
		plannedControlName !== undefined &&
		legacyId !== undefined &&
		sharedName !== undefined &&
		(await api.findD1Database(sharedName)) === legacyId;
	const canTransferLegacy = isSameSharedDatabase && ready?.state !== 'ready';
	if (
		canTransferLegacy &&
		controlId !== undefined &&
		plannedControlId !== controlId
	) {
		throw new ControlDatabaseAuthorityError(
			'the plan changes a partially copied control database'
		);
	}
	const canResumeTransfer =
		isSameSharedDatabase &&
		controlId !== undefined &&
		controlId === plannedControlId &&
		ready !== undefined &&
		(await isFrozenControlTransfer(api, legacyId, controlId));
	if (canResumeTransfer) {
		ui.info(
			'Resuming the frozen control database transfer with Cloudflare deployment credentials. Administrator sign-in is checked after cutover.'
		);
	}
	const boundName =
		boundId === undefined ? undefined : await api.findD1DatabaseName(boundId);
	const currentUrl = async (): Promise<URL | undefined> => {
		const recorded =
			control === undefined
				? undefined
				: recordedDeploymentUrl(control.bindings);

		if (recorded === undefined) {
			return urlFor(await api.findCustomDomain(controlName));
		}

		const subdomainUrl = await urlFor(undefined);

		if (recorded.origin === subdomainUrl?.origin) {
			return recorded;
		}

		const routedHostnames = await api.listCustomDomains(controlName);

		if (routedHostnames.includes(recorded.hostname)) {
			return recorded;
		}

		// The upload records the new URL before the custom domain is routed, so a
		// move that failed in between leaves a record that nothing serves.
		const routed = await urlFor(await api.findCustomDomain(controlName));
		ui.warn(
			`The control Worker records ${recorded.origin} as the deployment URL ` +
				`(${deploymentUrlVariable}), but that URL is not routed to it, so an ` +
				'earlier move did not finish. The deploy uses the routed URL ' +
				`${routed?.origin ?? '(none)'} instead.`
		);

		return routed;
	};

	// Not run inside a reporter phase, because a first deploy may open a
	// browser to log in.
	const authority = await decideAuthority(
		{
			// A binding to a database that no longer exists has no admin to read.
			boundDatabase:
				boundId === undefined || boundName === undefined
					? undefined
					: { id: boundId, name: boundName },
			plannedDatabaseName: controlDatabaseName(plans.agreed.config),
			...(canTransferLegacy && { legacyTransfer: true }),
			...(canResumeTransfer && { controlTransferRecovery: true }),
			controlScriptName: controlName,
			isControlDeployed: control !== undefined,
			interactive: world.interactive
		},
		{
			api,
			servesCupboard: world.servesCupboard,
			...(world.logInAsAdmin !== undefined && {
				logInAsAdmin: world.logInAsAdmin
			}),
			currentUrl,
			newUrl: () => urlFor(plans.agreed.domain),
			adminAccess: world.adminAccess,
			checkAdmin: world.checkAdmin,
			signIn: world.signIn,
			...(world.cloudflareLoginIdToken !== undefined && {
				cloudflareLoginIdToken: world.cloudflareLoginIdToken
			}),
			...(world.firstTenantSlug !== undefined && {
				firstTenantSlug: world.firstTenantSlug
			}),
			chooseFirstTenantSlug: world.chooseFirstTenantSlug,
			generateClaimSecret,
			...(world.signal !== undefined && { signal: world.signal })
		}
	);

	switch (authority.kind) {
		case 'admin': {
			ui.success(
				`Authorised to update the deployment administered by ${principalLabel(authority.admin)}`
			);
			break;
		}
		case 'bootstrap': {
			ui.info(
				'This deployment has no admin yet. Once it is deployed, the claim ' +
					`makes ${claimantLabel(authority.claimant)} its admin, and the ` +
					'claim cannot be undone. For the claim, the deploy sets a ' +
					`generated secret, ${claimSecretName}, on the control Worker and ` +
					'removes it afterwards.'
			);

			if (!(await world.confirmClaim(authority.claimant))) {
				return { kind: 'declined' };
			}

			break;
		}
		case 'unclaimed': {
			ui.warn(
				'This deployment has no admin, and this run has no terminal to log ' +
					'in from. It will be deployed without an admin.'
			);
			break;
		}
		case 'declined': {
			break;
		}
	}

	return authority;
}

export class ControlDatabaseAuthorityError extends CliError {
	constructor(detail: string) {
		super(
			`The control database cannot be selected: ${detail}. No deployment changes were made.`
		);
		this.name = 'ControlDatabaseAuthorityError';
	}
}

async function controlDatabaseReadiness(
	api: Pick<AuthorityApi, 'd1QueryRows'>,
	database: DatabaseId
): Promise<{ source: string; state: 'copying' | 'ready' } | undefined> {
	const columns = await api.d1QueryRows(
		database,
		"SELECT name FROM pragma_table_info('control_database_ready');"
	);
	if (columns.length === 0) {
		return undefined;
	}
	const rows = await api.d1QueryRows(
		database,
		"SELECT json_array(source_database_id, state) FROM control_database_ready WHERE id = 'current';"
	);
	if (rows.length === 0) {
		return undefined;
	}
	if (rows.length !== 1) {
		throw new ControlDatabaseAuthorityError(
			'the control readiness record is ambiguous'
		);
	}
	const [source, state] = z
		.tuple([z.string(), z.enum(['copying', 'ready'])])
		.parse(JSON.parse(rows[0] ?? 'null'));
	return { source, state };
}

async function isFrozenControlTransfer(
	api: Pick<AuthorityApi, 'd1QueryRows'>,
	source: DatabaseId,
	target: DatabaseId
): Promise<boolean> {
	const columns = await api.d1QueryRows(
		source,
		"SELECT name FROM pragma_table_info('control_database_split');"
	);
	if (columns.length === 0) {
		return false;
	}
	const targets = await api.d1QueryRows(
		source,
		"SELECT target_database_id FROM control_database_split WHERE id = 'current' AND EXISTS (SELECT 1 FROM deployment_transition WHERE id = 'control-database-split' AND state = 'expanded' AND contracted_at IS NOT NULL);"
	);
	return targets.length === 1 && targets[0] === target;
}
