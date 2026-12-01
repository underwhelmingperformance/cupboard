import { isContractProcedure } from '@orpc/contract';
import { describe, expect, it } from 'vitest';

import { operationSchema, publicOperations } from '../grants.ts';

import { controlContract } from './control.ts';
import { readContract, reuseViewReadContract } from './read.ts';
import { tenantContract } from './tenant.ts';

type Declaration = 'requires' | 'derives' | 'both' | 'neither';

function declarationOf(meta: unknown): Declaration {
	const hasDeclaration = (key: string): boolean =>
		typeof meta === 'object' &&
		meta !== null &&
		Reflect.get(meta, key) !== undefined;

	if (hasDeclaration('requires')) {
		return hasDeclaration('derives') ? 'both' : 'requires';
	}

	return hasDeclaration('derives') ? 'derives' : 'neither';
}

/**
The procedures of `contract` that do not declare exactly one of `requires`
and `derives`, with what they declare.
*/
function undeclared(
	contract: object,
	prefix: readonly string[] = []
): [string, Declaration][] {
	return Object.entries(contract).flatMap(
		([key, value]: [string, unknown]): [string, Declaration][] => {
			const path = [...prefix, key];

			if (isContractProcedure(value)) {
				const declaration = declarationOf(value['~orpc'].meta);

				return declaration === 'requires' || declaration === 'derives'
					? []
					: [[path.join('.'), declaration]];
			}

			return typeof value === 'object' && value !== null
				? undeclared(value, path)
				: [];
		}
	);
}

/**
The procedures of `contract` whose required operation a public grant can
include, with their HTTP methods.
*/
function publiclyAuthorised(
	contract: object,
	prefix: readonly string[] = []
): [string, string | undefined][] {
	return Object.entries(contract).flatMap(
		([key, value]: [string, unknown]): [string, string | undefined][] => {
			const path = [...prefix, key];

			if (isContractProcedure(value)) {
				const requires = operationSchema.safeParse(
					Reflect.get(value['~orpc'].meta, 'requires')
				).data;

				return requires !== undefined && publicOperations.includes(requires)
					? [[path.join('.'), value['~orpc'].route.method]]
					: [];
			}

			return typeof value === 'object' && value !== null
				? publiclyAuthorised(value, path)
				: [];
		}
	);
}

describe('procedure authority', () => {
	it.each([
		{ name: 'tenant', contract: tenantContract },
		{ name: 'control', contract: controlContract },
		{ name: 'read', contract: readContract },
		{ name: 'reuse-view read', contract: reuseViewReadContract }
	])(
		'declares either requires or derives on every $name procedure',
		({ contract }) => {
			expect(undeclared(contract)).toStrictEqual([]);
		}
	);

	// The tenant object refuses a public principal before it reads a request
	// body, so every procedure that public grants can authorise must be a GET.
	it.each([
		{
			name: 'tenant',
			contract: tenantContract,
			expected: [
				['buildInputs.read.inDefaultCache', 'GET'],
				['buildInputs.read.inNamedCache', 'GET']
			]
		},
		{ name: 'control', contract: controlContract, expected: [] }
	])(
		'lists the $name procedures that public grants can authorise',
		({ contract, expected }) => {
			expect(publiclyAuthorised(contract)).toStrictEqual(expected);
		}
	);

	// A read probe is authorised from its path before the handler knows which
	// probe the request is for.
	it('declares one authority for every read probe', () => {
		const { missingPaths, pathInfo, attestationInfo } = readContract;
		const view = reuseViewReadContract;

		expect([
			pathInfo['~orpc'].meta,
			attestationInfo['~orpc'].meta,
			view.pathInfo['~orpc'].meta
		]).toStrictEqual([
			missingPaths['~orpc'].meta,
			missingPaths['~orpc'].meta,
			view.missingPaths['~orpc'].meta
		]);
	});
});
