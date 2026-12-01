/**
The method implementations of a D1Database test double. `dump` is declared
separately because the binding's own `dump` is deprecated.
*/
type D1DatabaseDoubleMethods = Omit<D1Database, 'dump'> & {
	readonly dump: () => Promise<ArrayBuffer>;
};

/**
Build a D1Database test double from method implementations. The D1 classes
are abstract runtime bindings that cannot be constructed in the workers test
pool, so the double is assembled on a plain prototype and asserted to the
binding type. Assembling through `Object.assign` also keeps the deprecated
`dump` member out of a contextually typed literal.
*/
export function fakeD1Database(methods: D1DatabaseDoubleMethods): D1Database {
	return Object.assign(Object.create(Object.prototype), methods) as D1Database;
}
