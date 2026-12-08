import { getState, setFailed } from '@actions/core';
import { configureConnectionAttempts } from '@cupboard/shared/connection-attempts';
import { formatErrorWithCauses } from '@cupboard/shared/errors';
import { installBase64Polyfill } from '@cupboard/shared/node-base64-polyfill';
import { initialiseTracing } from '@cupboard/shared/node-tracing';

import { withActionLogging } from '../diagnostics/logging.ts';
import { uploadDiagnostics } from '../diagnostics/upload.ts';

import { builderHookStateKey, removeBuilderHook } from './hook.ts';

async function post(): Promise<void> {
	const directory = getState(builderHookStateKey);
	if (directory !== '') {
		await removeBuilderHook(directory);
	}
}

installBase64Polyfill();
configureConnectionAttempts();
initialiseTracing();

async function finalise(): Promise<void> {
	try {
		await withActionLogging(
			'cupboard.action.prepare-builders.post',
			process.env,
			post
		);
	} finally {
		await uploadDiagnostics();
	}
}

void finalise().catch((error: unknown) => {
	setFailed(formatErrorWithCauses(error));
});
