import {
	contentAddressAgreement,
	isContentAddress
} from '@cupboard/nix-store/content-address';
import {
	cacheGenerationSchema,
	cacheScopeSchema,
	compressionSchema,
	graceSecondsSchema,
	narInfoGenerationSchema,
	narInfoLineSchema,
	nixSha256HashSchema,
	positiveIntSchema,
	referencesSchema,
	rootNameSchema,
	storePathBasenameSchema,
	storePathHashSchema,
	storePathSchema
} from '@cupboard/nix-store/scalars';
import { storePathHashOf } from '@cupboard/nix-store/store-path';
import { StatusCodes } from 'http-status-codes';
import { z } from 'zod';

import {
	buildInputsSchema,
	buildInputsVersionSchema,
	hasPairedBuildInputs,
	hasStorableEdges,
	pairedBuildInputsMessage,
	storableEdgesMessage
} from './build-inputs.ts';
import { countSchema } from './internal/counts.ts';
import { rootRetentionRequestSchema } from './retention.ts';
import { isoTimestampSchema } from './scalars.ts';

const isStorePathHashForPath = (value: {
	readonly storePathHash: string;
	readonly storePath: string;
}): boolean => storePathHashOf(value.storePath) === value.storePathHash;

const storePathHashMismatchMessage =
	'storePathHash does not match the hash of storePath';

// Keep the empty value: the narinfo reader and renderer read an empty `CA` as
// no content address.
const uploadContentAddressSchema = narInfoLineSchema.refine(
	(value) => value === '' || isContentAddress(value)
);

interface ContentAddressFields {
	readonly storePath: string;
	readonly references: readonly string[];
	readonly narHash: string;
	readonly ca?: string | undefined;
}

const contentAddressMismatchMessages = {
	'store-path-differs': 'ca and references do not produce storePath',
	'nar-hash-differs':
		'ca is a NAR SHA-256 address with a hash other than narHash'
} as const;

// A refinement of the field does not stop zod from running the refinements of
// the object, so this skips a `ca` that the field check has already refused.
function checkContentAddress(
	value: ContentAddressFields,
	context: z.RefinementCtx
): void {
	if (value.ca === undefined || !isContentAddress(value.ca)) {
		return;
	}

	const agreement = contentAddressAgreement({ ...value, ca: value.ca });

	if (agreement === 'agrees') {
		return;
	}

	context.addIssue({
		code: 'custom',
		message: contentAddressMismatchMessages[agreement],
		path: ['ca']
	});
}

const uploadPathNegotiationShape = {
	storePathHash: storePathHashSchema,
	storePath: storePathSchema,
	narHash: nixSha256HashSchema,
	narSize: positiveIntSchema,
	references: referencesSchema,
	// `Deriver` uses a store-path basename, as do the entries in `References`;
	// the cache's `StoreDir` supplies the directory. `CA` contains a
	// content-address specification, not a path.
	deriver: storePathBasenameSchema.optional(),
	ca: uploadContentAddressSchema.optional(),
	buildInputs: buildInputsSchema.optional(),
	buildInputsVersion: buildInputsVersionSchema.optional()
};

const uploadBlobMetadataShape = {
	fileHash: nixSha256HashSchema,
	fileSize: positiveIntSchema,
	compression: compressionSchema
};

// Nix accepts a narinfo without a trusted signature when its `CA` produces its
// store path, and refuses the NAR if it does not match the address. Each new
// upload must therefore agree with its `ca`. The stored-row schemas below do
// not apply these checks.
export const uploadPathNegotiationSchema = z
	.strictObject(uploadPathNegotiationShape)
	.refine(isStorePathHashForPath, storePathHashMismatchMessage)
	.refine(hasPairedBuildInputs, pairedBuildInputsMessage)
	.refine(hasStorableEdges, storableEdgesMessage)
	.superRefine(checkContentAddress);
export type UploadPathNegotiation = z.output<
	typeof uploadPathNegotiationSchema
>;

export const uploadBlobMetadataSchema = z.strictObject(uploadBlobMetadataShape);
export type UploadBlobMetadata = z.output<typeof uploadBlobMetadataSchema>;

export const uploadPathMetadataSchema = z
	.strictObject({
		...uploadPathNegotiationShape,
		...uploadBlobMetadataShape
	})
	.refine(isStorePathHashForPath, storePathHashMismatchMessage)
	.refine(hasPairedBuildInputs, pairedBuildInputsMessage)
	.refine(hasStorableEdges, storableEdgesMessage)
	.superRefine(checkContentAddress);
export type UploadPathMetadata = z.output<typeof uploadPathMetadataSchema>;

// The server parses the metadata of an upload row with these schemas. A row
// can have been written before `ca` had to be a content address that agrees
// with the path, so they check `ca` as a narinfo line only. A stricter check
// would make every later read of such a row fail.
const storedUploadPathNegotiationShape = {
	...uploadPathNegotiationShape,
	ca: narInfoLineSchema.optional()
};

export const storedUploadPathNegotiationSchema = z
	.strictObject(storedUploadPathNegotiationShape)
	.refine(isStorePathHashForPath, storePathHashMismatchMessage)
	.refine(hasPairedBuildInputs, pairedBuildInputsMessage)
	.refine(hasStorableEdges, storableEdgesMessage);

export const storedUploadPathMetadataSchema = z
	.strictObject({
		...storedUploadPathNegotiationShape,
		...uploadBlobMetadataShape
	})
	.refine(isStorePathHashForPath, storePathHashMismatchMessage)
	.refine(hasPairedBuildInputs, pairedBuildInputsMessage)
	.refine(hasStorableEdges, storableEdgesMessage);

