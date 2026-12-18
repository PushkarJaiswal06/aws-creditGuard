import { createHash } from 'node:crypto';
import {
  ContractValidationError,
  SCHEMA_VERSION_V1,
  UtcTimestampSchema,
  canonicalJson,
  canonicalizeProposalForDigest,
  parseEvidence,
  parseIncident,
  parsePriceCatalog,
  parseProposal,
  parseTelemetryCoverage,
  parseWithBoundary,
  parseWorkloadIntent,
  type BaselineComparison,
  type Evidence,
  type Freshness,
  type Incident,
  type IncidentStatus,
  type LambdaMeter,
  type LambdaUsageObservation,
  type MeterCoverageSummary,
  type Proposal,
  type TelemetryCoverage,
  type UtcInterval,
  type WaitingWorkImpact,
  type WorkloadIntent,
} from '@credit-guard/contracts';
import {
  ZERO_USD,
  addRational,
  compareRational,
  divRational,
  formatExactDecimal,
  maxRational,
  minRational,
  mulRational,
  rationalFromDecimal,
  rationalFromNumber,
  subRational,
  toMoney,
  type RationalUsd,
} from './money.js';
import {
  buildConfigEffectiveTimeReasons,
  collectCollectionCoverageIssues,
  evaluateFreshness,
  findEffectiveRate,
  priceLambdaObservations,
  type PricingBatchResult,
} from './prices.js';

export const DETECTOR_VERSION_V1 = 'lambda-spike-detector-v1.0.0';
export const DEFAULT_POLICY_VERSION = 'cedar-v1.0.0-ask-default';

export function defaultSha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function deterministicId(prefix: string, payload: unknown, sha256: (s: string) => string): string {
  const digest = sha256(canonicalJson(payload));
  return `${prefix}-${digest.slice(0, 16)}`;
}

function mergeIntervalsDurationMs(intervals: readonly UtcInterval[]): number {
  if (intervals.length === 0) {
    return 0;
  }
  const sorted = intervals
    .map((interval) => ({
      start: Date.parse(interval.startUtc),
      end: Date.parse(interval.endUtc),
    }))
    .sort((a, b) => a.start - b.start);

  const first = sorted[0];
  if (!first) {
    return 0;
  }

  let totalMs = 0;
  let currentStart = first.start;
  let currentEnd = first.end;

  for (let i = 1; i < sorted.length; i += 1) {
    const next = sorted[i];
    if (!next) {
      continue;
    }
    if (next.start <= currentEnd) {
      if (next.end > currentEnd) {
        currentEnd = next.end;
      }
    } else {
      totalMs += currentEnd - currentStart;
      currentStart = next.start;
      currentEnd = next.end;
    }
  }
  totalMs += currentEnd - currentStart;
  return totalMs;
}

function intervalsOverlap(a: UtcInterval, b: UtcInterval): boolean {
  return Date.parse(a.startUtc) < Date.parse(b.endUtc) && Date.parse(b.startUtc) < Date.parse(a.endUtc);
}

function instantInInterval(instantUtc: string, interval: UtcInterval): boolean {
  const t = Date.parse(instantUtc);
  return t >= Date.parse(interval.startUtc) && t < Date.parse(interval.endUtc);
}

