import {
  SCHEMA_VERSION_V1,
  type FreeFunding,
  type LambdaUsageObservation,
  type PaidFunding,
  type WorkloadIntent,
} from '@credit-guard/contracts';

export const WINTER_FEST_SEED = 'winter-fest-2026-v1';
export const WINTER_FEST_ACCOUNT = 'winter-fest-demo';
export const WINTER_FEST_REGION = 'us-east-1';
export const REHEARSAL_LAMBDA_ID = 'lambda:winter-fest-rehearsal-clip-processor';
export const LIVESTREAM_LAMBDA_ID = 'lambda:winter-fest-livestream-router';
export const GUARD_LAMBDA_ID = 'lambda:credit-guard-cost-monitor';

const LIVESTREAM_WINDOW = {
  startUtc: '2026-12-18T18:00:00Z',
  endUtc: '2026-12-18T21:00:00Z',
} as const;

export function buildSpikeObservations(params: {
  readonly prefix: string;
  readonly resourceId: string;
  readonly baseHourUtc: string; // e.g., '2026-12-18T18:30:00Z'
  readonly includeDuplicateRetry?: boolean;
  readonly region?: string;
}): LambdaUsageObservation[] {
  const startMs = Date.parse(params.baseHourUtc);
  const region = params.region ?? WINTER_FEST_REGION;
  const list: LambdaUsageObservation[] = [];

  for (let i = 0; i < 3; i += 1) {
    const bStart = new Date(startMs + i * 300_000).toISOString();
    const bEnd = new Date(startMs + (i + 1) * 300_000).toISOString();
    const received = new Date(startMs + (i + 1) * 300_000 + 30_000).toISOString();

    const reqObs: LambdaUsageObservation = {
      schemaVersion: SCHEMA_VERSION_V1,
      observationKind: 'usage',
      observationId: `${params.prefix}-req-${i + 1}`,
      sourceEventId: `cw-${params.prefix}-req-${i + 1}`,
      source: 'synthetic-replay',
      accountAlias: WINTER_FEST_ACCOUNT,
      region,
      service: 'aws-lambda',
      resourceId: params.resourceId,
      interval: { startUtc: bStart, endUtc: bEnd },
      receivedAtUtc: received,
      meter: 'lambda-requests',
      unit: 'requests',
      quantity: 50_000,
      dimensions: {
        architecture: 'x86_64',
        triggerType: 'sqs',
      },
      evidenceRefs: [`cw:Invocations:${params.prefix}:${i + 1}`],
      isSynthetic: true,
    };

    const durObs: LambdaUsageObservation = {
      schemaVersion: SCHEMA_VERSION_V1,
      observationKind: 'usage',
      observationId: `${params.prefix}-dur-${i + 1}`,
      sourceEventId: `cw-${params.prefix}-dur-${i + 1}`,
      source: 'synthetic-replay',
      accountAlias: WINTER_FEST_ACCOUNT,
      region,
      service: 'aws-lambda',
      resourceId: params.resourceId,
      interval: { startUtc: bStart, endUtc: bEnd },
      receivedAtUtc: received,
      meter: 'lambda-duration',
      unit: 'ms',
      quantity: 150_000_000,
      dimensions: {
        architecture: 'x86_64',
        allocatedMemoryMb: 1024,
        triggerType: 'sqs',
      },
      evidenceRefs: [`cw:Duration:${params.prefix}:${i + 1}`],
      isSynthetic: true,
    };

    list.push(reqObs, durObs);

    if (params.includeDuplicateRetry && i === 0) {
      // Simulate retried CloudWatch sweep delivery arriving 15s later with identical observationId
      list.push({
        ...reqObs,
        receivedAtUtc: new Date(startMs + 345_000).toISOString(),
      });
    }
  }

  return list;
}

