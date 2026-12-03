import {
	type CacheAccessMode,
	type CacheScope,
	cacheScopeSchema,
	rootNameSchema,
	tenantIdSchema
} from '@cupboard/nix-store/scalars';
import { describe, expect, it } from 'vitest';

import {
	type AuthorizationDetail,
	authorizationDetailSchema,
	authorizationDetailsInSelectorSpelling,
	type CacheAccessLookup,
	cacheOperations,
	controlOperations,
	domainOperations,
	isAccessKeyCovered,
	isAuthorizationDetailCovered,
	isCoveredByToken,
	isEveryTemplateCovered,
	isOperationCoveredForDetail,
	isOperationCoveredForTemplates,
	isOperationPermittedAtIssuance,
	isOperationSatisfiedByPresentedActions,
	type Operation,
	operationSchema,
	type PermittedGrant,
	permittedGrantSchema,
	permittedGrantsInSelectorSpelling,
	type ResourceRequest,
	SelectorTemplateUnrepresentableError,
	storedAuthorizationDetailsSchema,
	storedPermittedGrantsSchema,
	tenantOperations
} from './grants.ts';
import { reuseViewNameSchema } from './reuse-views.ts';

interface ResourceFields {
	cache?: CacheScope;
	root?: string;
	tenant?: string;
}

function resource(fields: ResourceFields): ResourceRequest {
	return {
		...(fields.cache !== undefined && {
			cache: fields.cache
		}),
		...(fields.root !== undefined && {
			root: rootNameSchema.parse(fields.root)
		}),
		...(fields.tenant !== undefined && {
			tenant: tenantIdSchema.parse(fields.tenant)
		})
	};
}

function namedCacheScope(name: string): CacheScope {
	return cacheScopeSchema.parse({ kind: 'named', name });
}

const cacheGrant = authorizationDetailSchema.parse({
	type: 'cupboard_cache',
	actions: ['upload:commit', 'root:set', 'gc:run'],
	cache: { kind: 'named', name: 'pr-123' },
	root: 'pr-123'
});

const prefixRootGrant = authorizationDetailSchema.parse({
	type: 'cupboard_cache',
	actions: ['root:set'],
	cache: { kind: 'named', name: 'main' },
	root: 'github:owner/repo/'
});

const attachRootGrant = authorizationDetailSchema.parse({
	type: 'cupboard_cache',
	actions: ['root:attach'],
	cache: { kind: 'named', name: 'main' },
	root: 'ci'
});

const prefixAttachRootGrant = authorizationDetailSchema.parse({
	type: 'cupboard_cache',
	actions: ['root:attach'],
	cache: { kind: 'named', name: 'main' },
	root: 'github:owner/repo/'
});

const domainGrant = authorizationDetailSchema.parse({
	type: 'cupboard_domain',
	actions: ['signing-key:rotate', 'gc:run']
});

const reuseViewGrant = authorizationDetailSchema.parse({
	type: 'cupboard_domain',
	actions: ['reuse-view:set']
});

const tenantGrant = authorizationDetailSchema.parse({
	type: 'cupboard_tenant',
	actions: ['tenant:suspend'],
	tenant: 'acme'
});

const controlGrant = authorizationDetailSchema.parse({
	type: 'cupboard_control',
	actions: ['control-key:rotate']
});

const wildcard = authorizationDetailSchema.parse({ type: 'cupboard_wildcard' });

describe('isOperationPermittedAtIssuance', () => {
	it.each<[string, Operation[], Operation, boolean]>([
		[
			'a negotiate action permits a requested preview',
			['upload:negotiate'],
			'upload:preview',
			true
		],
		[
			'a preview action does not permit a requested negotiate',
			['upload:preview'],
			'upload:negotiate',
			false
		],
		[
			'a preview action permits a requested preview',
			['upload:preview'],
			'upload:preview',
			true
		],
		[
			'a negotiate action permits a requested negotiate',
			['upload:negotiate'],
			'upload:negotiate',
			true
		],
		[
			'a cache operation permits a cache read',
			['upload:commit'],
			'cache:read',
			true
		],
		[
			'a domain operation does not permit a cache read',
			['signing-key:list'],
			'cache:read',
			false
		],
		[
			'an unrelated action set does not permit a requested preview',
			['upload:commit'],
			'upload:preview',
			false
		],
		[
			'a negotiate action does not permit an unrelated requested operation',
			['upload:negotiate'],
			'upload:commit',
			false
		],
		[
			'a commit action does not permit a requested confirm',
			['upload:commit'],
			'upload:confirm',
			false
		],
		[
			'a confirm action does not permit a requested commit',
			['upload:confirm'],
			'upload:commit',
			false
		],
		[
			'a confirm action permits a requested confirm',
			['upload:confirm'],
			'upload:confirm',
			true
		],
		[
			'a negotiate action does not permit a requested confirm',
			['upload:negotiate'],
			'upload:confirm',
			false
		]
	])('%s', (_name, actions, operation, expected) => {
		expect(isOperationPermittedAtIssuance(actions, operation)).toBe(expected);
	});
});

describe('isOperationSatisfiedByPresentedActions', () => {
	it.each<[string, Operation[], Operation, boolean]>([
		[
			'a negotiate action covers a requested preview',
			['upload:negotiate'],
			'upload:preview',
			true
		],
		[
			'a preview action does not cover a requested negotiate',
			['upload:preview'],
			'upload:negotiate',
			false
		],
		[
			'a preview action covers a requested preview',
			['upload:preview'],
			'upload:preview',
			true
		],
		[
			'a negotiate action covers a requested negotiate',
			['upload:negotiate'],
			'upload:negotiate',
			true
		],
		[
			'a presented cache operation covers a cache read',
			['root:set'],
			'cache:read',
			true
		],
		[
			'a presented domain operation does not cover a cache read',
			['cache:list'],
			'cache:read',
			false
		],
		[
			'an unrelated action set does not cover a requested preview',
			['upload:commit'],
			'upload:preview',
			false
		],
		[
			'a negotiate action does not cover an unrelated requested operation',
			['upload:negotiate'],
			'upload:commit',
			false
		],
		[
			'a commit action does not cover a requested confirm at runtime',
			['upload:commit'],
			'upload:confirm',
			false
		],
		[
			'a confirm action does not cover a requested commit',
			['upload:confirm'],
			'upload:commit',
			false
		],
		[
			'a confirm action covers a requested confirm',
			['upload:confirm'],
			'upload:confirm',
			true
		],
		[
			'a negotiate action does not cover a requested confirm',
			['upload:negotiate'],
			'upload:confirm',
			false
		]
	])('%s', (_name, actions, operation, expected) => {
		expect(isOperationSatisfiedByPresentedActions(actions, operation)).toBe(
			expected
		);
	});
});

