import {
  ContractValidationError,
  SCHEMA_VERSION_V1,
  canonicalJson,
  parseLambdaObservations,
  parsePriceCatalog,
  type CoverageStatus,
  type Freshness,
  type LambdaUsageObservation,
  type Money,
  type PriceCatalog,
  type PriceRate,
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

export function deduplicateObservations(rawObservations: unknown): DeduplicationResult {
  const validated = parseLambdaObservations(rawObservations);
  const byObservationId = new Map<string, string>();
  const bySourceEventKey = new Map<string, string>();
  const accepted: LambdaUsageObservation[] = [];
  const duplicateObservationIds: string[] = [];

  for (const obs of validated) {
    const fingerprint = observationContentFingerprint(obs);
    const existingById = byObservationId.get(obs.observationId);
    if (existingById !== undefined) {
      if (existingById !== fingerprint) {
        throw new ContractValidationError(
          'INVALID_CONTRACT',
          'LambdaUsageObservation',
          `Conflicting payload detected for duplicate observationId '${obs.observationId}'`,
          [{ path: 'observationId', message: 'Reused observationId with differing payload' }],
        );
      }
      duplicateObservationIds.push(obs.observationId);
      continue;
    }

    const sourceKey = `${obs.source}::${obs.sourceEventId}::${obs.meter}`;
    const existingBySource = bySourceEventKey.get(sourceKey);
    if (existingBySource !== undefined) {
      if (existingBySource !== fingerprint) {
        throw new ContractValidationError(
          'INVALID_CONTRACT',
          'LambdaUsageObservation',
          `Conflicting payload detected for duplicate sourceEventId '${obs.sourceEventId}'`,
          [{ path: 'sourceEventId', message: 'Reused sourceEventId with differing payload' }],
        );
      }
      duplicateObservationIds.push(obs.observationId);
      continue;
    }

    byObservationId.set(obs.observationId, fingerprint);
    bySourceEventKey.set(sourceKey, fingerprint);
    accepted.push(obs);
  }

  return {
    accepted,
    duplicateCount: duplicateObservationIds.length,
    duplicateObservationIds,
  };
}

export interface PricedObservationLine {
  readonly observation: LambdaUsageObservation;
  readonly rateId: string | null;
  readonly billableQuantity: RationalUsd;
  readonly billableUnit: 'requests' | 'gb-seconds';
  readonly costRational: RationalUsd;
  readonly costUsd: Money;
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
  readonly missingPrices: readonly string[];
  readonly coverageStatus: CoverageStatus;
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

export function priceLambdaObservations(params: {
  readonly observations: unknown;
  readonly catalog?: unknown;
  readonly referenceUtc: string;
  readonly maxObservationAgeSeconds?: number;
}): PricingBatchResult {
  const catalog = parsePriceCatalog(params.catalog ?? PRICE_CATALOG_V1);
  const deduplication = deduplicateObservations(params.observations);
  const maxAgeSeconds = params.maxObservationAgeSeconds ?? 900;

  const lines: PricedObservationLine[] = [];
  const unpricedObservationIds: string[] = [];
  const missingPriceSet = new Set<string>();

  let totalRequests = 0;
  let totalDurationMs = 0;
  let totalGbSeconds = ZERO_USD;
  let requestCostRational = ZERO_USD;
  let durationCostRational = ZERO_USD;
  let latestObservationEndUtc: string | null = null;

  for (const obs of deduplication.accepted) {
    if (
      latestObservationEndUtc === null ||
      Date.parse(obs.interval.endUtc) > Date.parse(latestObservationEndUtc)
    ) {
      latestObservationEndUtc = obs.interval.endUtc;
    }

    const billable = computeBillableQuantity(obs);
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
    });
  }

  const totalCostRational = addRational(requestCostRational, durationCostRational);
  const missingPrices = [...missingPriceSet].sort();

  let coverageStatus: CoverageStatus = 'complete';
  if (deduplication.accepted.length === 0) {
    coverageStatus = 'unknown';
  } else if (unpricedObservationIds.length === deduplication.accepted.length) {
    coverageStatus = 'unknown';
  } else if (unpricedObservationIds.length > 0) {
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
    missingPrices,
    coverageStatus,
    telemetryFreshness,
  };
}