const referencePublicationEntrySchema = z.strictObject({
	storePath: storePathSchema,
	kind: z.enum(['target', 'intermediate']),
	source: z.string(),
	narinfo: z.string()
});

export const referencePublicationManifestSchema = z.strictObject({
	version: z.literal(1),
	paths: z
		.array(referencePublicationEntrySchema)
		.refine(
			(paths) =>
				new Set(paths.map((entry) => entry.storePath)).size === paths.length,
			'Each store path must appear once in the reference manifest'
		)
});
export type ReferencePublicationManifestInput = z.input<
	typeof referencePublicationManifestSchema
>;

// An identifier signed by the server when it issues upload credentials. The
// identifier scopes staging objects to `staging/<pushId>/`, so one credential
// can cover every upload in the push. The restricted format prevents the
// identifier from escaping that prefix. The schema validates only the format;
// the server separately verifies the signature.
export const pushIdSchema = z
	.string()
	.regex(
		/^[A-Za-z0-9-]{1,128}$/,
		'pushId must contain 1 to 128 ASCII letters, digits, or hyphens'
	)
	.brand('PushId');
export type PushId = z.infer<typeof pushIdSchema>;

export const uploadIdSchema = z.string().brand('UploadId');
export type UploadId = z.infer<typeof uploadIdSchema>;

export const sessionIdSchema = z.string().brand('SessionId');
export type SessionId = z.infer<typeof sessionIdSchema>;

// The server closes a commit connection with 1008 (policy violation)
// when the access token from its upgrade expires. The client checks both
// values to distinguish an expired token from any other 1008 close.
export const commitAuthenticationExpiredCloseCode = 1008;
export const commitAuthenticationExpiredCloseReason = 'access token expired';

export const r2CredentialSchema = z.strictObject({
	accessKeyId: z.string(),
	secretAccessKey: z.string(),
	sessionToken: z.string(),
	endpoint: z.string(),
	bucket: z.string(),
	expiresAt: isoTimestampSchema
});
export type R2Credential = z.output<typeof r2CredentialSchema>;
export type R2CredentialInput = z.input<typeof r2CredentialSchema>;

// The CLI passes these temporary credentials to a standard S3 client and
// uploads directly to the push's staging prefix in R2. The signed push id names
// that prefix, and no blob bytes pass through the Worker.
export const pushCredentialSchema = z.strictObject({
	pushId: pushIdSchema,
	...r2CredentialSchema.shape
});
export type PushCredential = z.output<typeof pushCredentialSchema>;
export type PushCredentialInput = z.input<typeof pushCredentialSchema>;

// Negotiation and preview each accept at most 100,000 store paths. Confirmation
// uses the lower 1,000-hash limit below.
export const uploadNegotiateMaxPaths = 100_000;

export const uploadRequestLimitErrorCode = 'UPLOAD_REQUEST_LIMIT_EXCEEDED';
export const uploadRequestLimitErrorDataSchema = z.strictObject({
	maxPaths: z.number().int().nonnegative()
});
export const uploadRequestMaxPathsHeader = 'x-cupboard-upload-max-paths';

// The most bytes in the body of one negotiation, preview or plan request that
// accepts `build-inputs-v1`. Other requests keep the earlier limits.
// Build inputs can make one path's metadata about 1.5 MB, so a client pages
// these requests by size as well as by count, and keeps each `publish-batch`
// message within `publicationMaxFrameBytes`. The Worker reads a negotiation or
// preview body whole and parses it, and while it parses, the body, its text,
// the parsed JSON and the validated request each take up to about this much.
// The limit assumes that few such requests run at once in one isolate, which
// has 128 MB of memory; nothing enforces that, so several concurrent requests
// at the limit can exhaust it.
export const uploadRequestMaxBodyBytes = 8 * 1024 * 1024;

// The most paths that the Worker advertises in `x-cupboard-upload-max-paths`
// for a negotiation or preview request that accepts `build-inputs-v1`: as many
// as fit in `uploadRequestMaxBodyBytes` at 4 KiB a path, after 4 KiB for the
// push ID, a run root and the JSON around them. The fixed fields of an entry
// take about 250 bytes, which leaves room for about 60 references of
// 60-character basenames. A client whose entries are larger pages by size.
export const buildInputsUploadMaxPaths = Math.floor(
	(uploadRequestMaxBodyBytes - 4096) / 4096
);

// The most paths that one `uploads.plan` request may contain, which the server
// advertises on plan responses. CLIs up to v0.0.52 send plan pages of 100
// paths and cannot send a smaller page after a refusal, so the limit stays at
// 100 whatever the other page sizes become. A server test runs a full page of
// distinct NARs under the Free plan's slice.
export const uploadPlanMaxPaths = 100;

export const uploadRequestTooLargeErrorCode = 'UPLOAD_REQUEST_TOO_LARGE';
export const uploadRequestTooLargeErrorDataSchema = z.strictObject({
	maxBytes: countSchema
});

// A request contains build inputs but did not accept `build-inputs-v1` in
// `x-cupboard-accept-capabilities`. Only a request that accepts the capability
// gets the body limit and the paging by size that build inputs need.
export const buildInputsCapabilityRequiredErrorCode =
	'BUILD_INPUTS_CAPABILITY_REQUIRED';

// A push request is refused with this code when a cache with the push's
// cache name was removed after the push started. The push must not create the
// cache again, so the client stops the push.
export const cacheRemovedErrorCode = 'CACHE_REMOVED';
export const cacheRemovedErrorDataSchema = z.strictObject({
	cache: cacheScopeSchema
});

