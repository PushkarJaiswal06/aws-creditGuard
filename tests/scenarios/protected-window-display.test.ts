import { describe, expect, it } from 'vitest';
import { parseWorkloadIntent, SCHEMA_VERSION_V1, type WorkloadIntent } from '@credit-guard/contracts';
import { applyConservativeIntentChange } from '@credit-guard/response';
import { summarizeProtectedWindows } from '../../services/dashboard/src/durable-state-provider.js';

// R28 hosted review: the drawer said "No protected windows configured" while the trusted
// intent held two active windows, and a repeated click stored a second, near-identical window.
const NOW = '2026-12-20T13:20:00.000Z';
const NOW_MS = Date.parse(NOW);

function intent(overrides: Partial<WorkloadIntent> = {}): WorkloadIntent {
  return parseWorkloadIntent({
    schemaVersion: SCHEMA_VERSION_V1,
    intentRevision: 3,
    accountAlias: 'demo',
    region: 'us-east-1',
    resourceId: 'lambda:clip-processor',
    service: 'aws-lambda',
    protectionStatus: 'opted-in',
    protectedWindows: [],
    plannedWorkWindows: [],
    optedInActions: ['set-lambda-concurrency-cap'],
    triggerType: 'sqs',
    currentConfig: {
      reservedConcurrentExecutions: null,
      configVersion: 'cfg-1',
      observedAtUtc: '2026-12-20T13:19:00.000Z',
      lastModifiedUtc: null,
      maxAgeSeconds: 300,
    },
    baseline: { expectedRequestsPerHour: 0, expectedGbSecondsPerHour: 0, expectedHourlyCostUsd: '0' },
    impactThreshold: { minSpikeMultiplier: 2, minHourlyIncreaseUsd: '0.000001', minHorizonImpactUsd: '0.000001' },
    proposedCapConcurrency: 0,
    queueSnapshot: null,
    updatedBy: 'bootstrap',
    updatedAtUtc: '2026-12-20T12:00:00.000Z',
    ...overrides,
  });
}

describe('R28 protected windows are shown as stored', () => {
  it('merges two overlapping active windows into one "protected now" span', () => {
    const spans = summarizeProtectedWindows(
      [
        { startUtc: '2026-12-20T12:57:51.557Z', endUtc: '2026-12-20T16:57:51.557Z' },
        { startUtc: '2026-12-20T12:57:53.187Z', endUtc: '2026-12-20T16:57:53.187Z' },
      ],
      NOW_MS,
    );
    expect(spans).toHaveLength(1);
    expect(spans[0]!.active).toBe(true);
    expect(spans[0]!.endUtc).toBe('2026-12-20T16:57:53.187Z');
    expect(spans[0]!.label).toBe('Protected now until 2026-12-20 16:57 UTC');
  });

  it('drops expired windows from the summary and labels upcoming ones', () => {
    const spans = summarizeProtectedWindows(
      [
        { startUtc: '2026-12-20T08:00:00Z', endUtc: '2026-12-20T09:00:00Z' },
        { startUtc: '2026-12-20T18:00:00Z', endUtc: '2026-12-20T20:00:00Z' },
      ],
      NOW_MS,
    );
    expect(spans).toEqual([
      expect.objectContaining({ active: false, label: 'Protected 2026-12-20 18:00 UTC – 2026-12-20 20:00 UTC' }),
    ]);
    expect(summarizeProtectedWindows([], NOW_MS)).toEqual([]);
  });

  it('ignores a repeated submission of the same window instead of stacking it', () => {
    const first = applyConservativeIntentChange({
      current: intent(),
      change: { addProtectedWindow: { startUtc: '2026-12-20T13:20:00Z', endUtc: '2026-12-20T15:20:00Z' } },
      actorId: 'operator-sub',
      nowUtc: NOW,
    });
    expect(first.accepted).toBe(true);
    const repeat = applyConservativeIntentChange({
      current: first.intent!,
      change: { addProtectedWindow: { startUtc: '2026-12-20T13:20:02Z', endUtc: '2026-12-20T15:20:02Z' } },
      actorId: 'operator-sub',
      nowUtc: '2026-12-20T13:20:02.000Z',
    });
    expect(repeat.accepted).toBe(false);
    expect(repeat.reason).toMatch(/Already recorded/);
    expect(first.intent!.protectedWindows).toHaveLength(1);
  });

  it('still accepts a genuine extension and keeps the existing window', () => {
    const first = applyConservativeIntentChange({
      current: intent(),
      change: { addProtectedWindow: { startUtc: '2026-12-20T13:20:00Z', endUtc: '2026-12-20T15:20:00Z' } },
      actorId: 'operator-sub',
      nowUtc: NOW,
    });
    const extended = applyConservativeIntentChange({
      current: first.intent!,
      change: { addProtectedWindow: { startUtc: '2026-12-20T13:21:00Z', endUtc: '2026-12-20T17:21:00Z' } },
      actorId: 'operator-sub',
      nowUtc: '2026-12-20T13:21:00.000Z',
    });
    expect(extended.accepted).toBe(true);
    expect(extended.intent!.protectedWindows).toHaveLength(2);
  });

  it('ignores a repeated planned-work window too', () => {
    const first = applyConservativeIntentChange({
      current: intent(),
      change: { addPlannedWorkWindow: { startUtc: '2026-12-20T13:20:00Z', endUtc: '2026-12-20T14:20:00Z' } },
      actorId: 'operator-sub',
      nowUtc: NOW,
    });
    const repeat = applyConservativeIntentChange({
      current: first.intent!,
      change: { addPlannedWorkWindow: { startUtc: '2026-12-20T13:20:01Z', endUtc: '2026-12-20T14:20:01Z' } },
      actorId: 'operator-sub',
      nowUtc: '2026-12-20T13:20:01.000Z',
    });
    expect(repeat.accepted).toBe(false);
  });
});
