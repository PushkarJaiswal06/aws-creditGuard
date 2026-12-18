import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  DecimalStringSchema,
  SCHEMA_VERSION_V1,
  ServiceIdSchema,
  UtcIntervalSchema,
  UtcTimestampSchema,
  canonicalJson,
  parseForecast,
  parseFunding,
  parsePriceCatalog,
  parseTelemetryCoverage,
  parseWithBoundary,
  type CreditLot,
  type CreditLotProjection,
  type Forecast,
  type FreeFunding,
  type FreeRunwayForecast,
  type LambdaMeter,
  type PaidExposureForecast,
  type PaidFunding,
  type ServiceId,
  type TelemetryCoverage,
  type UtcInterval,
} from '@credit-guard/contracts';
import {
  ZERO_USD,
  addRational,
  compareRational,
  divRational,
  maxRational,
  minRational,
  mulRational,
  rationalFromDecimal,
  rationalFromNumber,
  roundHalfUpToScaledBigInt,
  subRational,
  toMoney,
  type RationalUsd,
} from './money.js';
import {
  buildConfigEffectiveTimeReasons,
  collectCollectionCoverageIssues,
  evaluateFreshness,
  priceLambdaObservations,
  type PricingBatchResult,
} from './prices.js';
import { DETECTOR_VERSION_V1 } from './detector.js';

const MAX_SAFE_DATE_MS = 253_402_300_799_999; // 9999-12-31T23:59:59.999Z

export const AdditionalServiceUsageSchema = z
  .object({
    service: ServiceIdSchema,
    description: z.string().min(1),
    uncoveredEstimatedUsd: DecimalStringSchema,
    projectedHourlyBurnUsd: DecimalStringSchema,
  })
  .strict();

export type AdditionalServiceUsage = z.infer<typeof AdditionalServiceUsageSchema>;

export interface ForecastInputParams {
  readonly funding: unknown;
  readonly observations: unknown;
  readonly catalog: unknown;
  readonly referenceUtc: string;
  readonly horizon: UtcInterval;
  readonly collectionCoverage?: unknown;
  readonly configEffectiveSinceUtc?: string | null;
  readonly scenario?: 'baseline' | 'proposed-cap';
  readonly overrideHourlyBurnRational?: RationalUsd;
  readonly baselineCounterpartNetRational?: RationalUsd;
  readonly additionalServiceUsage?: readonly AdditionalServiceUsage[];
  readonly maxObservationAgeSeconds?: number;
  readonly detectorVersion?: string;
}

interface UncoveredChunk {
  readonly service: ServiceId;
  readonly startMs: number;
  readonly endMs: number;
  readonly amount: RationalUsd;
}

function sha256Short(payload: unknown): string {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex').slice(0, 16);
}

function computeObservedHoursRational(intervals: readonly UtcInterval[]): RationalUsd {
  if (intervals.length === 0) {
    return ZERO_USD;
  }
  const sorted = intervals
    .map((i) => ({ start: Date.parse(i.startUtc), end: Date.parse(i.endUtc) }))
    .sort((a, b) => a.start - b.start);
  const first = sorted[0];
  if (!first) {
    return ZERO_USD;
  }
  let totalMs = 0;
  let curStart = first.start;
  let curEnd = first.end;
  for (let i = 1; i < sorted.length; i += 1) {
    const next = sorted[i];
    if (!next) {
      continue;
    }
    if (next.start <= curEnd) {
      if (next.end > curEnd) {
        curEnd = next.end;
      }
    } else {
      totalMs += curEnd - curStart;
      curStart = next.start;
      curEnd = next.end;
    }
  }
  totalMs += curEnd - curStart;
  return totalMs > 0 ? { num: BigInt(totalMs), den: 3_600_000n } : ZERO_USD;
}

