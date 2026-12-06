import { getDomain } from 'tldts';

import { CliError } from '../errors.ts';

export type DomainProblem =
	| 'empty'
	| 'invalid-label'
	| 'not-fully-qualified'
	| 'scheme-or-path'
	| 'too-long';

export class InvalidDomainError extends CliError {
	public readonly domain: string;
	public readonly problem: DomainProblem;
	constructor(domain: string, problem: DomainProblem) {
		super(`Invalid --domain ${domain}: ${domainProblemMessage(problem)}`);
		this.domain = domain;
		this.problem = problem;
		this.name = 'InvalidDomainError';
	}
}

const labelPattern = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;

export function domainProblem(value: string): DomainProblem | undefined {
	if (value.length === 0) {
		return 'empty';
	}

	if (value.length > 253) {
		return 'too-long';
	}

	if (value.includes('://') || value.includes('/')) {
		return 'scheme-or-path';
	}

	const labels = value.split('.');

	if (labels.length < 2) {
		return 'not-fully-qualified';
	}

	if (labels.some((label) => !labelPattern.test(label))) {
		return 'invalid-label';
	}

	return undefined;
}

export function domainProblemMessage(problem: DomainProblem): string {
	switch (problem) {
		case 'empty': {
			return 'a domain cannot be empty';
		}
		case 'invalid-label': {
			return 'hostname labels must be letters, digits and inner hyphens';
		}
		case 'not-fully-qualified': {
			return 'use a fully qualified hostname (e.g. cache.example.com)';
		}
		case 'scheme-or-path': {
			return 'use a bare hostname, without a scheme or path';
		}
		case 'too-long': {
			return 'a domain must be at most 253 characters';
		}
	}
}

export function domainProblemText(value: string): string | undefined {
	const problem = domainProblem(value);

	return problem === undefined ? undefined : domainProblemMessage(problem);
}

/**
Returns the domain in lower case, the form in which Cloudflare reports
hostnames, so later comparisons with Cloudflare's values are exact.
*/
export function checkDomainOption(value: string): string {
	const problem = domainProblem(value);

	if (problem !== undefined) {
		throw new InvalidDomainError(value, problem);
	}

	return value.toLowerCase();
}

/**
Candidate Cloudflare zones for a hostname, from the most specific delegated
zone down to its registrable domain. The Public Suffix List supplies the
lower bound, so a lookup never asks Cloudflare for a suffix such as `co.uk`.
*/
export function cloudflareZoneCandidates(hostname: string): string[] {
	const normalised = hostname.toLowerCase();
	const registrable = getDomain(normalised, {
		allowPrivateDomains: true,
		extractHostname: false
	});

	if (registrable === null) {
		return [];
	}

	const hostnameLabels = normalised.split('.');
	const registrableLabels = registrable.split('.');
	const candidateCount = hostnameLabels.length - registrableLabels.length + 1;

	return Array.from({ length: candidateCount }, (_unused, index) =>
		hostnameLabels.slice(index).join('.')
	);
}
