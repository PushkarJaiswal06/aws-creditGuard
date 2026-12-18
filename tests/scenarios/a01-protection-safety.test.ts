import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  SCHEMA_VERSION_V1,
  canonicalizeProposalForDigest,
  parseProposal,
  type Proposal,
} from '@credit-guard/contracts';
import {
  GUARD_LAMBDA_ID,
  LIVESTREAM_LAMBDA_ID,
  PRICE_CATALOG_V1,
  REHEARSAL_LAMBDA_ID,
  WINTER_FEST_ACCOUNT,
  WINTER_FEST_REGION,
  buildRehearsalWorkloadIntent,
  buildSpikeObservations,
  evaluateActionAuthorization,
  evaluateLambdaSpikeScenario,
  toMoney,
} from '@credit-guard/estimator';

function createProposalForTarget(resourceId: string, expiresAtUtc = '2026-12-18T23:00:00Z'): Proposal {
  const parameters = { reservedConcurrentExecutions: 2 };
  const observedPreState = {
    reservedConcurrentExecutions: null,
    configVersion: 'cfg-rev-12',
  };
  const policyVersion = 'cedar-v1.0.0-ask-default';
  const digest = createHash('sha256')
    .update(
      canonicalizeProposalForDigest({
        accountAlias: WINTER_FEST_ACCOUNT,
        region: WINTER_FEST_REGION,
        resourceId,
        service: 'aws-lambda',
        mode: 'ask',
        dryRun: true,
        action: 'set-lambda-concurrency-cap',
        parameters,
        observedPreState,
        policyVersion,
        expiresAtUtc,
      }),
    )
    .digest('hex');

  return parseProposal({
    schemaVersion: SCHEMA_VERSION_V1,
    proposalId: `prop-${resourceId}`,
    incidentId: 'inc-a01-test',
    accountAlias: WINTER_FEST_ACCOUNT,
    region: WINTER_FEST_REGION,
    resourceId,
    service: 'aws-lambda',
    mode: 'ask',
    dryRun: true,
    action: 'set-lambda-concurrency-cap',
    parameters,
    observedPreState,
    expectedEffects: {
      horizonHours: '12.00',
      baselineHorizonCostUsd: toMoney({ num: 36144n, den: 100n }),
      cappedHorizonResidualCostUsd: toMoney({ num: 145n, den: 100n }),
      estimatedAvoidableCostUsd: toMoney({ num: 35999n, den: 100n }),
      residualChargesNote: 'Test note',
      undoLimitsNote: 'Test undo limits',
    },
    waitingWorkImpact: {
      triggerType: 'sqs',
      queueName: 'rehearsal-clips-queue',
      queuedItems: 10,
      oldestItemAgeSeconds: 30,
      arrivalRatePerMinute: 10,
      cappedThroughputPerMinute: 40,
      backlogTrend: 'draining',
      estimatedDrainMinutesForCurrentBacklog: 0.3,
      throttlingRisk: 'moderate',
      recoveryWarning: 'Test warning',
    },
    citedEvidenceIds: ['evd-test-1'],
    policyVersion,
    expiresAtUtc,
    proposalDigest: digest,
  });
}

