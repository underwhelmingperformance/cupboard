import { storePathHashSchema } from '@cupboard/nix-store/scalars';
import { StatusCodes } from 'http-status-codes';
import { describe, expect, it } from 'vitest';

import { mergeAvailabilityChunks } from './chunked-availability.ts';

const first = storePathHashSchema.parse('1'.repeat(32));
const second = storePathHashSchema.parse('2'.repeat(32));
const third = storePathHashSchema.parse('3'.repeat(32));
const fourth = storePathHashSchema.parse('4'.repeat(32));
const fifth = storePathHashSchema.parse('5'.repeat(32));

describe('mergeAvailabilityChunks', () => {
	// Each object request answers its own chunk; the merged answer keeps the
	// request order across chunks, and a repeated hash is sent once.
	it('sends each chunk once and merges the answers in request order', async () => {
		const sent: (readonly string[])[] = [];

		const answer = await mergeAvailabilityChunks(
			(chunk) => {
				sent.push(chunk);

				return Promise.resolve(
					Response.json({
						missingStorePathHashes: chunk.filter((hash) => hash !== second)
					})
				);
			},
			[first, second, third, fourth, fifth, first],
			2
		);

		expect({ answer, sent }).toStrictEqual({
			answer: {
				kind: 'answered',
				answer: { missingStorePathHashes: [first, third, fourth, fifth] }
			},
			sent: [[first, second], [third, fourth], [fifth]]
		});
	});

	// The object's refusal includes the status and retry advice that the
	// client needs, so it fails the whole page.
	it('fails the page with the refused chunk', async () => {
		const refusal = new Response('later', {
			status: StatusCodes.SERVICE_UNAVAILABLE,
			headers: { 'retry-after': '5' }
		});

		const result = await mergeAvailabilityChunks(
			(chunk) =>
				Promise.resolve(
					chunk.includes(third)
						? refusal
						: Response.json({ missingStorePathHashes: [] })
				),
			[first, second, third, fourth, fifth],
			2
		);

		expect(result).toStrictEqual({ kind: 'refused', response: refusal });
	});
});
