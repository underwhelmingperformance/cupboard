import {
	clackSink,
	type CliUi,
	ConfirmationRequiredError,
	createCliUi,
	resolveReporterMode
} from '@cupboard/cli-ui';
import {
	configureLogging,
	type Logger,
	rootLogger,
	type Sink
} from '@cupboard/logger';
import { createFileSink, type FileLogging } from '@cupboard/logger/file';
import { jsonLinesSink } from '@cupboard/logger/sinks';
import {
	type PresentationLevel,
	type Reporter,
	type ReporterMode,
	wasErrorReported
} from '@cupboard/reporter';
import { usageExitCode } from '@cupboard/shared/errors';
import { Command, CommanderError, InvalidArgumentError } from 'commander';
import pc from 'picocolors';
import { z } from 'zod';

import { isAbortError } from './abort.ts';
import { translateRpcError } from './client/rpc-errors.ts';
import { registerAccessKeyCommands } from './commands/access-key.ts';
import { registerAttestCommands } from './commands/attest.ts';
import { registerAuthKeyCommands } from './commands/auth-key.ts';
import { registerBuildInputsCommands } from './commands/build-inputs.ts';
import { registerBuildPushCommand } from './commands/build-push.ts';
import { registerCacheCommands } from './commands/cache.ts';
import { registerCheckCommand } from './commands/check.ts';
import { registerConfigCommand } from './commands/config.ts';
import { registerConfirmCommand } from './commands/confirm.ts';
import { registerControlKeyCommands } from './commands/control-key.ts';
import { registerDeleteCommand } from './commands/delete.ts';
import { registerDeployCommand } from './commands/deploy.ts';
import { registerDeploymentCommands } from './commands/deployment.ts';
import { registerDocumentVersionsCommand } from './commands/document-versions.ts';
import { registerGithubCommands } from './commands/github.ts';
import { registerKeyCommands } from './commands/key.ts';
import { registerLoginCommand } from './commands/login.ts';
import { registerLogoutCommand } from './commands/logout.ts';
import {
	registerControlOidcTrustCommands,
	registerOidcTrustCommands
} from './commands/oidc-trust.ts';
import { registerPlanCommands } from './commands/plan-cohort.ts';
import { registerPolicyCommands } from './commands/policy.ts';
import { registerPubkeyCommand } from './commands/pubkey.ts';
import { registerPushCommand } from './commands/push.ts';
import { registerReuseViewCommands } from './commands/reuse-view.ts';
import { registerRootCommands } from './commands/root.ts';
import { registerRunCommand } from './commands/run.ts';
import { registerSessionCommands } from './commands/session.ts';
import { registerStatsCommand } from './commands/stats.ts';
import { registerTenantCommands } from './commands/tenant.ts';
import { registerWhoamiCommand } from './commands/whoami.ts';
import { errorExitCode } from './exit-code.ts';
import { formatHumanError, type HumanErrorOptions } from './human-errors.ts';
import { cupboardVersion } from './version.ts';

export interface GlobalOptions {
	readonly outputMode?: ReporterMode;
	readonly colour?: boolean;
	readonly resultFile?: string;
	readonly logFile?: string;
	readonly details?: boolean;
	readonly debug?: boolean;
}

const reporterModeSchema = z.enum([
	'terminal',
	'json',
	'github'
]) satisfies z.ZodType<ReporterMode>;

// Parse `--output-mode` into a `ReporterMode` at the flag boundary, so the rest
// of the CLI never handles the raw string. A bad value is a usage error.
function parseOutputMode(value: string): ReporterMode {
	const parsed = reporterModeSchema.safeParse(value);

	if (!parsed.success) {
		throw new InvalidArgumentError(
			`Output mode must be one of: ${reporterModeSchema.options.join(', ')}.`
		);
	}

	return parsed.data;
}

// The LogTape sink a run's diagnostics are written to: clack narration in
// terminal mode (sharing the UI's colour setting), or line-delimited JSON on
// stderr in machine mode, so structured logs never reach stdout, which carries
// the command's own output.
function loggingSink(mode: ReporterMode, colour: boolean | undefined): Sink {
	if (mode === 'terminal') {
		return clackSink(pc.createColors(colour ?? pc.isColorSupported));
	}

	return jsonLinesSink((line) => process.stderr.write(line));
}

