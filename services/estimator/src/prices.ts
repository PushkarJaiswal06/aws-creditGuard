import {
  ContractValidationError,
  SCHEMA_VERSION_V1,
  UtcTimestampSchema,
  canonicalJson,
  parseLambdaObservations,
  parsePriceCatalog,
  parseWithBoundary,
  type CoverageStatus,
  type Freshness,
  type LambdaMeter,
  type LambdaUsageObservation,
  type MeterCoverageSummary,
  type Money,
  type PartialMeterBucket,
  type PriceCatalog,
  type PriceRate,
  type TelemetryCoverage,
} from '@credit-guard/contracts';
import {
  ZERO_USD,
  addRational,
  divRational,
  mulRational,
  rationalFromDecimal,
  rationalFromNumber,
  toMoney,
  type RationalUsd,
} from './money.js';

export const PRICE_CATALOG_V1: PriceCatalog = parsePriceCatalog({
  schemaVersion: SCHEMA_VERSION_V1,
  priceVersion: 'lambda-rates-v1.0.0',
  publishedAtUtc: '2026-12-17T00:00:00Z',
  currency: 'USD',
  roundingPolicy: {
    internalAccumulation: 'exact-rational-bigint',
    displayScaleDecimals: 2,
    mode: 'HALF_UP',
  },
  rates: [
    {
      schemaVersion: SCHEMA_VERSION_V1,
      priceVersion: 'lambda-rates-v1.0.0',
      rateId: 'us-east-1-lambda-requests-x86_64',
      service: 'aws-lambda',
      region: 'us-east-1',
      sku: 'LAMBDA-REQ-USE1-X86',
      meter: 'lambda-requests',
      unit: 'requests',
      unitDivisor: 1_000_000,
      dimensions: { architecture: 'x86_64' },
      currency: 'USD',
      ratePerUnitDivisorUsd: '0.20',
      effectiveInterval: {
        startUtc: '2026-01-01T00:00:00Z',
        endUtc: '2028-01-01T00:00:00Z',
      },
      source: 'synthetic-aws-reference-catalog',
      roundingMode: 'HALF_UP',
    },
    {
      schemaVersion: SCHEMA_VERSION_V1,
      priceVersion: 'lambda-rates-v1.0.0',
      rateId: 'us-east-1-lambda-requests-arm64',
      service: 'aws-lambda',
      region: 'us-east-1',
      sku: 'LAMBDA-REQ-USE1-ARM64',
      meter: 'lambda-requests',
      unit: 'requests',
      unitDivisor: 1_000_000,
      dimensions: { architecture: 'arm64' },
      currency: 'USD',
      ratePerUnitDivisorUsd: '0.20',
      effectiveInterval: {
        startUtc: '2026-01-01T00:00:00Z',
        endUtc: '2028-01-01T00:00:00Z',
      },
      source: 'synthetic-aws-reference-catalog',
      roundingMode: 'HALF_UP',
    },
    {
      schemaVersion: SCHEMA_VERSION_V1,
      priceVersion: 'lambda-rates-v1.0.0',
      rateId: 'us-east-1-lambda-duration-x86_64',
      service: 'aws-lambda',
      region: 'us-east-1',
      sku: 'LAMBDA-DUR-USE1-X86',
      meter: 'lambda-duration',
      unit: 'gb-seconds',
      unitDivisor: 1,
      dimensions: { architecture: 'x86_64' },
      currency: 'USD',
      ratePerUnitDivisorUsd: '0.0000166667',
      effectiveInterval: {
        startUtc: '2026-01-01T00:00:00Z',
        endUtc: '2028-01-01T00:00:00Z',
      },
      source: 'synthetic-aws-reference-catalog',
      roundingMode: 'HALF_UP',
    },
    {
      schemaVersion: SCHEMA_VERSION_V1,
      priceVersion: 'lambda-rates-v1.0.0',
      rateId: 'us-east-1-lambda-duration-arm64',
      service: 'aws-lambda',
      region: 'us-east-1',
      sku: 'LAMBDA-DUR-USE1-ARM64',
      meter: 'lambda-duration',
      unit: 'gb-seconds',
      unitDivisor: 1,
      dimensions: { architecture: 'arm64' },
      currency: 'USD',
      ratePerUnitDivisorUsd: '0.0000133334',
      effectiveInterval: {
        startUtc: '2026-01-01T00:00:00Z',
        endUtc: '2028-01-01T00:00:00Z',
      },
      source: 'synthetic-aws-reference-catalog',
      roundingMode: 'HALF_UP',
    },
    {
      schemaVersion: SCHEMA_VERSION_V1,
      priceVersion: 'lambda-rates-v1.0.0',
      rateId: 'us-west-2-lambda-requests-x86_64',
      service: 'aws-lambda',
      region: 'us-west-2',
      sku: 'LAMBDA-REQ-USW2-X86',
      meter: 'lambda-requests',
      unit: 'requests',
      unitDivisor: 1_000_000,
      dimensions: { architecture: 'x86_64' },
      currency: 'USD',
      ratePerUnitDivisorUsd: '0.20',
      effectiveInterval: {
        startUtc: '2026-01-01T00:00:00Z',
        endUtc: '2028-01-01T00:00:00Z',
      },
      source: 'synthetic-aws-reference-catalog',
      roundingMode: 'HALF_UP',
    },
    {
      schemaVersion: SCHEMA_VERSION_V1,
      priceVersion: 'lambda-rates-v1.0.0',
      rateId: 'us-west-2-lambda-requests-arm64',
      service: 'aws-lambda',
      region: 'us-west-2',
      sku: 'LAMBDA-REQ-USW2-ARM64',
      meter: 'lambda-requests',
      unit: 'requests',
      unitDivisor: 1_000_000,
      dimensions: { architecture: 'arm64' },
      currency: 'USD',
      ratePerUnitDivisorUsd: '0.20',
      effectiveInterval: {
        startUtc: '2026-01-01T00:00:00Z',
        endUtc: '2028-01-01T00:00:00Z',
      },
      source: 'synthetic-aws-reference-catalog',
      roundingMode: 'HALF_UP',
    },
    {
      schemaVersion: SCHEMA_VERSION_V1,
      priceVersion: 'lambda-rates-v1.0.0',
      rateId: 'us-west-2-lambda-duration-x86_64',
      service: 'aws-lambda',
      region: 'us-west-2',
      sku: 'LAMBDA-DUR-USW2-X86',
      meter: 'lambda-duration',
      unit: 'gb-seconds',
      unitDivisor: 1,
      dimensions: { architecture: 'x86_64' },
      currency: 'USD',
      ratePerUnitDivisorUsd: '0.0000166667',
      effectiveInterval: {
        startUtc: '2026-01-01T00:00:00Z',
        endUtc: '2028-01-01T00:00:00Z',
      },
      source: 'synthetic-aws-reference-catalog',
      roundingMode: 'HALF_UP',
    },
    {
      schemaVersion: SCHEMA_VERSION_V1,
      priceVersion: 'lambda-rates-v1.0.0',
      rateId: 'us-west-2-lambda-duration-arm64',
      service: 'aws-lambda',
      region: 'us-west-2',
      sku: 'LAMBDA-DUR-USW2-ARM64',
      meter: 'lambda-duration',
      unit: 'gb-seconds',
      unitDivisor: 1,
      dimensions: { architecture: 'arm64' },
      currency: 'USD',
      ratePerUnitDivisorUsd: '0.0000133334',
      effectiveInterval: {
        startUtc: '2026-01-01T00:00:00Z',
        endUtc: '2028-01-01T00:00:00Z',
      },
      source: 'synthetic-aws-reference-catalog',
      roundingMode: 'HALF_UP',
    },
  ],
});

