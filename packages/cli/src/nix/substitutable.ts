import {
	cacheAccess,
	consumerSubstituters,
	type ConsumerSubstitutersOptions,
	discoverNixStoreConfig,
	Nix,
	type NixDaemonOverrides
} from '@cupboard/nix';
import {
	storePathSchema,
	type StorePathString
} from '@cupboard/nix-store/scalars';

/**
Returns the paths, among those asked about, that the substituters selected by
`consumerSubstituters` serve, each with the runtime references that the
substituter reports.
*/
export type ConsumerSubstitutable = (
	paths: readonly StorePathString[],
	onProgress?: (asked: number) => void
) => Promise<ReadonlyMap<StorePathString, readonly StorePathString[]>>;

export interface ConsumerSubstitutableOptions extends ConsumerSubstitutersOptions {
	/**
	Opens the Nix store with settings that replace the configured ones, such as
	`Nix.openForAvailability` with `overrides`.
	*/
	readonly openStore: (
		overrides: NixDaemonOverrides
	) => Pick<Nix, 'honoursSubstituterSettings' | 'querySubstitutablePathInfos'>;
	/**
	The most paths in one query. Defaults to {@link defaultQueryPageSize}.
	*/
	readonly pageSize?: number;
}

/**
The most paths that one daemon query asks about, which bounds the size of a
request and lets the caller report progress through a long query.
*/
export const defaultQueryPageSize = 1000;

/**
Returns a query that asks the Nix daemon about the substituters that
`consumerSubstituters` selects, through a `substituters` override, so a path
that only a private substituter of the runner serves does not count as served.
The override also turns off the daemon's positive narinfo cache, because a
cache can delete a path that it served earlier. The query selects the
substituters on its first call. A probe that gives no answer fails that call
and every later call. When the daemon does not apply the override, as an
untrusted connection does not, no path counts as served, so the caller
publishes or repairs the path.
*/
export function consumerSubstitutable(
	options: ConsumerSubstitutableOptions
): ConsumerSubstitutable {
	let store:
		Promise<Pick<Nix, 'querySubstitutablePathInfos'> | undefined> | undefined;
	const open = async (): Promise<
		Pick<Nix, 'querySubstitutablePathInfos'> | undefined
	> => {
		const selected = await consumerSubstituters(options);

		if (selected.configured.length === 0) {
			return undefined;
		}

		const opened = options.openStore({
			substituters: selected.configured.join(' '),
			'narinfo-cache-positive-ttl': '0'
		});
		const settings = await opened.honoursSubstituterSettings();

		return settings.isHonoured ? opened : undefined;
	};

	return async (paths, onProgress) => {
		if (paths.length === 0) {
			return new Map();
		}

		store ??= open();
		const opened = await store;

		if (opened === undefined) {
			return new Map();
		}

		const pageSize = options.pageSize ?? defaultQueryPageSize;
		const served = new Map<StorePathString, readonly StorePathString[]>();

		for (let start = 0; start < paths.length; start += pageSize) {
			const offers = await opened.querySubstitutablePathInfos(
				paths.slice(start, start + pageSize)
			);

			for (const offer of offers) {
				served.set(storePathSchema.parse(offer.storePath), offer.references);
			}

			onProgress?.(Math.min(start + pageSize, paths.length));
		}

		return served;
	};
}

/**
The {@link consumerSubstitutable} query of a command that runs on the runner.
It reads the runner's Nix configuration, probes each upstream without
credentials, and asks the Nix daemon of `storeUri`, or the local daemon.
*/
export function runnerConsumerSubstitutable(options: {
	readonly tenantUrl: URL;
	readonly destination: URL;
	readonly storeUri?: string;
	readonly signal?: AbortSignal;
}): ConsumerSubstitutable {
	const signal = options.signal === undefined ? {} : { signal: options.signal };

	return consumerSubstitutable({
		substituters: discoverNixStoreConfig().substitution.substituters,
		tenantUrl: options.tenantUrl,
		destination: options.destination,
		anonymousAccess: (cache) => cacheAccess(cache, signal),
		openStore: (overrides) =>
			Nix.openForAvailability({
				...signal,
				...(options.storeUri !== undefined && { storeUri: options.storeUri }),
				overrides
			})
	});
}
