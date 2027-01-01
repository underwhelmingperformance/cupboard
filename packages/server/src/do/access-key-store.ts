import { bytesToHex } from '@cupboard/nix-store/encoding';
import {
	type AccessKeyActor,
	accessKeyActorSchema,
	type AccessKeyDeleteResponse,
	type AccessKeyId,
	accessKeyIdSchema,
	accessKeyListPageSize,
	type AccessKeyListRequest,
	type AccessKeyListResponse,
	type AccessKeyParent,
	accessKeyParentSchema,
	accessKeySecretPrefix,
	accessKeySecretSchema,
	type AccessKeySummary,
	type BearerAccessKeyCreateRequest,
	type BearerAccessKeyCreateResponse,
	type UnreadableAccessKey,
	type WebhookAccessKeyCreateRequest,
	type WebhookAccessKeySummary,
	type WebhookGrantTemplate,
	webhookGrantTemplateSchema,
	type WebhookKeyState
} from '@cupboard/protocol/access-keys';
import {
	type AuthorizationDetails,
	grantsWithoutRetiredOperationsSchema
} from '@cupboard/protocol/grants';
import { type OidcSubject, type TrustRuleId } from '@cupboard/protocol/oidc';
import { type VerifiedOidcClaims } from '@cupboard/protocol/oidc-trust-match';
import { type IsoTimestamp, isoTimestamp } from '@cupboard/protocol/scalars';
import {
	and,
	asc,
	count,
	eq,
	gt,
	inArray,
	isNotNull,
	isNull,
	lte,
	notExists,
	or,
	type SQL,
	sql
} from 'drizzle-orm';
import { z } from 'zod';

import { type AccessIdentityKeyContext } from '../auth/access-identity.ts';
import {
	oidcPolicyIdentity,
	recordedOidcIdentity
} from '../auth/oidc-identity.ts';
import {
	type AuthenticatedPrincipal,
	type VerifiedAccessKey
} from '../auth/principal.ts';
import { sha256Hex } from '../crypto/crypto.ts';
import {
	accessKeyAncestors,
	accessKeys,
	accessKeyState,
	refreshTokenFamilies
} from '../db/schema.ts';
import {
	AccessKeyExpiryPastError,
	AccessKeyLimitError,
	AccessKeyRefusedError,
	InvalidAccessTokenError
} from '../errors.ts';
import {
	type AccessKeyAuthority,
	isAccessKeyAuthorityCovered
} from '../orpc/authorise.ts';

import { type SchemaWriter } from './context.ts';
import { jsonValueList } from './json-list.ts';

/**
The limits on how many access keys can exist. The depth and origin limits
count only unexpired keys. The tenant limit counts every stored key, because
it reads a count that triggers keep. An expired key counts until collection
deletes it.
*/
export interface AccessKeyLimits {
	/**
	The most keys in a chain below a session, or below a key without a parent.
	A key that a token creates is at depth 1.
	*/
	readonly depth: number;
	/**
	The most keys of one origin. The origin of a key below a session is the
	session. The origin of a key without a session is the subject that created
	the first key of its chain. The limit bounds how many keys one revocation
	deletes, and how many keys one credential can create.
	*/
	readonly origin: number;
	/**
	The most keys in a tenant, whatever their origin. It bounds the storage
	that keys use.
	*/
	readonly tenant: number;
}

export const accessKeyLimits: AccessKeyLimits = {
	depth: 3,
	origin: 256,
	tenant: 10_000
};

/**
Where the keys of a chain start: a sign-in session, or the subject that
created a key without a parent.
*/
type AccessKeyOrigin =
	| { readonly kind: 'session'; readonly id: string }
	| { readonly kind: 'subject'; readonly subject: OidcSubject };

/**
The principal that creates an access key. `parent` is the parent that its
keys record: the session of a token, the key itself for an access key, or
none for a token without a session. `identity` and `ruleId` are the root of
the creator's lineage. The caller's authority over the requested grants and
expiry is checked before the store is called.
*/
export interface AccessKeyCreator {
	readonly subject: OidcSubject;
	readonly identity: VerifiedOidcClaims;
	readonly ruleId?: TrustRuleId;
	readonly parent?: AccessKeyParent;
}

