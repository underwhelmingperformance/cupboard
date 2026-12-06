import path from 'node:path';
import process from 'node:process';

import { resolveSink } from '@cupboard/logger';
import { publishTargetsSchema } from '@cupboard/protocol/publish-plan';
import { CodedError, formatErrorWithCauses } from '@cupboard/shared/errors';
import { subprocessTraceEnvironment } from '@cupboard/shared/node-tracing';
import { z } from 'zod';

import { cupboardDebugArguments } from '../cupboard-run.ts';
import { withActionLogging } from '../diagnostics/logging.ts';
import { type Environment, requireEnvironment, setOutput } from '../inputs.ts';

import {
	type CapturedCommand,
	captureEvaluationProcess,
	evaluateTargetManifest,
	type ManifestEvaluationOptions
} from './manifest-evaluator.ts';
import { withEvaluationMonitor } from './monitor.ts';

export interface NativeEvaluationDependencies {
	readonly workerPath?: string;
	readonly capture?: (command: CapturedCommand) => Promise<string>;
}

class EvaluationSignalError extends CodedError {
	public readonly signal: 'SIGINT' | 'SIGTERM';
	constructor(signal: 'SIGINT' | 'SIGTERM') {
		super(`Target manifest evaluation cancelled by ${signal}.`);
		this.signal = signal;
		this.name = 'EvaluationSignalError';
	}
	override get exitCode(): number {
		return this.signal === 'SIGINT' ? 130 : 143;
	}
}

/**
Reads the target expression and publication scope from action inputs.
*/
export function evaluationInputs(
	environment: Environment
): ManifestEvaluationOptions {
	return {
		targets: requireEnvironment(environment, 'INPUT_TARGETS'),
		publish: z
			.enum(['none', 'outputs', 'built', 'closure'])
			.parse(environment.INPUT_PUBLISH ?? 'outputs')
	};
}

/**
Publishes the complete worker result after the optional read wrapper closes.
*/
export async function nativeEvaluationMain(
	environment: Environment,
	options: {
		signal?: AbortSignal;
		dependencies?: NativeEvaluationDependencies;
	} = {}
): Promise<void> {
	const signal = options.signal;
	const dependencies = options.dependencies ?? {};
	evaluationInputs(environment);
	const worker: readonly [string, string] = [
		process.execPath,
		dependencies.workerPath ??
			path.join(path.dirname(process.argv[1] ?? process.execPath), 'worker.cjs')
	];
	const target = environment['INPUT_READ-SESSION-TARGET'] ?? '';
	let command: readonly [string, ...string[]] = worker;
	if (target !== '') {
		const cupboard = requireEnvironment(environment, 'INPUT_CUPBOARD-PATH');
		const audience = environment.INPUT_AUDIENCE?.trim() ?? '';
		const cacheValue = environment['INPUT_READ-SESSION-CACHES'];
		const cacheInput: unknown = JSON.parse(
			cacheValue === '' ? '[]' : (cacheValue ?? '[]')
		);
		const caches = z.array(z.string().regex(/^[^\r\n]*$/u)).parse(cacheInput);
		const view = environment['INPUT_READ-SESSION-VIEW'] ?? '';
		command = [
			cupboard,
			...(await cupboardDebugArguments(cupboard, environment, { signal })),
			'run',
			target,
			'--github-oidc',
			...(audience === '' ? [] : ['--audience', audience]),
			...caches.flatMap((cache) =>
				cache === '' ? [] : ['--read-cache', cache]
			),
			...(view === '' ? [] : ['--reuse-view', view]),
			'--',
			...worker
		];
	}
	const [executable, ...arguments_] = command;
	const stdout = await withEvaluationMonitor(environment, () =>
		(dependencies.capture ?? captureEvaluationProcess)({
			executable,
			arguments: arguments_,
			environment: { ...environment, ...subprocessTraceEnvironment() },
			...(signal !== undefined && { signal })
		})
	);
	signal?.throwIfAborted();
	const manifest: unknown = JSON.parse(stdout);
	publishTargetsSchema.parse(manifest);
	await setOutput(environment, 'manifest', JSON.stringify(manifest));
}

/**
Evaluates every target within the worker's inherited read-token session.
*/
export async function nativeEvaluationWorker(
	environment: Environment,
	options: {
		signal?: AbortSignal;
		dependencies?: NativeEvaluationDependencies;
	} = {}
): Promise<void> {
	const signal = options.signal;
	const dependencies = options.dependencies ?? {};
	const diagnostic =
		environment.RUNNER_DEBUG === '1'
			? (event: unknown): void => {
					process.stderr.write(`${JSON.stringify(event)}\n`);
				}
			: undefined;
	const manifest = await evaluateTargetManifest(
		{
			...evaluationInputs(environment),
			...(diagnostic !== undefined && { onProgress: diagnostic })
		},
		(arguments_, internalSignal, onFailure) =>
			(dependencies.capture ?? captureEvaluationProcess)({
				executable: 'nix',
				arguments: arguments_,
				environment,
				signal: internalSignal,
				externalSignal: signal,
				onFailure
			}),
		signal
	);
	signal?.throwIfAborted();
	process.stdout.write(`${manifest}\n`);
}

/**
Joins the operation before reporting a failure or external interruption.
*/
export async function runNativeEvaluation(
	operation: (
		environment: Environment,
		options?: { signal?: AbortSignal }
	) => Promise<void>
): Promise<void> {
	return withActionLogging(
		'cupboard.action.evaluation',
		process.env,
		() => executeNativeEvaluation(operation),
		resolveSink({ stdout: process.stderr })
	);
}

async function executeNativeEvaluation(
	operation: (
		environment: Environment,
		options?: { signal?: AbortSignal }
	) => Promise<void>
): Promise<void> {
	// The worker writes the manifest to stdout, and the main process parses
	// all of stdout as JSON.
	const controller = new AbortController();
	const interrupt = (): void => {
		controller.abort(new EvaluationSignalError('SIGINT'));
	};
	const terminate = (): void => {
		controller.abort(new EvaluationSignalError('SIGTERM'));
	};
	process.once('SIGINT', interrupt);
	process.once('SIGTERM', terminate);
	try {
		await operation(process.env, { signal: controller.signal });
	} catch (error) {
		process.stderr.write(`${formatErrorWithCauses(error)}\n`);
		process.exitCode = error instanceof CodedError ? error.exitCode : 1;
	} finally {
		process.removeListener('SIGINT', interrupt);
		process.removeListener('SIGTERM', terminate);
	}
}
