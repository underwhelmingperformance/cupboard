import { type TenantStatus } from '@cupboard/protocol/tenants';
import { ExponentialBackoff } from '@cupboard/shared/backoff';

export type RetryPhase = 'verification' | 'inheritance';
export type RetryExhaustion = 'attempt-limit' | 'eligible-age-limit';
export type RetryFailureCategory =
	| 'verification-failed'
	| 'commit-state-probe-failed'
	| 'prepare-failed'
	| 'materialisation-failed'
	| 'inheritance-failed';

export interface RetryBudget {
	readonly failures: number;
	readonly eligibleAgeMs: number;
}

export type RetryDecision =
	| {
			readonly kind: 'retry';
			readonly failures: number;
			readonly delayMs: number;
	  }
	| {
			readonly kind: 'exhausted';
			readonly failures: number;
			readonly reason: RetryExhaustion;
	  };

/**
How one phase schedules its retries.
*/
interface RetrySchedule {
	readonly backoff: ExponentialBackoff;
	/**
	Whether a retry waits at most the eligible time left, so the path comes due
	by the eligible-age limit and the next drain exhausts it.
	*/
	readonly capsAtEligibleAgeLimit: boolean;
}

const scheduleByPhase: Readonly<Record<RetryPhase, RetrySchedule>> = {
	verification: {
		backoff: new ExponentialBackoff({
			baseMs: 30_000,
			maximumMs: 10 * 60_000,
			jitter: 'none'
		}),
		capsAtEligibleAgeLimit: false
	},
	inheritance: {
		backoff: new ExponentialBackoff({
			baseMs: 60_000,
			maximumMs: 60 * 60_000,
			jitter: 'none'
		}),
		capsAtEligibleAgeLimit: true
	}
};

const maximumEligibleAgeMs = 24 * 60 * 60_000;

export class RetryPolicy {
	readonly #phase: RetryPhase;
	constructor(phase: RetryPhase) {
		this.#phase = phase;
	}

	private get schedule(): RetrySchedule {
		return scheduleByPhase[this.#phase];
	}

	private capAtEligibleAgeLimit(
		delayMs: number,
		eligibleAgeMs: number
	): number {
		if (!this.schedule.capsAtEligibleAgeLimit) {
			return delayMs;
		}

		return Math.min(delayMs, Math.max(0, maximumEligibleAgeMs - eligibleAgeMs));
	}

	exhaustion(budget: RetryBudget): RetryExhaustion | undefined {
		if (budget.failures >= 12) {
			return 'attempt-limit';
		}

		if (budget.eligibleAgeMs >= maximumEligibleAgeMs) {
			return 'eligible-age-limit';
		}

		return undefined;
	}

	/**
	Returns the backoff delay after `failures` failures without the eligible-age
	cap. Use {@link RetryPolicy.afterFailure} for a retry that the cap applies
	to.
	*/
	delayAfterFailure(failures: number): number {
		return this.schedule.backoff.delayMs(failures);
	}

	/**
	Returns the delay after `deferrals` consecutive deferrals of a queued path
	whose eligible age is `eligibleAgeMs`. A deferral waits for another writer
	and does not count towards the attempt limit, but it backs off on the same
	schedule as a failure and has the same eligible-age cap.
	*/
	delayAfterDeferrals(deferrals: number, eligibleAgeMs: number): number {
		return this.capAtEligibleAgeLimit(
			this.schedule.backoff.delayMs(deferrals),
			eligibleAgeMs
		);
	}

	/**
	Returns the retry decision after one more failure. The delay follows the
	phase's backoff, and an inheritance retry waits at most the eligible time
	left.
	*/
	afterFailure(budget: RetryBudget): RetryDecision {
		const failures = budget.failures + 1;
		const reason = this.exhaustion({ ...budget, failures });

		if (reason !== undefined) {
			return { kind: 'exhausted', failures, reason };
		}

		const delayMs = this.capAtEligibleAgeLimit(
			this.delayAfterFailure(failures),
			budget.eligibleAgeMs
		);

		return { kind: 'retry', failures, delayMs };
	}
}

export interface EligibleRetryClockState {
	readonly status: TenantStatus;
	readonly activeElapsedMs: number;
	readonly activeSinceMs: number | undefined;
}

export class EligibleRetryClock {
	readonly #state: EligibleRetryClockState;
	constructor(state: EligibleRetryClockState) {
		this.#state = state;
	}

	get isActive(): boolean {
		return this.#state.status === 'active';
	}

	elapsedAt(nowMs: number): number {
		const activeMs =
			this.#state.status === 'active' && this.#state.activeSinceMs !== undefined
				? Math.max(0, nowMs - this.#state.activeSinceMs)
				: 0;

		return this.#state.activeElapsedMs + activeMs;
	}

	ageAt(startedAt: number, nowMs: number): number {
		return Math.max(0, this.elapsedAt(nowMs) - startedAt);
	}
}
