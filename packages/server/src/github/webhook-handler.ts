import { tenantIdSchema } from '@cupboard/nix-store/scalars';
import { type GithubWebhookKeySlot } from '@cupboard/protocol/access-keys';
import { isoTimestamp } from '@cupboard/protocol/scalars';
import {
	readResponseBytes,
	RemoteBodyTooLargeError
} from '@cupboard/shared/response-body';
import { trace } from '@opentelemetry/api';
import { StatusCodes } from 'http-status-codes';
import { z } from 'zod';

import { sha256HexBytes } from '../crypto/crypto.ts';
import { annotateActiveSpan } from '../observability/span.ts';

import {
	type DeliveryCorrelation,
	type GithubPullRequestClosedMessage
} from './pull-request-closed.ts';
import { type GithubWebhookKey } from './webhook-keys.ts';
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

const repositoryIdSchema = z
	.string()
	.regex(/^[1-9][0-9]*$/u)
	.refine((value) => Number.isSafeInteger(Number(value)));

/**
Parses the path parameters of a delivery's URL. Returns undefined when
either parameter is invalid, which the route answers with 404 before it
reads anything else.
*/
export function githubWebhookSubject(parameters: {
	readonly tenant: string;
	readonly repositoryId: string;
}): GithubWebhookSubject | undefined {
	const tenant = tenantIdSchema.safeParse(parameters.tenant);
	const repositoryId = repositoryIdSchema.safeParse(parameters.repositoryId);

	return tenant.success && repositoryId.success
		? { tenant: tenant.data, repositoryId: repositoryId.data }
		: undefined;
}

export interface GithubWebhookDependencies {
	readonly keys: readonly GithubWebhookKey[];
	readonly queue: Pick<Queue<GithubPullRequestClosedMessage>, 'send'>;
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

const pingSchema = z.looseObject({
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
interprets the body before its signature has been verified against one of
the deployment's keys. A verified `pull_request` delivery with action
`closed` becomes one queue message. The handler makes no other calls, so it
answers well within GitHub's 10-second limit.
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

	if (event === 'ping') {
		const ping = pingSchema.safeParse(payload);

		if (!ping.success) {
			return answer(StatusCodes.BAD_REQUEST, 'malformed', delivery);
		}

		return String(ping.data.repository.id) === subject.repositoryId
			? answer(StatusCodes.NO_CONTENT, 'ping', delivery)
			: answer(StatusCodes.FORBIDDEN, 'repository-mismatch', delivery);
	}

	if (event !== 'pull_request') {
		return answer(StatusCodes.NO_CONTENT, 'ignored-event', delivery);
	}

	const pullRequest = pullRequestSchema.safeParse(payload);

	if (!pullRequest.success) {
		return answer(StatusCodes.BAD_REQUEST, 'malformed', delivery);
	}

	const { repository, action } = pullRequest.data;

	if (String(repository.id) !== subject.repositoryId) {
		return answer(StatusCodes.FORBIDDEN, 'repository-mismatch', delivery);
	}

	if (action !== 'closed') {
		return answer(StatusCodes.NO_CONTENT, 'ignored-action', delivery);
	}

	const closed = closedPullRequestSchema.safeParse(payload);

	if (!closed.success) {
		return answer(StatusCodes.BAD_REQUEST, 'malformed', delivery);
	}

	const hookId = hookIdSchema.safeParse(
		request.headers.get('x-github-hook-id')
	);
	const message: GithubPullRequestClosedMessage = {
		kind: 'github-pull-request-closed',
		tenant: subject.tenant,
		repositoryId: subject.repositoryId,
		repositoryOwnerId: String(repository.owner.id),
		repositoryFullName: repository.full_name,
		pullRequest: pullRequest.data.pull_request.number,
		merged: closed.data.pull_request.merged,
		closedAt: isoTimestamp(new Date(closed.data.pull_request.closed_at)),
		deliveryId: deliveryId.data,
		...(hookId.success && { hookId: hookId.data }),
		payloadSha256: await sha256HexBytes(body),
		keySlot,
		receivedAt: isoTimestamp(dependencies.now()),
		correlation: deliveryCorrelation(request)
	};

	try {
		await dependencies.queue.send(message);
	} catch {
		return answer(StatusCodes.SERVICE_UNAVAILABLE, 'enqueue-failed', delivery);
	}

	return answer(StatusCodes.ACCEPTED, 'enqueued', delivery);
}
