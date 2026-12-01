import { discardResponseBody } from '@cupboard/shared/cleanup';
import {
	readResponseText,
	RemoteBodyTooLargeError
} from '@cupboard/shared/response-body';
import { retryAfterDelayMs } from '@cupboard/shared/retry';

import { RelayedReadRefusal } from '../errors.ts';

// A refusal's body is a short message. Anything longer is replaced.
const maximumRefusalBytes = 8192;

/**
Reads a refusal from the tenant object or the tenant Worker and returns it
as an error that keeps its status and `Retry-After`.
*/
export async function relayedReadRefusal(
	response: Response
): Promise<RelayedReadRefusal> {
	const retryAfterMs = retryAfterDelayMs(response.headers.get('retry-after'));
	const retryAfterSeconds =
		retryAfterMs === undefined ? undefined : Math.ceil(retryAfterMs / 1000);
	let message = `The cache refused the read with status ${String(response.status)}.`;

	try {
		const body = await readResponseText(response, {
			description: 'Read refusal',
			maximumBytes: maximumRefusalBytes
		});

		if (body.trim() !== '') {
			message = body.trim();
		}
	} catch (error) {
		if (!(error instanceof RemoteBodyTooLargeError)) {
			throw error;
		}

		await discardResponseBody(response);
	}

	return new RelayedReadRefusal(response.status, message, retryAfterSeconds);
}