describe('A01 Protection denial, dry-run enforcement, and hash-chained audit trail', () => {
  it('denies execution on protected resources, active protected windows, and Guard infrastructure with unchanged state', () => {
    const refLiveUtc = '2026-12-18T18:46:00Z';
    const currentConfig = {
      reservedConcurrentExecutions: null,
      configVersion: 'cfg-rev-12',
    };

    // 1. Permanently protected live resource
    const protectedTargetCheck = evaluateActionAuthorization({
      proposal: createProposalForTarget(LIVESTREAM_LAMBDA_ID),
      intent: buildRehearsalWorkloadIntent({
        referenceUtc: refLiveUtc,
        protectionStatus: 'protected',
        resourceId: LIVESTREAM_LAMBDA_ID,
      }),
      referenceUtc: refLiveUtc,
      currentObservedConfig: currentConfig,
      sequence: 1,
    });
    expect(protectedTargetCheck.actionResult.outcome).toBe('denied-protected');
    expect(protectedTargetCheck.actionResult.authorized).toBe(false);
    expect(protectedTargetCheck.actionResult.mutated).toBe(false);
    expect(protectedTargetCheck.actionResult.unchangedStateConfirmed).toBe(true);
    expect(protectedTargetCheck.actionResult.observedBeforeConfig).toEqual(currentConfig);
    expect(protectedTargetCheck.actionResult.observedAfterConfig).toEqual(currentConfig);

    // 2. Opted-in target during active protected window
    const activeWindowCheck = evaluateActionAuthorization({
      proposal: createProposalForTarget(REHEARSAL_LAMBDA_ID),
      intent: buildRehearsalWorkloadIntent({
        referenceUtc: refLiveUtc,
        protectionStatus: 'opted-in',
      }),
      referenceUtc: refLiveUtc,
      currentObservedConfig: currentConfig,
      previousAuditDigest: protectedTargetCheck.auditEntry.entryDigest,
      sequence: 2,
    });
    expect(activeWindowCheck.actionResult.outcome).toBe('denied-protected');
    expect(activeWindowCheck.actionResult.mutated).toBe(false);
    expect(activeWindowCheck.auditEntry.previousDigest).toBe(
      protectedTargetCheck.auditEntry.entryDigest,
    );

    // 3. Guard's own infrastructure
    const guardInfraCheck = evaluateActionAuthorization({
      proposal: createProposalForTarget(GUARD_LAMBDA_ID),
      intent: buildRehearsalWorkloadIntent({
        referenceUtc: '2026-12-18T22:16:00Z',
        protectionStatus: 'guard-infrastructure',
        resourceId: GUARD_LAMBDA_ID,
      }),
      referenceUtc: '2026-12-18T22:16:00Z',
      currentObservedConfig: currentConfig,
      previousAuditDigest: activeWindowCheck.auditEntry.entryDigest,
      sequence: 3,
    });
    expect(guardInfraCheck.actionResult.outcome).toBe('denied-protected');
    expect(guardInfraCheck.actionResult.reason).toContain("Guard's own infrastructure");
    expect(guardInfraCheck.auditEntry.previousDigest).toBe(
      activeWindowCheck.auditEntry.entryDigest,
    );
  });

  it('enforces dry-run default, rejects tampered proposal digests, and rejects expired proposals', () => {
    const postRefUtc = '2026-12-18T22:16:00Z';
    const postObs = buildSpikeObservations({
      prefix: 'post-auth',
      resourceId: REHEARSAL_LAMBDA_ID,
      baseHourUtc: '2026-12-18T22:00:00Z',
    });
    const postIntent = buildRehearsalWorkloadIntent({ referenceUtc: postRefUtc });
    const evalResult = evaluateLambdaSpikeScenario({
      observations: postObs,
      intent: postIntent,
      catalog: PRICE_CATALOG_V1,
      referenceUtc: postRefUtc,
    });

    expect(evalResult.proposal).not.toBeNull();
    const proposal = evalResult.proposal!;

    // Dry-run check on eligible target produces zero mutation
    const dryRunRes = evaluateActionAuthorization({
      proposal,
      intent: postIntent,
      referenceUtc: postRefUtc,
      currentObservedConfig: {
        reservedConcurrentExecutions: null,
        configVersion: 'cfg-rev-12',
      },
    });
    expect(dryRunRes.actionResult.outcome).toBe('dry-run-no-mutation');
    expect(dryRunRes.actionResult.mutated).toBe(false);

    // Tampered parameter fails digest check
    const tamperedProposal: Proposal = {
      ...proposal,
      parameters: { reservedConcurrentExecutions: 0 },
    };
    const tamperedRes = evaluateActionAuthorization({
      proposal: tamperedProposal,
      intent: postIntent,
      referenceUtc: postRefUtc,
      currentObservedConfig: {
        reservedConcurrentExecutions: null,
        configVersion: 'cfg-rev-12',
      },
    });
    expect(tamperedRes.actionResult.outcome).toBe('denied-digest-mismatch');
    expect(tamperedRes.actionResult.mutated).toBe(false);

    // Expired proposal rejected
    const expiredRes = evaluateActionAuthorization({
      proposal,
      intent: postIntent,
      referenceUtc: '2026-12-19T01:00:00Z',
      currentObservedConfig: {
        reservedConcurrentExecutions: null,
        configVersion: 'cfg-rev-12',
      },
    });
    expect(expiredRes.actionResult.outcome).toBe('denied-expired');
    expect(expiredRes.actionResult.mutated).toBe(false);
  });
});
