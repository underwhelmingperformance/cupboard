import { rootLogger } from '@cupboard/logger';
import { startCapture } from '@cupboard/logger/testing';
import { tenantIdSchema } from '@cupboard/nix-store/scalars';
import { currentLocalStep } from '@cupboard/protocol/deployment';
import { isoTimestamp, isoTimestampSchema } from '@cupboard/protocol/scalars';
import { SpanStatusCode } from '@opentelemetry/api';
import { env as tenantEnv } from 'cloudflare:workers';
import { eq, sql } from 'drizzle-orm';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { NarReadBufferPool } from '../blob/nar-read-buffers.ts';
import { finaliseOffboardedTenant } from '../control/tenant-registry.ts';
import * as d1Schema from '../db/d1-schema.ts';
import { noCost } from '../do/operation-cost.test-support.ts';
import { passThrough } from '../do/pass-through.ts';
import { withSpan } from '../observability/span.ts';
import {
	finishedSpans,
	recordSpans
} from '../observability/span-recorder.test-support.ts';
import {
	flakyD1,
	offboardTenant,
	provisionNamedTenant,
	recordTransition,
	resetTestServer,
	scheduledController,
	suspendTenant,
	tenantMaintenanceFailureRow,
	testControlEnv,
	wasTenantMaintained
} from '../test-support.ts';
import worker from '../worker.ts';

import {
	enqueueMaintenanceJobs,
	executeMaintenanceQueueMessage,
	type MaintenanceQueueMessage,
	QueueBatchSendError,
	runMaintenanceBatch,
	runOffboardBatch,
	sendQueueMessages
} from './scheduled.ts';
import { fixtureTenant } from './tenant-routing.test-support.ts';

const env = Object.assign({}, tenantEnv, testControlEnv);

function aggregateErrorShape(error: unknown): {
	readonly name: string;
	readonly errors: readonly unknown[];
} {
	if (!(error instanceof AggregateError)) {
		throw error;
	}

	return {
		name: error.name,
		errors: error.errors
	};
}

function queueBatchSendErrorShape(error: unknown): {
	readonly name: string;
	readonly errors: readonly unknown[];
} {
	if (!(error instanceof QueueBatchSendError)) {
		throw error;
	}

	return {
		name: error.name,
		errors: error.errors
	};
}

// The logged Zod issue carries a human message that varies with the library
// version; the structural fields are what the test pins, so the message is
// dropped before asserting.
function loggedIssueShape(issue: unknown): Readonly<Record<string, unknown>> {
	if (typeof issue !== 'object' || issue === null) {
		throw new TypeError('logged issue was not an object');
	}

	return Object.fromEntries(
		Object.entries(issue).filter(([key]) => key !== 'message')
	);
}

// The rejected-message warning properties, with each issue's version-dependent
// message dropped so the structural fields can be asserted deterministically.
function warningDetailShape(
	properties: Readonly<Record<string, unknown>>
): Readonly<Record<string, unknown>> {
	const { issues } = properties;

	if (!Array.isArray(issues)) {
		throw new TypeError('logged warning detail had no issues array');
	}

	return {
		...properties,
		issues: issues.map((issue) => loggedIssueShape(issue))
	};
}