export interface DeduplicationResult {
  readonly accepted: readonly LambdaUsageObservation[];
  readonly duplicateCount: number;
  readonly duplicateObservationIds: readonly string[];
  readonly supersededPartialObservationIds: readonly string[];
}

function observationContentFingerprint(obs: LambdaUsageObservation): string {
  return canonicalJson({
    accountAlias: obs.accountAlias,
    region: obs.region,
    service: obs.service,
    resourceId: obs.resourceId,
    interval: obs.interval,
    meter: obs.meter,
    unit: obs.unit,
    quantity: obs.quantity,
    dimensions: obs.dimensions,
  });
}

function bucketScopeKey(obs: LambdaUsageObservation): string {
  return `${obs.accountAlias}::${obs.region}::${obs.resourceId}::${obs.meter}::${obs.interval.startUtc}::${obs.interval.endUtc}`;
}

function sourceEventKey(obs: LambdaUsageObservation): string {
  return `${obs.source}::${obs.sourceEventId}::${obs.meter}`;
}

function assertNoOverlappingDifferingResolutions(
  observations: readonly LambdaUsageObservation[],
): void {
  const intervalsByScope = new Map<
    string,
    Map<
      string,
      {
        readonly startMs: number;
        readonly endMs: number;
        readonly startUtc: string;
        readonly endUtc: string;
      }
    >
  >();

  for (const obs of observations) {
    const scopeKey = `${obs.accountAlias}::${obs.region}::${obs.resourceId}::${obs.meter}`;
    let uniqueIntervals = intervalsByScope.get(scopeKey);
    if (!uniqueIntervals) {
      uniqueIntervals = new Map();
      intervalsByScope.set(scopeKey, uniqueIntervals);
    }
    const intervalKey = `${obs.interval.startUtc}::${obs.interval.endUtc}`;
    if (!uniqueIntervals.has(intervalKey)) {
      uniqueIntervals.set(intervalKey, {
        startMs: Date.parse(obs.interval.startUtc),
        endMs: Date.parse(obs.interval.endUtc),
        startUtc: obs.interval.startUtc,
        endUtc: obs.interval.endUtc,
      });
    }
  }

  for (const [scopeKey, uniqueIntervals] of intervalsByScope.entries()) {
    if (uniqueIntervals.size <= 1) {
      continue;
    }
    const sorted = [...uniqueIntervals.values()].sort(
      (a, b) => a.startMs - b.startMs || a.endMs - b.endMs,
    );
    for (let i = 0; i < sorted.length - 1; i += 1) {
      const current = sorted[i];
      const next = sorted[i + 1];
      if (current && next && current.endMs > next.startMs) {
        const currentSec = (current.endMs - current.startMs) / 1000;
        const nextSec = (next.endMs - next.startMs) / 1000;
        throw new ContractValidationError(
          'INVALID_CONTRACT',
          'LambdaUsageObservation',
          `Overlapping observation windows with mismatched boundaries or resolutions for ${scopeKey}: [${current.startUtc}, ${current.endUtc}) (${currentSec}s) overlaps [${next.startUtc}, ${next.endUtc}) (${nextSec}s)`,
          [
            {
              path: 'interval',
              message:
                'Overlapping windows of different resolutions or boundaries cannot be combined in one pricing batch',
            },
          ],
        );
      }
    }
  }
}