// `root:attach` retains paths under a name, which no other operation does, so
// neither implication table may map it to a broader operation. The test below
// pins that structurally: across every operation, the only single-action set
// that reaches a requested `root:attach` is `root:attach` itself.
describe('root:attach implication', () => {
	it.each<
		[string, (actions: readonly Operation[], operation: Operation) => boolean]
	>([
		['at issuance', isOperationPermittedAtIssuance],
		['by presented authority', isOperationSatisfiedByPresentedActions]
	])('is reached only by its own action %s', (_name, isImplied) => {
		const reaching = operationSchema.options.filter((operation) =>
			isImplied([operation], 'root:attach')
		);

		expect(reaching).toStrictEqual(['root:attach']);
	});
});

// Recording build inputs changes which paths collection keeps, so a grant for
// publication must not imply it.
describe('build-inputs:record implication', () => {
	it.each<
		[string, (actions: readonly Operation[], operation: Operation) => boolean]
	>([
		['at issuance', isOperationPermittedAtIssuance],
		['by presented authority', isOperationSatisfiedByPresentedActions]
	])('is reached only by its own action %s', (_name, isImplied) => {
		const reaching = operationSchema.options.filter((operation) =>
			isImplied([operation], 'build-inputs:record')
		);

		expect(reaching).toStrictEqual(['build-inputs:record']);
	});
});

describe('isCoveredByToken', () => {
	it.each<[string, AuthorizationDetail[], Operation, ResourceFields, boolean]>([
		[
			'cache op on the named cache',
			[cacheGrant],
			'upload:commit',
			{ cache: namedCacheScope('pr-123') },
			true
		],
		[
			'cache op on a different cache',
			[cacheGrant],
			'upload:commit',
			{ cache: namedCacheScope('pr-999') },
			false
		],
		[
			'cache op not in the grant actions',
			[cacheGrant],
			'cache:delete',
			{ cache: namedCacheScope('pr-123') },
			false
		],
		[
			'root:set with the exact root',
			[cacheGrant],
			'root:set',
			{ cache: namedCacheScope('pr-123'), root: 'pr-123' },
			true
		],
		[
			'root:set with a non-matching root',
			[cacheGrant],
			'root:set',
			{ cache: namedCacheScope('pr-123'), root: 'main' },
			false
		],
		[
			'root:attach with the exact root',
			[attachRootGrant],
			'root:attach',
			{ cache: namedCacheScope('main'), root: 'ci' },
			true
		],
		[
			'root:attach with a non-matching root',
			[attachRootGrant],
			'root:attach',
			{ cache: namedCacheScope('main'), root: 'other' },
			false
		],
		[
			'root:attach within a trailing-slash prefix',
			[prefixAttachRootGrant],
			'root:attach',
			{
				cache: namedCacheScope('main'),
				root: 'github:owner/repo/pr-1'
			},
			true
		],
		[
			'root:attach outside the prefix',
			[prefixAttachRootGrant],
			'root:attach',
			{
				cache: namedCacheScope('main'),
				root: 'github:owner/other/pr-1'
			},
			false
		],
		[
			'a commit grant does not cover root:attach on its own root',
			[cacheGrant],
			'root:attach',
			{ cache: namedCacheScope('pr-123'), root: 'pr-123' },
			false
		],
		[
			'root:set within a trailing-slash prefix',
			[prefixRootGrant],
			'root:set',
			{
				cache: namedCacheScope('main'),
				root: 'github:owner/repo/pr-1'
			},
			true
		],
		[
			'root:set outside the prefix',
			[prefixRootGrant],
			'root:set',
			{
				cache: namedCacheScope('main'),
				root: 'github:owner/other/pr-1'
			},
			false
		],
		[
			'domain op, deployment-wide',
			[domainGrant],
			'signing-key:rotate',
			{},
			true
		],
		['domain gc:run, deployment-wide', [domainGrant], 'gc:run', {}, true],
		[
			'domain grant does not cover a per-cache gc:run',
			[domainGrant],
			'gc:run',
			{ cache: namedCacheScope('c') },
			false
		],
		[
			'domain reuse-view:set, deployment-wide',
			[reuseViewGrant],
			'reuse-view:set',
			{},
			true
		],
		[
			'domain reuse-view:set does not cover a per-cache resource',
			[reuseViewGrant],
			'reuse-view:set',
			{ cache: namedCacheScope('c') },
			false
		],
		[
			'domain reuse-view:set does not cover a different reuse-view op',
			[reuseViewGrant],
			'reuse-view:remove',
			{},
			false
		],
		[
			'cache grant covers a per-cache gc:run',
			[cacheGrant],
			'gc:run',
			{ cache: namedCacheScope('pr-123') },
			true
		],
		[
			'cache grant does not cover a deployment-wide gc:run',
			[cacheGrant],
			'gc:run',
			{},
			false
		],
		[
			'tenant op on the named tenant',
			[tenantGrant],
			'tenant:suspend',
			{ tenant: 'acme' },
			true
		],
		[
			'tenant op on a different tenant',
			[tenantGrant],
			'tenant:suspend',
			{ tenant: 'other' },
			false
		],
		[
			'control op, resource-free',
			[controlGrant],
			'control-key:rotate',
			{},
			true
		],
		[
			'a negotiate grant covers a requested preview on the same cache',
			[
				authorizationDetailSchema.parse({
					type: 'cupboard_cache',
					actions: ['upload:negotiate'],
					cache: { kind: 'named', name: 'pr-123' }
				})
			],
			'upload:preview',
			{ cache: namedCacheScope('pr-123') },
			true
		],
		[
			'a preview-only grant does not cover a requested negotiate',
			[
				authorizationDetailSchema.parse({
					type: 'cupboard_cache',
					actions: ['upload:preview'],
					cache: { kind: 'named', name: 'pr-123' }
				})
			],
			'upload:negotiate',
			{ cache: namedCacheScope('pr-123') },
			false
		],
		[
			'a commit grant does not cover a requested confirm on the same cache',
			[cacheGrant],
			'upload:confirm',
			{ cache: namedCacheScope('pr-123') },
			false
		],
		[
			'a confirm-only grant does not cover a requested commit',
			[
				authorizationDetailSchema.parse({
					type: 'cupboard_cache',
					actions: ['upload:confirm'],
					cache: { kind: 'named', name: 'pr-123' }
				})
			],
			'upload:commit',
			{ cache: namedCacheScope('pr-123') },
			false
		],
		[
			'wildcard covers a cache op',
			[wildcard],
			'upload:commit',
			{ cache: namedCacheScope('x') },
			true
		],
		[
			'wildcard covers a control op',
			[wildcard],
			'tenant:remove',
			{ tenant: 'x' },
			true
		],
		[
			'no grants covers nothing',
			[],
			'upload:commit',
			{ cache: namedCacheScope('x') },
			false
		]
	])('%s', (_name, grants, operation, resourceFields, expected) => {
		expect(isCoveredByToken(grants, operation, resource(resourceFields))).toBe(
			expected
		);
	});
});