// `retainUntil` reports the durable deadline after a path was confirmed.
// `graceSeconds` reports the configured grace when no deadline was written,
// including zero seconds. An empty object means grace was not configured.
export const uploadGraceFactSchema = z
	.strictObject({
		retainUntil: z.string().optional(),
		graceSeconds: graceSecondsSchema.optional()
	})
	.refine(
		(fact) => fact.retainUntil === undefined || fact.graceSeconds === undefined,
		{
			error: 'Set either retainUntil or graceSeconds, not both'
		}
	);
export type UploadGraceFact = z.output<typeof uploadGraceFactSchema>;

// Commit frames carry no root. Negotiation binds this root alongside the push
// id, and the commit socket applies it to every path in the push.
export const uploadAttachRootSchema = z.strictObject({
	name: rootNameSchema,
	retention: rootRetentionRequestSchema.default({ kind: 'inherit' })
});
export type UploadAttachRoot = z.output<typeof uploadAttachRootSchema>;

export const uploadNegotiateRequestSchema = z.strictObject({
	pushId: pushIdSchema,
	attachRoot: uploadAttachRootSchema.optional(),
	paths: z.array(uploadPathNegotiationSchema).max(uploadNegotiateMaxPaths)
});
export type UploadNegotiateRequest = z.output<
	typeof uploadNegotiateRequestSchema
>;

export const uploadSkipDecisionSchema = z.strictObject({
	action: z.literal('skip'),
	storePathHash: storePathHashSchema,
	narHash: nixSha256HashSchema,
	grace: uploadGraceFactSchema.optional()
});
export type UploadSkipDecision = z.output<typeof uploadSkipDecisionSchema>;

export const uploadCommitDecisionSchema = z.strictObject({
	action: z.literal('commit'),
	storePathHash: storePathHashSchema,
	narHash: nixSha256HashSchema,
	uploadId: uploadIdSchema,
	grace: uploadGraceFactSchema.optional()
});
export type UploadCommitDecision = z.output<typeof uploadCommitDecisionSchema>;

export const uploadActionDecisionSchema = z.strictObject({
	action: z.literal('upload'),
	storePathHash: storePathHashSchema,
	narHash: nixSha256HashSchema,
	uploadId: uploadIdSchema,
	r2Key: z.string(),
	expiresAt: isoTimestampSchema,
	grace: uploadGraceFactSchema.optional()
});
export type UploadActionDecision = z.output<typeof uploadActionDecisionSchema>;

export const uploadDecisionSchema = z.discriminatedUnion('action', [
	uploadSkipDecisionSchema,
	uploadCommitDecisionSchema,
	uploadActionDecisionSchema
]);
export type UploadDecision = z.output<typeof uploadDecisionSchema>;

export const uploadNegotiateResponseSchema = z.strictObject({
	uploads: z.array(uploadDecisionSchema)
});
export type UploadNegotiateResponse = z.output<
	typeof uploadNegotiateResponseSchema
>;

// A preview creates no upload credentials, so it has no signed `pushId`. The
// cache-scoped bearer grant and ownership check prevent the response from
// disclosing another tenant's blobs. Preview therefore needs no separate proof
// of a live push.
export const uploadPreviewRequestSchema = z.strictObject({
	paths: z.array(uploadPathNegotiationSchema).max(uploadNegotiateMaxPaths)
});
export type UploadPreviewRequest = z.output<typeof uploadPreviewRequestSchema>;

// A preview decision reports the action that negotiation would plan. It omits
// `uploadId`, `r2Key`, and `expiresAt` because preview creates no staging object.
// `grace` is present when the request accepts upload grace facts. Without that
// capability, decisions retain their legacy shape.
export const uploadPreviewDecisionSchema = z.strictObject({
	action: z.enum(['skip', 'commit', 'upload']),
	storePathHash: storePathHashSchema,
	narHash: nixSha256HashSchema,
	grace: uploadGraceFactSchema.optional()
});
export type UploadPreviewDecision = z.output<
	typeof uploadPreviewDecisionSchema
>;

export const uploadPreviewResponseSchema = z.strictObject({
	uploads: z.array(uploadPreviewDecisionSchema)
});
export type UploadPreviewResponse = z.output<
	typeof uploadPreviewResponseSchema
>;

// Confirmation accepts at most 1,000 store-path hashes. The server deduplicates
// its storage work and returns one result for each entry that it answers. The
// CLI splits larger closures into sequential requests.
export const uploadConfirmMaxPaths = 1000;

// The most binding calls that the server makes to repair one path's narinfo
// object: the blob-state read, a second read when the row's signatures changed,
// the write, the fence's blob-state read, reference read, third read and
// rewrite, and the head that checks the result. The server budgets each repair
// at this cost, and both confirmation limits below allow for it.
export const narInfoRepairSubrequests = 8;

// The most binding calls that checking one path's servability makes before any
// repair: a head of its narinfo object and a head of its NAR.
const narInfoProbeSubrequests = 2;

// The D1 calls that checking one group of paths makes: one batch for the
// committed edges and one for the NAR incarnations.
const narInfoProbeD1Subrequests = 2;

// The most binding calls that checking one path's servability on its own can
// make: the group's D1 calls, the path's two heads and a narinfo repair.
export const narInfoAvailabilitySubrequests =
	narInfoProbeD1Subrequests +
	narInfoProbeSubrequests +
	narInfoRepairSubrequests;

