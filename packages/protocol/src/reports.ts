import {
	cacheScopeSchema,
	nixSha256HashSchema,
	sha256HexDigestSchema,
	storePathHashSchema,
	storePathSchema
} from '@cupboard/nix-store/scalars';
import { z } from 'zod';

import { countSchema } from './internal/counts.ts';
import { rootSummarySchema } from './retention.ts';
import { uploadGraceFactSchema } from './upload.ts';

// A storage check reconciles committed metadata against R2. Every check
// reports a missing NAR blob or a missing narinfo object. A deep check reads
// the blob as well, so it also reports a stored object whose checksum or size
// does not match `blob_state` (`file-hash-mismatch`), an uncompressed NAR whose
// hash or size does not match the narinfo row (`nar-hash-mismatch`,
// `nar-size-mismatch`), and a blob that could not be decoded (`undecodable`).
export const checkDiscrepancyKindSchema = z.enum([
	'missing-nar',
	'missing-narinfo-object',
	'file-hash-mismatch',
	'nar-hash-mismatch',
	'nar-size-mismatch',
	'undecodable'
]);
export type CheckDiscrepancyKind = z.infer<typeof checkDiscrepancyKindSchema>;

export const checkDiscrepancySchema = z.strictObject({
	kind: checkDiscrepancyKindSchema,
	cache: cacheScopeSchema,
	storePathHash: storePathHashSchema,
	narHash: nixSha256HashSchema
});
export type CheckDiscrepancy = z.output<typeof checkDiscrepancySchema>;

// One bounded pass of the integrity check. `cursorCache` and `cursor` identify
// the last row checked when rows remain. Pass them back to continue after that
// row. At the end of the scan, `cursorCache` is zero and `cursor` is empty.
export const checkReportSchema = z.strictObject({
	narInfosChecked: countSchema,
	narBlobsChecked: countSchema,
	cursor: z.string(),
	cursorCache: countSchema,
	discrepancies: z.array(checkDiscrepancySchema)
});
export type CheckReport = z.output<typeof checkReportSchema>;

export const sharedAccessReportSchema = z.strictObject({
	narHashes: z.array(nixSha256HashSchema),
	cursor: z.union([nixSha256HashSchema, z.literal('')])
});
export type SharedAccessReport = z.output<typeof sharedAccessReportSchema>;

// One bounded background-verification pass. The report counts scanned narinfo
// rows, reconstructed narinfo objects, and removed narinfos whose NAR is
// missing. `cursorCache` and `cursor` identify the next row when another pass
// must resume the scan.
export const verifyReportSchema = z
	.strictObject({
		scanned: countSchema,
		narInfoObjectsRestored: countSchema,
		danglingNarInfosRemoved: countSchema,
		cursor: storePathHashSchema.optional(),
		cursorCache: cacheScopeSchema.optional(),
		wrapped: z.boolean()
	})
	.refine(
		(report) =>
			(report.cursor === undefined) === (report.cursorCache === undefined),
		{ error: 'Set cursor and cursorCache together' }
	);
export type VerifyReport = z.output<typeof verifyReportSchema>;

// Checks whether R2 accepts requests signed with the tenant Worker's
// credentials. Bindings do not expose the credential values, so the Worker
// sends a signed probe request. The probe requires a tenant Durable Object; a
// deployment with no tenants reports `no-tenant`.
export const r2CredentialCheckSchema = z.discriminatedUnion('result', [
	z.strictObject({ result: z.literal('ok') }),
	z.strictObject({ result: z.literal('rejected'), status: z.number().int() }),
	z.strictObject({ result: z.literal('unconfigured') }),
	z.strictObject({ result: z.literal('no-tenant') })
]);
export type R2CredentialCheck = z.output<typeof r2CredentialCheckSchema>;

