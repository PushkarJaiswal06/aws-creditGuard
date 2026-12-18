import { describe, expect, it } from 'vitest';
import {
  PRICE_CATALOG_V1,
  REHEARSAL_LAMBDA_ID,
  buildFreeFundingDepletionEarlier,
  buildFreeFundingExpiryEarlier,
  buildPaidFundingWithExpiringGrant,
  buildPaidFundingZeroCredit,
  buildSpikeObservations,
  buildZeroBurnObservations,
  computeFundingForecast,
  rationalFromDecimal,
} from '@credit-guard/estimator';

describe('S04 Free runway and S05 Paid budget exposure', () => {
  const refUtc = '2026-12-18T22:16:00Z';
  const spikeObs = buildSpikeObservations({
    prefix: 'funding-spike',
    resourceId: REHEARSAL_LAMBDA_ID,
    baseHourUtc: '2026-12-18T22:00:00Z',
  });

  it('rejects usage from another account or a second region before applying credits', () => {
    const input = {
      funding: buildFreeFundingExpiryEarlier(refUtc),
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
      horizon: { startUtc: refUtc, endUtc: '2026-12-19T10:16:00Z' },
    };
    const foreign = spikeObs.map(obs => ({ ...obs, accountAlias: 'another-team' }));
    expect(() => computeFundingForecast({ ...input, observations: foreign })).toThrow('same account');
    const mixed = spikeObs.map((obs, i) => i === 0 ? { ...obs, region: 'eu-west-1' } : obs);
    expect(() => computeFundingForecast({ ...input, observations: mixed })).toThrow('single region');
  });

  it('bounds Free runway by plan expiry when expiry precedes credit depletion', () => {
    const forecast = computeFundingForecast({
      funding: buildFreeFundingExpiryEarlier(refUtc),
      observations: spikeObs,
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
      horizon: { startUtc: refUtc, endUtc: '2026-12-19T10:16:00Z' },
    });

    expect(forecast.accountMode).toBe('free');
    expect(forecast.coverage.status).toBe('complete');
    expect(forecast.freeRunway?.limitingFactor).toBe('plan-expiry');
    expect(forecast.freeRunway?.runwayStatus).toBe('active-expiry-earlier');
    expect(forecast.freeRunway?.effectiveRunwayEndUtc).toBe('2026-12-19T00:16:00Z');
    expect(
      Date.parse(forecast.freeRunway?.modeledDepletionAtUtc ?? ''),
    ).toBeGreaterThan(Date.parse('2026-12-19T00:16:00Z'));
    expect(forecast.labels.projectionBasis).toBe('modeled-projection');
    expect(forecast.assumptions.length).toBeGreaterThanOrEqual(2);
  });

  it('bounds Free runway by credit depletion when burn exhausts credits before plan expiry and flags reserve shortfall', () => {
    const forecast = computeFundingForecast({
      funding: buildFreeFundingDepletionEarlier(refUtc),
      observations: spikeObs,
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
      horizon: { startUtc: refUtc, endUtc: '2026-12-19T10:16:00Z' },
    });

    expect(forecast.freeRunway?.limitingFactor).toBe('credit-depletion');
    expect(forecast.freeRunway?.runwayStatus).toBe('active-depletion-earlier');
    expect(forecast.freeRunway?.effectiveRunwayEndUtc).toBe(
      forecast.freeRunway?.modeledDepletionAtUtc,
    );
    expect(forecast.freeRunway?.eventReserveStatus?.canCoverReserve).toBe(false);
    expect(forecast.freeRunway?.eventReserveStatus?.projectedShortfallUsd.displayUsd).toBe('45.00');
  });

  it('distinguishes verified zero burn, exhausted credits, and stale snapshot in Free mode', () => {
    const zeroBurnForecast = computeFundingForecast({
      funding: buildFreeFundingExpiryEarlier(refUtc),
      observations: buildZeroBurnObservations(refUtc),
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
      horizon: { startUtc: refUtc, endUtc: '2026-12-19T10:16:00Z' },
    });
    expect(zeroBurnForecast.coverage.status).toBe('complete');
    expect(zeroBurnForecast.freeRunway?.runwayStatus).toBe('bounded-by-expiry-zero-burn');
    expect(zeroBurnForecast.freeRunway?.modeledDepletionAtUtc).toBeNull();
    expect(zeroBurnForecast.freeRunway?.effectiveRunwayEndUtc).toBe('2026-12-19T00:16:00Z');

    const exhaustedFunding = {
      ...buildFreeFundingDepletionEarlier(refUtc),
      availableCreditsUsd: '0.00',
    };
    const exhaustedForecast = computeFundingForecast({
      funding: exhaustedFunding,
      observations: spikeObs,
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
      horizon: { startUtc: refUtc, endUtc: '2026-12-19T10:16:00Z' },
    });
    expect(exhaustedForecast.freeRunway?.runwayStatus).toBe('exhausted');
    expect(exhaustedForecast.freeRunway?.limitingFactor).toBe('credits-exhausted');

    const staleSnapshotFunding = {
      ...buildFreeFundingDepletionEarlier(refUtc),
      creditsObservedAtUtc: '2026-12-18T18:00:00Z',
      maxSnapshotAgeSeconds: 1800,
    };
    const staleForecast = computeFundingForecast({
      funding: staleSnapshotFunding,
      observations: spikeObs,
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
      horizon: { startUtc: refUtc, endUtc: '2026-12-19T10:16:00Z' },
    });
    expect(staleForecast.freeRunway?.runwayStatus).toBe('incomplete-coverage');
    expect(staleForecast.coverage.staleReasons.some((r) => r.includes('credit snapshot'))).toBe(
      true,
    );
  });

  it('models Paid zero-credit budget exposure and avoidable spend across identical horizons', () => {
    const horizon = { startUtc: refUtc, endUtc: '2026-12-21T22:16:00Z' };
    const baseline = computeFundingForecast({
      funding: buildPaidFundingZeroCredit(),
      observations: spikeObs,
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
      horizon,
      scenario: 'baseline',
    });

    expect(baseline.accountMode).toBe('paid');
    expect(baseline.paidExposure?.creditLotBreakdown).toEqual([]);
    expect(baseline.paidExposure?.projectedGrantAppliedUsd.displayUsd).toBe('0.00');
    expect(baseline.paidExposure?.billedToDateUsd.displayUsd).toBe('45.00');
    expect(baseline.paidExposure?.uncoveredEstimatedUsd.displayUsd).toBe('7.53');
    expect(baseline.paidExposure?.projectedNetCashExposureUsd.displayUsd).toBe('2221.17');
    expect(baseline.paidExposure?.budgetHeadroomUsd?.displayUsd).toBe('-1021.17');

    const capped = computeFundingForecast({
      funding: buildPaidFundingZeroCredit(),
      observations: spikeObs,
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
      horizon,
      scenario: 'proposed-cap',
      overrideHourlyBurnRational: rationalFromDecimal('0.12048024'),
      baselineCounterpartNetRational: rationalFromDecimal(
        baseline.paidExposure!.projectedNetCashExposureUsd.exactUsd,
      ),
    });

    expect(capped.paidExposure?.projectedNetCashExposureUsd.displayUsd).toBe('61.20');
    expect(capped.modeledAvoidableSpendUsd?.displayUsd).toBe('2159.97');
  });

  it('handles mid-period expiring Paid grants, ineligible service meters, and avoids double counting at billing watermark', () => {
    const horizon = { startUtc: refUtc, endUtc: '2026-12-21T22:16:00Z' };
    // Include one observation BEFORE billingWatermarkUtc (22:00Z) that must NOT be double counted
    const preWatermarkObs = buildSpikeObservations({
      prefix: 'already-billed',
      resourceId: REHEARSAL_LAMBDA_ID,
      baseHourUtc: '2026-12-18T21:00:00Z',
    });

    const forecast = computeFundingForecast({
      funding: buildPaidFundingWithExpiringGrant(),
      observations: [...preWatermarkObs, ...spikeObs],
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
      horizon,
      additionalServiceUsage: [
        {
          service: 'aws-bedrock',
          description: 'Ineligible Bedrock token spend',
          uncoveredEstimatedUsd: '3.00',
          projectedHourlyBurnUsd: '1.00',
        },
      ],
    });

    const paid = forecast.paidExposure!;
    // Uncovered includes only post-watermark Lambda ($7.530015) + Bedrock ($3.00) = $10.530015 -> $10.53
    expect(paid.uncoveredEstimatedUsd.displayUsd).toBe('10.53');
    // Grant covers post-watermark Lambda ($7.530015) + 24h pre-expiry Lambda ($722.88144) = $730.411455 -> $730.41
    expect(paid.projectedGrantAppliedUsd.displayUsd).toBe('730.41');
    // Remaining $169.588545 of $900 grant expires at 2026-12-19T22:16Z and is forfeited
    expect(paid.forfeitedExpiredGrantUsd.displayUsd).toBe('169.59');
    expect(paid.remainingGrantAfterPeriodUsd.displayUsd).toBe('0.00');
    // Ineligible Bedrock spend ($3 + 72 * $1 = $75) stays cash
    expect(paid.ineligibleServicesCashUsd.displayUsd).toBe('75.00');
    expect(paid.projectedNetCashExposureUsd.displayUsd).toBe('1565.76');
    expect(paid.watermarkOverlapUnknown).toBe(false);
  });

  it('discloses unknown watermark overlap when an observation straddles billingWatermarkUtc', () => {
    const horizon = { startUtc: refUtc, endUtc: '2026-12-21T22:16:00Z' };
    const straddlingObs = buildSpikeObservations({
      prefix: 'straddle',
      resourceId: REHEARSAL_LAMBDA_ID,
      // The 22:00 billing cutoff splits the first five-minute bucket in half.
      baseHourUtc: '2026-12-18T21:57:30Z',
    });

    const forecast = computeFundingForecast({
      funding: buildPaidFundingZeroCredit(),
      observations: straddlingObs,
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
      horizon,
    });

    expect(forecast.paidExposure?.watermarkOverlapUnknown).toBe(true);
    expect(forecast.paidExposure?.uncoveredEstimatedUsd.displayUsd).toBe('6.28');
    expect(
      forecast.coverage.staleReasons.some((r) => r.includes('straddles billingWatermarkUtc')),
    ).toBe(true);
  });
});

