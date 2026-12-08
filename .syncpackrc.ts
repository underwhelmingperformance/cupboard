import type { RcFile } from 'syncpack';

export default {
	indent: '\t',
	versionGroups: [
		{
			policy: 'catalog',
			dependencyTypes: ['dev', 'prod'],
			dependencies: [
				'@aws-sdk/client-s3',
				'@cloudflare/workers-types',
				'@octokit/request-error',
				'@orpc/**',
				'@sigstore/bundle',
				'@sigstore/verify',
				'@types/node',
				'@types/ws',
				'aws4fetch',
				'cloudflare',
				'commander',
				'esbuild',
				'http-status-codes',
				'miniflare',
				'picocolors',
				'typescript',
				'vitest',
				'ws',
				'yaml',
				'zod'
			]
		}
	],
	semverGroups: [
		// Dev dependencies are pinned to exact versions. Renovate pins
		// them, and an exact pin keeps the tooling a developer runs
		// identical to the tooling CI runs, so a patch release cannot
		// silently change lint, format, typecheck or test results.
		// Production dependencies keep ^ ranges so a lockfile refresh
		// can pick up compatible fixes.
		{
			range: '',
			dependencyTypes: ['dev'],
			dependencies: ['**'],
			packages: ['**']
		},
		{
			range: '^',
			dependencyTypes: ['dev', 'prod', 'pnpmCatalog'],
			dependencies: ['**'],
			packages: ['**']
		}
	]
} satisfies RcFile;