interface DedupeLookupMaps {
  readonly byId: Map<string, string>;
  readonly bySource: Map<string, string>;
  readonly byCwBucket: Map<string, string>;
}

function createDedupeLookupMaps(): DedupeLookupMaps {
  return {
    byId: new Map<string, string>(),
    bySource: new Map<string, string>(),
    byCwBucket: new Map<string, string>(),
  };
}

function checkAndRecordLookupMaps(
  maps: DedupeLookupMaps,
  obs: LambdaUsageObservation,
  fingerprint: string,
  srcKey: string,
  bKey: string,
  kindLabel: 'completed' | 'partial',
): void {
  const existingId = maps.byId.get(obs.observationId);
  if (existingId !== undefined && existingId !== fingerprint) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'LambdaUsageObservation',
      `Conflicting payload detected for duplicate observationId '${obs.observationId}'`,
      [{ path: 'observationId', message: 'Reused observationId with differing payload' }],
    );
  }
  const existingSource = maps.bySource.get(srcKey);
  if (existingSource !== undefined && existingSource !== fingerprint) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'LambdaUsageObservation',
      `Conflicting payload detected for duplicate sourceEventId '${obs.sourceEventId}'`,
      [{ path: 'sourceEventId', message: 'Reused sourceEventId with differing payload' }],
    );
  }
  if (obs.source === 'cloudwatch-sweep') {
    const existingBucket = maps.byCwBucket.get(bKey);
    if (existingBucket !== undefined && existingBucket !== fingerprint) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'LambdaUsageObservation',
        `Conflicting ${kindLabel} payload detected for CloudWatch bucket '${bKey}'`,
        [{ path: 'interval', message: `Conflicting ${kindLabel} values for the same scoped bucket` }],
      );
    }
    maps.byCwBucket.set(bKey, fingerprint);
  }
  maps.byId.set(obs.observationId, fingerprint);
  maps.bySource.set(srcKey, fingerprint);
}

