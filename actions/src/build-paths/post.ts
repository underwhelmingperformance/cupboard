import { configureConnectionAttempts } from '@cupboard/shared/connection-attempts';
import { installBase64Polyfill } from '@cupboard/shared/node-base64-polyfill';
import { initialiseTracing } from '@cupboard/shared/node-tracing';

import { uploadDiagnostics } from '../diagnostics/upload.ts';

import { nativeBuildPost, runNativeBuild } from './native.ts';

installBase64Polyfill();
configureConnectionAttempts();
initialiseTracing();

async function post(): Promise<void> {
	await runNativeBuild(nativeBuildPost);
	await uploadDiagnostics();
}

void post();