function buildFreeRunwayForecast(params: {
  readonly funding: FreeFunding;
  readonly pricing: PricingBatchResult;
  readonly lambdaHourlyBurn: RationalUsd;
  readonly additionalUsage: readonly AdditionalServiceUsage[];
  readonly referenceUtc: string;
  readonly coverageIncomplete: boolean;
  readonly staleReasons: string[];
}): {
  readonly freeRunway: FreeRunwayForecast;
  readonly totalHourlyBurn: RationalUsd;
  readonly additionalUncoveredTotal: RationalUsd;
} {
  const {
    funding,
    pricing,
    lambdaHourlyBurn,
    additionalUsage,
    referenceUtc,
    coverageIncomplete,
    staleReasons,
  } = params;

  const refMs = Date.parse(referenceUtc);
  const expiryMs = Date.parse(funding.planExpiresAtUtc);
  const snapshotFreshness = evaluateFreshness(
    funding.creditsObservedAtUtc,
    referenceUtc,
    funding.maxSnapshotAgeSeconds,
  );
  if (snapshotFreshness.status !== 'fresh') {
    staleReasons.push(`Free-plan credit snapshot is ${snapshotFreshness.status}.`);
  }
  if (!funding.watermarkOverlapKnown) {
    staleReasons.push('Overlap between Free-plan credit snapshot and recent usage is unknown.');
  }

  let additionalEligibleHourly = ZERO_USD;
  let additionalIneligibleHourly = ZERO_USD;
  let additionalUncoveredEligible = ZERO_USD;
  let additionalUncoveredIneligible = ZERO_USD;

  for (const extra of additionalUsage) {
    const extraBurn = rationalFromDecimal(extra.projectedHourlyBurnUsd);
    const extraUncovered = rationalFromDecimal(extra.uncoveredEstimatedUsd);
    if (funding.eligibleServices.includes(extra.service)) {
      additionalEligibleHourly = addRational(additionalEligibleHourly, extraBurn);
      additionalUncoveredEligible = addRational(additionalUncoveredEligible, extraUncovered);
    } else {
      additionalIneligibleHourly = addRational(additionalIneligibleHourly, extraBurn);
      additionalUncoveredIneligible = addRational(additionalUncoveredIneligible, extraUncovered);
    }
  }

  const lambdaEligible = funding.eligibleServices.includes('aws-lambda');
  let partialWatermark = false;
  let effectiveCredits = rationalFromDecimal(funding.availableCreditsUsd);
  if (funding.billingWatermarkUtc !== null && funding.watermarkOverlapKnown) {
    const watermarkMs = Date.parse(funding.billingWatermarkUtc);
    for (const line of pricing.lines) {
      if (!lambdaEligible) continue;
      const start = Date.parse(line.observation.interval.startUtc);
      const end = Date.parse(line.observation.interval.endUtc);
      if (start >= watermarkMs) {
        effectiveCredits = subRational(effectiveCredits, line.costRational);
      } else if (end > watermarkMs) {
        partialWatermark = true;
        effectiveCredits = subRational(effectiveCredits, mulRational(line.costRational, {
          num: BigInt(end - watermarkMs), den: BigInt(end - start),
        }));
      }
    }
    effectiveCredits = subRational(effectiveCredits, additionalUncoveredEligible);
    effectiveCredits = maxRational(ZERO_USD, effectiveCredits);
  }

  if (partialWatermark) staleReasons.push('Free credit watermark intersects a usage bucket; uncovered spend is prorated.');
  const eligibleHourlyBurn = addRational(lambdaEligible ? lambdaHourlyBurn : ZERO_USD, additionalEligibleHourly);
  const totalHourlyBurn = addRational(addRational(lambdaHourlyBurn, additionalEligibleHourly), additionalIneligibleHourly);
  const additionalUncoveredTotal = addRational(
    additionalUncoveredEligible,
    additionalUncoveredIneligible,
  );

  const hasCoverageOrSnapshotIssue =
    coverageIncomplete || partialWatermark ||
    snapshotFreshness.status !== 'fresh' ||
    !funding.watermarkOverlapKnown;

  let modeledDepletionAtUtc: string | null = null;
  let effectiveRunwayEndUtc: string | null = null;
  let limitingFactor: FreeRunwayForecast['limitingFactor'] = 'incomplete-coverage';
  let runwayStatus: FreeRunwayForecast['runwayStatus'] = 'incomplete-coverage';

  if (compareRational(effectiveCredits, ZERO_USD) <= 0) {
    modeledDepletionAtUtc = referenceUtc;
    effectiveRunwayEndUtc = referenceUtc;
    limitingFactor = 'credits-exhausted';
    runwayStatus = 'exhausted';
  } else if (hasCoverageOrSnapshotIssue) {
    modeledDepletionAtUtc = null;
    effectiveRunwayEndUtc = null;
    limitingFactor = 'incomplete-coverage';
    runwayStatus = 'incomplete-coverage';
  } else if (compareRational(eligibleHourlyBurn, ZERO_USD) === 0) {
    modeledDepletionAtUtc = null;
    effectiveRunwayEndUtc = funding.planExpiresAtUtc;
    limitingFactor = 'plan-expiry';
    runwayStatus = 'bounded-by-expiry-zero-burn';
  } else {
    const hoursToDeplete = divRational(effectiveCredits, eligibleHourlyBurn);
    const msBigInt = roundHalfUpToScaledBigInt(
      mulRational(hoursToDeplete, rationalFromNumber(3_600_000)),
      0,
    );
    const rawDepletionMs = refMs + (msBigInt > BigInt(MAX_SAFE_DATE_MS) ? MAX_SAFE_DATE_MS : Number(msBigInt));
    const boundedDepletionMs = Math.min(rawDepletionMs, MAX_SAFE_DATE_MS);
    modeledDepletionAtUtc = new Date(boundedDepletionMs).toISOString();

    if (boundedDepletionMs < expiryMs) {
      limitingFactor = 'credit-depletion';
      runwayStatus = 'active-depletion-earlier';
      effectiveRunwayEndUtc = modeledDepletionAtUtc;
    } else if (expiryMs < boundedDepletionMs) {
      limitingFactor = 'plan-expiry';
      runwayStatus = 'active-expiry-earlier';
      effectiveRunwayEndUtc = funding.planExpiresAtUtc;
    } else {
      limitingFactor = 'tie';
      runwayStatus = 'active-expiry-earlier';
      effectiveRunwayEndUtc = funding.planExpiresAtUtc;
    }
  }

  let eventReserveStatus: FreeRunwayForecast['eventReserveStatus'] = null;
  if (funding.eventReserve !== null) {
    const reserve = funding.eventReserve;
    const slotStartMs = Date.parse(reserve.slotInterval.startUtc);
    const slotEndMs = Date.parse(reserve.slotInterval.endUtc);
    const reservedRational = rationalFromDecimal(reserve.reservedUsd);

    let usableRemainingAtSlotStart = ZERO_USD;
    if (expiryMs > slotStartMs && compareRational(effectiveCredits, ZERO_USD) > 0) {
      const hoursUntilSlot: RationalUsd =
        slotStartMs > refMs ? { num: BigInt(slotStartMs - refMs), den: 3_600_000n } : ZERO_USD;
      const burnUntilSlot = mulRational(eligibleHourlyBurn, hoursUntilSlot);
      usableRemainingAtSlotStart = maxRational(
        ZERO_USD,
        subRational(effectiveCredits, burnUntilSlot),
      );
    }
    const shortfall = maxRational(ZERO_USD, subRational(reservedRational, usableRemainingAtSlotStart));
    const canCoverReserve =
      !hasCoverageOrSnapshotIssue &&
      compareRational(shortfall, ZERO_USD) === 0 &&
      expiryMs >= slotEndMs;

    eventReserveStatus = {
      slotName: reserve.slotName,
      slotInterval: reserve.slotInterval,
      reservedUsd: toMoney(reservedRational),
      projectedRemainingAtSlotStartUsd: toMoney(usableRemainingAtSlotStart),
      projectedShortfallUsd: toMoney(shortfall),
      canCoverReserve,
    };
  }

  return {
    freeRunway: {
      availableCreditsUsd: toMoney(effectiveCredits),
      creditsObservedAtUtc: funding.creditsObservedAtUtc,
      planExpiresAtUtc: funding.planExpiresAtUtc,
      modeledDepletionAtUtc,
      effectiveRunwayEndUtc,
      limitingFactor,
      runwayStatus,
      eventReserveStatus,
    },
    totalHourlyBurn,
    additionalUncoveredTotal,
  };
}