describe('scheduled tenant pass failure records', () => {
	beforeEach(resetTestServer);

	it('plans bounded queue jobs without recording tenant outcomes', async () => {
		await provisionNamedTenant('acme');
		await provisionNamedTenant('beta');
		await provisionNamedTenant('current');
		await provisionNamedTenant('retiring');
		await deleteEligibility('acme');
		await writeEligibility('beta', {
			nextWakeAt: isoTimestampSchema.parse('2026-01-01T00:00:00.000Z'),
			reconciledAt: isoTimestampSchema.parse('2026-01-01T00:00:00.000Z')
		});
		await writeEligibility('current', {
			reconciledAt: isoTimestampSchema.parse('2026-01-01T00:00:00.000Z')
		});
		await offboardTenant('retiring');

		const sent: MaintenanceQueueMessage[][] = [];
		const messages = await runWithClock('2026-01-01T00:00:00.000Z', () =>
			enqueueMaintenanceJobs(env, {
				sendBatch: (batch) => {
					sent.push(Array.from(batch, (entry) => entry.body));

					return Promise.resolve(queueSendBatchResponse());
				}
			})
		);

		expect({
			messages,
			sent,
			acmeOutcome: await tenantMaintenanceFailureRow('acme', 'maintenance'),
			retiringOutcome: await tenantMaintenanceFailureRow(
				'retiring',
				'offboard'
			),
			acmeMaintained: await wasTenantMaintained('acme')
		}).toStrictEqual({
			messages: [
				{ kind: 'tenant-maintenance', tenant: tenantIdSchema.parse('acme') },
				{ kind: 'tenant-maintenance', tenant: 'beta' },
				{ kind: 'offboard', tenant: 'retiring' },
				{ kind: 'blob-reaper' },
				{ kind: 'cas-reaper' },
				{ kind: 'blob-demote' },
				{ kind: 'cas-demote' },
				{ kind: 'control-key-retirement' },
				{ kind: 'control-session-pruning' },
				{
					kind: 'local-step',
					tenants: ['acme', 'beta', 'current', fixtureTenant]
				}
			],
			sent: [
				[
					{ kind: 'tenant-maintenance', tenant: tenantIdSchema.parse('acme') },
					{ kind: 'tenant-maintenance', tenant: 'beta' },
					{ kind: 'offboard', tenant: 'retiring' },
					{ kind: 'blob-reaper' },
					{ kind: 'cas-reaper' },
					{ kind: 'blob-demote' },
					{ kind: 'cas-demote' },
					{ kind: 'control-key-retirement' },
					{ kind: 'control-session-pruning' },
					{
						kind: 'local-step',
						tenants: ['acme', 'beta', 'current', fixtureTenant]
					}
				]
			],
			acmeOutcome: undefined,
			retiringOutcome: undefined,
			acmeMaintained: false
		});
	});

	// Every tenant whose object can still be woken has to convert, because the
	// contraction refuses to migrate an object whose caches record no access. An
	// offboarding tenant is still woken by the offboard drain, so it converts
	// too.
	it('plans catalogue migration for every tenant that is not offboarded', async () => {
		await provisionNamedTenant('active-migration', { configure: false });
		await provisionNamedTenant('suspended-migration', { configure: false });
		await provisionNamedTenant('offboarding-migration', { configure: false });
		await suspendTenant('suspended-migration');
		await writeEligibility('active-migration', {
			reconciledAt: isoTimestampSchema.parse('2026-01-01T00:00:00.000Z')
		});

		const database = drizzleD1(env.CUPBOARD_DB, { schema: d1Schema });
		await database
			.update(d1Schema.tenant)
			.set({ status: 'offboarding' })
			.where(
				eq(d1Schema.tenant.id, tenantIdSchema.parse('offboarding-migration'))
			)
			.run();

		const messages = await enqueueMaintenanceJobs(env, queueCollector([]));
		const catalogueMessages = messages.filter(
			(message) => message.kind === 'cache-catalogue-migration'
		);

		expect(catalogueMessages).toStrictEqual([
			{ kind: 'cache-catalogue-migration', tenant: 'active-migration' },
			{ kind: 'cache-catalogue-migration', tenant: 'offboarding-migration' },
			{ kind: 'cache-catalogue-migration', tenant: 'suspended-migration' }
		]);
	});

	it('executes a catalogue migration message regardless of tenant status', async () => {
		const seen: string[] = [];
		const decision = await executeMaintenanceQueueMessage(
			rootLogger(),
			env,
			new NarReadBufferPool(),
			{
				kind: 'cache-catalogue-migration',
				tenant: tenantIdSchema.parse('suspended-migration')
			},
			{
				migrateCacheCatalogue: (_env, tenant) => {
					seen.push(tenant);

					return Promise.resolve();
				}
			}
		);

		expect({ decision, seen }).toStrictEqual({
			decision: { action: 'ack' },
			seen: ['suspended-migration']
		});
	});

	it('attempts every batch when an earlier one fails, surfacing a typed error', async () => {
		const messages: MaintenanceQueueMessage[] = [
			...Array.from({ length: 120 }, (_, index): MaintenanceQueueMessage => ({
				kind: 'tenant-maintenance',
				tenant: tenantIdSchema.parse(`tenant-${String(index)}`)
			})),
			{ kind: 'blob-reaper' }
		];
		const attempted: MaintenanceQueueMessage[] = [];
		const rejection = new Error('queue unavailable');
		let call = 0;

		const sending = sendQueueMessages(
			{
				sendBatch: (batch) => {
					call += 1;
					attempted.push(...Array.from(batch, (entry) => entry.body));

					return call === 1
						? Promise.reject(rejection)
						: Promise.resolve(queueSendBatchResponse());
				}
			},
			messages
		);

		let outcome: { sent: boolean } | { error: unknown };
		try {
			await sending;
			outcome = { sent: true };
		} catch (error: unknown) {
			outcome = { error: queueBatchSendErrorShape(error) };
		}

		expect({ outcome, attempted }).toStrictEqual({
			outcome: {
				error: { name: QueueBatchSendError.name, errors: [rejection] }
			},
			attempted: messages
		});
	});

	it('aggregates a failure from every batch in send order', async () => {
		const messages: MaintenanceQueueMessage[] = Array.from(
			{ length: 150 },
			(_, index): MaintenanceQueueMessage => ({
				kind: 'tenant-maintenance',
				tenant: tenantIdSchema.parse(`tenant-${String(index)}`)
			})
		);
		const failures = [
			new Error('first batch down'),
			new Error('second batch down')
		];
		const attempted: MaintenanceQueueMessage[][] = [];
		let call = 0;

		const sending = sendQueueMessages(
			{
				sendBatch: (batch) => {
					attempted.push(Array.from(batch, (entry) => entry.body));
					const failure = failures.at(call);
					call += 1;

					return failure === undefined
						? Promise.resolve(queueSendBatchResponse())
						: Promise.reject(failure);
				}
			},
			messages
		);

		let outcome: { sent: boolean } | { error: unknown };
		try {
			await sending;
			outcome = { sent: true };
		} catch (error: unknown) {
			outcome = { error: queueBatchSendErrorShape(error) };
		}

		expect({ outcome, attempted }).toStrictEqual({
			outcome: {
				error: { name: QueueBatchSendError.name, errors: failures }
			},
			attempted: [messages.slice(0, 100), messages.slice(100)]
		});
	});

	it('scheduled entrypoint enqueues bounded maintenance jobs', async () => {
		await provisionNamedTenant('acme');
		await provisionNamedTenant('current');
		await provisionNamedTenant('retiring');
		await deleteEligibility('acme');
		await writeEligibility('current', {
			reconciledAt: isoTimestampSchema.parse('2026-01-01T00:00:00.000Z')
		});
		await offboardTenant('retiring');

		const sent: MaintenanceQueueMessage[] = [];
		await runWithClock('2026-01-01T00:00:00.000Z', () =>
			worker.scheduled(scheduledController(), {
				...env,
				MAINTENANCE_QUEUE: queueCollector(sent)
			})
		);

		expect({
			sent,
			acmeOutcome: await tenantMaintenanceFailureRow('acme', 'maintenance'),
			retiringOutcome: await tenantMaintenanceFailureRow('retiring', 'offboard')
		}).toStrictEqual({
			sent: [
				{ kind: 'tenant-maintenance', tenant: tenantIdSchema.parse('acme') },
				{ kind: 'offboard', tenant: 'retiring' },
				{ kind: 'blob-reaper' },
				{ kind: 'cas-reaper' },
				{ kind: 'blob-demote' },
				{ kind: 'cas-demote' },
				{ kind: 'control-key-retirement' },
				{ kind: 'control-session-pruning' },
				{ kind: 'local-step', tenants: ['acme', 'current', fixtureTenant] }
			],
			acmeOutcome: undefined,
			retiringOutcome: undefined
		});
	});

	it('brings every tenant to the current local step from the queue', async () => {
		await recordTransition('cache-identity', 'complete');
		await provisionNamedTenant('acme');
		await provisionNamedTenant('beta');

		const decision = await executeMaintenanceQueueMessage(
			rootLogger(),
			env,
			new NarReadBufferPool(),
			{
				kind: 'local-step',
				tenants: [tenantIdSchema.parse('acme'), tenantIdSchema.parse('beta')]
			}
		);

		expect({
			decision,
			acme: await localStepOf('acme'),
			beta: await localStepOf('beta')
		}).toStrictEqual({
			decision: { action: 'ack' },
			acme: currentLocalStep,
			beta: currentLocalStep
		});
	});

	it('prunes expired operator sessions and consumed nonces from the queue', async () => {
		await env.CUPBOARD_DB.batch([
			env.CUPBOARD_DB.prepare(
				"INSERT INTO control_consumed_subject_nonce (nonce, expires_at) VALUES ('expired-nonce', '2020-01-01T00:05:30.000Z'), ('live-nonce', '2999-01-01T00:00:00.000Z')"
			),
			env.CUPBOARD_DB.prepare(
				"INSERT INTO control_refresh_session_family (id, active_member_id, generation, created_at, expires_at, issuer, subject) VALUES ('expired', 'expired-member', 0, '2020-01-01T00:00:00.000Z', '2020-01-31T00:00:00.000Z', 'https://idp.example.test', 'global-admin')"
			),
			env.CUPBOARD_DB.prepare(
				"INSERT INTO control_refresh_session_member (id, family_id, generation, credential_hash, created_at) VALUES ('expired-member', 'expired', 0, 'hash', '2020-01-01T00:00:00.000Z')"
			)
		]);

		const decision = await executeMaintenanceQueueMessage(
			rootLogger(),
			env,
			new NarReadBufferPool(),
			{
				kind: 'control-session-pruning'
			}
		);
		const remaining = await env.CUPBOARD_DB.prepare(
			'SELECT (SELECT count(*) FROM control_refresh_session_family) AS families, (SELECT count(*) FROM control_refresh_session_member) AS members, (SELECT group_concat(nonce) FROM control_consumed_subject_nonce) AS nonces'
		).first();

		expect({ decision, remaining }).toStrictEqual({
			decision: { action: 'ack' },
			remaining: { families: 0, members: 0, nonces: 'live-nonce' }
		});
	});

	// Earlier builds enqueued this kind every hour, and such a message can
	// still be in the queue when this build deploys.
	it("acknowledges an earlier build's wake message without waking a tenant", async () => {
		await recordTransition('cache-identity', 'complete');
		await provisionNamedTenant('acme');

		const decision = await executeMaintenanceQueueMessage(
			rootLogger(),
			env,
			new NarReadBufferPool(),
			{
				kind: 'local-step-sweep'
			}
		);

		expect({
			decision,
			acme: await localStepOf('acme')
		}).toStrictEqual({ decision: { action: 'ack' }, acme: undefined });
	});

	it('enqueues the other jobs when the local-step selection fails', async () => {
		const fault = new Error('selection fault');
		const sent: MaintenanceQueueMessage[] = [];

		let caught: unknown;

		try {
			await enqueueMaintenanceJobs(
				{
					...env,
					CUPBOARD_DB: flakyD1(env.CUPBOARD_DB, {
						failures: 1,
						matches: (query) => query.includes('local_step_progressed_at'),
						error: fault
					})
				},
				queueCollector(sent)
			);
		} catch (error) {
			caught = error;
		}

		expect({ isFault: caught === fault, sent }).toStrictEqual({
			isFault: true,
			sent: [
				{ kind: 'blob-reaper' },
				{ kind: 'cas-reaper' },
				{ kind: 'blob-demote' },
				{ kind: 'cas-demote' },
				{ kind: 'control-key-retirement' },
				{ kind: 'control-session-pruning' }
			]
		});
	});

	it('enqueues the other jobs and reports both failures when the membership step and the local-step selection fail', async () => {
		const membershipFault = new Error('membership fault');
		const selectionFault = new Error('selection fault');
		const sent: MaintenanceQueueMessage[] = [];

		let caught: unknown;

		try {
			await enqueueMaintenanceJobs(
				{
					...env,
					TENANT_CACHE: new Proxy(env.TENANT_CACHE, {
						get: (target, property) =>
							property === 'list'
								? () => Promise.reject(membershipFault)
								: passThrough(target, property)
					}),
					CUPBOARD_DB: flakyD1(env.CUPBOARD_DB, {
						failures: 1,
						matches: (query) => query.includes('local_step_progressed_at'),
						error: selectionFault
					})
				},
				queueCollector(sent)
			);
		} catch (error) {
			caught = error;
		}

		expect({
			errors: caught instanceof AggregateError ? caught.errors : caught,
			sent
		}).toStrictEqual({
			errors: [membershipFault, selectionFault],
			sent: [
				{ kind: 'blob-reaper' },
				{ kind: 'cas-reaper' },
				{ kind: 'blob-demote' },
				{ kind: 'cas-demote' },
				{ kind: 'control-key-retirement' },
				{ kind: 'control-session-pruning' }
			]
		});
	});

	// The fixture tenant has not recorded a step either, so every tick wakes it
	// too.
	it('enqueues a wake on every tick for each pending tenant that is not working', async () => {
		await provisionNamedTenant('stalled', { configure: false });
		await provisionNamedTenant('unwoken', { configure: false });
		await provisionNamedTenant('working', { configure: false });
		await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
			.update(d1Schema.tenant)
			.set({
				localStepAttemptedAt: isoTimestamp(new Date()),
				localStepProgressedAt: isoTimestamp(new Date())
			})
			.where(eq(d1Schema.tenant.id, tenantIdSchema.parse('working')))
			.run();
		await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
			.update(d1Schema.tenant)
			.set({
				localStepAttemptedAt: isoTimestamp(new Date()),
				localStepError: 'InjectedPageFault'
			})
			.where(eq(d1Schema.tenant.id, tenantIdSchema.parse('stalled')))
			.run();

		const sent: MaintenanceQueueMessage[] = [];
		await enqueueMaintenanceJobs(env, queueCollector(sent));

		expect(
			sent.filter((message) => message.kind === 'local-step')
		).toStrictEqual([
			{
				kind: 'local-step',
				tenants: [
					tenantIdSchema.parse('stalled'),
					tenantIdSchema.parse('unwoken'),
					fixtureTenant
				]
			}
		]);
	});

	it('executes stale tenant maintenance messages as no-ops', async () => {
		await provisionNamedTenant('acme');
		await writeEligibility('acme', {
			reconciledAt: isoTimestampSchema.parse('2026-01-01T00:00:00.000Z')
		});

		const seen: string[] = [];
		const decision = await runWithClock('2026-01-01T00:00:00.000Z', () =>
			executeMaintenanceQueueMessage(
				rootLogger(),
				env,
				new NarReadBufferPool(),
				{ kind: 'tenant-maintenance', tenant: tenantIdSchema.parse('acme') },
				{
					maintainTenant: (_logger, _env, id) => {
						seen.push(id);

						return Promise.resolve();
					}
				}
			)
		);

		expect({
			decision,
			seen,
			outcome: await tenantMaintenanceFailureRow('acme', 'maintenance'),
			maintained: await wasTenantMaintained('acme')
		}).toStrictEqual({
			decision: { action: 'ack' },
			seen: [],
			outcome: undefined,
			maintained: false
		});
	});

	it('runs a tenant-verify message regardless of the maintenance cadence', async () => {
		await provisionNamedTenant('acme');
		// Freshly maintained, so an ordinary maintenance message would be a
		// stale no-op; the verify pass was asked for by a commit and runs anyway.
		await writeEligibility('acme', {
			reconciledAt: isoTimestampSchema.parse('2026-01-01T00:00:00.000Z')
		});

		const seen: string[] = [];
		const decision = await runWithClock('2026-01-01T00:00:00.000Z', () =>
			executeMaintenanceQueueMessage(
				rootLogger(),
				env,
				new NarReadBufferPool(),
				{ kind: 'tenant-verify', tenant: tenantIdSchema.parse('acme') },
				{
					verifyTenant: (_logger, _env, id) => {
						seen.push(id);

						return Promise.resolve();
					}
				}
			)
		);

		expect({ decision, seen }).toStrictEqual({
			decision: { action: 'ack' },
			seen: ['acme']
		});
	});

	it('retries a tenant-verify message whose pass fails and fails its span', async () => {
		recordSpans();
		const decision = await withSpan('message', {}, () =>
			executeMaintenanceQueueMessage(
				rootLogger(),
				env,
				new NarReadBufferPool(),
				{ kind: 'tenant-verify', tenant: tenantIdSchema.parse('acme') },
				{ verifyTenant: () => Promise.reject(new RangeError('verify failed')) }
			)
		);

		const span = finishedSpans().find(({ name }) => name === 'message');
		expect({
			decision,
			status: span?.status.code,
			errorType: span?.attributes['error.type']
		}).toStrictEqual({
			decision: {
				action: 'retry',
				delaySeconds: 60,
				reason: 'RangeError: verify failed'
			},
			status: SpanStatusCode.ERROR,
			errorType: 'RangeError'
		});
	});

	it('records tenant maintenance queue outcomes after an actual attempt', async () => {
		await provisionNamedTenant('acme');
		await deleteEligibility('acme');

		const decision = await runWithClock('2026-01-02T00:00:00.000Z', () =>
			executeMaintenanceQueueMessage(
				rootLogger(),
				env,
				new NarReadBufferPool(),
				{ kind: 'tenant-maintenance', tenant: tenantIdSchema.parse('acme') },
				{
					maintainTenant: () =>
						Promise.reject(new Error('queue maintenance failed'))
				}
			)
		);
		const outcome = await tenantMaintenanceFailureRow('acme', 'maintenance');

		expect({
			decision,
			outcome,
			maintained: await wasTenantMaintained('acme')
		}).toStrictEqual({
			decision: { action: 'ack' },
			outcome: {
				consecutiveFailures: 1,
				lastError: 'Error: queue maintenance failed',
				lastFailedAt: '2026-01-02T00:00:00.000Z',
				lastSuccessAt: undefined
			},
			maintained: true
		});
	});

	it('retries global queue work when the bounded pass fails', async () => {
		const decision = await executeMaintenanceQueueMessage(
			rootLogger(),
			env,
			new NarReadBufferPool(),
			{ kind: 'blob-reaper' },
			{ runBlobReaper: () => Promise.reject(new Error('r2 unavailable')) }
		);

		expect(decision).toStrictEqual({
			action: 'retry',
			delaySeconds: 60,
			reason: 'Error: r2 unavailable'
		});
	});

	it('passes the stored reaper phase to the bounded queue operation', async () => {
		const phases: string[] = [];
		const decision = await executeMaintenanceQueueMessage(
			rootLogger(),
			env,
			new NarReadBufferPool(),
			{ kind: 'cas-reaper', phase: 'collect' },
			{
				runCasReaper: (_logger, _env, phase) => {
					phases.push(phase);

					return Promise.resolve();
				}
			}
		);

		expect({ decision, phases }).toStrictEqual({
			decision: { action: 'ack' },
			phases: ['collect']
		});
	});

	it('acks an already-offboarded queue message without recording a fresh outcome', async () => {
		await provisionNamedTenant('retiring');
		await finaliseOffboardedTenant(
			drizzleD1(env.CUPBOARD_DB, { schema: d1Schema }),
			tenantIdSchema.parse('retiring')
		);

		const decision = await executeMaintenanceQueueMessage(
			rootLogger(),
			env,
			new NarReadBufferPool(),
			{
				kind: 'offboard',
				tenant: tenantIdSchema.parse('retiring')
			}
		);

		expect({
			decision,
			outcome: await tenantMaintenanceFailureRow('retiring', 'offboard')
		}).toStrictEqual({
			decision: { action: 'ack' },
			outcome: undefined
		});
	});

	it('acks stale offboard messages for tenants that are not offboarding', async () => {
		await provisionNamedTenant('active');
		await provisionNamedTenant('suspended');
		await suspendTenant('suspended');

		const seen: string[] = [];
		const decisions = await Promise.all(
			['active', 'suspended', 'absent'].map((tenant) =>
				executeMaintenanceQueueMessage(
					rootLogger(),
					env,
					new NarReadBufferPool(),
					{ kind: 'offboard', tenant: tenantIdSchema.parse(tenant) },
					{
						drainTenant: (_logger, _env, id) => {
							seen.push(id);

							return Promise.resolve();
						}
					}
				)
			)
		);

		expect({
			decisions,
			seen,
			activeOutcome: await tenantMaintenanceFailureRow('active', 'offboard'),
			suspendedOutcome: await tenantMaintenanceFailureRow(
				'suspended',
				'offboard'
			),
			absentOutcome: await tenantMaintenanceFailureRow('absent', 'offboard')
		}).toStrictEqual({
			decisions: [{ action: 'ack' }, { action: 'ack' }, { action: 'ack' }],
			seen: [],
			activeOutcome: undefined,
			suspendedOutcome: undefined,
			absentOutcome: undefined
		});
	});

	it('queue entrypoint acks, retries, and logs messages independently', async () => {
		const actions: QueueMessageAction[] = [];
		const batch = queueBatch(
			[
				queueMessage('success', { kind: 'control-key-retirement' }, actions),
				queueMessage('retry', { kind: 'blob-demote' }, actions),
				queueMessage('invalid', { kind: 'unknown' }, actions)
			],
			actions
		);
		const capture = startCapture();

		try {
			await worker.queue(batch, {
				...env,
				CRON_STATE: {
					...env.CRON_STATE,
					get: () => Promise.reject(new Error('kv unavailable'))
				}
			});
		} finally {
			capture.stop();
		}
		const warnings = capture.logs
			.filter((entry) => entry.level === 'warning')
			.map((entry) => [entry.message, warningDetailShape(entry.properties)]);
		const errors = capture.logs
			.filter((entry) => entry.level === 'error')
			.map((entry) => [entry.message, entry.properties]);

		expect({
			actions,
			warnings,
			errors
		}).toStrictEqual({
			actions: [
				{ target: 'message', id: 'success', action: 'ack' },
				{
					target: 'message',
					id: 'retry',
					action: 'retry',
					delaySeconds: 60
				},
				{ target: 'message', id: 'invalid', action: 'ack' }
			],
			warnings: [
				[
					'maintenance queue message rejected',
					{
						worker: 'scheduled',
						queue: 'cupboard-maintenance',
						messageId: 'invalid',
						attempts: 1,
						issues: [
							{
								code: 'invalid_union',
								discriminator: 'kind',
								errors: [],
								note: 'No matching discriminator',
								options: [
									'cache-catalogue-migration',
									'tenant-maintenance',
									'tenant-verify',
									'offboard',
									'blob-reaper',
									'cas-reaper',
									'blob-demote',
									'narinfo-refresh',
									'narinfo-refresh-tenant',
									'membership-refresh',
									'cas-demote',
									'control-key-retirement',
									'control-session-pruning',
									'local-step',
									'local-step-sweep',
									'github-pull-request-closed',
									'github-hook-deleted'
								],
								path: ['kind']
							}
						]
					}
				]
			],
			errors: [
				[
					'maintenance queue operation failed',
					{
						worker: 'scheduled',
						queue: 'cupboard-maintenance',
						messageId: 'retry',
						attempts: 1,
						kind: 'blob-demote',
						error: new Error('kv unavailable')
					}
				],
				[
					'maintenance queue message retrying',
					{
						worker: 'scheduled',
						queue: 'cupboard-maintenance',
						messageId: 'retry',
						attempts: 1,
						delaySeconds: 60,
						kind: 'blob-demote',
						reason: 'Error: kv unavailable'
					}
				]
			]
		});
	});

	it.each<{
		readonly name: string;
		readonly body: Readonly<Record<string, unknown>>;
		readonly line: Readonly<Record<string, unknown>>;
	}>([
		{
			name: 'a shared reaper',
			body: { kind: 'cas-reaper' },
			line: {
				method: 'cas-reaper',
				...noCost,
				d1Calls: 2,
				d1RowsRead: 1,
				d1CallsWithoutRows: 1
			}
		},
		{
			name: "one tenant's offboarding",
			body: { kind: 'offboard', tenant: 'absent' },
			line: {
				method: 'offboard',
				tenant: 'absent',
				...noCost,
				d1Calls: 1,
				d1CallsWithoutRows: 1
			}
		}
	])(
		'logs the cost of $name under its message kind',
		async ({ body, line }) => {
			const actions: QueueMessageAction[] = [];
			const batch = queueBatch([queueMessage('cost', body, actions)], actions);
			const capture = startCapture();

			try {
				await worker.queue(batch, env);
			} finally {
				capture.stop();
			}

			expect(
				capture.logs
					.filter(
						(entry) =>
							entry.message === 'method finished' &&
							entry.properties.method === line.method
					)
					.map((entry) => entry.properties)
			).toStrictEqual([
				{
					worker: 'scheduled',
					queue: 'cupboard-maintenance',
					messageId: 'cost',
					attempts: 1,
					...line
				}
			]);
		}
	);

	it('logs the cost of enqueuing the cron jobs', async () => {
		const capture = startCapture();

		try {
			await worker.scheduled(scheduledController(), {
				...env,
				MAINTENANCE_QUEUE: queueCollector([])
			});
		} finally {
			capture.stop();
		}

		expect(
			capture.logs
				.filter(
					(entry) =>
						entry.message === 'method finished' &&
						entry.properties.method === 'cron-enqueue'
				)
				.map((entry) => entry.properties)
		).toStrictEqual([
			{
				method: 'cron-enqueue',
				...noCost,
				d1Calls: 6,
				d1CallsWithoutRows: 6
			}
		]);
	});

	it('logs the reaper phase when a continuation fails', async () => {
		const actions: QueueMessageAction[] = [];
		const batch = queueBatch(
			[
				queueMessage(
					'retry',
					{ kind: 'blob-reaper', phase: 'recover' },
					actions
				)
			],
			actions
		);
		const capture = startCapture();

		try {
			await worker.queue(batch, {
				...env,
				MAINTENANCE_QUEUE: {
					...env.MAINTENANCE_QUEUE,
					sendBatch: () => Promise.reject(new Error('queue unavailable'))
				}
			});
		} finally {
			capture.stop();
		}
		const errors = capture.logs
			.filter((entry) => entry.level === 'error')
			.map((entry) => [entry.message, entry.properties]);

		expect({ actions, errors }).toStrictEqual({
			actions: [
				{
					target: 'message',
					id: 'retry',
					action: 'retry',
					delaySeconds: 60
				}
			],
			errors: [
				[
					'maintenance queue operation failed',
					{
						worker: 'scheduled',
						queue: 'cupboard-maintenance',
						messageId: 'retry',
						attempts: 1,
						kind: 'blob-reaper',
						error: new QueueBatchSendError([new Error('queue unavailable')])
					}
				],
				[
					'maintenance queue message retrying',
					{
						worker: 'scheduled',
						queue: 'cupboard-maintenance',
						messageId: 'retry',
						attempts: 1,
						delaySeconds: 60,
						kind: 'blob-reaper',
						phase: 'recover',
						reason: 'QueueBatchSendError'
					}
				]
			]
		});
	});

	it('skips active tenants with current idle eligibility', async () => {
		await provisionNamedTenant('acme');
		await provisionNamedTenant('beta');
		await suspendTenant('v1');
		await writeEligibility('acme', {
			reconciledAt: isoTimestampSchema.parse('2026-01-01T00:00:00.000Z')
		});
		await writeEligibility('beta', {
			reconciledAt: isoTimestampSchema.parse('2026-01-01T00:00:00.000Z')
		});

		const seen: string[] = [];
		await runWithClock('2026-01-01T00:00:00.000Z', () =>
			runMaintenanceBatch(rootLogger(), env, 10, (_logger, _env, tenant) => {
				seen.push(tenant);

				return Promise.resolve();
			})
		);

		expect({
			seen,
			acme: await wasTenantMaintained('acme'),
			beta: await wasTenantMaintained('beta'),
			fixture: await wasTenantMaintained('v1')
		}).toStrictEqual({
			seen: [],
			acme: false,
			beta: false,
			fixture: false
		});
	});

	it('schedules tenants whose eligibility is missing or stale', async () => {
		await provisionNamedTenant('acme');
		await provisionNamedTenant('beta');
		await provisionNamedTenant('current');
		await suspendTenant('v1');
		await deleteEligibility('acme');
		await writeEligibility('beta', {
			reconciledAt: isoTimestampSchema.parse('2025-12-31T17:59:59.000Z')
		});
		await writeEligibility('current', {
			reconciledAt: isoTimestampSchema.parse('2026-01-01T00:00:00.000Z')
		});

		const seen: string[] = [];
		await runWithClock('2026-01-01T00:00:00.000Z', () =>
			runMaintenanceBatch(rootLogger(), env, 10, (_logger, _env, id) => {
				seen.push(id);

				return Promise.resolve();
			})
		);

		expect(seen).toStrictEqual(['acme', 'beta']);
	});

	it('schedules tenants with due eligibility signals', async () => {
		// `delete` and `verify` use the fixed past `wakeImmediately` value for work
		// that is due now. Seed the same value so the cron selects these rows with
		// its `lte` query.
		const wakeImmediately = isoTimestamp(new Date(0));
		// A fresh maintenance pass writes this earlier instant while it runs.
		const passInProgress = isoTimestamp(new Date(-1));

		await provisionNamedTenant('delete');
		await provisionNamedTenant('idle');
		await provisionNamedTenant('pass');
		await provisionNamedTenant('root');
		await provisionNamedTenant('upload');
		await provisionNamedTenant('verify');
		await suspendTenant('v1');
		await writeEligibility('delete', {
			nextWakeAt: wakeImmediately,
			reconciledAt: isoTimestampSchema.parse('2026-01-01T00:00:00.000Z')
		});
		await writeEligibility('idle', {
			reconciledAt: isoTimestampSchema.parse('2026-01-01T00:00:00.000Z')
		});
		await writeEligibility('pass', {
			nextWakeAt: passInProgress,
			reconciledAt: isoTimestampSchema.parse('2026-01-01T00:00:00.000Z')
		});
		await writeEligibility('root', {
			nextWakeAt: isoTimestampSchema.parse('2026-01-01T00:00:00.000Z'),
			reconciledAt: isoTimestampSchema.parse('2026-01-01T00:00:00.000Z')
		});
		await writeEligibility('upload', {
			nextWakeAt: isoTimestampSchema.parse('2026-01-01T00:00:00.000Z'),
			reconciledAt: isoTimestampSchema.parse('2026-01-01T00:00:00.000Z')
		});
		await writeEligibility('verify', {
			nextWakeAt: wakeImmediately,
			reconciledAt: isoTimestampSchema.parse('2026-01-01T00:00:00.000Z')
		});

		const seen: string[] = [];
		await runWithClock('2026-01-01T00:00:00.000Z', () =>
			runMaintenanceBatch(rootLogger(), env, 10, (_logger, _env, id) => {
				seen.push(id);

				return Promise.resolve();
			})
		);

		expect(seen).toStrictEqual(['delete', 'pass', 'root', 'upload', 'verify']);
	});

	it('records maintenance failures durably while maintaining later tenants', async () => {
		await provisionNamedTenant('acme');
		await provisionNamedTenant('beta');
		await suspendTenant('v1');
		await deleteEligibility('acme');
		await deleteEligibility('beta');

		const seen: string[] = [];
		const firstFailure = new Error('maintenance failed');
		const error = await runWithClock('2026-01-02T00:00:00.000Z', async () => {
			try {
				await runMaintenanceBatch(rootLogger(), env, 2, (_logger, _env, id) => {
					seen.push(id);

					if (id === 'acme') {
						return Promise.reject(firstFailure);
					}

					return Promise.resolve();
				});
				return;
			} catch (error_: unknown) {
				return error_;
			}
		});
		const afterFailure = {
			acme: await tenantMaintenanceFailureRow('acme', 'maintenance'),
			beta: await tenantMaintenanceFailureRow('beta', 'maintenance'),
			acmeMaintained: await wasTenantMaintained('acme'),
			betaMaintained: await wasTenantMaintained('beta')
		};

		await runWithClock('2026-01-03T00:00:00.000Z', () =>
			runMaintenanceBatch(rootLogger(), env, 1, () => Promise.resolve())
		);
		const afterSuccess = await tenantMaintenanceFailureRow(
			'acme',
			'maintenance'
		);
		expect({
			error: aggregateErrorShape(error),
			seen,
			afterFailure: {
				acme: afterFailure.acme,
				beta: afterFailure.beta,
				acmeMaintained: afterFailure.acmeMaintained,
				betaMaintained: afterFailure.betaMaintained
			},
			afterSuccess
		}).toStrictEqual({
			error: {
				name: 'AggregateError',
				errors: [firstFailure]
			},
			seen: ['acme', 'beta'],
			afterFailure: {
				acme: {
					consecutiveFailures: 1,
					lastError: 'Error: maintenance failed',
					lastFailedAt: '2026-01-02T00:00:00.000Z',
					lastSuccessAt: undefined
				},
				beta: {
					consecutiveFailures: 0,
					lastError: undefined,
					lastFailedAt: undefined,
					lastSuccessAt: '2026-01-02T00:00:00.000Z'
				},
				acmeMaintained: true,
				betaMaintained: true
			},
			afterSuccess: {
				consecutiveFailures: 0,
				lastError: 'Error: maintenance failed',
				lastFailedAt: '2026-01-02T00:00:00.000Z',
				lastSuccessAt: '2026-01-03T00:00:00.000Z'
			}
		});
	});

	it('bounds concurrent tenant maintenance passes', async () => {
		for (const tenant of ['acme', 'beta', 'gamma', 'delta', 'epsilon']) {
			await provisionNamedTenant(tenant);
			await deleteEligibility(tenant);
		}
		await suspendTenant('v1');

		let active = 0;
		let maxActive = 0;
		const seen: string[] = [];
		const started = Promise.withResolvers<undefined>();
		const release = Promise.withResolvers<undefined>();

		const running = runMaintenanceBatch(
			rootLogger(),
			env,
			5,
			async (_logger, _env, id) => {
				seen.push(id);
				active += 1;
				maxActive = Math.max(maxActive, active);
				if (active === 4) {
					started.resolve(undefined);
				}
				await release.promise;
				active -= 1;
			}
		);
		await started.promise;
		release.resolve(undefined);
		await running;

		expect({ seen, maxActive }).toStrictEqual({
			seen: ['acme', 'beta', 'delta', 'epsilon', 'gamma'],
			maxActive: 4
		});
	});

	it('records offboard failures durably and resets them after success', async () => {
		await provisionNamedTenant('acme');
		await provisionNamedTenant('beta');
		await offboardTenant('acme');
		await offboardTenant('beta');

		const seen: string[] = [];
		const firstFailure = new TypeError('offboard failed');
		const error = await runWithClock('2026-01-02T00:00:00.000Z', async () => {
			try {
				await runOffboardBatch(
					rootLogger(),
					env,
					2,
					1,
					1,
					(_logger, _env, id) => {
						seen.push(id);

						if (id === 'acme') {
							return Promise.reject(firstFailure);
						}

						return Promise.resolve();
					}
				);
				return;
			} catch (error_: unknown) {
				return error_;
			}
		});
		const afterFailure = {
			acme: await tenantMaintenanceFailureRow('acme', 'offboard'),
			beta: await tenantMaintenanceFailureRow('beta', 'offboard')
		};

		await runWithClock('2026-01-03T00:00:00.000Z', () =>
			runOffboardBatch(rootLogger(), env, 1, 1, 1, () => Promise.resolve())
		);
		const afterSuccess = await tenantMaintenanceFailureRow('acme', 'offboard');

		expect({
			error: aggregateErrorShape(error),
			seen,
			afterFailure: {
				acme: afterFailure.acme,
				beta: afterFailure.beta
			},
			afterSuccess
		}).toStrictEqual({
			error: {
				name: 'AggregateError',
				errors: [firstFailure]
			},
			seen: ['acme', 'beta'],
			afterFailure: {
				acme: {
					consecutiveFailures: 1,
					lastError: 'TypeError: offboard failed',
					lastFailedAt: '2026-01-02T00:00:00.000Z',
					lastSuccessAt: undefined
				},
				beta: {
					consecutiveFailures: 0,
					lastError: undefined,
					lastFailedAt: undefined,
					lastSuccessAt: '2026-01-02T00:00:00.000Z'
				}
			},
			afterSuccess: {
				consecutiveFailures: 0,
				lastError: 'TypeError: offboard failed',
				lastFailedAt: '2026-01-02T00:00:00.000Z',
				lastSuccessAt: '2026-01-03T00:00:00.000Z'
			}
		});
	});
});

