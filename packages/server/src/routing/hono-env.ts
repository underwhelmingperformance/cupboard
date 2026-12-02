import { type Logger } from '@cupboard/logger';
import { type TenantId } from '@cupboard/nix-store/scalars';

import { type TenantEntry } from '../control/tenant-membership.ts';
import { type CacheLifecycleVersion } from '../db/cache-generation.ts';
import { type DeadlineClock, type SharedDeadline } from '../do/deadline.ts';
import { type FaultOutcome } from '../http/fault-response.ts';
import { type ReadScope } from '../read/read.ts';

import { type ReadPrincipal } from './read-verifier.ts';

/**
The Hono environment for the worker app: the admission middleware resolves
a tenant request's slug, tenant entry and tenant-relative path before any
route runs. Admission resolves the cache identity and access before any
content route can authenticate or use Workers Cache. `logger` is the
request-scoped logger, seeded before admission and narrowed with the tenant.
*/
export interface WorkerHonoEnv {
	Bindings: Env;
	Variables: {
		logger: Logger;
		tenant: TenantId;
		// The budget that admission started. The check of a read token runs within
		// what admission left of it.
		admissionDeadline: SharedDeadline;
		// The clock for the deadlines of forwarded requests. The deadlines start
		// and wait on it.
		clock: DeadlineClock;
		tenantEntry: TenantEntry;
		// Whether `tenantEntry` was read fresh from D1 this request; a write trusts
		// its status only then, and otherwise reconfirms against D1.
		tenantEntryFresh: boolean;
		tenantRest: string;
		readScope: ReadScope;
		// Whether the addressed cache is absent or deleted. Content routes return
		// 404 in either case.
		isCacheDeleted: boolean;
		// The lifecycle version of the addressed cache, loaded by admission and
		// included in the Workers Cache key of every forwarded read.
		cacheVersion: CacheLifecycleVersion;
		// The principal that authorised a cache read.
		readPrincipal: ReadPrincipal;
		faultOutcome: FaultOutcome | undefined;
	};
}
