import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ContractValidationError,
  SCHEMA_VERSION_V1,
  canonicalizeEc2ProposalForDigest,
  type Ec2WorkloadIntent,
} from '@credit-guard/contracts';
import {
  LIVESTREAM_EC2_RESOURCE_ID,
  REHEARSAL_EC2_RAW_ID,
  REHEARSAL_EC2_RESOURCE_ID,
  buildWinterFestEc2FixtureMappings,
  buildWinterFestEc2StateEvents,
  collectEc2CreationEvents,
} from '@credit-guard/collectors';
import { EC2_PRICE_CATALOG_V1, evaluateEc2CreationIncident } from '@credit-guard/estimator';

describe('EC2 S01 stop proposal eligibility, digest integrity, and safety exclusions (H-02, H-04, M-02)', () => {
  const accountAlias = 'winter-fest-demo';
  const region = 'us-east-1';
  const baseRefUtc = '2026-12-18T22:16:00Z';

  function baseRehearsalIntent(overrides: Partial<Ec2WorkloadIntent> = {}): Ec2WorkloadIntent {
    return {
      schemaVersion: SCHEMA_VERSION_V1,
      intentRevision: 1,
      accountAlias,
      region,
      resourceId: REHEARSAL_EC2_RESOURCE_ID,
      service: 'aws-ec2',
      protectionStatus: 'opted-in',
      protectedWindows: [{ startUtc: '2026-12-18T18:00:00Z', endUtc: '2026-12-18T21:00:00Z' }],
      plannedWorkWindows: [{ startUtc: '2026-12-18T16:00:00Z', endUtc: '2026-12-18T17:30:00Z' }],
      optedInActions: ['stop-ec2-instance'],
      expectedState: 'stopped',
      updatedBy: 'winter-fest-tech-lead',
      updatedAtUtc: '2026-12-18T15:00:00Z',
      ...overrides,
    };
  }

  it('produces an Ask/dry-run stop proposal using exact RationalUsd, preserves digest integrity, and detects tampering', async () => {
    const events = buildWinterFestEc2StateEvents();
    const collected = await collectEc2CreationEvents({
      events: events.rehearsalEvents,
      accountAlias,
      region,
      instanceMappings: buildWinterFestEc2FixtureMappings(),
      receivedAtByEventId: events.receivedAtByEventId,
      defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
    });

    const assessment = evaluateEc2CreationIncident({
      observations: collected.observations,
      additionalEvidence: collected.evidence,
      intent: baseRehearsalIntent(),
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      referenceUtc: baseRefUtc,
      horizonHours: 1.5,
    });

    expect(assessment.status).toBe('awaiting-approval');
    expect(assessment.proposal).not.toBeNull();
    const proposal = assessment.proposal!;
    expect(proposal.mode).toBe('ask');
    expect(proposal.dryRun).toBe(true);
    expect(proposal.action).toBe('stop-ec2-instance');
    // 1.5h * $0.0416/hr compute saved = $0.0624 -> $0.06 display
    expect(proposal.expectedEffects.horizonHours).toBe('1.50');
    expect(proposal.expectedEffects.estimatedAvoidableCostUsd.displayUsd).toBe('0.06');
    expect(proposal.expectedEffects.estimatedAvoidableCostUsd.exactUsd).toBe('0.0624');

    const recomputedDigest = createHash('sha256')
      .update(
        canonicalizeEc2ProposalForDigest({
          accountAlias: proposal.accountAlias,
          region: proposal.region,
          resourceId: proposal.resourceId,
          service: proposal.service,
          action: proposal.action,
          observedPreState: proposal.observedPreState,
          policyVersion: proposal.policyVersion,
          expiresAtUtc: proposal.expiresAtUtc,
        }),
      )
      .digest('hex');
    expect(recomputedDigest).toBe(proposal.proposalDigest);

    const tamperedDigest = createHash('sha256')
      .update(
        canonicalizeEc2ProposalForDigest({
          accountAlias: proposal.accountAlias,
          region: proposal.region,
          resourceId: LIVESTREAM_EC2_RESOURCE_ID,
          service: proposal.service,
          action: proposal.action,
          observedPreState: proposal.observedPreState,
          policyVersion: proposal.policyVersion,
          expiresAtUtc: proposal.expiresAtUtc,
        }),
      )
      .digest('hex');
    expect(tamperedDigest).not.toBe(proposal.proposalDigest);

    // Delayed 'pending' notification preserves stable incidentId
    const runningOnly = evaluateEc2CreationIncident({
      observations: [collected.observations[1]!],
      additionalEvidence: [collected.evidence[1]!],
      intent: baseRehearsalIntent(),
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      referenceUtc: baseRefUtc,
      horizonHours: 1.5,
    });
    expect(runningOnly.incidentId).toBe(assessment.incidentId);
  });

  it('rejects foreign-scope additionalEvidence, non-positive horizon/TTL, and withholds stop proposals on stale or future timestamps', async () => {
    const events = buildWinterFestEc2StateEvents();
    const collected = await collectEc2CreationEvents({
      events: events.rehearsalEvents,
      accountAlias,
      region,
      instanceMappings: buildWinterFestEc2FixtureMappings(),
      receivedAtByEventId: events.receivedAtByEventId,
      defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
    });

    // Foreign-scope additionalEvidence
    const foreignEvidence = {
      ...collected.evidence[0]!,
      accountAlias: 'other-account',
    };
    expect(() =>
      evaluateEc2CreationIncident({
        observations: collected.observations,
        additionalEvidence: [foreignEvidence],
        intent: baseRehearsalIntent(),
        inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
        referenceUtc: baseRefUtc,
      }),
    ).toThrow(ContractValidationError);

    // Invalid horizonHours / proposalTtlSeconds
    expect(() =>
      evaluateEc2CreationIncident({
        observations: collected.observations,
        intent: baseRehearsalIntent(),
        inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
        referenceUtc: baseRefUtc,
        horizonHours: 0,
      }),
    ).toThrow(ContractValidationError);
    expect(() =>
      evaluateEc2CreationIncident({
        observations: collected.observations,
        intent: baseRehearsalIntent(),
        inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
        referenceUtc: baseRefUtc,
        proposalTtlSeconds: -10,
      }),
    ).toThrow(ContractValidationError);

    // Stale evidence past maxObservationAgeSeconds -> insufficient-evidence, no proposal
    const staleByAge = evaluateEc2CreationIncident({
      observations: collected.observations,
      additionalEvidence: collected.evidence,
      intent: baseRehearsalIntent(),
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      referenceUtc: baseRefUtc,
      maxObservationAgeSeconds: 600,
    });
    expect(staleByAge.status).toBe('insufficient-evidence');
    expect(staleByAge.proposal).toBeNull();

    // Future timestamps (observedAtUtc / inventoryRecordedAtUtc > referenceUtc) -> insufficient-evidence
    const futureRef = evaluateEc2CreationIncident({
      observations: collected.observations,
      additionalEvidence: collected.evidence,
      intent: baseRehearsalIntent(),
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      referenceUtc: '2026-12-18T17:55:00Z',
    });
    expect(futureRef.status).toBe('insufficient-evidence');
    expect(futureRef.proposal).toBeNull();

    // Stale collector evidence (future observation at collector boundary) blocks stop proposal
    const futureCollector = await collectEc2CreationEvents({
      events: [events.rehearsalEvents[1]!],
      accountAlias,
      region,
      instanceMappings: buildWinterFestEc2FixtureMappings(),
      receivedAtByEventId: events.receivedAtByEventId,
      defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
      evaluatedAtUtc: '2026-12-18T18:00:01Z',
    });
    const staleCollectorAssessment = evaluateEc2CreationIncident({
      observations: futureCollector.observations,
      additionalEvidence: futureCollector.evidence,
      intent: baseRehearsalIntent(),
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      referenceUtc: baseRefUtc,
    });
    expect(staleCollectorAssessment.status).toBe('insufficient-evidence');
    expect(staleCollectorAssessment.proposal).toBeNull();
  });

  it('blocks stop proposals across protected tags, guard-infrastructure, expectedState=running, planned windows, partial pricing, and unsafe instance attributes', async () => {
    const events = buildWinterFestEc2StateEvents();
    const baseMappings = buildWinterFestEc2FixtureMappings();
    const collected = await collectEc2CreationEvents({
      events: events.rehearsalEvents,
      accountAlias,
      region,
      instanceMappings: baseMappings,
      receivedAtByEventId: events.receivedAtByEventId,
      defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
    });

    // 1. guard-infrastructure & protected window
    const guardInfra = evaluateEc2CreationIncident({
      observations: collected.observations,
      intent: baseRehearsalIntent({ protectionStatus: 'guard-infrastructure' }),
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      referenceUtc: baseRefUtc,
    });
    expect(guardInfra.status).toBe('protected-preserved');
    expect(guardInfra.proposal).toBeNull();

    // 2. Protected tags (built-in and intent.protectedTagKeys)
    const taggedCollected = await collectEc2CreationEvents({
      events: [events.rehearsalEvents[1]!],
      accountAlias,
      region,
      instanceMappings: [
        {
          ...baseMappings[0]!,
          specs: {
            ...baseMappings[0]!.specs,
            tags: { Environment: 'production-critical' },
          },
        },
        baseMappings[1]!,
      ],
      receivedAtByEventId: events.receivedAtByEventId,
      defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
    });
    const protectedByTag = evaluateEc2CreationIncident({
      observations: taggedCollected.observations,
      intent: baseRehearsalIntent({ protectedTagKeys: ['Environment'] }),
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      referenceUtc: baseRefUtc,
    });
    expect(protectedByTag.status).toBe('protected-preserved');
    expect(protectedByTag.proposal).toBeNull();

    // 3. suppressed-planned inside plannedWorkWindows
    const plannedWindowActive = evaluateEc2CreationIncident({
      observations: collected.observations,
      intent: baseRehearsalIntent({
        plannedWorkWindows: [{ startUtc: '2026-12-18T18:00:00Z', endUtc: '2026-12-18T23:00:00Z' }],
      }),
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      referenceUtc: baseRefUtc,
    });
    expect(plannedWindowActive.status).toBe('suppressed-planned');
    expect(plannedWindowActive.proposal).toBeNull();

    // 4. expectedState === 'running' blocks stop proposal
    const expectedRunning = evaluateEc2CreationIncident({
      observations: collected.observations,
      intent: baseRehearsalIntent({ expectedState: 'running' }),
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      referenceUtc: baseRefUtc,
    });
    expect(expectedRunning.status).toBe('below-threshold');
    expect(expectedRunning.proposal).toBeNull();

    // 5. Partial EC2 pricing -> insufficient-evidence
    const partialCatalog = {
      ...EC2_PRICE_CATALOG_V1,
      rates: EC2_PRICE_CATALOG_V1.rates.filter((r) => r.meter !== 'ebs-storage'),
    };
    const partialAssessment = evaluateEc2CreationIncident({
      observations: collected.observations,
      intent: baseRehearsalIntent(),
      catalog: partialCatalog,
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      referenceUtc: baseRefUtc,
    });
    expect(partialAssessment.status).toBe('insufficient-evidence');
    expect(partialAssessment.proposal).toBeNull();

    // 6. Pending state aligns $0.00 compute and explanatory note
    const pendingCollected = await collectEc2CreationEvents({
      events: [events.rehearsalEvents[0]!],
      accountAlias,
      region,
      instanceMappings: baseMappings,
      receivedAtByEventId: events.receivedAtByEventId,
      defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
    });
    const pendingAssessment = evaluateEc2CreationIncident({
      observations: pendingCollected.observations,
      intent: baseRehearsalIntent(),
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      referenceUtc: baseRefUtc,
    });
    expect(pendingAssessment.status).toBe('below-threshold');
    expect(pendingAssessment.inventoryItem.totalHourlyRunningUsd.displayUsd).toBe('0.01');
    expect(pendingAssessment.explanation).toContain('compute billing starts upon entering');
    expect(pendingAssessment.proposal).toBeNull();

    // 7. Unsafe instance specs: instance-store, managedByGroup, stopProtectionEnabled
    for (const unsafeSpec of [
      { rootDeviceType: 'instance-store' as const, attachedEbsGb: 0 },
      { managedByGroup: true },
      { stopProtectionEnabled: true },
    ]) {
      const unsafeCol = await collectEc2CreationEvents({
        events: [events.rehearsalEvents[1]!],
        accountAlias,
        region,
        instanceMappings: [
          {
            ...baseMappings[0]!,
            specs: {
              ...baseMappings[0]!.specs,
              ...unsafeSpec,
            },
          },
          baseMappings[1]!,
        ],
        receivedAtByEventId: events.receivedAtByEventId,
        defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
      });
      const res = evaluateEc2CreationIncident({
        observations: unsafeCol.observations,
        intent: baseRehearsalIntent(),
        inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
        referenceUtc: baseRefUtc,
      });
      expect(res.status).toBe('open');
      expect(res.proposal).toBeNull();
    }

    // Sanity check unused import constant check
    expect(REHEARSAL_EC2_RAW_ID.startsWith('i-')).toBe(true);
  });
});
