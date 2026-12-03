import { tenantIdSchema } from '@cupboard/nix-store/scalars';
import {
	accessKeyIdSchema,
	type GithubWebhookKeySlot
} from '@cupboard/protocol/access-keys';
import { type IsoTimestamp, isoTimestamp } from '@cupboard/protocol/scalars';
import {
	readResponseBytes,
	RemoteBodyTooLargeError
} from '@cupboard/shared/response-body';
import { trace } from '@opentelemetry/api';
import { StatusCodes } from 'http-status-codes';
import { z } from 'zod';

import { sha256HexBytes } from '../crypto/crypto.ts';
import { GithubWebhookQueueUnavailableError } from '../errors.ts';
import { annotateActiveSpan } from '../observability/span.ts';

import { type GithubWebhookKey } from './webhook-keys.ts';
import {
	type DeliveryCorrelation,
	type GithubWebhookMessage
} from './webhook-messages.ts';
import {
	deriveGithubWebhookSecret,
	type GithubWebhookSubject
} from './webhook-secret.ts';
import {
	isGithubSignatureValid,
	signatureDigest
} from './webhook-signature.ts';

/**
The largest delivery body that the handler reads. Web Crypto's HMAC takes
the whole message, so the handler buffers the body before it can verify the
signature, and this cap bounds that unauthenticated read. GitHub's own limit
is 25 MB, but a `pull_request` payload is tens of kilobytes, and only its
title and description can be large.
*/
export const githubWebhookBodyMaxBytes = 1_048_576;

const secretVersionSchema = z
	.string()
	.regex(/^[1-9][0-9]{0,8}$/u)
	.transform(Number);

/**
Parses the path parameters of a delivery's URL: the tenant, the hook's
webhook key and the key's secret version. Returns undefined when a
parameter is invalid, which the route answers with 404 before it reads
anything else.
*/
export function githubWebhookSubject(parameters: {
	readonly tenant: string;
	readonly accessKeyId: string;
	readonly secretVersion: string;
}): GithubWebhookSubject | undefined {
	const tenant = tenantIdSchema.safeParse(parameters.tenant);
	const accessKeyId = accessKeyIdSchema.safeParse(parameters.accessKeyId);
	const secretVersion = secretVersionSchema.safeParse(parameters.secretVersion);

	return tenant.success && accessKeyId.success && secretVersion.success
		? {
				tenant: tenant.data,
				accessKeyId: accessKeyId.data,
				secretVersion: secretVersion.data
			}
		: undefined;
}

export interface GithubWebhookDependencies {
	readonly keys: readonly GithubWebhookKey[];
	readonly queue: Pick<Queue<GithubWebhookMessage>, 'send'>;
	readonly now: () => Date;
}

const positiveIdSchema = z
	.number()
	.int()
	.positive()
	.max(Number.MAX_SAFE_INTEGER);

const repositorySchema = z.looseObject({
	id: positiveIdSchema,
	full_name: z.string().min(1).max(256),
	owner: z.looseObject({ id: positiveIdSchema })
});

const metaSchema = z.looseObject({
	action: z.string(),
	hook_id: positiveIdSchema,
	repository: z.looseObject({ id: positiveIdSchema })
});

const pullRequestSchema = z.looseObject({
	action: z.string(),
	repository: repositorySchema,
	pull_request: z.looseObject({ number: positiveIdSchema })
});

const closedPullRequestSchema = z.looseObject({
	pull_request: z.looseObject({
		merged: z.boolean(),
		closed_at: z.iso.datetime({ offset: true })
	})
});

const deliveryIdSchema = z.guid();
const hookIdSchema = z.string().regex(/^[1-9][0-9]{0,15}$/u);

function status(code: StatusCodes): Response {
	return new Response(undefined, { status: code });
}

function isJson(request: Request): boolean {
	const mediaType = request.headers
		.get('content-type')
		?.split(';', 1)[0]
		?.trim()
		.toLowerCase();

	return mediaType === 'application/json';
}