// Whether the control database answers a trivial read. The bare-host control
// surface can serve `/_version` from a previous Worker version before the new
// version's D1 binding is live, so a deploy proves readiness through this rather
// than the version probe alone.
export const controlDatabaseCheckSchema = z.discriminatedUnion('result', [
	z.strictObject({ result: z.literal('ok') }),
	z.strictObject({ result: z.literal('error') })
]);
export type ControlDatabaseCheck = z.output<typeof controlDatabaseCheckSchema>;

// The admin-gated deployment check served by the control plane. Future
// deployment diagnostics join the report as further fields.
export const controlCheckReportSchema = z.strictObject({
	db: controlDatabaseCheckSchema,
	r2: r2CredentialCheckSchema
});
export type ControlCheckReport = z.output<typeof controlCheckReportSchema>;

// The `kind` under which `cupboard push` emits its final summary result. A
// consumer uses this value to find the summary in the reporter's result file.
export const pushSummaryResultKind = 'push-summary';

// A path that failed to resolve, upload, commit or verify. The push presses on
// with the rest, so a failure is reported alongside whatever succeeded, not in
// place of it. The `resolve` stage applies when the store no longer holds a
// declared target at metadata-read time.
export const pushFailureSchema = z.strictObject({
	storePathHash: storePathHashSchema,
	storePath: storePathSchema,
	stage: z.enum(['resolve', 'upload', 'commit', 'verify']),
	reason: z.string()
});
export type PushFailure = z.output<typeof pushFailureSchema>;

// One path's publication outcome and retention result. `already-present` means
// the path was committed before this push. `committed` means a fresh upload or a
// reused blob completed. `pending` means `--no-wait` returned before background
// verification completed. `collected` means the store removed an intermediate
// before its metadata or NAR could be read. `grace` contains `retainUntil` for a
// committed path or `graceSeconds` while a pending path has no deadline. When
// grace reporting is enabled, `{}` means that the cache had no grace. The
// property is omitted for collected paths and for legacy responses that do
// not report grace facts.
export const pushSummaryPathSchema = z.strictObject({
	storePathHash: storePathHashSchema,
	storePath: storePathSchema.optional(),
	outcome: z.enum(['committed', 'already-present', 'pending', 'collected']),
	grace: uploadGraceFactSchema.optional()
});
export type PushSummaryPath = z.output<typeof pushSummaryPathSchema>;

// What the CLI compressed during a run. `narBytes` and `compressedBytes` count
// the bytes of the uploaded NARs before and after compression, and `frames`
// counts their zstd frames. `compressionMs` is the time that the uploads spent
// waiting for the NARs to be read and compressed, summed over the NARs.
// `peakRssBytes` is the process's peak resident set size when the summary was
// written. A CLI that compressed nothing, or that predates these facts, omits
// them.
export const compressionSummarySchema = z.strictObject({
	narBytes: countSchema,
	compressedBytes: countSchema,
	frames: countSchema,
	compressionMs: countSchema,
	peakRssBytes: countSchema
});
export type CompressionSummary = z.output<typeof compressionSummarySchema>;

// How the CLI sent the NARs that it uploaded during a run. A NAR that
// compressed to one part or less was sent with one request, counted in
// `singleRequestUploads`. Every other NAR was sent as a multipart upload, and
// `partsSent` counts all of their parts. A buffered part was compressed into
// memory before its request started, and a streamed part was sent as it was
// compressed. `retries` counts the requests that were sent again, and
// `recompressions` the streamed parts that were recompressed from the store
// for another attempt. `resentBytes` counts the bytes sent beyond the size of
// the stored objects: the bytes that failed attempts had already sent.
// `paddingBytes` counts the bytes of the zstd skippable frames that filled
// streamed parts whose compressed bytes ended early. A CLI that uploaded no
// NAR, or that predates these facts, omits them.
export const transferSummarySchema = z.strictObject({
	singleRequestUploads: countSchema,
	partsSent: countSchema,
	bufferedParts: countSchema,
	streamedParts: countSchema,
	retries: countSchema,
	recompressions: countSchema,
	resentBytes: countSchema,
	paddingBytes: countSchema
});
export type TransferSummary = z.output<typeof transferSummarySchema>;

