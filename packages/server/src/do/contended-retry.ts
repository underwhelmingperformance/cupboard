const minimumDelayMs = 10 * 1000;
const maximumDelayMs = 10 * 60 * 1000;

/**
Returns how long a verified upload waits before it checks again whether
another upload's reservation of its path has committed or failed. The wait is
a quarter of the time since the upload was created, between 10 seconds and 10
minutes. An upload whose winner stays uncommitted therefore checks less often
the longer it waits, and at most once every 10 minutes until it expires.
*/
export function contendedRetryDelayMs(
	createdAtMs: number,
	nowMs: number
): number {
	const waitedMs = Math.max(0, nowMs - createdAtMs);

	return Math.min(maximumDelayMs, Math.max(minimumDelayMs, waitedMs / 4));
}
