import {
	cacheNameSchema,
	type CacheScope,
	type RootName,
	rootNameSchema,
	type TenantId,
	tenantIdSchema
} from '@cupboard/nix-store/scalars';
import {
	type AccessKeyLocation,
	type AuthzMeta,
	type DerivationSpec,
	type ResourceSpec
} from '@cupboard/protocol/contract';
import {
	type AuthorizationDetails,
	authorizationDetailsSchema,
	isAccessKeyCovered,
	isAuthorizationDetailCovered,
	isCoveredByToken,
	isEveryTemplateCovered,
	isOperationCoveredForTemplates,
	type Operation,
	type PermittedGrant,
	permittedGrantSchema,
	publicOperations,
	type ResourceRequest
} from '@cupboard/protocol/grants';
import { type ReuseViewName } from '@cupboard/protocol/reuse-views';
import { z } from 'zod';

import { type PresentedCredential } from '../auth/credential.ts';
import {
	anonymousPrincipal,
	type AnyAuthenticatedPrincipal,
	type AnyPrincipal,
	principalExpiresAt,
	principalGrants,
	type PublicPrincipal,
	publicPrincipalRefusal,
	requireAuthenticated,
	resolvePrincipal
} from '../auth/principal.ts';
import {
	AccessKeyRefusedError,
	InsufficientScopeError,
	UnauthenticatedError
} from '../errors.ts';

/**
Returns the cache recorded by a pending upload or attestation, or `undefined`
after the pending row has settled or expired.
*/
export type PendingCacheResolver = (
	id: string
) => Promise<CacheScope | undefined>;

/**
A resolver for authorisations that declare no pending resource, so resource
resolution never looks one up. It returns `undefined` for every id.
*/
export const noPendingCache: PendingCacheResolver = () =>
	Promise.resolve(undefined);

/**
Thrown when a procedure declares `resource: { cache: { fromPath: true } }`
on a router that supplies no path cache. The control router supplies none,
so no control procedure can use that location.
*/
export class MissingPathCacheError extends Error {
	constructor() {
		super(
			'The procedure reads its cache from the path and the router supplied none'
		);
		this.name = 'MissingPathCacheError';
	}
}

/**
Thrown when a procedure declares `resource: { view: { fromPath: true } }` on
a router that supplies no path view.
*/
export class MissingPathViewError extends Error {
	constructor() {
		super(
			'The procedure reads its reuse view from the path and the router supplied none'
		);
		this.name = 'MissingPathViewError';
	}
}

/**
The cache that the request path selects, and whether that cache is absent
or deleted.
*/
export interface PathCache {
	readonly scope: CacheScope;
	readonly isAbsent: boolean;
}

/**
Returns the grants that every request has for `resource`, whatever
credential it presents: content reads of a public cache or a public reuse
view, and none for anything else.
*/
export type PublicGrantsResolver = (
	resource: ResourceRequest
) => AuthorizationDetails;

/**
What a router supplies to the authoriser besides the principal and the
procedure's input. A router without public resources supplies no
`publicGrants`, so only the principal's grants decide.
*/
export interface AuthorisationTarget {
	readonly pathCache?: PathCache;
	readonly pathView?: ReuseViewName;
	readonly publicGrants?: PublicGrantsResolver;
	readonly pendingCache?: PendingCacheResolver;
	readonly accessKeyAuthority?: AccessKeyAuthorityResolver;
}

/**
A target without the resolvers for pending rows and stored access keys,
whose lookups read the tenant object. A procedure authorised with it takes
its resources from the request path only.
*/
export type PathAuthorisationTarget = Omit<
	AuthorisationTarget,
	'pendingCache' | 'accessKeyAuthority'
>;

function inputField(input: unknown, name: string): string | undefined {
	const direct = z.looseObject({ [name]: z.string() }).safeParse(input);

	if (direct.success) {
		return direct.data[name];
	}

	// A detailed input structure (a DELETE carrying a query) nests path params.
	const nested = z
		.looseObject({ params: z.looseObject({ [name]: z.string() }) })
		.safeParse(input);

	return nested.success ? nested.data.params[name] : undefined;
}

