import { StatusCodes } from 'http-status-codes';

/**
The fields of a log record that decide whether the record reports a failure.
`level` is the logger's level name, such as `warning` or `error`.
*/
export interface FailureRecordFields {
	readonly level?: string | undefined;
	readonly status?: number | undefined;
}

const serverErrorStatus: number = StatusCodes.INTERNAL_SERVER_ERROR;
const failureLevels: ReadonlySet<string> = new Set(['error', 'fatal']);
const statusLevels: ReadonlySet<string> = new Set([
	'warning',
	'error',
	'fatal'
]);

/**
Whether a log record is a failure record. A record at error or fatal level is
one. A record at warning level or above is one when its `status` is 500 or
more. The cost record that the Workers log at debug level, which has the status
of the response, is not one, and neither is a record without a level.
*/
export function isFailureRecord(record: FailureRecordFields): boolean {
	const { level, status } = record;

	if (level === undefined) {
		return false;
	}

	return (
		failureLevels.has(level) ||
		(statusLevels.has(level) &&
			status !== undefined &&
			status >= serverErrorStatus)
	);
}
