import { describe, expect, it } from 'vitest';
import { SCHEMA_VERSION_V1, type DurableAuditEntry, type ResponseControlState } from '@credit-guard/contracts';
import {
  EXTENDED_PRICE_CATALOG_V2,
  REHEARSAL_LAMBDA_ID,
  WINTER_FEST_ACCOUNT,
  WINTER_FEST_REGION,
  buildRehearsalWorkloadIntent,
  estimateGuardOperatingCost,
  evaluateExtendedServiceIncident,
  formatBenchmarkCsv,
  reconcileForecastVsBilled,
  runLocalReplay,
  runPricingCalibrationBenchmark,
} from '@credit-guard/estimator';
import {
  InMemoryDynamoDbResponseStore,
  acceptStandingPolicy,
  buildAuthenticatedIncidentNotification,
  buildDefaultCedarPolicySet,
  evaluateTimedOptInBrake,
  offerStandingPolicyAfterThreeApprovals,
  revokeStandingPolicy,
} from '@credit-guard/response';

describe('FR-04/09/13/20/21/24/26 & S03/EXT-04/05/06 Extended catalog, calibration, reconciliation, policy, brake, and notifications', () => {
  it('verifies >=12 versioned meters, 10 calibration configs <=15% error, reconciliation >30% drift + zero denominator, CSV, and Guard cost', () => {
    expect(EXTENDED_PRICE_CATALOG_V2.length).toBeGreaterThanOrEqual(12);
    const calibration = runPricingCalibrationBenchmark();
    expect(calibration.length).toBe(10);
    expect(calibration.every((c) => c.coverageStatus === 'complete' && c.withinTarget15Pct)).toBe(true);

    // Rate perturbation MUST cause calibration failure (proves benchmark computes from real catalog!)
    const perturbedCatalog = EXTENDED_PRICE_CATALOG_V2.map((r) =>
      r.meterId === 'logs-ingested-gb' ? { ...r, rateUsd: r.rateUsd * 2 } : r,
    );
    const perturbedCalibration = runPricingCalibrationBenchmark({ catalog: perturbedCatalog });
    const logsCase = perturbedCalibration.find((c) => c.configId === 'cfg-09-cw-logs-10gb')!;
    expect(logsCase.withinTarget15Pct).toBe(false);

    const replay = runLocalReplay();
    const zeroDenom = reconcileForecastVsBilled({
      forecast: replay.freeRunwayDepletionEarlier,
      modeledUsd: 0,
      billedUsd: 4.25,
      reconciledAtUtc: '2026-12-19T00:00:00Z',
    });
    expect(zeroDenom.zeroDenominator).toBe(true);
    expect(zeroDenom.relativeDriftPercent).toBeNull();
    expect(zeroDenom.driftFlagged).toBe(true);

    const highDrift = reconcileForecastVsBilled({
      forecast: replay.paidZeroCreditBaseline,
      modeledUsd: 100,
      billedUsd: 145,
      reconciledAtUtc: '2026-12-19T00:00:00Z',
    });
    expect(highDrift.absoluteDeltaUsd).toBe(45);
    expect(highDrift.relativeDriftPercent).toBe(45);
    expect(highDrift.driftFlagged).toBe(true);

    const csv = formatBenchmarkCsv([
      {
        scenarioId: 'S02-rehearsal',
        version: 'extended-v2.0.0',
        costUsd: 30.12,
        sampleSize: 12,
        provenance: 'synthetic-fixture',
      },
    ]);
    expect(csv).toContain('scenarioId,version,costUsd,sampleSize,provenance');
    expect(csv).toContain('S02-rehearsal,extended-v2.0.0,30.120000,12,synthetic-fixture');

    const guardCost = estimateGuardOperatingCost({
      intervalLabel: '2026-12-18/monthly-projection',
      lambdaInvocations: 10_000,
      cwMetricQueries: 20_000,
      ddbWrites: 15_000,
      sfnTransitions: 1_000,
      targetMonthlyUsd: 1.0,
    });
    expect(guardCost.withinTarget).toBe(true);
    expect(guardCost.totalCostUsd).toBeLessThan(1.0);

    // S03 / EXT-05: Bedrock token attribution & protected preservation
    const bedrockSpike = evaluateExtendedServiceIncident({
      service: 'aws-bedrock',
      region: 'us-east-1',
      resourceId: 'bedrock:anthropic-claude-3-5-sonnet',
      protectionStatus: 'opted-in',
      primaryUnitsPerHour: 1000,
      secondaryUnitsPerHour: 500,
    });
    expect(bedrockSpike.hourlyCostUsd).toBeCloseTo(10.5, 4);
    expect(bedrockSpike.eligibleForContainment).toBe(true);
    expect(bedrockSpike.dryRun).toBe(true);

    const protectedNat = evaluateExtendedServiceIncident({
      service: 'aws-vpc',
      region: 'us-east-1',
      resourceId: 'nat-protected-live',
      protectionStatus: 'protected',
      primaryUnitsPerHour: 2,
      secondaryUnitsPerHour: 100,
    });
    // Protected workloads are priced independently of protection (never falsely reported as $0)
    expect(protectedNat.hourlyCostUsd).toBeCloseTo(4.59, 4);
    expect(protectedNat.coverageStatus).toBe('complete');
    expect(protectedNat.eligibleForContainment).toBe(false);
    expect(protectedNat.recommendedAction).toBe('preserve-protected-workload');

    // Unsupported region returns null cost and unsupported-rate coverage (no cross-region fallback)
    const unsupportedRegion = evaluateExtendedServiceIncident({
      service: 'aws-vpc',
      region: 'ap-south-1',
      resourceId: 'nat-other-region',
      protectionStatus: 'opted-in',
      primaryUnitsPerHour: 2,
      secondaryUnitsPerHour: 100,
    });
    expect(unsupportedRegion.coverageStatus).toBe('unsupported-rate');
    expect(unsupportedRegion.hourlyCostUsd).toBeNull();
    expect(unsupportedRegion.eligibleForContainment).toBe(false);
  });

  it('enforces standing policy >=3 approvals + revocation, timed opt-in brake with globalPause priority, and FR-13/EXT-06 notifications', async () => {
    const makeExecAudit = (
      seq: number,
      outcome: DurableAuditEntry['outcome'] = 'executed-verified',
      verificationState: DurableAuditEntry['verificationState'] = 'verified-applied',
    ): DurableAuditEntry => ({
      schemaVersion: SCHEMA_VERSION_V1,
      sequence: seq,
      correlationId: `corr-${seq}`,
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      actorOrPolicyRef: 'operator-winter-fest',
      phase: 'execute',
      operationKey: `op-exec-${seq}`,
      proposalDigest: 'a'.repeat(64),
      previousDigest: '0'.repeat(64),
      entryDigest: String(seq).padStart(64, '0'),
      outcome,
      verificationState,
      reason: `test audit ${seq}`,
      recordedAtUtc: '2026-12-18T22:00:00Z',
    });

    const offer2 = offerStandingPolicyAfterThreeApprovals({
      auditEntries: [makeExecAudit(1), makeExecAudit(2)],
      standingPolicyId: 'sp-rehearsal-1',
      policyVersion: 'cedar-v1.0.0-ask-default',
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      minConcurrencyCap: 1,
      maxConcurrencyCap: 5,
      expiresAtUtc: '2026-12-25T00:00:00Z',
    });
    expect(offer2.eligible).toBe(false);

    // An intervening ambiguous hold resets consecutive eligibility
    const offerBroken = offerStandingPolicyAfterThreeApprovals({
      auditEntries: [
        makeExecAudit(1),
        makeExecAudit(2),
        makeExecAudit(3, 'held-ambiguous-write', 'attempted-unverified'),
        makeExecAudit(4),
      ],
      standingPolicyId: 'sp-rehearsal-1',
      policyVersion: 'cedar-v1.0.0-ask-default',
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      minConcurrencyCap: 1,
      maxConcurrencyCap: 5,
      expiresAtUtc: '2026-12-25T00:00:00Z',
    });
    expect(offerBroken.eligible).toBe(false);
    expect(offerBroken.cleanApprovalCount).toBe(1);

    const offer3 = offerStandingPolicyAfterThreeApprovals({
      auditEntries: [makeExecAudit(1), makeExecAudit(2), makeExecAudit(3)],
      standingPolicyId: 'sp-rehearsal-1',
      policyVersion: 'cedar-v1.0.0-ask-default',
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      minConcurrencyCap: 1,
      maxConcurrencyCap: 5,
      expiresAtUtc: '2026-12-25T00:00:00Z',
    });
    expect(offer3.eligible).toBe(true);

    const store = new InMemoryDynamoDbResponseStore();
    const accepted = await acceptStandingPolicy({
      store,
      policy: {
        ...offer3.suggestedPolicy!,
        acceptedByActorId: 'operator-winter-fest',
        acceptedAtUtc: '2026-12-18T22:00:00Z',
        revoked: false,
        revokedAtUtc: null,
      },
    });
    expect(accepted.revoked).toBe(false);

    const revoked = await revokeStandingPolicy({
      store,
      standingPolicyId: 'sp-rehearsal-1',
      revokedAtUtc: '2026-12-18T22:05:00Z',
    });
    expect(revoked.revoked).toBe(true);

    // Timed opt-in brake: globalPause overrides brake
    await store.putTrustedWorkloadIntent(
      buildRehearsalWorkloadIntent({
        referenceUtc: '2026-12-18T22:00:00Z',
        protectionStatus: 'opted-in',
      }),
    );
    const control: ResponseControlState = {
      schemaVersion: SCHEMA_VERSION_V1,
      accountAlias: WINTER_FEST_ACCOUNT,
      expectedAwsAccountId: '111122223333',
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      protectionStatus: 'opted-in',
      globalPause: true,
      dryRun: false,
      emergencyBrakeEnabled: true,
      policyVersion: 'cedar-v1.0.0-ask-default',
      standingPolicies: [],
      cedarPolicySet: buildDefaultCedarPolicySet({
        policyVersion: 'cedar-v1.0.0-ask-default',
        accountAlias: WINTER_FEST_ACCOUNT,
        region: WINTER_FEST_REGION,
        resourceId: REHEARSAL_LAMBDA_ID,
      }),
      updatedAtUtc: '2026-12-18T22:00:00Z',
    };
    await store.putTrustedControlState(control);

    const pausedBrake = await evaluateTimedOptInBrake({
      store,
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      elapsedSecondsSinceAlert: 600,
      brakeTimeoutSeconds: 300,
      nowUtc: '2026-12-18T22:10:00Z',
    });
    expect(pausedBrake.triggerBrake).toBe(false);
    expect(pausedBrake.reason).toContain('Global pause');

    await store.putTrustedControlState({ ...control, globalPause: false });
    const armedBrake = await evaluateTimedOptInBrake({
      store,
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      resourceId: REHEARSAL_LAMBDA_ID,
      elapsedSecondsSinceAlert: 600,
      brakeTimeoutSeconds: 300,
      nowUtc: '2026-12-18T22:10:00Z',
    });
    expect(armedBrake.triggerBrake).toBe(true);

    // FR-13 / EXT-06 unified notification across dashboard/email/chat without taskToken
    const replay = runLocalReplay().run2PostRehearsal;
    const emailNotif = buildAuthenticatedIncidentNotification({
      channel: 'email',
      incident: replay.incident,
      proposal: replay.proposal,
      approvalApiUrl: 'https://api.credit-guard.example',
      measuredDeliveryDelayMs: 420,
    });
    const chatNotif = buildAuthenticatedIncidentNotification({
      channel: 'chat',
      incident: replay.incident,
      proposal: replay.proposal,
      approvalApiUrl: 'https://api.credit-guard.example',
      measuredDeliveryDelayMs: 180,
    });
    expect(emailNotif.incidentId).toBe(chatNotif.incidentId);
    expect(emailNotif.publishLatencyMs).toBe(420);
    expect(emailNotif.measuredReceiptDelayMs).toBeNull();
    expect(emailNotif.authenticatedActionUrl).toContain('/v1/approvals?');
    expect(emailNotif.authenticatedActionUrl).not.toContain('taskToken');
  });
});
