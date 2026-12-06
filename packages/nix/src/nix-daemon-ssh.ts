import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { storeUriParameters } from './local-store-uri.ts';
import type { NixDaemonConnector } from './nix-daemon.ts';
import {
	createProcessNixDaemonConnector,
	type DaemonCommandRunner,
	spawnDaemonProcess
} from './nix-daemon-process.ts';
import { NixConfigSettingError } from './nix-store.ts';
import { listOf, nixIntegerOfWidth } from './setting-types.ts';
import { isEnabledSettingValue } from './store-config.ts';

const sshNgScheme = 'ssh-ng://';
const defaultRemoteProgram = ['nix-daemon'] as const;

export interface NixSshStoreSpec {
	readonly destination: string;
	readonly isNativeLocalhost?: true;
	readonly host?: string;
	readonly port?: number;
	readonly sshKey?: string;
	readonly sshPublicHostKey?: string;
	readonly compress?: boolean;
	readonly maxConnections?: number;
	readonly maxConnectionAge?: number;
	readonly remoteProgram?: readonly string[];
	readonly remoteStore?: string;
}

/**
Parses an `ssh-ng` store URI into the settings needed to start its daemon.
Returns `undefined` when the scheme, authority or path does not identify a
usable `ssh-ng` store. Invalid query-setting values throw instead.
*/
export function parseSshNgStoreUri(uri: string): NixSshStoreSpec | undefined {
	if (!uri.startsWith(sshNgScheme)) {
		return undefined;
	}

	let parsed: URL;

	try {
		parsed = new URL(uri);
	} catch {
		return undefined;
	}

	const authority = sshAuthority(uri);
	const isNativeLocalhost = isNixNativeLocalhostAuthority(authority);

	if (
		parsed.hostname === '' ||
		parsed.pathname !== '' ||
		(authority.includes('@') && parsed.username === '')
	) {
		return undefined;
	}

	const user = decodeAuthorityPart(parsed.username);
	const decodedHost = decodeAuthorityPart(parsed.hostname);

	if (user === undefined || decodedHost === undefined) {
		return undefined;
	}

	const host = withoutIpv6Brackets(decodedHost);

	if (user.startsWith('-') || host.startsWith('-')) {
		return undefined;
	}

	const destination = user === '' ? host : `${user}@${host}`;

	const query = storeUriParameters(parsed.search.slice(1));
	const remoteProgramValue = query.get('remote-program');
	const remoteProgram =
		remoteProgramValue === undefined ? [] : listOf(remoteProgramValue);
	const remoteStore = query.get('remote-store');
	const maxConnectionsValue = query.get('max-connections');
	const maxConnections =
		maxConnectionsValue === undefined
			? undefined
			: parseMaxConnections(maxConnectionsValue);
	const maxConnectionAgeValue = query.get('max-connection-age');
	const maxConnectionAge =
		maxConnectionAgeValue === undefined
			? undefined
			: parseMaxConnectionAge(maxConnectionAgeValue);
	const sshKey = query.get('ssh-key');
	const encodedHostKey = query.get('base64-ssh-public-host-key');
	const sshPublicHostKey =
		encodedHostKey === undefined || encodedHostKey === ''
			? undefined
			: decodeHostKey(encodedHostKey);
	const compressValue = query.get('compress');
	const compress =
		compressValue === undefined
			? undefined
			: isEnabledSettingValue('compress', compressValue);
	const port = parsed.port === '' ? undefined : Number(parsed.port);

	if (port === 0) {
		return undefined;
	}

	if (
		sshPublicHostKey === undefined &&
		compress === undefined &&
		maxConnections === undefined &&
		maxConnectionAge === undefined &&
		port === undefined &&
		remoteProgramValue === undefined &&
		(remoteStore === undefined || remoteStore === '') &&
		(sshKey === undefined || sshKey === '')
	) {
		return {
			destination,
			host,
			...(isNativeLocalhost && { isNativeLocalhost: true as const })
		};
	}

	return {
		destination,
		host,
		...(isNativeLocalhost && { isNativeLocalhost: true as const }),
		...(port !== undefined && { port }),
		...(sshKey !== undefined && sshKey !== '' && { sshKey }),
		...(sshPublicHostKey !== undefined && { sshPublicHostKey }),
		...(compress !== undefined && { compress }),
		...(maxConnections !== undefined && { maxConnections }),
		...(maxConnectionAge !== undefined && { maxConnectionAge }),
		...(remoteProgramValue !== undefined && { remoteProgram }),
		...(remoteStore !== undefined && remoteStore !== '' && { remoteStore })
	};
}

function parseMaxConnectionAge(value: string): number {
	const parsed = nixIntegerOfWidth(value, 'uint32');

	if (parsed === undefined) {
		throw new NixConfigSettingError(
			'max-connection-age',
			value,
			'an unsigned 32-bit integer, optionally followed by K, M, G or T'
		);
	}

	return Number(parsed);
}

