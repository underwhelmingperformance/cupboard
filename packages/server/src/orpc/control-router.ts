import { type Logger } from '@cupboard/logger';
import { controlContract } from '@cupboard/protocol/contract';
import { implement } from '@orpc/server';
import { z } from 'zod';

import { type AccessTokenClaims } from '../auth/auth.ts';
import { type Principal } from '../auth/principal.ts';
import {
	controlCheck,
	controlInstance,
	controlInstanceInitialise,
	controlKeyRetire,
	controlKeyRotate,
	controlKeys,
	controlMembershipRebuild,
	controlOidcTrustAdd,
	controlOidcTrustGet,
	controlOidcTrustList,
	controlOidcTrustRemove,
	controlSessionList,
	controlSessionRevoke,
	controlTenantCreate,
	controlTenantGetQuota,
	controlTenantList,
	controlTenantOffboard,
	controlTenantResume,
	controlTenantSetQuota,
	controlTenantSuspend
} from '../control/control-plane.ts';
import {
	enforceControlDatabaseValidationSecret,
	validateControlDatabase
} from '../control/database-validation.ts';
import { controlDeploymentTransitions } from '../control/deployment-transitions.ts';
import {
	controlLocalStepStatus,
	enqueueLocalStepWakes
} from '../control/local-step.ts';
import {
	type FilterWriteRetry,
	rebuildMembershipFilter
} from '../control/tenant-membership.ts';
import { type FaultOutcome } from '../http/fault-response.ts';

import { authoriseRequest } from './authorise.ts';
import { bridgedError } from './error-bridge.ts';

export interface ControlOrpcContext {
	readonly request: Request;
	// Returns the request's principal, which is the public principal when the
	// request has no valid control token. Every call returns the same result.
	readonly authenticate: () => Promise<Principal<AccessTokenClaims, never>>;
	readonly env: Env;
	readonly logger: Logger;
	readonly resHeaders?: Headers;
	// Receives the FaultOutcome that the error bridge reports for a procedure
	// that fails.
	readonly onFaultOutcome?: (outcome: FaultOutcome) => void;
	// The waits between the membership filter writes of a tenant create. A test
	// passes waits that return at once; the worker leaves it unset.
	readonly filterWriteRetry?: FilterWriteRetry;
}

// Verify every control token and check the procedure's declared operation
// against its grants before the handler runs.
const os = implement(controlContract)
	.$context<ControlOrpcContext>()
	.use(async ({ context, next }) => {
		try {
			return await next();
		} catch (error) {
			throw bridgedError(context.logger, error, {
				responseHeaders: context.resHeaders,
				onOutcome: context.onFaultOutcome
			});
		}
	})
	.use(async ({ context, procedure, next }, input) => {
		const secret = z.object({ secret: z.string() }).safeParse(input);

		if (
			procedure['~orpc'].meta.acceptsControlDatabaseValidationSecret === true &&
			secret.success
		) {
			await enforceControlDatabaseValidationSecret(
				context.env,
				secret.data.secret
			);
			return next();
		}

		await authoriseRequest(
			await context.authenticate(),
			procedure['~orpc'].meta,
			input
		);

		return next();
	});

export const controlRouter = os.router({
	check: os.check.handler(({ context }) => controlCheck(context.env)),
	database: {
		validate: os.database.validate.handler(({ context }) =>
			validateControlDatabase(context.env)
		)
	},
	instance: {
		get: os.instance.get.handler(({ context }) => controlInstance(context.env)),
		initialise: os.instance.initialise.handler(({ input, context }) =>
			controlInstanceInitialise(context.env, input.name)
		)
	},
	keys: {
		list: os.keys.list.handler(({ context }) => controlKeys(context.env)),
		rotate: os.keys.rotate.handler(({ context }) =>
			controlKeyRotate(context.env)
		),
		retire: os.keys.retire.handler(({ input, context }) =>
			controlKeyRetire(context.env, input.kid)
		)
	},
	sessions: {
		list: os.sessions.list.handler(({ context }) =>
			controlSessionList(context.request, context.env)
		),
		revoke: os.sessions.revoke.handler(({ input, context }) =>
			controlSessionRevoke(context.request, context.env, input.id)
		)
	},
	tenants: {
		list: os.tenants.list.handler(({ input, context }) =>
			controlTenantList(context.env, input)
		),
		create: os.tenants.create.handler(({ input, context }) => {
			const requestUrl = new URL(context.request.url);
			return controlTenantCreate(
				context.env,
				input,
				requestUrl.origin,
				context.logger,
				(env) => rebuildMembershipFilter(env, context.filterWriteRetry)
			);
		}),
		suspend: os.tenants.suspend.handler(({ input, context }) =>
			controlTenantSuspend(context.env, input.id)
		),
		resume: os.tenants.resume.handler(({ input, context }) =>
			controlTenantResume(context.env, input.id)
		),
		getQuota: os.tenants.getQuota.handler(({ input, context }) =>
			controlTenantGetQuota(context.env, input.id)
		),
		setQuota: os.tenants.setQuota.handler(({ input, context }) =>
			controlTenantSetQuota(context.env, input.id, input.quota)
		),
		remove: os.tenants.remove.handler(({ input, context }) =>
			controlTenantOffboard(context.env, input.id)
		)
	},
	membership: {
		rebuild: os.membership.rebuild.handler(({ input, context }) =>
			controlMembershipRebuild(context.env, input)
		)
	},
	deployment: {
		transitions: os.deployment.transitions.handler(({ context }) =>
			controlDeploymentTransitions(context.env)
		)
	},
	localStep: {
		status: os.localStep.status.handler(({ context }) =>
			controlLocalStepStatus(context.env)
		),
		wake: os.localStep.wake.handler(({ context }) =>
			enqueueLocalStepWakes(context.env)
		)
	},
	oidcTrust: {
		list: os.oidcTrust.list.handler(({ context }) =>
			controlOidcTrustList(context.env)
		),
		get: os.oidcTrust.get.handler(({ input, context }) =>
			controlOidcTrustGet(context.env, input.id)
		),
		add: os.oidcTrust.add.handler(({ input, context }) =>
			controlOidcTrustAdd(context.env, input)
		),
		remove: os.oidcTrust.remove.handler(({ input, context }) =>
			controlOidcTrustRemove(context.env, input.id)
		)
	}
});
