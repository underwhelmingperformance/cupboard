import { startCapture } from '@cupboard/logger/testing';
import { tenantIdSchema } from '@cupboard/nix-store/scalars';
import { accessKeyIdSchema } from '@cupboard/protocol/access-keys';
import { StatusCodes } from 'http-status-codes';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { withSpan } from '../observability/span.ts';
import {
	finishedSpans,
	recordSpans
} from '../observability/span-recorder.test-support.ts';
import { controlFetch, resetTestServer } from '../test-support.ts';

import { githubWebhookBodyMaxBytes } from './webhook-handler.ts';
import {
	githubWebhookVerificationKeys,
	hmacSha256Hex
} from './webhook-keys.ts';
import { deriveGithubWebhookSecret } from './webhook-secret.ts';

const textEncoder = new TextEncoder();

async function sha256Hex(body: Uint8Array): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', body));

	return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
const keyId = '00000000-0000-4000-8000-000000000001';
const path = `/github/webhooks/acme/${keyId}/1`;
const deliveryId = '72d3162e-cc78-11e3-81ab-4c9367dc0958';
const testKey = 'cupboard-test-github-webhook-key';

const closedPayload = {
	action: 'closed',
	number: 7,
	pull_request: {
		number: 7,
		merged: true,
		closed_at: '2026-12-01T14:03:11Z'
	},
	repository: { id: 1234, full_name: 'acme/app', owner: { id: 5678 } }
};

async function signature(
	body: Uint8Array,
	options: {
		readonly key?: string;
		readonly accessKeyId?: string;
		readonly secretVersion?: number;
	} = {}
): Promise<string> {
	const [slot] = githubWebhookVerificationKeys({
		GITHUB_WEBHOOK_KEY_A: options.key ?? testKey
	});

	if (slot === undefined) {
		throw new Error('the test key did not parse');
	}

	const secret = await deriveGithubWebhookSecret(slot, {
		tenant: tenantIdSchema.parse('acme'),
		accessKeyId: accessKeyIdSchema.parse(options.accessKeyId ?? keyId),
		secretVersion: options.secretVersion ?? 1
	});

	return `sha256=${await hmacSha256Hex(secret, body)}`;
}

interface Delivery {
	readonly event?: string;
	readonly payload?: unknown;
	readonly raw?: string;
	readonly contentType?: string;
	readonly signature?: string | ((body: Uint8Array) => Promise<string>);
	readonly delivery?: string;
}

async function deliveryInit(delivery: Delivery): Promise<RequestInit> {
	const body = textEncoder.encode(
		delivery.raw ?? JSON.stringify(delivery.payload ?? closedPayload)
	);
	const signed =
		typeof delivery.signature === 'string'
			? delivery.signature
			: await (delivery.signature ?? signature)(body);
	const headers = new Headers({
		'content-type': delivery.contentType ?? 'application/json',
		'x-github-event': delivery.event ?? 'pull_request',
		'x-github-hook-id': '42',
		'cf-ray': 'ray-1'
	});

	if (signed !== '') {
		headers.set('x-hub-signature-256', signed);
	}

	if (delivery.delivery !== '') {
		headers.set('x-github-delivery', delivery.delivery ?? deliveryId);
	}

	return { method: 'POST', headers, body };
}

function recordingQueue(isRefusing = false) {
	const sent: unknown[] = [];

	return {
		sent,
		queue: {
			send(message: unknown): Promise<void> {
				if (isRefusing) {
					return Promise.reject(new Error('queue unavailable'));
				}

				sent.push(message);
				return Promise.resolve();
			}
		}
	};
}

async function deliver(
	init: RequestInit,
	options: {
		readonly path?: string;
		readonly env?: Readonly<Record<string, string>>;
		readonly isQueueRefusing?: boolean;
	} = {}
) {
	const { sent, queue } = recordingQueue(options.isQueueRefusing);
	const response = await controlFetch(options.path ?? path, {
		init,
		envOverride: { ...options.env, MAINTENANCE_QUEUE: queue }
	});

	return { status: response.status, response, sent };
}