describe('R08 funding snapshot integrity', () => {
  const t = '2026-12-18T22:16:00Z';
  const common = {
    catalog: PRICE_CATALOG_V1, referenceUtc: t,
    observations: buildSpikeObservations({
      prefix: 'funding-spike', resourceId: REHEARSAL_LAMBDA_ID, baseHourUtc: '2026-12-18T22:00:00Z',
    }),
    horizon: {startUtc: t, endUtc: '2026-12-19T10:16:00Z'},
  };
  const free = buildFreeFundingDepletionEarlier(t);
  const project = (funding: unknown) => computeFundingForecast({...common, funding});

  it('keeps ineligible Lambda spend in gross burn without drawing EC2-only credits', () => {
    const result = project({...free, eligibleServices:['aws-ec2'], billingWatermarkUtc:'2026-12-18T22:00:00Z'});
    expect(result.estimatedHourlyBurnUsd.displayUsd).toBe('30.12');
    expect(result.freeRunway?.availableCreditsUsd.displayUsd).toBe('100.00');
    expect(result.freeRunway?.modeledDepletionAtUtc).toBeNull();
  });

  it('prorates only the uncovered part of a bucket and reports uncertainty', () => {
    const result = project({...free, billingWatermarkUtc:'2026-12-18T22:12:30Z'});
    expect(result.freeRunway?.availableCreditsUsd.displayUsd).toBe('98.74');
    expect(result.coverage.status).not.toBe('complete');
    expect(result.freeRunway?.modeledDepletionAtUtc).toBeNull();
  });

  it('counts a repeated grant once and rejects conflicting copies', () => {
    const paid = buildPaidFundingWithExpiringGrant();
    const lot = {...paid.creditLots[0]!, remainingUsd:'10.00'};
    const one = project({...paid, creditLots:[lot]});
    expect(project({...paid, creditLots:[lot,lot]})).toEqual(one);
    expect(() => project({...paid, creditLots:[lot,{...lot,remainingUsd:'11.00'}]})).toThrow(/lot/i);
  });

  it('uses stable distinct revisions for balance, detector and usage changes', () => {
    const original = project(free);
    expect(project({...free,availableCreditsUsd:'15.00'}).forecastId).not.toBe(original.forecastId);
    expect(computeFundingForecast({...common,funding:free,detectorVersion:'revised'}).forecastId).not.toBe(original.forecastId);
    expect(computeFundingForecast({...common,funding:free,observations:[...common.observations].reverse()}).forecastId).toBe(original.forecastId);
  });
});
