import { type CapturedLog } from '@cupboard/logger/testing';
import { isFailureRecord } from '@cupboard/shared/failure-record';

/**
The records that `isFailureRecord` accepts, the rule that the push diagnostic
uses to find failure records.
*/
export function failureRecords(
	logs: readonly CapturedLog[]
): readonly CapturedLog[] {
	return logs.filter((log) =>
		isFailureRecord({
			level: log.level,
			status:
				typeof log.properties.status === 'number'
					? log.properties.status
					: undefined
		})
	);
}

/**
The number of failure records in `logs`. A 5xx response from a server fault has
exactly one, unless the request also logs an error-level record.
*/
export function failureRecordCount(logs: readonly CapturedLog[]): number {
	return failureRecords(logs).length;
}
