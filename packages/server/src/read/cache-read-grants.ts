import { type CacheAccessMode } from '@cupboard/nix-store/scalars';
import { type AuthorizationDetails } from '@cupboard/protocol/grants';
import { type ReuseViewName } from '@cupboard/protocol/reuse-views';

import { type ReadScope } from './read.ts';

/**
The grants that every read of a cache has, whatever credential it presents:
content reads of a public cache, and none for a private cache.
*/
export function publicReadGrants(
	scope: Pick<ReadScope, 'scope' | 'access'>
): AuthorizationDetails {
	if (scope.access !== 'public') {
		return [];
	}

	return [
		{
			type: 'cupboard_cache',
			actions: ['cache:content-read'],
			cache: scope.scope
		}
	];
}

/**
The grants that every read of a reuse view has: content reads of a public
view, and none for a private view.
*/
export function publicViewGrants(
	view: ReuseViewName,
	access: CacheAccessMode
): AuthorizationDetails {
	if (access !== 'public') {
		return [];
	}

	return [{ type: 'cupboard_view', actions: ['view:content-read'], view }];
}