/**
Describes a principal as the creator of an access key. A key creates keys
below itself with its own root identity and rule. A token's sealed identity
is opened, and a token whose identity does not open, such as one sealed
before `PUSH_ID_SIGNING_KEY` changed, is refused.
*/
export async function openAccessKeyCreator(
	principal: AuthenticatedPrincipal,
	keys: AccessIdentityKeyContext
): Promise<AccessKeyCreator> {
	if (principal.kind === 'access-key') {
		const { key } = principal;

		return {
			subject: key.creatorSubject,
			identity: key.rootIdentity,
			...(key.rootRule !== undefined && { ruleId: key.rootRule }),
			parent: { kind: 'access-key', id: key.id }
		};
	}

	const { claims } = principal;
	const identity = await claims.identity.open(keys);

	if (identity === undefined) {
		throw new InvalidAccessTokenError();
	}

	return {
		subject: claims.subject,
		identity,
		...(claims.ruleId !== undefined && { ruleId: claims.ruleId }),
		...(claims.sessionId !== undefined && {
			parent: { kind: 'session', id: claims.sessionId }
		})
	};
}

type AccessKeyRow = typeof accessKeys.$inferSelect;

/**
Counts the stored access keys below `ancestor`, at any depth.
*/
export function countAccessKeysBelow(
	database: SchemaWriter,
	ancestor: AccessKeyParent
): number {
	return (
		database
			.select({ count: count() })
			.from(accessKeyAncestors)
			.where(
				and(
					eq(accessKeyAncestors.ancestorKind, ancestor.kind),
					eq(accessKeyAncestors.ancestorId, ancestor.id)
				)
			)
			.get()?.count ?? 0
	);
}

/**
Deletes the access keys below `ancestor`, and the key itself when it is an
access key, with every row that records their ancestry. Returns the number
of deleted keys. Collection keeps the rows in which a collected key is the
ancestor, so a collected key below `ancestor` does not hide the keys below it.
A session that no key remains below is released, as
{@link releaseKeylessFamilies} describes.
*/
export function deleteAccessKeysBelow(
	database: SchemaWriter,
	ancestor: AccessKeyParent
): number {
	const below = database
		.select({ id: accessKeyAncestors.descendantId })
		.from(accessKeyAncestors)
		.where(
			and(
				eq(accessKeyAncestors.ancestorKind, ancestor.kind),
				eq(accessKeyAncestors.ancestorId, ancestor.id)
			)
		);
	const sessions =
		ancestor.kind === 'access-key'
			? sessionsAbove(
					database,
					eq(accessKeyAncestors.descendantId, ancestor.id)
				)
			: [ancestor.id];
	const deleted = database
		.delete(accessKeys)
		.where(
			ancestor.kind === 'access-key'
				? or(eq(accessKeys.id, ancestor.id), inArray(accessKeys.id, below))
				: inArray(accessKeys.id, below)
		)
		.returning({ id: accessKeys.id })
		.all();

	database
		.delete(accessKeyAncestors)
		.where(
			ancestor.kind === 'access-key'
				? or(
						eq(accessKeyAncestors.descendantId, ancestor.id),
						inArray(accessKeyAncestors.descendantId, below)
					)
				: inArray(accessKeyAncestors.descendantId, below)
		)
		.run();

	releaseKeylessFamilies(database, sessions);

	return deleted.length;
}

/**
Returns the sessions above the keys that `descendants` selects from
`access_key_ancestor`. Each key has at most one session above it, at the root
of its lineage.
*/
function sessionsAbove(database: SchemaWriter, descendants: SQL): string[] {
	return database
		.selectDistinct({ id: accessKeyAncestors.ancestorId })
		.from(accessKeyAncestors)
		.where(and(eq(accessKeyAncestors.ancestorKind, 'session'), descendants))
		.all()
		.map((row) => row.id);
}

