import { configureConnectionAttempts } from '@cupboard/shared/connection-attempts';
import { installBase64Polyfill } from '@cupboard/shared/node-base64-polyfill';
import { initialiseTracing } from '@cupboard/shared/node-tracing';

import { withActionLogging } from './logging.ts';

installBase64Polyfill();
configureConnectionAttempts();
initialiseTracing();

void withActionLogging('cupboard.action.diagnostics', process.env, () =>
	Promise.resolve()
);
