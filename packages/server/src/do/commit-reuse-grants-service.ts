import {
	type AuthorizationDetails,
	authorizationDetailsSchema
} from '@cupboard/protocol/grants';
import { type SessionId } from '@cupboard/protocol/upload';

import { armAlarmNoLaterThan } from './alarm.ts';
import { type CommitSessionAttachment } from './commit-credit-service.ts';
import { reuseGrants } from './reuse-authority.ts';

export const commitReuseGrantsPrefix = 'commit-reuse-grants:';
const cleanupPageSize = 128;

type SessionAuthority = Pick<
	CommitSessionAttachment,
	'sessionId' | 'authenticatedUntil' | 'reuseGrantsStored' | 'reuseGrants'
>;

function expiryPrefix(expiresAt: number): string {
	return `${commitReuseGrantsPrefix}${String(expiresAt).padStart(16, '0')}:`;
}

function sessionKey(sessionId: SessionId, expiresAt: number): string {
	return `${expiryPrefix(expiresAt)}${sessionId}`;
}

/**
Persists a commit session's authority across hibernation without adding it
to the size-limited WebSocket attachment. A legacy session keeps only the
grants that permit reuse. Each publication entry is authorised against
`upload:commit`, `upload:negotiate` and `root:attach`, so a session that
negotiates publication keeps every grant from its upgrade request.
Expiry-sorted keys permit bounded cleanup of expired records.

The service remembers the earliest stored expiry, so that cleanup lists the
records only after a write or an expiry. A Durable Object must therefore make
every write through one instance of the service.
*/
export class CommitReuseGrantsService {
	// The earliest expiry that the last cleanup found, with `at` undefined when
	// it found no record. Undefined on a new instance and after a write.
	private earliestExpiry: { readonly at: number | undefined } | undefined;
	private writes = 0;
	readonly #storage: DurableObjectStorage;
	constructor(storage: DurableObjectStorage) {
		this.#storage = storage;
	}

	private recordWrite(): void {
		this.writes += 1;
		this.earliestExpiry = undefined;
	}

	private async firstExpiry(): Promise<number | undefined> {
		const records = await this.#storage.list({
			prefix: commitReuseGrantsPrefix,
			limit: 1
		});
		const first = records.keys().next().value;

		return first === undefined
			? undefined
			: Number(first.slice(commitReuseGrantsPrefix.length).split(':', 1)[0]);
	}

	// Deletes one page of expired records and returns the earliest expiry that
	// remains. A save can add a record that the lists in flight do not return, so
	// remember the result only when no write happened meanwhile.
	private async deleteExpired(now: number): Promise<number | undefined> {
		const writesBefore = this.writes;
		const expired = await this.#storage.list({
			prefix: commitReuseGrantsPrefix,
			end: `${expiryPrefix(now)}~`,
			limit: cleanupPageSize
		});

		if (expired.size > 0) {
			await this.#storage.delete(expired.keys().toArray());
		}

		const at = await this.firstExpiry();

		if (this.writes === writesBefore) {
			this.earliestExpiry = { at };
		}

		return at;
	}

	async save(
		sessionId: SessionId,
		expiresAt: number,
		grants: AuthorizationDetails,
		hasPublication = false
	): Promise<void> {
		await armAlarmNoLaterThan(this.#storage, expiresAt);
		this.recordWrite();
		await this.#storage.put(
			sessionKey(sessionId, expiresAt),
			hasPublication ? grants : reuseGrants(grants)
		);
	}

	async read(
		session: SessionAuthority,
		now: number
	): Promise<AuthorizationDetails> {
		if (session.reuseGrantsStored !== true) {
			return session.reuseGrants ?? [];
		}

		if (
			session.authenticatedUntil === undefined ||
			session.authenticatedUntil <= now
		) {
			return [];
		}

		const stored = await this.#storage.get(
			sessionKey(session.sessionId, session.authenticatedUntil)
		);
		const parsed = authorizationDetailsSchema.safeParse(stored);

		return parsed.success ? parsed.data : [];
	}

	async clear(session: SessionAuthority): Promise<void> {
		if (
			session.reuseGrantsStored !== true ||
			session.authenticatedUntil === undefined
		) {
			return;
		}

		const key = sessionKey(session.sessionId, session.authenticatedUntil);

		// The alarm clears a closing session again on every run until its socket
		// has gone.
		if ((await this.#storage.get(key)) === undefined) {
			return;
		}

		this.recordWrite();
		await this.#storage.delete(key);
	}

	/**
	Deletes one page of expired records and returns when the next cleanup is due.
	The caller must arm the alarm for that time.
	*/
	async cleanupExpired(now: number): Promise<number | undefined> {
		const known = this.earliestExpiry;
		const isCurrent =
			known !== undefined && (known.at === undefined || known.at > now);
		const expiresAt = isCurrent ? known.at : await this.deleteExpired(now);

		return expiresAt === undefined ? undefined : Math.max(now, expiresAt);
	}
}