/**
Clears `retained_by_keys` on each family among `sessions` that has no access
key left below it. Collection then deletes the family once it has expired.
*/
function releaseKeylessFamilies(
	database: SchemaWriter,
	sessions: readonly string[]
): void {
	if (sessions.length === 0) {
		return;
	}

	const keysBelow = database
		.select({ id: accessKeyAncestors.descendantId })
		.from(accessKeyAncestors)
		.where(
			and(
				eq(accessKeyAncestors.ancestorKind, 'session'),
				eq(accessKeyAncestors.ancestorId, refreshTokenFamilies.id)
			)
		);
	const listed = jsonValueList(sessions);

	database
		.update(refreshTokenFamilies)
		.set({ retainedByKeys: false })
		.where(
			and(
				inArray(refreshTokenFamilies.id, listed),
				sql`${refreshTokenFamilies.retainedByKeys} = 1`,
				notExists(keysBelow)
			)
		)
		.run();
}

export interface AccessKeyStoreOptions {
	readonly now?: () => Date;
	readonly limits?: AccessKeyLimits;
}

/**
Stores the tenant's access keys. Only a hash of each secret is stored.
*/
export class AccessKeyStore {
	private isKnownWithoutExpiry = false;
	readonly #database: SchemaWriter;
	readonly #now: () => Date;
	readonly #limits: AccessKeyLimits;

	constructor(database: SchemaWriter, options: AccessKeyStoreOptions = {}) {
		const { now = () => new Date(), limits = accessKeyLimits } = options;
		this.#database = database;
		this.#now = now;
		this.#limits = limits;
	}

	private insert(
		creator: AccessKeyCreator,
		now: Date,
		row: Omit<typeof accessKeys.$inferInsert, 'sessionAbove'>
	): void {
		this.#database.transaction((transaction) => {
			const ancestry = parentAncestry(transaction, creator, now, this.#limits);

			requireTenantCapacity(transaction, this.#limits);

			transaction
				.insert(accessKeys)
				.values({
					...row,
					sessionAbove: ancestry.some((ancestor) => ancestor.kind === 'session')
				})
				.run();

			transaction.run(sql`
				INSERT INTO access_key_ancestor (ancestor_kind, ancestor_id, descendant_id)
				SELECT json_extract(ancestor.value, '$.kind'), json_extract(ancestor.value, '$.id'), ${row.id}
				FROM json_each(${JSON.stringify(ancestry)}) AS ancestor
			`);
		});
		this.isKnownWithoutExpiry = false;
	}

	/**
	Stores a new key. It refuses an expiry that has passed, a parent that no
	longer exists and a key beyond the depth, child or tenant limit.
	*/
	async create(
		creator: AccessKeyCreator,
		request: BearerAccessKeyCreateRequest
	): Promise<BearerAccessKeyCreateResponse> {
		const now = this.#now();

		if (
			request.expiresAt !== undefined &&
			Date.parse(request.expiresAt) <= now.getTime()
		) {
			throw new AccessKeyExpiryPastError();
		}

		const id = accessKeyIdSchema.parse(crypto.randomUUID());
		const random = crypto.getRandomValues(new Uint8Array(32));
		const secret = accessKeySecretSchema.parse(
			`${accessKeySecretPrefix}${id}_${bytesToHex(random)}`
		);
		const summary: AccessKeySummary = {
			id,
			grants: request.grants,
			...(creator.parent !== undefined && { parent: creator.parent }),
			...(creator.ruleId !== undefined && { rule: creator.ruleId }),
			subject: creator.subject,
			createdAt: isoTimestamp(now),
			...(request.expiresAt !== undefined && { expiresAt: request.expiresAt })
		};
		const row: Omit<typeof accessKeys.$inferInsert, 'sessionAbove'> = {
			id,
			kind: 'bearer',
			secretHash: await sha256Hex(secret),
			grantsJson: JSON.stringify(summary.grants),
			...(summary.parent !== undefined && {
				parentKind: summary.parent.kind,
				parentId: summary.parent.id
			}),
			rootIdentityJson: JSON.stringify(oidcPolicyIdentity(creator.identity)),
			...(summary.rule !== undefined && { rootRule: summary.rule }),
			creatorSubject: summary.subject,
			createdAt: summary.createdAt,
			...(summary.expiresAt !== undefined && { expiresAt: summary.expiresAt })
		};

		this.insert(creator, now, row);

		return { ...summary, secret };
	}

