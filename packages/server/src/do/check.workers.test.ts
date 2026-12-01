import type { CheckReportInput } from '@cupboard/protocol/reports';
import { checkReportSchema } from '@cupboard/protocol/reports';
import { isoTimestamp } from '@cupboard/protocol/scalars';
import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { and, eq } from 'drizzle-orm';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { StatusCodes } from 'http-status-codes';
import { beforeEach, describe, expect, it } from 'vitest';

import {
	activateObjectIncarnation,
	reserveObjectIncarnation
} from '../blob/object-incarnation.ts';
import * as d1Schema from '../db/d1-schema.ts';
import { narInfoObjectKey, narObjectKey } from '../http/http.ts';
import { fixtureTenant } from '../routing/tenant-routing.test-support.ts';
import {
	asOneInvocation,
	authorisedFetch,
	cacheWriteGrants,
	corruptCommittedNarInfo,
	currentNarObjectKey,
	currentServer,
	defaultCache,
	initialise,
	issueServerSignedToken,
	namedCache,
	narBytes,
	narHash,
	pushPath,
	resetTestServer,
	uploadMetadata,
	verifiableNar,
	verifiablePath
} from '../test-support.ts';

import {
	type CheckCursor,
	IntegrityCheckService
} from './integrity-check-service.ts';
import { withSubrequestSlice } from './subrequest-slice.ts';

// The fixture tenant's default cache is the first identity its object records.
const defaultCacheId = 1;
const startOfScan: CheckCursor = { cache: 0, storePathHash: '' };

async function runCheck(
	token: string,
	options: {
		readonly isDeep?: boolean;
		readonly cursor?: CheckCursor;
	} = {}
): Promise<CheckReportInput> {
	const { isDeep = false, cursor = startOfScan } = options;
	const query = new URLSearchParams();

	if (isDeep) {
		query.set('deep', 'true');
	}

	if (cursor.cache !== 0 || cursor.storePathHash !== '') {
		query.set('cursorCache', String(cursor.cache));
		query.set('cursor', cursor.storePathHash);
	}

	const search = query.toString();
	const response = await authorisedFetch(
		search === '' ? '/check' : `/check?${search}`,
		token
	);

	expect(response.status).toBe(StatusCodes.OK);

	return checkReportSchema.parse(await response.json());
}

