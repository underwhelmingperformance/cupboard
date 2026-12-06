import {
	type BuildInputsDocument,
	buildInputsDocumentSchema,
	buildInputsDocumentVersion,
	type CohortRootsDocument,
	cohortRootsDocumentSchema,
	cohortRootsVersion,
	type DependencyGraphDocument,
	dependencyGraphDocumentSchema,
	dependencyGraphDocumentVersion,
	type PublishPlanDocument,
	publishPlanDocumentSchema,
	publishPlanVersion
} from '@cupboard/protocol/publish-plan';
import { z } from 'zod';

import { CliUsageError } from '../errors.ts';

/**
The plan document was written by a cupboard release with a different
document version, so this release could misread it.
*/
export class PublishPlanVersionError extends CliUsageError {
	public readonly found: unknown;
	public readonly supported: number;
	constructor(found: unknown, supported: number) {
		super(
			`The publish plan has version ${found === undefined ? 'none' : JSON.stringify(found)}, but this cupboard reads only version ${String(supported)}. Use the cupboard release that matches the publish workflow.`
		);
		this.found = found;
		this.supported = supported;
		this.name = 'PublishPlanVersionError';
	}
}

/**
The cohort roots document was written by a cupboard release with a different
document version, so this release could misread it.
*/
export class CohortRootsVersionError extends CliUsageError {
	public readonly found: unknown;
	public readonly supported: number;
	constructor(found: unknown, supported: number) {
		super(
			`The roots file has version ${found === undefined ? 'none' : JSON.stringify(found)}, but this cupboard reads only version ${String(supported)}. Use the cupboard release that matches the publish workflow.`
		);
		this.found = found;
		this.supported = supported;
		this.name = 'CohortRootsVersionError';
	}
}

/**
The build inputs document was written by a cupboard release with a different
document version, so this release could misread it.
*/
export class BuildInputsDocumentVersionError extends CliUsageError {
	public readonly found: unknown;
	public readonly supported: number;
	constructor(found: unknown, supported: number) {
		super(
			`The build inputs file has version ${found === undefined ? 'none' : JSON.stringify(found)}, but this cupboard reads only version ${String(supported)}. Use the cupboard release that matches the publish workflow.`
		);
		this.found = found;
		this.supported = supported;
		this.name = 'BuildInputsDocumentVersionError';
	}
}

/**
The dependency graph document was written by a cupboard release with a
different document version, so this release could misread it.
*/
export class DependencyGraphDocumentVersionError extends CliUsageError {
	public readonly found: unknown;
	public readonly supported: number;
	constructor(found: unknown, supported: number) {
		super(
			`The dependency graph file has version ${found === undefined ? 'none' : JSON.stringify(found)}, but this cupboard reads only version ${String(supported)}. Use the cupboard release that matches the publish workflow.`
		);
		this.found = found;
		this.supported = supported;
		this.name = 'DependencyGraphDocumentVersionError';
	}
}

const versionedDocumentSchema = z.looseObject({ version: z.unknown() });

function documentVersion(value: unknown): unknown {
	const versioned = versionedDocumentSchema.safeParse(value);

	return versioned.success ? versioned.data.version : undefined;
}

/**
Parses the plan action's JSON plan document. A document of another version is
refused with `PublishPlanVersionError` before its other fields are read.
*/
export function parsePublishPlan(contents: string): PublishPlanDocument {
	const value: unknown = JSON.parse(contents);
	const found = documentVersion(value);

	if (found !== publishPlanVersion) {
		throw new PublishPlanVersionError(found, publishPlanVersion);
	}

	return publishPlanDocumentSchema.parse(value);
}

/**
Parses a cohort job's JSON roots document for `push --roots-file`. A document
of another version is refused with `CohortRootsVersionError` before its other
fields are read.
*/
export function parseCohortRoots(contents: string): CohortRootsDocument {
	const value: unknown = JSON.parse(contents);
	const found = documentVersion(value);

	if (found !== cohortRootsVersion) {
		throw new CohortRootsVersionError(found, cohortRootsVersion);
	}

	return cohortRootsDocumentSchema.parse(value);
}

/**
Parses the JSON build inputs document for `push --build-inputs-file`. A
document of another version is refused with `BuildInputsDocumentVersionError`
before its other fields are read.
*/
export function parseBuildInputsDocument(
	contents: string
): BuildInputsDocument {
	const value: unknown = JSON.parse(contents);
	const found = documentVersion(value);

	if (found !== buildInputsDocumentVersion) {
		throw new BuildInputsDocumentVersionError(
			found,
			buildInputsDocumentVersion
		);
	}

	return buildInputsDocumentSchema.parse(value);
}

/**
Parses the JSON dependency graph document for `plan dependencies
--graph-file`. A document of another version is refused with
`DependencyGraphDocumentVersionError` before its other fields are read.
*/
export function parseDependencyGraphDocument(
	contents: string
): DependencyGraphDocument {
	const value: unknown = JSON.parse(contents);
	const found = documentVersion(value);

	if (found !== dependencyGraphDocumentVersion) {
		throw new DependencyGraphDocumentVersionError(
			found,
			dependencyGraphDocumentVersion
		);
	}

	return dependencyGraphDocumentSchema.parse(value);
}
