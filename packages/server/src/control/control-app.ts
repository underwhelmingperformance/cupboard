import { type Logger } from '@cupboard/logger';
import { controlContract } from '@cupboard/protocol/contract';
import { Hono } from 'hono';

import {
	githubWebhookSubject,
	handleGithubWebhook
} from '../github/webhook-handler.ts';
import { githubWebhookVerificationKeys } from '../github/webhook-keys.ts';
import { serverErrorHandler } from '../http/error-response.ts';
import {
	type FaultOutcome,
	recordFaultOutcome
} from '../http/fault-response.ts';
import { notFoundResponse } from '../http/http.ts';
import { loggerMiddleware } from '../observability/logging.ts';
import {
	admitContractRequest,
	authenticateOnce,
	ContractRequest,
	contractRequestMaxBytes,
	refusePublicBody
} from '../orpc/contract-request.ts';
import { controlOrpcHandler } from '../orpc/handler.ts';

import {
	controlAsMetadata,
	controlJwks,
	controlPrincipal,
	controlRevoke,
	controlTokenExchange
} from './control-plane.ts';
import { requestControlEnv } from './database.ts';
import { handleSignup } from './signup.ts';

interface ControlHonoEnv {
	Bindings: Env;
	Variables: {
		logger: Logger;
		faultOutcome: FaultOutcome | undefined;
	};
}

// The bare-host control surface: the control plane's own OAuth issuer, entirely
// separate from every tenant (I3). It issues global-admin tokens and publishes
// the keys that verify them.
export function buildControlApp() {
	const app = new Hono<ControlHonoEnv>();
	app.onError(serverErrorHandler).notFound(() => notFoundResponse());

	// Seed the request logger before any control route runs, so a fault raised in
	// the handlers or the error handler is logged with the request's fields.
	app.use(loggerMiddleware);
	app.use(async (context, next) => {
		context.env = requestControlEnv(context.env);
		await next();
	});

	app.use('/control/*', async (context, next) => {
		const authenticate = authenticateOnce(async () => {
			admitContractRequest(context.req.raw);

			return refusePublicBody(
				context.req.raw,
				await controlPrincipal(context.req.raw, context.env)
			);
		});
		const validationRoute = controlContract.database.validate['~orpc'].route;
		const isDatabaseValidation =
			validationRoute.path !== undefined &&
			context.req.method === validationRoute.method &&
			new URL(context.req.url).pathname === `/control${validationRoute.path}`;
		const admitValidation = (): Promise<void> =>
			Promise.try(() => {
				admitContractRequest(context.req.raw);
			});
		const contract = new ContractRequest(
			context.req.raw,
			isDatabaseValidation ? admitValidation : authenticate,
			isDatabaseValidation ? 512 : contractRequestMaxBytes
		);
		const { matched: isMatched, response } = await controlOrpcHandler.handle(
			contract.request,
			{
				prefix: '/control',
				context: {
					request: context.req.raw,
					authenticate,
					env: context.env,
					logger: context.get('logger'),
					onFaultOutcome: (outcome) => {
						recordFaultOutcome(context, outcome);
					}
				}
			}
		);

		if (isMatched) {
			contract.refuseOversizeBody();
			return response;
		}

		await next();
	});

	app.post('/token', (context) =>
		controlTokenExchange(context.req.raw, context.env, context.get('logger'))
	);
	app.post('/revoke', (context) =>
		controlRevoke(context.req.raw, context.env, context.get('logger'))
	);
	app.post('/signup', (context) => handleSignup(context.req.raw, context.env));
	app.post(
		'/github/webhooks/:tenant/:accessKeyId/:secretVersion',
		(context) => {
			const subject = githubWebhookSubject(context.req.param());

			if (subject === undefined) {
				return notFoundResponse();
			}

			return handleGithubWebhook(context.req.raw, subject, {
				keys: githubWebhookVerificationKeys(context.env),
				queue: context.env.MAINTENANCE_QUEUE,
				now: () => new Date()
			});
		}
	);
	// Served uncached so a key rotation is visible across colos at once.
	app.get('/.well-known/jwks.json', async (context) =>
		context.json(await controlJwks(context.env), 200, {
			'cache-control': 'no-cache'
		})
	);
	app.get('/.well-known/oauth-authorization-server', (context) =>
		context.json(controlAsMetadata(context.req.raw, context.env))
	);

	return app;
}

export const controlApp = buildControlApp();