	/**
	Stores a new webhook key. It refuses a parent that no longer exists and a
	key beyond the depth, child or tenant limit. The key has no secret and
	does not expire, and its secret version starts at 1. The caller's
	authority over the templates is checked before the store is called.
	*/
	createWebhook(
		creator: AccessKeyCreator,
		request: WebhookAccessKeyCreateRequest,
		describe: DescribeWebhookKey
	): WebhookAccessKeySummary {
		const now = this.#now();
		const id = accessKeyIdSchema.parse(crypto.randomUUID());
		const summary = {
			kind: 'webhook',
			id,
			actor: request.actor,
			grantTemplates: request.grantTemplates,
			secretVersion: 1,
			...(creator.parent !== undefined && { parent: creator.parent }),
			...(creator.ruleId !== undefined && { rule: creator.ruleId }),
			subject: creator.subject,
			createdAt: isoTimestamp(now)
		};

		this.insert(creator, now, {
			id,
			kind: 'webhook',
			actorJson: JSON.stringify(summary.actor),
			grantTemplatesJson: JSON.stringify(summary.grantTemplates),
			secretVersion: summary.secretVersion,
			...(summary.parent !== undefined && {
				parentKind: summary.parent.kind,
				parentId: summary.parent.id
			}),
			rootIdentityJson: JSON.stringify(oidcPolicyIdentity(creator.identity)),
			...(summary.rule !== undefined && { rootRule: summary.rule }),
			creatorSubject: summary.subject,
			createdAt: summary.createdAt
		});

		return webhookSummary(
			{
				kind: 'webhook',
				id,
				actor: summary.actor,
				grantTemplates: summary.grantTemplates,
				secretVersion: summary.secretVersion,
				creatorSubject: summary.subject,
				rootIdentity: creator.identity,
				...(summary.rule !== undefined && { rootRule: summary.rule }),
				...(summary.parent !== undefined && { parent: summary.parent }),
				createdAt: summary.createdAt
			},
			describe
		);
	}

	/**
	Returns a live webhook key, or undefined when no webhook key has the id.
	Only the webhook consumer and setup's webhook procedures load webhook
	keys.
	*/
	webhookKey(id: AccessKeyId): StoredWebhookKey | undefined {
		const row = this.#database
			.select()
			.from(accessKeys)
			.where(and(eq(accessKeys.id, id), eq(accessKeys.kind, 'webhook')))
			.get();
		const stored = row === undefined ? undefined : storedAccessKey(row);

		return stored?.kind === 'webhook' ? stored : undefined;
	}

	/**
	Moves a webhook key to its next secret version, so that the secret and
	URL of its previous version stop verifying. Returns the new version.
	*/
	rotateWebhookSecret(id: AccessKeyId): number | undefined {
		return (
			this.#database
				.update(accessKeys)
				.set({ secretVersion: sql`${accessKeys.secretVersion} + 1` })
				.where(and(eq(accessKeys.id, id), eq(accessKeys.kind, 'webhook')))
				.returning({ secretVersion: accessKeys.secretVersion })
				.all()
				.at(0)?.secretVersion ?? undefined
		);
	}

	/**
	Records the id that GitHub assigned to the hook that uses a webhook key.
	*/
	recordWebhookHook(id: AccessKeyId, hookId: string): void {
		const key = this.webhookKey(id);

		if (key === undefined) {
			return;
		}

		this.#database
			.update(accessKeys)
			.set({ actorJson: JSON.stringify({ ...key.actor, hookId }) })
			.where(eq(accessKeys.id, id))
			.run();
	}

