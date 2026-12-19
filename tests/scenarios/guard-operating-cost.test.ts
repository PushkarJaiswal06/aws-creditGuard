import { describe, expect, it } from 'vitest';
import { createFixtureCloudWatchClient } from '@credit-guard/collectors';
import { collectGuardOperatingCost, GUARD_OPERATING_RATES_V1 } from '@credit-guard/response';

// FR-26: Guard operating cost from measured CloudWatch usage, not hard-coded counts.
const values: Record<string, number[] | 'forbidden'> = {
  inv_0: [3, 2],
  dur_0: [5000],
  inv_1: [4],
  dur_1: [1000],
  ddb_wcu: [40],
  ddb_rcu: [100],
  sns_pub: [2],
  sns_del: [2],
  br_in: [5000],
  br_out: [500],
  api_count: [],
};

function client(overrides: Record<string, number[] | 'forbidden'> = {}) {
  const v = { ...values, ...overrides };
  return createFixtureCloudWatchClient(async (input) => ({
    MetricDataResults: input.MetricDataQueries.map((q) => {
      const entry = v[q.Id];
      if (entry === 'forbidden') return { Id: q.Id, StatusCode: 'Forbidden' as const, Values: [] };
      return { Id: q.Id, StatusCode: 'Complete' as const, Values: entry ?? [] };
    }),
  }));
}

const resources = {
  workerFunctions: [
    { functionName: 'investigator', memoryMb: 512 },
    { functionName: 'approval', memoryMb: 1024 },
  ],
  stateMachineArn: 'arn:aws:states:us-east-1:000000000000:stateMachine:demo',
  tableName: 'table',
  topicName: 'topic',
  bedrockModelId: 'amazon.nova-micro-v1:0',
  httpApiId: 'api123',
  investigatorFunctionName: 'investigator',
};

describe('FR-26 Guard operating cost from live metrics', () => {
  it('prices measured usage per service with provenance and projects against target', async () => {
    const report = await collectGuardOperatingCost({
      metricsClient: client(),
      resources,
      windowStartUtc: '2026-12-19T19:00:00Z',
      windowEndUtc: '2026-12-19T21:00:00Z',
      targetMonthlyUsd: 5,
      transitionCounter: { countStateTransitions: async () => 12 },
    });
    const line = (meter: string) => report.lines.find((l) => l.meter === meter)!;
    expect(line('worker requests').quantity).toBe(9);
    // 5 s x 0.5 GB + 1 s x 1 GB = 3.5 GB-s
    expect(line('worker compute').quantity).toBeCloseTo(3.5, 6);
    expect(line('standard state transitions')).toMatchObject({ quantity: 12, provenance: 'counted' });
    expect(line('standard state transitions').costUsd).toBeCloseTo(12 * GUARD_OPERATING_RATES_V1.stepFunctionsStandardTransitionUsd, 9);
    expect(line('amazon.nova-micro-v1:0 input tokens').quantity).toBe(5);
    expect(line('HTTP API requests')).toMatchObject({ quantity: 0, costUsd: 0, provenance: 'measured' });
    expect(line('GetMetricData metrics requested')).toMatchObject({ quantity: 30, provenance: 'modeled' });
    expect(report.coverage).toBe('complete');
    expect(report.unknownMeters).toEqual([]);
    expect(report.windowHours).toBe(2);
    expect(report.projectedMonthlyUsd).toBeCloseTo((report.knownTotalUsd / 2) * 730, 6);
    expect(report.withinTarget).toBe(true);
  });

  it('reports a non-complete metric as unknown, never zero, and withholds the target verdict', async () => {
    const report = await collectGuardOperatingCost({
      metricsClient: client({ br_in: 'forbidden' }),
      resources,
      windowStartUtc: '2026-12-19T19:00:00Z',
      windowEndUtc: '2026-12-19T20:00:00Z',
      targetMonthlyUsd: 5,
    });
    const tokens = report.lines.find((l) => l.meter.endsWith('input tokens'))!;
    expect(tokens).toMatchObject({ quantity: null, costUsd: null, provenance: 'unknown' });
    // No transition counter supplied: transitions are unknown, not zero.
    expect(report.lines.find((l) => l.service === 'Step Functions')!.provenance).toBe('unknown');
    expect(report.coverage).toBe('partial');
    expect(report.withinTarget).toBeNull();
  });

  it('rejects an empty or inverted window', async () => {
    await expect(
      collectGuardOperatingCost({
        metricsClient: client(),
        resources,
        windowStartUtc: '2026-12-19T20:00:00Z',
        windowEndUtc: '2026-12-19T20:00:00Z',
        targetMonthlyUsd: 5,
      }),
    ).rejects.toThrow();
  });
});