// The command-scoped logger for the run in progress, set once the invoked
// subcommand is known (the `preAction` hook). It is held on an object so the
// hook can replace the field. Before the first command begins, callers fall
// back to the bare root logger.
const commandLoggerState: { logger?: Logger } = {};
const errorContexts = new WeakMap<Command, HumanErrorOptions>();

/**
The logger for the running command: the application root logger tagged with
the invoked subcommand's name, so every record it emits carries `command`.
Handlers call this to obtain a logger without threading one through their
signatures. Before the first command begins, it returns {@link rootLogger}.
*/
export function commandLogger(): Logger {
	return commandLoggerState.logger ?? rootLogger();
}

export interface ProgramOptions {
	readonly signal?: AbortSignal;
	readonly onFileLogging?: (logging: FileLogging) => void;
}

export function buildProgram(options: ProgramOptions = {}): Command {
	const command = new Command();
	const program = command
		.name('cupboard')
		.description(
			'Deploy and manage cupboard, a multi-tenant Nix binary cache on ' +
				'Cloudflare Workers. Push store paths, manage tenants and keys, and ' +
				'configure Nix clients.'
		)
		.version(cupboardVersion)
		.option(
			'--output-mode <mode>',
			'choose the output format: terminal (interactive, with progress), json (one JSON object per line) or github (GitHub Actions workflow commands)',
			parseOutputMode
		)
		.option('--details', 'show additional configuration and domain information')
		.option('--debug', 'include details and internal diagnostics')
		.option(
			'--log-file <path>',
			'replace this file with trace-level JSONL logs (.zst or .gz for compression)'
		)
		.option('--colour', 'force ANSI colour output')
		.option('--no-colour', 'disable ANSI colour output')
		.option(
			'--result-file <path>',
			"append the command's results to this file, one JSON object per line"
		)
		.addHelpText(
			'after',
			'\nMost commands need you to sign in first with ' +
				'`cupboard login <url>`.'
		)
		// Throw a CommanderError with commander's own error text suppressed, so a
		// usage error (unknown command, missing argument) reaches the top-level
		// funnel and is reported once in the active mode, not as prose plus a usage
		// block.
		.exitOverride()
		.configureOutput({
			outputError: () => {
				// The top-level funnel reports the failure; commander stays silent.
			}
		})
		// Both the global flags and the invoked subcommand are known here, so this
		// is where a run's output mode and colour are decided: configure logging
		// once (the call is idempotent) and tag the root logger with the command
		// name for its handler.
		.hook('preAction', (_thisCommand, actionCommand) => {
			const mode = reporterModeFromGlobals(command);
			const filename = command.opts<GlobalOptions>().logFile;
			const file =
				filename === undefined ? undefined : createFileSink(filename);

			if (file !== undefined) {
				options.onFileLogging?.(file);
			}

			configureLogging({
				sink: loggingSink(mode, colourFromGlobals(command)),
				...(file !== undefined && { fileSink: file.sink }),
				lowestLevel:
					presentationFromGlobals(command) === 'debug' ? 'debug' : 'warning'
			});
			const path: string[] = [];
			let current: Command | null = actionCommand;
			while (current !== null && current !== command) {
				path.unshift(current.name());
				current = current.parent;
			}
			errorContexts.set(command, {
				action: `run cupboard ${path.join(' ')}`,
				target: actionCommand.processedArgs.find(
					(value: unknown) => value instanceof URL
				)
			});
			commandLoggerState.logger = rootLogger().with({
				command: actionCommand.name()
			});
		});

	registerDeployCommand(program, options);
	registerDeploymentCommands(program, options);
	registerLoginCommand(program, options);
	registerLogoutCommand(program, options);
	registerWhoamiCommand(program, options);
	registerAttestCommands(program, { ...options });
	registerPushCommand(program, { ...options });
	registerBuildPushCommand(program, options);
	registerRunCommand(program, options);
	registerConfigCommand(program, options);
	registerPubkeyCommand(program, options);
	registerStatsCommand(program, options);
	registerDeleteCommand(program, options);
	registerBuildInputsCommands(program, options);
	registerRootCommands(program, options);
	registerConfirmCommand(program, { ...options });
	registerKeyCommands(program, options);
	registerAuthKeyCommands(program, options);
	registerSessionCommands(program, options);
	registerAccessKeyCommands(program, options);
	registerControlKeyCommands(program, options);
	registerControlOidcTrustCommands(program, options);
	registerTenantCommands(program, options);
	registerCacheCommands(program, options);
	registerPolicyCommands(program, options);
	registerReuseViewCommands(program, options);
	registerOidcTrustCommands(program, options);
	registerGithubCommands(program, { ...options });
	registerCheckCommand(program, options);
	registerPlanCommands(program, options);
	registerDocumentVersionsCommand(program, options);

	return program;
}