export function buildZeroBurnObservations(referenceUtc: string): LambdaUsageObservation[] {
  const refMs = Date.parse(referenceUtc);
  const startUtc = new Date(refMs - 900_000).toISOString();
  const endUtc = new Date(refMs - 60_000).toISOString();
  return [
    {
      schemaVersion: SCHEMA_VERSION_V1,
      observationKind: 'usage',
      observationId: 'zero-burn-req-1',
      sourceEventId: 'cw-zero-req-1',
      source: 'synthetic-replay',
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      service: 'aws-lambda',
      resourceId: REHEARSAL_LAMBDA_ID,
      interval: { startUtc, endUtc },
      receivedAtUtc: referenceUtc,
      meter: 'lambda-requests',
      unit: 'requests',
      quantity: 0,
      dimensions: { architecture: 'x86_64', triggerType: 'sqs' },
      evidenceRefs: ['cw:Invocations:zero:1'],
      isSynthetic: true,
    },
    {
      schemaVersion: SCHEMA_VERSION_V1,
      observationKind: 'usage',
      observationId: 'zero-burn-dur-1',
      sourceEventId: 'cw-zero-dur-1',
      source: 'synthetic-replay',
      accountAlias: WINTER_FEST_ACCOUNT,
      region: WINTER_FEST_REGION,
      service: 'aws-lambda',
      resourceId: REHEARSAL_LAMBDA_ID,
      interval: { startUtc, endUtc },
      receivedAtUtc: referenceUtc,
      meter: 'lambda-duration',
      unit: 'ms',
      quantity: 0,
      dimensions: { architecture: 'x86_64', allocatedMemoryMb: 1024, triggerType: 'sqs' },
      evidenceRefs: ['cw:Duration:zero:1'],
      isSynthetic: true,
    },
  ];
}

export function buildRehearsalWorkloadIntent(params: {
  readonly referenceUtc: string;
  readonly protectionStatus?: WorkloadIntent['protectionStatus'];
  readonly resourceId?: string;
  readonly queueObservedAtUtc?: string;
}): WorkloadIntent {
  const queueObservedAt = params.queueObservedAtUtc ?? params.referenceUtc;
  return {
    schemaVersion: SCHEMA_VERSION_V1,
    intentRevision: 3,
    accountAlias: WINTER_FEST_ACCOUNT,
    region: WINTER_FEST_REGION,
    resourceId: params.resourceId ?? REHEARSAL_LAMBDA_ID,
    service: 'aws-lambda',
    protectionStatus: params.protectionStatus ?? 'opted-in',
    protectedWindows: [LIVESTREAM_WINDOW],
    plannedWorkWindows: [
      {
        startUtc: '2026-12-18T16:00:00Z',
        endUtc: '2026-12-18T17:30:00Z',
      },
    ],
    optedInActions:
      params.protectionStatus === 'protected' || params.protectionStatus === 'guard-infrastructure'
        ? []
        : ['set-lambda-concurrency-cap'],
    triggerType: 'sqs',
    currentConfig: {
      reservedConcurrentExecutions: null,
      configVersion: 'cfg-rev-12',
      observedAtUtc: params.referenceUtc,
      maxAgeSeconds: 900,
    },
    baseline: {
      expectedRequestsPerHour: 6000,
      expectedGbSecondsPerHour: 1800,
      expectedHourlyCostUsd: '0.0312',
    },
    impactThreshold: {
      minSpikeMultiplier: 5,
      minHourlyIncreaseUsd: '1.00',
      minHorizonImpactUsd: '5.00',
    },
    proposedCapConcurrency: 2,
    queueSnapshot: {
      queueName: 'rehearsal-clips-queue',
      queuedItems: 420,
      oldestItemAgeSeconds: 180,
      arrivalRatePerMinute: 300,
      observedAtUtc: queueObservedAt,
      maxAgeSeconds: 300,
    },
    updatedBy: 'winter-fest-tech-lead',
    updatedAtUtc: '2026-12-18T15:00:00Z',
  };
}