interface MutableLotState {
  readonly lot: CreditLot;
  readonly observedMs: number;
  readonly expiresMs: number;
  remaining: RationalUsd;
  applied: RationalUsd;
  forfeited: RationalUsd;
}

function buildPaidExposureForecast(params: {
  readonly funding: PaidFunding;
  readonly pricing: PricingBatchResult;
  readonly lambdaHourlyBurn: RationalUsd;
  readonly additionalUsage: readonly AdditionalServiceUsage[];
  readonly referenceUtc: string;
  readonly horizon: UtcInterval;
  readonly staleReasons: string[];
}): {
  readonly paidExposure: PaidExposureForecast;
  readonly totalHourlyBurn: RationalUsd;
  readonly totalHorizonGross: RationalUsd;
  readonly totalNetCashExposure: RationalUsd;
} {
  const { funding, pricing, lambdaHourlyBurn, additionalUsage, referenceUtc, horizon, staleReasons } =
    params;

  const refMs = Date.parse(referenceUtc);
  const watermarkMs = Date.parse(funding.billingWatermarkUtc);
  const watermarkFreshness = evaluateFreshness(
    funding.billingWatermarkUtc,
    referenceUtc,
    funding.maxWatermarkAgeSeconds,
  );
  if (watermarkFreshness.status !== 'fresh') {
    staleReasons.push(`Paid billing watermark is ${watermarkFreshness.status}.`);
  }

  const billedToDate = rationalFromDecimal(funding.billedToDateUsd);
  let watermarkOverlapUnknown = false;
  const uncoveredChunks: UncoveredChunk[] = [];
  let uncoveredEstimated = ZERO_USD;

  for (const line of pricing.lines) {
    const startMs = Date.parse(line.observation.interval.startUtc);
    const endMs = Date.parse(line.observation.interval.endUtc);
    if (endMs <= watermarkMs) {
      // Already included in billedToDateUsd; do not double count.
      continue;
    }
    if (startMs >= watermarkMs) {
      uncoveredEstimated = addRational(uncoveredEstimated, line.costRational);
      uncoveredChunks.push({
        service: 'aws-lambda',
        startMs,
        endMs,
        amount: line.costRational,
      });
    } else {
      // Observation straddles billingWatermarkUtc: disclose uncertainty and prorate uncovered slice.
      watermarkOverlapUnknown = true;
      staleReasons.push(
        `Observation '${line.observation.observationId}' straddles billingWatermarkUtc (${funding.billingWatermarkUtc}).`,
      );
      const totalSpan = endMs - startMs;
      const uncoveredSpan = endMs - watermarkMs;
      const prorated = mulRational(line.costRational, {
        num: BigInt(uncoveredSpan),
        den: BigInt(totalSpan),
      });
      uncoveredEstimated = addRational(uncoveredEstimated, prorated);
      uncoveredChunks.push({
        service: 'aws-lambda',
        startMs: watermarkMs,
        endMs,
        amount: prorated,
      });
    }
  }

  const futureBurnByService = new Map<ServiceId, RationalUsd>();
  futureBurnByService.set('aws-lambda', lambdaHourlyBurn);

  for (const extra of additionalUsage) {
    const extraUncovered = rationalFromDecimal(extra.uncoveredEstimatedUsd);
    if (compareRational(extraUncovered, ZERO_USD) > 0) {
      uncoveredEstimated = addRational(uncoveredEstimated, extraUncovered);
      uncoveredChunks.push({
        service: extra.service,
        startMs: Math.min(watermarkMs, refMs),
        endMs: refMs,
        amount: extraUncovered,
      });
    }
    const existingBurn = futureBurnByService.get(extra.service) ?? ZERO_USD;
    futureBurnByService.set(
      extra.service,
      addRational(existingBurn, rationalFromDecimal(extra.projectedHourlyBurnUsd)),
    );
  }

  let totalHourlyBurn = ZERO_USD;
  for (const burn of futureBurnByService.values()) {
    totalHourlyBurn = addRational(totalHourlyBurn, burn);
  }

  const lots: MutableLotState[] = funding.creditLots
    .map((lot) => ({
      lot,
      observedMs: Date.parse(lot.observedAtUtc),
      expiresMs: Date.parse(lot.expiresAtUtc),
      remaining: rationalFromDecimal(lot.remainingUsd),
      applied: ZERO_USD,
      forfeited: ZERO_USD,
    }))
    .sort((a, b) => a.expiresMs - b.expiresMs);

  let eligibleServicesCoveredByGrant = ZERO_USD;
  let ineligibleServicesCash = ZERO_USD;

  function applyLotsToSpend(
    service: ServiceId,
    segStartMs: number,
    segEndMs: number,
    amount: RationalUsd,
  ): RationalUsd {
    if (compareRational(amount, ZERO_USD) <= 0) {
      return ZERO_USD;
    }
    let remainingToCover = amount;
    let serviceEverEligibleInWindow = false;

    for (const lotState of lots) {
      if (
        lotState.lot.eligibleServices.includes(service) &&
        segStartMs >= lotState.observedMs &&
        segEndMs <= lotState.expiresMs
      ) {
        serviceEverEligibleInWindow = true;
        if (compareRational(lotState.remaining, ZERO_USD) > 0) {
          const draw = minRational(lotState.remaining, remainingToCover);
          lotState.remaining = subRational(lotState.remaining, draw);
          lotState.applied = addRational(lotState.applied, draw);
          eligibleServicesCoveredByGrant = addRational(eligibleServicesCoveredByGrant, draw);
          remainingToCover = subRational(remainingToCover, draw);
          if (compareRational(remainingToCover, ZERO_USD) === 0) {
            break;
          }
        }
      }
    }

    if (!serviceEverEligibleInWindow && compareRational(remainingToCover, ZERO_USD) > 0) {
      const hasAnyLotForService = lots.some((l) => l.lot.eligibleServices.includes(service));
      if (!hasAnyLotForService) {
        ineligibleServicesCash = addRational(ineligibleServicesCash, remainingToCover);
      }
    }
    return remainingToCover;
  }

  let cashFromUncovered = ZERO_USD;
  for (const chunk of uncoveredChunks) {
    const uncoveredCash = applyLotsToSpend(chunk.service, chunk.startMs, chunk.endMs, chunk.amount);
    cashFromUncovered = addRational(cashFromUncovered, uncoveredCash);
  }

  // Piecewise simulate future horizon split at every credit lot expiration inside (horizonStart, horizonEnd)
  const horizonStartMs = Date.parse(horizon.startUtc);
  const horizonEndMs = Date.parse(horizon.endUtc);
  const boundarySet = new Set<number>([horizonStartMs, horizonEndMs]);
  for (const lotState of lots) {
    if (lotState.expiresMs > horizonStartMs && lotState.expiresMs < horizonEndMs) {
      boundarySet.add(lotState.expiresMs);
    }
  }
  const boundaries = [...boundarySet].sort((a, b) => a - b);

  let projectedFutureGross = ZERO_USD;
  let projectedFutureCash = ZERO_USD;

  for (let i = 0; i < boundaries.length - 1; i += 1) {
    const segStartMs = boundaries[i];
    const segEndMs = boundaries[i + 1];
    if (segStartMs === undefined || segEndMs === undefined || segEndMs <= segStartMs) {
      continue;
    }

    for (const lotState of lots) {
      if (lotState.expiresMs <= segStartMs && compareRational(lotState.remaining, ZERO_USD) > 0) {
        lotState.forfeited = addRational(lotState.forfeited, lotState.remaining);
        lotState.remaining = ZERO_USD;
      }
    }

    const segHours: RationalUsd = { num: BigInt(segEndMs - segStartMs), den: 3_600_000n };
    for (const [service, burn] of futureBurnByService.entries()) {
      const segSpend = mulRational(burn, segHours);
      projectedFutureGross = addRational(projectedFutureGross, segSpend);
      const segCash = applyLotsToSpend(service, segStartMs, segEndMs, segSpend);
      projectedFutureCash = addRational(projectedFutureCash, segCash);
    }
  }

  // Expire any lots ending at or before horizonEndMs
  for (const lotState of lots) {
    if (lotState.expiresMs <= horizonEndMs && compareRational(lotState.remaining, ZERO_USD) > 0) {
      lotState.forfeited = addRational(lotState.forfeited, lotState.remaining);
      lotState.remaining = ZERO_USD;
    }
  }

  let totalGrantApplied = ZERO_USD;
  let remainingGrantAfterPeriod = ZERO_USD;
  let forfeitedExpiredGrant = ZERO_USD;

  const creditLotBreakdown: CreditLotProjection[] = lots.map((lotState) => {
    totalGrantApplied = addRational(totalGrantApplied, lotState.applied);
    remainingGrantAfterPeriod = addRational(remainingGrantAfterPeriod, lotState.remaining);
    forfeitedExpiredGrant = addRational(forfeitedExpiredGrant, lotState.forfeited);

    return {
      lotId: lotState.lot.lotId,
      expiresAtUtc: lotState.lot.expiresAtUtc,
      eligibleServices: lotState.lot.eligibleServices,
      initialRemainingUsd: toMoney(rationalFromDecimal(lotState.lot.remainingUsd)),
      appliedUsd: toMoney(lotState.applied),
      forfeitedAtExpiryUsd: toMoney(lotState.forfeited),
      remainingAfterPeriodUsd: toMoney(lotState.remaining),
    };
  });

  const totalPeriodGross = addRational(
    billedToDate,
    addRational(uncoveredEstimated, projectedFutureGross),
  );
  const projectedNetCashExposure = addRational(
    billedToDate,
    addRational(cashFromUncovered, projectedFutureCash),
  );

  const budgetLimitRational =
    funding.budgetLimitUsd !== null ? rationalFromDecimal(funding.budgetLimitUsd) : null;
  const budgetHeadroom =
    budgetLimitRational !== null
      ? subRational(budgetLimitRational, projectedNetCashExposure)
      : null;

  return {
    paidExposure: {
      budgetPeriod: funding.budgetPeriod,
      budgetLimitUsd: budgetLimitRational !== null ? toMoney(budgetLimitRational) : null,
      billedToDateUsd: toMoney(billedToDate),
      billingWatermarkUtc: funding.billingWatermarkUtc,
      uncoveredEstimatedUsd: toMoney(uncoveredEstimated),
      projectedFutureGrossUsd: toMoney(projectedFutureGross),
      totalPeriodGrossUsd: toMoney(totalPeriodGross),
      eligibleServicesCoveredByGrantUsd: toMoney(eligibleServicesCoveredByGrant),
      ineligibleServicesCashUsd: toMoney(ineligibleServicesCash),
      projectedGrantAppliedUsd: toMoney(totalGrantApplied),
      remainingGrantAfterPeriodUsd: toMoney(remainingGrantAfterPeriod),
      forfeitedExpiredGrantUsd: toMoney(forfeitedExpiredGrant),
      projectedNetCashExposureUsd: toMoney(projectedNetCashExposure),
      budgetHeadroomUsd: budgetHeadroom !== null ? toMoney(budgetHeadroom) : null,
      watermarkOverlapUnknown,
      creditLotBreakdown,
    },
    totalHourlyBurn,
    totalHorizonGross: projectedFutureGross,
    totalNetCashExposure: projectedNetCashExposure,
  };
}