// The calls that the server sets aside after a mutation for its maintenance
// reconcile. Reconciliation can make one D1 call before an error, and the
// fallback invalidation makes another.
export const trailingEligibilitySubrequests = 2;

// The D1 call that reads the confirmed paths' blob states after the probe.
export const uploadConfirmBlobStateSubrequests = 1;

/**
The number of paths in the next group of a confirmation's probe when
`available` calls remain. The group's D1 calls come first, and the rest of the
calls cover each path at its worst case of two heads and a narinfo repair.
*/
export function narInfoProbeGroupSize(available: number): number {
	return Math.max(
		0,
		Math.floor(
			(available - narInfoProbeD1Subrequests) /
				(narInfoProbeSubrequests + narInfoRepairSubrequests)
		)
	);
}

/**
The most paths that one confirmation probes within `subrequests` binding
calls when no path needs a narinfo repair, up to `uploadConfirmMaxPaths`. Like
the server, it sizes each group of the probe with `narInfoProbeGroupSize`. It
counts the D1 calls of every group and two heads for each path. The server
advertises this limit for the dispatch's whole slice. The Free plan's
allowance, less its reserve, fits 425 paths. Repairs shorten the answer.
*/
export function uploadConfirmMaxPathsFor(subrequests: number): number {
	let available =
		subrequests -
		uploadConfirmBlobStateSubrequests -
		trailingEligibilitySubrequests;
	let paths = 0;

	while (paths < uploadConfirmMaxPaths) {
		const group = narInfoProbeGroupSize(available);
		if (group === 0) {
			break;
		}

		paths += group;
		available -= narInfoProbeD1Subrequests + group * narInfoProbeSubrequests;
	}

	return Math.min(paths, uploadConfirmMaxPaths);
}

export const uploadConfirmRequestSchema = z.strictObject({
	storePathHashes: z.array(storePathHashSchema).max(uploadConfirmMaxPaths)
});
export type UploadConfirmRequest = z.output<typeof uploadConfirmRequestSchema>;

// `confirmed` is false unless the committed reference, canonical NAR and
// current narinfo identity all pass their checks. The server does not extend a
// grace deadline when confirmation fails, so `grace` is absent in that case.
export const uploadConfirmedPathSchema = z.strictObject({
	storePathHash: storePathHashSchema,
	confirmed: z.boolean(),
	grace: uploadGraceFactSchema.optional()
});
export type UploadConfirmedPath = z.output<typeof uploadConfirmedPathSchema>;

// The entries answer a prefix of the request, in request order. The server
// stops early when its subrequests cannot cover the rest of the request, and
// the client sends the remaining hashes in another request.
export const uploadConfirmResponseSchema = z.strictObject({
	paths: z.array(uploadConfirmedPathSchema)
});
export type UploadConfirmResponse = z.output<
	typeof uploadConfirmResponseSchema
>;

export const uploadConfirmPresentMaxPaths = 200;

// Without repairs, the confirmation itself makes at most three D1 calls. After
// a confirmation that wrote rows or failed, the maintenance reconcile makes up
// to `trailingEligibilitySubrequests` more. Each path costs
// `narInfoProbeSubrequests` R2 heads, and repairing its narinfo object costs up
// to `narInfoRepairSubrequests` more calls. The limit allows six calls for each
// path out of the dispatch's whole slice. The server repairs only the paths
// that its remaining subrequests can afford, so calls made before the
// confirmation, such as a cold start's initialisation, reduce the repairs and
// leave the limit unchanged.
const uploadConfirmPresentFixedSubrequests = 3;
const uploadConfirmPresentSubrequestsPerPath = 6;

/**
The most paths that one confirmation can probe within `subrequests` binding
calls, up to `uploadConfirmPresentMaxPaths`. The Free plan's allowance, less
its reserve, fits 149 paths.
*/
export function uploadConfirmPresentMaxPathsFor(subrequests: number): number {
	return Math.max(
		0,
		Math.min(
			uploadConfirmPresentMaxPaths,
			Math.floor(
				(subrequests - uploadConfirmPresentFixedSubrequests) /
					uploadConfirmPresentSubrequestsPerPath
			)
		)
	);
}

const hasUniqueStorePathHashes = (
	paths: readonly { readonly storePathHash: string }[]
): boolean =>
	new Set(paths.map((path) => path.storePathHash)).size === paths.length;

export const uploadConfirmPresentRequestSchema = z.strictObject({
	cacheGeneration: cacheGenerationSchema,
	attachRoot: uploadAttachRootSchema.optional(),
	paths: z
		.array(
			z
				.strictObject({
					storePathHash: storePathHashSchema,
					storePath: storePathSchema,
					narHash: nixSha256HashSchema
				})
				.refine(isStorePathHashForPath, storePathHashMismatchMessage)
		)
		.min(1)
		.max(uploadConfirmPresentMaxPaths)
		.refine(
			hasUniqueStorePathHashes,
			'Each store-path hash must appear once in a confirmation'
		)
});
export type UploadConfirmPresentRequest = z.output<
	typeof uploadConfirmPresentRequestSchema
>;