export function buildFreeFundingExpiryEarlier(referenceUtc: string): FreeFunding {
  return {
    schemaVersion: SCHEMA_VERSION_V1,
    fundingId: 'free-winter-fest-expiry-bound',
    accountAlias: WINTER_FEST_ACCOUNT,
    accountMode: 'free',
    currency: 'USD',
    source: 'synthetic-fixture',
    isManualInput: false,
    availableCreditsUsd: '100.00',
    creditsObservedAtUtc: referenceUtc,
    maxSnapshotAgeSeconds: 3600,
    billingWatermarkUtc: referenceUtc,
    watermarkOverlapKnown: true,
    planExpiresAtUtc: '2026-12-19T00:16:00Z', // 2 hours after 22:16Z while depletion is ~3.32h
    eligibleServices: ['aws-lambda'],
    eventReserve: {
      slotName: 'day2-livestream-slot',
      slotInterval: {
        startUtc: '2026-12-19T18:00:00Z',
        endUtc: '2026-12-19T21:00:00Z',
      },
      reservedUsd: '45.00',
    },
  };
}

export function buildFreeFundingDepletionEarlier(referenceUtc: string): FreeFunding {
  return {
    schemaVersion: SCHEMA_VERSION_V1,
    fundingId: 'free-winter-fest-depletion-bound',
    accountAlias: WINTER_FEST_ACCOUNT,
    accountMode: 'free',
    currency: 'USD',
    source: 'synthetic-fixture',
    isManualInput: false,
    availableCreditsUsd: '100.00',
    creditsObservedAtUtc: referenceUtc,
    maxSnapshotAgeSeconds: 3600,
    billingWatermarkUtc: referenceUtc,
    watermarkOverlapKnown: true,
    planExpiresAtUtc: '2026-12-24T00:00:00Z',
    eligibleServices: ['aws-lambda'],
    eventReserve: {
      slotName: 'day2-livestream-slot',
      slotInterval: {
        startUtc: '2026-12-19T18:00:00Z',
        endUtc: '2026-12-19T21:00:00Z',
      },
      reservedUsd: '45.00',
    },
  };
}

export function buildPaidFundingWithExpiringGrant(): PaidFunding {
  return {
    schemaVersion: SCHEMA_VERSION_V1,
    fundingId: 'paid-winter-fest-grant-expiring',
    accountAlias: WINTER_FEST_ACCOUNT,
    accountMode: 'paid',
    currency: 'USD',
    source: 'synthetic-fixture',
    isManualInput: false,
    budgetPeriod: {
      startUtc: '2026-12-01T00:00:00Z',
      endUtc: '2026-12-21T22:16:00Z',
    },
    budgetLimitUsd: '1200.00',
    billedToDateUsd: '45.00',
    billingWatermarkUtc: '2026-12-18T22:00:00Z',
    maxWatermarkAgeSeconds: 3600,
    creditLots: [
      {
        lotId: 'grant-winter-lambda-promo',
        source: 'synthetic-fixture',
        isManualInput: true,
        currency: 'USD',
        remainingUsd: '900.00',
        observedAtUtc: '2026-12-18T22:00:00Z',
        expiresAtUtc: '2026-12-19T22:16:00Z', // Expires 24h after 22:16Z, forfeiting unused balance
        eligibleServices: ['aws-lambda'],
      },
    ],
    eventReserve: null,
  };
}

export function buildPaidFundingZeroCredit(): PaidFunding {
  return {
    schemaVersion: SCHEMA_VERSION_V1,
    fundingId: 'paid-winter-fest-zero-credit',
    accountAlias: WINTER_FEST_ACCOUNT,
    accountMode: 'paid',
    currency: 'USD',
    source: 'synthetic-fixture',
    isManualInput: false,
    budgetPeriod: {
      startUtc: '2026-12-01T00:00:00Z',
      endUtc: '2026-12-21T22:16:00Z',
    },
    budgetLimitUsd: '1200.00',
    billedToDateUsd: '45.00',
    billingWatermarkUtc: '2026-12-18T22:00:00Z',
    maxWatermarkAgeSeconds: 3600,
    creditLots: [],
    eventReserve: null,
  };
}
