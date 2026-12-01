import { accessSync, constants, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { geteuid } from 'node:process';

import {
	type ConfiguredStoreDirectories,
	type LocalStoreDirectories,
	localStoreOfUri
} from './local-store-uri.ts';
import { type NixDaemonConnector, NixDaemonStoreClient } from './nix-daemon.ts';
import {
	createProcessNixDaemonConnector,
	daemonProcessRunner
} from './nix-daemon-process.ts';
import {
	createSshNixDaemonConnector,
	type NixSshStoreSpec,
	parseSshNgStoreUri
} from './nix-daemon-ssh.ts';
import {
	NixLocalStoreClient,
	openLocalStoreDatabase
} from './nix-local-store.ts';
import {
	NixDaemonUnavailableError,
	type NixStoreClient,
	UnsupportedNixStoreError
} from './nix-store.ts';
import { proxiedFetch } from './proxy.ts';
import { canonicalStoreReference } from './setting-types.ts';
import {
	defaultNixConfigEnvironment,
	discoverNixStoreConfig,
	EffectiveList,
	isEnabledSettingValue,
	type NixConfigEnvironment,
	type NixDaemonOverrides,
	type NixDaemonSetOptions,
	type NixFileTransferSettings,
	type NixStoreConfig,
	type NixSubstitutionSettings
} from './store-config.ts';
import { openSubstituters, SubstituterClient } from './substituter.ts';

/**
Supplies the runtime probes used to resolve an `auto` store.
*/
export interface StoreClientEnvironment extends NixConfigEnvironment {
	/**
	Checks whether this process can both read and write the state directory.
	*/
	canWriteStateDirectory(stateDirectory: string): boolean;
	socketExists(socketPath: string): boolean;
	directoryExists(directoryPath: string): boolean;
	isSuperuser(): boolean;
	/**
	Creates the directory and any missing parents. Returns false if recursive
	creation fails.
	*/
	createDirectory(directoryPath: string): boolean;
}

export const defaultStoreClientEnvironment: StoreClientEnvironment = {
	...defaultNixConfigEnvironment,
	canWriteStateDirectory: (stateDirectory) => {
		try {
			accessSync(stateDirectory, constants.R_OK | constants.W_OK);

			return true;
		} catch {
			return false;
		}
	},
	socketExists: (socketPath) => existsSync(socketPath),
	directoryExists: (directoryPath) => existsSync(directoryPath),
	isSuperuser: () => geteuid?.() === 0,
	createDirectory: (directoryPath) => {
		try {
			mkdirSync(directoryPath, { recursive: true });

			return true;
		} catch {
			return false;
		}
	}
};

export type StoreBackend =
	| { readonly backend: 'daemon'; readonly socketPath: string }
	| ({ readonly backend: 'local' } & LocalStoreDirectories)
	| { readonly backend: 'ssh-ng'; readonly remote: NixSshStoreSpec };

/**
Identifies where store contents live. Callers use this discriminant to choose
the source of NAR bytes. A `local-filesystem` store and a `daemon` store use
this machine's filesystem; an `ssh-ng` store uses the remote machine.
*/
export type NixStoreKind = 'local-filesystem' | 'daemon' | 'ssh-ng';

export function storeKindOf(backend: StoreBackend): NixStoreKind {
	return backend.backend === 'local' ? 'local-filesystem' : backend.backend;
}

const unixScheme = 'unix://';

/**
Resolves the merged options of the store-client creators into the
environment and configuration they act on. Environment fields fall back to
the defaults one by one; the configuration defaults to the discovered
configuration for the resolved environment.
*/
export function resolveStoreClientOptions(
	options: Partial<StoreClientEnvironment> & {
		readonly config?: NixStoreConfig;
	}
): {
	readonly dependencies: StoreClientEnvironment;
	readonly config: NixStoreConfig;
} {
	const { config: providedConfig, ...providedDependencies } = options;
	const dependencies: StoreClientEnvironment = {
		...defaultStoreClientEnvironment,
		...providedDependencies
	};

	return {
		dependencies,
		config: providedConfig ?? discoverNixStoreConfig(dependencies)
	};
}

/**
Creates a client for the store selected by the running configuration. A
`daemon` or `unix://` reference uses the local daemon, `local` uses the local
store, and `ssh-ng` uses the remote daemon. For `auto`, Nix first uses the
local store when its state directory is readable and writable, then a present
daemon socket, then an eligible per-user store on Linux, and otherwise the
configured local store.
*/
export function createNixStoreClient(
	options: Partial<StoreClientEnvironment> & {
		readonly config?: NixStoreConfig;
	} = {}
): NixStoreClient {
	const { dependencies, config } = resolveStoreClientOptions(options);
	const backend = resolveStoreBackend(config, dependencies);
	const directories = storeDirectoriesOf(backend, config);

	return storeClientForBackend(
		backend,
		config,
		substituterClientOver(
			directories,
			config.substitution,
			config.fileTransfer,
			dependencies
		)
	);
}

/**
Resolves the directories used by a backend. A local backend provides its own
directories. An `ssh-ng` `remote-store` reference can override the configured
directories; other daemon backends use the configured values.
*/
export function storeDirectoriesOf(
	backend: StoreBackend,
	configured: ConfiguredStoreDirectories
): LocalStoreDirectories {
	if (backend.backend === 'local') {
		return backend;
	}

	if (
		backend.backend !== 'ssh-ng' ||
		backend.remote.remoteStore === undefined
	) {
		return configured;
	}

	return localStoreOfUri(backend.remote.remoteStore, configured) ?? configured;
}

export function storeClientForBackend(
	backend: StoreBackend,
	config: NixStoreConfig,
	substituters: SubstituterClient
): NixStoreClient {
	const { storeDirectory } = storeDirectoriesOf(backend, config);

	if (backend.backend === 'daemon') {
		return new NixDaemonStoreClient({
			socketPath: backend.socketPath,
			storeDirectory,
			setOptions: config.daemonSetOptions,
			overrides: config.daemonOverrides
		});
	}

	if (backend.backend === 'ssh-ng') {
		return new NixDaemonStoreClient({
			connect: createSshNixDaemonConnector(backend.remote),
			storeDirectory,
			maxConnectionAge: backend.remote.maxConnectionAge,
			maxConnections: backend.remote.maxConnections ?? 1,
			shouldPreserveDaemonOptions: true
		});
	}

	return localStoreOver(backend, substituters, config.substitution);
}

/**
Creates lazy queries that read narinfos directly from the configured
substituters. Each offer includes the NAR hash and signatures needed for
consumer policy checks.

Private-cache requests use credentials from the configured netrc entry for
each host. Every request uses the proxy selected by the environment's
`http_proxy` and `https_proxy` variables.

Every request receives the caller's signal, so aborting it cancels all
outstanding substituter work.
*/
export function substituterClientOver(
	directories: ConfiguredStoreDirectories,
	substitution: NixSubstitutionSettings,
	transfer: NixFileTransferSettings,
	dependencies: NixConfigEnvironment,
	signal?: AbortSignal,
	shouldRequirePublicNar?: boolean
): SubstituterClient {
	const proxied = proxiedFetch(dependencies.env);
	const reach = {
		...(shouldRequirePublicNar !== undefined && {
			requirePublicNar: shouldRequirePublicNar
		}),
		storeDirectory: directories.storeDirectory,
		stateDirectory: directories.stateDirectory,
		openStore: openLocalStoreDatabase,
		transfer,
		...(signal !== undefined && { signal }),
		netrc: () => netrcContents(transfer.netrcFile, dependencies),
		...(proxied !== undefined && { fetch: proxied })
	};

	return new SubstituterClient(
		() => openSubstituters(substitution.substituters, reach),
		{
			...reach,
			substitute: substitution.substitute,
			fallback: substitution.fallback
		}
	);
}

/**
Reads the configured netrc, or returns `undefined` when the file is absent or
unreadable. libcurl treats either case as disabled netrc support, so requests
proceed without credentials.
*/
function netrcContents(
	netrcFile: string,
	dependencies: NixConfigEnvironment
): string | undefined {
	try {
		return dependencies.readFile(netrcFile);
	} catch {
		return undefined;
	}
}

function localStoreOver(
	directories: LocalStoreDirectories,
	substituters: SubstituterClient,
	substitution: NixSubstitutionSettings,
	signal?: AbortSignal
): NixLocalStoreClient {
	const { realStoreDirectory } = directories;

	return new NixLocalStoreClient(
		() => openLocalStoreDatabase(directories.stateDirectory),
		{
			...(signal !== undefined && { signal }),
			...(realStoreDirectory !== undefined && { realStoreDirectory }),
			storeDirectory: directories.storeDirectory,
			substituters,
			substitution: {
				substitute: substitution.substitute,
				alwaysAllowSubstitutes: substitution.alwaysAllowSubstitutes
			}
		}
	);
}

/**
Controls a daemon-backed store opened for one operation.
*/
export interface NixDaemonClientOptions {
	/**
	Require anonymous narinfo and NAR access for direct substitution evidence.
	*/
	readonly requirePublicNar?: boolean;
	/**
	Execute builds in this store without using configured remote builders.
	*/
	readonly disableRemoteBuilders?: boolean;
	/**
	Selects the store. Defaults to the discovered `store` setting.
	*/
	readonly storeUri?: string;
	/**
	Overrides discovered SetOptions fields for a local daemon. The caller wins
	per key. An ssh-ng store preserves its remote daemon's policy.
	*/
	readonly setOptions?: NixDaemonSetOptions;
	/**
	Overrides discovered daemon settings for a local daemon. The caller wins per
	key. An ssh-ng store preserves its remote daemon's policy.
	*/
	readonly overrides?: NixDaemonOverrides;
	readonly connect?: NixDaemonConnector;
	/**
	Aborts the client's work with the signal's reason.
	*/
	readonly signal?: AbortSignal;
	/**
	Selects how an availability store queries substituters when availability
	selection uses a local store. Defaults to `direct`.
	*/
	readonly localStoreQueries?: LocalStoreQueries;
}

/**
How an availability store queries substituters when availability selection
uses a local store. `direct` sends narinfo requests from this process.
`scoped-daemon` starts `nix daemon --stdio` as the current user for each
connection, so Nix records the answers in its narinfo disk cache for later
Nix commands.
*/
export type LocalStoreQueries = 'direct' | 'scoped-daemon';

/**
The command that starts a scoped daemon, and the settings that its client
sends after the handshake.
*/
export interface ScopedDaemonCommand {
	readonly command: string;
	readonly commandArguments: readonly string[];
	readonly overrides: NixDaemonOverrides;
}

/**
Where an availability store sends its queries.
*/
export type AvailabilityRoute =
	| { readonly kind: 'ssh-ng'; readonly storeUri: string }
	| { readonly kind: 'daemon'; readonly socketPath: string }
	| { readonly kind: 'local-filesystem'; readonly queries: 'direct' }
	| {
			readonly kind: 'local-filesystem';
			readonly queries: 'scoped-daemon';
			readonly daemon: ScopedDaemonCommand;
	  };

// The daemon applies SetOptions after its command-line options. Send zero
// lifetimes in both places so that SetOptions cannot restore cached reads.
const freshNarinfoSettings: NixDaemonOverrides = {
	'narinfo-cache-positive-ttl': '0',
	'narinfo-cache-negative-ttl': '0'
};

/**
For an automatic store, selects an existing daemon socket before local
queries. An explicitly selected local store can use a scoped daemon even when
the socket exists.
*/
export function availabilityRoute(
	backend: StoreBackend,
	config: NixStoreConfig,
	dependencies: StoreClientEnvironment,
	options: NixDaemonClientOptions = {}
): AvailabilityRoute {
	const { storeUri } = config;

	if (backend.backend === 'ssh-ng') {
		return { kind: 'ssh-ng', storeUri };
	}

	if (backend.backend === 'daemon') {
		return { kind: 'daemon', socketPath: backend.socketPath };
	}

	const isAutomatic = storeUri === 'auto' || storeUri === '';

	if (isAutomatic && dependencies.socketExists(config.daemonSocketPath)) {
		return { kind: 'daemon', socketPath: config.daemonSocketPath };
	}

	if (options.localStoreQueries !== 'scoped-daemon') {
		return { kind: 'local-filesystem', queries: 'direct' };
	}

	return {
		kind: 'local-filesystem',
		queries: 'scoped-daemon',
		daemon: {
			command: 'nix',
			commandArguments: [
				'daemon',
				'--stdio',
				'--store',
				isAutomatic ? 'auto' : storeUri,
				...Object.entries(freshNarinfoSettings).flatMap(([name, value]) => [
					'--option',
					name,
					value
				])
			],
			overrides: {
				...config.daemonOverrides,
				...options.overrides,
				...freshNarinfoSettings
			}
		}
	};
}

/**
Creates a daemon-backed client instead of applying automatic local-store
selection. A local daemon must have the configured or `unix://` socket, and
per-call settings override discovered daemon settings by key. An `ssh-ng`
store opens its remote daemon over SSH and preserves that daemon's policy.
A missing local socket throws {@link NixDaemonUnavailableError} with the path
that was probed.
*/
export function createNixDaemonStoreClient(
	options: Partial<StoreClientEnvironment> & {
		readonly config?: NixStoreConfig;
	} & NixDaemonClientOptions = {}
): NixDaemonStoreClient {
	const { dependencies, config } = resolveStoreClientOptions(options);
	const storeUri = options.storeUri ?? config.storeUri;
	// An `ssh-ng` store has no local socket to probe. SSH starts the remote daemon,
	// and any failure to do so is reported when the client connects.
	const sshRemote = parseSshNgStoreUri(storeUri);

	if (sshRemote !== undefined) {
		const { storeDirectory } = storeDirectoriesOf(
			{ backend: 'ssh-ng', remote: sshRemote },
			config
		);

		return new NixDaemonStoreClient({
			connect:
				options.connect ??
				createSshNixDaemonConnector(sshRemote, {
					...(options.disableRemoteBuilders === true && {
						disableRemoteBuilders: true
					})
				}),
			storeDirectory,
			maxConnectionAge: sshRemote.maxConnectionAge,
			maxConnections: sshRemote.maxConnections ?? 1,
			shouldPreserveDaemonOptions: true,
			signal: options.signal
		});
	}

	const socketPath = configuredDaemonSocketPath(config, storeUri);

	if (!dependencies.socketExists(socketPath)) {
		throw new NixDaemonUnavailableError(socketPath);
	}

	return new NixDaemonStoreClient({
		socketPath,
		connect: options.connect,
		storeDirectory: config.storeDirectory,
		setOptions: { ...config.daemonSetOptions, ...options.setOptions },
		overrides: {
			...config.daemonOverrides,
			...options.overrides,
			...(options.disableRemoteBuilders === true && { builders: '' })
		},
		signal: options.signal
	});
}

export interface AvailabilityStore {
	readonly client: NixStoreClient;
	readonly kind: NixStoreKind;
	readonly storeDirectory: LocalStoreDirectories['storeDirectory'];
	readonly stateDirectory: LocalStoreDirectories['stateDirectory'];
	readonly realStoreDirectory?: string;
	/**
	Queries the configured substituters directly, independently of the selected
	backend, and returns complete narinfo evidence.
	*/
	readonly substituters: SubstituterClient;
}

/**
Creates a store for external-availability queries. A path-shaped per-call
store reference is resolved against the process working directory before
backend selection.

For `auto`, a present daemon socket wins even when ordinary selection could
read the local store. This lets substitutability and missing-path queries use
the daemon's own substituter configuration. An explicit local store remains
local, and an `ssh-ng` store uses its remote daemon.

The result also provides direct substituter queries with effective overrides
for callers that need NAR hashes and signatures. A local backend reads path
metadata from the store database. By default it also queries substituters
from this process. With `localStoreQueries: 'scoped-daemon'`, it sends its
store operations to a `nix daemon --stdio` child instead, which reads no
cached narinfo but records its answers in Nix's narinfo disk cache. The
child exits when its connection closes.

A selected local daemon without a socket throws
{@link NixDaemonUnavailableError}. An unsupported store throws
{@link UnsupportedNixStoreError}.
*/
export function createAvailabilityStoreClient(
	options: Partial<StoreClientEnvironment> & {
		readonly config?: NixStoreConfig;
	} & NixDaemonClientOptions = {}
): AvailabilityStore {
	const { dependencies, config } = resolveStoreClientOptions(options);
	const storeUri = canonicalStoreReference(
		options.storeUri ?? config.storeUri,
		dependencies.workingDirectory()
	);
	const substitution = overriddenSubstitution(config.substitution, {
		...config.daemonOverrides,
		...options.overrides
	});
	const selected = { ...config, storeUri };
	const backend = resolveStoreBackend(selected, dependencies);
	const directories = storeDirectoriesOf(backend, config);
	const substituters = substituterClientOver(
		directories,
		substitution,
		config.fileTransfer,
		dependencies,
		options.signal,
		options.requirePublicNar
	);
	const route = availabilityRoute(backend, selected, dependencies, options);
	const located = {
		storeDirectory: directories.storeDirectory,
		stateDirectory: directories.stateDirectory,
		...(directories.realStoreDirectory !== undefined && {
			realStoreDirectory: directories.realStoreDirectory
		}),
		substituters
	};

	if (route.kind === 'ssh-ng') {
		return {
			client: createNixDaemonStoreClient({
				...dependencies,
				config,
				...options
			}),
			kind: 'ssh-ng',
			...located
		};
	}

	if (route.kind === 'daemon') {
		if (!dependencies.socketExists(route.socketPath)) {
			throw new NixDaemonUnavailableError(route.socketPath);
		}

		return {
			client: createNixDaemonStoreClient({
				...dependencies,
				config,
				...options
			}),
			kind: 'daemon',
			...located
		};
	}

	if (route.queries === 'direct') {
		return {
			client: localStoreOver(
				directories,
				substituters,
				substitution,
				options.signal
			),
			kind: 'local-filesystem',
			...located
		};
	}

	const { daemon } = route;

	return {
		client: new NixDaemonStoreClient({
			connect:
				options.connect ??
				createProcessNixDaemonConnector(
					daemon.command,
					daemon.commandArguments,
					daemonProcessRunner(dependencies.env)
				),
			storeDirectory: directories.storeDirectory,
			setOptions: { ...config.daemonSetOptions, ...options.setOptions },
			overrides: daemon.overrides,
			signal: options.signal
		}),
		kind: 'local-filesystem',
		...located
	};
}

/**
Applies substitution overrides to the discovered settings. A daemon reads
these values from its client's SetOptions frame. A plain `substituters`
assignment replaces the discovered list; an `extra-substituters` assignment
appends to it. The configuration layer parses each boolean consistently.
*/
export function overriddenSubstitution(
	discovered: NixSubstitutionSettings,
	overrides: NixDaemonOverrides
): NixSubstitutionSettings {
	const assigned = overrides.substituters;
	const appended = overrides['extra-substituters'];
	const substituters = new EffectiveList();

	if (assigned !== undefined) {
		substituters.assign(assigned);
	}

	if (appended !== undefined) {
		substituters.append(appended);
	}

	return {
		substitute: isSettingEnabled(
			overrides,
			'substitute',
			discovered.substitute
		),
		alwaysAllowSubstitutes: isSettingEnabled(
			overrides,
			'always-allow-substitutes',
			discovered.alwaysAllowSubstitutes
		),
		fallback: isSettingEnabled(overrides, 'fallback', discovered.fallback),
		substituters: substituters.resolve(discovered.substituters)
	};
}

function isSettingEnabled(
	overrides: NixDaemonOverrides,
	name: string,
	isEnabledByDefault: boolean
): boolean {
	const value = overrides[name];

	return value === undefined
		? isEnabledByDefault
		: isEnabledSettingValue(name, value);
}

// Take the daemon socket path directly from a `unix://` store URI. Every other
// configuration uses the socket below the state directory.
function configuredDaemonSocketPath(
	config: NixStoreConfig,
	storeUri: string
): string {
	if (storeUri.startsWith(unixScheme)) {
		return unixSocketPath(storeUri) ?? config.daemonSocketPath;
	}

	return config.daemonSocketPath;
}

export function resolveStoreBackend(
	config: NixStoreConfig,
	environment: StoreClientEnvironment
): StoreBackend {
	const uri = config.storeUri;

	if (uri === 'daemon') {
		return { backend: 'daemon', socketPath: config.daemonSocketPath };
	}

	const local = localStoreOfUri(uri, config);

	if (local !== undefined) {
		return { backend: 'local', ...local };
	}

	// Nix reads an empty store reference as the automatic store, the same as
	// `auto`: an empty `store =` assignment does not select a specific store.
	if (uri === 'auto' || uri === '') {
		return resolveAuto(config, environment);
	}

	if (uri.startsWith(unixScheme)) {
		return {
			backend: 'daemon',
			socketPath: unixSocketPath(uri) ?? config.daemonSocketPath
		};
	}

	const sshRemote = parseSshNgStoreUri(uri);

	if (sshRemote !== undefined) {
		return { backend: 'ssh-ng', remote: sshRemote };
	}

	throw new UnsupportedNixStoreError(uri);
}

// Resolve `auto` in Nix's order. Use the local store when the state directory is
// readable and writable. Otherwise use a present daemon, then an eligible
// per-user store on Linux, and finally the configured local store.
function resolveAuto(
	config: NixStoreConfig,
	environment: StoreClientEnvironment
): StoreBackend {
	const configured: StoreBackend = {
		backend: 'local',
		stateDirectory: config.stateDirectory,
		storeDirectory: config.storeDirectory
	};

	if (environment.canWriteStateDirectory(config.stateDirectory)) {
		return configured;
	}

	if (environment.socketExists(config.daemonSocketPath)) {
		return { backend: 'daemon', socketPath: config.daemonSocketPath };
	}

	return chrootStore(config, environment) ?? configured;
}

/**
Creates Nix's per-user fallback below the data directory on Linux. It applies
only when no existing installation or explicit store configuration does.

Other platforms, an existing state directory, the superuser, and explicit
store or state directories all keep the configured local store. Failure to
create the fallback root does the same.
*/
function chrootStore(
	config: NixStoreConfig,
	environment: StoreClientEnvironment
): StoreBackend | undefined {
	if (
		!isLinuxMachine(environment) ||
		environment.directoryExists(config.stateDirectory) ||
		environment.isSuperuser() ||
		environment.env.NIX_STORE_DIR !== undefined ||
		environment.env.NIX_STATE_DIR !== undefined
	) {
		return;
	}

	const root = chrootStoreRoot(environment);

	if (root === undefined || !environment.createDirectory(root)) {
		return;
	}

	// A rooted store preserves the configured logical paths. The root changes only
	// their physical location.
	return {
		backend: 'local',
		stateDirectory: path.join(root, 'nix', 'var', 'nix'),
		storeDirectory: config.storeDirectory,
		realStoreDirectory: path.join(root, 'nix', 'store')
	};
}

// Nix compiles the chroot fallback in for Linux alone, so the kernel this
// machine reports is what decides whether it applies.
function isLinuxMachine(environment: StoreClientEnvironment): boolean {
	return environment.currentSystem()?.endsWith('-linux') === true;
}

// Nix roots the chroot store at `root` inside its data directory.
// `NIX_DATA_HOME` gives that directory directly; under `XDG_DATA_HOME` the data
// directory is `nix` inside it.
function chrootStoreRoot(
	environment: StoreClientEnvironment
): string | undefined {
	const named = environment.env.NIX_DATA_HOME;

	if (named !== undefined) {
		return path.join(named, 'root');
	}

	const dataHome =
		environment.env.XDG_DATA_HOME ?? defaultDataHome(environment);

	return dataHome === undefined
		? undefined
		: path.join(dataHome, 'nix', 'root');
}

function defaultDataHome(
	environment: StoreClientEnvironment
): string | undefined {
	const home = environment.homeDirectory();

	return home === undefined ? undefined : path.join(home, '.local', 'share');
}

function unixSocketPath(uri: string): string | undefined {
	const [socket] = uri.slice(unixScheme.length).split('?', 1);

	return socket === undefined || socket === '' ? undefined : socket;
}