// Returns `field` of every element of the input array `list`, with undefined
// for an element whose `field` is not a string. A missing array has no
// elements.
function inputListFields(
	input: unknown,
	list: string,
	field: string
): readonly (string | undefined)[] {
	const parsed = z
		.looseObject({ [list]: z.array(z.unknown()) })
		.safeParse(input);
	const elements = parsed.success ? (parsed.data[list] ?? []) : [];

	return elements.map(
		(element) =>
			z.looseObject({ [field]: z.string() }).safeParse(element).data?.[field]
	);
}

interface ResolvedResource {
	// One resource for each root in the request's root list, or a single
	// resource when the procedure has no root list or the list is empty.
	readonly resources: readonly ResourceRequest[];
	// Only a wildcard grant can cover a resource field that failed validation.
	readonly unresolved: boolean;
	// Records whether an absent pending row must deny the request.
	readonly pendingMissing: false | { readonly missingDenies: boolean };
}

async function resolveResource(
	spec: ResourceSpec | undefined,
	input: unknown,
	target: AuthorisationTarget
): Promise<ResolvedResource> {
	if (spec === undefined) {
		return { resources: [{}], unresolved: false, pendingMissing: false };
	}

	const resource: {
		cache?: CacheScope;
		view?: ReuseViewName;
		root?: RootName;
		tenant?: TenantId;
	} = {};
	let listedRoots: readonly RootName[] = [];
	let isUnresolved = false;
	let pendingMissing: ResolvedResource['pendingMissing'] = false;

	if (spec.cache !== undefined) {
		if ('fromPath' in spec.cache) {
			if (target.pathCache === undefined) {
				throw new MissingPathCacheError();
			}

			resource.cache = target.pathCache.scope;
		} else if ('pending' in spec.cache) {
			const id = inputField(input, 'id');
			const cache =
				id === undefined
					? undefined
					: await (target.pendingCache ?? noPendingCache)(id);

			if (cache === undefined) {
				pendingMissing = { missingDenies: spec.cache.missingDenies !== false };
			} else {
				resource.cache = cache;
			}
		} else {
			// A scoped grant cannot cover an invalid cache name. A wildcard can,
			// although route validation will still return 400 for the input.
			const name = inputField(input, spec.cache.field);
			const parsed =
				name === undefined ? undefined : cacheNameSchema.safeParse(name).data;

			if (name !== undefined && parsed === undefined) {
				isUnresolved = true;
			} else {
				resource.cache =
					parsed === undefined ? undefined : { kind: 'named', name: parsed };
			}
		}
	}

	if (spec.view !== undefined) {
		if (target.pathView === undefined) {
			throw new MissingPathViewError();
		}

		resource.view = target.pathView;
	}

	if (spec.root !== undefined && 'eachIn' in spec.root) {
		const parsed = inputListFields(
			input,
			spec.root.eachIn,
			spec.root.field
		).map((raw) =>
			raw === undefined ? undefined : rootNameSchema.safeParse(raw).data
		);
		const names = parsed.filter((name) => name !== undefined);

		if (names.length === parsed.length) {
			listedRoots = names;
		} else {
			isUnresolved = true;
		}
	} else if (spec.root !== undefined && 'field' in spec.root) {
		const raw = inputField(input, spec.root.field);
		const parsed =
			raw === undefined ? undefined : rootNameSchema.safeParse(raw).data;

		if (raw !== undefined && parsed === undefined) {
			isUnresolved = true;
		} else {
			resource.root = parsed;
		}
	}

	if (spec.tenant !== undefined && 'field' in spec.tenant) {
		const raw = inputField(input, spec.tenant.field);
		const parsed =
			raw === undefined ? undefined : tenantIdSchema.safeParse(raw).data;

		if (raw !== undefined && parsed === undefined) {
			isUnresolved = true;
		} else {
			resource.tenant = parsed;
		}
	}

	const resources =
		listedRoots.length === 0
			? [resource]
			: listedRoots.map((root) => ({ ...resource, root }));

	return { resources, unresolved: isUnresolved, pendingMissing };
}

// When a benign read outlives its pending row, allow polling only if the token
// authorises that operation for some resource.
function hasOperation(
	grants: AuthorizationDetails,
	operation: Operation
): boolean {
	return grants.some(
		(grant) =>
			grant.type === 'cupboard_wildcard' ||
			(grant.actions as readonly Operation[]).includes(operation)
	);
}

