import { type ServerHttpError } from '../errors.ts';

import { readCommitSessionAttachment } from './commit-credit-service.ts';

/**
The `retryAfterSeconds` field of a refusal frame for `error`. The
field is present only when the error has a retry delay and the socket's
session accepted `refusal-retry-after`.
*/
export function refusalRetryAfter(
	socket: WebSocket,
	error: Pick<ServerHttpError, 'retryAfterSeconds'>
): { readonly retryAfterSeconds?: number } {
	if (
		error.retryAfterSeconds === undefined ||
		readCommitSessionAttachment(socket)?.refusalRetryAfter !== true
	) {
		return {};
	}

	return { retryAfterSeconds: error.retryAfterSeconds };
}