export function deduplicateObservations(rawObservations: unknown): DeduplicationResult {
  const validated = parseLambdaObservations(rawObservations);
  assertNoOverlappingDifferingResolutions(validated);

  const completeMaps = createDedupeLookupMaps();
  const partialMaps = createDedupeLookupMaps();
  const completeBucketKeys = new Set<string>();

  for (const obs of validated) {
    const fingerprint = observationContentFingerprint(obs);
    const srcKey = sourceEventKey(obs);
    const bKey = bucketScopeKey(obs);

    if (obs.completeness !== 'partial') {
      checkAndRecordLookupMaps(completeMaps, obs, fingerprint, srcKey, bKey, 'completed');
      completeBucketKeys.add(bKey);
    } else {
      checkAndRecordLookupMaps(partialMaps, obs, fingerprint, srcKey, bKey, 'partial');
    }
  }

  const seenCompleteIds = new Set<string>();
  const seenCompleteSources = new Set<string>();
  const seenCompleteCwBuckets = new Set<string>();
  const seenPartialIds = new Set<string>();
  const seenPartialSources = new Set<string>();
  const seenPartialCwBuckets = new Set<string>();
  const accepted: LambdaUsageObservation[] = [];
  const duplicateObservationIds: string[] = [];
  const supersededPartialObservationIds: string[] = [];

  for (const obs of validated) {
    const srcKey = sourceEventKey(obs);
    const bKey = bucketScopeKey(obs);
    const isCwSweep = obs.source === 'cloudwatch-sweep';

    if (obs.completeness === 'partial') {
      if (
        completeMaps.byId.has(obs.observationId) ||
        completeMaps.bySource.has(srcKey) ||
        completeBucketKeys.has(bKey)
      ) {
        supersededPartialObservationIds.push(obs.observationId);
        continue;
      }
      if (
        seenPartialIds.has(obs.observationId) ||
        seenPartialSources.has(srcKey) ||
        (isCwSweep && seenPartialCwBuckets.has(bKey))
      ) {
        duplicateObservationIds.push(obs.observationId);
        continue;
      }
      seenPartialIds.add(obs.observationId);
      seenPartialSources.add(srcKey);
      if (isCwSweep) {
        seenPartialCwBuckets.add(bKey);
      }
      accepted.push(obs);
      continue;
    }

    if (
      seenCompleteIds.has(obs.observationId) ||
      seenCompleteSources.has(srcKey) ||
      (isCwSweep && seenCompleteCwBuckets.has(bKey))
    ) {
      duplicateObservationIds.push(obs.observationId);
      continue;
    }
    seenCompleteIds.add(obs.observationId);
    seenCompleteSources.add(srcKey);
    if (isCwSweep) {
      seenCompleteCwBuckets.add(bKey);
    }
    accepted.push(obs);
  }

  return {
    accepted,
    duplicateCount: duplicateObservationIds.length,
    duplicateObservationIds,
    supersededPartialObservationIds,
  };
}

export function collectCollectionCoverageIssues(
  collectionCoverage: TelemetryCoverage,
): string[] {
  const issues: string[] = [];
  if (collectionCoverage.queryStatus !== 'complete') {
    issues.push(`CloudWatch query status is '${collectionCoverage.queryStatus}'.`);
  }
  if (collectionCoverage.meterCoverageStatus !== 'complete') {
    issues.push(
      `Collector meter coverage status is '${collectionCoverage.meterCoverageStatus}'.`,
    );
  }
  if (collectionCoverage.partialMeterBuckets.length > 0) {
    issues.push(
      `Collector reported ${collectionCoverage.partialMeterBuckets.length} partial-meter bucket(s).`,
    );
  }
  if (collectionCoverage.incompleteBuckets.length > 0) {
    const statuses = [
      ...new Set(collectionCoverage.incompleteBuckets.map((b) => b.statusCode)),
    ].join(', ');
    issues.push(
      `Collector reported ${collectionCoverage.incompleteBuckets.length} incomplete bucket(s) (${statuses}).`,
    );
  }
  if (collectionCoverage.missingBuckets.length > 0) {
    issues.push(
      `Collector reported ${collectionCoverage.missingBuckets.length} missing bucket(s).`,
    );
  }
  if (collectionCoverage.completeBucketCount === 0) {
    issues.push('Collector reported 0 complete paired buckets.');
  }
  for (const reason of collectionCoverage.blockedReasons) {
    if (!issues.includes(reason)) {
      issues.push(reason);
    }
  }
  return issues;
}

