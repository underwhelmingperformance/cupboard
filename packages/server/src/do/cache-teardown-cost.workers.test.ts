import { runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';

import { requestOriginSchema } from '../http/http.ts';
import {
	finishedSpans,
	recordSpans
} from '../observability/span-recorder.test-support.ts';
import {
	bootstrap,
	currentServer,
	namedCache,
	narBytes,
	pushPath,
	resetTestServer,
	runAlarmPass,
	uploadMetadata,
	withoutAlarmArming
} from '../test-support.ts';

import { maintenancePassCursorKey } from './server.ts';

const buildsCache = namedCache('builds');
const origin = requestOriginSchema.parse('https://cache.example');

interface CostSpan {
	readonly name: string;
	readonly operation: unknown;
	readonly hasRowsWritten: boolean;
}

// The RPC and maintenance pass spans that recorded a cost while `body` ran.
async function costSpans(body: () => Promise<void>): Promise<CostSpan[]> {
	recordSpans();
	await body();

	return finishedSpans()
		.filter(
			({ name, attributes }) =>
				['maintenance-pass', 'tenant-rpc'].includes(name) &&
				'cupboard.cost.rows_written' in attributes
		)
		.map(({ name, attributes }) => ({
			name,
			operation: attributes['cupboard.maintenance.pass'] ?? attributes.method,
			hasRowsWritten: Number(attributes['cupboard.cost.rows_written']) > 0
		}));
}

describe('teardown cost', () => {
	beforeEach(resetTestServer);

	it('records the rows of a teardown on the span of its RPC and of its pass', async () => {
		const { token } = await bootstrap({ caches: [{ scope: buildsCache }] });
		await pushPath(token, uploadMetadata({ fileSize: narBytes.byteLength }), {
			cache: buildsCache
		});

		const observed = await withoutAlarmArming(() =>
			runInDurableObject(currentServer(), async (instance, state) => {
				const rpc = await costSpans(() =>
					instance.runCacheTeardown(buildsCache, origin)
				);
				// The teardown pass follows the reconcile pass in the rotation.
				await state.storage.put(maintenancePassCursorKey, 'reconcile');

				return { rpc, pass: await costSpans(() => runAlarmPass(instance)) };
			})
		);

		expect(observed).toStrictEqual({
			rpc: [
				{
					name: 'tenant-rpc',
					operation: 'cache-teardown',
					hasRowsWritten: true
				}
			],
			pass: [
				{
					name: 'maintenance-pass',
					operation: 'teardown',
					hasRowsWritten: true
				}
			]
		});
	});
});