describe('isAuthorizationDetailCovered', () => {
	const wildcardOnly = [wildcard];
	const cacheOnly = [cacheGrant];

	it.each<[string, AuthorizationDetail[], AuthorizationDetail, boolean]>([
		[
			'a subset of the presented cache grant is covered',
			cacheOnly,
			authorizationDetailSchema.parse({
				type: 'cupboard_cache',
				actions: ['upload:commit'],
				cache: { kind: 'named', name: 'pr-123' },
				root: 'pr-123'
			}),
			true
		],
		[
			'an operation the presented grant lacks is not covered',
			cacheOnly,
			authorizationDetailSchema.parse({
				type: 'cupboard_cache',
				actions: ['narinfo:delete'],
				cache: { kind: 'named', name: 'pr-123' }
			}),
			false
		],
		[
			'another cache is not covered',
			cacheOnly,
			authorizationDetailSchema.parse({
				type: 'cupboard_cache',
				actions: ['upload:commit'],
				cache: { kind: 'named', name: 'pr-999' }
			}),
			false
		],
		[
			'a wildcard request needs a presented wildcard',
			cacheOnly,
			wildcard,
			false
		],
		['a presented wildcard covers any detail', wildcardOnly, cacheGrant, true]
	])('%s', (_name, presented, requested, expected) => {
		expect(isAuthorizationDetailCovered(presented, requested)).toBe(expected);
	});
});

describe('authorizationDetailSchema', () => {
	it('accepts a concrete cache grant', () => {
		expect(authorizationDetailSchema.safeParse(cacheGrant).success).toBe(true);
	});

	it('rejects a cache operation under a domain grant', () => {
		expect(
			authorizationDetailSchema.safeParse({
				type: 'cupboard_domain',
				actions: ['upload:commit']
			}).success
		).toBe(false);
	});

	it('rejects an empty actions array', () => {
		expect(
			authorizationDetailSchema.safeParse({
				type: 'cupboard_cache',
				actions: [],
				cache: { kind: 'named', name: 'c' }
			}).success
		).toBe(false);
	});

	it('accepts a bare wildcard', () => {
		expect(
			authorizationDetailSchema.safeParse({ type: 'cupboard_wildcard' }).success
		).toBe(true);
	});
});

describe('permittedGrantSchema', () => {
	const captureBinding = {
		kind: 'named',
		equalsTemplate: 'pr-{pull_request_number}',
		substitutions: {
			pull_request_number: {
				claim: 'ref',
				capture: {
					pattern: String.raw`^refs/pull/(?<pull_request_number>\d+)/merge$`,
					group: 'pull_request_number'
				}
			}
		},
		validate: 'cacheName'
	};

	it('accepts a templated cache grant with an explicit root template', () => {
		expect(
			permittedGrantSchema.safeParse({
				type: 'cupboard_cache',
				actions: ['upload:commit', 'root:set'],
				resources: {
					cache: captureBinding,
					root: {
						equalsTemplate: 'pr-{pull_request_number}',
						substitutions: captureBinding.substitutions,
						validate: 'rootName'
					}
				}
			}).success
		).toBe(true);
	});

	it.each([
		[
			'a cache binding',
			{
				type: 'cupboard_cache',
				actions: ['upload:commit'],
				resources: {
					cache: {
						kind: 'named',
						equalsTemplate: 'pr-{n}',
						exact: 'pr-1',
						substitutions: { n: { claim: 'ref' } },
						validate: 'cacheName'
					}
				}
			},
			'Set exactly one of equalsTemplate and exact'
		],
		[
			'a root binding',
			{
				type: 'cupboard_cache',
				actions: ['root:set'],
				resources: {
					cache: { kind: 'named', exact: 'pr-1', validate: 'cacheName' },
					root: {
						equalsTemplate: 'root-{n}',
						exact: 'root-1',
						substitutions: { n: { claim: 'ref' } },
						validate: 'rootName'
					}
				}
			},
			'Set exactly one of equalsTemplate and exact'
		],
		[
			'a tenant binding',
			{
				type: 'cupboard_tenant',
				actions: ['tenant:suspend'],
				resources: {
					tenant: {
						equalsTemplate: 'tenant-{n}',
						exact: 'tenant-1',
						substitutions: { n: { claim: 'sub' } },
						validate: 'tenant'
					}
				}
			},
			'Set exactly one of equalsTemplate and exact'
		]
	])('reports the valid sources for %s', (_name, value, expected) => {
		const result = permittedGrantSchema.safeParse(value);

		expect(
			result.success ? [] : result.error.issues.map((issue) => issue.message)
		).toStrictEqual([expected]);
	});

	it('rejects a template variable with no substitution', () => {
		expect(
			permittedGrantSchema.safeParse({
				type: 'cupboard_cache',
				actions: ['upload:commit'],
				resources: {
					cache: {
						kind: 'named',
						equalsTemplate: 'pr-{missing}',
						validate: 'cacheName'
					}
				}
			}).success
		).toBe(false);
	});

	it('accepts a domain grant with no resources', () => {
		expect(
			permittedGrantSchema.safeParse({
				type: 'cupboard_domain',
				actions: ['signing-key:rotate']
			}).success
		).toBe(true);
	});
});

