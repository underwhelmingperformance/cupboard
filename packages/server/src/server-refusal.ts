import { type Logger } from '@cupboard/logger';

import { d1OverloadRefusal, isD1Overload } from './db/transient.ts';
import { isTransientR2Error } from './do/r2-read.ts';
import {
	knownServerError,
	R2UnavailableError,
	type ServerHttpError
} from './errors.ts';

/**
Returns the refusal that the server sends to a client for `error`, or
undefined for an error that the server does not model. Every site that turns
an error into a response or a frame uses this function, so the sites classify
errors alike. The refusal is:

- the typed error itself, or the typed error inside a Drizzle query error
  (see {@link knownServerError});
- `DatabaseOverloadedError` for a D1 overload anywhere in the cause chain,
  after the underlying error is logged to `logger` at `warn`;
- `R2UnavailableError` for a transient R2 failure.
*/
export function serverRefusal(
	logger: Logger,
	error: unknown
): ServerHttpError | undefined {
	const known = knownServerError(error);

	if (known !== undefined) {
		return known;
	}

	if (isD1Overload(error)) {
		return d1OverloadRefusal(logger, error);
	}

	if (isTransientR2Error(error)) {
		return new R2UnavailableError(error);
	}

	return undefined;
}