function buildWaitingWorkImpact(
  intent: WorkloadIntent,
  avgDurationMs: number,
): WaitingWorkImpact {
  const cap = intent.proposedCapConcurrency;
  if (intent.queueSnapshot === null) {
    return {
      triggerType: intent.triggerType,
      queueName: null,
      queuedItems: null,
      oldestItemAgeSeconds: null,
      arrivalRatePerMinute: null,
      cappedThroughputPerMinute: null,
      backlogTrend: 'not-applicable',
      estimatedDrainMinutesForCurrentBacklog: null,
      throttlingRisk: cap === 0 ? 'complete-throttle' : 'moderate',
      recoveryWarning:
        cap === 0
          ? 'Setting concurrency to 0 throttles all new invocations; synchronous callers receive errors and dropped requests cannot be replayed.'
          : `Capping concurrency to ${cap} throttles bursts above ${cap} concurrent executions; callers may retry or fail.`,
    };
  }

  const queue = intent.queueSnapshot;
  const effectiveDurationMs = avgDurationMs > 0 ? avgDurationMs : 1000;
  const cappedThroughputPerMinute =
    cap === 0 ? 0 : Math.round(((cap * 60_000) / effectiveDurationMs) * 100) / 100;

  if (cap === 0) {
    return {
      triggerType: intent.triggerType,
      queueName: queue.queueName,
      queuedItems: queue.queuedItems,
      oldestItemAgeSeconds: queue.oldestItemAgeSeconds,
      arrivalRatePerMinute: queue.arrivalRatePerMinute,
      cappedThroughputPerMinute: 0,
      backlogTrend: 'halted',
      estimatedDrainMinutesForCurrentBacklog: null,
      throttlingRisk: 'complete-throttle',
      recoveryWarning: `Capping concurrency to 0 halts processing for ${queue.queuedItems} queued clips (oldest ${queue.oldestItemAgeSeconds}s). Clips accumulate in ${queue.queueName} until DLQ or retention expiry.`,
    };
  }

  if (queue.arrivalRatePerMinute > cappedThroughputPerMinute) {
    return {
      triggerType: intent.triggerType,
      queueName: queue.queueName,
      queuedItems: queue.queuedItems,
      oldestItemAgeSeconds: queue.oldestItemAgeSeconds,
      arrivalRatePerMinute: queue.arrivalRatePerMinute,
      cappedThroughputPerMinute,
      backlogTrend: 'growing',
      estimatedDrainMinutesForCurrentBacklog: null,
      throttlingRisk: 'high',
      recoveryWarning: `Capping concurrency to ${cap} limits throughput to ~${cappedThroughputPerMinute} clips/min while arrivals are ${queue.arrivalRatePerMinute}/min. ${queue.queuedItems} waiting clips (oldest ${queue.oldestItemAgeSeconds}s) will continue aging unless the upstream trigger stops.`,
    };
  }

  const netDrainPerMinute = cappedThroughputPerMinute - queue.arrivalRatePerMinute;
  const drainMinutes =
    netDrainPerMinute > 0
      ? Math.round((queue.queuedItems / netDrainPerMinute) * 10) / 10
      : null;

  return {
    triggerType: intent.triggerType,
    queueName: queue.queueName,
    queuedItems: queue.queuedItems,
    oldestItemAgeSeconds: queue.oldestItemAgeSeconds,
    arrivalRatePerMinute: queue.arrivalRatePerMinute,
    cappedThroughputPerMinute,
    backlogTrend: 'draining',
    estimatedDrainMinutesForCurrentBacklog: drainMinutes,
    throttlingRisk: 'moderate',
    recoveryWarning: `Capping concurrency to ${cap} slows processing to ~${cappedThroughputPerMinute} clips/min; existing ${queue.queuedItems} waiting clips require ~${drainMinutes ?? 'unknown'} min to drain while retries may occur.`,
  };
}

function estimateCappedHourlyCostRational(params: {
  readonly observations: readonly LambdaUsageObservation[];
  readonly pricing: PricingBatchResult;
  readonly catalogInput: unknown;
  readonly capConcurrency: number;
  readonly observedHourlyCostRational: RationalUsd;
  readonly avgDurationMs: number;
}): RationalUsd {
  if (params.capConcurrency === 0) {
    return ZERO_USD;
  }
  if (params.observations.length === 0) {
    return params.observedHourlyCostRational;
  }
  const catalog = parsePriceCatalog(params.catalogInput);
  const sampleObs = params.observations[0];
  if (!sampleObs) {
    return params.observedHourlyCostRational;
  }

  const architecture = sampleObs.dimensions.architecture;
  const durationObs = params.observations.find((o) => o.meter === 'lambda-duration');
  const memoryMb = durationObs?.dimensions.allocatedMemoryMb ?? 1024;
  const effectiveDurationMs = params.avgDurationMs > 0 ? params.avgDurationMs : 1000;

  const syntheticReqObs: LambdaUsageObservation = {
    ...sampleObs,
    meter: 'lambda-requests',
    unit: 'requests',
    quantity: Math.floor((params.capConcurrency * 3_600_000) / effectiveDurationMs),
    dimensions: { architecture },
  };
  const syntheticDurObs: LambdaUsageObservation = {
    ...(durationObs ?? sampleObs),
    meter: 'lambda-duration',
    unit: 'ms',
    quantity: params.capConcurrency * 3_600_000,
    dimensions: { architecture, allocatedMemoryMb: memoryMb },
  };

  const reqRate = findEffectiveRate(catalog, syntheticReqObs);
  const durRate = findEffectiveRate(catalog, syntheticDurObs);
  if (reqRate === null || durRate === null) {
    return params.observedHourlyCostRational;
  }

  const maxReqHourlyCost = divRational(
    mulRational(
      rationalFromNumber(syntheticReqObs.quantity),
      rationalFromDecimal(reqRate.ratePerUnitDivisorUsd),
    ),
    rationalFromNumber(reqRate.unitDivisor),
  );

  const gbSecondsPerHour = mulRational(
    rationalFromNumber(params.capConcurrency * 3600),
    divRational(rationalFromNumber(memoryMb), rationalFromNumber(1024)),
  );
  const maxDurHourlyCost = divRational(
    mulRational(gbSecondsPerHour, rationalFromDecimal(durRate.ratePerUnitDivisorUsd)),
    rationalFromNumber(durRate.unitDivisor),
  );

  const maxCappedHourlyCost = addRational(maxReqHourlyCost, maxDurHourlyCost);
  return minRational(params.observedHourlyCostRational, maxCappedHourlyCost);
}