// The tenant's recorded local step. A step that has not been recorded reads as
// undefined.
async function localStepOf(tenant: string): Promise<number | undefined> {
	const row = await drizzleD1(env.CUPBOARD_DB, { schema: d1Schema })
		.select({ localStep: d1Schema.tenant.localStep })
		.from(d1Schema.tenant)
		.where(eq(d1Schema.tenant.id, tenantIdSchema.parse(tenant)))
		.get();

	return row?.localStep ?? undefined;
}

async function writeEligibility(
	tenant: string,
	fields: Partial<
		Omit<typeof d1Schema.tenantMaintenanceEligibility.$inferInsert, 'tenant'>
	>
): Promise<void> {
	await drizzleD1(env.CUPBOARD_DB, {
		schema: {
			tenantMaintenanceEligibility: d1Schema.tenantMaintenanceEligibility
		}
	})
		.insert(d1Schema.tenantMaintenanceEligibility)
		.values({
			tenant: tenantIdSchema.parse(tenant),
			reconciledAt: isoTimestampSchema.parse('2026-01-01T00:00:00.000Z'),
			...fields
		})
		.onConflictDoUpdate({
			target: d1Schema.tenantMaintenanceEligibility.tenant,
			set: {
				nextWakeAt: fields.nextWakeAt ?? sql`null`,
				reconciledAt:
					fields.reconciledAt ??
					isoTimestampSchema.parse('2026-01-01T00:00:00.000Z')
			}
		})
		.run();
}