describe('storage check', () => {
	beforeEach(resetTestServer);

	it('reports NARs with both public and private readable references', async () => {
		const token = await initialise();
		const privateCache = namedCache('shared-access-report');
		const created = await authorisedFetch(
			'/caches/shared-access-report',
			token,
			{
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ access: 'private', priority: 40 })
			}
		);
		expect(created.status).toBe(StatusCodes.OK);
		const { metadata: shared, nar: sharedNar } = await verifiablePath(
			'shared-access-nar',
			{
				storePathHash: 'h'.repeat(32),
				name: 'shared-access'
			}
		);
		const { metadata: privateOnly, nar: privateNar } = await verifiablePath(
			'private-only-nar',
			{
				storePathHash: 'j'.repeat(32),
				name: 'private-only'
			}
		);
		await pushPath(token, shared, { cache: defaultCache(), nar: sharedNar });
		await pushPath(token, shared, { cache: privateCache, nar: sharedNar });
		await pushPath(token, privateOnly, {
			cache: privateCache,
			nar: privateNar
		});

		const response = await authorisedFetch('/check/shared-access', token);
		expect({
			status: response.status,
			body: await response.json()
		}).toStrictEqual({
			status: StatusCodes.OK,
			body: { narHashes: [shared.narHash], cursor: '' }
		});

		const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
		await database
			.update(d1Schema.blobReference)
			.set({ readable: false })
			.where(
				and(
					eq(d1Schema.blobReference.tenant, fixtureTenant),
					eq(d1Schema.blobReference.narHash, shared.narHash),
					eq(d1Schema.blobReference.cacheKind, 'default')
				)
			);
		const revoked = await authorisedFetch('/check/shared-access', token);
		expect({
			status: revoked.status,
			body: await revoked.json()
		}).toStrictEqual({
			status: StatusCodes.OK,
			body: { narHashes: [], cursor: '' }
		});
	});

	it('refuses the shared-access report to a publishing token', async () => {
		await initialise();
		const token = await issueServerSignedToken(cacheWriteGrants());
		const response = await authorisedFetch('/check/shared-access', token);
		expect(response.status).toBe(StatusCodes.FORBIDDEN);
	});

	it.each([{ deep: false }, { deep: true }])(
		'reports no discrepancies for a healthy cache (deep: $deep)',
		async ({ deep }) => {
			const token = await initialise();
			const { metadata: alpha, nar: alphaNar } = await verifiablePath('alpha', {
				storePathHash: 'a'.repeat(32),
				name: 'alpha'
			});
			const { metadata: beta, nar: betaNar } = await verifiablePath('beta', {
				storePathHash: 'b'.repeat(32),
				name: 'beta'
			});

			await pushPath(token, alpha, { cache: defaultCache(), nar: alphaNar });
			await pushPath(token, beta, { cache: defaultCache(), nar: betaNar });

			expect(await runCheck(token, { isDeep: deep })).toStrictEqual({
				narInfosChecked: 2,
				narBlobsChecked: 2,
				cursor: '',
				cursorCache: 0,
				discrepancies: []
			});
		}
	);

	it('resumes after the row a cursor names', async () => {
		const token = await initialise();
		const hashes = ['a', 'b', 'c'] as const;

		for (const letter of hashes) {
			const { metadata, nar } = await verifiablePath(`resume-${letter}`, {
				storePathHash: letter.repeat(32),
				name: `resume-${letter}`
			});
			await pushPath(token, metadata, { cache: defaultCache(), nar });
		}

		const fromStart = await runCheck(token);
		const afterFirst = await runCheck(token, {
			cursor: {
				cache: defaultCacheId,
				storePathHash: 'a'.repeat(32)
			}
		});

		expect({ fromStart, afterFirst }).toStrictEqual({
			fromStart: {
				narInfosChecked: 3,
				narBlobsChecked: 3,
				cursor: '',
				cursorCache: 0,
				discrepancies: []
			},
			afterFirst: {
				narInfosChecked: 2,
				narBlobsChecked: 2,
				cursor: '',
				cursorCache: 0,
				discrepancies: []
			}
		});
	});

	// The page size is injected so three rows make a two-page scan. The cursor
	// names the last row checked, so the second pass starts on the row the first
	// did not reach.
	it('names the last row checked as the cursor of a page', async () => {
		const token = await initialise();
		const hashes = ['a', 'b', 'c'] as const;

		for (const letter of hashes) {
			const { metadata, nar } = await verifiablePath(`page-${letter}`, {
				storePathHash: letter.repeat(32),
				name: `page-${letter}`
			});
			await pushPath(token, metadata, { cache: defaultCache(), nar });
		}

		const passes = await runInDurableObject(
			currentServer(),
			async (instance) => {
				const service = new IntegrityCheckService(instance.context, 2);
				const first = await asOneInvocation(() =>
					service.check(false, startOfScan)
				);
				const second = await asOneInvocation(() =>
					service.check(false, {
						cache: first.cursorCache,
						storePathHash: first.cursor
					})
				);

				return { first, second };
			}
		);

		expect(passes).toStrictEqual({
			first: {
				narInfosChecked: 2,
				narBlobsChecked: 2,
				cursor: 'b'.repeat(32),
				cursorCache: defaultCacheId,
				discrepancies: []
			},
			second: {
				narInfosChecked: 1,
				narBlobsChecked: 1,
				cursor: '',
				cursorCache: 0,
				discrepancies: []
			}
		});
	});

	// The page bounds the rows a pass reads; the slice bounds the R2 calls it
	// makes. A pass that runs out of slice reports the last row it checked, and
	// the next pass starts after it.
	it('stops on its subrequest slice and resumes after the last row it checked', async () => {
		const token = await initialise();

		for (const letter of ['a', 'b', 'c'] as const) {
			const { metadata, nar } = await verifiablePath(`slice-${letter}`, {
				storePathHash: letter.repeat(32),
				name: `slice-${letter}`
			});
			await pushPath(token, metadata, { cache: defaultCache(), nar });
		}

		// Three subrequests buy the pass's one D1 read of the page's blob facts and
		// then one shallow row: its narinfo head and its NAR head. Reading the page
		// itself costs none, being the object's own SQLite. The second pass runs
		// under the whole slice and finishes the scan.
		const passes = await runInDurableObject(
			currentServer(),
			async (instance) => {
				const service = new IntegrityCheckService(instance.context);
				const first = await withSubrequestSlice(
					() => service.check(false, startOfScan),
					{ subrequests: 3, reserve: 0 }
				);
				const second = await withSubrequestSlice(() =>
					service.check(false, {
						cache: first.cursorCache,
						storePathHash: first.cursor
					})
				);

				return { first, second };
			}
		);

		expect(passes).toStrictEqual({
			first: {
				narInfosChecked: 1,
				narBlobsChecked: 1,
				cursor: 'a'.repeat(32),
				cursorCache: defaultCacheId,
				discrepancies: []
			},
			second: {
				narInfosChecked: 2,
				narBlobsChecked: 2,
				cursor: '',
				cursorCache: 0,
				discrepancies: []
			}
		});
	});

	it('reports a missing narinfo R2 object', async () => {
		const token = await initialise();
		const metadata = uploadMetadata({ fileSize: narBytes.byteLength });

		await pushPath(token, metadata);
		await env.BLOBS.delete(
			narInfoObjectKey(fixtureTenant, metadata.storePathHash, {
				kind: 'default'
			})
		);

		expect(await runCheck(token)).toStrictEqual({
			narInfosChecked: 1,
			narBlobsChecked: 1,
			cursor: '',
			cursorCache: 0,
			discrepancies: [
				{
					kind: 'missing-narinfo-object',
					cache: { kind: 'default' },
					storePathHash: metadata.storePathHash,
					narHash: metadata.narHash
				}
			]
		});
	});

	it('reports a missing NAR for every narinfo that references it', async () => {
		const token = await initialise();
		const alpha = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: 'a'.repeat(32),
			name: 'alpha'
		});
		const beta = uploadMetadata({
			fileSize: narBytes.byteLength,
			storePathHash: 'b'.repeat(32),
			name: 'beta'
		});

		await pushPath(token, alpha);
		await pushPath(token, beta);
		await env.BLOBS.delete(await currentNarObjectKey(narHash));

		expect(await runCheck(token)).toStrictEqual({
			narInfosChecked: 2,
			narBlobsChecked: 1,
			cursor: '',
			cursorCache: 0,
			discrepancies: [
				{
					kind: 'missing-nar',
					cache: { kind: 'default' },
					storePathHash: alpha.storePathHash,
					narHash
				},
				{
					kind: 'missing-nar',
					cache: { kind: 'default' },
					storePathHash: beta.storePathHash,
					narHash
				}
			]
		});
	});

	it('reports tampered compressed bytes only during a deep check', async () => {
		const token = await initialise();
		const metadata = uploadMetadata({ fileSize: narBytes.byteLength });

		await pushPath(token, metadata);

		const tampered = new Uint8Array([9, 9, 9, 9]);
		await env.BLOBS.put(await currentNarObjectKey(metadata.narHash), tampered, {
			sha256: await crypto.subtle.digest('SHA-256', tampered)
		});

		expect({
			shallow: await runCheck(token),
			deep: await runCheck(token, { isDeep: true })
		}).toStrictEqual({
			shallow: {
				narInfosChecked: 1,
				narBlobsChecked: 1,
				cursor: '',
				cursorCache: 0,
				discrepancies: []
			},
			deep: {
				narInfosChecked: 1,
				narBlobsChecked: 1,
				cursor: '',
				cursorCache: 0,
				discrepancies: [
					{
						kind: 'file-hash-mismatch',
						cache: { kind: 'default' },
						storePathHash: metadata.storePathHash,
						narHash: metadata.narHash
					}
				]
			}
		});
	});

	it('catches a stored NAR that decompresses to a different hash on a deep check', async () => {
		const token = await initialise();
		const claimed = await verifiableNar('claimed-but-not-stored');
		const { metadata, nar } = await verifiablePath('stored', {
			storePathHash: 'c'.repeat(32),
			name: 'stored'
		});

		await pushPath(token, metadata, { cache: defaultCache(), nar });

		// Store `nar` under the hash for `claimed`, then make the compressed-file
		// metadata consistent with that substitution. Only decompression exposes
		// the incorrect NAR hash.
		const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
		const incarnation = await reserveObjectIncarnation(
			database,
			'nar',
			claimed.narHash
		);
		await env.BLOBS.put(
			narObjectKey(claimed.narHash, incarnation.incarnation),
			nar.narBytes,
			{
				sha256: await crypto.subtle.digest('SHA-256', nar.narBytes)
			}
		);
		await activateObjectIncarnation(
			database,
			'nar',
			claimed.narHash,
			incarnation.incarnation
		);
		await database
			.insert(d1Schema.blobState)
			.values({
				narHash: claimed.narHash,
				fileHash: nar.fileHash,
				fileSize: nar.narBytes.byteLength,
				compression: 'zstd',
				narSize: nar.narSize,
				incarnation: incarnation.incarnation,
				verifiedAt: isoTimestamp(new Date())
			})
			.onConflictDoUpdate({
				target: d1Schema.blobState.narHash,
				set: {
					fileHash: nar.fileHash,
					fileSize: nar.narBytes.byteLength,
					narSize: nar.narSize,
					incarnation: incarnation.incarnation,
					verifiedAt: isoTimestamp(new Date())
				}
			})
			.run();
		await corruptCommittedNarInfo(metadata.storePathHash, {
			narHash: claimed.narHash
		});

		const report = await runCheck(token, { isDeep: true });

		expect(report.discrepancies).toStrictEqual([
			{
				kind: 'nar-hash-mismatch',
				cache: { kind: 'default' },
				storePathHash: metadata.storePathHash,
				narHash: claimed.narHash
			}
		]);
	});

	it('catches a stored NAR that decompresses to a different size on a deep check', async () => {
		const token = await initialise();
		const { metadata, nar } = await verifiablePath('sized', {
			storePathHash: 'd'.repeat(32),
			name: 'sized'
		});

		await pushPath(token, metadata, { cache: defaultCache(), nar });
		await corruptCommittedNarInfo(metadata.storePathHash, {
			narSize: nar.narSize + 4096
		});

		const report = await runCheck(token, { isDeep: true });

		expect(report.discrepancies).toStrictEqual([
			{
				kind: 'nar-size-mismatch',
				cache: { kind: 'default' },
				storePathHash: metadata.storePathHash,
				narHash: nar.narHash
			}
		]);
	});

	it('requires admin scope', async () => {
		await initialise();
		const writeToken = await issueServerSignedToken(cacheWriteGrants());

		const response = await authorisedFetch('/check', writeToken);

		expect(response.status).toBe(StatusCodes.FORBIDDEN);
	});
});