export function computeFundingForecast(params: ForecastInputParams): Forecast {
  let funding = parseFunding(params.funding);
  if (funding.accountMode === 'paid') {
    const lots = new Map<string, CreditLot>();
    for (const lot of funding.creditLots) {
      const previous = lots.get(lot.lotId);
      if (previous && canonicalJson(previous) !== canonicalJson(lot)) {
        throw new Error(`Conflicting credit lot ${lot.lotId}`);
      }
      lots.set(lot.lotId, lot);
    }
    funding = { ...funding, creditLots: [...lots.values()].sort((a, b) => a.lotId.localeCompare(b.lotId)) };
  }
  const catalog = parsePriceCatalog(params.catalog);
  const referenceUtc = parseWithBoundary('referenceUtc', UtcTimestampSchema, params.referenceUtc);
  const horizon = parseWithBoundary('horizon', UtcIntervalSchema, params.horizon);
  const additionalUsage = (params.additionalServiceUsage ?? []).map((item) =>
    parseWithBoundary('AdditionalServiceUsage', AdditionalServiceUsageSchema, item),
  );
  const scenario = params.scenario ?? 'baseline';
  const detectorVersion = params.detectorVersion ?? DETECTOR_VERSION_V1;
  const maxObservationAgeSeconds = params.maxObservationAgeSeconds ?? 900;
  const collectionCoverage: TelemetryCoverage | null =
    params.collectionCoverage !== undefined
      ? parseTelemetryCoverage(params.collectionCoverage)
      : null;

  if (collectionCoverage !== null && collectionCoverage.accountAlias !== funding.accountAlias) {
    throw new Error('TelemetryCoverage and funding must belong to the same account');
  }

  const pricing = priceLambdaObservations({
    observations: params.observations,
    catalog,
    referenceUtc,
    maxObservationAgeSeconds,
    configEffectiveSinceUtc: params.configEffectiveSinceUtc,
  });

  const observations = pricing.deduplication.accepted;
  if (observations.some(obs => obs.accountAlias !== funding.accountAlias)) {
    throw new Error('Usage and funding must belong to the same account');
  }
  if (observations.some(obs => obs.region !== observations[0]?.region)) {
    throw new Error('A regional forecast must contain a single region');
  }
  if (
    collectionCoverage !== null &&
    observations.length > 0 &&
    collectionCoverage.region !== observations[0]?.region
  ) {
    throw new Error('TelemetryCoverage region must match observation region');
  }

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
  let completeTotalCost = ZERO_USD;
  for (const line of completeLines) {
    completeTotalCost = addRational(completeTotalCost, line.costRational);
  }
  const observedHours = computeObservedHoursRational(
    completeLines.map((line) => line.observation.interval),
  );
  const observedLambdaHourlyBurn =
    compareRational(observedHours, ZERO_USD) > 0
      ? divRational(completeTotalCost, observedHours)
      : ZERO_USD;
  const effectiveLambdaHourlyBurn = params.overrideHourlyBurnRational ?? observedLambdaHourlyBurn;

  const staleReasons: string[] = [];
  if (pricing.telemetryFreshness.status !== 'fresh') {
    staleReasons.push(`Usage telemetry is ${pricing.telemetryFreshness.status}.`);
  }
  if (pricing.missingPrices.length > 0) {
    staleReasons.push(`Missing price rates: ${pricing.missingPrices.join(', ')}.`);
  }
  for (const reason of buildConfigEffectiveTimeReasons(pricing)) {
    if (!staleReasons.includes(reason)) {
      staleReasons.push(reason);
    }
  }
  if (pricing.meterCoverage.status !== 'complete') {
    const missingStr =
      pricing.meterCoverage.missingMeters.length > 0
        ? `missing ${pricing.meterCoverage.missingMeters.join(', ')}`
        : `${pricing.meterCoverage.partialBuckets.length} partial bucket(s)`;
    staleReasons.push(`Partial Lambda meter coverage (${missingStr}).`);
  }
  if (pricing.meterCoverage.incompleteObservationIds.length > 0) {
    staleReasons.push(
      `${pricing.meterCoverage.incompleteObservationIds.length} incomplete observation(s) excluded from burn extrapolation.`,
    );
  }
  const collectionIssues =
    collectionCoverage !== null ? collectCollectionCoverageIssues(collectionCoverage) : [];
  for (const issue of collectionIssues) {
    if (!staleReasons.includes(issue)) {
      staleReasons.push(issue);
    }
  }

  const coverageIncomplete =
    pricing.coverageStatus !== 'complete' ||
    pricing.telemetryFreshness.status !== 'fresh' ||
    pricing.meterCoverage.status !== 'complete' ||
    collectionIssues.length > 0;

  const horizonHours: RationalUsd = {
    num: BigInt(Date.parse(horizon.endUtc) - Date.parse(horizon.startUtc)),
    den: 3_600_000n,
  };

  const resourceIds = [...new Set(pricing.deduplication.accepted.map((o) => o.resourceId))].sort();
  const region =
    pricing.deduplication.accepted[0]?.region ?? collectionCoverage?.region ?? 'us-east-1';
  const servicesSet = new Set<ServiceId>(['aws-lambda']);
  for (const extra of additionalUsage) {
    servicesSet.add(extra.service);
  }
  const services = [...servicesSet];

  const assumptions: string[] = [
    `Scope covers account '${funding.accountAlias}' in ${region} over [${horizon.startUtc}, ${horizon.endUtc}).`,
    `Modeled values assume constant hourly burn extrapolated from observed fresh intervals; rounding policy is exact BigInt rational accumulation with HALF_UP to 2 decimal places for display.`,
  ];

  let freeRunway: FreeRunwayForecast | null = null;
  let paidExposure: PaidExposureForecast | null = null;
  let totalHourlyBurn = effectiveLambdaHourlyBurn;
  let projectedHorizonGross = mulRational(effectiveLambdaHourlyBurn, horizonHours);
  let residualCost = projectedHorizonGross;
  let modeledAvoidableSpend: RationalUsd | null = null;

  if (funding.accountMode === 'free') {
    const freeResult = buildFreeRunwayForecast({
      funding,
      pricing,
      lambdaHourlyBurn: effectiveLambdaHourlyBurn,
      additionalUsage,
      referenceUtc,
      coverageIncomplete,
      staleReasons,
    });
    freeRunway = freeResult.freeRunway;
    totalHourlyBurn = freeResult.totalHourlyBurn;
    projectedHorizonGross = addRational(
      mulRational(freeResult.totalHourlyBurn, horizonHours),
      freeResult.additionalUncoveredTotal,
    );
    residualCost = projectedHorizonGross;
    assumptions.push(
      `Free-plan credit snapshot ($${funding.availableCreditsUsd} as of ${funding.creditsObservedAtUtc}, source=${funding.source}, isManualInput=${String(funding.isManualInput)}) bounded by plan expiry ${funding.planExpiresAtUtc}.`,
    );
  } else {
    const paidResult = buildPaidExposureForecast({
      funding,
      pricing,
      lambdaHourlyBurn: effectiveLambdaHourlyBurn,
      additionalUsage,
      referenceUtc,
      horizon,
      staleReasons,
    });
    paidExposure = paidResult.paidExposure;
    totalHourlyBurn = paidResult.totalHourlyBurn;
    projectedHorizonGross = paidResult.totalHorizonGross;
    residualCost = paidResult.totalNetCashExposure;

    if (params.baselineCounterpartNetRational !== undefined) {
      modeledAvoidableSpend = maxRational(
        ZERO_USD,
        subRational(params.baselineCounterpartNetRational, paidResult.totalNetCashExposure),
      );
    }

    assumptions.push(
      `Paid forecast combines observed billed-to-date ($${funding.billedToDateUsd} through ${funding.billingWatermarkUtc}), post-watermark uncovered usage, and modeled future spend without double counting.`,
    );
    assumptions.push(
      funding.creditLots.length === 0
        ? 'Account has zero promotional credit lots; 100% of projected spend hits net cash exposure.'
        : `Promotional credit lots (${funding.creditLots.length}) are applied chronologically by earliest expiry only to eligible services before their expiration timestamp.`,
    );
  }

  const effectiveMeterCoverageStatus =
    pricing.meterCoverage.status !== 'complete'
      ? pricing.meterCoverage.status
      : (collectionCoverage?.meterCoverageStatus ?? pricing.meterCoverage.status);
  const effectiveMissingMeters = [
    ...new Set<LambdaMeter>([
      ...pricing.meterCoverage.missingMeters,
      ...(collectionCoverage?.missingMeters ?? []),
    ]),
  ];

  const coverageStatus =
    staleReasons.length > 0 && pricing.coverageStatus === 'complete'
      ? 'partial'
      : pricing.coverageStatus;

  return parseForecast({
    schemaVersion: SCHEMA_VERSION_V1,
    forecastId: `fc-${sha256Short({
      funding,
      catalog,
      detectorVersion,
      observations: [...pricing.deduplication.accepted].sort((a, b) => a.observationId.localeCompare(b.observationId)),
      additionalUsage,
      collectionCoverage,
      scenario,
      referenceUtc,
      horizon,
      burn: toMoney(totalHourlyBurn).exactUsd,
    })}`,
    accountAlias: funding.accountAlias,
    accountMode: funding.accountMode,
    referenceUtc,
    horizon,
    scenario,
    priceVersion: catalog.priceVersion,
    detectorVersion,
    isSynthetic:
      pricing.deduplication.accepted.some((o) => o.isSynthetic) ||
      funding.source === 'synthetic-fixture',
    scope: {
      accountAlias: funding.accountAlias,
      region,
      resourceIds: resourceIds.length > 0 ? resourceIds : ['lambda:none-observed'],
      services,
    },
    labels: {
      usageBasis: 'observed-usage',
      billedBasis: 'observed-billed',
      projectionBasis: 'modeled-projection',
      avoidableSpendBasis: 'modeled-avoidable-cost',
    },
    coverage: {
      status: coverageStatus,
      freshObservationCount:
        pricing.telemetryFreshness.status === 'fresh' ? completeLines.length : 0,
      staleReasons,
      missingPrices: [...pricing.missingPrices],
      unpricedObservationIds: [...pricing.unpricedObservationIds],
      meterCoverageStatus: effectiveMeterCoverageStatus,
      missingMeters: effectiveMissingMeters,
    },
    estimatedHourlyBurnUsd: toMoney(totalHourlyBurn),
    projectedHorizonGrossUsd: toMoney(projectedHorizonGross),
    residualCostUsd: toMoney(residualCost),
    modeledAvoidableSpendUsd:
      modeledAvoidableSpend !== null ? toMoney(modeledAvoidableSpend) : null,
    freeRunway,
    paidExposure,
    assumptions,
  });
}