// The push-summary result data a `cupboard push` emits, parsed back by the
// actions so they can read uploaded/reused/skipped counts, failures, and each
// path's retention fact without casting the reporter's untyped JSON.
export const pushSummarySchema = z.strictObject({
	uploadedPaths: countSchema,
	reusedBlobs: countSchema,
	skipped: countSchema,
	uploadedBytes: countSchema,
	failures: z.array(pushFailureSchema),
	paths: z.array(pushSummaryPathSchema),
	roots: z.array(rootSummarySchema).optional(),
	compression: compressionSummarySchema.optional(),
	transfer: transferSummarySchema.optional()
});
export type PushSummary = z.output<typeof pushSummarySchema>;

// The `kind` under which `cupboard attest attach` emits its final summary
// result. A consumer uses this value to find the summary in the reporter's
// result file.
export const attestationAttachSummaryResultKind = 'attestation-attach-summary';

// One named path's attachment outcome. `attached` means at least one bundle was
// newly attached to the path. `reused` means every requested bundle was already
// attached. `unservable` means the cache has no committed copy of the path, so
// no bundle was attached. The response includes only paths referenced by a
// bundle subject.
export const attestationAttachPathSchema = z.strictObject({
	storePathHash: storePathHashSchema,
	storePath: storePathSchema.optional(),
	outcome: z.enum(['attached', 'reused', 'unservable'])
});
export type AttestationAttachPath = z.output<
	typeof attestationAttachPathSchema
>;

export const attestationAttachSummarySchema = z.strictObject({
	attached: countSchema,
	reused: countSchema,
	unservable: countSchema,
	uploadedBytes: countSchema,
	paths: z.array(attestationAttachPathSchema)
});
export type AttestationAttachSummary = z.output<
	typeof attestationAttachSummarySchema
>;

export const attestationAttachPartialResultKind = 'attestation-attach-partial';

// An unconfirmed pair had a request without a validated attachment response;
// the server may have recorded it. An unattempted pair had no attachment request.
export const attestationAttachPartialBundleSchema = z.strictObject({
	storePathHash: storePathHashSchema,
	storePath: storePathSchema.optional(),
	digest: sha256HexDigestSchema,
	outcome: z.enum([
		'attached',
		'reused',
		'unservable',
		'unconfirmed',
		'unattempted'
	])
});

export const attestationAttachPartialSchema = z.strictObject({
	attached: countSchema,
	reused: countSchema,
	unservable: countSchema,
	unconfirmed: countSchema,
	unattempted: countSchema,
	uploadedBytes: countSchema,
	bundles: z.array(attestationAttachPartialBundleSchema)
});
export type AttestationAttachPartial = z.output<
	typeof attestationAttachPartialSchema
>;

// The `kind` under which `cupboard build-push` emits its final summary result.
// A consumer uses this value to find the summary in the reporter's result file.
export const buildSummaryResultKind = 'build-summary';

// The build-push summary records the publication mode and store, path and queue
// counts, child exit status, and paths whose publication did not complete.
// It never includes secrets, presigned URLs, or raw credentials.
//
// `streamed` published each completed output through the daemon's post-build
// hook while the build ran; `reconciled-local` built without the hook and
// published after reading the build's store.
const buildPathReferencesSchema = z.strictObject({
	storePath: storePathSchema,
	references: z.array(storePathSchema)
});

export const buildSummarySchema = z.strictObject({
	mode: z.enum(['streamed', 'reconciled-local']),
	store: z.string().min(1),
	targetPaths: countSchema,
	intermediatePaths: countSchema,
	queueDepth: countSchema,
	uploadedPaths: countSchema,
	uploadedBytes: countSchema.optional(),
	pathReferences: z.array(buildPathReferencesSchema).optional(),
	uploads: z
		.array(
			z.strictObject({ storePath: storePathSchema, uploadedBytes: countSchema })
		)
		.optional(),
	durationMs: countSchema.optional(),
	publication: pushSummarySchema.optional(),
	skipped: countSchema,
	childExitStatus: z.number().int().nonnegative(),
	unconfirmedPaths: z.array(storePathSchema),
	compression: compressionSummarySchema.optional(),
	transfer: transferSummarySchema.optional()
});
export type BuildSummary = z.output<typeof buildSummarySchema>;