// Only a wildcard grant can cover a request whose resource failed validation.
function hasWildcard(grants: AuthorizationDetails): boolean {
	return grants.some((grant) => grant.type === 'cupboard_wildcard');
}

/**
The authority of a stored access key, which a caller must cover to list or
delete the key: the grants of a bearer key, or the grant templates of a
webhook key.
*/
export type AccessKeyAuthority =
	| { readonly kind: 'grants'; readonly grants: AuthorizationDetails }
	| {
			readonly kind: 'templates';
			readonly templates: readonly PermittedGrant[];
	  };

/**
Checks whether `grants` authorises `operation` on every resource that a
key's authority selects. {@link isAccessKeyCovered} decides for grants, and
{@link isOperationCoveredForTemplates} decides for templates.
*/
export function isAccessKeyAuthorityCovered(
	grants: AuthorizationDetails,
	operation: Operation,
	authority: AccessKeyAuthority
): boolean {
	switch (authority.kind) {
		case 'grants': {
			return isAccessKeyCovered(grants, operation, authority.grants);
		}
		case 'templates': {
			return isOperationCoveredForTemplates(
				grants,
				operation,
				authority.templates
			);
		}
		default: {
			const unknown: never = authority;

			throw new Error(
				`unknown access key authority kind: ${JSON.stringify(unknown)}`
			);
		}
	}
}

/**
Returns the authority of a stored access key, or `undefined` when no key has
the id.
*/
export type AccessKeyAuthorityResolver = (
	id: string
) => Promise<AccessKeyAuthority | undefined>;

/**
Thrown when a procedure declares an access-key resource on a router that
supplies no resolver for access keys.
*/
export class MissingAccessKeyResolverError extends Error {
	constructor() {
		super(
			'The procedure acts on an access key and the router supplied no resolver'
		);
		this.name = 'MissingAccessKeyResolverError';
	}
}

function inputValue(input: unknown, name: string): unknown {
	return z.record(z.string(), z.unknown()).safeParse(input).data?.[name];
}

/**
The credential that a derivation requests: concrete grants with an optional
expiry, or grant templates, which never expire.
*/
type DerivedRequest =
	| {
			readonly kind: 'grants';
			readonly grants: AuthorizationDetails;
			readonly expiresAt?: string;
	  }
	| { readonly kind: 'templates'; readonly templates: PermittedGrant[] };

/**
Reads the requested grants or templates from the input, or returns
`undefined` when the input contains neither form, both forms, or a field
that fails validation.
*/
function derivedRequest(
	spec: DerivationSpec,
	input: unknown
): DerivedRequest | undefined {
	const rawGrants = inputValue(input, spec.grantsIn);
	const rawTemplates =
		spec.templatesIn === undefined
			? undefined
			: inputValue(input, spec.templatesIn);

	if (rawTemplates !== undefined) {
		const templates = z.array(permittedGrantSchema).safeParse(rawTemplates);

		return rawGrants === undefined && templates.success
			? { kind: 'templates', templates: templates.data }
			: undefined;
	}

	const grants = authorizationDetailsSchema.safeParse(rawGrants);
	const rawExpiry = inputValue(input, spec.expiresAtIn);
	const expiry =
		rawExpiry === undefined ? undefined : z.iso.datetime().safeParse(rawExpiry);

	if (!grants.success || expiry?.success === false) {
		return undefined;
	}

	return {
		kind: 'grants',
		grants: grants.data,
		...(expiry?.data !== undefined && { expiresAt: expiry.data })
	};
}

/**
Requires a caller with an expiry to request an expiry no later than its own.
*/
function requireExpiryWithinCreator(
	principal: AnyAuthenticatedPrincipal,
	expiry: string | undefined
): void {
	const expiresAt = principalExpiresAt(principal);

	if (expiresAt === undefined) {
		return;
	}

	if (expiry === undefined) {
		throw new AccessKeyRefusedError('expiry-required');
	}

	if (Date.parse(expiry) > expiresAt.getTime()) {
		throw new AccessKeyRefusedError('expiry-beyond-creator');
	}
}