export interface PricedObservationLine {
  readonly observation: LambdaUsageObservation;
  readonly rateId: string | null;
  readonly billableQuantity: RationalUsd;
  readonly billableUnit: 'requests' | 'gb-seconds';
  readonly costRational: RationalUsd;
  readonly costUsd: Money;
  readonly isIncomplete: boolean;
}

export interface PricingBatchResult {
  readonly priceVersion: string;
  readonly deduplication: DeduplicationResult;
  readonly lines: readonly PricedObservationLine[];
  readonly totalRequests: number;
  readonly totalGbSeconds: RationalUsd;
  readonly totalDurationMs: number;
  readonly requestCostRational: RationalUsd;
  readonly durationCostRational: RationalUsd;
  readonly totalCostRational: RationalUsd;
  readonly requestCostUsd: Money;
  readonly durationCostUsd: Money;
  readonly totalCostUsd: Money;
  readonly unpricedObservationIds: readonly string[];
  readonly unestablishedConfigObservationIds: readonly string[];
  readonly configEffectiveSinceUtc: string | null | undefined;
  readonly missingPrices: readonly string[];
  readonly coverageStatus: CoverageStatus;
  readonly meterCoverage: MeterCoverageSummary;
  readonly telemetryFreshness: Freshness;
}

export function computeBillableQuantity(obs: LambdaUsageObservation): {
  readonly quantity: RationalUsd;
  readonly unit: 'requests' | 'gb-seconds';
} {
  if (obs.meter === 'lambda-requests') {
    return {
      quantity: rationalFromNumber(obs.quantity),
      unit: 'requests',
    };
  }
  if (obs.unit === 'gb-seconds') {
    return {
      quantity: rationalFromNumber(obs.quantity),
      unit: 'gb-seconds',
    };
  }
  const memoryMb = obs.dimensions.allocatedMemoryMb;
  if (memoryMb === undefined) {
    throw new Error(`Missing allocatedMemoryMb for ms duration observation '${obs.observationId}'`);
  }
  const msRational = rationalFromNumber(obs.quantity);
  const gbRational = divRational(rationalFromNumber(memoryMb), rationalFromNumber(1024));
  const secRational = divRational(msRational, rationalFromNumber(1000));
  return {
    quantity: mulRational(secRational, gbRational),
    unit: 'gb-seconds',
  };
}

export function findEffectiveRate(
  catalog: PriceCatalog,
  obs: LambdaUsageObservation,
): PriceRate | null {
  const obsStart = Date.parse(obs.interval.startUtc);
  const obsEnd = Date.parse(obs.interval.endUtc);
  for (const rate of catalog.rates) {
    if (
      rate.service === obs.service &&
      rate.region === obs.region &&
      rate.meter === obs.meter &&
      rate.dimensions.architecture === obs.dimensions.architecture &&
      obsStart >= Date.parse(rate.effectiveInterval.startUtc) &&
      obsEnd <= Date.parse(rate.effectiveInterval.endUtc)
    ) {
      return rate;
    }
  }
  return null;
}

export function evaluateFreshness(
  observedAtUtc: string | null,
  evaluatedAtUtc: string,
  maxAgeSeconds: number,
): Freshness {
  if (observedAtUtc === null) {
    return {
      status: 'missing',
      observedAtUtc: null,
      evaluatedAtUtc,
      maxAgeSeconds,
      ageSeconds: null,
    };
  }
  const diffSeconds = Math.floor((Date.parse(evaluatedAtUtc) - Date.parse(observedAtUtc)) / 1000);
  if (diffSeconds < 0) {
    return {
      status: 'stale',
      observedAtUtc,
      evaluatedAtUtc,
      maxAgeSeconds,
      ageSeconds: 0,
    };
  }
  return {
    status: diffSeconds <= maxAgeSeconds ? 'fresh' : 'stale',
    observedAtUtc,
    evaluatedAtUtc,
    maxAgeSeconds,
    ageSeconds: diffSeconds,
  };
}

const REQUIRED_LAMBDA_METERS: readonly LambdaMeter[] = ['lambda-requests', 'lambda-duration'];

