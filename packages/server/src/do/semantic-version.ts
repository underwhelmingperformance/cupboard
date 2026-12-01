import {
	referenceSet,
	storedReferencesSchema,
	type StorePathHash
} from '@cupboard/nix-store/scalars';

import type * as schema from '../db/schema.ts';
import { StoredReferencesInvalidError } from '../errors.ts';
import { parseStored } from '../http/parse.ts';

/**
The fields of a narinfo row that decide which version of a store path the row
describes.
*/
export type SemanticFields = Pick<
	typeof schema.narInfos.$inferSelect,
	'storePath' | 'narHash' | 'narSize' | 'referencesJson' | 'deriver' | 'ca'
>;

/**
Returns how many distinct versions of the path with `storePathHash` the rows
describe. Two rows describe the same version when they have the same store
path, NAR hash, NAR size, references, deriver and content address.

Signature sets may differ after key rotation without making two copies
conflict, so signatures are not compared. The fingerprint lists each
reference once, in order, so references are compared as a set. Throws
`StoredReferencesInvalidError` when a row's references cannot be read.
*/
export function semanticVersionCount(
	storePathHash: StorePathHash,
	rows: readonly SemanticFields[]
): number {
	const referencesFault = (cause: Error): StoredReferencesInvalidError =>
		new StoredReferencesInvalidError(storePathHash, cause);

	return new Set(
		rows.map((row) =>
			JSON.stringify([
				row.storePath,
				row.narHash,
				row.narSize,
				referenceSet(
					parseStored(
						storedReferencesSchema,
						row.referencesJson,
						referencesFault
					)
				),
				row.deriver,
				row.ca
			])
		)
	).size;
}
