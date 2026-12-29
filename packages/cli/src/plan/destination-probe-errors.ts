import { transientExitCode } from '@cupboard/shared/errors';

import { authExitCode, CliError, CliUsageError } from '../errors.ts';

/**
The destination or reuse-view availability probe returned a non-2xx status
or a body that does not match the shared schema. The failure is transient
because a retry may succeed without changing the command.
*/
export class DestinationProbeResponseError extends CliError {
	public readonly url: string;
	public readonly status: number;
	constructor(url: string, status: number, cause?: unknown) {
		super(
			`Could not read ${url}: HTTP ${String(status)}`,
			cause === undefined ? undefined : { cause }
		);
		this.url = url;
		this.status = status;
		this.name = 'DestinationProbeResponseError';
	}

	override get exitCode(): number {
		return transientExitCode;
	}
}

export class PrivateViewReadRefusedError extends CliError {
	constructor(url: string, status: number) {
		super(
			`Could not read private reuse view at ${url}: HTTP ${String(status)}. Supply an access key with view:content-read for the view with --view-access-key, or use an OIDC read session with view:content-read authority.`
		);
		this.name = 'PrivateViewReadRefusedError';
	}

	override get exitCode(): number {
		return authExitCode;
	}
}

export class ReferenceCacheSourceInvalidError extends CliUsageError {
	constructor() {
		super(
			'The reference source must be a cache in the destination tenant and cannot be combined with reuse-view.'
		);
		this.name = 'ReferenceCacheSourceInvalidError';
	}
}

/**
The base cache is the destination itself or belongs to another tenant.
*/
export class BaseCacheInvalidError extends CliUsageError {
	public readonly url: URL;
	constructor(url: URL) {
		super(
			`The base cache must be another cache in the destination tenant: ${url.href}`
		);
		this.url = url;
		this.name = 'BaseCacheInvalidError';
	}
}