// `confirmed` and `diverged` paths are served. The confirmation extended
// their grace when the cache has grace, and attached them to the run root when
// the request has one. A diverged path is served with the cache's NAR hash,
// which differs from the declared one. `missing` means that the server did not
// confirm the path, and the client publishes it. That covers a path without a
// servable row for the declared store path, a path whose narinfo object needs a
// repair that the request's subrequests cannot afford, and a path whose row
// changed after the servability check.
export const uploadConfirmPresentPathSchema = z.discriminatedUnion('status', [
	z.strictObject({
		storePathHash: storePathHashSchema,
		status: z.enum(['confirmed', 'diverged']),
		generation: narInfoGenerationSchema,
		narHash: nixSha256HashSchema,
		grace: uploadGraceFactSchema
	}),
	z.strictObject({
		storePathHash: storePathHashSchema,
		status: z.literal('missing')
	})
]);
export type UploadConfirmPresentPath = z.output<
	typeof uploadConfirmPresentPathSchema
>;

// One entry for each requested path, in request order.
export const uploadConfirmPresentResponseSchema = z.strictObject({
	paths: z.array(uploadConfirmPresentPathSchema)
});
export type UploadConfirmPresentResponse = z.output<
	typeof uploadConfirmPresentResponseSchema
>;

export const commitResponseSchema = z.strictObject({
	storePathHash: storePathHashSchema,
	narHash: nixSha256HashSchema,
	status: z.enum(['committed', 'already-present', 'pending'])
});
export type CommitResponse = z.output<typeof commitResponseSchema>;

// The status of a deferred upload. `servable` means verification committed the
// upload. `pending` means verification is still running. `mismatch` and
// `over-quota` are terminal failures. `absent` means the observation window
// expired or another upload of the same path completed first.
export const uploadStatusSchema = z.enum([
	'servable',
	'pending',
	'mismatch',
	'over-quota',
	'absent'
]);
export const uploadStatusResponseSchema = z.strictObject({
	status: uploadStatusSchema
});
export type UploadStatusResponse = z.output<typeof uploadStatusResponseSchema>;
export type UploadStatusResponseInput = z.input<
	typeof uploadStatusResponseSchema
>;

// One WebSocket handles all commits for a push. Upload-specific requests and
// responses identify their upload. The `request-credit` operation and the
// `credit` and `queued` frames apply to the connection. An `unsupported` frame
// identifies an unrecognised operation. None of these connection-level frames
// carries an upload id.
const uploadIdsSchema = z.array(uploadIdSchema);

// A client sends `commit-batch` only when the server lists it in the 101
// response. A server that does not list the operation would close the socket if
// it could not parse the request, so the client falls back to individual
// `commit` operations.
export const commitCapabilitiesHeader = 'x-cupboard-commit-capabilities';

export const uploadCapabilitiesHeader = 'x-cupboard-upload-capabilities';

// Upload negotiation and the commit session share this request header for
// optional protocol semantics the client understands.
export const acceptCapabilitiesHeader = 'x-cupboard-accept-capabilities';

export const commitAcceptCapabilitiesHeader = acceptCapabilitiesHeader;

// A client advertises this capability to receive grace facts in negotiation
// decisions and in later commit frames for the same pending uploads.
export const uploadGraceFactsCapability = 'upload-grace-facts';
export const uploadCapabilitiesValue = uploadGraceFactsCapability;

// Clients look up the bare `commit-batch` name in the parsed capability map.
// The server advertises the parameterised form below.
export const commitBatchCapability = 'commit-batch';

// This constant is encoded in the capability token the server
// advertises on every 101. Any change to this value, or to the shape of a
// known op's schema, needs a new capability token so older servers (which close
// on schema violations) and newer clients can coexist safely.
export const commitBatchMaxEntries = 100;

// The attribute both tokens below carry once the server accepts the optional
// `retention` marker on a `commitBatchEntrySchema` entry (see that schema's
// compatibility note). A client checks for this attribute before ever setting the
// marker, so a server that predates it never receives the unknown field that
// its strict schema would reject.
export const retentionMarkerAttribute = 'retention';
export const retentionMarkerAttributeValue = '1';

// The server includes this attribute in both tokens below to show that it
// accepts the optional `blob` declaration on a `commitBatchEntrySchema` entry.
// A client must send the declaration only to a server that advertises this
// attribute, because an older server's strict schema rejects the field.
export const blobDeclarationAttribute = 'blob';
export const blobDeclarationAttributeValue = '1';

const commitEntryAttributes = `${retentionMarkerAttribute}=${retentionMarkerAttributeValue};${blobDeclarationAttribute}=${blobDeclarationAttributeValue}`;

// The parameterised capability token the server includes in the 101 header.
// Carries the entry cap so a client receiving it knows the maximum batch size
// this server accepts without needing a separate negotiation round-trip, and
// the retention-marker and blob-declaration attributes so it knows which
// optional entry fields the schema accepts. Build from the shared constants;
// never hand-code the string.
export const commitBatchCapabilityToken = `${commitBatchCapability};max=${String(commitBatchMaxEntries)};${commitEntryAttributes}`;

// The capability name for `subscribe-identity`. A client looks this up in the
// parsed capability map; the server advertises it so a capable client replays
// acked ids through the identity-carrying op, which resolves a gone row by the
// path's committed narinfo.
//
// The op's entry schema reuses `commitBatchEntrySchema` and is bounded
// by `commitBatchMaxEntries`. Any change to that shape or bound needs a new
// capability token.
export const subscribeIdentityCapability = 'subscribe-identity';

// The capability token the server includes in the 101 header alongside the
// commit-batch token. The entry shape and bound are shared with `commit-batch`
// and are already encoded in that token. The entry attributes are repeated
// here because a client can send `subscribe-identity` without ever sending
// `commit-batch`.
export const subscribeIdentityCapabilityToken = `${subscribeIdentityCapability};${commitEntryAttributes}`;

