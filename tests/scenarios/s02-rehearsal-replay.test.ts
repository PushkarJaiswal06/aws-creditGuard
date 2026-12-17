import { describe, expect, it } from 'vitest';
import {
  PRICE_CATALOG_V1,
  REHEARSAL_LAMBDA_ID,
  buildRehearsalWorkloadIntent,
  buildSpikeObservations,
  evaluateLambdaSpikeScenario,
  runLocalReplay,
} from '@credit-guard/estimator';

describe('S02 Rehearsal Lambda spike replay, protection preservation, and stale evidence gating', () => {
  it('replays deterministically across repeated local runs', () => {
    const first = runLocalReplay();
    const second = runLocalReplay();

    expect(first).toEqual(second);
    expect(first.isSynthetic).toBe(true);
    expect(first.run1ProtectedLive.duplicateRetriesDeduplicated).toBe(1);
  });

  it('runs the same spike twice: preserves protected live work and proposes a dry-run Ask cap after rehearsal', () => {
    const replay = runLocalReplay();

    // Run 1: during protected livestream window -> preserved, no proposal
    expect(replay.run1ProtectedLive.incident.status).toBe('protected-preserved');
    expect(replay.run1ProtectedLive.proposal).toBeNull();
    expect(
      replay.run1ProtectedLive.incident.baselineComparison.observedHourlyCostUsd.displayUsd,
    ).toBe('30.12');

    // Run 2: same spike after rehearsal ends -> dry-run Ask proposal with evidence and waiting clips impact
    const run2Incident = replay.run2PostRehearsal.incident;
    const run2Proposal = replay.run2PostRehearsal.proposal;
    expect(run2Incident.status).toBe('awaiting-approval');
    expect(run2Proposal.mode).toBe('ask');
    expect(run2Proposal.dryRun).toBe(true);
    expect(run2Proposal.action).toBe('set-lambda-concurrency-cap');
    expect(run2Proposal.parameters.reservedConcurrentExecutions).toBe(2);
    expect(run2Proposal.citedEvidenceIds.length).toBeGreaterThanOrEqual(4);
    expect(run2Proposal.waitingWorkImpact.queuedItems).toBe(420);
    expect(run2Proposal.waitingWorkImpact.backlogTrend).toBe('growing');
    expect(run2Proposal.waitingWorkImpact.throttlingRisk).toBe('high');
    expect(run2Proposal.expectedEffects.baselineHorizonCostUsd.displayUsd).toBe('361.44');
    expect(run2Proposal.expectedEffects.cappedHorizonResidualCostUsd.displayUsd).toBe('1.45');
    expect(run2Proposal.expectedEffects.estimatedAvoidableCostUsd.displayUsd).toBe('359.99');
  });

  it('prevents proposal generation when usage telemetry, queue health, or regional prices are stale or missing', () => {
    const run2Obs = buildSpikeObservations({
      prefix: 'stale-check',
      resourceId: REHEARSAL_LAMBDA_ID,
      baseHourUtc: '2026-12-18T22:00:00Z',
    });

    // Stale usage telemetry (referenceUtc 2 hours after last bucket end)
    const staleUsageRef = '2026-12-19T00:15:00Z';
    const staleUsageResult = evaluateLambdaSpikeScenario({
      observations: run2Obs,
      intent: buildRehearsalWorkloadIntent({ referenceUtc: staleUsageRef }),
      catalog: PRICE_CATALOG_V1,
      referenceUtc: staleUsageRef,
    });
    expect(staleUsageResult.incident.status).toBe('insufficient-evidence');
    expect(staleUsageResult.proposal).toBeNull();
    expect(staleUsageResult.incident.blockedReasons.some((r) => r.includes('Usage telemetry'))).toBe(
      true,
    );

    // Stale queue snapshot even with fresh usage observations
    const freshRef = '2026-12-18T22:16:00Z';
    const staleQueueResult = evaluateLambdaSpikeScenario({
      observations: run2Obs,
      intent: buildRehearsalWorkloadIntent({
        referenceUtc: freshRef,
        queueObservedAtUtc: '2026-12-18T21:00:00Z',
      }),
      catalog: PRICE_CATALOG_V1,
      referenceUtc: freshRef,
    });
    expect(staleQueueResult.incident.status).toBe('insufficient-evidence');
    expect(staleQueueResult.proposal).toBeNull();
    expect(
      staleQueueResult.incident.blockedReasons.some((r) => r.includes('queue health')),
    ).toBe(true);

    // Missing price coverage for unsupported region
    const unpricedObs = buildSpikeObservations({
      prefix: 'unpriced-region',
      resourceId: REHEARSAL_LAMBDA_ID,
      baseHourUtc: '2026-12-18T22:00:00Z',
      region: 'eu-central-9',
    });
    const unpricedIntent = {
      ...buildRehearsalWorkloadIntent({ referenceUtc: freshRef }),
      region: 'eu-central-9',
    };
    const unpricedResult = evaluateLambdaSpikeScenario({
      observations: unpricedObs,
      intent: unpricedIntent,
      catalog: PRICE_CATALOG_V1,
      referenceUtc: freshRef,
    });
    expect(unpricedResult.incident.status).toBe('insufficient-evidence');
    expect(unpricedResult.proposal).toBeNull();
    expect(unpricedResult.incident.blockedReasons.some((r) => r.includes('Price coverage'))).toBe(
      true,
    );
  });

  it('suppresses actionable proposals for benign bursts below threshold or inside planned windows', () => {
    const plannedRef = '2026-12-18T16:46:00Z';
    const plannedObs = buildSpikeObservations({
      prefix: 'planned-window',
      resourceId: REHEARSAL_LAMBDA_ID,
      baseHourUtc: '2026-12-18T16:30:00Z',
    });
    const plannedResult = evaluateLambdaSpikeScenario({
      observations: plannedObs,
      intent: buildRehearsalWorkloadIntent({ referenceUtc: plannedRef }),
      catalog: PRICE_CATALOG_V1,
      referenceUtc: plannedRef,
    });
    expect(plannedResult.incident.status).toBe('suppressed-planned');
    expect(plannedResult.proposal).toBeNull();

    // Small benign burst below dollar/multiplier threshold
    const benignRef = '2026-12-18T22:16:00Z';
    const benignObs = buildSpikeObservations({
      prefix: 'benign-small',
      resourceId: REHEARSAL_LAMBDA_ID,
      baseHourUtc: '2026-12-18T22:00:00Z',
    }).map((obs) => ({
      ...obs,
      quantity: obs.meter === 'lambda-requests' ? 500 : 150_000,
    }));
    const benignResult = evaluateLambdaSpikeScenario({
      observations: benignObs,
      intent: buildRehearsalWorkloadIntent({ referenceUtc: benignRef }),
      catalog: PRICE_CATALOG_V1,
      referenceUtc: benignRef,
    });
    expect(benignResult.incident.status).toBe('below-threshold');
    expect(benignResult.proposal).toBeNull();
  });
});