function reporterModeFromGlobals(program: Command): ReporterMode {
	return resolveReporterMode(program.opts<GlobalOptions>().outputMode);
}

export function presentationFromGlobals(program: Command): PresentationLevel {
	const globals = program.opts<GlobalOptions>();
	if (globals.debug === true) {
		return 'debug';
	}
	return globals.details === true ? 'details' : 'summary';
}

export function humanErrorFormatter(
	program: Command
): (error: unknown) => string {
	return (error) =>
		formatHumanError(translateRpcError(error, { keepAuthCause: true }), {
			...errorContexts.get(program),
			debug: presentationFromGlobals(program) === 'debug'
		});
}

export function colourFromGlobals(program: Command): boolean | undefined {
	return program.opts<GlobalOptions>().colour;
}

function resultFileFromGlobals(program: Command): string | undefined {
	return program.opts<GlobalOptions>().resultFile;
}

/**
The {@link CliUi} for a command: the output mode comes from `--output-mode`
and the environment, the colour from `--colour`/`--no-colour`, connected to
the program's abort signal so an interrupted command renders its active spinner,
bar or task as cancelled. `assumeYes` passes a command's `--yes` flag to
confirmations.
*/
export function commandUi(
	program: Command,
	options: ProgramOptions,
	extra: { readonly assumeYes?: boolean } = {}
): CliUi {
	return createCliUi({
		formatError: humanErrorFormatter(program),
		presentation: presentationFromGlobals(program),
		mode: reporterModeFromGlobals(program),
		colour: colourFromGlobals(program),
		resultFile: resultFileFromGlobals(program),
		signal: options.signal,
		...extra
	});
}

/**
The reporter mode for a top-level failure. The `--output-mode` flag wins when
it parsed; a failure before parsing finished falls back to the environment.
*/
export function failureReporterMode(program: Command): ReporterMode {
	try {
		return reporterModeFromGlobals(program);
	} catch {
		return resolveReporterMode();
	}
}

/**
The colour preference for a top-level failure, or undefined when the flag did
not parse, so the reporter falls back to picocolors' own detection.
*/
export function failureColour(program: Command): boolean | undefined {
	try {
		return colourFromGlobals(program);
	} catch {
		return undefined;
	}
}

/**
Returns the process exit status for a thrown value: `abortExitCode` for a
cancellation, 0 for `--help` and `--version`, 2 for any other Commander error
or a `ConfirmationRequiredError`, and otherwise the exit status from
{@link errorExitCode}.
*/
export function cliExitCode(error: unknown, abortExitCode: number): number {
	if (isAbortError(error)) {
		return abortExitCode;
	}

	// A CommanderError's own exit code is 0 when it merely displayed help or the
	// version; any other commander failure is a usage error.
	if (error instanceof CommanderError) {
		return error.exitCode === 0 ? error.exitCode : usageExitCode;
	}

	// A confirmation refused for want of a terminal is the caller's to fix by
	// passing --yes or running interactively: a usage error, like a bad flag.
	if (error instanceof ConfirmationRequiredError) {
		return usageExitCode;
	}

	return errorExitCode(error);
}

/**
Reports a top-level failure through the reporter: one `{event:'error'}` in JSON
mode, one red marker line in terminal mode. An abort (Ctrl-C) is a
cancellation, not a failure, so no error event is emitted and only the exit
code reports it.
*/
export function reportCliFailure(reporter: Reporter, error: unknown): void {
	// Commander has already rendered successful informational output or help.
	// A bare invocation reports help with exit 1, so its code must be recognised
	// separately from successful `--help` and `--version` exits.
	const hasCommanderRenderedOutput =
		error instanceof CommanderError &&
		(error.exitCode === 0 || error.code.startsWith('commander.help'));

	if (
		hasCommanderRenderedOutput ||
		isAbortError(error) ||
		wasErrorReported(error)
	) {
		return;
	}

	reporter.error(error);
}
