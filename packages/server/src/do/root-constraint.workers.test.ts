import { authorizationDetailsSchema } from '@cupboard/protocol/grants';
import { StatusCodes } from 'http-status-codes';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
	adminGrants,
	authorisedFetch,
	cacheWriteGrants,
	initialise,
	issueServerSignedToken,
	narBytes,
	pushPath,
	resetTestServer,
	uploadMetadata
} from '../test-support.ts';

const targetMetadata = uploadMetadata({ fileSize: narBytes.byteLength });
const target = targetMetadata.storePath;
const orpcErrorBodySchema = z.strictObject({
	defined: z.boolean(),
	code: z.string(),
	status: z.number(),
	message: z.string(),
	data: z.unknown().optional()
});

function orpcErrorBodyShape(body: unknown): {
	readonly defined: boolean;
	readonly code: string;
	readonly status: number;
	readonly data: unknown;
} {
	const parsed = orpcErrorBodySchema.parse(body);

	return {
		defined: parsed.defined,
		code: parsed.code,
		status: parsed.status,
		data: parsed.data
	};
}

function putRoot(token: string, name: string): Promise<Response> {
	return authorisedFetch(`/roots/${encodeURIComponent(name)}`, token, {
		body: JSON.stringify({ targets: [target] }),
		headers: { 'content-type': 'application/json' },
		method: 'PUT'
	});
}

function ensureRoot(token: string, name: string): Promise<Response> {
	return authorisedFetch(`/roots/${encodeURIComponent(name)}/ensure`, token, {
		body: JSON.stringify({ targets: [target] }),
		headers: { 'content-type': 'application/json' },
		method: 'POST'
	});
}

describe('cb_roots enforcement at PUT /roots', () => {
	beforeEach(resetTestServer);

	it('refuses cache-wide root listing from a root-bound token', async () => {
		await initialise();
		const token = await issueServerSignedToken(
			authorizationDetailsSchema.parse([
				{
					type: 'cupboard_cache',
					actions: ['root:list'],
					cache: { kind: 'default' },
					root: 'github:owner/main/'
				}
			]),
			{ subject: 'ci' }
		);
		const response = await authorisedFetch('/roots', token);
		expect({
			status: response.status,
			body: orpcErrorBodyShape(await response.json())
		}).toStrictEqual({
			status: StatusCodes.FORBIDDEN,
			body: {
				defined: true,
				code: 'FORBIDDEN',
				status: StatusCodes.FORBIDDEN,
				data: undefined
			}
		});
	});
	it.each([
		{
			name: 'a root beneath a permitted prefix',
			cbRoots: ['github:owner/'],
			root: 'github:owner/repo'
		},
		{
			name: 'a root equal to a permitted prefix',
			cbRoots: ['github:owner/'],
			root: 'github:owner/'
		},
		{
			name: 'a root equal to an exact permitted name',
			cbRoots: ['github:owner/repo'],
			root: 'github:owner/repo'
		}
	])('lets a write token set $name', async ({ cbRoots, root }) => {
		const admin = await initialise();
		// Activation gates on servability, so the target must be committed first.
		await pushPath(admin, targetMetadata);
		const token = await issueServerSignedToken(
			cacheWriteGrants({ roots: cbRoots }),
			{ subject: 'ci' }
		);

		const response = await putRoot(token, root);

		expect(response.status).toBe(StatusCodes.OK);
	});

	it.each([
		{
			name: 'a root outside its permitted prefix',
			cbRoots: ['github:owner/'],
			root: 'github:other/repo'
		},
		{
			name: 'a sibling of an exact permitted name',
			cbRoots: ['github:owner/repo'],
			root: 'github:owner/repo2'
		},
		{
			name: 'a prefix not delimited by a trailing slash',
			cbRoots: ['github:owner'],
			root: 'github:owner-evil/repo'
		},
		{
			name: 'any root when the write token carries no cb_roots',
			cbRoots: undefined,
			root: 'github:owner/repo'
		},
		{
			name: 'any root when the write token carries an empty cb_roots',
			cbRoots: [],
			root: 'github:owner/repo'
		}
	])('refuses a write token $name', async ({ cbRoots, root }) => {
		await initialise();
		const token = await issueServerSignedToken(
			cacheWriteGrants({ roots: cbRoots ?? [] }),
			{ subject: 'ci' }
		);

		const response = await putRoot(token, root);
		const body = orpcErrorBodyShape(await response.json());

		expect({
			status: response.status,
			body
		}).toStrictEqual({
			status: StatusCodes.FORBIDDEN,
			body: {
				defined: true,
				code: 'FORBIDDEN',
				status: StatusCodes.FORBIDDEN,
				data: undefined
			}
		});
	});

	it('lets an admin token set any root', async () => {
		const admin = await initialise();
		await pushPath(admin, targetMetadata);
		const token = await issueServerSignedToken(adminGrants(), {
			subject: 'owner'
		});

		const response = await putRoot(token, 'github:anything/at-all');

		expect(response.status).toBe(StatusCodes.OK);
	});

	it('applies the same root constraint to ensure', async () => {
		const admin = await initialise();
		await pushPath(admin, targetMetadata);
		const token = await issueServerSignedToken(
			cacheWriteGrants({ roots: ['github:owner/repo'] }),
			{ subject: 'ci' }
		);

		const permitted = await ensureRoot(token, 'github:owner/repo');
		const refused = await ensureRoot(token, 'github:owner/other');

		expect([permitted.status, refused.status]).toStrictEqual([
			StatusCodes.OK,
			StatusCodes.FORBIDDEN
		]);
	});
});