async function deleteEligibility(tenant: string): Promise<void> {
	await drizzleD1(env.CUPBOARD_DB, {
		schema: {
			tenantMaintenanceEligibility: d1Schema.tenantMaintenanceEligibility
		}
	})
		.delete(d1Schema.tenantMaintenanceEligibility)
		.where(
			eq(
				d1Schema.tenantMaintenanceEligibility.tenant,
				tenantIdSchema.parse(tenant)
			)
		)
		.run();
}

async function runWithClock<T>(
	now: string,
	body: () => Promise<T>
): Promise<T> {
	vi.useFakeTimers();
	vi.setSystemTime(new Date(now));

	try {
		return await body();
	} finally {
		vi.useRealTimers();
	}
}

type QueueMessageAction =
	| {
			readonly target: 'message';
			readonly id: string;
			readonly action: 'ack' | 'retry';
			readonly delaySeconds?: number;
	  }
	| {
			readonly target: 'batch';
			readonly action: 'ack' | 'retry';
	  };

function queueBatch(
	messages: readonly Message[],
	actions: QueueMessageAction[]
): MessageBatch {
	return {
		messages,
		queue: 'cupboard-maintenance',
		metadata: {
			metrics: {
				backlogBytes: 0,
				backlogCount: 0
			}
		},
		ackAll: () => {
			actions.push({ target: 'batch', action: 'ack' });
		},
		retryAll: () => {
			actions.push({ target: 'batch', action: 'retry' });
		}
	};
}