describe('storedPermittedGrantsSchema', () => {
	const cacheResources = {
		cache: { exact: 'owner-ci', kind: 'named', validate: 'cacheName' }
	};
	const upgradedCacheResources = {
		cache: { kind: 'named', exact: 'owner-ci', validate: 'cacheName' }
	};

	it('strips a retired action a rule was persisted with', () => {
		const parsed = storedPermittedGrantsSchema.parse([
			{
				type: 'cupboard_cache',
				actions: ['upload:negotiate', 'upload:prepare', 'upload:commit'],
				resources: cacheResources
			}
		]);

		expect(parsed).toStrictEqual([
			{
				type: 'cupboard_cache',
				actions: ['upload:negotiate', 'upload:commit'],
				resources: upgradedCacheResources
			}
		]);
	});

	it('strips the removed read-credential operations from a control rule', () => {
		const tenant = { tenant: { exact: 'acme', validate: 'tenant' } };
		const parsed = storedPermittedGrantsSchema.parse([
			{
				type: 'cupboard_tenant',
				actions: [
					'tenant:suspend',
					'tenant:rotate-read-credential',
					'tenant:clear-read-credential',
					'tenant:rotate-cache-read-credential',
					'tenant:clear-cache-read-credential'
				],
				resources: tenant
			},
			{
				type: 'cupboard_control',
				actions: ['tenant:rotate-read-credential']
			}
		]);

		expect(parsed).toStrictEqual([
			{
				type: 'cupboard_tenant',
				actions: ['tenant:suspend'],
				resources: tenant
			}
		]);
	});

	it('drops a grant left with no recognised action', () => {
		const parsed = storedPermittedGrantsSchema.parse([
			{
				type: 'cupboard_cache',
				actions: ['attestation:prepare'],
				resources: cacheResources
			},
			{
				type: 'cupboard_cache',
				actions: ['upload:commit'],
				resources: cacheResources
			}
		]);

		expect(parsed).toStrictEqual([
			{
				type: 'cupboard_cache',
				actions: ['upload:commit'],
				resources: upgradedCacheResources
			}
		]);
	});

	it.each([
		[
			'a named cache',
			{ exact: 'owner-ci', validate: 'cacheName' },
			{ kind: 'named', exact: 'owner-ci', validate: 'cacheName' }
		],
		[
			'the default cache',
			{ exact: '_default', validate: 'cacheName' },
			{ kind: 'default' }
		],
		[
			'a private cache',
			{ exact: '_private-owner-ci', validate: 'cacheName' },
			{ kind: 'named', exact: 'owner-ci', validate: 'cacheName' }
		],
		[
			'a templated cache',
			{
				equalsTemplate: 'pr-{n}',
				substitutions: { n: { claim: 'ref' } },
				validate: 'cacheName'
			},
			{
				kind: 'named',
				equalsTemplate: 'pr-{n}',
				substitutions: { n: { claim: 'ref' } },
				validate: 'cacheName'
			}
		],
		[
			'a templated private cache',
			{
				equalsTemplate: '_private-pr-{n}',
				substitutions: { n: { claim: 'ref' } },
				validate: 'cacheName'
			},
			{
				kind: 'named',
				equalsTemplate: 'pr-{n}',
				substitutions: { n: { claim: 'ref' } },
				validate: 'cacheName'
			}
		],
		[
			'the default cache as a template',
			{ equalsTemplate: '_default', validate: 'cacheName' },
			{ kind: 'default' }
		]
	])('upgrades a binding stored for %s', (_name, stored, expected) => {
		const parsed = storedPermittedGrantsSchema.parse([
			{
				type: 'cupboard_cache',
				actions: ['upload:commit'],
				resources: { cache: stored }
			}
		]);

		expect(parsed).toStrictEqual([
			{
				type: 'cupboard_cache',
				actions: ['upload:commit'],
				resources: { cache: expected }
			}
		]);
	});

	it('passes a wildcard grant through untouched', () => {
		const grants = [{ type: 'cupboard_wildcard' }];

		expect(storedPermittedGrantsSchema.parse(grants)).toStrictEqual(grants);
	});
});

describe('selector spelling', () => {
	// The access each named cache has in the tenant the grant is stored for.
	const tenantCaches: Record<string, CacheAccessMode> = {
		ci: 'private',
		docs: 'public'
	};
	const accessOf: CacheAccessLookup = (name) => tenantCaches[name];
	const root = { exact: 'pr-1', validate: 'rootName' };
	const substitutions = { n: { claim: 'ref' } };

	it.each([
		[
			'the default cache',
			{ kind: 'default' },
			{ exact: '_default', validate: 'cacheName' }
		],
		[
			'a public named cache',
			{ kind: 'named', exact: 'docs', validate: 'cacheName' },
			{ exact: 'docs', validate: 'cacheName' }
		],
		[
			'a private named cache',
			{ kind: 'named', exact: 'ci', validate: 'cacheName' },
			{ exact: '_private-ci', validate: 'cacheName' }
		],
		[
			'a cache the tenant does not hold',
			{ kind: 'named', exact: 'absent', validate: 'cacheName' },
			{ exact: 'absent', validate: 'cacheName' }
		],
		[
			'a templated cache',
			{
				kind: 'named',
				equalsTemplate: 'pr-{n}',
				substitutions,
				validate: 'cacheName'
			},
			{ equalsTemplate: 'pr-{n}', substitutions, validate: 'cacheName' }
		]
	])(
		'spells a rule binding for %s as a selector and reads it back',
		(_name, binding, spelled) => {
			const grants = storedPermittedGrantsSchema.parse([
				{
					type: 'cupboard_cache',
					actions: ['upload:commit'],
					resources: { cache: binding, root }
				}
			]);
			const stored = permittedGrantsInSelectorSpelling(grants, accessOf);

			expect({
				stored,
				read: storedPermittedGrantsSchema.parse(stored)
			}).toStrictEqual({
				stored: [
					{
						type: 'cupboard_cache',
						actions: ['upload:commit'],
						resources: { cache: spelled, root }
					},
					...('equalsTemplate' in spelled
						? [
								{
									type: 'cupboard_cache',
									actions: ['upload:commit'],
									resources: {
										cache: {
											...spelled,
											equalsTemplate: `_private-${spelled.equalsTemplate}`
										},
										root
									}
								}
							]
						: 'exact' in spelled && spelled.exact === 'absent'
							? [
									{
										type: 'cupboard_cache',
										actions: ['upload:commit'],
										resources: {
											cache: { ...spelled, exact: '_private-absent' },
											root
										}
									}
								]
							: [])
				],
				read: grants
			});
		}
	);

	it('refuses a template whose private selector exceeds the predecessor limit', () => {
		const grants = storedPermittedGrantsSchema.parse([
			{
				type: 'cupboard_cache',
				actions: ['upload:commit'],
				resources: {
					cache: {
						kind: 'named',
						equalsTemplate: 'a'.repeat(248) + '{n}',
						substitutions,
						validate: 'cacheName'
					}
				}
			}
		]);
		expect(() => permittedGrantsInSelectorSpelling(grants, accessOf)).toThrow(
			SelectorTemplateUnrepresentableError
		);
	});

	it('preserves both access modes when storing a cache template for a predecessor', () => {
		const grants = storedPermittedGrantsSchema.parse([
			{
				type: 'cupboard_cache',
				actions: ['upload:commit'],
				resources: {
					cache: {
						kind: 'named',
						equalsTemplate: 'ci-{n}',
						substitutions,
						validate: 'cacheName'
					}
				}
			}
		]);
		const stored = permittedGrantsInSelectorSpelling(grants, accessOf);
		expect({
			stored,
			read: storedPermittedGrantsSchema.parse(stored)
		}).toStrictEqual({
			stored: ['ci-{n}', '_private-ci-{n}'].map((equalsTemplate) => ({
				type: 'cupboard_cache',
				actions: ['upload:commit'],
				resources: {
					cache: { equalsTemplate, substitutions, validate: 'cacheName' }
				}
			})),
			read: grants
		});
	});

	it('leaves grants without cache bindings unchanged', () => {
		const grants = storedPermittedGrantsSchema.parse([
			{ type: 'cupboard_wildcard' },
			{ type: 'cupboard_domain', actions: ['gc:run'] },
			{
				type: 'cupboard_tenant',
				actions: ['tenant:suspend'],
				resources: { tenant: { exact: 'acme', validate: 'tenant' } }
			}
		]);

		expect(permittedGrantsInSelectorSpelling(grants, accessOf)).toStrictEqual(
			grants
		);
	});

	it.each([
		['the default cache', { kind: 'default' }, '_default'],
		['a public named cache', namedCacheScope('docs'), 'docs'],
		['a private named cache', namedCacheScope('ci'), '_private-ci'],
		['a cache the tenant does not hold', namedCacheScope('absent'), 'absent']
	])(
		'spells an issued grant for %s as a selector and reads it back',
		(_name, cache, selector) => {
			const grants = [
				authorizationDetailSchema.parse({
					type: 'cupboard_cache',
					actions: ['upload:commit'],
					cache,
					root: 'pr-1'
				}),
				wildcard
			];
			const stored = authorizationDetailsInSelectorSpelling(grants, accessOf);

			expect({
				stored,
				read: storedAuthorizationDetailsSchema.parse(stored)
			}).toStrictEqual({
				stored: [
					{
						type: 'cupboard_cache',
						actions: ['upload:commit'],
						cache: selector,
						root: 'pr-1'
					},
					...(selector === 'absent'
						? [
								{
									type: 'cupboard_cache',
									actions: ['upload:commit'],
									cache: '_private-absent',
									root: 'pr-1'
								}
							]
						: []),
					wildcard
				],
				read: grants
			});
		}
	);
});