export interface SpikeEvaluationResult {
  readonly incident: Incident;
  readonly evidence: readonly Evidence[];
  readonly proposal: Proposal | null;
  readonly pricing: PricingBatchResult;
  readonly observedHourlyCostRational: RationalUsd;
  readonly cappedHourlyCostRational: RationalUsd | null;
}

export interface EvaluateSpikeParams {
  readonly observations: unknown;
  readonly intent: unknown;
  readonly catalog: unknown;
  readonly referenceUtc: string;
  readonly collectionCoverage?: unknown;
  readonly additionalEvidence?: readonly unknown[];
  readonly configEffectiveSinceUtc?: string | null;
  readonly horizonHours?: number;
  readonly maxObservationAgeSeconds?: number;
  readonly policyVersion?: string;
  readonly proposalTtlSeconds?: number;
  readonly detectorVersion?: string;
  readonly dryRun?: boolean;
  readonly sha256?: (input: string) => string;
}

export function evaluateLambdaSpikeScenario(params: EvaluateSpikeParams): SpikeEvaluationResult {
  const referenceUtc = parseWithBoundary('referenceUtc', UtcTimestampSchema, params.referenceUtc);
  const intent = parseWorkloadIntent(params.intent);
  const catalog = parsePriceCatalog(params.catalog);
  const horizonHours = params.horizonHours ?? 12;
  if (!Number.isFinite(horizonHours) || horizonHours <= 0) {
    throw new Error('horizonHours must be a finite positive number');
  }
  const maxObservationAgeSeconds = params.maxObservationAgeSeconds ?? 900;
  const policyVersion = params.policyVersion ?? DEFAULT_POLICY_VERSION;
  const proposalTtlSeconds = params.proposalTtlSeconds ?? 1800;
  const detectorVersion = params.detectorVersion ?? DETECTOR_VERSION_V1;
  const sha256 = params.sha256 ?? defaultSha256Hex;

  const collectionCoverage: TelemetryCoverage | null =
    params.collectionCoverage !== undefined
      ? parseTelemetryCoverage(params.collectionCoverage)
      : null;

  if (
    collectionCoverage !== null &&
    (collectionCoverage.accountAlias !== intent.accountAlias ||
      collectionCoverage.region !== intent.region ||
      collectionCoverage.resourceId !== intent.resourceId)
  ) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ScopeMismatch',
      `TelemetryCoverage scope (${collectionCoverage.accountAlias}/${collectionCoverage.region}/${collectionCoverage.resourceId}) does not match WorkloadIntent (${intent.accountAlias}/${intent.region}/${intent.resourceId})`,
      [{ path: 'collectionCoverage.resourceId', message: 'TelemetryCoverage scope must match workload intent scope' }],
    );
  }

  const parsedAdditionalEvidence: Evidence[] = (params.additionalEvidence ?? []).map((ev) => {
    const parsed = parseEvidence(ev);
    if (
      parsed.accountAlias !== intent.accountAlias ||
      parsed.region !== intent.region ||
      parsed.resourceId !== intent.resourceId
    ) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'ScopeMismatch',
        `Evidence '${parsed.evidenceId}' scope does not match WorkloadIntent`,
        [{ path: 'additionalEvidence', message: 'Evidence scope must match workload intent scope' }],
      );
    }
    return parsed;
  });

  const effectiveConfigSinceUtc =
    params.configEffectiveSinceUtc !== undefined
      ? params.configEffectiveSinceUtc
      : intent.currentConfig.lastModifiedUtc;

  const pricing = priceLambdaObservations({
    observations: params.observations,
    catalog,
    referenceUtc,
    maxObservationAgeSeconds,
    configEffectiveSinceUtc: effectiveConfigSinceUtc,
  });

  for (const obs of pricing.deduplication.accepted) {
    if (
      obs.accountAlias !== intent.accountAlias ||
      obs.region !== intent.region ||
      obs.resourceId !== intent.resourceId
    ) {
      throw new ContractValidationError(
        'INVALID_CONTRACT',
        'ScopeMismatch',
        `Observation '${obs.observationId}' scope (${obs.accountAlias}/${obs.region}/${obs.resourceId}) does not match WorkloadIntent (${intent.accountAlias}/${intent.region}/${intent.resourceId})`,
        [{ path: 'resourceId', message: 'Observation scope must match workload intent scope' }],
      );
    }
  }

  const accepted = pricing.deduplication.accepted;
  const partialBucketKeys = new Set(
    pricing.meterCoverage.partialBuckets.map(
      (b) => `${b.interval.startUtc}::${b.interval.endUtc}`,
    ),
  );
  const unestablishedConfigSet = new Set(pricing.unestablishedConfigObservationIds);
  const completeLines = pricing.lines.filter(
    (line) =>
      !line.isIncomplete &&
      !unestablishedConfigSet.has(line.observation.observationId) &&
      !partialBucketKeys.has(
        `${line.observation.interval.startUtc}::${line.observation.interval.endUtc}`,
      ),
  );
  const completeAccepted = completeLines.map((line) => line.observation);

  let completeTotalCostRational = ZERO_USD;
  let completeTotalRequests = 0;
  let completeTotalDurationMs = 0;
  for (const line of completeLines) {
    completeTotalCostRational = addRational(completeTotalCostRational, line.costRational);
    if (line.observation.meter === 'lambda-requests') {
      completeTotalRequests += line.observation.quantity;
    } else if (line.observation.unit === 'ms') {
      completeTotalDurationMs += line.observation.quantity;
    }
  }

  const intervalList = completeAccepted.map((o) => o.interval);
  const unionDurationMs = mergeIntervalsDurationMs(intervalList);

  const firstObservedUtc =
    accepted.length > 0
      ? accepted
          .map((o) => o.interval.startUtc)
          .sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? referenceUtc
      : referenceUtc;
  const lastObservedUtc =
    accepted.length > 0
      ? accepted
          .map((o) => o.interval.endUtc)
          .sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? referenceUtc
      : referenceUtc;

  const observedHoursRational: RationalUsd =
    unionDurationMs > 0
      ? { num: BigInt(unionDurationMs), den: 3_600_000n }
      : { num: 1n, den: 1n };

  const observedHourlyCostRational =
    unionDurationMs > 0
      ? divRational(completeTotalCostRational, observedHoursRational)
      : ZERO_USD;

  const baselineHourlyCostRational = rationalFromDecimal(intent.baseline.expectedHourlyCostUsd);
  const hourlyIncreaseRational = maxRational(
    ZERO_USD,
    subRational(observedHourlyCostRational, baselineHourlyCostRational),
  );
  const projectedHorizonGrossRational = mulRational(
    observedHourlyCostRational,
    rationalFromNumber(horizonHours),
  );

  const observedRequestsPerHour =
    unionDurationMs > 0
      ? Math.round((completeTotalRequests / (unionDurationMs / 3_600_000)) * 100) / 100
      : 0;

  const requestMultiplierRational =
    intent.baseline.expectedRequestsPerHour > 0
      ? divRational(
          rationalFromNumber(observedRequestsPerHour),
          rationalFromNumber(intent.baseline.expectedRequestsPerHour),
        )
      : observedRequestsPerHour > 0
        ? rationalFromNumber(999)
        : ZERO_USD;

  const exceedsSpikeThreshold =
    completeAccepted.length > 0 &&
    compareRational(
      requestMultiplierRational,
      rationalFromNumber(intent.impactThreshold.minSpikeMultiplier),
    ) >= 0 &&
    compareRational(
      hourlyIncreaseRational,
      rationalFromDecimal(intent.impactThreshold.minHourlyIncreaseUsd),
    ) >= 0 &&
    compareRational(
      projectedHorizonGrossRational,
      rationalFromDecimal(intent.impactThreshold.minHorizonImpactUsd),
    ) >= 0;

  const baselineComparison: BaselineComparison = {
    observedDurationHours: formatExactDecimal(unionDurationMs > 0 ? observedHoursRational : ZERO_USD),
    observedRequestsPerHour,
    baselineRequestsPerHour: intent.baseline.expectedRequestsPerHour,
    requestMultiplier: formatExactDecimal(requestMultiplierRational),
    observedHourlyCostUsd: toMoney(observedHourlyCostRational),
    baselineHourlyCostUsd: toMoney(baselineHourlyCostRational),
    hourlyIncreaseUsd: toMoney(hourlyIncreaseRational),
    projectedHorizonGrossCostUsd: toMoney(projectedHorizonGrossRational),
    exceedsSpikeThreshold,
  };

  // Build immutable Evidence v1 items inside the incident scope
  const evidenceItems: Evidence[] = [...parsedAdditionalEvidence];
  const observationWindow: UtcInterval | null =
    accepted.length > 0 && Date.parse(firstObservedUtc) < Date.parse(lastObservedUtc)
      ? { startUtc: firstObservedUtc, endUtc: lastObservedUtc }
      : null;

  const collectionIssues =
    collectionCoverage !== null ? collectCollectionCoverageIssues(collectionCoverage) : [];

  const effectiveMeterCoverage: MeterCoverageSummary =
    collectionCoverage !== null
      ? {
          status:
            pricing.meterCoverage.status !== 'complete'
              ? pricing.meterCoverage.status
              : collectionCoverage.meterCoverageStatus,
          requiredMeters: collectionCoverage.requiredMeters,
          observedMeters: collectionCoverage.observedMeters,
          missingMeters: [
            ...new Set<LambdaMeter>([
              ...pricing.meterCoverage.missingMeters,
              ...collectionCoverage.missingMeters,
            ]),
          ],
          partialBuckets:
            pricing.meterCoverage.partialBuckets.length >=
            collectionCoverage.partialMeterBuckets.length
              ? pricing.meterCoverage.partialBuckets
              : collectionCoverage.partialMeterBuckets,
          incompleteObservationIds: pricing.meterCoverage.incompleteObservationIds,
        }
      : pricing.meterCoverage;

  evidenceItems.push(
    parseEvidence({
      schemaVersion: SCHEMA_VERSION_V1,
      evidenceId: deterministicId(
        'evd-usage',
        {
          resourceId: intent.resourceId,
          obsIds: accepted.map((o) => o.observationId).sort(),
          totalRequests: pricing.totalRequests,
          totalDurationMs: pricing.totalDurationMs,
        },
        sha256,
      ),
      accountAlias: intent.accountAlias,
      region: intent.region,
      resourceId: intent.resourceId,
      kind: 'lambda-usage',
      sourceObservationIds: accepted.map((o) => o.observationId),
      summary: `Observed ${pricing.totalRequests} Lambda requests and ${formatExactDecimal(pricing.totalGbSeconds)} GB-s (${pricing.deduplication.duplicateCount} duplicate retries deduplicated)`,
      measuredValue: `${pricing.totalRequests} requests / ${pricing.totalCostUsd.displayUsd} USD`,
      unit: 'requests+USD',
      window: observationWindow,
      freshness: pricing.telemetryFreshness,
      redactionLevel: 'sanitized',
    }),
  );

  const pricingFreshness: Freshness = {
    status: pricing.coverageStatus === 'complete' ? 'fresh' : 'missing',
    observedAtUtc: catalog.publishedAtUtc,
    evaluatedAtUtc: referenceUtc,
    maxAgeSeconds: 31_536_000,
    ageSeconds: Math.max(
      0,
      Math.floor((Date.parse(referenceUtc) - Date.parse(catalog.publishedAtUtc)) / 1000),
    ),
  };

  const configTimeReasons = buildConfigEffectiveTimeReasons(pricing);
  const priceEvidenceSummary =
    pricing.coverageStatus === 'complete'
      ? `All usage priced via catalog ${catalog.priceVersion}`
      : [
          pricing.missingPrices.length > 0
            ? `Missing regional/architecture rates: ${pricing.missingPrices.join(', ')}`
            : '',
          ...configTimeReasons,
        ]
          .filter((part) => part.length > 0)
          .join(' ') || `Price coverage is ${pricing.coverageStatus}`;

  evidenceItems.push(
    parseEvidence({
      schemaVersion: SCHEMA_VERSION_V1,
      evidenceId: deterministicId(
        'evd-price',
        {
          priceVersion: catalog.priceVersion,
          region: intent.region,
          missingPrices: pricing.missingPrices,
          unestablishedConfigObservationIds: pricing.unestablishedConfigObservationIds,
        },
        sha256,
      ),
      accountAlias: intent.accountAlias,
      region: intent.region,
      resourceId: intent.resourceId,
      kind: 'pricing-catalog',
      sourceObservationIds: [],
      summary: priceEvidenceSummary,
      measuredValue: pricing.coverageStatus,
      unit: 'coverage-status',
      window: null,
      freshness: pricingFreshness,
      redactionLevel: 'sanitized',
    }),
  );

  const configFreshness = evaluateFreshness(
    intent.currentConfig.observedAtUtc,
    referenceUtc,
    intent.currentConfig.maxAgeSeconds,
  );

  evidenceItems.push(
    parseEvidence({
      schemaVersion: SCHEMA_VERSION_V1,
      evidenceId: deterministicId(
        'evd-config',
        {
          resourceId: intent.resourceId,
          config: intent.currentConfig,
        },
        sha256,
      ),
      accountAlias: intent.accountAlias,
      region: intent.region,
      resourceId: intent.resourceId,
      kind: 'lambda-config',
      sourceObservationIds: [],
      summary: `Trigger=${intent.triggerType}, reservedConcurrency=${String(intent.currentConfig.reservedConcurrentExecutions)}, observedAt=${intent.currentConfig.observedAtUtc}, effectiveSince=${String(effectiveConfigSinceUtc ?? 'unspecified')}`,
      measuredValue: String(intent.currentConfig.reservedConcurrentExecutions ?? 'unreserved'),
      unit: 'concurrent-executions',
      window: null,
      freshness: configFreshness,
      redactionLevel: 'sanitized',
    }),
  );

  const intentFreshness: Freshness = {
    status: 'fresh',
    observedAtUtc: intent.updatedAtUtc,
    evaluatedAtUtc: referenceUtc,
    maxAgeSeconds: 31_536_000,
    ageSeconds: Math.max(
      0,
      Math.floor((Date.parse(referenceUtc) - Date.parse(intent.updatedAtUtc)) / 1000),
    ),
  };

  evidenceItems.push(
    parseEvidence({
      schemaVersion: SCHEMA_VERSION_V1,
      evidenceId: deterministicId(
        'evd-intent',
        {
          resourceId: intent.resourceId,
          revision: intent.intentRevision,
          protectionStatus: intent.protectionStatus,
          protectedWindows: intent.protectedWindows,
        },
        sha256,
      ),
      accountAlias: intent.accountAlias,
      region: intent.region,
      resourceId: intent.resourceId,
      kind: 'workload-intent',
      sourceObservationIds: [],
      summary: `Protection=${intent.protectionStatus}, optedInActions=${intent.optedInActions.join(',') || 'none'}`,
      measuredValue: intent.protectionStatus,
      unit: 'protection-status',
      window: null,
      freshness: intentFreshness,
      redactionLevel: 'sanitized',
    }),
  );

  let queueFreshness: Freshness | null = null;
  if (intent.queueSnapshot !== null) {
    queueFreshness = evaluateFreshness(
      intent.queueSnapshot.observedAtUtc,
      referenceUtc,
      intent.queueSnapshot.maxAgeSeconds,
    );
    evidenceItems.push(
      parseEvidence({
        schemaVersion: SCHEMA_VERSION_V1,
        evidenceId: deterministicId(
          'evd-queue',
          {
            resourceId: intent.resourceId,
            queueSnapshot: intent.queueSnapshot,
          },
          sha256,
        ),
        accountAlias: intent.accountAlias,
        region: intent.region,
        resourceId: intent.resourceId,
        kind: 'queue-health',
        sourceObservationIds: [],
        summary: `Queue ${intent.queueSnapshot.queueName}: ${intent.queueSnapshot.queuedItems} clips queued, oldest ${intent.queueSnapshot.oldestItemAgeSeconds}s`,
        measuredValue: `${intent.queueSnapshot.queuedItems}`,
        unit: 'queued-messages',
        window: null,
        freshness: queueFreshness,
        redactionLevel: 'sanitized',
      }),
    );
  } else if (intent.triggerType === 'sqs') {
    queueFreshness = evaluateFreshness(null, referenceUtc, 300);
    evidenceItems.push(
      parseEvidence({
        schemaVersion: SCHEMA_VERSION_V1,
        evidenceId: deterministicId(
          'evd-queue-missing',
          { resourceId: intent.resourceId, triggerType: intent.triggerType },
          sha256,
        ),
        accountAlias: intent.accountAlias,
        region: intent.region,
        resourceId: intent.resourceId,
        kind: 'queue-health',
        sourceObservationIds: [],
        summary: 'SQS trigger declared but queue depth/age telemetry is missing',
        measuredValue: 'missing',
        unit: 'queued-messages',
        window: null,
        freshness: queueFreshness,
        redactionLevel: 'sanitized',
      }),
    );
  }

  const avgDurationMs =
    completeTotalRequests > 0 && completeTotalDurationMs > 0
      ? completeTotalDurationMs / completeTotalRequests
      : 1000;
  const waitingWorkImpact = buildWaitingWorkImpact(intent, avgDurationMs);

  // Protection / Planned / Threshold / Evidence checks
  const isProtectedStatus =
    intent.protectionStatus === 'protected' ||
    intent.protectionStatus === 'guard-infrastructure';

  const inProtectedWindow = intent.protectedWindows.some(
    (w) =>
      instantInInterval(referenceUtc, w) ||
      (observationWindow !== null && intervalsOverlap(observationWindow, w)),
  );

  const inPlannedWindow = intent.plannedWorkWindows.some(
    (w) =>
      instantInInterval(referenceUtc, w) ||
      (observationWindow !== null && intervalsOverlap(observationWindow, w)),
  );

  const incidentId = deterministicId(
    'inc',
    {
      accountAlias: intent.accountAlias,
      region: intent.region,
      resourceId: intent.resourceId,
      firstObservedUtc,
    },
    sha256,
  );

  const blockedReasons: string[] = [];
  let status: IncidentStatus = 'open';
  let explanation = '';
  let proposal: Proposal | null = null;
  let cappedHourlyCostRational: RationalUsd | null = null;

  if (isProtectedStatus || inProtectedWindow) {
    status = 'protected-preserved';
    blockedReasons.push(
      isProtectedStatus
        ? `Target protectionStatus is '${intent.protectionStatus}'; workload preserved without mutation proposal.`
        : 'Spike overlaps an active protected live slot window; workload preserved without mutation proposal.',
    );
    explanation = `Lambda spike observed ($${baselineComparison.observedHourlyCostUsd.displayUsd}/hr vs $${baselineComparison.baselineHourlyCostUsd.displayUsd}/hr baseline), but target is protected during active live work and is preserved.`;
  } else if (inPlannedWindow) {
    status = 'suppressed-planned';
    blockedReasons.push('Usage falls within declared planned-work window.');
    explanation = `Lambda burst occurred inside a declared planned-work window; actionable cap suppressed.`;
  } else {
    if (pricing.telemetryFreshness.status !== 'fresh') {
      blockedReasons.push(
        `Usage telemetry is ${pricing.telemetryFreshness.status} (age ${String(pricing.telemetryFreshness.ageSeconds)}s > max ${pricing.telemetryFreshness.maxAgeSeconds}s).`,
      );
    }
    if (pricing.coverageStatus !== 'complete') {
      if (pricing.missingPrices.length > 0) {
        blockedReasons.push(
          `Price coverage is ${pricing.coverageStatus}; missing prices: ${pricing.missingPrices.join(', ')}.`,
        );
      }
      for (const reason of configTimeReasons) {
        if (!blockedReasons.includes(reason)) {
          blockedReasons.push(reason);
        }
      }
      if (pricing.missingPrices.length === 0 && configTimeReasons.length === 0) {
        blockedReasons.push(`Price coverage is ${pricing.coverageStatus}.`);
      }
    }
    if (effectiveMeterCoverage.status !== 'complete') {
      const missingStr =
        effectiveMeterCoverage.missingMeters.length > 0
          ? `missing meters: ${effectiveMeterCoverage.missingMeters.join(', ')}`
          : `${effectiveMeterCoverage.partialBuckets.length} partial bucket(s)`;
      blockedReasons.push(
        `Partial Lambda meter coverage (${missingStr}); incomplete observations excluded from proposals.`,
      );
    }
    if (effectiveMeterCoverage.incompleteObservationIds.length > 0) {
      blockedReasons.push(
        `Incomplete observations excluded from proposal evaluation: ${effectiveMeterCoverage.incompleteObservationIds.join(', ')}.`,
      );
    }
    for (const issue of collectionIssues) {
      if (!blockedReasons.includes(issue)) {
        blockedReasons.push(issue);
      }
    }
    if (configFreshness.status !== 'fresh') {
      blockedReasons.push(`Lambda configuration evidence is ${configFreshness.status}.`);
    }
    if (queueFreshness !== null && queueFreshness.status !== 'fresh') {
      blockedReasons.push(`Async queue health evidence is ${queueFreshness.status}.`);
    }

    if (blockedReasons.length > 0) {
      status = 'insufficient-evidence';
      explanation = `The agent needs current, complete evidence before recommending a cap. ${blockedReasons.join(' ')}`;
    } else if (!exceedsSpikeThreshold) {
      status = 'below-threshold';
      blockedReasons.push('Observed usage is below the configured spike or spending threshold.');
      explanation = `Estimated Lambda cost is $${baselineComparison.observedHourlyCostUsd.displayUsd}/hr. The spike and impact criteria were not both met.`;
    } else if (
      intent.protectionStatus !== 'opted-in' ||
      !intent.optedInActions.includes('set-lambda-concurrency-cap')
    ) {
      status = 'open';
      blockedReasons.push('Workload is not opted into set-lambda-concurrency-cap.');
      explanation = `Lambda spike exceeds threshold ($${baselineComparison.observedHourlyCostUsd.displayUsd}/hr), but target has not opted into concurrency capping.`;
    } else if (
      intent.currentConfig.reservedConcurrentExecutions !== null &&
      intent.currentConfig.reservedConcurrentExecutions <= intent.proposedCapConcurrency
    ) {
      status = 'open';
      const currentCap = intent.currentConfig.reservedConcurrentExecutions;
      blockedReasons.push(
        `Existing reserved concurrency (${currentCap}) is already at or below proposed cap (${intent.proposedCapConcurrency}); preserving existing setting without raising concurrency.`,
      );
      explanation = `Lambda spike observed ($${baselineComparison.observedHourlyCostUsd.displayUsd}/hr), but existing reserved concurrency (${currentCap}) is already at or below proposed cap (${intent.proposedCapConcurrency}) and is preserved unchanged.`;
    } else {
      status = 'awaiting-approval';
      cappedHourlyCostRational = estimateCappedHourlyCostRational({
        observations: completeAccepted,
        pricing,
        catalogInput: catalog,
        capConcurrency: intent.proposedCapConcurrency,
        observedHourlyCostRational,
        avgDurationMs,
      });

      const cappedHorizonResidualRational = mulRational(
        cappedHourlyCostRational,
        rationalFromNumber(horizonHours),
      );
      const avoidableRational = maxRational(
        ZERO_USD,
        subRational(projectedHorizonGrossRational, cappedHorizonResidualRational),
      );

      const expiresAtUtc = new Date(
        Date.parse(referenceUtc) + proposalTtlSeconds * 1000,
      ).toISOString();

      const observedPreState = {
        reservedConcurrentExecutions: intent.currentConfig.reservedConcurrentExecutions,
        configVersion: intent.currentConfig.configVersion,
      };
      const parameters = {
        reservedConcurrentExecutions: intent.proposedCapConcurrency,
      };

      const dryRun = params.dryRun ?? true;
      const proposalDigest = sha256(
        canonicalizeProposalForDigest({
          accountAlias: intent.accountAlias,
          region: intent.region,
          resourceId: intent.resourceId,
          service: 'aws-lambda',
          mode: 'ask',
          dryRun,
          action: 'set-lambda-concurrency-cap',
          parameters,
          observedPreState,
          policyVersion,
          expiresAtUtc,
        }),
      );

      proposal = parseProposal({
        schemaVersion: SCHEMA_VERSION_V1,
        proposalId: deterministicId('prop', { incidentId, proposalDigest }, sha256),
        incidentId,
        accountAlias: intent.accountAlias,
        region: intent.region,
        resourceId: intent.resourceId,
        service: 'aws-lambda',
        mode: 'ask',
        dryRun,
        action: 'set-lambda-concurrency-cap',
        parameters,
        observedPreState,
        expectedEffects: {
          horizonHours: formatExactDecimal(rationalFromNumber(horizonHours)),
          baselineHorizonCostUsd: toMoney(projectedHorizonGrossRational),
          cappedHorizonResidualCostUsd: toMoney(cappedHorizonResidualRational),
          estimatedAvoidableCostUsd: toMoney(avoidableRational),
          residualChargesNote: `Residual capped compute ($${toMoney(cappedHorizonResidualRational).displayUsd}) plus SQS queue storage/DLQ retention continue while upstream trigger remains active.`,
          undoLimitsNote:
            'Restoring prior concurrency resumes queued processing if config still matches Guard change; throttled or expired async retries cannot be replayed.',
        },
        waitingWorkImpact,
        citedEvidenceIds: evidenceItems.map((e) => e.evidenceId),
        policyVersion,
        expiresAtUtc,
        proposalDigest,
      });

      explanation = `Estimated Lambda cost is $${baselineComparison.observedHourlyCostUsd.displayUsd}/hr. A concurrency cap of ${intent.proposedCapConcurrency} could reduce processing costs by $${proposal.expectedEffects.estimatedAvoidableCostUsd.displayUsd} over ${horizonHours}h. Queued work may incur costs later.`;
    }
  }

  const severity: Incident['severity'] =
    status === 'protected-preserved' || status === 'awaiting-approval'
      ? 'high'
      : status === 'insufficient-evidence'
        ? 'medium'
        : 'info';

  const incident = parseIncident({
    schemaVersion: SCHEMA_VERSION_V1,
    incidentId,
    dedupeKey: `${intent.accountAlias}:${intent.region}:${intent.resourceId}:lambda-usage-spike`,
    mergeWindowMinutes: 30,
    accountAlias: intent.accountAlias,
    region: intent.region,
    resourceId: intent.resourceId,
    service: 'aws-lambda',
    class: 'lambda-usage-spike',
    status,
    severity,
    firstObservedUtc,
    lastObservedUtc,
    detectorVersion,
    priceVersion: catalog.priceVersion,
    baselineComparison,
    evidenceIds: evidenceItems.map((e) => e.evidenceId),
    waitingWorkImpact,
    meterCoverage: effectiveMeterCoverage,
    blockedReasons,
    explanation,
    isSynthetic: accepted.some((o) => o.isSynthetic) || accepted.length === 0,
  });

  return {
    incident,
    evidence: evidenceItems,
    proposal,
    pricing,
    observedHourlyCostRational,
    cappedHourlyCostRational,
  };
}