	/**
	Lists one page of the unexpired keys that `grants` can list, in ID order.
	See {@link isAccessKeyAuthorityCovered}. When this release cannot read a
	key's grants, the key is listed in `unreadableAccessKeys`, and only to a
	caller whose grants cover {@link unreadableKeyAuthority}.
	*/
	list(
		grants: AuthorizationDetails,
		describe: DescribeWebhookKey,
		page: AccessKeyListRequest = {}
	): AccessKeyListResponse {
		const now = isoTimestamp(this.#now());
		const limit = page.limit ?? accessKeyListPageSize;
		const rows = this.#database
			.select()
			.from(accessKeys)
			.where(
				and(
					unexpired(now),
					page.cursor === undefined ? undefined : gt(accessKeys.id, page.cursor)
				)
			)
			.orderBy(asc(accessKeys.id))
			.limit(limit + 1)
			.all();
		const read = rows.slice(0, limit);
		const last = read.at(-1);

		return {
			accessKeys: read
				.flatMap((row) => {
					const stored = storedAccessKey(row);

					return stored === undefined ? [] : [stored];
				})
				.filter((key) =>
					isAccessKeyAuthorityCovered(
						grants,
						'access-key:list',
						keyAuthority(key)
					)
				)
				.map((key) => keySummary(key, describe)),
			unreadableAccessKeys: isAccessKeyAuthorityCovered(
				grants,
				'access-key:list',
				unreadableKeyAuthority
			)
				? read.flatMap((row) =>
						storedAccessKey(row) === undefined ? [unreadableAccessKey(row)] : []
					)
				: [],
			...(rows.length > limit && last !== undefined && { cursor: last.id })
		};
	}

	/**
	Returns an unexpired key with its secret hash, or undefined when no key
	has the id or the key has expired.
	*/
	verifiable(
		id: AccessKeyId,
		now: Date
	):
		| { readonly secretHash: string; readonly key: VerifiedAccessKey }
		| undefined {
		// Only a bearer key has a secret hash, so no credential can present a
		// webhook key.
		const unexpiredKey = and(
			eq(accessKeys.id, id),
			eq(accessKeys.kind, 'bearer'),
			unexpired(isoTimestamp(now))
		);
		const row = this.#database
			.select()
			.from(accessKeys)
			.where(unexpiredKey)
			.get();
		const stored = row === undefined ? undefined : storedAccessKey(row);

		if (stored?.kind !== 'bearer') {
			return undefined;
		}

		return { secretHash: stored.secretHash, key: stored.key };
	}

	/**
	Returns the authority of a key, which the authoriser checks the caller
	against, or undefined when no key has the id. For a key whose grants this
	release cannot read, it is {@link unreadableKeyAuthority}.
	*/
	authorityOf(id: AccessKeyId): AccessKeyAuthority | undefined {
		const row = this.#database
			.select()
			.from(accessKeys)
			.where(eq(accessKeys.id, id))
			.get();

		if (row === undefined) {
			return undefined;
		}

		const stored = storedAccessKey(row);

		return stored === undefined ? unreadableKeyAuthority : keyAuthority(stored);
	}

	/**
	Deletes a key and every key below it in one transaction. The authoriser
	checks the caller against {@link authorityOf}, so an id without a row
	deletes nothing.
	*/
	delete(id: AccessKeyId): AccessKeyDeleteResponse {
		return this.#database.transaction((transaction) => {
			const row = transaction
				.select({ grantsJson: accessKeys.grantsJson })
				.from(accessKeys)
				.where(eq(accessKeys.id, id))
				.get();
			const hasKey = row !== undefined;

			return {
				id,
				deleted:
					hasKey &&
					deleteAccessKeysBelow(transaction, { kind: 'access-key', id }) > 0
			};
		});
	}

	earliestExpiry(): IsoTimestamp | undefined {
		if (this.isKnownWithoutExpiry) {
			return undefined;
		}

		const expiry =
			this.#database
				.select({ at: accessKeys.expiresAt })
				.from(accessKeys)
				.where(isNotNull(accessKeys.expiresAt))
				.orderBy(asc(accessKeys.expiresAt), asc(accessKeys.id))
				.limit(1)
				.get()?.at ?? undefined;

		this.isKnownWithoutExpiry = expiry === undefined;

		return expiry;
	}

	/**
	Deletes up to `limit` expired keys and the rows that record their own
	ancestry. Keys below an expired key remain. Returns whether more expired
	keys may remain.
	*/
	deleteExpired(now: IsoTimestamp, limit: number): boolean {
		const earliest = this.earliestExpiry();

		if (earliest === undefined || earliest > now) {
			return false;
		}

		return this.#database.transaction((transaction) => {
			const due = transaction
				.select({ id: accessKeys.id })
				.from(accessKeys)
				.where(
					and(isNotNull(accessKeys.expiresAt), lte(accessKeys.expiresAt, now))
				)
				.orderBy(asc(accessKeys.expiresAt), asc(accessKeys.id))
				.limit(limit);
			const sessions = sessionsAbove(
				transaction,
				inArray(accessKeyAncestors.descendantId, due)
			);

			transaction
				.delete(accessKeyAncestors)
				.where(inArray(accessKeyAncestors.descendantId, due))
				.run();

			const deleted = transaction
				.delete(accessKeys)
				.where(inArray(accessKeys.id, due))
				.returning({ id: accessKeys.id })
				.all();

			releaseKeylessFamilies(transaction, sessions);

			return deleted.length === limit;
		});
	}
}