describe('GitHub webhook endpoint', () => {
	beforeEach(resetTestServer);

	it.each<{
		readonly name: string;
		readonly delivery?: Delivery;
		readonly path?: string;
		readonly env?: Readonly<Record<string, string>>;
		readonly isQueueRefusing?: boolean;
		readonly status: number;
	}>([
		{
			name: 'an invalid tenant slug',
			path: `/github/webhooks/Acme!/${keyId}/1`,
			status: StatusCodes.NOT_FOUND
		},
		{
			name: 'a key id that is not a UUID',
			path: '/github/webhooks/acme/1234/1',
			status: StatusCodes.NOT_FOUND
		},
		{
			name: 'a secret version of zero',
			path: `/github/webhooks/acme/${keyId}/0`,
			status: StatusCodes.NOT_FOUND
		},
		{
			name: 'a missing signature',
			delivery: { signature: '' },
			status: StatusCodes.FORBIDDEN
		},
		{
			name: 'a malformed signature',
			delivery: { signature: `sha256=${'A'.repeat(64)}` },
			status: StatusCodes.FORBIDDEN
		},
		{
			name: 'a signature from another key',
			delivery: {
				signature: (body) => signature(body, { key: 'another-key' })
			},
			status: StatusCodes.FORBIDDEN
		},
		{
			name: "a signature with another key's secret",
			delivery: {
				signature: (body) =>
					signature(body, {
						accessKeyId: '00000000-0000-4000-8000-000000000002'
					})
			},
			status: StatusCodes.FORBIDDEN
		},
		{
			name: "a signature with the secret of the key's previous version",
			path: `/github/webhooks/acme/${keyId}/2`,
			status: StatusCodes.FORBIDDEN
		},
		{
			name: 'a form-encoded body',
			delivery: {
				raw: 'payload=%7B%7D',
				contentType: 'application/x-www-form-urlencoded'
			},
			status: StatusCodes.UNSUPPORTED_MEDIA_TYPE
		},
		{
			name: 'invalid JSON',
			delivery: { raw: '{"action":' },
			status: StatusCodes.BAD_REQUEST
		},
		{
			name: 'a missing delivery GUID',
			delivery: { delivery: '' },
			status: StatusCodes.BAD_REQUEST
		},
		{
			name: 'a closed pull request without its close time',
			delivery: {
				raw: JSON.stringify(closedPayload).replace(
					'"closed_at":"2026-12-01T14:03:11Z"',
					'"closed_at":null'
				)
			},
			status: StatusCodes.BAD_REQUEST
		},
		{
			name: 'a ping',
			delivery: { event: 'ping', payload: { zen: 'Keep it simple.' } },
			status: StatusCodes.NO_CONTENT
		},
		{
			name: 'a meta event other than a deletion',
			delivery: {
				event: 'meta',
				payload: { action: 'edited', hook_id: 42, repository: { id: 1234 } }
			},
			status: StatusCodes.NO_CONTENT
		},
		{
			name: 'another pull request action',
			delivery: { payload: { ...closedPayload, action: 'synchronize' } },
			status: StatusCodes.NO_CONTENT
		},
		{
			name: 'another event',
			delivery: { event: 'push', payload: { ref: 'refs/heads/main' } },
			status: StatusCodes.NO_CONTENT
		},
		{
			name: 'a queue that refuses the message',
			isQueueRefusing: true,
			status: StatusCodes.SERVICE_UNAVAILABLE
		}
	])('answers $name without enqueuing', async (testCase) => {
		const result = await deliver(await deliveryInit(testCase.delivery ?? {}), {
			...(testCase.path !== undefined && { path: testCase.path }),
			...(testCase.env !== undefined && { env: testCase.env }),
			...(testCase.isQueueRefusing === true && { isQueueRefusing: true })
		});

		expect({ status: result.status, sent: result.sent }).toStrictEqual({
			status: testCase.status,
			sent: []
		});
	});

	it('refuses a declared body over the limit without reading it', async () => {
		const reads: number[] = [];
		// Without a buffer, the stream pulls only when a reader asks for data.
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					reads.push(1);
					controller.enqueue(new Uint8Array(1024));
				}
			},
			{ highWaterMark: 0 }
		);
		const init = await deliveryInit({});

		const result = await deliver({
			...init,
			headers: {
				...Object.fromEntries(new Headers(init.headers)),
				'content-length': String(githubWebhookBodyMaxBytes + 1)
			},
			body
		});

		expect({ status: result.status, sent: result.sent, reads }).toStrictEqual({
			status: StatusCodes.REQUEST_TOO_LONG,
			sent: [],
			reads: []
		});
	});

	it('records a failure when the queue refuses a verified delivery', async () => {
		const capture = startCapture();
		let result;
		try {
			result = await deliver(await deliveryInit({}), { isQueueRefusing: true });
		} finally {
			capture.stop();
		}

		expect({
			status: result.status,
			retryAfter: result.response.headers.get('retry-after') ?? undefined,
			faults: capture.logs
				.filter((log) => log.message === 'server fault response')
				.map((log) => ({
					level: log.level,
					errorName: log.properties.errorName,
					status: log.properties.status
				}))
		}).toStrictEqual({
			status: StatusCodes.SERVICE_UNAVAILABLE,
			retryAfter: undefined,
			faults: [
				{
					level: 'warning',
					errorName: 'GithubWebhookQueueUnavailableError',
					status: StatusCodes.SERVICE_UNAVAILABLE
				}
			]
		});
	});

	it('refuses a streamed body that exceeds the limit', async () => {
		const chunk = new Uint8Array(64 * 1024);
		let remaining = githubWebhookBodyMaxBytes + chunk.byteLength;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (remaining <= 0) {
					controller.close();
					return;
				}

				remaining -= chunk.byteLength;
				controller.enqueue(chunk);
			}
		});
		const init = await deliveryInit({});

		const result = await deliver({ ...init, body });

		expect({ status: result.status, sent: result.sent }).toStrictEqual({
			status: StatusCodes.REQUEST_TOO_LONG,
			sent: []
		});
	});

	it.each<{
		readonly name: string;
		readonly env: Readonly<Record<string, string>>;
		readonly keySlot: string;
	}>([
		{
			name: 'the current slot',
			env: {},
			keySlot: 'A'
		},
		{
			name: 'the previous slot after a rotation',
			env: {
				GITHUB_WEBHOOK_KEY_B: 'cupboard-test-rotated-key',
				GITHUB_WEBHOOK_KEY_CURRENT: 'B'
			},
			keySlot: 'A'
		}
	])(
		'enqueues a closed pull request signed with $name',
		async ({ env, keySlot }) => {
			recordSpans();
			const init = await deliveryInit({});
			const body = textEncoder.encode(JSON.stringify(closedPayload));
			const payloadSha256 = await sha256Hex(body);

			const result = await withSpan('test delivery', {}, () =>
				deliver(init, { env })
			);
			// The handler stamps the time of receipt from the clock, so check its
			// form and then compare the rest of the message exactly.
			const { receivedAt } = z
				.looseObject({ receivedAt: z.iso.datetime() })
				.parse(result.sent[0]);
			const annotated = finishedSpans().find(
				(span) =>
					span.attributes['cupboard.github_webhook.outcome'] === 'enqueued'
			);
			const context = annotated?.spanContext();

			expect({
				status: result.status,
				sent: result.sent,
				slot: annotated?.attributes['cupboard.github_webhook.key_slot']
			}).toStrictEqual({
				status: StatusCodes.ACCEPTED,
				sent: [
					{
						kind: 'github-pull-request-closed',
						tenant: 'acme',
						accessKeyId: keyId,
						secretVersion: 1,
						repositoryId: '1234',
						repositoryOwnerId: '5678',
						repositoryFullName: 'acme/app',
						pullRequest: 7,
						merged: true,
						closedAt: '2026-12-01T14:03:11.000Z',
						deliveryId,
						hookId: '42',
						payloadSha256,
						keySlot,
						receivedAt,
						correlation: {
							requestId: result.response.headers.get('x-request-id'),
							cfRay: 'ray-1',
							traceId: context?.traceId,
							spanId: context?.spanId
						}
					}
				],
				slot: keySlot
			});
		}
	);
});

describe('GitHub hook deletion', () => {
	beforeEach(resetTestServer);

	it('enqueues the deletion of the hook that a signed meta event reports', async () => {
		const payload = {
			action: 'deleted',
			hook_id: 42,
			repository: { id: 1234 }
		};
		const body = textEncoder.encode(JSON.stringify(payload));
		const init = await deliveryInit({ event: 'meta', payload });

		const result = await deliver(init);
		const [message] = result.sent;
		const fields = z
			.looseObject({
				receivedAt: z.iso.datetime(),
				correlation: z.unknown()
			})
			.parse(message);

		expect({ status: result.status, sent: result.sent }).toStrictEqual({
			status: StatusCodes.ACCEPTED,
			sent: [
				{
					kind: 'github-hook-deleted',
					tenant: 'acme',
					accessKeyId: keyId,
					secretVersion: 1,
					repositoryId: '1234',
					deliveryId,
					hookId: '42',
					payloadSha256: await sha256Hex(body),
					keySlot: 'A',
					receivedAt: fields.receivedAt,
					correlation: fields.correlation
				}
			]
		});
	});
});