/**
Requires the caller's grants to cover every requested grant or template. A
caller with an expiry must also request an expiry no later than its own,
unless `access-key:create` covers every resource that the request selects. A
key with templates never expires, so a caller with an expiry can request
templates only with `access-key:create`. Input that fails validation can be
covered only by a wildcard grant; route validation still refuses the input.
*/
function authoriseDerivation(
	principal: AnyAuthenticatedPrincipal,
	spec: DerivationSpec,
	input: unknown
): void {
	const grants = principalGrants(principal);
	const request = derivedRequest(spec, input);

	if (request === undefined) {
		if (!hasWildcard(grants)) {
			throw new InsufficientScopeError();
		}

		return;
	}

	switch (request.kind) {
		case 'grants': {
			if (
				request.grants.some(
					(detail) => !isAuthorizationDetailCovered(grants, detail)
				)
			) {
				throw new AccessKeyRefusedError('grants-not-covered');
			}

			if (!isAccessKeyCovered(grants, 'access-key:create', request.grants)) {
				requireExpiryWithinCreator(principal, request.expiresAt);
			}

			return;
		}
		case 'templates': {
			if (!isEveryTemplateCovered(grants, request.templates)) {
				throw new AccessKeyRefusedError('grants-not-covered');
			}

			if (
				!isOperationCoveredForTemplates(
					grants,
					'access-key:create',
					request.templates
				)
			) {
				requireExpiryWithinCreator(principal, undefined);
			}

			return;
		}
		default: {
			const unknown: never = request;

			return unknown;
		}
	}
}

async function authoriseAccessKey(
	principal: AnyPrincipal,
	operation: Operation,
	location: AccessKeyLocation,
	input: unknown,
	accessKeyAuthority: AccessKeyAuthorityResolver | undefined
): Promise<void> {
	const grants = principalGrants(principal);

	if ('listed' in location) {
		if (!hasOperation(grants, operation)) {
			throw new InsufficientScopeError();
		}

		return;
	}

	if (accessKeyAuthority === undefined) {
		throw new MissingAccessKeyResolverError();
	}

	const id = inputField(input, location.field);

	if (
		location.self === true &&
		principal.kind === 'access-key' &&
		id === principal.key.id
	) {
		return;
	}

	const authority = id === undefined ? undefined : await accessKeyAuthority(id);

	if (authority === undefined) {
		if (!hasOperation(grants, operation)) {
			throw new InsufficientScopeError();
		}

		return;
	}

	if (!isAccessKeyAuthorityCovered(grants, operation, authority)) {
		throw new InsufficientScopeError();
	}
}

/**
Requires the principal's grants, together with the public grants of the
resolved resource, to authorise the procedure's operation. A procedure that
derives a credential needs an authenticated principal, and only its own
grants count. A procedure that declares neither `requires` nor `derives` is
denied.

An authenticated principal that is not authorised gets
{@link InsufficientScopeError}. The public principal gets
{@link UnauthenticatedError}, or {@link InvalidAccessTokenError} when the
request presented a credential that failed verification.
*/
export async function authoriseRequest(
	principal: AnyPrincipal,
	meta: AuthzMeta,
	input: unknown,
	target: AuthorisationTarget = {}
): Promise<CacheScope | undefined> {
	// Refuse a public principal before resolving any resource, so a request
	// without a credential reads no row unless a public grant could allow it.
	if (
		principal.kind === 'public' &&
		!isPubliclyGrantable(requiredOperations(meta, target))
	) {
		throw publicPrincipalRefusal(principal);
	}

	try {
		return await authoriseOperation(principal, meta, input, target);
	} catch (error) {
		if (
			principal.kind === 'public' &&
			(error instanceof InsufficientScopeError ||
				error instanceof AccessKeyRefusedError)
		) {
			throw publicPrincipalRefusal(principal);
		}

		throw error;
	}
}

/**
Authorises a request from the credential that it presents, reading and
verifying the credential only when the resource's public grants do not
already authorise the request. A public cache can therefore serve a read
without reading the request's credential or asking the tenant object about
it, and a credential that fails verification leaves the request with the
public grants. `presented` reads the credential; it may throw for a
malformed `Authorization` header, which then applies only where a
credential would be used. Returns the principal that the decision used.

The resource is resolved once for each principal that the function tries,
so the function takes a {@link PathAuthorisationTarget}.
*/
export async function authoriseCredential<
	Authenticated extends AnyAuthenticatedPrincipal