// Expired keys count until collection deletes them, which the maintenance
// alarm schedules for the earliest expiry.
function requireTenantCapacity(
	database: SchemaWriter,
	limits: AccessKeyLimits
): void {
	const keys =
		database
			.select({ keyCount: accessKeyState.keyCount })
			.from(accessKeyState)
			.get()?.keyCount ?? 0;

	if (keys >= limits.tenant) {
		throw new AccessKeyLimitError('tenant', limits.tenant);
	}
}

// Checks that the parent still exists, that the new key stays within the
// depth limit and that its origin can have another key. Returns the ancestors
// of the new key.
function parentAncestry(
	database: SchemaWriter,
	creator: AccessKeyCreator,
	now: Date,
	limits: AccessKeyLimits
): readonly AccessKeyParent[] {
	const { parent } = creator;
	const at = isoTimestamp(now);
	const subjectOrigin: AccessKeyOrigin = {
		kind: 'subject',
		subject: creator.subject
	};

	if (parent === undefined) {
		requireOriginCapacity(database, subjectOrigin, at, limits);

		return [];
	}

	if (!isParentLive(database, parent, at)) {
		throw new AccessKeyRefusedError('parent-ended');
	}

	if (parent.kind === 'session') {
		requireOriginCapacity(database, parent, at, limits);

		return [parent];
	}

	const above = database
		.select({
			kind: accessKeyAncestors.ancestorKind,
			id: accessKeyAncestors.ancestorId
		})
		.from(accessKeyAncestors)
		.where(eq(accessKeyAncestors.descendantId, parent.id))
		.all()
		.map((ancestor) => ancestorOf(ancestor.kind, ancestor.id));
	const depth =
		above.filter((ancestor) => ancestor.kind === 'access-key').length + 2;

	if (depth > limits.depth) {
		throw new AccessKeyLimitError('depth', limits.depth);
	}

	const session = above.find((ancestor) => ancestor.kind === 'session');

	requireOriginCapacity(database, session ?? subjectOrigin, at, limits);

	return [...above, parent];
}

// A key created by a key has the subject of the key that created it, so the
// unexpired keys of a subject that have no session above them are the keys of
// that subject's origin.
function requireOriginCapacity(
	database: SchemaWriter,
	origin: AccessKeyOrigin,
	now: IsoTimestamp,
	limits: AccessKeyLimits
): void {
	const keys =
		origin.kind === 'session'
			? sessionOriginCount(database, origin.id, now)
			: subjectOriginCount(database, origin.subject, now);

	if (keys >= limits.origin) {
		throw new AccessKeyLimitError('origin', limits.origin);
	}
}

// Starts from the ancestor rows of the session, so it reads only the keys
// below the session.
function sessionOriginCount(
	database: SchemaWriter,
	session: string,
	now: IsoTimestamp
): number {
	return (
		database
			.select({ count: count() })
			.from(accessKeyAncestors)
			.innerJoin(accessKeys, eq(accessKeys.id, accessKeyAncestors.descendantId))
			.where(
				and(
					eq(accessKeyAncestors.ancestorKind, 'session'),
					eq(accessKeyAncestors.ancestorId, session),
					unexpired(now)
				)
			)
			.get()?.count ?? 0
	);
}