export function evaluateLambdaMeterCoverage(
  observations: readonly LambdaUsageObservation[],
): MeterCoverageSummary {
  const incompleteObservationIds: string[] = [];
  const bucketMeters = new Map<
    string,
    {
      readonly interval: LambdaUsageObservation['interval'];
      readonly meters: Set<LambdaMeter>;
    }
  >();
  const observedMetersSet = new Set<LambdaMeter>();

  for (const obs of observations) {
    if (obs.completeness === 'partial') {
      incompleteObservationIds.push(obs.observationId);
      continue;
    }
    observedMetersSet.add(obs.meter);
    const key = `${obs.accountAlias}::${obs.region}::${obs.resourceId}::${obs.interval.startUtc}::${obs.interval.endUtc}`;
    let entry = bucketMeters.get(key);
    if (!entry) {
      entry = { interval: obs.interval, meters: new Set<LambdaMeter>() };
      bucketMeters.set(key, entry);
    }
    entry.meters.add(obs.meter);
  }

  const partialBuckets: PartialMeterBucket[] = [];
  const sortedEntries = [...bucketMeters.values()].sort(
    (a, b) => Date.parse(a.interval.startUtc) - Date.parse(b.interval.startUtc),
  );
  for (const entry of sortedEntries) {
    const presentMeters = REQUIRED_LAMBDA_METERS.filter((m) => entry.meters.has(m));
    const missingMeters = REQUIRED_LAMBDA_METERS.filter((m) => !entry.meters.has(m));
    if (missingMeters.length > 0) {
      partialBuckets.push({
        interval: entry.interval,
        presentMeters,
        missingMeters,
        reason: `Bucket [${entry.interval.startUtc}, ${entry.interval.endUtc}) has ${presentMeters.join(', ')} but lacks ${missingMeters.join(', ')}.`,
      });
    }
  }

  const observedMeters = REQUIRED_LAMBDA_METERS.filter((m) => observedMetersSet.has(m));
  const missingMeters = REQUIRED_LAMBDA_METERS.filter((m) => !observedMetersSet.has(m));

  let status: MeterCoverageSummary['status'] = 'complete';
  if (observations.length === 0 || observedMeters.length === 0) {
    status = 'missing';
  } else if (
    partialBuckets.length > 0 ||
    incompleteObservationIds.length > 0 ||
    missingMeters.length > 0
  ) {
    status = 'partial';
  }

  return {
    status,
    requiredMeters: [...REQUIRED_LAMBDA_METERS],
    observedMeters,
    missingMeters,
    partialBuckets,
    incompleteObservationIds,
  };
}

export function buildConfigEffectiveTimeReasons(pricing: PricingBatchResult): string[] {
  if (pricing.unestablishedConfigObservationIds.length === 0) {
    return [];
  }
  const count = pricing.unestablishedConfigObservationIds.length;
  if (pricing.configEffectiveSinceUtc === null) {
    return [
      `Lambda configuration LastModified effective time is missing; historic meter pricing window cannot be established for ${count} observation(s).`,
    ];
  }
  return [
    `Lambda configuration effective time (${String(pricing.configEffectiveSinceUtc)}) falls after usage bucket start for ${count} observation(s); historic meter pricing is incomplete.`,
  ];
}