// The capability for `renew-uploads`. A client sends the op only when the server
// advertises this token. The op extends the expiry of uploads whose bytes are
// still being sent, and the server answers it with one `renewed` frame. Any
// change to the op or frame shape needs a new capability token.
export const uploadRenewalCapability = 'renew-uploads';

// The capability name for credit-based admission. A client looks this up in the
// parsed capability map; the server advertises it with the connection's opening
// grant as an attribute. Advertised, it tells the client that this server bounds
// the session by granted credit rather than by a client-side window: the client
// may send `request-credit`, and every entry it sends must be covered by credit
// it holds.
//
// This token covers the `request-credit` op and the `credit` and
// `queued` frames. Any change to their shapes needs a new capability token.
export const commitCreditCapability = 'commit-credit';

export const commitCreditGrantAttribute = 'grant';

// The credit token for one connection. Unlike the tokens above it varies from
// one 101 to the next, since the opening grant depends on how much of the
// tenant's budget is free when the upgrade arrives.
export function commitCreditCapabilityToken(openingGrant: number): string {
	return `${commitCreditCapability};${commitCreditGrantAttribute}=${String(openingGrant)}`;
}

export const publicationCapability = 'publication-v1';

// A client accepts this token on the credential request when it can call
// `uploads.confirmPresent`. The server echoes it beside `publication-v1`, and
// the client confirms planned skips only when both tokens are echoed.
export const confirmPresentCapability = 'confirm-present-v1';

// A client accepts this token on the credential request when it sends the
// push's ID with the root writes of the push. Older servers reject a root write
// with a field that they do not know, so the client sends the push ID only when
// the server echoes this token.
export const pushRootWritesCapability = 'push-root-writes';

// A client accepts this token when it parses the publication refusal reasons
// `resend`, `declaration-changed` and `parameters-changed`. Clients that accept
// only `publication-v1` fail the whole session on a reason that they do not
// know, so the server sends these reasons only to a client that accepts this
// token. A client that accepts this token fails only the refused entry when it
// does not know the reason, so the server can send it a later reason without
// another token.
export const publicationRefusalReasonsCapability =
	'publication-refusal-reasons';

// A client accepts this token when it treats a `verdict` frame with the reason
// `cache-removed` as a final failure of the upload. Older clients parse frames
// strictly and fail the whole session on a frame with a field that they do not
// know, so the server sends the reason only to a client that accepts this
// token.
export const cacheRemovedVerdictCapability = 'cache-removed-verdict';

// A client accepts this token when it handles a `verdict` frame with the status
// `already-present` and a `narHash`. The server sends that frame for an
// upload whose path another upload published first, and `narHash` is the NAR
// hash of the copy that the cache keeps. Older clients fail the whole session
// on a frame that they cannot parse, so the server sends any other client the
// `absent` verdict.
export const concededVerdictCapability = 'conceded-verdict';

// A client accepts this token when it waits for `retryAfterSeconds` before it
// retries an entry refused by an `error` frame or by a `publication-refused`
// frame with reason `temporary-failure`. Older clients fail the whole session
// on a frame with a field that they do not know, so the server includes the
// field only for a client that accepts this token.
export const refusalRetryAfterCapability = 'refusal-retry-after';

export const commitCapabilitiesValue = `${commitBatchCapabilityToken},${subscribeIdentityCapabilityToken},${uploadRenewalCapability},${publicationCapability}`;

export function commitCapabilitiesValueWithCredit(
	openingGrant: number
): string {
	return `${commitCapabilitiesValue},${commitCreditCapabilityToken(openingGrant)}`;
}

export const commitBlobDeclarationSchema = z.strictObject({
	fileHash: uploadBlobMetadataShape.fileHash,
	fileSize: uploadBlobMetadataShape.fileSize
});
export type CommitBlobDeclaration = z.output<
	typeof commitBlobDeclarationSchema
>;

export const publicationMaxFrameBytes = 4 * 1024 * 1024;
export const publicationIdSchema = uploadIdSchema.refine((value) =>
	/^[0-9a-f]{64}$/u.test(value)
);
export const publicationResultSchema = z.strictObject({
	generation: narInfoGenerationSchema,
	storePathHash: storePathHashSchema,
	narHash: nixSha256HashSchema
});
export const uploadPlanRequestSchema = uploadNegotiateRequestSchema;
export const publicationEntrySchema = z.strictObject({
	operationId: publicationIdSchema,
	cacheGeneration: cacheGenerationSchema,
	metadata: uploadPathNegotiationSchema,
	attachRoot: uploadAttachRootSchema.optional(),
	blob: commitBlobDeclarationSchema.optional()
});
export type PublicationEntry = z.output<typeof publicationEntrySchema>;
const uploadPlanDecisionSchema = z.strictObject({
	action: z.enum(['skip', 'commit', 'upload']),
	storePathHash: storePathHashSchema,
	narHash: nixSha256HashSchema,
	operationId: publicationIdSchema,
	r2Key: z.string()
});
export const uploadPlanResponseSchema = z.strictObject({
	cacheGeneration: cacheGenerationSchema,
	pushExpiresAt: isoTimestampSchema,
	uploads: z.array(uploadPlanDecisionSchema)
});
export type UploadPlanResponse = z.output<typeof uploadPlanResponseSchema>;