function parseJson(body: Uint8Array): unknown {
	try {
		return JSON.parse(
			new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(body)
		);
	} catch {
		return undefined;
	}
}

// The handler records why it refused or accepted a delivery on the request's
// span, because a refused delivery writes nothing else.
function answer(
	code: StatusCodes,
	outcome: string,
	attributes: Readonly<Record<string, string | undefined>> = {}
): Response {
	annotateActiveSpan({
		'cupboard.github_webhook.outcome': outcome,
		...attributes
	});

	return status(code);
}

async function verifiedSlot(
	keys: readonly GithubWebhookKey[],
	subject: GithubWebhookSubject,
	body: Uint8Array,
	digest: string
): Promise<GithubWebhookKeySlot | undefined> {
	for (const key of keys) {
		const secret = await deriveGithubWebhookSecret(key, subject);

		if (await isGithubSignatureValid(secret, body, digest)) {
			return key.slot;
		}
	}

	return undefined;
}

async function readBody(request: Request): Promise<Uint8Array | undefined> {
	try {
		return await readResponseBytes(request, {
			maximumBytes: githubWebhookBodyMaxBytes,
			description: 'GitHub webhook delivery'
		});
	} catch (error) {
		if (error instanceof RemoteBodyTooLargeError) {
			return undefined;
		}

		throw error;
	}
}

function deliveryCorrelation(request: Request): DeliveryCorrelation {
	const span = trace.getActiveSpan()?.spanContext();
	const isValid = span !== undefined && trace.isSpanContextValid(span);
	const requestId = request.headers.get('x-request-id');
	const cfRay = request.headers.get('cf-ray');

	return {
		...(requestId !== null && { requestId: requestId.slice(0, 128) }),
		...(cfRay !== null && { cfRay: cfRay.slice(0, 128) }),
		...(isValid && { traceId: span.traceId, spanId: span.spanId })
	};
}

/**
Handles one GitHub webhook delivery for `subject`. The route validates the
path parameters before it calls the handler.

The handler reads only a header before it checks the signature: an unsigned
request is refused before its body is read, and a body over
{@link githubWebhookBodyMaxBytes} is refused while it is read. Nothing
interprets the body before its signature has been verified with the
secret derived from each deployment key slot, current slot first and then
the other slot when it is set. A verified `pull_request` delivery with
action `closed`, and a verified `meta` delivery with action `deleted`, each
become one queue message. The handler makes no other calls, so it answers
well within GitHub's 10-second limit. The tenant object checks the webhook
key and the signed repository when it processes the message.
*/
export async function handleGithubWebhook(
	request: Request,
	subject: GithubWebhookSubject,
	dependencies: GithubWebhookDependencies
): Promise<Response> {
	const digest = signatureDigest(
		request.headers.get('x-hub-signature-256') ?? undefined
	);

	if (digest === undefined) {
		return answer(StatusCodes.FORBIDDEN, 'signature-malformed');
	}

	const body = await readBody(request);

	if (body === undefined) {
		return answer(StatusCodes.REQUEST_TOO_LONG, 'body-too-large');
	}

	const keySlot = await verifiedSlot(dependencies.keys, subject, body, digest);

	if (keySlot === undefined) {
		return answer(StatusCodes.FORBIDDEN, 'signature-invalid');
	}

	annotateActiveSpan({ 'cupboard.github_webhook.key_slot': keySlot });

	if (!isJson(request)) {
		return answer(StatusCodes.UNSUPPORTED_MEDIA_TYPE, 'not-json');
	}

	const payload = parseJson(body);
	const event = request.headers.get('x-github-event') ?? undefined;
	const deliveryId = deliveryIdSchema.safeParse(
		request.headers.get('x-github-delivery')
	);

	if (payload === undefined || !deliveryId.success) {
		return answer(StatusCodes.BAD_REQUEST, 'malformed');
	}

	const delivery = {
		'cupboard.github_webhook.event': event,
		'cupboard.github_webhook.delivery_id': deliveryId.data
	};

	const verified = {
		subject,
		deliveryId: deliveryId.data,
		hookId: request.headers.get('x-github-hook-id') ?? undefined,
		payloadSha256: await sha256HexBytes(body),
		keySlot,
		receivedAt: isoTimestamp(dependencies.now()),
		correlation: deliveryCorrelation(request)
	};
	const message = deliveryMessage(event, payload, verified);

	if (message.kind === 'malformed' || message.kind === 'ignored') {
		return answer(
			message.kind === 'malformed'
				? StatusCodes.BAD_REQUEST
				: StatusCodes.NO_CONTENT,
			message.reason,
			delivery
		);
	}

	try {
		await dependencies.queue.send(message.message);
	} catch (error) {
		annotateActiveSpan({
			'cupboard.github_webhook.outcome': 'enqueue-failed',
			...delivery
		});

		throw new GithubWebhookQueueUnavailableError(error);
	}

	return answer(StatusCodes.ACCEPTED, 'enqueued', delivery);
}

