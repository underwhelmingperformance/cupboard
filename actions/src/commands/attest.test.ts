import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
	storePathSchema,
	type StorePathString
} from '@cupboard/nix-store/scalars';
import {
	scaiAttributeReportSchema,
	scaiPredicateType
} from '@cupboard/protocol/scai';
import { createGithubReporter } from '@cupboard/reporter';
import { probeDeadlineMs } from '@cupboard/shared/timeout';
import { StatusCodes } from 'http-status-codes';
import { describe, expect, it, vi } from 'vitest';

import { stalledResponse } from '../../../tests/support/stalled-request.ts';
import { CacheAccessProbeError, MissingInputError } from '../errors.ts';
import { parseChecksums } from '../release-install.ts';

import {
	attestAction,
	attestationSubjects,
	cacheAccess,
	provenancedSubjects,
	renderChecksums,
	resolveAttestInputs
} from './attest.ts';

describe('cacheAccess', () => {
	it('reads nix-cache-info again after the first read hangs past its deadline', async () => {
		const requests: string[] = [];
		const fetcher: typeof fetch = (input, init) => {
			requests.push(input instanceof Request ? input.url : input.toString());
			return requests.length === 1
				? stalledResponse(init?.signal)
				: Promise.resolve(new Response('StoreDir: /nix/store\n'));
		};

		vi.useFakeTimers();
		try {
			const pending = cacheAccess(
				fetcher,
				new URL('https://cache.example.test/t/acme')
			);
			await vi.advanceTimersByTimeAsync(probeDeadlineMs + 5000);

			expect({ access: await pending, requests }).toStrictEqual({
				access: 'public',
				requests: [
					'https://cache.example.test/t/acme/nix-cache-info',
					'https://cache.example.test/t/acme/nix-cache-info'
				]
			});
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('renderChecksums', () => {
	it('renders sha256sum lines and parseChecksums recovers their entries', () => {
		const rendered = renderChecksums([
			{
				storePath: '/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app',
				sha256:
					'1111111111111111111111111111111111111111111111111111111111111111'
			},
			{
				storePath: '/nix/store/3123456789abcdfghijklmnpqrsvwxyz-runtime',
				sha256:
					'2222222222222222222222222222222222222222222222222222222222222222'
			}
		]);

		expect(rendered).toBe(
			'1111111111111111111111111111111111111111111111111111111111111111  0123456789abcdfghijklmnpqrsvwxyz-app\n' +
				'2222222222222222222222222222222222222222222222222222222222222222  3123456789abcdfghijklmnpqrsvwxyz-runtime\n'
		);
		expect(Object.fromEntries(parseChecksums(rendered))).toStrictEqual({
			'0123456789abcdfghijklmnpqrsvwxyz-app':
				'1111111111111111111111111111111111111111111111111111111111111111',
			'3123456789abcdfghijklmnpqrsvwxyz-runtime':
				'2222222222222222222222222222222222222222222222222222222222222222'
		});
	});
});

function requestUrl(input: Parameters<typeof fetch>[0]): string {
	if (input instanceof URL) {
		return input.href;
	}

	return typeof input === 'string' ? input : input.url;
}

function publicCache(): Promise<Response> {
	return Promise.resolve(new Response());
}

describe('attestationSubjects', () => {
	const builtPath = storePathSchema.parse(
		'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app'
	);
	const substitutedPath = storePathSchema.parse(
		'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib'
	);

	it('returns only paths listed in the current build receipt', () => {
		const partitioned = attestationSubjects({
			version: 2,
			paths: [builtPath, substitutedPath],
			subjects: [
				{
					storePath: builtPath,
					narHash: 'aa'.repeat(32),
					derivation: `${builtPath}.drv`,
					attempt: 1,
					attemptId: 'one'
				}
			]
		});

		expect(partitioned).toStrictEqual({
			subjects: [{ storePath: builtPath, sha256: 'aa'.repeat(32) }],
			built: [{ storePath: builtPath, sha256: 'aa'.repeat(32) }],
			reproduced: [],
			skipped: [substitutedPath]
		});
	});
});

function provenancedSubject(
	storePath: StorePathString,
	digestByte: string,
	verification: 'local' | 'build-store',
	isReproduced = false
) {
	return {
		origin: 'built' as const,
		storePath,
		narHash: digestByte.repeat(32),
		derivation: `${storePath}.drv`,
		buildStore: 'ssh-ng://builder.example',
		verification,
		...(isReproduced && { reproduced: true as const })
	};
}

function copiedSubject(storePath: StorePathString, digestByte: string) {
	return {
		origin: 'copied' as const,
		storePath,
		narHash: digestByte.repeat(32),
		derivation: `${storePath}.drv`,
		signatures: ['cache.example.org-1:c2ln']
	};
}

describe('provenancedSubjects', () => {
	const builtPath = storePathSchema.parse(
		'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app'
	);
	const remotePath = storePathSchema.parse(
		'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib'
	);
	const substitutedPath = storePathSchema.parse(
		'/nix/store/4123456789abcdfghijklmnpqrsvwxyz-runtime'
	);

	const realisedHere = [
		{
			name: 'a local build',
			verification: 'local' as const,
			isBuilt: true,
			machine: undefined
		},
		{
			name: 'a local build with an empty machine',
			verification: 'local' as const,
			isBuilt: true,
			machine: ''
		},
		{
			name: 'a build the selected store realised',
			verification: 'build-store' as const,
			isBuilt: false,
			machine: undefined
		}
	];

	it.each(realisedHere)(
		'selects $name for build provenance only when the runner built it',
		({ verification, isBuilt, machine }) => {
			expect(
				provenancedSubjects({
					version: 3,
					paths: [builtPath, substitutedPath],
					subjects: [
						{
							...provenancedSubject(builtPath, 'aa', verification),
							...(machine !== undefined && { machine })
						}
					]
				})
			).toStrictEqual({
				subjects: [{ storePath: builtPath, sha256: 'aa'.repeat(32) }],
				built: isBuilt
					? [{ storePath: builtPath, sha256: 'aa'.repeat(32) }]
					: [],
				reproduced: [],
				skipped: [substitutedPath]
			});
		}
	);

	it.each([
		{
			name: 'local build',
			subject: provenancedSubject(builtPath, 'aa', 'local')
		},
		{
			name: 'local reproduction',
			subject: provenancedSubject(builtPath, 'aa', 'local', true)
		},
		{
			name: 'store build',
			subject: provenancedSubject(builtPath, 'aa', 'build-store')
		},
		{
			name: 'store-held path',
			subject: {
				origin: 'store-held' as const,
				storePath: builtPath,
				narHash: 'aa'.repeat(32),
				derivation: `${builtPath}.drv`,
				buildStore: 'auto'
			}
		},
		{ name: 'copied path', subject: copiedSubject(builtPath, 'aa') },
		{
			name: 'republished path',
			subject: {
				...copiedSubject(builtPath, 'aa'),
				origin: 'republished' as const,
				metadataSource: 'https://cache.example.test/t/acme'
			}
		}
	])('accepts a $name as a subject', ({ subject }) => {
		const digest = { storePath: builtPath, sha256: 'aa'.repeat(32) };
		const isLocal =
			subject.origin === 'built' && subject.verification === 'local';
		expect(
			provenancedSubjects({
				version: 3,
				paths: [builtPath],
				subjects: [subject]
			})
		).toStrictEqual({
			subjects: [digest],
			built: isLocal ? [digest] : [],
			reproduced:
				subject.origin === 'built' && subject.reproduced === true
					? [{ ...digest, derivation: subject.derivation }]
					: [],
			skipped: []
		});
	});

	it.each(['local', 'build-store'] as const)(
		'accepts a remote subject with %s verification without selecting it for build provenance',
		(verification) => {
			const receipt = {
				version: 3 as const,
				paths: [remotePath],
				subjects: [
					{
						origin: 'built' as const,
						storePath: remotePath,
						narHash: 'bb'.repeat(32),
						derivation: `${remotePath}.drv`,
						buildStore: 'auto',
						machine: 'ssh://builder-1',
						verification
					}
				]
			};

			expect(provenancedSubjects(receipt)).toStrictEqual({
				subjects: [{ storePath: remotePath, sha256: 'bb'.repeat(32) }],
				built: [],
				reproduced: [],
				skipped: []
			});
		}
	);

	it('accepts a copied path as a subject but leaves it out of the built list', () => {
		expect(
			provenancedSubjects({
				version: 3,
				paths: [builtPath, substitutedPath],
				subjects: [
					provenancedSubject(builtPath, 'aa', 'local'),
					copiedSubject(substitutedPath, 'dd')
				]
			})
		).toStrictEqual({
			subjects: [
				{ storePath: builtPath, sha256: 'aa'.repeat(32) },
				{ storePath: substitutedPath, sha256: 'dd'.repeat(32) }
			],
			built: [{ storePath: builtPath, sha256: 'aa'.repeat(32) }],
			reproduced: [],
			skipped: []
		});
	});

	it('accepts a copied subject without a recorded derivation', () => {
		const subject = {
			origin: 'copied' as const,
			storePath: substitutedPath,
			narHash: 'dd'.repeat(32),
			signatures: []
		};

		expect(
			provenancedSubjects({
				version: 3,
				paths: [substitutedPath],
				subjects: [subject]
			})
		).toStrictEqual({
			subjects: [{ storePath: substitutedPath, sha256: 'dd'.repeat(32) }],
			built: [],
			reproduced: [],
			skipped: []
		});
	});

	it('collects a verification rebuild as a reproduced subject', () => {
		expect(
			provenancedSubjects({
				version: 3,
				paths: [builtPath],
				subjects: [provenancedSubject(builtPath, 'aa', 'local', true)]
			})
		).toStrictEqual({
			subjects: [{ storePath: builtPath, sha256: 'aa'.repeat(32) }],
			built: [{ storePath: builtPath, sha256: 'aa'.repeat(32) }],
			reproduced: [
				{
					storePath: builtPath,
					sha256: 'aa'.repeat(32),
					derivation: `${builtPath}.drv`
				}
			],
			skipped: []
		});
	});
});

describe('resolveAttestInputs', () => {
	const receiptFile = '/runner/temp/build-receipt.json';

	it('defaults the checksums file under RUNNER_TEMP when none is given', () => {
		const inputs = resolveAttestInputs(
			{
				receiptFile,
				url: 'https://cache.example.test/t/acme',
				cache: 'builds'
			},
			{ RUNNER_TEMP: '/runner/temp' }
		);

		const directory = path.dirname(inputs.checksumsFile);
		expect(directory).toMatch(
			/^\/runner\/temp\/cupboard-attestations\/[\da-f-]{36}$/
		);

		expect(inputs).toStrictEqual({
			receiptFile,
			url: new URL('https://cache.example.test/t/acme'),
			cache: { kind: 'named', name: 'builds' },
			checksumsFile: path.join(directory, 'subjects.txt'),
			builtChecksumsFile: path.join(directory, 'built-subjects.txt'),
			predicateFile: path.join(directory, 'attribute-report.json')
		});
	});

	it('allocates separate default files for successive attestation steps', () => {
		const options = {
			receiptFile,
			url: 'https://cache.example.test/t/acme'
		};
		const first = resolveAttestInputs(options, { RUNNER_TEMP: '/runner/temp' });
		const second = resolveAttestInputs(options, {
			RUNNER_TEMP: '/runner/temp'
		});
		const filesFor = (inputs: typeof first) => [
			inputs.checksumsFile,
			inputs.builtChecksumsFile,
			inputs.predicateFile
		];

		expect({
			overlappingFiles: filesFor(first).filter((file) =>
				filesFor(second).includes(file)
			)
		}).toStrictEqual({ overlappingFiles: [] });
	});

	it('puts the default predicate file beside an explicit checksums file', () => {
		const inputs = resolveAttestInputs(
			{
				receiptFile,
				url: 'https://cache.example.test/t/acme',
				checksumsFile: '/somewhere/subjects.txt'
			},
			{}
		);

		expect(inputs.predicateFile).toBe('/somewhere/attribute-report.json');
	});

	it('honours an explicit predicate file', () => {
		const inputs = resolveAttestInputs(
			{
				receiptFile,
				url: 'https://cache.example.test/t/acme',
				checksumsFile: '/somewhere/subjects.txt',
				predicateFile: '/elsewhere/origin.json'
			},
			{}
		);

		expect(inputs.predicateFile).toBe('/elsewhere/origin.json');
	});

	it('honours an explicit checksums file', () => {
		const inputs = resolveAttestInputs(
			{
				receiptFile,
				url: 'https://cache.example.test/t/acme',
				checksumsFile: '/somewhere/subjects.txt'
			},
			{ RUNNER_TEMP: '/runner/temp' }
		);

		expect(inputs).toStrictEqual({
			receiptFile,
			url: new URL('https://cache.example.test/t/acme'),
			cache: { kind: 'default' },
			checksumsFile: '/somewhere/subjects.txt',
			builtChecksumsFile: '/somewhere/built-subjects.txt',
			predicateFile: '/somewhere/attribute-report.json'
		});
	});

	it('honours an explicit built-checksums file', () => {
		const inputs = resolveAttestInputs(
			{
				receiptFile,
				url: 'https://cache.example.test/t/acme',
				checksumsFile: '/somewhere/subjects.txt',
				builtChecksumsFile: '/elsewhere/built.txt'
			},
			{}
		);

		expect(inputs.builtChecksumsFile).toBe('/elsewhere/built.txt');
	});

	it('requires a build receipt', () => {
		expect(() =>
			resolveAttestInputs(
				{ url: 'https://cache.example.test/t/acme' },
				{ RUNNER_TEMP: '/runner/temp' }
			)
		).toThrow(MissingInputError);
	});

	it('requires the destination URL', () => {
		expect(() =>
			resolveAttestInputs({ receiptFile }, { RUNNER_TEMP: '/runner/temp' })
		).toThrow(MissingInputError);
	});

	it('does not require RUNNER_TEMP when the checksums file is explicit', () => {
		const inputs = resolveAttestInputs(
			{
				receiptFile,
				url: 'https://cache.example.test/t/acme',
				checksumsFile: '/explicit/subjects.txt'
			},
			{}
		);

		expect(inputs.checksumsFile).toBe('/explicit/subjects.txt');
	});
});

describe('attestAction', () => {
	const remotePath = storePathSchema.parse(
		'/nix/store/3123456789abcdfghijklmnpqrsvwxyz-lib'
	);

	async function receiptFileIn(directory: string): Promise<string> {
		const receiptFile = path.join(directory, 'receipt.json');
		await writeFile(
			receiptFile,
			JSON.stringify({
				version: 3,
				paths: [remotePath],
				subjects: [provenancedSubject(remotePath, 'bb', 'build-store')]
			})
		);

		return receiptFile;
	}

	it('resolves the subjects from the receipt without reading their narinfo', async () => {
		const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-attest-'));
		const builtPath = storePathSchema.parse(
			'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app'
		);
		const receiptFile = path.join(directory, 'receipt.json');
		const checksumsFile = path.join(directory, 'subjects.txt');
		const requests: string[] = [];
		await writeFile(
			receiptFile,
			JSON.stringify({
				version: 3,
				paths: [builtPath, remotePath],
				subjects: [
					provenancedSubject(builtPath, 'aa', 'local'),
					provenancedSubject(remotePath, 'bb', 'build-store')
				]
			})
		);

		try {
			await attestAction(
				{
					receiptFile,
					checksumsFile,
					url: 'https://cache.example.test/t/acme',
					cache: 'builds'
				},
				{
					environment: {
						RUNNER_TEMP: directory,
						GITHUB_OUTPUT: path.join(directory, 'output')
					},
					reporter: createGithubReporter(),
					dependencies: {
						fetch: (input) => {
							requests.push(requestUrl(input));

							return Promise.resolve(new Response());
						}
					}
				}
			);

			expect({
				requests,
				checksums: await readFile(checksumsFile, 'utf8'),
				builtChecksums: await readFile(
					path.join(directory, 'built-subjects.txt'),
					'utf8'
				)
			}).toStrictEqual({
				requests: [
					'https://cache.example.test/t/acme/cache/builds/nix-cache-info'
				],
				checksums:
					`${'aa'.repeat(32)}  ${path.basename(builtPath)}\n` +
					`${'bb'.repeat(32)}  ${path.basename(remotePath)}\n`,
				builtChecksums: `${'aa'.repeat(32)}  ${path.basename(builtPath)}\n`
			});
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it('writes no automatic predicate for a newly committed path', async () => {
		const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-attest-'));
		const receiptFile = await receiptFileIn(directory);
		const checksumsFile = path.join(directory, 'subjects.txt');
		const predicateFile = path.join(directory, 'attribute-report.json');
		const outputFile = path.join(directory, 'output');
		await writeFile(
			receiptFile,
			JSON.stringify({
				version: 3,
				paths: [remotePath],
				subjects: [provenancedSubject(remotePath, 'bb', 'build-store')],
				uploaded: [remotePath]
			})
		);

		try {
			await attestAction(
				{
					receiptFile,
					checksumsFile,
					url: 'https://cache.example.test/t/acme'
				},
				{
					environment: {
						RUNNER_TEMP: directory,
						GITHUB_OUTPUT: outputFile,
						GITHUB_SERVER_URL: 'https://github.com',
						GITHUB_REPOSITORY: 'acme/app',
						GITHUB_RUN_ID: '123',
						GITHUB_RUN_ATTEMPT: '1'
					},
					reporter: createGithubReporter(),
					dependencies: { fetch: publicCache }
				}
			);

			const outputs = await readFile(outputFile, 'utf8');
			expect({
				predicateWritten: existsSync(predicateFile),
				outputs: outputs
					.split('\n')
					.filter(
						(line) =>
							line.startsWith('predicate-file=') ||
							line.startsWith('predicate-type=')
					)
			}).toStrictEqual({
				predicateWritten: false,
				outputs: ['predicate-file=', 'predicate-type=']
			});
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it.each([false, true])(
		'preserves the reproduced derivation with additional subject %s',
		async (hasAdditionalSubject) => {
			const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-attest-'));
			const additionalPath = storePathSchema.parse(
				'/nix/store/0123456789abcdfghijklmnpqrsvwxyz-app'
			);
			const receiptFile = path.join(directory, 'receipt.json');
			const predicateFile = path.join(directory, 'attribute-report.json');
			const outputFile = path.join(directory, 'output');
			await writeFile(
				receiptFile,
				JSON.stringify({
					version: 3,
					paths: hasAdditionalSubject
						? [remotePath, additionalPath]
						: [remotePath],
					subjects: [
						provenancedSubject(remotePath, 'bb', 'local', true),
						...(hasAdditionalSubject
							? [provenancedSubject(additionalPath, 'cc', 'build-store')]
							: [])
					]
				})
			);

			try {
				await attestAction(
					{
						receiptFile,
						checksumsFile: path.join(directory, 'subjects.txt'),
						url: 'https://cache.example.test/t/acme'
					},
					{
						environment: { RUNNER_TEMP: directory, GITHUB_OUTPUT: outputFile },
						reporter: createGithubReporter(),
						dependencies: { fetch: publicCache }
					}
				);

				const outputs = await readFile(outputFile, 'utf8');
				const report: unknown = JSON.parse(
					await readFile(predicateFile, 'utf8')
				);

				expect({
					outputs: outputs
						.split('\n')
						.filter(
							(line) =>
								line.startsWith('predicate-file=') ||
								line.startsWith('predicate-type=')
						),
					report: scaiAttributeReportSchema.parse(report)
				}).toStrictEqual({
					outputs: [
						`predicate-file=${predicateFile}`,
						`predicate-type=${scaiPredicateType}`
					],
					report: {
						attributes: [
							{
								attribute: 'REPRODUCIBLE',
								...(hasAdditionalSubject && {
									target: {
										name: path.basename(remotePath),
										digest: { sha256: 'bb'.repeat(32) }
									}
								}),
								conditions: { derivation: `${remotePath}.drv` }
							}
						]
					}
				});
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		}
	);

	it('creates no new report or evidence-list requests when reusing previously attested paths', async () => {
		const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-attest-'));
		const receiptFile = await receiptFileIn(directory);
		const predicateFile = path.join(directory, 'attribute-report.json');
		const outputFile = path.join(directory, 'output');
		const requests: string[] = [];

		try {
			await attestAction(
				{
					receiptFile,
					checksumsFile: path.join(directory, 'subjects.txt'),
					url: 'https://cache.example.test/t/acme',
					cache: 'builds'
				},
				{
					environment: { RUNNER_TEMP: directory, GITHUB_OUTPUT: outputFile },
					reporter: createGithubReporter(),
					dependencies: {
						fetch: (input) => {
							requests.push(requestUrl(input));
							return Promise.resolve(
								requestUrl(input).includes('/attestations/')
									? Response.json(
											{
												attestations: Array.from(
													{ length: 1600 },
													(_, index) => ({
														digest: index.toString(16).padStart(64, '0'),
														predicateType: scaiPredicateType,
														size: 2048
													})
												)
											},
											{ headers: { 'content-type': 'application/json' } }
										)
									: new Response()
							);
						}
					}
				}
			);

			const outputs = await readFile(outputFile, 'utf8');
			expect({
				outputs: outputs
					.split('\n')
					.filter(
						(line) =>
							line.startsWith('predicate-file=') ||
							line.startsWith('predicate-type=')
					),
				predicateWritten: existsSync(predicateFile),
				requests
			}).toStrictEqual({
				outputs: ['predicate-file=', 'predicate-type='],
				predicateWritten: false,
				requests: [
					'https://cache.example.test/t/acme/cache/builds/nix-cache-info'
				]
			});
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it.each([
		{ access: 'public', status: StatusCodes.OK, selection: {} },
		{
			access: 'private',
			status: StatusCodes.UNAUTHORIZED,
			selection: { cache: 'builds' }
		}
	])(
		'reports a $access destination for $selection',
		async ({ access, selection, status }) => {
			const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-attest-'));
			const receiptFile = await receiptFileIn(directory);
			const outputFile = path.join(directory, 'output');

			try {
				await attestAction(
					{
						receiptFile,
						checksumsFile: path.join(directory, 'subjects.txt'),
						url: 'https://cache.example.test/t/acme',
						...selection
					},
					{
						environment: { RUNNER_TEMP: directory, GITHUB_OUTPUT: outputFile },
						reporter: createGithubReporter(),
						dependencies: {
							fetch: () => Promise.resolve(new Response(undefined, { status }))
						}
					}
				);

				const outputs = await readFile(outputFile, 'utf8');

				expect(
					outputs
						.split('\n')
						.find((line) => line.startsWith('destination-access='))
				).toBe(`destination-access=${access}`);
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		}
	);

	it('rejects a response that cannot identify the cache access mode', async () => {
		const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-attest-'));
		const receiptFile = await receiptFileIn(directory);

		try {
			await expect(
				attestAction(
					{
						receiptFile,
						checksumsFile: path.join(directory, 'subjects.txt'),
						url: 'https://cache.example.test/t/acme'
					},
					{
						environment: { RUNNER_TEMP: directory },
						reporter: createGithubReporter(),
						dependencies: {
							fetch: () =>
								Promise.resolve(
									new Response(undefined, { status: StatusCodes.NOT_FOUND })
								)
						}
					}
				)
			).rejects.toBeInstanceOf(CacheAccessProbeError);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it('accepts a version 2 receipt without a reproduction report', async () => {
		const directory = await mkdtemp(path.join(tmpdir(), 'cupboard-attest-'));
		const receiptFile = path.join(directory, 'receipt.json');
		const predicateFile = path.join(directory, 'attribute-report.json');
		const outputFile = path.join(directory, 'output');
		await writeFile(
			receiptFile,
			JSON.stringify({
				version: 2,
				paths: [remotePath],
				subjects: [
					{
						storePath: remotePath,
						narHash: 'bb'.repeat(32),
						derivation: `${remotePath}.drv`,
						attempt: 1,
						attemptId: 'attempt-1'
					}
				]
			})
		);

		try {
			await attestAction(
				{
					receiptFile,
					checksumsFile: path.join(directory, 'subjects.txt'),
					url: 'https://cache.example.test/t/acme'
				},
				{
					environment: { RUNNER_TEMP: directory, GITHUB_OUTPUT: outputFile },
					reporter: createGithubReporter(),
					dependencies: { fetch: publicCache }
				}
			);

			const outputs = await readFile(outputFile, 'utf8');

			expect({
				predicateLine: outputs
					.split('\n')
					.find((line) => line.startsWith('predicate-file=')),
				written: existsSync(predicateFile)
			}).toStrictEqual({ predicateLine: 'predicate-file=', written: false });
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
});
