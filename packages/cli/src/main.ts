#!/usr/bin/env -S node
import { configureConnectionAttempts } from '@cupboard/shared/connection-attempts';
import { initialiseTracing } from '@cupboard/shared/node-tracing';

import { configureCompressionThreadPool } from './push/thread-pool.ts';
import { runCli } from './run.ts';

configureCompressionThreadPool();
configureConnectionAttempts();
initialiseTracing();

const exitCode = await runCli();

if (exitCode !== 0) {
	process.exit(exitCode);
}
