import { type DeadlineClock, systemClock } from './do/deadline.ts';

/**
Settle clocks for the Workers test pool, by object ID. The test worker's
`CupboardServer` gives each instance the clock from {@link settleClockFor},
which looks up the clock for its object ID on every call. A clock that a test
sets with {@link setSettleClock} therefore also applies to an instance that
replaces an evicted or reset object.

The clocks are stored on `globalThis`, so every copy of this module, including
one that loads after `vi.resetModules()`, uses the same clocks.
*/

type SettleClock = Pick<DeadlineClock, 'now'>;

interface SettleClocks {
	readonly byObject: Map<string, SettleClock>;
}

// The state can come from another copy of this module, so the check looks at
// the fields.
function isSettleClocks(value: unknown): value is SettleClocks {
	return (
		typeof value === 'object' &&
		value !== null &&
		'byObject' in value &&
		value.byObject instanceof Map
	);
}

const clocksKey = Symbol.for('cupboard.test.settle-clocks');

function sharedClocks(): SettleClocks {
	const existing: unknown = Reflect.get(globalThis, clocksKey);

	if (isSettleClocks(existing)) {
		return existing;
	}

	const created: SettleClocks = { byObject: new Map() };
	Reflect.set(globalThis, clocksKey, created);

	return created;
}

const clocks = sharedClocks();

/**
The clock for an instance's `settleClock`: the clock that a test set for the
object, or the system clock.
*/
export function settleClockFor(state: DurableObjectState): SettleClock {
	const id = state.id.toString();

	return {
		now: () => (clocks.byObject.get(id) ?? systemClock).now()
	};
}

export function setSettleClock(id: DurableObjectId, clock: SettleClock): void {
	clocks.byObject.set(id.toString(), clock);
}

export function clearSettleClock(id: DurableObjectId): void {
	clocks.byObject.delete(id.toString());
}