// Reads the subject's keys without a session above them through
// `access_key_subject_origin_idx`.
function subjectOriginCount(
	database: SchemaWriter,
	subject: OidcSubject,
	now: IsoTimestamp
): number {
	return (
		database
			.select({ count: count() })
			.from(accessKeys)
			.where(
				and(
					eq(accessKeys.creatorSubject, subject),
					sql`${accessKeys.sessionAbove} = 0`,
					unexpired(now)
				)
			)
			.get()?.count ?? 0
	);
}

function isParentLive(
	database: SchemaWriter,
	parent: AccessKeyParent,
	now: IsoTimestamp
): boolean {
	if (parent.kind === 'session') {
		return (
			database
				.select({ id: refreshTokenFamilies.id })
				.from(refreshTokenFamilies)
				.where(
					and(
						eq(refreshTokenFamilies.id, parent.id),
						gt(refreshTokenFamilies.expiresAt, now),
						isNull(refreshTokenFamilies.replayedAt)
					)
				)
				.get() !== undefined
		);
	}

	return (
		database
			.select({ id: accessKeys.id })
			.from(accessKeys)
			.where(and(eq(accessKeys.id, parent.id), unexpired(now)))
			.get() !== undefined
	);
}

function unexpired(now: IsoTimestamp): SQL | undefined {
	return or(isNull(accessKeys.expiresAt), gt(accessKeys.expiresAt, now));
}

function ancestorOf(
	kind: AccessKeyParent['kind'],
	id: string
): AccessKeyParent {
	return accessKeyParentSchema.parse({ kind, id });
}

// Returns undefined for grants that this release cannot read. The release
// ignores operations that it does not know and drops a grant with no operation
// left. The grants are unreadable when no grant remains, or when a grant has a
// type or a binding that the release does not know. Such a key stays inert, so
// that it works again after a roll-forward. It cannot be verified, and only a
// wildcard holder can list it or delete it by id, as `unreadableKeyAuthority`
// decides.
function storedGrants(
	grantsJson: string | null
): AuthorizationDetails | undefined {
	if (grantsJson === null) {
		return undefined;
	}

	const parsed = grantsWithoutRetiredOperationsSchema.safeParse(
		JSON.parse(grantsJson)
	);

	return parsed.success && parsed.data.length > 0 ? parsed.data : undefined;
}

/**
The authority of a key with unreadable grants. No other grant can be checked
against such a key, so only a wildcard holder can list it or delete it.
*/
const unreadableKeyAuthority: AccessKeyAuthority = {
	kind: 'grants',
	grants: [{ type: 'cupboard_wildcard' }]
};

function unreadableAccessKey(row: AccessKeyRow): UnreadableAccessKey {
	return {
		id: row.id,
		...(row.parentKind !== null &&
			row.parentId !== null && {
				parent: ancestorOf(row.parentKind, row.parentId)
			}),
		...(row.rootRule !== null && { rule: row.rootRule }),
		subject: row.creatorSubject,
		createdAt: row.createdAt,
		...(row.expiresAt !== null && { expiresAt: row.expiresAt })
	};
}

/**
A webhook key, with the parts of its lineage that the consumer checks.
*/
export interface StoredWebhookKey {
	readonly kind: 'webhook';
	readonly id: AccessKeyId;
	readonly actor: AccessKeyActor;
	readonly grantTemplates: readonly WebhookGrantTemplate[];
	readonly secretVersion: number;
	readonly creatorSubject: OidcSubject;
	readonly rootIdentity: VerifiedOidcClaims;
	readonly rootRule?: TrustRuleId;
	readonly parent?: AccessKeyParent;
	readonly createdAt: IsoTimestamp;
}

interface StoredBearerKey {
	readonly kind: 'bearer';
	readonly secretHash: string;
	readonly key: VerifiedAccessKey;
	readonly parent?: AccessKeyParent;
	readonly createdAt: IsoTimestamp;
}

type StoredAccessKey = StoredBearerKey | StoredWebhookKey;

const storedTemplatesSchema = z.array(webhookGrantTemplateSchema).min(1);