interface VerifiedDelivery {
	readonly subject: GithubWebhookSubject;
	readonly deliveryId: string;
	readonly hookId: string | undefined;
	readonly payloadSha256: string;
	readonly keySlot: GithubWebhookKeySlot;
	readonly receivedAt: IsoTimestamp;
	readonly correlation: DeliveryCorrelation;
}

type DeliveryDecision =
	| { readonly kind: 'malformed'; readonly reason: 'malformed' }
	| {
			readonly kind: 'ignored';
			readonly reason: 'ping' | 'ignored-event' | 'ignored-action';
	  }
	| { readonly kind: 'enqueue'; readonly message: GithubWebhookMessage };

function deliveryFields(verified: VerifiedDelivery, repositoryId: number) {
	const hookId = hookIdSchema.safeParse(verified.hookId);

	return {
		tenant: verified.subject.tenant,
		accessKeyId: verified.subject.accessKeyId,
		secretVersion: verified.subject.secretVersion,
		repositoryId: String(repositoryId),
		deliveryId: verified.deliveryId,
		...(hookId.success && { hookId: hookId.data }),
		payloadSha256: verified.payloadSha256,
		keySlot: verified.keySlot,
		receivedAt: verified.receivedAt,
		correlation: verified.correlation
	};
}

// Decides what a verified body asks for. Only the signed body selects the
// repository, the pull request and the hook.
function deliveryMessage(
	event: string | undefined,
	payload: unknown,
	verified: VerifiedDelivery
): DeliveryDecision {
	switch (event) {
		case 'ping': {
			return { kind: 'ignored', reason: 'ping' };
		}
		case 'meta': {
			const meta = metaSchema.safeParse(payload);

			if (!meta.success) {
				return { kind: 'malformed', reason: 'malformed' };
			}

			if (meta.data.action !== 'deleted') {
				return { kind: 'ignored', reason: 'ignored-action' };
			}

			return {
				kind: 'enqueue',
				message: {
					kind: 'github-hook-deleted',
					...deliveryFields(verified, meta.data.repository.id),
					hookId: String(meta.data.hook_id)
				}
			};
		}
		case 'pull_request': {
			const pullRequest = pullRequestSchema.safeParse(payload);

			if (!pullRequest.success) {
				return { kind: 'malformed', reason: 'malformed' };
			}

			if (pullRequest.data.action !== 'closed') {
				return { kind: 'ignored', reason: 'ignored-action' };
			}

			const closed = closedPullRequestSchema.safeParse(payload);

			if (!closed.success) {
				return { kind: 'malformed', reason: 'malformed' };
			}

			const { repository } = pullRequest.data;

			return {
				kind: 'enqueue',
				message: {
					kind: 'github-pull-request-closed',
					...deliveryFields(verified, repository.id),
					repositoryOwnerId: String(repository.owner.id),
					repositoryFullName: repository.full_name,
					pullRequest: pullRequest.data.pull_request.number,
					merged: closed.data.pull_request.merged,
					closedAt: isoTimestamp(new Date(closed.data.pull_request.closed_at))
				}
			};
		}
		default: {
			return { kind: 'ignored', reason: 'ignored-event' };
		}
	}
}
