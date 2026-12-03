import {
	cacheAccess,
	type ConsumerReadCaches,
	consumerSubstituters,
	type ConsumerSubstitutersOptions,
	discoverNixStoreConfig,
	Nix,
	type NixDaemonOverrides,
	withReadAuthentication
} from '@cupboard/nix';
import {
	storePathSchema,
	type StorePathString
} from '@cupboard/nix-store/scalars';
import type { Reporter } from '@cupboard/reporter';
import { formatErrorWithCauses } from '@cupboard/shared/errors';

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
	Receives a warning for each declared read cache that does not count because
	it refused the job's credentials, is not a binary cache, or gave no answer.
	*/
	readonly reporter: Pick<Reporter, 'warn'>;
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

		warnUncountedReadCaches(options.reporter, selected.readCaches);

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

function warnUncountedReadCaches(
	reporter: Pick<Reporter, 'warn'>,
	readCaches: ConsumerReadCaches
): void {
	for (const refused of readCaches.refused) {
		reporter.warn('read cache refused', {
			value: refused.href,
			humanMessage: `${refused.href} refused the job's read credentials, so a path in it does not count as available to consumers.`
		});
	}

	for (const unusable of readCaches.unusable) {
		reporter.warn('read cache is not a binary cache', {
			value: unusable.href,
			humanMessage: `${unusable.href} does not serve a nix-cache-info, so a path in it does not count as available to consumers.`
		});
	}

	for (const failure of readCaches.unanswered) {
		const reason = formatErrorWithCauses(failure);

		reporter.warn('cannot read a read cache', {
			value: reason,
			humanMessage: `${reason}\nA path in that read cache does not count as available to consumers.`
		});
	}
}

/**
The {@link consumerSubstitutable} query of a command that runs on the runner.
It reads the runner's Nix configuration and probes each upstream without
credentials. When there are read caches, it probes the destination without
credentials, and then each read cache without credentials when the destination
is public or with the job's read credentials when it is private. It asks the
Nix daemon of `storeUri`, or the local daemon.
*/
export function runnerConsumerSubstitutable(options: {
	readonly tenantUrl: URL;
	readonly destination: URL;
	readonly readCaches: readonly URL[];
	readonly reporter: Pick<Reporter, 'warn'>;
	readonly storeUri?: string;
	readonly signal?: AbortSignal;
}): ConsumerSubstitutable {
	const signal = options.signal === undefined ? {} : { signal: options.signal };

	return consumerSubstitutable({
		substituters: discoverNixStoreConfig().substitution.substituters,
		tenantUrl: options.tenantUrl,
		destination: options.destination,
		readCaches: options.readCaches,
		anonymousAccess: (cache) => cacheAccess(cache, signal),
		sessionAccess: (cache) =>
			cacheAccess(cache, {
				...signal,
				fetch: withReadAuthentication(fetch, { tenantUrl: options.tenantUrl })
			}),
		reporter: options.reporter,
		openStore: (overrides) =>
			Nix.openForAvailability({
				...signal,
				...(options.storeUri !== undefined && { storeUri: options.storeUri }),
				overrides
			})
	});
}