/**
Reads a row as the variant that its kind records, or undefined when this
release cannot read it.
*/
function storedAccessKey(row: AccessKeyRow): StoredAccessKey | undefined {
	const rootIdentity = recordedOidcIdentity(JSON.parse(row.rootIdentityJson));

	if (rootIdentity === undefined) {
		return undefined;
	}

	const lineage = {
		...(row.parentKind !== null &&
			row.parentId !== null && {
				parent: ancestorOf(row.parentKind, row.parentId)
			}),
		createdAt: row.createdAt
	};

	switch (row.kind) {
		case 'bearer': {
			const grants = storedGrants(row.grantsJson);

			if (grants === undefined || row.secretHash === null) {
				return undefined;
			}

			return {
				kind: 'bearer',
				secretHash: row.secretHash,
				key: {
					id: row.id,
					grants,
					...(row.expiresAt !== null && {
						expiresAt: new Date(row.expiresAt)
					}),
					creatorSubject: row.creatorSubject,
					rootIdentity,
					...(row.rootRule !== null && { rootRule: row.rootRule })
				},
				...lineage
			};
		}
		case 'webhook': {
			const actor = accessKeyActorSchema.safeParse(
				JSON.parse(row.actorJson ?? 'null')
			);
			const templates = storedTemplatesSchema.safeParse(
				JSON.parse(row.grantTemplatesJson ?? 'null')
			);

			if (!actor.success || !templates.success || row.secretVersion === null) {
				return undefined;
			}

			return {
				kind: 'webhook',
				id: row.id,
				actor: actor.data,
				grantTemplates: templates.data,
				secretVersion: row.secretVersion,
				creatorSubject: row.creatorSubject,
				rootIdentity,
				...(row.rootRule !== null && { rootRule: row.rootRule }),
				...lineage
			};
		}
		default: {
			const unknown: never = row.kind;

			throw new Error(`unknown access key kind: ${String(unknown)}`);
		}
	}
}

/**
The authority of a readable key: a bearer key's grants, or a webhook key's
grant templates. {@link isAccessKeyAuthorityCovered} decides whether a
caller's grants cover it.
*/
function keyAuthority(key: StoredAccessKey): AccessKeyAuthority {
	switch (key.kind) {
		case 'bearer': {
			return { kind: 'grants', grants: key.key.grants };
		}
		case 'webhook': {
			return { kind: 'templates', templates: key.grantTemplates };
		}
		default: {
			const unknown: never = key;

			throw new Error(`unknown access key kind: ${JSON.stringify(unknown)}`);
		}
	}
}

/**
Computes the state of a webhook key for its summary.
*/
export type DescribeWebhookKey = (key: StoredWebhookKey) => WebhookKeyState;

function webhookSummary(
	key: StoredWebhookKey,
	describe: DescribeWebhookKey
): WebhookAccessKeySummary {
	return {
		kind: 'webhook',
		id: key.id,
		actor: key.actor,
		grantTemplates: [...key.grantTemplates],
		secretVersion: key.secretVersion,
		...describe(key),
		...(key.parent !== undefined && { parent: key.parent }),
		...(key.rootRule !== undefined && { rule: key.rootRule }),
		subject: key.creatorSubject,
		createdAt: key.createdAt
	};
}

function keySummary(
	key: StoredAccessKey,
	describe: DescribeWebhookKey
): AccessKeySummary | WebhookAccessKeySummary {
	switch (key.kind) {
		case 'bearer': {
			return {
				id: key.key.id,
				grants: key.key.grants,
				...(key.parent !== undefined && { parent: key.parent }),
				...(key.key.rootRule !== undefined && { rule: key.key.rootRule }),
				subject: key.key.creatorSubject,
				createdAt: key.createdAt,
				...(key.key.expiresAt !== undefined && {
					expiresAt: isoTimestamp(key.key.expiresAt)
				})
			};
		}
		case 'webhook': {
			return webhookSummary(key, describe);
		}
		default: {
			const unknown: never = key;

			throw new Error(`unknown access key kind: ${JSON.stringify(unknown)}`);
		}
	}
}