>(
	presented: () => PresentedCredential | undefined,
	verify: (credential: PresentedCredential) => Promise<Authenticated>,
	meta: AuthzMeta,
	input: unknown,
	target: PathAuthorisationTarget
): Promise<Authenticated | PublicPrincipal> {
	const refusal = await anonymousRefusal(meta, input, target);

	if (refusal === undefined) {
		return anonymousPrincipal;
	}

	const credential = presented();

	if (credential === undefined) {
		throw refusal;
	}

	const principal = await resolvePrincipal(credential, verify);
	await authoriseRequest(principal, meta, input, target);

	return principal;
}

// Returns the refusal of the public principal, or undefined when the public
// grants authorise the request.
async function anonymousRefusal(
	meta: AuthzMeta,
	input: unknown,
	target: PathAuthorisationTarget
): Promise<UnauthenticatedError | undefined> {
	try {
		await authoriseRequest(anonymousPrincipal, meta, input, target);

		return undefined;
	} catch (error) {
		if (error instanceof UnauthenticatedError) {
			return error;
		}

		throw error;
	}
}

// The operations that each authorise the procedure. A procedure that derives
// a credential, or declares no operation, has none.
function requiredOperations(
	meta: AuthzMeta,
	target: AuthorisationTarget
): readonly Operation[] {
	if (meta.requires === undefined) {
		return [];
	}

	return target.pathCache?.isAbsent === true &&
		meta.whileCacheAbsent !== undefined
		? [meta.requires, meta.whileCacheAbsent]
		: [meta.requires];
}

// Public grants include only the public operations.
function isPubliclyGrantable(operations: readonly Operation[]): boolean {
	return operations.some((operation) => publicOperations.includes(operation));
}

async function authoriseOperation(
	principal: AnyPrincipal,
	meta: AuthzMeta,
	input: unknown,
	target: AuthorisationTarget
): Promise<CacheScope | undefined> {
	const grants = principalGrants(principal);

	if (meta.derives !== undefined) {
		authoriseDerivation(requireAuthenticated(principal), meta.derives, input);

		return undefined;
	}

	if (meta.requires === undefined) {
		throw new InsufficientScopeError();
	}

	if (meta.resource?.accessKey !== undefined) {
		await authoriseAccessKey(
			principal,
			meta.requires,
			meta.resource.accessKey,
			input,
			target.accessKeyAuthority
		);

		return undefined;
	}

	const { resources, unresolved, pendingMissing } = await resolveResource(
		meta.resource,
		input,
		target
	);

	if (pendingMissing !== false) {
		if (pendingMissing.missingDenies || !hasOperation(grants, meta.requires)) {
			throw new InsufficientScopeError();
		}

		return undefined;
	}

	if (unresolved) {
		if (!hasWildcard(grants)) {
			throw new InsufficientScopeError();
		}

		return undefined;
	}

	const operations = requiredOperations(meta, target);
	// Resolving a resource's public grants reads its row, so skip it for an
	// operation that no public grant includes.
	const hasPublicOperation = isPubliclyGrantable(operations);
	const isCovered = (resource: ResourceRequest): boolean => {
		const effective = hasPublicOperation
			? [...grants, ...(target.publicGrants?.(resource) ?? [])]
			: grants;

		return operations.some((operation) =>
			isCoveredByToken(effective, operation, resource)
		);
	};

	if (resources.some((resource) => !isCovered(resource))) {
		throw new InsufficientScopeError();
	}

	return resources[0]?.cache;
}

/**
Requires `root:attach` authority for the cache and run root selected during
negotiation. The commit session inherits this binding, so later frames do
not repeat the root name.
*/
export function authoriseAttachRoot(
	principal: AnyPrincipal,
	cache: CacheScope,
	root: RootName
): void {
	const grants = principalGrants(principal);

	if (!isCoveredByToken(grants, 'root:attach', { cache, root })) {
		throw new InsufficientScopeError();
	}
}

/**
Requires `upload:negotiate` beside the contract's `upload:commit`, as a
publication over the commit session does. Confirming a planned skip retains
the path for the push, so it needs the same authority as publishing it.
*/
export function authorisePublication(
	principal: AnyPrincipal,
	cache: CacheScope
): void {
	const grants = principalGrants(principal);

	if (!isCoveredByToken(grants, 'upload:negotiate', { cache })) {
		throw new InsufficientScopeError();
	}
}
