import { configureConnectionAttempts } from '@cupboard/shared/connection-attempts';
import { installBase64Polyfill } from '@cupboard/shared/node-base64-polyfill';
import { initialiseTracing } from '@cupboard/shared/node-tracing';

import { nativeEvaluationWorker, runNativeEvaluation } from './native.ts';

installBase64Polyfill();
configureConnectionAttempts();
initialiseTracing();

void runNativeEvaluation(nativeEvaluationWorker);
