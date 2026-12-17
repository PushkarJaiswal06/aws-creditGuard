import { describe, expect, it } from 'vitest';
import {
  ContractValidationError,
  CreatorAttributionSchema,
  Ec2PriceRateSchema,
  SCHEMA_VERSION_V1,
  parseWithBoundary,
} from '@credit-guard/contracts';
import {
  LIVESTREAM_EC2_RESOURCE_ID,
  REHEARSAL_EC2_RAW_ID,
  REHEARSAL_EC2_RESOURCE_ID,
  buildWinterFestEc2FixtureMappings,
  buildWinterFestEc2StateEvents,
  collectEc2CreationEvents,
  type Ec2DescribeClient,
} from '@credit-guard/collectors';
import {
  EC2_PRICE_CATALOG_V1,
  buildPricedEc2InventoryItem,
} from '@credit-guard/estimator';

describe('EC2 S01 EventBridge lifecycle collector and priced inventory (H-01, H-04, M-01, M-02)', () => {
  const accountAlias = 'winter-fest-demo';
  const region = 'us-east-1';

  it('validates EventBridge version/resources envelopes, deduplicates before describeInstance, preserves verified creator, and strips raw ARNs/IDs', async () => {
    const events = buildWinterFestEc2StateEvents();
    const baseMappings = buildWinterFestEc2FixtureMappings();
    let describeCalls = 0;

    const spyDescribeClient: Ec2DescribeClient = {
      async describeInstance({ instanceId }) {
        describeCalls += 1;
        const found = baseMappings.find((m) => m.rawInstanceId === instanceId);
        return found
          ? {
              ...found.specs,
              attachedEbsGb: 60, // override from describe
            }
          : null;
      },
    };

    const dupSameId = { ...events.rehearsalEvents[1]! };
    const dupDistinctId = {
      ...events.rehearsalEvents[1]!,
      id: 'eb-s01-rehearsal-running-retry-new-uuid',
    };

    const result = await collectEc2CreationEvents({
      events: [
        events.rehearsalEvents[0]!,
        events.rehearsalEvents[1]!,
        dupSameId,
        dupDistinctId,
      ],
      accountAlias,
      region,
      expectedAwsAccountId: '111122223333',
      instanceMappings: baseMappings,
      describeClient: spyDescribeClient,
      receivedAtByEventId: events.receivedAtByEventId,
      defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
      creatorAttributionByEventId: {
        'eb-s01-rehearsal-launch-1': {
          status: 'verified',
          principalAlias: 'rehearsal-ops-lead',
          evidenceRef: 'cloudtrail-run-instances-001',
        },
      },
      isSynthetic: true,
    });

    // Duplicate events (same ID and distinct ID) collapsed BEFORE describeInstance -> 2 unique transitions
    expect(describeCalls).toBe(2);
    expect(result.duplicateEventsCollapsed).toBe(2);
    expect(result.observations).toHaveLength(2);
    expect(result.evidence[0]?.freshness.status).toBe('fresh');

    // No raw AWS account ID, ARN, or i- ID may leak into emitted observations or evidence
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('111122223333');
    expect(serialized).not.toContain(REHEARSAL_EC2_RAW_ID);
    expect(serialized).not.toContain('arn:aws:');

    const inventory = buildPricedEc2InventoryItem({
      observations: result.observations,
      catalog: EC2_PRICE_CATALOG_V1,
      inventoryRecordedAtUtc: '2026-12-18T18:00:25Z',
      priorDuplicatesCollapsed: result.duplicateEventsCollapsed,
    });

    // Verified creator on earlier 'pending' event persists after 'running' with 'unknown' creator arrives
    expect(inventory.creatorAttribution.status).toBe('verified');
    expect(inventory.creatorAttribution.principalAlias).toBe('rehearsal-ops-lead');
    expect(inventory.instanceSpecs.attachedEbsGb).toBe(60);
    expect(inventory.duplicateEventsCollapsed).toBe(2);
    expect(inventory.timing.eventToArrivalSeconds).toBe(2);
    expect(inventory.timing.arrivalToInventorySeconds).toBe(23);
  });

  it('rejects malformed envelopes, mismatched resource ARNs, duplicate instanceMappings, and conflicting duplicate events', async () => {
    const events = buildWinterFestEc2StateEvents();
    const mappings = buildWinterFestEc2FixtureMappings();

    // 1. Duplicate rawInstanceId in mappings
    await expect(
      collectEc2CreationEvents({
        events: [events.rehearsalEvents[0]!],
        accountAlias,
        region,
        instanceMappings: [mappings[0]!, mappings[0]!],
        defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
      }),
    ).rejects.toThrow(ContractValidationError);

    // 2. EventBridge resources ARN mismatch on region / account / instance-id
    await expect(
      collectEc2CreationEvents({
        events: [
          {
            ...events.rehearsalEvents[0]!,
            resources: [`arn:aws:ec2:us-west-2:111122223333:instance/${REHEARSAL_EC2_RAW_ID}`],
          },
        ],
        accountAlias,
        region,
        instanceMappings: mappings,
        defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
      }),
    ).rejects.toThrow(ContractValidationError);

    await expect(
      collectEc2CreationEvents({
        events: [
          {
            ...events.rehearsalEvents[0]!,
            resources: [`arn:aws:ec2:us-east-1:999988887777:instance/${REHEARSAL_EC2_RAW_ID}`],
          },
        ],
        accountAlias,
        region,
        instanceMappings: mappings,
        defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
      }),
    ).rejects.toThrow(ContractValidationError);

    await expect(
      collectEc2CreationEvents({
        events: [
          {
            ...events.rehearsalEvents[0]!,
            resources: ['arn:aws:ec2:us-east-1:111122223333:instance/i-ffffffffffffffff0'],
          },
        ],
        accountAlias,
        region,
        instanceMappings: mappings,
        defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
      }),
    ).rejects.toThrow(ContractValidationError);

    // 3. Conflicting distinct-ID duplicate transition
    await expect(
      collectEc2CreationEvents({
        events: [
          events.rehearsalEvents[0]!,
          {
            ...events.rehearsalEvents[0]!,
            id: 'eb-s01-conflicting-creator-uuid',
          },
        ],
        accountAlias,
        region,
        instanceMappings: mappings,
        defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
        creatorAttributionByEventId: {
          'eb-s01-conflicting-creator-uuid': {
            status: 'verified',
            principalAlias: 'different-user',
            evidenceRef: 'cloudtrail-002',
          },
        },
      }),
    ).rejects.toThrow(ContractValidationError);
  });

  it('rejects raw AWS identifiers in CreatorAttribution and enforces Ec2PriceRate dimensions/unit invariants', () => {
    expect(() =>
      parseWithBoundary('CreatorAttribution', CreatorAttributionSchema, {
        status: 'verified',
        principalAlias: 'user-111122223333',
        evidenceRef: 'ct-1',
      }),
    ).toThrow(ContractValidationError);

    expect(() =>
      parseWithBoundary('CreatorAttribution', CreatorAttributionSchema, {
        status: 'verified',
        principalAlias: 'arn:aws:iam::111122223333:role/admin',
        evidenceRef: 'ct-1',
      }),
    ).toThrow(ContractValidationError);

    expect(() =>
      parseWithBoundary('CreatorAttribution', CreatorAttributionSchema, {
        status: 'verified',
        principalAlias: 'operator',
        evidenceRef: `launch-${REHEARSAL_EC2_RAW_ID}`,
      }),
    ).toThrow(ContractValidationError);

    expect(() =>
      parseWithBoundary('Ec2PriceRate', Ec2PriceRateSchema, {
        schemaVersion: SCHEMA_VERSION_V1,
        priceVersion: 'ec2-rates-v1.0.0',
        rateId: 'bad-unit',
        service: 'aws-ec2',
        region: 'us-east-1',
        sku: 'BAD',
        meter: 'ec2-compute',
        unit: 'gb-months',
        dimensions: { instanceType: 't3.medium', operatingSystem: 'Linux', tenancy: 'shared' },
        currency: 'USD',
        ratePerUnitUsd: '0.04',
        effectiveInterval: { startUtc: '2026-01-01T00:00:00Z', endUtc: '2028-01-01T00:00:00Z' },
        source: 'test',
        roundingMode: 'HALF_UP',
      }),
    ).toThrow(ContractValidationError);

    expect(() =>
      parseWithBoundary('Ec2PriceRate', Ec2PriceRateSchema, {
        schemaVersion: SCHEMA_VERSION_V1,
        priceVersion: 'ec2-rates-v1.0.0',
        rateId: 'bad-ipv4-dims',
        service: 'aws-ec2',
        region: 'us-east-1',
        sku: 'BAD-IP',
        meter: 'public-ipv4',
        unit: 'address-hours',
        dimensions: { ebsVolumeType: 'gp3' },
        currency: 'USD',
        ratePerUnitUsd: '0.005',
        effectiveInterval: { startUtc: '2026-01-01T00:00:00Z', endUtc: '2028-01-01T00:00:00Z' },
        source: 'test',
        roundingMode: 'HALF_UP',
      }),
    ).toThrow(ContractValidationError);
  });

  it('computes dynamic freshness for stale/future collector events, rejects inverted inventory timestamps, and keeps delayed pending identity stable', async () => {
    const events = buildWinterFestEc2StateEvents();
    const mappings = buildWinterFestEc2FixtureMappings();

    // Delayed event (> maxObservationAgeSeconds=900) marks freshness stale instead of hardcoded fresh
    const delayed = await collectEc2CreationEvents({
      events: [events.rehearsalEvents[1]!],
      accountAlias,
      region,
      instanceMappings: mappings,
      defaultReceivedAtUtc: '2026-12-18T19:00:00Z',
    });
    expect(delayed.evidence[0]?.freshness.status).toBe('stale');

    // Future event timestamp (observedAtUtc > evaluatedAtUtc) also marks freshness stale
    const futureCollector = await collectEc2CreationEvents({
      events: [events.rehearsalEvents[1]!],
      accountAlias,
      region,
      instanceMappings: mappings,
      receivedAtByEventId: events.receivedAtByEventId,
      defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
      evaluatedAtUtc: '2026-12-18T17:59:00Z',
    });
    expect(futureCollector.evidence[0]?.freshness.status).toBe('stale');
    expect(futureCollector.evidence[0]?.freshness.ageSeconds).toBe(0);

    // Collect normal fresh transitions
    const normal = await collectEc2CreationEvents({
      events: events.rehearsalEvents,
      accountAlias,
      region,
      instanceMappings: mappings,
      receivedAtByEventId: events.receivedAtByEventId,
      defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
    });

    // Reject inverted inventoryRecordedAtUtc < firstReceivedAtUtc
    expect(() =>
      buildPricedEc2InventoryItem({
        observations: normal.observations,
        catalog: EC2_PRICE_CATALOG_V1,
        inventoryRecordedAtUtc: '2026-12-18T18:00:01Z',
      }),
    ).toThrow(ContractValidationError);

    // Delayed pending event stabilizes inventoryId & deterministically resolves equal timestamps to running
    const runningOnlyInv = buildPricedEc2InventoryItem({
      observations: [normal.observations[1]!],
      catalog: EC2_PRICE_CATALOG_V1,
      inventoryRecordedAtUtc: '2026-12-18T18:00:30Z',
    });
    const delayedPendingInv = buildPricedEc2InventoryItem({
      observations: [normal.observations[1]!, normal.observations[0]!],
      catalog: EC2_PRICE_CATALOG_V1,
      inventoryRecordedAtUtc: '2026-12-18T18:00:30Z',
    });
    expect(delayedPendingInv.inventoryId).toBe(runningOnlyInv.inventoryId);

    const sameTimestampPendingAndRunning = buildPricedEc2InventoryItem({
      observations: [
        { ...normal.observations[1]!, eventAtUtc: '2026-12-18T18:00:05Z', receivedAtUtc: '2026-12-18T18:00:07Z' },
        { ...normal.observations[0]!, eventAtUtc: '2026-12-18T18:00:05Z', receivedAtUtc: '2026-12-18T18:00:07Z' },
      ],
      catalog: EC2_PRICE_CATALOG_V1,
      inventoryRecordedAtUtc: '2026-12-18T18:00:30Z',
    });
    expect(sameTimestampPendingAndRunning.currentState).toBe('running');
  });

  it('prices pending without compute burn and marks stopped instances complete when residual rates exist', async () => {
    const events = buildWinterFestEc2StateEvents();
    const mappings = buildWinterFestEc2FixtureMappings();
    const nonComputeCatalog = {
      ...EC2_PRICE_CATALOG_V1,
      rates: EC2_PRICE_CATALOG_V1.rates.filter((r) => r.meter !== 'ec2-compute'),
    };

    const collected = await collectEc2CreationEvents({
      events: [
        events.rehearsalEvents[0]!,
        {
          ...events.rehearsalEvents[1]!,
          id: 'eb-s01-rehearsal-stopped-1',
          time: '2026-12-18T18:05:00Z',
          detail: { 'instance-id': REHEARSAL_EC2_RAW_ID, state: 'stopped' },
        },
      ],
      accountAlias,
      region,
      instanceMappings: mappings,
      defaultReceivedAtUtc: '2026-12-18T18:05:10Z',
    });

    const pendingInv = buildPricedEc2InventoryItem({
      observations: [collected.observations[0]!],
      catalog: nonComputeCatalog,
      inventoryRecordedAtUtc: '2026-12-18T18:05:20Z',
    });
    expect(pendingInv.computeHourlyUsd.displayUsd).toBe('0.00');
    expect(pendingInv.coverageStatus).toBe('complete');

    const stoppedInv = buildPricedEc2InventoryItem({
      observations: collected.observations,
      catalog: nonComputeCatalog,
      inventoryRecordedAtUtc: '2026-12-18T18:05:20Z',
    });
    expect(stoppedInv.currentState).toBe('stopped');
    expect(stoppedInv.computeHourlyUsd.displayUsd).toBe('0.00');
    expect(stoppedInv.residualHourlyStoppedUsd.displayUsd).toBe('0.01');
    expect(stoppedInv.coverageStatus).toBe('complete');
    expect(stoppedInv.missingPrices).toEqual([]);
  });

  it('tracks protected live EC2 creation inventory separately from rehearsal', async () => {
    const events = buildWinterFestEc2StateEvents();
    const mappings = buildWinterFestEc2FixtureMappings();
    const res = await collectEc2CreationEvents({
      events: events.protectedLiveEvents,
      accountAlias,
      region,
      instanceMappings: mappings,
      receivedAtByEventId: events.receivedAtByEventId,
      defaultReceivedAtUtc: '2026-12-18T18:10:20Z',
    });
    const inv = buildPricedEc2InventoryItem({
      observations: res.observations,
      catalog: EC2_PRICE_CATALOG_V1,
      inventoryRecordedAtUtc: '2026-12-18T18:10:25Z',
    });
    expect(inv.resourceId).toBe(LIVESTREAM_EC2_RESOURCE_ID);
    expect(inv.totalHourlyRunningUsd.displayUsd).toBe('0.11');
  });

  it('requires expectedAwsAccountId for live (isSynthetic=false) EC2 events before Describe, rejects cross-account batches and ambiguous aliases', async () => {
    const events = buildWinterFestEc2StateEvents();
    const mappings = buildWinterFestEc2FixtureMappings();
    let describeCalls = 0;
    const spyDescribe: Ec2DescribeClient = {
      async describeInstance() {
        describeCalls += 1;
        return mappings[0]!.specs;
      },
    };

    // 1. Absent expectedAwsAccountId for live (isSynthetic=false) input -> fail BEFORE Describe
    await expect(
      collectEc2CreationEvents({
        events: [events.rehearsalEvents[1]!],
        accountAlias,
        region,
        instanceMappings: mappings,
        describeClient: spyDescribe,
        receivedAtByEventId: events.receivedAtByEventId,
        defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
        isSynthetic: false,
      }),
    ).rejects.toThrow(ContractValidationError);
    expect(describeCalls).toBe(0);

    // 2. Wrong expectedAwsAccountId -> fail BEFORE Describe
    await expect(
      collectEc2CreationEvents({
        events: [events.rehearsalEvents[1]!],
        accountAlias,
        region,
        expectedAwsAccountId: '999988887777',
        instanceMappings: mappings,
        describeClient: spyDescribe,
        receivedAtByEventId: events.receivedAtByEventId,
        defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
        isSynthetic: false,
      }),
    ).rejects.toThrow(ContractValidationError);
    expect(describeCalls).toBe(0);

    // 3. Cross-account event in batch (even in synthetic mode without explicit expectedAwsAccountId)
    await expect(
      collectEc2CreationEvents({
        events: [
          events.rehearsalEvents[0]!,
          {
            ...events.rehearsalEvents[1]!,
            account: '444455556666',
            resources: [`arn:aws:ec2:us-east-1:444455556666:instance/${REHEARSAL_EC2_RAW_ID}`],
          },
        ],
        accountAlias,
        region,
        instanceMappings: mappings,
        receivedAtByEventId: events.receivedAtByEventId,
        defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
        isSynthetic: true,
      }),
    ).rejects.toThrow(ContractValidationError);

    // 4. Ambiguous raw ID -> resourceId alias mapping (two distinct i- IDs sharing same resourceId alias)
    await expect(
      collectEc2CreationEvents({
        events: [events.rehearsalEvents[1]!],
        accountAlias,
        region,
        expectedAwsAccountId: '111122223333',
        instanceMappings: [
          mappings[0]!,
          {
            ...mappings[1]!,
            resourceId: REHEARSAL_EC2_RESOURCE_ID,
          },
        ],
        describeClient: spyDescribe,
        receivedAtByEventId: events.receivedAtByEventId,
        defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
        isSynthetic: false,
      }),
    ).rejects.toThrow(ContractValidationError);
    expect(describeCalls).toBe(0);

    // 5. Matching expectedAwsAccountId for live (isSynthetic=false) input -> passes cleanly
    const liveOk = await collectEc2CreationEvents({
      events: [events.rehearsalEvents[1]!],
      accountAlias,
      region,
      expectedAwsAccountId: '111122223333',
      instanceMappings: mappings,
      describeClient: spyDescribe,
      receivedAtByEventId: events.receivedAtByEventId,
      defaultReceivedAtUtc: '2026-12-18T18:00:20Z',
      isSynthetic: false,
    });
    expect(liveOk.isSynthetic).toBe(false);
    expect(liveOk.observations).toHaveLength(1);
    expect(describeCalls).toBe(1);
  });
});
