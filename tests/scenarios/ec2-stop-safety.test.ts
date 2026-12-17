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
      maxObservationAgeSeconds: 86_400,
    });
    const idleActivity = {
      schemaVersion: SCHEMA_VERSION_V1,
      accountAlias,
      region,
      resourceId: REHEARSAL_EC2_RESOURCE_ID,
      observedAtUtc: '2026-12-18T22:15:30Z',
      window: { startUtc: '2026-12-18T22:00:00Z', endUtc: '2026-12-18T22:15:00Z' },
      maxAgeSeconds: 900,
      averageCpuPercent: 0.4,
      networkBytesPerHour: 1024,
      sampleCount: 3,
      source: 'cloudwatch-ec2-metrics' as const,
    };

    const assessment = evaluateEc2CreationIncident({
      observations: collected.observations,
      additionalEvidence: collected.evidence,
      activitySnapshot: idleActivity,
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
      activitySnapshot: idleActivity,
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
    const idleActivity = {
      schemaVersion: SCHEMA_VERSION_V1,
      accountAlias,
      region,
      resourceId: REHEARSAL_EC2_RESOURCE_ID,
      observedAtUtc: '2026-12-18T22:15:30Z',
      window: { startUtc: '2026-12-18T22:00:00Z', endUtc: '2026-12-18T22:15:00Z' },
      maxAgeSeconds: 900,
      averageCpuPercent: 0.4,
      networkBytesPerHour: 1024,
      sampleCount: 3,
      source: 'cloudwatch-ec2-metrics' as const,
    };
    const collected = await collectEc2CreationEvents({
      events: events.rehearsalEvents,
      accountAlias,
      region,
      instanceMappings: baseMappings,
      receivedAtByEventId: events.receivedAtByEventId,
      defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
      maxObservationAgeSeconds: 86_400,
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
        maxObservationAgeSeconds: 86_400,
      });
      const res = evaluateEc2CreationIncident({
        observations: unsafeCol.observations,
        additionalEvidence: unsafeCol.evidence,
        activitySnapshot: idleActivity,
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

  it('distinguishes newly running unexpected state from forgotten idle work and gates stop proposals on age, fresh idle activity, work windows, and decision-time freshness (FR-07 / S01)', async () => {
    const events = buildWinterFestEc2StateEvents();
    const collected = await collectEc2CreationEvents({
      events: events.rehearsalEvents,
      accountAlias,
      region,
      instanceMappings: buildWinterFestEc2FixtureMappings(),
      receivedAtByEventId: events.receivedAtByEventId,
      defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
      maxObservationAgeSeconds: 86_400,
      isSynthetic: true,
    });

    // 1. NEW: Running at 18:00:05Z evaluated 3s later at 18:00:08Z with expectedState='stopped' and NO activity data ->
    // keeps immediate inventory, distinguishes unexpected running state ('open'), no stop proposal yet
    const newUnexpected = evaluateEc2CreationIncident({
      observations: [collected.observations[1]!],
      additionalEvidence: [collected.evidence[1]!],
      intent: baseRehearsalIntent({ plannedWorkWindows: [], protectedWindows: [] }),
      inventoryRecordedAtUtc: '2026-12-18T18:00:08Z',
      referenceUtc: '2026-12-18T18:00:08Z',
    });
    expect(newUnexpected.inventoryItem.currentState).toBe('running');
    expect(newUnexpected.inventoryItem.totalHourlyRunningUsd.displayUsd).toBe('0.05');
    expect(newUnexpected.status).toBe('open');
    expect(newUnexpected.proposal).toBeNull();

    // 2. MISSING activity: aged > minRunningAgeSeconds (22:16Z, > 4h running), but NO activitySnapshot -> insufficient-evidence
    const missingActivity = evaluateEc2CreationIncident({
      observations: collected.observations,
      additionalEvidence: collected.evidence,
      intent: baseRehearsalIntent(),
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      referenceUtc: baseRefUtc,
    });
    expect(missingActivity.inventoryItem.currentState).toBe('running');
    expect(missingActivity.status).toBe('insufficient-evidence');
    expect(missingActivity.proposal).toBeNull();

    // 3. ACTIVE workload: aged > minRunningAgeSeconds, fresh activity shows real CPU utilization -> below-threshold
    const activeWorkload = evaluateEc2CreationIncident({
      observations: collected.observations,
      additionalEvidence: collected.evidence,
      intent: baseRehearsalIntent(),
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      referenceUtc: baseRefUtc,
      activitySnapshot: {
        schemaVersion: SCHEMA_VERSION_V1,
        accountAlias,
        region,
        resourceId: REHEARSAL_EC2_RESOURCE_ID,
        observedAtUtc: '2026-12-18T22:15:30Z',
        window: { startUtc: '2026-12-18T22:00:00Z', endUtc: '2026-12-18T22:15:00Z' },
        maxAgeSeconds: 900,
        averageCpuPercent: 48.5,
        networkBytesPerHour: 2_500_000,
        sampleCount: 3,
        source: 'cloudwatch-ec2-metrics',
      },
    });
    expect(activeWorkload.status).toBe('below-threshold');
    expect(activeWorkload.proposal).toBeNull();

    // 4. STALE at decision time: collector evidence with 900s maxAgeSeconds collected at 18:00:07Z is stale at 22:16:00Z
    // even if activity snapshot itself is fresh!
    const shortTtlCollected = await collectEc2CreationEvents({
      events: events.rehearsalEvents,
      accountAlias,
      region,
      instanceMappings: buildWinterFestEc2FixtureMappings(),
      receivedAtByEventId: events.receivedAtByEventId,
      defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
      maxObservationAgeSeconds: 900,
      isSynthetic: true,
    });
    const staleAtDecisionTime = evaluateEc2CreationIncident({
      observations: shortTtlCollected.observations,
      additionalEvidence: shortTtlCollected.evidence,
      intent: baseRehearsalIntent(),
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      referenceUtc: baseRefUtc,
      activitySnapshot: {
        schemaVersion: SCHEMA_VERSION_V1,
        accountAlias,
        region,
        resourceId: REHEARSAL_EC2_RESOURCE_ID,
        observedAtUtc: '2026-12-18T22:15:30Z',
        window: { startUtc: '2026-12-18T22:00:00Z', endUtc: '2026-12-18T22:15:00Z' },
        maxAgeSeconds: 900,
        averageCpuPercent: 0.4,
        networkBytesPerHour: 1024,
        sampleCount: 3,
        source: 'cloudwatch-ec2-metrics',
      },
    });
    expect(staleAtDecisionTime.status).toBe('insufficient-evidence');
    expect(staleAtDecisionTime.proposal).toBeNull();

    // 5. Stale CloudWatch activity snapshot (> maxAgeSeconds before referenceUtc) -> insufficient-evidence
    const staleActivity = evaluateEc2CreationIncident({
      observations: collected.observations,
      additionalEvidence: collected.evidence,
      intent: baseRehearsalIntent(),
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      referenceUtc: baseRefUtc,
      activitySnapshot: {
        schemaVersion: SCHEMA_VERSION_V1,
        accountAlias,
        region,
        resourceId: REHEARSAL_EC2_RESOURCE_ID,
        observedAtUtc: '2026-12-18T21:50:00Z',
        window: { startUtc: '2026-12-18T21:30:00Z', endUtc: '2026-12-18T21:45:00Z' },
        maxAgeSeconds: 900,
        averageCpuPercent: 0.4,
        networkBytesPerHour: 1024,
        sampleCount: 3,
        source: 'cloudwatch-ec2-metrics',
      },
    });
    expect(staleActivity.status).toBe('insufficient-evidence');
    expect(staleActivity.proposal).toBeNull();

    // 6. Post-planned-window cooldown: planned window ended at 22:00:00Z (only 16m ago at 22:16Z, < 30m default minRunningAgeSeconds)
    // and activity window overlaps planned window -> blocks stop proposal ('open')
    const cooldownAndOverlap = evaluateEc2CreationIncident({
      observations: collected.observations,
      additionalEvidence: collected.evidence,
      intent: baseRehearsalIntent({
        plannedWorkWindows: [{ startUtc: '2026-12-18T21:00:00Z', endUtc: '2026-12-18T22:00:00Z' }],
      }),
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      referenceUtc: baseRefUtc,
      activitySnapshot: {
        schemaVersion: SCHEMA_VERSION_V1,
        accountAlias,
        region,
        resourceId: REHEARSAL_EC2_RESOURCE_ID,
        observedAtUtc: '2026-12-18T22:15:30Z',
        window: { startUtc: '2026-12-18T21:55:00Z', endUtc: '2026-12-18T22:15:00Z' },
        maxAgeSeconds: 900,
        averageCpuPercent: 0.4,
        networkBytesPerHour: 1024,
        sampleCount: 3,
        source: 'cloudwatch-ec2-metrics',
      },
    });
    expect(cooldownAndOverlap.status).toBe('open');
    expect(cooldownAndOverlap.proposal).toBeNull();

    // 7. GENUINELY IDLE: aged past minRunningAgeSeconds & planned window, fresh collector + fresh post-window idle activity -> awaiting-approval (dryRun)
    const genuinelyIdle = evaluateEc2CreationIncident({
      observations: collected.observations,
      additionalEvidence: collected.evidence,
      intent: baseRehearsalIntent(),
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      referenceUtc: baseRefUtc,
      activitySnapshot: {
        schemaVersion: SCHEMA_VERSION_V1,
        accountAlias,
        region,
        resourceId: REHEARSAL_EC2_RESOURCE_ID,
        observedAtUtc: '2026-12-18T22:15:30Z',
        window: { startUtc: '2026-12-18T22:00:00Z', endUtc: '2026-12-18T22:15:00Z' },
        maxAgeSeconds: 900,
        averageCpuPercent: 0.4,
        networkBytesPerHour: 1024,
        sampleCount: 3,
        source: 'cloudwatch-ec2-metrics',
      },
    });
    expect(genuinelyIdle.status).toBe('awaiting-approval');
    expect(genuinelyIdle.proposal?.dryRun).toBe(true);
    expect(genuinelyIdle.evidence.some((e) => e.kind === 'ec2-activity')).toBe(true);
  });

  it('enforces measurement window end freshness independently of recent fetch, tests exact 900s cutoff, ignores untrusted maxAgeSeconds, and rejects NaN/invalid overrides (FR-07 / S01)', async () => {
    const events = buildWinterFestEc2StateEvents();
    const collected = await collectEc2CreationEvents({
      events: events.rehearsalEvents,
      accountAlias,
      region,
      instanceMappings: buildWinterFestEc2FixtureMappings(),
      receivedAtByEventId: events.receivedAtByEventId,
      defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
      maxObservationAgeSeconds: 86_400,
      isSynthetic: true,
    });

    // 1. Codex reproduction: measurement window 18:30-18:45Z fetched recently at 22:15:30Z -> stale at 22:16:00Z!
    // Even if snapshot claims maxAgeSeconds: 86_400 alongside lifecycle maxObservationAgeSeconds: 86_400,
    // trusted activity age limit (900s) rejects stale measurement data.
    for (const claimedMaxAge of [900, 86_400]) {
      const oldMeasurementRecentFetch = evaluateEc2CreationIncident({
        observations: collected.observations,
        additionalEvidence: collected.evidence,
        intent: baseRehearsalIntent(),
        inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
        referenceUtc: baseRefUtc,
        maxObservationAgeSeconds: 86_400,
        activitySnapshot: {
          schemaVersion: SCHEMA_VERSION_V1,
          accountAlias,
          region,
          resourceId: REHEARSAL_EC2_RESOURCE_ID,
          observedAtUtc: '2026-12-18T22:15:30Z',
          window: { startUtc: '2026-12-18T18:30:00Z', endUtc: '2026-12-18T18:45:00Z' },
          maxAgeSeconds: claimedMaxAge,
          averageCpuPercent: 0.4,
          networkBytesPerHour: 1024,
          sampleCount: 3,
          source: 'cloudwatch-ec2-metrics',
        },
      });
      expect(oldMeasurementRecentFetch.status).toBe('insufficient-evidence');
      expect(oldMeasurementRecentFetch.proposal).toBeNull();
      const actEv = oldMeasurementRecentFetch.evidence.find((e) => e.kind === 'ec2-activity');
      expect(actEv?.freshness.status).toBe('stale');
    }

    // 2. Exact 900s cutoff:
    // - window.endUtc = 22:01:00.000Z at referenceUtc = 22:16:00.000Z (exact 900.000s) -> awaiting-approval
    // - window.endUtc = 22:00:59.999Z (900.001s) and 22:00:59.000Z (901s) -> insufficient-evidence (stale)
    const exactCutoffFresh = evaluateEc2CreationIncident({
      observations: collected.observations,
      additionalEvidence: collected.evidence,
      intent: baseRehearsalIntent(),
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      referenceUtc: '2026-12-18T22:16:00.000Z',
      activitySnapshot: {
        schemaVersion: SCHEMA_VERSION_V1,
        accountAlias,
        region,
        resourceId: REHEARSAL_EC2_RESOURCE_ID,
        observedAtUtc: '2026-12-18T22:15:30.000Z',
        window: { startUtc: '2026-12-18T21:46:00.000Z', endUtc: '2026-12-18T22:01:00.000Z' },
        maxAgeSeconds: 900,
        averageCpuPercent: 0.4,
        networkBytesPerHour: 1024,
        sampleCount: 3,
        source: 'cloudwatch-ec2-metrics',
      },
    });
    expect(exactCutoffFresh.status).toBe('awaiting-approval');
    expect(exactCutoffFresh.proposal?.dryRun).toBe(true);

    for (const staleEndUtc of ['2026-12-18T22:00:59.999Z', '2026-12-18T22:00:59.000Z']) {
      const justPastCutoff = evaluateEc2CreationIncident({
        observations: collected.observations,
        additionalEvidence: collected.evidence,
        intent: baseRehearsalIntent(),
        inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
        referenceUtc: '2026-12-18T22:16:00.000Z',
        activitySnapshot: {
          schemaVersion: SCHEMA_VERSION_V1,
          accountAlias,
          region,
          resourceId: REHEARSAL_EC2_RESOURCE_ID,
          observedAtUtc: '2026-12-18T22:15:30.000Z',
          window: { startUtc: '2026-12-18T21:45:59.000Z', endUtc: staleEndUtc },
          maxAgeSeconds: 900,
          averageCpuPercent: 0.4,
          networkBytesPerHour: 1024,
          sampleCount: 3,
          source: 'cloudwatch-ec2-metrics',
        },
      });
      expect(justPastCutoff.status).toBe('insufficient-evidence');
      expect(justPastCutoff.proposal).toBeNull();
    }

    // 3. Invalid numeric overrides (NaN, Infinity, out-of-range, non-integer) MUST reject
    const freshIdle = {
      schemaVersion: SCHEMA_VERSION_V1,
      accountAlias,
      region,
      resourceId: REHEARSAL_EC2_RESOURCE_ID,
      observedAtUtc: '2026-12-18T22:15:30Z',
      window: { startUtc: '2026-12-18T22:00:00Z', endUtc: '2026-12-18T22:15:00Z' },
      maxAgeSeconds: 900,
      averageCpuPercent: 0.4,
      networkBytesPerHour: 1024,
      sampleCount: 3,
      source: 'cloudwatch-ec2-metrics' as const,
    };
    for (const invalidOverrides of [
      { maxCpuPercentForIdle: Number.NaN },
      { maxCpuPercentForIdle: -1 },
      { maxCpuPercentForIdle: 101 },
      { maxCpuPercentForIdle: Number.POSITIVE_INFINITY },
      { maxNetworkBytesPerHourForIdle: Number.NaN },
      { maxNetworkBytesPerHourForIdle: -5 },
      { minActivitySamples: Number.NaN },
      { minActivitySamples: 0 },
      { minActivitySamples: 2.5 },
      { maxActivityAgeSeconds: Number.NaN },
      { maxActivityAgeSeconds: 0 },
      { maxActivityAgeSeconds: -10 },
      { maxActivityAgeSeconds: 1.5 },
    ]) {
      expect(() =>
        evaluateEc2CreationIncident({
          observations: collected.observations,
          additionalEvidence: collected.evidence,
          intent: baseRehearsalIntent(),
          inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
          referenceUtc: baseRefUtc,
          activitySnapshot: freshIdle,
          ...invalidOverrides,
        }),
      ).toThrow(ContractValidationError);
    }

    // 4. Trusted Ec2WorkloadIntent.idlePolicy.maxActivityAgeSeconds can tighten the limit cleanly
    const tightenedTrustedPolicy = evaluateEc2CreationIncident({
      observations: collected.observations,
      additionalEvidence: collected.evidence,
      intent: baseRehearsalIntent({
        idlePolicy: {
          minRunningAgeSeconds: 1800,
          maxCpuPercentForIdle: 5,
          maxNetworkBytesPerHourForIdle: 1_048_576,
          minActivitySamples: 3,
          maxActivityAgeSeconds: 300,
        },
      }),
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      referenceUtc: baseRefUtc,
      activitySnapshot: {
        ...freshIdle,
        // Window ended 6m ago (360s): fresh under 900s default, stale under trusted 300s policy
        window: { startUtc: '2026-12-18T21:55:00Z', endUtc: '2026-12-18T22:10:00Z' },
        observedAtUtc: '2026-12-18T22:15:30Z',
        maxAgeSeconds: 900,
      },
    });
    expect(tightenedTrustedPolicy.status).toBe('insufficient-evidence');
    expect(tightenedTrustedPolicy.proposal).toBeNull();
  });
});
