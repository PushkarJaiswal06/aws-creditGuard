import { describe, expect, it } from 'vitest';
import { parseWorkloadIntent, SCHEMA_VERSION_V1, type WorkloadIntent } from '@credit-guard/contracts';
import {
  applyConservativeIntentChange,
  GUARDRAIL_EDITOR_ROLE,
  writeConservativeIntentChange,
} from '@credit-guard/response';

// FR-02 / FR-17: the dashboard may only make the Guard more conservative.
const NOW = '2026-12-20T04:00:00.000Z';

function intent(overrides: Partial<WorkloadIntent> = {}): WorkloadIntent {
  return parseWorkloadIntent({
    schemaVersion: SCHEMA_VERSION_V1,
    intentRevision: 3,
    accountAlias: 'demo',
    region: 'us-east-1',
    resourceId: 'lambda:clip-processor',
    service: 'aws-lambda',
    protectionStatus: 'opted-in',
    protectedWindows: [{ startUtc: '2026-12-19T00:00:00.000Z', endUtc: '2026-12-19T01:00:00.000Z' }],
    plannedWorkWindows: [],
    optedInActions: ['set-lambda-concurrency-cap'],
    triggerType: 'sqs',
    currentConfig: {
      reservedConcurrentExecutions: null,
      configVersion: 'cfg-1',
      observedAtUtc: '2026-12-20T03:59:00.000Z',
      lastModifiedUtc: null,
      maxAgeSeconds: 300,
    },
    baseline: { expectedRequestsPerHour: 0, expectedGbSecondsPerHour: 0, expectedHourlyCostUsd: '0' },
    impactThreshold: { minSpikeMultiplier: 2, minHourlyIncreaseUsd: '0.000001', minHorizonImpactUsd: '0.000001' },
    proposedCapConcurrency: 0,
    queueSnapshot: null,
    updatedBy: 'bootstrap',
    updatedAtUtc: '2026-12-19T00:00:00.000Z',
    ...overrides,
  });
}

describe('FR-02 conservative-only dashboard guardrails', () => {
  it('adds a future planned-work window, bumps revision, records actor, prunes expired windows', () => {
    const r = applyConservativeIntentChange({
      current: intent(),
      change: { addPlannedWorkWindow: { startUtc: '2026-12-20T04:00:00Z', endUtc: '2026-12-20T06:00:00Z' } },
      actorId: 'operator-sub',
      nowUtc: NOW,
    });
    expect(r.accepted).toBe(true);
    expect(r.intent!.intentRevision).toBe(4);
    expect(r.intent!.updatedBy).toBe('operator-sub');
    expect(r.intent!.plannedWorkWindows).toEqual([
      { startUtc: '2026-12-20T04:00:00.000Z', endUtc: '2026-12-20T06:00:00.000Z' },
    ]);
    expect(r.intent!.protectedWindows).toEqual([]);
    expect(r.intent!.optedInActions).toEqual(['set-lambda-concurrency-cap']);
  });

  it('marks a workload protected and adds a protected window', () => {
    const r = applyConservativeIntentChange({
      current: intent(),
      change: {
        markProtected: true,
        addProtectedWindow: { startUtc: '2026-12-20T05:00:00Z', endUtc: '2026-12-20T07:00:00Z' },
      },
      actorId: 'operator-sub',
      nowUtc: NOW,
    });
    expect(r.accepted).toBe(true);
    expect(r.intent!.protectionStatus).toBe('protected');
    expect(r.changes).toHaveLength(2);
  });

  it('refuses any loosening or unknown edit', () => {
    for (const change of [
      { protectionStatus: 'opted-in' },
      { optedInActions: ['set-lambda-concurrency-cap'] },
      { removeProtectedWindow: 0 },
      { markProtected: false },
      {},
    ]) {
      const r = applyConservativeIntentChange({ current: intent(), change, actorId: 'op', nowUtc: NOW });
      expect(r.accepted).toBe(false);
      expect(r.intent).toBeNull();
    }
  });

  it('refuses past, inverted, over-long or far-future windows', () => {
    const bad = [
      { startUtc: '2026-12-20T01:00:00Z', endUtc: '2026-12-20T02:00:00Z' },
      { startUtc: '2026-12-20T06:00:00Z', endUtc: '2026-12-20T05:00:00Z' },
      { startUtc: '2026-12-20T05:00:00Z', endUtc: '2026-12-29T05:00:00Z' },
      { startUtc: '2027-02-20T05:00:00Z', endUtc: '2027-02-20T06:00:00Z' },
      { startUtc: 'not-a-time', endUtc: '2026-12-20T06:00:00Z' },
    ];
    for (const w of bad) {
      const r = applyConservativeIntentChange({
        current: intent(),
        change: { addPlannedWorkWindow: w },
        actorId: 'op',
        nowUtc: NOW,
      });
      expect(r.accepted).toBe(false);
    }
  });

  it('requires the approver role and verifies the write on read-back', async () => {
    let stored: WorkloadIntent | null = intent();
    const store = {
      getTrustedWorkloadIntent: async () => stored,
      putTrustedWorkloadIntent: async (i: WorkloadIntent) => {
        stored = i;
      },
    };
    const base = {
      store,
      accountAlias: 'demo',
      region: 'us-east-1',
      resourceId: 'lambda:clip-processor',
      change: { markProtected: true },
      actorId: 'op',
      nowUtc: NOW,
    };
    const denied = await writeConservativeIntentChange({ ...base, actorRoles: ['credit-guard:viewer'] });
    expect(denied.accepted).toBe(false);
    expect(stored!.protectionStatus).toBe('opted-in');

    const ok = await writeConservativeIntentChange({ ...base, actorRoles: [GUARDRAIL_EDITOR_ROLE] });
    expect(ok.accepted).toBe(true);
    expect(stored!.protectionStatus).toBe('protected');
    expect(stored!.intentRevision).toBe(4);
  });
});