describe('root selectors apply to root operations', () => {
	it('permits a deliberately cache-wide root-list grant', () => {
		const detail = authorizationDetailSchema.parse({
			type: 'cupboard_cache',
			actions: ['root:list'],
			cache: { kind: 'default' }
		});
		expect({
			route: isCoveredByToken([detail], 'root:list', {
				cache: { kind: 'default' }
			}),
			attenuation: isAuthorizationDetailCovered([detail], detail)
		}).toStrictEqual({ route: true, attenuation: true });
	});

	it.each([
		{ operation: 'root:list', root: undefined, expected: false },
		{ operation: 'upload:commit', root: undefined, expected: true },
		{ operation: 'root:set', root: 'github:owner/main/result', expected: true },
		{
			operation: 'root:list',
			root: 'github:owner/main/result',
			expected: true
		},
		{ operation: 'root:set', root: 'github:other/result', expected: false }
	] as const)(
		'checks $operation for $root at the route and during attenuation',
		({ operation, root, expected }) => {
			const bound = authorizationDetailSchema.parse({
				type: 'cupboard_cache',
				actions: ['root:list', 'root:set', 'upload:commit'],
				cache: { kind: 'default' },
				root: 'github:owner/main/'
			});
			const requested = authorizationDetailSchema.parse({
				type: 'cupboard_cache',
				actions: [operation],
				cache: { kind: 'default' },
				...(root !== undefined && { root })
			});
			expect({
				route: isCoveredByToken([bound], operation, {
					cache: { kind: 'default' },
					...(root !== undefined && { root: rootNameSchema.parse(root) })
				}),
				attenuation: isAuthorizationDetailCovered([bound], requested)
			}).toStrictEqual({ route: expected, attenuation: expected });
		}
	);
});

// A cache grant and a request both use the same cache scope. These cases cover
// both scopes against both requests, so a scope that matched the wrong cache
// would appear as a crossed pair rather than a single missing case.
describe('cache scopes in issued grants', () => {
	const scopes = {
		default: cacheScopeSchema.parse({ kind: 'default' }),
		named: cacheScopeSchema.parse({ kind: 'named', name: 'builds' })
	};

	const cases: {
		readonly name: string;
		readonly scope: keyof typeof scopes;
		readonly cache: CacheScope;
		readonly covered: boolean;
	}[] = [
		{
			name: 'the default scope covers the default cache',
			scope: 'default',
			cache: scopes.default,
			covered: true
		},
		{
			name: 'the default scope refuses a named cache',
			scope: 'default',
			cache: scopes.named,
			covered: false
		},
		{
			name: 'a named scope covers that cache',
			scope: 'named',
			cache: scopes.named,
			covered: true
		},
		{
			name: 'a named scope refuses the default cache',
			scope: 'named',
			cache: scopes.default,
			covered: false
		},
		{
			name: 'a named scope refuses another name',
			scope: 'named',
			cache: namedCacheScope('releases'),
			covered: false
		}
	];

	it.each(cases)('$name', ({ scope, cache, covered }) => {
		const grant = authorizationDetailSchema.parse({
			type: 'cupboard_cache',
			actions: ['upload:commit'],
			cache: scopes[scope]
		});

		expect(
			isCoveredByToken([grant], 'upload:commit', resource({ cache }))
		).toBe(covered);
	});

	it('refuses a grant whose cache is still a plain string', () => {
		expect(
			authorizationDetailSchema.safeParse({
				type: 'cupboard_cache',
				actions: ['upload:commit'],
				cache: 'builds'
			}).success
		).toBe(false);
	});
});

describe('content-read grants', () => {
	it('authorises one cache without implying metadata or write access', () => {
		const grant = authorizationDetailSchema.parse({
			type: 'cupboard_cache',
			actions: ['cache:content-read'],
			cache: { kind: 'named', name: 'builds' }
		});
		const scope = { cache: namedCacheScope('builds') };

		expect({
			content: isCoveredByToken([grant], 'cache:content-read', scope),
			metadata: isCoveredByToken([grant], 'cache:read', scope),
			write: isCoveredByToken([grant], 'upload:commit', scope),
			otherCache: isCoveredByToken([grant], 'cache:content-read', {
				cache: namedCacheScope('other')
			}),
			writeGrantReads: isCoveredByToken([cacheGrant], 'cache:content-read', {
				cache: namedCacheScope('pr-123')
			})
		}).toStrictEqual({
			content: true,
			metadata: false,
			write: false,
			otherCache: false,
			writeGrantReads: false
		});
	});

	it('authorises only the selected reuse view', () => {
		const grant = authorizationDetailSchema.parse({
			type: 'cupboard_view',
			actions: ['view:content-read'],
			view: 'sources'
		});
		const view = reuseViewNameSchema.parse('sources');

		expect({
			view: isCoveredByToken([grant], 'view:content-read', { view }),
			otherView: isCoveredByToken([grant], 'view:content-read', {
				view: reuseViewNameSchema.parse('other')
			}),
			cache: isCoveredByToken([grant], 'cache:content-read', {
				cache: namedCacheScope('builds')
			}),
			attenuation: isAuthorizationDetailCovered([grant], grant)
		}).toStrictEqual({
			view: true,
			otherView: false,
			cache: false,
			attenuation: true
		});
	});

	it('rejects a root selector on cache content-read grants', () => {
		expect(
			authorizationDetailSchema.safeParse({
				type: 'cupboard_cache',
				actions: ['cache:content-read'],
				cache: { kind: 'default' },
				root: 'main'
			}).success
		).toBe(false);
	});
	it.each(['access-key:create', 'access-key:list', 'access-key:delete'])(
		'rejects a root selector on a grant or rule that lists %s',
		(operation) => {
			expect({
				detail: authorizationDetailSchema.safeParse({
					type: 'cupboard_cache',
					actions: ['root:set', operation],
					cache: { kind: 'default' },
					root: 'main'
				}).success,
				rule: permittedGrantSchema.safeParse({
					type: 'cupboard_cache',
					actions: ['root:set', operation],
					resources: {
						cache: { kind: 'default' },
						root: { exact: 'main', validate: 'rootName' }
					}
				}).success
			}).toStrictEqual({ detail: false, rule: false });
		}
	);
});

