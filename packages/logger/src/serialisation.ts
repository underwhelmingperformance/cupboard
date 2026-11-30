import { isQueryError, telemetryErrorText } from '@cupboard/shared/errors';
import { configure } from 'safe-stable-stringify';

import { prioritiseProperties, redactLogProperties } from './redaction.ts';

export function renderValue(value: unknown): string {
	if (typeof value === 'string') {
		return value;
	}

	if (
		typeof value === 'number' ||
		typeof value === 'boolean' ||
		typeof value === 'bigint'
	) {
		return String(value);
	}

	if (typeof value === 'object' && value !== null) {
		try {
			return JSON.stringify(value);
		} catch {
			return Object.prototype.toString.call(value);
		}
	}

	return Object.prototype.toString.call(value);
}

// Drizzle can wrap the useful D1 message in a generic `Failed query` error.
// Follow at most eight causes so the log retains the underlying messages, and
// stop early if the chain contains a cycle.
function causeChain(
	error: ErrorDetails
): { readonly message: string; readonly stack?: string } | undefined {
	const messages: string[] = [];
	const seen = new Set<unknown>([error]);
	let current: unknown = error.cause;
	let root: ErrorDetails | undefined;

	while (current !== undefined && !seen.has(current) && messages.length < 8) {
		seen.add(current);

		if (isErrorDetails(current)) {
			messages.push(`${current.name}: ${current.message}`);
			root = current;
			current = current.cause;
			continue;
		}

		messages.push(renderValue(current));
		current = undefined;
	}

	if (messages.length === 0) {
		return undefined;
	}

	return {
		message: messages.join(' <- '),
		...(typeof root?.stack === 'string' && { stack: root.stack })
	};
}

// Workers Logs can index the name, message, stack and cause only when they are
// separate fields rather than properties of an Error object.
function expandError(
	properties: Record<string, unknown>
): Record<string, unknown> {
	if (!('error' in properties)) {
		return properties;
	}

	const { error, ...rest } = properties;

	if (isErrorDetails(error)) {
		const cause = causeChain(error);

		return {
			...rest,
			errorDetails: error,
			errorName: error.name,
			errorMessage: error.message,
			...(error.stack !== undefined && { errorStack: error.stack }),
			...(cause !== undefined && {
				errorCause: cause.message,
				...(cause.stack !== undefined && { errorCauseStack: cause.stack })
			})
		};
	}

	return { ...rest, errorMessage: String(error) };
}

const stringify = configure({
	maximumDepth: 8,
	maximumBreadth: 64,
	deterministic: false,
	circularValue: '[Circular]'
});

interface ErrorDetails extends Record<string, unknown> {
	readonly name: string;
	readonly message: string;
}

function isErrorDetails(value: unknown): value is ErrorDetails {
	return (
		typeof value === 'object' &&
		value !== null &&
		'message' in value &&
		typeof value.message === 'string' &&
		'name' in value &&
		typeof value.name === 'string'
	);
}

function projectError(
	error: Error,
	projections: WeakMap<Error, Record<string, unknown>>
): Record<string, unknown> {
	const existing = projections.get(error);

	if (existing !== undefined) {
		return existing;
	}

	const { message, stack } = telemetryErrorText(error);
	const result: Record<string, unknown> = {
		name: error.name,
		message,
		stack,
		cause: error.cause,
		...(error instanceof AggregateError && { errors: error.errors })
	};
	projections.set(error, result);
	// A failed statement's bound parameters stay out of the log.
	const omittedKeys = new Set(isQueryError(error) ? ['params'] : []);

	const diagnosticKeys = [
		'code',
		'errno',
		'syscall',
		'address',
		'port',
		'hostname',
		'localAddress',
		'localPort',
		'remoteAddress',
		'remotePort'
	];
	const keys = [
		...new Set([
			...diagnosticKeys.filter((key) => Reflect.has(error, key)),
			...Object.keys(error)
		])
	]
		// The projection is the error's JSON representation. An SDK's own
		// toJSON would replace it when the plain object is stringified, so
		// it is never copied across.
		.filter((key) => key !== 'toJSON' && !omittedKeys.has(key))
		.slice(0, 64 - Object.keys(result).length);

	for (const key of keys) {
		if (!Object.hasOwn(result, key)) {
			result[key] = Reflect.get(error, key);
		}
	}

	// The projection is redacted by serialiseLogProperties once every error
	// in the record has been projected. Redacting here would hand the raw
	// causes back to LogTape redaction, which copies them.
	return result;
}