// Entries for `commit-batch` and `subscribe-identity` include the upload and the
// path identity from negotiation. A reconnect can therefore resend an entry
// whose reply was lost. If the pending row has gone, the server can compare the
// identity with the committed narinfo and return `already-present`; a bare id
// could only fail as unknown. When the server advertised the retention marker,
// `retention` also records that this upload accepted grace facts. The
// `already-present` response can then include the path's durable grace fact.
// When the server advertised the blob-declaration attribute, `blob` gives the
// SHA-256 and byte length of the compressed object that the client uploaded.
// The server stores the first declaration for an upload and refuses a
// different one. A `subscribe-identity` entry may repeat the declaration, but
// the server ignores it there.
//
// Any change to this schema's shape or the `commitBatchMaxEntries`
// bound is a breaking change that requires a new capability token for each op
// that uses it.
export const commitBatchEntrySchema = z.strictObject({
	uploadId: uploadIdSchema,
	storePathHash: storePathHashSchema,
	narHash: nixSha256HashSchema,
	retention: z.literal(true).optional(),
	blob: commitBlobDeclarationSchema.optional()
});
export type CommitBatchEntry = z.output<typeof commitBatchEntrySchema>;

export const commitSessionRequestSchema = z.discriminatedUnion('op', [
	z.strictObject({
		op: z.literal('publish-batch'),
		pushId: pushIdSchema,
		entries: z.array(publicationEntrySchema).min(1).max(commitBatchMaxEntries)
	}),
	z.strictObject({
		op: z.literal('subscribe-publication'),
		pushId: pushIdSchema,
		entries: z.array(publicationEntrySchema).min(1).max(commitBatchMaxEntries)
	}),
	z.strictObject({ op: z.literal('commit'), uploadId: uploadIdSchema }),
	z.strictObject({
		op: z.literal('commit-batch'),
		commits: z.array(commitBatchEntrySchema).min(1).max(commitBatchMaxEntries)
	}),
	z.strictObject({
		op: z.literal('subscribe'),
		uploadIds: uploadIdsSchema
	}),
	// Entries reuse `commitBatchEntrySchema` and are bounded by
	// `commitBatchMaxEntries`; the server advertises `subscribe-identity` only
	// when it handles this op, so an older server never receives it.
	z.strictObject({
		op: z.literal('subscribe-identity'),
		entries: z.array(commitBatchEntrySchema).min(1).max(commitBatchMaxEntries)
	}),
	// A client reports how many entries it has queued but cannot send without
	// more credit. Each report replaces the previous count, so updates do not
	// accumulate stale demand. Clients send this only after the server advertises
	// `commit-credit`.
	z.strictObject({
		op: z.literal('request-credit'),
		entries: positiveIntSchema
	}),
	// Every upload in `uploadIds` must belong to the push that `pushId`
	// identifies.
	// Clients send this op only after the server advertises `renew-uploads`.
	z.strictObject({
		op: z.literal('renew-uploads'),
		pushId: pushIdSchema,
		uploadIds: z.array(uploadIdSchema).min(1).max(commitBatchMaxEntries)
	})
]);
export type CommitSessionRequest = z.output<typeof commitSessionRequestSchema>;
export type CommitSessionRequestInput = z.input<
	typeof commitSessionRequestSchema
>;

// The status of an `error` frame, or of a `temporary-failure` refusal, for an
// entry that could not finish because its message's invocation ran out of
// calls. Each message runs in its own invocation, so the client sends the
// entry again at the front of its next message, where it runs first. An entry
// that was already first in the refused message is retried like any other 429,
// after back-off and at most three times. Clients up to v0.0.52 retry every
// such entry that way.
export const commitEntryResendStatus: number = StatusCodes.TOO_MANY_REQUESTS;

const commitSessionEventFrameSchema = z.discriminatedUnion('ev', [
	z.strictObject({
		ev: z.literal('publication-accepted'),
		uploadId: publicationIdSchema
	}),
	z.strictObject({
		ev: z.literal('upload-required'),
		uploadId: publicationIdSchema
	}),
	z.strictObject({
		ev: z.literal('publication-refused'),
		uploadId: publicationIdSchema,
		reason: z.enum([
			'recovery-expired',
			'push-expired',
			'generation-conflict',
			'declaration-changed',
			'parameters-changed',
			'invalid-publication',
			'forbidden',
			'resend',
			'temporary-failure'
		]),
		status: z.number().int(),
		message: z.string(),
		retryAfterSeconds: z.number().int().nonnegative().optional()
	}),
	// The optional `grace` fields below are sent only for an upload whose
	// negotiation accepted the upload-grace-facts capability. A client that did
	// not opt in receives exactly the legacy shapes.
	z.strictObject({
		ev: z.literal('settled'),
		uploadId: uploadIdSchema,
		response: commitResponseSchema,
		grace: uploadGraceFactSchema.optional()
	}),
	z.strictObject({
		ev: z.literal('deferred'),
		uploadId: uploadIdSchema,
		storePathHash: storePathHashSchema,
		narHash: nixSha256HashSchema,
		grace: uploadGraceFactSchema.optional()
	}),
	z.strictObject({
		ev: z.literal('verdict'),
		uploadId: uploadIdSchema,
		status: uploadStatusSchema,
		grace: uploadGraceFactSchema.optional()
	}),
	z.strictObject({
		ev: z.literal('error'),
		uploadId: uploadIdSchema,
		status: z.number().int(),
		message: z.string(),
		retryAfterSeconds: z.number().int().nonnegative().optional()
	}),
	// Answers a well-formed op this server does not know, naming it, so a newer
	// client degrades one message at a time, whereas a close would drop the whole
	// session. Only ever sent in reply to such an op, which a client of this
	// version or older never sends, so no deployed client meets a frame it cannot
	// parse.
	z.strictObject({
		ev: z.literal('unsupported'),
		op: z.string()
	}),
	// Grants the session credit for `grant` further entries. The server pushes
	// this frame both in answer to `request-credit` and unprompted, whenever
	// another session's entry releases credit the tenant can pass on. A grant of
	// zero is never sent; `queued` answers a request the server can grant nothing
	// against.
	z.strictObject({
		ev: z.literal('credit'),
		grant: positiveIntSchema
	}),
	// Answers a `request-credit` the tenant's budget cannot cover yet. `ahead`
	// counts the sessions before this one in the server's rotation at the moment
	// the frame was built. It is diagnostic only, for logs and for a timeout
	// error's cause: the rotation moves on as soon as any entry settles, so a
	// client must never render it as a queue position or an estimated wait.
	z.strictObject({
		ev: z.literal('queued'),
		ahead: countSchema
	}),
	// Answers `renew-uploads`. `refused` lists the uploads that the server did
	// not extend: an unknown upload, one from another cache or push, one whose
	// commit has started, an expired one, or one at its renewal limit. If
	// `pushId` does not verify, every upload is refused. A refusal does not end
	// the session.
	z.strictObject({
		ev: z.literal('renewed'),
		renewed: uploadIdsSchema,
		refused: uploadIdsSchema
	})
]);