it.each([
	{ binding: { pattern: '^pr-[0-9]+$' }, accepted: true },
	{ binding: { pattern: 'pr-[0-9]+' }, accepted: false },
	{ binding: { pattern: '^pr-(?=7)[0-9]+$' }, accepted: false },
	{ binding: { pattern: '^' + 'x'.repeat(512) + '$' }, accepted: false },
	{ binding: { pattern: '^pr-[0-9]+$', exact: 'pr-7' }, accepted: false },
	{
		binding: { pattern: '^pr-[0-9]+$', equalsTemplate: 'pr-{n}' },
		accepted: false
	},
	{ binding: { pattern: '^pr-[0-9]+$', substitutions: {} }, accepted: false }
])('validates named-cache pattern $binding', ({ binding, accepted }) => {
	expect(
		permittedGrantSchema.safeParse({
			type: 'cupboard_cache',
			actions: ['cache:close'],
			resources: { cache: { kind: 'named', ...binding, validate: 'cacheName' } }
		}).success
	).toBe(accepted);
});

it.each([
	{ operation: 'cache:close', explicitRead: false, permitted: true },
	{ operation: 'cache:read', explicitRead: false, permitted: false },
	{ operation: 'cache:content-read', explicitRead: false, permitted: false },
	{ operation: 'cache:close', explicitRead: true, permitted: true },
	{ operation: 'cache:read', explicitRead: true, permitted: true },
	{ operation: 'cache:content-read', explicitRead: true, permitted: false }
] as const)(
	'checks close-only $operation authority (explicit metadata read: $explicitRead)',
	({ operation, explicitRead, permitted }) => {
		const cache = namedCacheScope('pr-7');
		const actions: Operation[] = explicitRead
			? ['cache:close', 'cache:read']
			: ['cache:close'];
		const grant = authorizationDetailSchema.parse({
			type: 'cupboard_cache',
			cache,
			actions
		});
		const requested = authorizationDetailSchema.parse({
			...grant,
			actions: [operation]
		});
		expect({
			issuance: isOperationPermittedAtIssuance(actions, operation),
			presented: isCoveredByToken([grant], operation, { cache }),
			attenuation: isAuthorizationDetailCovered([grant], requested)
		}).toStrictEqual({
			issuance: permitted,
			presented: permitted,
			attenuation: permitted
		});
	}
);

describe('session operations', () => {
	const otherDomainOperations = domainOperations.filter(
		(operation) => !operation.startsWith('session:')
	);
	const acme = tenantIdSchema.parse('acme');

	it.each(['session:list', 'session:revoke'] as const)(
		'grants %s only through a wildcard or an explicit domain grant',
		(operation) => {
			expect({
				wildcard: isCoveredByToken(
					[{ type: 'cupboard_wildcard' }],
					operation,
					{}
				),
				explicit: isCoveredByToken(
					[{ type: 'cupboard_domain', actions: [operation] }],
					operation,
					{}
				),
				otherDomain: isCoveredByToken(
					[{ type: 'cupboard_domain', actions: otherDomainOperations }],
					operation,
					{}
				),
				cache: isCoveredByToken(
					[
						{
							type: 'cupboard_cache',
							actions: [...cacheOperations],
							cache: { kind: 'default' }
						}
					],
					operation,
					{ cache: { kind: 'default' } }
				),
				tenant: isCoveredByToken(
					[
						{
							type: 'cupboard_tenant',
							actions: [...tenantOperations],
							tenant: acme
						}
					],
					operation,
					{ tenant: acme }
				),
				control: isCoveredByToken(
					[{ type: 'cupboard_control', actions: [...controlOperations] }],
					operation,
					{}
				)
			}).toStrictEqual({
				wildcard: true,
				explicit: true,
				otherDomain: false,
				cache: false,
				tenant: false,
				control: false
			});
		}
	);
});

describe('control session operations', () => {
	const otherControlOperations = controlOperations.filter(
		(operation) => !operation.startsWith('control-session:')
	);

	it.each(['control-session:list', 'control-session:revoke'] as const)(
		'grants %s only through a wildcard or an explicit control grant',
		(operation) => {
			expect({
				wildcard: isCoveredByToken(
					[{ type: 'cupboard_wildcard' }],
					operation,
					{}
				),
				explicit: isCoveredByToken(
					[{ type: 'cupboard_control', actions: [operation] }],
					operation,
					{}
				),
				otherControl: isCoveredByToken(
					[{ type: 'cupboard_control', actions: otherControlOperations }],
					operation,
					{}
				),
				domain: isCoveredByToken(
					[{ type: 'cupboard_domain', actions: [...domainOperations] }],
					operation,
					{}
				)
			}).toStrictEqual({
				wildcard: true,
				explicit: true,
				otherControl: false,
				domain: false
			});
		}
	);
});

describe('access-key operations', () => {
	const builds = namedCacheScope('builds');
	const other = namedCacheScope('other');

	it.each([
		'access-key:create',
		'access-key:list',
		'access-key:delete'
	] as const)(
		'covers %s for the cache or domain that a grant selects',
		(operation) => {
			const grant = authorizationDetailSchema.parse({
				type: 'cupboard_cache',
				cache: builds,
				actions: [operation]
			});

			expect({
				wildcard: isCoveredByToken(
					[{ type: 'cupboard_wildcard' }],
					operation,
					{}
				),
				domain: isCoveredByToken(
					[{ type: 'cupboard_domain', actions: [operation] }],
					operation,
					{}
				),
				sameCache: isCoveredByToken([grant], operation, { cache: builds }),
				otherCache: isCoveredByToken([grant], operation, { cache: other }),
				domainFromCache: isCoveredByToken([grant], operation, {}),
				metadataRead: isCoveredByToken([grant], 'cache:read', {
					cache: builds
				})
			}).toStrictEqual({
				wildcard: true,
				domain: true,
				sameCache: true,
				otherCache: false,
				domainFromCache: false,
				metadataRead: false
			});
		}
	);
});

