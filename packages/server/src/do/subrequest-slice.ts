import { AsyncLocalStorage } from 'node:async_hooks';

import {
	subrequestSafetyReserve,
	workersInvocationAllowances
} from '@cupboard/protocol/platform';

import { SubrequestSliceExceededError } from '../errors.ts';

import { wrapDispatchedMethods } from './dispatch-scope.ts';

/**
Tracks D1 and R2 binding calls against one dispatch's subrequest allowance.

Cloudflare does not expose its live subrequest count. Redirects and other
bindings can consume calls that this slice does not record, so admission
also leaves a reserve. A maintenance pass checks {@link hasSubrequestsFor}
before each unit of work and saves its cursor when the allowance is too low
to continue.
*/
class SubrequestSlice {
	private spent = 0;
	private held = 0;
	private hasRefused = false;
	private refusedUnitCount = 0;
	readonly #slice: number;
	readonly #reserve: number;

	constructor(slice: number, reserve: number) {
		this.#slice = slice;
		this.#reserve = reserve;
	}

	get budget(): number {
		return Math.max(0, this.#slice - this.#reserve);
	}

	get available(): number {
		return Math.max(0, this.budget - this.spent - this.held);
	}

	/**
	Whether `subrequests` more calls stay within the slice less its reserve.
	*/
	admits(subrequests: number): boolean {
		return subrequests <= this.available;
	}

	get refused(): boolean {
		return this.hasRefused;
	}

	get refusedUnits(): number {
		return this.refusedUnitCount;
	}

	recordRefusedUnit(): void {
		this.refusedUnitCount += 1;
	}

	spend(subrequests: number, subject: string): void {
		if (this.spent + subrequests > this.#slice) {
			this.refuse(subrequests, subject);
		}

		this.spent += subrequests;
	}

	refuse(subrequests: number, subject: string): never {
		this.hasRefused = true;
		throw new SubrequestSliceExceededError(subject, subrequests);
	}

	hold(subrequests: number): void {
		this.held += subrequests;
	}

	releaseHold(subrequests: number): void {
		this.held -= subrequests;
	}
}

const sliceScope = new AsyncLocalStorage<SubrequestSlice>();

/**
The part of a slice that {@link hasSubrequestsFor} never admits. Redirects
and bindings outside the D1 and R2 wrappers may consume calls that the
slice cannot count. The reserve is a chosen margin, not a measured upper
bound on those calls.
*/
export const subrequestSliceReserve = subrequestSafetyReserve;

export interface SubrequestSliceOptions {
	/**
	The slice's size. Defaults to the Free plan allowance.
	*/
	readonly subrequests?: number;
	/**
	The part of the slice never admitted. Defaults to `subrequestSliceReserve`.
	*/
	readonly reserve?: number;
}

/**
Runs `body` under one dispatch's slice of the object's subrequests.

A nested call reuses the enclosing slice, so every dispatched method can open
one without giving the same pass a second share.
*/
export function withSubrequestSlice<T>(
	body: () => T,
	options: SubrequestSliceOptions = {}
): T {
	if (sliceScope.getStore() !== undefined) {
		return body();
	}

	return sliceScope.run(
		new SubrequestSlice(
			options.subrequests ?? workersInvocationAllowances.free.subrequests,
			options.reserve ?? subrequestSliceReserve
		),
		body
	);
}

/**
Whether the current pass can afford `subrequests` more R2 or D1 calls.

A pass asks before each unit of work and defers when the answer is no.
Reserve the calls that finish the pass by asking for them alongside the
unit, so running out partway cannot prevent the work already done from
being recorded.

Outside a slice nothing is metered and the answer is yes. Worker entrypoints
and Durable Object dispatches open slices.
*/
export function hasSubrequestsFor(subrequests: number): boolean {
	return sliceScope.getStore()?.admits(subrequests) ?? true;
}

/**
The current dispatch's whole slice less its reserve, including the calls that
the dispatch has already made. A limit that a client learns from one response
and sends in a later request uses this budget, because a later dispatch can
spend a different number of calls before it reaches the same check. Outside a
slice nothing is metered and the budget is unbounded.
*/
export function subrequestSliceBudget(): number {
	return sliceScope.getStore()?.budget ?? Number.MAX_SAFE_INTEGER;
}

export function subrequestsAvailable(): number {
	return sliceScope.getStore()?.available ?? Number.MAX_SAFE_INTEGER;
}

export function affordableSubrequestOperations(
	subrequestsEach: number,
	keepBack = 0
): number {
	return Math.floor(
		Math.max(0, subrequestsAvailable() - keepBack) / subrequestsEach
	);
}

export async function withHeldSubrequests<T>(
	subrequests: number,
	body: () => Promise<T>
): Promise<T> {
	const slice = sliceScope.getStore();

	if (slice === undefined) {
		return body();
	}

	slice.hold(subrequests);

	try {
		return await body();
	} finally {
		slice.releaseHold(subrequests);
	}
}

/**
Subrequests that a pass sets aside for a call that it will make later.
`hasSubrequestsFor` does not admit them for other work. Call `release` just
before making the call, or once the call is no longer needed; a second call
has no effect.
*/
export interface SubrequestHold {
	release(): void;
}

/**
Sets `subrequests` of the current slice aside until the returned
`SubrequestHold` is released. Outside a slice nothing is metered, and
releasing the hold has no effect.
*/
export function holdSubrequests(subrequests: number): SubrequestHold {
	const slice = sliceScope.getStore();
	let isReleased = false;
	slice?.hold(subrequests);

	return {
		release: () => {
			if (isReleased) {
				return;
			}

			isReleased = true;
			slice?.releaseHold(subrequests);
		}
	};
}

/**
Refuses a unit of work the current slice cannot afford. A caller uses this
where the unit was sized by the sender to fit one invocation, so a refusal
is a defect in that sizing and not a condition to defer on.
*/
export function requireSubrequestsFor(
	subrequests: number,
	subject: string
): void {
	const slice = sliceScope.getStore();

	if (slice === undefined || slice.admits(subrequests)) {
		return;
	}

	slice.refuse(subrequests, subject);
}

/**
Whether `error` is a refusal by a slice, or is caused by one. Drizzle wraps
an error from the D1 binding in its own query error, with the refusal as the
cause.
*/
export function isSubrequestSliceRefusal(error: unknown): boolean {
	let current = error;

	while (current instanceof Error) {
		if (current instanceof SubrequestSliceExceededError) {
			return true;
		}

		current = current.cause;
	}

	return false;
}

/**
Whether the current slice has refused a call, or a unit of work through
{@link requireSubrequestsFor}. A refusal shows that the slice is used up or
nearly so, and a caller that runs several independent units starts no more
of them afterwards. Outside a slice nothing is metered and the answer is no.
*/
export function hasRefusedSubrequests(): boolean {
	return sliceScope.getStore()?.refused ?? false;
}

/**
Records that a caller turned away one unit of work, such as an entry of a
message, because the current slice had refused work.
*/
export function recordRefusedUnit(): void {
	sliceScope.getStore()?.recordRefusedUnit();
}

/**
The units of work that callers turned away in the current slice.
*/
export function refusedUnits(): number {
	return sliceScope.getStore()?.refusedUnits ?? 0;
}

/**
Records `subrequests` against the current slice. The bounded R2 and D1
bindings call this before each call they make; a D1 batch is one call.
Durable Object storage is not counted, because the runtime counts no storage
operation as a subrequest; the row budget measures that work.
*/
export function spendSubrequests(
	subrequests: number,
	subject = 'binding call'
): void {
	sliceScope.getStore()?.spend(subrequests, subject);
}

/**
Wraps every method on `prototype` so each dispatch runs under one slice, and
so nested dispatches share it.
*/
export function enterSubrequestSliceOnDispatch<Receiver extends object>(
	prototype: Receiver,
	allowanceOf: (receiver: Receiver) => number
): void {
	wrapDispatchedMethods(prototype, (body, receiver) =>
		withSubrequestSlice(body, { subrequests: allowanceOf(receiver) })
	);
}