// The stringifier truncates values deeper than this, and redaction caps each
// object at the same breadth, so the projection walk stops at the same
// limits instead of reading unbounded diagnostic objects.
const maximumProjectionDepth = 8;
const maximumProjectionBreadth = 64;

/**
Projects every error in a value to a plain object, recursing into plain
objects and arrays to find nested ones. LogTape 2.4.3 redaction copies each
error it traverses and drops its stack, so errors must be projected before
redaction runs; class instances keep their identity here and are left for
the stringifier, so their toJSON methods are never evaluated by this walk.
Shared plain values keep one copy, so a cycle in the input stays a cycle
for the stringifier to report as [Circular].
*/
function projectValue(
	value: unknown,
	projections: WeakMap<Error, Record<string, unknown>>,
	expanded: WeakSet<Record<string, unknown>>,
	copies: Map<object, unknown>,
	depth: number
): unknown {
	if (value instanceof Error) {
		const projected = projectError(value, projections);

		if (!expanded.has(projected)) {
			expanded.add(projected);

			for (const key of Object.keys(projected)) {
				projected[key] = projectValue(
					projected[key],
					projections,
					expanded,
					copies,
					depth + 1
				);
			}
		}

		return projected;
	}

	if (depth >= maximumProjectionDepth) {
		return value;
	}

	if (Array.isArray(value)) {
		const existing = copies.get(value);

		if (existing !== undefined) {
			return existing;
		}

		const copy: unknown[] = [];
		copies.set(value, copy);

		for (const item of value.slice(0, maximumProjectionBreadth)) {
			copy.push(projectValue(item, projections, expanded, copies, depth + 1));
		}

		return copy;
	}

	if (typeof value === 'object' && value !== null) {
		const prototype: unknown = Object.getPrototypeOf(value);

		if (prototype === null || prototype === Object.prototype) {
			const existing = copies.get(value);

			if (existing !== undefined) {
				return existing;
			}

			const copy: Record<string, unknown> = {};
			copies.set(value, copy);

			for (const key of Object.keys(value).slice(0, maximumProjectionBreadth)) {
				copy[key] = projectValue(
					Reflect.get(value, key),
					projections,
					expanded,
					copies,
					depth + 1
				);
			}

			return copy;
		}
	}

	return value;
}

/**
Preserves nested error causes and socket details within diagnostic limits.
Errors are projected to plain objects before redaction, because LogTape
2.4.3 redaction copies errors and drops their stacks; the redacted plain
output is then safe to stringify, and field redaction still replaces
credential bodies before any toJSON method is evaluated.
*/
export function serialiseLogProperties(
	properties: Record<string, unknown>
): Record<string, unknown> {
	const projections = new WeakMap<Error, Record<string, unknown>>();
	const expanded = new WeakSet<Record<string, unknown>>();
	const copies = new Map<object, unknown>();

	try {
		const projected = projectValue(
			prioritiseProperties(properties),
			projections,
			expanded,
			copies,
			0
		) as Record<string, unknown>;
		const text = stringify(
			redactLogProperties(projected),
			function (this: object, key, value: unknown) {
				const original: unknown = Object.getOwnPropertyDescriptor(
					this,
					key
				)?.value;

				if (original instanceof Error) {
					return projectError(original, projections);
				}

				if (typeof value === 'bigint') {
					return `${String(value)}n`;
				}

				return value instanceof Error
					? projectError(value, projections)
					: value;
			}
		);
		const parsed: unknown = JSON.parse(text ?? '{}');

		if (
			typeof parsed !== 'object' ||
			parsed === null ||
			Array.isArray(parsed)
		) {
			return { logSerialisationFailed: true };
		}

		return expandError(Object.fromEntries(Object.entries(parsed)));
	} catch {
		return { logSerialisationFailed: true };
	}
}