describe('isOperationCoveredForDetail', () => {
	const builds = namedCacheScope('builds');
	const keyCreationInBuilds = authorizationDetailSchema.parse({
		type: 'cupboard_cache',
		cache: builds,
		actions: ['access-key:create']
	});
	const keyCreationInDomain = authorizationDetailSchema.parse({
		type: 'cupboard_domain',
		actions: ['access-key:create']
	});

	it.each<{
		readonly name: string;
		readonly grants: AuthorizationDetail[];
		readonly detail: AuthorizationDetail;
		readonly covered: boolean;
	}>([
		{
			name: 'a cache grant for a detail in the same cache',
			grants: [keyCreationInBuilds],
			detail: authorizationDetailSchema.parse({
				type: 'cupboard_cache',
				cache: builds,
				root: 'release/',
				actions: ['root:set']
			}),
			covered: true
		},
		{
			name: 'a cache grant for a detail in another cache',
			grants: [keyCreationInBuilds],
			detail: {
				type: 'cupboard_cache',
				cache: { kind: 'default' },
				actions: ['cache:content-read']
			},
			covered: false
		},
		{
			name: 'a domain grant for a domain detail',
			grants: [keyCreationInDomain],
			detail: { type: 'cupboard_domain', actions: ['session:list'] },
			covered: true
		},
		{
			name: 'a domain grant for a cache detail',
			grants: [keyCreationInDomain],
			detail: {
				type: 'cupboard_cache',
				cache: builds,
				actions: ['cache:read']
			},
			covered: false
		},
		{
			name: 'a domain grant for a view detail',
			grants: [keyCreationInDomain],
			detail: {
				type: 'cupboard_view',
				view: reuseViewNameSchema.parse('shared'),
				actions: ['view:content-read']
			},
			covered: false
		},
		{
			name: 'a domain grant for a wildcard detail',
			grants: [keyCreationInDomain],
			detail: { type: 'cupboard_wildcard' },
			covered: false
		},
		{
			name: 'a wildcard grant for a wildcard detail',
			grants: [{ type: 'cupboard_wildcard' }],
			detail: { type: 'cupboard_wildcard' },
			covered: true
		}
	])('decides $name', ({ grants, detail, covered }) => {
		expect(
			isOperationCoveredForDetail(grants, 'access-key:create', detail)
		).toBe(covered);
	});
});

describe('isAccessKeyCovered', () => {
	const keyGrants = ['builds', 'release'].map((name) =>
		authorizationDetailSchema.parse({
			type: 'cupboard_cache',
			cache: namedCacheScope(name),
			actions: ['cache:content-read']
		})
	);

	function deleteIn(name: string): AuthorizationDetail {
		return authorizationDetailSchema.parse({
			type: 'cupboard_cache',
			cache: namedCacheScope(name),
			actions: ['access-key:delete']
		});
	}

	it.each([
		{
			name: 'every grant',
			grants: [deleteIn('builds'), deleteIn('release')],
			covered: true
		},
		{ name: 'some grants', grants: [deleteIn('builds')], covered: false },
		{
			name: 'a wildcard',
			grants: [authorizationDetailSchema.parse({ type: 'cupboard_wildcard' })],
			covered: true
		}
	])(
		'decides a caller who can delete $name of the key',
		({ grants, covered }) => {
			expect(isAccessKeyCovered(grants, 'access-key:delete', keyGrants)).toBe(
				covered
			);
		}
	);
	function detail(fields: Record<string, unknown>): AuthorizationDetail {
		return authorizationDetailSchema.parse(fields);
	}

	const viewRead = detail({
		type: 'cupboard_view',
		view: 'prior',
		actions: ['view:content-read']
	});
	const domainStats = detail({
		type: 'cupboard_domain',
		actions: ['stats:read']
	});

	it.each([
		{
			name: 'a view grant that lists the operation on that view',
			grants: [
				detail({
					type: 'cupboard_view',
					view: 'prior',
					actions: ['access-key:create', 'access-key:list', 'access-key:delete']
				})
			],
			key: [viewRead],
			covered: true
		},
		{
			name: 'a view grant on another view',
			grants: [
				detail({
					type: 'cupboard_view',
					view: 'other',
					actions: ['access-key:list']
				})
			],
			key: [viewRead],
			covered: false
		},
		{
			name: 'a domain grant, for a key with a view grant',
			grants: [
				detail({ type: 'cupboard_domain', actions: ['access-key:list'] })
			],
			key: [viewRead],
			covered: false
		},
		{
			name: 'a domain grant, for a key with only domain grants',
			grants: [
				detail({ type: 'cupboard_domain', actions: ['access-key:list'] })
			],
			key: [domainStats],
			covered: true
		}
	])('decides a listing by $name', ({ grants, key, covered }) => {
		expect(isAccessKeyCovered(grants, 'access-key:list', key)).toBe(covered);
	});
});

function closeTemplate(cache: Record<string, unknown>): PermittedGrant {
	return permittedGrantSchema.parse({
		type: 'cupboard_cache',
		actions: ['cache:close'],
		resources: { cache }
	});
}

