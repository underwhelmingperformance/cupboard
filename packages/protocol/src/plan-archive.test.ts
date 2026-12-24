import { describe, expect, it } from 'vitest';

import {
	planArchiveIdentitySchema,
	planArchiveRecipientSchema
} from './plan-archive.ts';

const ticket = 'v1.' + 'a'.repeat(64);

describe('planArchiveRecipientSchema', () => {
	it.each([
		// Post-quantum hybrid recipient, as now issued.
		'age1pq1' + 'q'.repeat(1952),
		// X25519 recipient from a ticket issued before the upgrade.
		'age1' + 'q'.repeat(58)
	])('accepts %s…', (recipient) => {
		expect(
			planArchiveRecipientSchema.parse({ ticket, recipient })
		).toStrictEqual({ ticket, recipient });
	});

	it.each([
		'age1pq1' + 'q'.repeat(1951),
		'age1pq1' + 'q'.repeat(1953),
		'age1' + 'q'.repeat(57),
		'age1' + 'Q'.repeat(58)
	])('rejects %s…', (recipient) => {
		expect(() =>
			planArchiveRecipientSchema.parse({ ticket, recipient })
		).toThrow();
	});
});

describe('planArchiveIdentitySchema', () => {
	it.each([
		'AGE-SECRET-KEY-PQ-1' + 'Q'.repeat(58),
		'AGE-SECRET-KEY-1' + 'Q'.repeat(58)
	])('accepts %s…', (identity) => {
		expect(planArchiveIdentitySchema.parse({ identity })).toStrictEqual({
			identity
		});
	});

	it.each([
		'AGE-SECRET-KEY-PQ-1' + 'Q'.repeat(57),
		'AGE-SECRET-KEY-1' + 'q'.repeat(58),
		'AGE-SECRET-KEY-PQ-' + 'Q'.repeat(58)
	])('rejects %s…', (identity) => {
		expect(() => planArchiveIdentitySchema.parse({ identity })).toThrow();
	});
});