function queueMessage(
	id: string,
	body: unknown,
	actions: QueueMessageAction[]
): Message {
	return {
		id,
		timestamp: new Date('2026-01-01T00:00:00.000Z'),
		attempts: 1,
		body,
		ack: () => {
			actions.push({ target: 'message', id, action: 'ack' });
		},
		retry: (options) => {
			actions.push({
				target: 'message',
				id,
				action: 'retry',
				delaySeconds: options?.delaySeconds
			});
		}
	};
}

function queueSendBatchResponse(): QueueSendBatchResponse {
	return {
		metadata: {
			metrics: {
				backlogBytes: 0,
				backlogCount: 0
			}
		}
	};
}

function queueSendResponse(): QueueSendResponse {
	return {
		metadata: {
			metrics: {
				backlogBytes: 0,
				backlogCount: 0
			}
		}
	};
}

function queueCollector(
	sent: MaintenanceQueueMessage[]
): Queue<MaintenanceQueueMessage> {
	return {
		metrics: () =>
			Promise.resolve({
				backlogBytes: 0,
				backlogCount: 0
			}),
		send: (message) => {
			sent.push(message);

			return Promise.resolve(queueSendResponse());
		},
		sendBatch: (batch) => {
			sent.push(...Array.from(batch, (entry) => entry.body));

			return Promise.resolve(queueSendBatchResponse());
		}
	};
}