export function priceLambdaObservations(params: {
  readonly observations: unknown;
  readonly catalog?: unknown;
  readonly referenceUtc: string;
  readonly maxObservationAgeSeconds?: number;
  readonly configEffectiveSinceUtc?: string | null;
}): PricingBatchResult {
  const catalog = parsePriceCatalog(params.catalog ?? PRICE_CATALOG_V1);
  const deduplication = deduplicateObservations(params.observations);
  const maxAgeSeconds = params.maxObservationAgeSeconds ?? 900;
  const configEffectiveSinceUtc =
    params.configEffectiveSinceUtc === undefined || params.configEffectiveSinceUtc === null
      ? params.configEffectiveSinceUtc
      : parseWithBoundary(
          'configEffectiveSinceUtc',
          UtcTimestampSchema,
          params.configEffectiveSinceUtc,
        );
  const configEffectiveMs =
    typeof configEffectiveSinceUtc === 'string' ? Date.parse(configEffectiveSinceUtc) : null;
  const meterCoverage = evaluateLambdaMeterCoverage(deduplication.accepted);

  const lines: PricedObservationLine[] = [];
  const unpricedObservationIds: string[] = [];
  const unestablishedConfigObservationIds: string[] = [];
  const missingPriceSet = new Set<string>();

  let totalRequests = 0;
  let totalDurationMs = 0;
  let totalGbSeconds = ZERO_USD;
  let requestCostRational = ZERO_USD;
  let durationCostRational = ZERO_USD;
  let latestObservationEndUtc: string | null = null;
  let completeObservationCount = 0;

  for (const obs of deduplication.accepted) {
    const billable = computeBillableQuantity(obs);
    const isIncomplete = obs.completeness === 'partial';

    if (isIncomplete) {
      lines.push({
        observation: obs,
        rateId: null,
        billableQuantity: billable.quantity,
        billableUnit: billable.unit,
        costRational: ZERO_USD,
        costUsd: toMoney(ZERO_USD),
        isIncomplete: true,
      });
      continue;
    }

    completeObservationCount += 1;
    if (
      latestObservationEndUtc === null ||
      Date.parse(obs.interval.endUtc) > Date.parse(latestObservationEndUtc)
    ) {
      latestObservationEndUtc = obs.interval.endUtc;
    }

    const configUnestablished =
      configEffectiveSinceUtc !== undefined &&
      (configEffectiveMs === null || Date.parse(obs.interval.startUtc) < configEffectiveMs);

    if (configUnestablished) {
      unestablishedConfigObservationIds.push(obs.observationId);
      unpricedObservationIds.push(obs.observationId);
      lines.push({
        observation: obs,
        rateId: null,
        billableQuantity: billable.quantity,
        billableUnit: billable.unit,
        costRational: ZERO_USD,
        costUsd: toMoney(ZERO_USD),
        isIncomplete: false,
      });
      continue;
    }

    if (obs.meter === 'lambda-requests') {
      totalRequests += obs.quantity;
    } else {
      totalGbSeconds = addRational(totalGbSeconds, billable.quantity);
      if (obs.unit === 'ms') {
        totalDurationMs += obs.quantity;
      }
    }

    const rate = findEffectiveRate(catalog, obs);
    if (rate === null) {
      unpricedObservationIds.push(obs.observationId);
      missingPriceSet.add(
        `${obs.region}:${obs.service}:${obs.meter}:${obs.dimensions.architecture}`,
      );
      lines.push({
        observation: obs,
        rateId: null,
        billableQuantity: billable.quantity,
        billableUnit: billable.unit,
        costRational: ZERO_USD,
        costUsd: toMoney(ZERO_USD),
        isIncomplete: false,
      });
      continue;
    }

    const rateRational = rationalFromDecimal(rate.ratePerUnitDivisorUsd);
    const divisorRational = rationalFromNumber(rate.unitDivisor);
    const lineCost = divRational(mulRational(billable.quantity, rateRational), divisorRational);

    if (obs.meter === 'lambda-requests') {
      requestCostRational = addRational(requestCostRational, lineCost);
    } else {
      durationCostRational = addRational(durationCostRational, lineCost);
    }

    lines.push({
      observation: obs,
      rateId: rate.rateId,
      billableQuantity: billable.quantity,
      billableUnit: billable.unit,
      costRational: lineCost,
      costUsd: toMoney(lineCost),
      isIncomplete: false,
    });
  }

  const totalCostRational = addRational(requestCostRational, durationCostRational);
  const missingPrices = [...missingPriceSet].sort();

  let coverageStatus: CoverageStatus = 'complete';
  if (completeObservationCount === 0) {
    coverageStatus = 'unknown';
  } else if (unpricedObservationIds.length === completeObservationCount) {
    coverageStatus = 'unknown';
  } else if (
    unpricedObservationIds.length > 0 ||
    meterCoverage.incompleteObservationIds.length > 0
  ) {
    coverageStatus = 'partial';
  }

  const telemetryFreshness = evaluateFreshness(
    latestObservationEndUtc,
    params.referenceUtc,
    maxAgeSeconds,
  );

  return {
    priceVersion: catalog.priceVersion,
    deduplication,
    lines,
    totalRequests,
    totalGbSeconds,
    totalDurationMs,
    requestCostRational,
    durationCostRational,
    totalCostRational,
    requestCostUsd: toMoney(requestCostRational),
    durationCostUsd: toMoney(durationCostRational),
    totalCostUsd: toMoney(totalCostRational),
    unpricedObservationIds,
    unestablishedConfigObservationIds,
    configEffectiveSinceUtc,
    missingPrices,
    coverageStatus,
    meterCoverage,
    telemetryFreshness,
  };
}