describe('grant template coverage', () => {
	const pullRequestFamily = closeTemplate({
		kind: 'named',
		equalsTemplate: 'gh-1-pr-{number}',
		substitutions: { number: { claim: 'pull_request_number' } },
		validate: 'cacheName'
	});

	// Each grant has both `cache:close` and `access-key:list`, so the same
	// grants decide template coverage and listing.
	function closeAndListIn(cache: CacheScope): AuthorizationDetail {
		return authorizationDetailSchema.parse({
			type: 'cupboard_cache',
			cache,
			actions: ['cache:close', 'access-key:list']
		});
	}

	const exactPullRequest = closeTemplate({
		kind: 'named',
		exact: 'gh-1-pr-7',
		validate: 'cacheName'
	});
	const unsubstitutedPullRequest = closeTemplate({
		kind: 'named',
		equalsTemplate: 'gh-1-pr-7',
		validate: 'cacheName'
	});
	const defaultCache = closeTemplate({ kind: 'default' });
	const patternFamily = closeTemplate({
		kind: 'named',
		pattern: '^gh-1-pr-[0-9]+$',
		validate: 'cacheName'
	});
	const pullRequest7 = closeAndListIn(namedCacheScope('gh-1-pr-7'));
	const pullRequest8 = closeAndListIn(namedCacheScope('gh-1-pr-8'));
	const defaultGrant = closeAndListIn({ kind: 'default' });

	function rootTemplate(root: Record<string, unknown>): PermittedGrant {
		return permittedGrantSchema.parse({
			type: 'cupboard_cache',
			actions: ['root:set'],
			resources: {
				cache: { kind: 'named', exact: 'main', validate: 'cacheName' },
				root: { ...root, validate: 'rootName' }
			}
		});
	}

	function setRootIn(root: string): AuthorizationDetail {
		return authorizationDetailSchema.parse({
			type: 'cupboard_cache',
			cache: namedCacheScope('main'),
			actions: ['root:set'],
			root
		});
	}

	const listInMain = authorizationDetailSchema.parse({
		type: 'cupboard_cache',
		cache: namedCacheScope('main'),
		actions: ['access-key:list']
	});
	const releasePrefix = rootTemplate({ exact: 'release/' });
	const releaseFamily = rootTemplate({
		equalsTemplate: 'release/{tag}',
		substitutions: { tag: { claim: 'ref_name' } }
	});
	const ungrammaticalCache = closeTemplate({
		kind: 'named',
		exact: 'Not a cache!',
		validate: 'cacheName'
	});
	const suspendAcme = permittedGrantSchema.parse({
		type: 'cupboard_tenant',
		actions: ['tenant:suspend'],
		resources: { tenant: { exact: 'acme', validate: 'tenant' } }
	});
	const readShared = permittedGrantSchema.parse({
		type: 'cupboard_view',
		actions: ['view:content-read'],
		resources: { view: { exact: 'shared', validate: 'reuseViewName' } }
	});

	it.each([
		{
			name: "a grant on the template's cache covers an exact template",
			templates: [exactPullRequest],
			grants: [pullRequest7],
			covered: { templates: true, listing: true }
		},
		{
			name: "a grant on the template's cache covers a template without substitutions",
			templates: [unsubstitutedPullRequest],
			grants: [pullRequest7],
			covered: { templates: true, listing: true }
		},
		{
			name: 'a grant on another cache covers a template without substitutions',
			templates: [unsubstitutedPullRequest],
			grants: [pullRequest8],
			covered: { templates: false, listing: false }
		},
		{
			name: "a grant without the template's operation covers a template without substitutions",
			templates: [unsubstitutedPullRequest],
			grants: [
				authorizationDetailSchema.parse({
					type: 'cupboard_cache',
					cache: namedCacheScope('gh-1-pr-7'),
					actions: ['access-key:list']
				})
			],
			covered: { templates: false, listing: true }
		},
		{
			name: 'the wildcard covers a substituted template',
			templates: [pullRequestFamily],
			grants: [wildcard],
			covered: { templates: true, listing: true }
		},
		{
			name: "a grant on one member of the template's family covers a substituted template",
			templates: [pullRequestFamily],
			grants: [pullRequest7],
			covered: { templates: false, listing: false }
		},
		{
			name: 'a grant on a member of another family covers a substituted template',
			templates: [pullRequestFamily],
			grants: [closeAndListIn(namedCacheScope('gh-2-pr-7'))],
			covered: { templates: false, listing: false }
		},
		{
			name: 'a domain grant covers a substituted template',
			templates: [pullRequestFamily],
			grants: [
				authorizationDetailSchema.parse({
					type: 'cupboard_domain',
					actions: ['access-key:list']
				})
			],
			covered: { templates: false, listing: false }
		},
		{
			name: 'a grant on a cache that the pattern matches covers a pattern template',
			templates: [patternFamily],
			grants: [pullRequest7],
			covered: { templates: false, listing: false }
		},
		{
			name: 'the wildcard covers a pattern template',
			templates: [patternFamily],
			grants: [wildcard],
			covered: { templates: true, listing: true }
		},
		{
			name: "a grant on the template's root prefix covers a template with a prefix root",
			templates: [releasePrefix],
			grants: [setRootIn('release/'), listInMain],
			covered: { templates: true, listing: true }
		},
		{
			name: 'a grant on one root below the prefix covers a template with a prefix root',
			templates: [releasePrefix],
			grants: [setRootIn('release/a'), listInMain],
			covered: { templates: false, listing: true }
		},
		{
			name: 'a root prefix grant covers a template with a substituted root',
			templates: [releaseFamily],
			grants: [setRootIn('release/'), listInMain],
			covered: { templates: false, listing: false }
		},
		{
			name: 'the wildcard covers a template with a substituted root',
			templates: [releaseFamily],
			grants: [wildcard],
			covered: { templates: true, listing: true }
		},
		{
			name: 'a concrete grant covers a template with a value outside the cache name grammar',
			templates: [ungrammaticalCache],
			grants: [pullRequest7],
			covered: { templates: false, listing: false }
		},
		{
			name: "a grant on the template's tenant covers a tenant template",
			templates: [suspendAcme],
			grants: [tenantGrant],
			covered: { templates: true, listing: false }
		},
		{
			name: 'a grant on another tenant covers a tenant template',
			templates: [suspendAcme],
			grants: [
				authorizationDetailSchema.parse({
					type: 'cupboard_tenant',
					actions: ['tenant:suspend'],
					tenant: 'other'
				})
			],
			covered: { templates: false, listing: false }
		},
		{
			name: "a grant on the template's view covers a view template",
			templates: [readShared],
			grants: [
				authorizationDetailSchema.parse({
					type: 'cupboard_view',
					view: 'shared',
					actions: ['view:content-read', 'access-key:list']
				})
			],
			covered: { templates: true, listing: true }
		},
		{
			name: 'grants on both caches cover two templates',
			templates: [exactPullRequest, defaultCache],
			grants: [pullRequest7, defaultGrant],
			covered: { templates: true, listing: true }
		},
		{
			name: 'a grant on one of the caches covers two templates',
			templates: [exactPullRequest, defaultCache],
			grants: [defaultGrant],
			covered: { templates: false, listing: false }
		},
		{
			name: 'concrete grants cover a concrete and a substituted template',
			templates: [exactPullRequest, pullRequestFamily],
			grants: [pullRequest7, pullRequest8],
			covered: { templates: false, listing: false }
		},
		{
			name: 'the wildcard covers a concrete and a substituted template',
			templates: [exactPullRequest, pullRequestFamily],
			grants: [wildcard],
			covered: { templates: true, listing: true }
		}
	])('decides whether $name', ({ templates, grants, covered }) => {
		expect({
			templates: isEveryTemplateCovered(grants, templates),
			listing: isOperationCoveredForTemplates(
				grants,
				'access-key:list',
				templates
			)
		}).toStrictEqual(covered);
	});
});