// The `absent` verdict for an upload whose cache was removed. The upload can
// no longer be committed under the cache's name. Only a session that accepted
// `cache-removed-verdict` receives this frame, and a later reason needs a new
// capability token, because a client fails the session on a frame that it
// cannot parse.
const cacheRemovedVerdictSchema = z.strictObject({
	ev: z.literal('verdict'),
	uploadId: uploadIdSchema,
	status: z.literal('absent'),
	reason: z.literal('cache-removed'),
	grace: uploadGraceFactSchema.optional()
});

// The verdict for an upload whose path another upload published first. The
// cache keeps the other upload's copy, whose NAR hash is `narHash`, and applies
// this upload's retention to it. Only a session that accepted
// `conceded-verdict` receives this frame.
const concededVerdictSchema = z.strictObject({
	ev: z.literal('verdict'),
	uploadId: uploadIdSchema,
	status: z.literal('already-present'),
	narHash: nixSha256HashSchema,
	grace: uploadGraceFactSchema.optional()
});

export const commitSessionFrameSchema = z.union([
	commitSessionEventFrameSchema,
	cacheRemovedVerdictSchema,
	concededVerdictSchema
]);
export type CommitSessionFrame = z.output<typeof commitSessionFrameSchema>;
export type CommitSessionFrameInput = z.input<typeof commitSessionFrameSchema>;

export const statsResponseSchema = z.strictObject({
	storePaths: countSchema,
	narBlobs: countSchema,
	narFileSize: countSchema,
	casObjects: countSchema,
	casFileSize: countSchema,
	pendingUploads: countSchema,
	totalFileSize: countSchema
});
export type StatsResponse = z.output<typeof statsResponseSchema>;

export const usageResponseSchema = z.strictObject({
	narBlobs: countSchema,
	narFileSize: countSchema,
	casObjects: countSchema,
	casFileSize: countSchema,
	totalFileSize: countSchema,
	quotaBytes: countSchema.optional(),
	remainingQuotaBytes: countSchema.optional()
});
export type UsageResponse = z.output<typeof usageResponseSchema>;

export const pathDeletionResponseSchema = z.strictObject({
	storePathHash: storePathHashSchema,
	deleted: z.boolean(),
	narScheduledForDeletion: z.boolean()
});
export type DeletePathResponse = z.output<typeof pathDeletionResponseSchema>;

export type UploadPathNegotiationFields = z.input<
	typeof uploadPathNegotiationSchema
>;
export type UploadBlobMetadataFields = z.input<typeof uploadBlobMetadataSchema>;
export type UploadPathMetadataFields = z.input<typeof uploadPathMetadataSchema>;
export type UploadAttachRootInput = z.input<typeof uploadAttachRootSchema>;
export type UploadNegotiateRequestInput = z.input<
	typeof uploadNegotiateRequestSchema
>;
export type UploadActionDecisionInput = z.input<
	typeof uploadActionDecisionSchema
>;
export type UploadCommitDecisionInput = z.input<
	typeof uploadCommitDecisionSchema
>;
export type UploadDecisionInput = z.input<typeof uploadDecisionSchema>;
export type UploadNegotiateResponseInput = z.input<
	typeof uploadNegotiateResponseSchema
>;
export type UploadPreviewRequestInput = z.input<
	typeof uploadPreviewRequestSchema
>;
export type UploadConfirmPresentRequestInput = z.input<
	typeof uploadConfirmPresentRequestSchema
>;
export type UploadPreviewDecisionInput = z.input<
	typeof uploadPreviewDecisionSchema
>;
export type UploadPreviewResponseInput = z.input<
	typeof uploadPreviewResponseSchema
>;
export type UploadConfirmRequestInput = z.input<
	typeof uploadConfirmRequestSchema
>;
export type UploadConfirmedPathInput = z.input<
	typeof uploadConfirmedPathSchema
>;
export type UploadConfirmResponseInput = z.input<
	typeof uploadConfirmResponseSchema
>;
export type CommitResponseInput = z.input<typeof commitResponseSchema>;
export type StatsResponseInput = z.input<typeof statsResponseSchema>;
export type UsageResponseInput = z.input<typeof usageResponseSchema>;
export type DeletePathResponseInput = z.input<
	typeof pathDeletionResponseSchema
>;
