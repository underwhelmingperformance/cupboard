import { describe, expect, it } from 'vitest';

import { accessKeyCreateRequestSchema } from './access-keys.ts';

const closeTemplate = {
	type: 'cupboard_cache',
	actions: ['cache:close'],
	resources: {
		cache: {
			kind: 'named',
			equalsTemplate: 'gh-1234-pr-{pr}',
			substitutions: {
				pr: {
					claim: 'pull_request_number',
					capture: { pattern: '^(?<pr>[1-9][0-9]*)$', group: 'pr' }
				}
			},
			validate: 'cacheName'
		}
	}
};

describe('accessKeyCreateRequestSchema', () => {
	it('accepts a webhook key that may only close caches', () => {
		const request = {
			kind: 'webhook',
			actor: { kind: 'github-repository-webhook', repositoryId: '1234' },
			grantTemplates: [closeTemplate]
		};

		expect(accessKeyCreateRequestSchema.parse(request)).toStrictEqual(request);
	});

	it.each([
		{
			name: 'a template that permits another operation',
			grantTemplates: [
				{ ...closeTemplate, actions: ['cache:close', 'cache:reopen'] }
			],
			actor: { kind: 'github-repository-webhook', repositoryId: '1234' }
		},
		{
			name: 'an actor with a hook id',
			grantTemplates: [closeTemplate],
			actor: {
				kind: 'github-repository-webhook',
				repositoryId: '1234',
				hookId: '42'
			}
		},
		{
			name: 'a repository id that is not decimal',
			grantTemplates: [closeTemplate],
			actor: { kind: 'github-repository-webhook', repositoryId: 'acme' }
		},
		{ name: 'no template', grantTemplates: [], actor: undefined }
	])('refuses a webhook key with $name', ({ grantTemplates, actor }) => {
		expect(
			accessKeyCreateRequestSchema.safeParse({
				kind: 'webhook',
				actor: actor ?? {
					kind: 'github-repository-webhook',
					repositoryId: '1234'
				},
				grantTemplates
			}).success
		).toBe(false);
	});
});