// The `kind` under which `cupboard plan dependencies` emits its summary.
export const dependencyPassResultKind = 'dependency-pass';

// `unsupported` means that the server has no `dependency-status` procedure, so
// the pass changed nothing and the caller keeps build dependencies alive by
// other means. Otherwise `record` says whether the pass recorded build inputs:
// `not-requested` when the run did not ask for the grant, `refused` when the
// token service refused it, and `failed` when recording failed. The counts are:
//
// - `paths`: the paths in the graph, without the `baseServed` ones.
// - `baseServed`: the dependencies that the base cache serves, which the pass
//   leaves out. The field is absent when the run has no base cache.
// - `absentWithoutSource`: the absent paths with no reported source, other
//   than the paths that the run publishes itself.
// - `copied`: the paths copied from another cache.
// - `recorded` and `unchanged`: the record results.
// - `blocked`: the paths not recorded because a path below them was in
//   flight or not copied.
// - `attached`: the paths attached to the run root because nothing else
//   keeps them.
// - `unattached`: the paths to attach that the cache did not return or could
//   not confirm. The run root does not keep them.
// - `attachRounds`: the attach rounds after rechecking the rows that the pass
//   relied on.
export const dependencyPassSummarySchema = z.discriminatedUnion('status', [
	z.strictObject({ status: z.literal('unsupported') }),
	z.strictObject({
		status: z.literal('completed'),
		record: z.enum(['recorded', 'not-requested', 'refused', 'failed']),
		paths: countSchema,
		baseServed: countSchema.optional(),
		absentWithoutSource: countSchema,
		copied: countSchema,
		recorded: countSchema,
		unchanged: countSchema,
		blocked: countSchema,
		attached: countSchema,
		unattached: countSchema,
		attachRounds: countSchema
	})
]);
export type DependencyPassSummary = z.output<
	typeof dependencyPassSummarySchema
>;

// The `kind` under which `cupboard push` and `cupboard build-push` report the
// paths whose local copy differs from the copy that the cache already served.
// A run emits this result only when at least one path diverged. Its own
// result kind keeps the push and build summaries unchanged, so older readers
// of those summaries still accept them.
export const divergenceSummaryResultKind = 'divergence-summary';

// A path whose local NAR differs from the NAR that the cache already served
// for the same store path. The cache keeps its copy, and the run treats the
// path as published.
const divergedPathSchema = z.strictObject({
	storePath: storePathSchema,
	localNarHash: nixSha256HashSchema,
	cacheNarHash: nixSha256HashSchema
});

export const divergenceSummarySchema = z.strictObject({
	diverged: z.array(divergedPathSchema).min(1)
});
export type DivergenceSummary = z.output<typeof divergenceSummarySchema>;

export type CheckDiscrepancyInput = z.input<typeof checkDiscrepancySchema>;
export type CheckReportInput = z.input<typeof checkReportSchema>;
export type ControlCheckReportInput = z.input<typeof controlCheckReportSchema>;
export type VerifyReportInput = z.input<typeof verifyReportSchema>;
export type PushFailureInput = z.input<typeof pushFailureSchema>;
export type PushSummaryPathInput = z.input<typeof pushSummaryPathSchema>;
export type PushSummaryInput = z.input<typeof pushSummarySchema>;
export type AttestationAttachPathInput = z.input<
	typeof attestationAttachPathSchema
>;
export type AttestationAttachSummaryInput = z.input<
	typeof attestationAttachSummarySchema
>;
export type BuildSummaryInput = z.input<typeof buildSummarySchema>;
export type DivergenceSummaryInput = z.input<typeof divergenceSummarySchema>;
export type CompressionSummaryInput = z.input<typeof compressionSummarySchema>;