function parseMaxConnections(value: string): number {
	const parsed = nixIntegerOfWidth(value, 'int32');

	if (parsed === undefined) {
		throw new NixConfigSettingError(
			'max-connections',
			value,
			'a 32-bit integer, optionally followed by K, M, G or T'
		);
	}

	return Math.max(1, Number(parsed));
}

function sshAuthority(uri: string): string {
	const rest = uri.slice(sshNgScheme.length);
	const end = rest.search(/[/?#]/u);

	return end === -1 ? rest : rest.slice(0, end);
}

function decodeAuthorityPart(value: string): string | undefined {
	try {
		return decodeURIComponent(value);
	} catch {
		return undefined;
	}
}

function isNixNativeLocalhostAuthority(authority: string): boolean {
	if (authority.includes('@')) {
		return false;
	}

	const host = authority.endsWith(':') ? authority.slice(0, -1) : authority;

	if (host.includes(':')) {
		return false;
	}

	return decodeAuthorityPart(host) === 'localhost';
}

function withoutIpv6Brackets(host: string): string {
	return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

interface KnownHostsFile {
	readonly path: string;
	dispose(): void;
}

export interface NixSshConnectorDependencies {
	readonly disableRemoteBuilders?: boolean;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly knownHostsFile?: (host: string, publicKey: string) => KnownHostsFile;
}

/**
Creates one child for each SSH daemon connection. Closing a connection
terminates only its child and removes that child's temporary known-hosts
file. `NixDaemonStoreClient` closes this transport when an operation is
aborted. A native `localhost` authority with no user or explicit port runs
the remote program locally, matching Nix's `ssh-ng` behaviour.
*/
export function createSshNixDaemonConnector(
	spec: NixSshStoreSpec,
	options: {
		readonly run?: DaemonCommandRunner;
	} & NixSshConnectorDependencies = {}
): NixDaemonConnector {
	const { run = spawnDaemonProcess, ...dependencies } = options;
	const remoteProgram = spec.remoteProgram ?? defaultRemoteProgram;
	const remoteStoreArguments =
		spec.remoteStore === undefined ? [] : ['--store', spec.remoteStore];
	const daemonArguments = [
		...remoteProgram,
		'--stdio',
		...(dependencies.disableRemoteBuilders === true
			? ['--option', 'builders', shouldUseNativeLocalhost(spec) ? '' : "''"]
			: []),
		...remoteStoreArguments
	];
	const command = daemonArguments[0];

	if (command === undefined) {
		throw new Error('The SSH daemon command unexpectedly has no arguments');
	}

	if (shouldUseNativeLocalhost(spec)) {
		return createProcessNixDaemonConnector(
			command,
			daemonArguments.slice(1),
			run
		);
	}

	return (socketPath, signal) => {
		const inheritedSshOptions = shellSplit(
			(dependencies.env ?? process.env).NIX_SSHOPTS ?? ''
		);
		const sshOptions =
			spec.compress === undefined
				? inheritedSshOptions
				: withoutCompressionShortOptions(inheritedSshOptions);
		const knownHosts = createConnectionKnownHosts(spec, dependencies);
		const knownHostOptions =
			knownHosts === undefined
				? []
				: [
						`-oUserKnownHostsFile=${knownHosts.path}`,
						'-oStrictHostKeyChecking=yes',
						'-oGlobalKnownHostsFile=/dev/null'
					];
		const uriScalarOptions = [
			...knownHostOptions,
			...(spec.port === undefined ? [] : [`-p${String(spec.port)}`]),
			...(spec.compress === undefined
				? []
				: [`-oCompression=${spec.compress ? 'yes' : 'no'}`]),
			'-oRemoteCommand=none'
		];
		const commandArguments = [
			spec.destination,
			'-x',
			// OpenSSH uses the first value for scalar options. Put values from the
			// store URI, including RemoteCommand=none, before NIX_SSHOPTS so inherited
			// settings cannot replace its port, compression or host-key policy, or
			// divert execution from the positional daemon command.
			...uriScalarOptions,
			...sshOptions,
			...(spec.sshKey === undefined ? [] : ['-i', spec.sshKey]),
			'--',
			...daemonArguments
		];

		try {
			return createProcessNixDaemonConnector(
				'ssh',
				commandArguments,
				run,
				() => {
					knownHosts?.dispose();
				}
			)(socketPath, signal);
		} catch (error) {
			knownHosts?.dispose();
			throw error;
		}
	};
}

function shouldUseNativeLocalhost(spec: NixSshStoreSpec): boolean {
	return (
		spec.isNativeLocalhost === true &&
		spec.destination === 'localhost' &&
		spec.host === 'localhost' &&
		spec.port === undefined
	);
}

function createConnectionKnownHosts(
	spec: NixSshStoreSpec,
	dependencies: NixSshConnectorDependencies
): KnownHostsFile | undefined {
	if (spec.sshPublicHostKey === undefined) {
		return;
	}

	return (dependencies.knownHostsFile ?? createKnownHostsFile)(
		knownHostsToken(spec),
		spec.sshPublicHostKey
	);
}

function knownHostsToken(spec: NixSshStoreSpec): string {
	const host = spec.host ?? hostOf(spec.destination);

	return spec.port === undefined || spec.port === 22
		? host
		: `[${host}]:${String(spec.port)}`;
}

function hostOf(destination: string): string {
	return destination.slice(destination.lastIndexOf('@') + 1);
}

function decodeHostKey(encoded: string): string {
	let decoded: Uint8Array;

	try {
		// Over-long padding is accepted by stripping it first: the canonical
		// comparison below still rejects anything that is not the canonical
		// encoding of the decoded bytes.
		decoded = Uint8Array.fromBase64(withoutBase64Padding(encoded));
	} catch {
		throw new Error(
			"Nix configuration setting 'base64-ssh-public-host-key' is not valid base64"
		);
	}

	const canonicalInput = withoutBase64Padding(encoded);
	const canonicalDecoded = withoutBase64Padding(decoded.toBase64());

	if (canonicalInput !== canonicalDecoded || decoded.length === 0) {
		throw new Error(
			"Nix configuration setting 'base64-ssh-public-host-key' is not valid base64"
		);
	}

	return new TextDecoder().decode(decoded);
}

function withoutBase64Padding(value: string): string {
	let end = value.length;

	while (end > 0 && value[end - 1] === '=') {
		end -= 1;
	}

	return value.slice(0, end);
}

function createKnownHostsFile(host: string, publicKey: string): KnownHostsFile {
	const directory = mkdtempSync(path.join(tmpdir(), 'cupboard-nix-ssh-'));
	const file = path.join(directory, 'host-key');
	writeFileSync(file, `${host} ${publicKey}\n`, { mode: 0o600 });

	return {
		path: file,
		dispose: () => {
			rmSync(directory, { recursive: true, force: true });
		}
	};
}

function shellSplit(source: string): readonly string[] {
	const words: string[] = [];
	let word = '';
	let quote: "'" | '"' | undefined;
	let isEscaping = false;
	let isStarted = false;

	for (const character of source) {
		if (isEscaping) {
			word +=
				quote === '"' && !['$', '`', '"', '\\'].includes(character)
					? `\\${character}`
					: character;
			isEscaping = false;
			isStarted = true;
			continue;
		}

		if (character === '\\' && quote !== "'") {
			isEscaping = true;
			isStarted = true;
			continue;
		}

		if (quote !== undefined) {
			if (character === quote) {
				quote = undefined;
				continue;
			}

			word += character;
			continue;
		}

		if (character === "'" || character === '"') {
			quote = character;
			isStarted = true;
			continue;
		}

		if (character === ' ' || character === '\t') {
			if (isStarted) {
				words.push(word);
				word = '';
				isStarted = false;
			}
			continue;
		}

		word += character;
		isStarted = true;
	}

	if (quote !== undefined) {
		throw new Error(
			'Could not parse NIX_SSHOPTS: a quoted value has no closing quote'
		);
	}

	if (isStarted) {
		words.push(word);
	}

	return words;
}

const sshShortOptionsWithArguments = new Set([
	'B',
	'b',
	'c',
	'D',
	'E',
	'e',
	'F',
	'I',
	'i',
	'J',
	'L',
	'l',
	'm',
	'O',
	'o',
	'P',
	'p',
	'Q',
	'R',
	'S',
	'W',
	'w'
]);

function withoutCompressionShortOptions(
	options: readonly string[]
): readonly string[] {
	const filtered: string[] = [];
	let requiresFollowingArgument = false;
	let hasEndedOptions = false;

	for (const token of options) {
		if (requiresFollowingArgument) {
			filtered.push(token);
			requiresFollowingArgument = false;
			continue;
		}

		if (hasEndedOptions || token === '-' || !token.startsWith('-')) {
			filtered.push(token);
			continue;
		}

		if (token === '--') {
			filtered.push(token);
			hasEndedOptions = true;
			continue;
		}

		if (token.startsWith('--')) {
			filtered.push(token);
			continue;
		}

		const shortOption = withoutCompressionShortOption(token);

		if (shortOption.token !== undefined) {
			filtered.push(shortOption.token);
		}

		requiresFollowingArgument = shortOption.requiresFollowingArgument;
	}

	return filtered;
}

interface FilteredSshShortOption {
	readonly token?: string;
	readonly requiresFollowingArgument: boolean;
}

function withoutCompressionShortOption(token: string): FilteredSshShortOption {
	let options = '';

	for (let index = 1; index < token.length; index += 1) {
		const option = token[index];

		if (option === undefined) {
			return { requiresFollowingArgument: false };
		}

		if (option === 'C') {
			continue;
		}

		options += option;

		if (!sshShortOptionsWithArguments.has(option)) {
			continue;
		}

		const attachedArgument = token.slice(index + 1);

		return {
			token: `-${options}${attachedArgument}`,
			requiresFollowingArgument: attachedArgument === ''
		};
	}

	return {
		...(options !== '' && { token: `-${options}` }),
		requiresFollowingArgument: false
	};
}
