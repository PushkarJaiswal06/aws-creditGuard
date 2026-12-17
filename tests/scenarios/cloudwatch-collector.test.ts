import { describe, expect, it } from 'vitest';
import {
  ContractValidationError,
  SCHEMA_VERSION_V1,
  type LambdaUsageObservation,
} from '@credit-guard/contracts';
import {
  WINTER_FEST_REHEARSAL_TARGET,
  adaptAwsSdkCloudWatchSender,
  buildPaginatedSpikeGetMetricDataPages,
  collectLambdaCloudWatchUsage,
  createFixtureCloudWatchClient,
  createPaginatedFixtureCloudWatchClient,
  type GetMetricDataInput,
} from '@credit-guard/collectors';
import {
  PRICE_CATALOG_V1,
  REHEARSAL_LAMBDA_ID,
  buildFreeFundingExpiryEarlier,
  buildPaidFundingZeroCredit,
  buildRehearsalWorkloadIntent,
  computeFundingForecast,
  evaluateLambdaSpikeScenario,
  priceLambdaObservations,
} from '@credit-guard/estimator';

describe('CloudWatch Lambda collector and partial meter coverage gating', () => {
  it('collects paginated read-only CloudWatch buckets, collapses duplicates, excludes unsettled trailing buckets, and drives S02 end-to-end', async () => {
    const capturedInputs: GetMetricDataInput[] = [];
    const pages = buildPaginatedSpikeGetMetricDataPages({
      baseHourUtc: '2026-12-18T22:00:00Z',
      bucketCount: 3,
      includeDuplicateInPage2: true,
      includeUnsettledBucketAtEnd: true,
    });

    const baseClient = createPaginatedFixtureCloudWatchClient(pages);
    const recordingClient = createFixtureCloudWatchClient(async (input) => {
      capturedInputs.push(input);
      return baseClient.getMetricData(input);
    });

    const collected = await collectLambdaCloudWatchUsage({
      client: recordingClient,
      target: WINTER_FEST_REHEARSAL_TARGET,
      queryWindow: {
        startUtc: '2026-12-18T22:00:00Z',
        endUtc: '2026-12-18T22:20:00Z',
      },
      collectedAtUtc: '2026-12-18T22:16:00Z',
      isSynthetic: true,
    });

    // Only bounded read-only GetMetricData calls issued across 2 pages
    expect(capturedInputs).toHaveLength(2);
    expect(capturedInputs[0]?.NextToken).toBeUndefined();
    expect(capturedInputs[1]?.NextToken).toBe('cw-page-2');
    expect(capturedInputs[0]?.MetricDataQueries.map((q) => q.MetricStat?.Metric.MetricName)).toEqual([
      'Invocations',
      'Duration',
    ]);

    expect(collected.observations).toHaveLength(6);
    expect(collected.incompleteObservations).toHaveLength(0);
    expect(collected.coverage.pagesFetched).toBe(2);
    expect(collected.coverage.duplicateSamplesCollapsed).toBe(2);
    expect(collected.coverage.queryStatus).toBe('complete');
    expect(collected.coverage.meterCoverageStatus).toBe('complete');
    expect(collected.coverage.expectedBucketCount).toBe(3);
    expect(collected.coverage.completeBucketCount).toBe(3);
    expect(collected.coverage.unsettledBuckets).toEqual([
      { startUtc: '2026-12-18T22:15:00.000Z', endUtc: '2026-12-18T22:20:00.000Z' },
    ]);
    expect(collected.observations.every((o) => o.source === 'cloudwatch-sweep')).toBe(true);

    // Identical sweep produces identical deterministic per-meter IDs
    const secondClient = createPaginatedFixtureCloudWatchClient(pages);
    const secondSweep = await collectLambdaCloudWatchUsage({
      client: secondClient,
      target: WINTER_FEST_REHEARSAL_TARGET,
      queryWindow: {
        startUtc: '2026-12-18T22:00:00Z',
        endUtc: '2026-12-18T22:20:00Z',
      },
      collectedAtUtc: '2026-12-18T22:16:00Z',
      isSynthetic: true,
    });
    expect(secondSweep.observations.map((o) => o.observationId)).toEqual(
      collected.observations.map((o) => o.observationId),
    );
    expect(secondSweep.observations.map((o) => o.sourceEventId)).toEqual(
      collected.observations.map((o) => o.sourceEventId),
    );

    // End-to-end detector flow post-rehearsal -> dry-run Ask proposal
    const refUtc = '2026-12-18T22:16:00Z';
    const postRehearsal = evaluateLambdaSpikeScenario({
      observations: collected.observations,
      intent: buildRehearsalWorkloadIntent({ referenceUtc: refUtc }),
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
      collectionCoverage: collected.coverage,
      additionalEvidence: [collected.evidence],
    });

    expect(postRehearsal.incident.status).toBe('awaiting-approval');
    expect(postRehearsal.incident.meterCoverage?.status).toBe('complete');
    expect(postRehearsal.incident.evidenceIds).toContain(collected.evidence.evidenceId);
    expect(postRehearsal.incident.baselineComparison.observedHourlyCostUsd.displayUsd).toBe('30.12');
    expect(postRehearsal.proposal).not.toBeNull();
    expect(postRehearsal.proposal?.dryRun).toBe(true);
    expect(postRehearsal.proposal?.expectedEffects.estimatedAvoidableCostUsd.displayUsd).toBe(
      '359.99',
    );

    // Same CloudWatch sweep during protected livestream window -> preserves protected workload
    const liveCollected = await collectLambdaCloudWatchUsage({
      client: createPaginatedFixtureCloudWatchClient(
        buildPaginatedSpikeGetMetricDataPages({
          baseHourUtc: '2026-12-18T18:30:00Z',
          bucketCount: 3,
        }),
      ),
      target: WINTER_FEST_REHEARSAL_TARGET,
      queryWindow: {
        startUtc: '2026-12-18T18:30:00Z',
        endUtc: '2026-12-18T18:45:00Z',
      },
      collectedAtUtc: '2026-12-18T18:46:00Z',
      isSynthetic: true,
    });
    const duringLivestream = evaluateLambdaSpikeScenario({
      observations: liveCollected.observations,
      intent: buildRehearsalWorkloadIntent({ referenceUtc: '2026-12-18T18:46:00Z' }),
      catalog: PRICE_CATALOG_V1,
      referenceUtc: '2026-12-18T18:46:00Z',
      collectionCoverage: liveCollected.coverage,
      additionalEvidence: [liveCollected.evidence],
    });
    expect(duringLivestream.incident.status).toBe('protected-preserved');
    expect(duringLivestream.proposal).toBeNull();
  });

  it('deduplicates overlapping CloudWatch sweeps through the detector and rejects conflicting duplicate datapoints', async () => {
    const sweep1 = await collectLambdaCloudWatchUsage({
      client: createPaginatedFixtureCloudWatchClient(
        buildPaginatedSpikeGetMetricDataPages({
          baseHourUtc: '2026-12-18T22:00:00Z',
          bucketCount: 3,
        }),
      ),
      target: WINTER_FEST_REHEARSAL_TARGET,
      queryWindow: {
        startUtc: '2026-12-18T22:00:00Z',
        endUtc: '2026-12-18T22:15:00Z',
      },
      collectedAtUtc: '2026-12-18T22:15:30Z',
      isSynthetic: true,
    });

    const overlappingSweep2 = await collectLambdaCloudWatchUsage({
      client: createPaginatedFixtureCloudWatchClient(
        buildPaginatedSpikeGetMetricDataPages({
          baseHourUtc: '2026-12-18T22:05:00Z',
          bucketCount: 2,
        }),
      ),
      target: WINTER_FEST_REHEARSAL_TARGET,
      queryWindow: {
        startUtc: '2026-12-18T22:05:00Z',
        endUtc: '2026-12-18T22:15:00Z',
      },
      collectedAtUtc: '2026-12-18T22:16:00Z',
      isSynthetic: true,
    });

    const combined = [...sweep1.observations, ...overlappingSweep2.observations];
    const result = evaluateLambdaSpikeScenario({
      observations: combined,
      intent: buildRehearsalWorkloadIntent({ referenceUtc: '2026-12-18T22:16:00Z' }),
      catalog: PRICE_CATALOG_V1,
      referenceUtc: '2026-12-18T22:16:00Z',
    });

    expect(result.pricing.deduplication.accepted).toHaveLength(6);
    expect(result.pricing.deduplication.duplicateCount).toBe(4);
    expect(result.pricing.requestCostUsd.exactUsd).toBe('0.03');
    expect(result.pricing.durationCostUsd.exactUsd).toBe('7.500015');
    expect(result.pricing.totalCostUsd.displayUsd).toBe('7.53');
    expect(result.incident.baselineComparison.observedHourlyCostUsd.displayUsd).toBe('30.12');
    expect(result.incident.status).toBe('awaiting-approval');

    // Conflicting values for the same bucket within one sweep -> error & quarantined
    const conflictingClient = createFixtureCloudWatchClient(async () => ({
      MetricDataResults: [
        {
          Id: 'lambda_requests',
          StatusCode: 'Complete',
          Timestamps: [new Date('2026-12-18T22:00:00Z'), new Date('2026-12-18T22:00:00Z')],
          Values: [50_000, 75_000],
        },
        {
          Id: 'lambda_duration',
          StatusCode: 'Complete',
          Timestamps: [new Date('2026-12-18T22:00:00Z')],
          Values: [150_000_000],
        },
      ],
    }));

    const conflictCollection = await collectLambdaCloudWatchUsage({
      client: conflictingClient,
      target: WINTER_FEST_REHEARSAL_TARGET,
      queryWindow: {
        startUtc: '2026-12-18T22:00:00Z',
        endUtc: '2026-12-18T22:05:00Z',
      },
      collectedAtUtc: '2026-12-18T22:06:00Z',
      isSynthetic: true,
    });
    expect(conflictCollection.coverage.queryStatus).toBe('error');
    expect(conflictCollection.coverage.incompleteBuckets.length).toBeGreaterThanOrEqual(1);
    const conflictEval = evaluateLambdaSpikeScenario({
      observations: conflictCollection.observations,
      intent: buildRehearsalWorkloadIntent({ referenceUtc: '2026-12-18T22:06:00Z' }),
      catalog: PRICE_CATALOG_V1,
      referenceUtc: '2026-12-18T22:06:00Z',
      collectionCoverage: conflictCollection.coverage,
    });
    expect(conflictEval.incident.status).toBe('insufficient-evidence');
    expect(conflictEval.proposal).toBeNull();
  });

  it('blocks proposals on delayed telemetry and unsettled-only sweeps', async () => {
    // 1. Delayed telemetry (buckets older than maxObservationAgeSeconds=900 at referenceUtc)
    const delayedClient = createPaginatedFixtureCloudWatchClient(
      buildPaginatedSpikeGetMetricDataPages({
        baseHourUtc: '2026-12-18T21:30:00Z',
        bucketCount: 3,
      }),
    );
    const delayed = await collectLambdaCloudWatchUsage({
      client: delayedClient,
      target: WINTER_FEST_REHEARSAL_TARGET,
      queryWindow: {
        startUtc: '2026-12-18T21:30:00Z',
        endUtc: '2026-12-18T21:45:00Z',
      },
      collectedAtUtc: '2026-12-18T22:16:00Z',
      isSynthetic: true,
    });
    const delayedIncident = evaluateLambdaSpikeScenario({
      observations: delayed.observations,
      intent: buildRehearsalWorkloadIntent({ referenceUtc: '2026-12-18T22:16:00Z' }),
      catalog: PRICE_CATALOG_V1,
      referenceUtc: '2026-12-18T22:16:00Z',
      collectionCoverage: delayed.coverage,
    });
    expect(delayedIncident.incident.status).toBe('insufficient-evidence');
    expect(delayedIncident.proposal).toBeNull();
    expect(
      delayedIncident.incident.blockedReasons.some((r) => r.includes('Usage telemetry is stale')),
    ).toBe(true);

    // 2. Unsettled-only bucket -> zero completed observations -> no proposal
    const unsettledOnlyClient = createFixtureCloudWatchClient(async () => ({
      MetricDataResults: [
        {
          Id: 'lambda_requests',
          StatusCode: 'Complete',
          Timestamps: [new Date('2026-12-18T22:15:00Z')],
          Values: [50_000],
        },
        {
          Id: 'lambda_duration',
          StatusCode: 'Complete',
          Timestamps: [new Date('2026-12-18T22:15:00Z')],
          Values: [150_000_000],
        },
      ],
    }));
    const unsettled = await collectLambdaCloudWatchUsage({
      client: unsettledOnlyClient,
      target: WINTER_FEST_REHEARSAL_TARGET,
      queryWindow: {
        startUtc: '2026-12-18T22:15:00Z',
        endUtc: '2026-12-18T22:20:00Z',
      },
      collectedAtUtc: '2026-12-18T22:16:00Z',
      isSynthetic: true,
    });
    expect(unsettled.observations).toHaveLength(0);
    expect(unsettled.coverage.unsettledBuckets).toHaveLength(1);
    expect(unsettled.coverage.meterCoverageStatus).toBe('missing');

    const unsettledEval = evaluateLambdaSpikeScenario({
      observations: unsettled.observations,
      intent: buildRehearsalWorkloadIntent({ referenceUtc: '2026-12-18T22:16:00Z' }),
      catalog: PRICE_CATALOG_V1,
      referenceUtc: '2026-12-18T22:16:00Z',
      collectionCoverage: unsettled.coverage,
    });
    expect(unsettledEval.incident.status).toBe('insufficient-evidence');
    expect(unsettledEval.proposal).toBeNull();
  });

  it('makes partial meter coverage explicit and keeps incomplete observations out of proposals and Free runway', async () => {
    const refUtc = '2026-12-18T22:16:00Z';

    // Case A: Invocations arrives for 3 buckets, Duration only arrives for 2 buckets (missing bucket 3)
    const partialMeterClient = createFixtureCloudWatchClient(async () => ({
      MetricDataResults: [
        {
          Id: 'lambda_requests',
          StatusCode: 'Complete',
          Timestamps: [
            new Date('2026-12-18T22:00:00Z'),
            new Date('2026-12-18T22:05:00Z'),
            new Date('2026-12-18T22:10:00Z'),
          ],
          Values: [50_000, 50_000, 50_000],
        },
        {
          Id: 'lambda_duration',
          StatusCode: 'Complete',
          Timestamps: [new Date('2026-12-18T22:00:00Z'), new Date('2026-12-18T22:05:00Z')],
          Values: [150_000_000, 150_000_000],
        },
      ],
    }));

    const partialResult = await collectLambdaCloudWatchUsage({
      client: partialMeterClient,
      target: WINTER_FEST_REHEARSAL_TARGET,
      queryWindow: {
        startUtc: '2026-12-18T22:00:00Z',
        endUtc: '2026-12-18T22:15:00Z',
      },
      collectedAtUtc: refUtc,
      isSynthetic: true,
    });

    expect(partialResult.coverage.meterCoverageStatus).toBe('partial');
    expect(partialResult.coverage.completeBucketCount).toBe(2);
    expect(partialResult.coverage.partialMeterBuckets).toHaveLength(1);
    expect(partialResult.coverage.partialMeterBuckets[0]?.missingMeters).toEqual(['lambda-duration']);

    const partialEval = evaluateLambdaSpikeScenario({
      observations: partialResult.observations,
      intent: buildRehearsalWorkloadIntent({ referenceUtc: refUtc }),
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
      collectionCoverage: partialResult.coverage,
      additionalEvidence: [partialResult.evidence],
    });
    expect(partialEval.incident.status).toBe('insufficient-evidence');
    expect(partialEval.proposal).toBeNull();
    expect(partialEval.incident.meterCoverage?.status).toBe('partial');
    // Partial bucket [22:10, 22:15) excluded from cost extrapolation (only 2 complete buckets = 10 min = 0.1666...h)
    expect(partialEval.incident.baselineComparison.observedDurationHours).toBe('0.166666666667');
    expect(
      partialEval.incident.blockedReasons.some((r) => r.includes('Partial Lambda meter coverage')),
    ).toBe(true);

    // Free runway must mark incomplete-coverage rather than computing artificially long runway
    const freeForecast = computeFundingForecast({
      funding: buildFreeFundingExpiryEarlier(refUtc),
      observations: partialResult.observations,
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
      horizon: { startUtc: refUtc, endUtc: '2026-12-19T10:16:00Z' },
      collectionCoverage: partialResult.coverage,
    });
    expect(freeForecast.coverage.status).toBe('partial');
    expect(freeForecast.coverage.meterCoverageStatus).toBe('partial');
    expect(freeForecast.freeRunway?.runwayStatus).toBe('incomplete-coverage');
    expect(freeForecast.freeRunway?.limitingFactor).toBe('incomplete-coverage');
    expect(freeForecast.freeRunway?.modeledDepletionAtUtc).toBeNull();

    // Case B: Final page reports StatusCode: 'PartialData' on Duration -> kept out of observations
    const partialDataClient = createFixtureCloudWatchClient(async () => ({
      MetricDataResults: [
        {
          Id: 'lambda_requests',
          StatusCode: 'Complete',
          Timestamps: [new Date('2026-12-18T22:00:00Z')],
          Values: [50_000],
        },
        {
          Id: 'lambda_duration',
          StatusCode: 'PartialData',
          Timestamps: [new Date('2026-12-18T22:00:00Z')],
          Values: [150_000_000],
        },
      ],
    }));

    const partialDataResult = await collectLambdaCloudWatchUsage({
      client: partialDataClient,
      target: WINTER_FEST_REHEARSAL_TARGET,
      queryWindow: {
        startUtc: '2026-12-18T22:00:00Z',
        endUtc: '2026-12-18T22:05:00Z',
      },
      collectedAtUtc: refUtc,
      isSynthetic: true,
    });
    expect(partialDataResult.coverage.queryStatus).toBe('partial');
    expect(partialDataResult.observations).toHaveLength(1);
    expect(partialDataResult.incompleteObservations).toHaveLength(1);
    expect(partialDataResult.incompleteObservations[0]?.completeness).toBe('partial');

    const partialDataEval = evaluateLambdaSpikeScenario({
      observations: partialDataResult.observations,
      intent: buildRehearsalWorkloadIntent({ referenceUtc: refUtc }),
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
      collectionCoverage: partialDataResult.coverage,
    });
    expect(partialDataEval.incident.status).toBe('insufficient-evidence');
    expect(partialDataEval.proposal).toBeNull();

    // Case C: Directly feeding a 'partial' observation into priceLambdaObservations / detector excludes it from totals & proposals
    const directPartialObs: LambdaUsageObservation[] = [
      ...partialDataResult.observations,
      ...partialDataResult.incompleteObservations,
    ];
    const pricedDirect = priceLambdaObservations({
      observations: directPartialObs,
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
    });
    expect(pricedDirect.meterCoverage.status).toBe('partial');
    expect(pricedDirect.meterCoverage.incompleteObservationIds).toEqual([
      partialDataResult.incompleteObservations[0]!.observationId,
    ]);
    expect(pricedDirect.durationCostUsd.exactUsd).toBe('0.00');

    const directEval = evaluateLambdaSpikeScenario({
      observations: directPartialObs,
      intent: buildRehearsalWorkloadIntent({ referenceUtc: refUtc }),
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
    });
    expect(directEval.incident.status).toBe('insufficient-evidence');
    expect(directEval.proposal).toBeNull();
  });

  it('handles missing all datapoints, InternalError, pagination truncation, and malformed AWS payloads safely', async () => {
    const refUtc = '2026-12-18T22:16:00Z';

    // 1. Missing all datapoints
    const emptyClient = createFixtureCloudWatchClient(async () => ({
      MetricDataResults: [
        { Id: 'lambda_requests', StatusCode: 'Complete', Timestamps: [], Values: [] },
        { Id: 'lambda_duration', StatusCode: 'Complete', Timestamps: [], Values: [] },
      ],
    }));
    const emptyCollected = await collectLambdaCloudWatchUsage({
      client: emptyClient,
      target: WINTER_FEST_REHEARSAL_TARGET,
      queryWindow: {
        startUtc: '2026-12-18T22:00:00Z',
        endUtc: '2026-12-18T22:15:00Z',
      },
      collectedAtUtc: refUtc,
      isSynthetic: true,
    });
    expect(emptyCollected.coverage.meterCoverageStatus).toBe('missing');
    expect(emptyCollected.coverage.missingBuckets).toHaveLength(3);

    const emptyEval = evaluateLambdaSpikeScenario({
      observations: emptyCollected.observations,
      intent: buildRehearsalWorkloadIntent({ referenceUtc: refUtc }),
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
      collectionCoverage: emptyCollected.coverage,
    });
    expect(emptyEval.incident.status).toBe('insufficient-evidence');
    expect(emptyEval.proposal).toBeNull();

    // 2. InternalError + pagination budget cap
    const truncatedClient = createFixtureCloudWatchClient(async () => ({
      NextToken: 'still-more',
      MetricDataResults: [
        {
          Id: 'lambda_requests',
          StatusCode: 'PartialData',
          Timestamps: [new Date('2026-12-18T22:00:00Z')],
          Values: [50_000],
        },
        {
          Id: 'lambda_duration',
          StatusCode: 'InternalError',
          Messages: [{ Code: 'ServiceError', Value: 'Simulated CloudWatch fault' }],
          Timestamps: [],
          Values: [],
        },
      ],
    }));
    const truncated = await collectLambdaCloudWatchUsage({
      client: truncatedClient,
      target: WINTER_FEST_REHEARSAL_TARGET,
      queryWindow: {
        startUtc: '2026-12-18T22:00:00Z',
        endUtc: '2026-12-18T22:15:00Z',
      },
      collectedAtUtc: refUtc,
      maxPages: 2,
      isSynthetic: true,
    });
    expect(truncated.coverage.pagesFetched).toBe(2);
    expect(truncated.coverage.queryStatus).toBe('error');
    expect(truncated.observations).toHaveLength(0);

    // 3. Rejects raw 12-digit account ID at target validation boundary & adapts AWS SDK sender shape
    await expect(
      collectLambdaCloudWatchUsage({
        client: emptyClient,
        target: { ...WINTER_FEST_REHEARSAL_TARGET, accountAlias: '123456789012' },
        queryWindow: {
          startUtc: '2026-12-18T22:00:00Z',
          endUtc: '2026-12-18T22:15:00Z',
        },
        collectedAtUtc: refUtc,
      }),
    ).rejects.toThrow(ContractValidationError);

    const adaptedClient = adaptAwsSdkCloudWatchSender(
      {
        async send(cmd: { readonly input: GetMetricDataInput }) {
          expect(cmd.input.MetricDataQueries).toHaveLength(2);
          return {
            MetricDataResults: [
              {
                Id: 'lambda_requests',
                StatusCode: 'Complete',
                Timestamps: [new Date('2026-12-18T22:00:00Z')],
                Values: [10_000],
              },
              {
                Id: 'lambda_duration',
                StatusCode: 'Complete',
                Timestamps: [new Date('2026-12-18T22:00:00Z')],
                Values: [1_000_000],
              },
            ],
          };
        },
      },
      (input) => ({ input }),
    );
    const adaptedResult = await collectLambdaCloudWatchUsage({
      client: adaptedClient,
      target: {
        ...WINTER_FEST_REHEARSAL_TARGET,
        schemaVersion: SCHEMA_VERSION_V1,
        allocatedMemoryMb: 512,
        resourceId: REHEARSAL_LAMBDA_ID,
      },
      queryWindow: {
        startUtc: '2026-12-18T22:00:00Z',
        endUtc: '2026-12-18T22:05:00Z',
      },
      collectedAtUtc: refUtc,
      isSynthetic: true,
    });
    expect(adaptedResult.coverage.completeBucketCount).toBe(1);
    expect(adaptedResult.observations).toHaveLength(2);
  });

  it('distinguishes a reported zero meter pair from a missing meter or missing trailing bucket', async () => {
    const refUtc = '2026-12-18T22:16:00Z';
    const queryWindow = {
      startUtc: '2026-12-18T22:00:00Z',
      endUtc: '2026-12-18T22:15:00Z',
    };
    const timestamps = [
      new Date('2026-12-18T22:00:00Z'),
      new Date('2026-12-18T22:05:00Z'),
      new Date('2026-12-18T22:10:00Z'),
    ];

    // 1. Reported zero across both meters -> complete meter coverage, zero burn bounded by expiry
    const reportedZeroClient = createFixtureCloudWatchClient(async () => ({
      MetricDataResults: [
        { Id: 'lambda_requests', StatusCode: 'Complete', Timestamps: timestamps, Values: [0, 0, 0] },
        { Id: 'lambda_duration', StatusCode: 'Complete', Timestamps: timestamps, Values: [0, 0, 0] },
      ],
    }));
    const zeroCollected = await collectLambdaCloudWatchUsage({
      client: reportedZeroClient,
      target: WINTER_FEST_REHEARSAL_TARGET,
      queryWindow,
      collectedAtUtc: refUtc,
      isSynthetic: true,
    });
    expect(zeroCollected.observations).toHaveLength(6);
    expect(zeroCollected.coverage.meterCoverageStatus).toBe('complete');
    expect(zeroCollected.coverage.missingBuckets).toHaveLength(0);
    expect(zeroCollected.coverage.partialMeterBuckets).toHaveLength(0);

    const zeroDetector = evaluateLambdaSpikeScenario({
      observations: zeroCollected.observations,
      intent: buildRehearsalWorkloadIntent({ referenceUtc: refUtc }),
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
      collectionCoverage: zeroCollected.coverage,
    });
    expect(zeroDetector.incident.status).toBe('below-threshold');
    expect(zeroDetector.incident.meterCoverage?.status).toBe('complete');
    expect(zeroDetector.proposal).toBeNull();

    const zeroFreeRunway = computeFundingForecast({
      funding: buildFreeFundingExpiryEarlier(refUtc),
      observations: zeroCollected.observations,
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
      horizon: { startUtc: refUtc, endUtc: '2026-12-19T10:16:00Z' },
      collectionCoverage: zeroCollected.coverage,
    });
    expect(zeroFreeRunway.freeRunway?.runwayStatus).toBe('bounded-by-expiry-zero-burn');
    expect(zeroFreeRunway.freeRunway?.limitingFactor).toBe('plan-expiry');

    // 2. Zero invocations reported while Duration meter is completely missing -> partial meter coverage
    const missingDurationClient = createFixtureCloudWatchClient(async () => ({
      MetricDataResults: [
        { Id: 'lambda_requests', StatusCode: 'Complete', Timestamps: timestamps, Values: [0, 0, 0] },
        { Id: 'lambda_duration', StatusCode: 'Complete', Timestamps: [], Values: [] },
      ],
    }));
    const missingMeterCollected = await collectLambdaCloudWatchUsage({
      client: missingDurationClient,
      target: WINTER_FEST_REHEARSAL_TARGET,
      queryWindow,
      collectedAtUtc: refUtc,
      isSynthetic: true,
    });
    expect(missingMeterCollected.coverage.meterCoverageStatus).toBe('partial');
    expect(missingMeterCollected.coverage.missingMeters).toEqual(['lambda-duration']);
    expect(missingMeterCollected.coverage.partialMeterBuckets).toHaveLength(3);

    const missingMeterDetector = evaluateLambdaSpikeScenario({
      observations: missingMeterCollected.observations,
      intent: buildRehearsalWorkloadIntent({ referenceUtc: refUtc }),
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
      collectionCoverage: missingMeterCollected.coverage,
    });
    expect(missingMeterDetector.incident.status).toBe('insufficient-evidence');
    expect(missingMeterDetector.incident.meterCoverage?.status).toBe('partial');
    expect(missingMeterDetector.proposal).toBeNull();

    const missingMeterFree = computeFundingForecast({
      funding: buildFreeFundingExpiryEarlier(refUtc),
      observations: missingMeterCollected.observations,
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
      horizon: { startUtc: refUtc, endUtc: '2026-12-19T10:16:00Z' },
      collectionCoverage: missingMeterCollected.coverage,
    });
    expect(missingMeterFree.freeRunway?.runwayStatus).toBe('incomplete-coverage');
    expect(missingMeterFree.freeRunway?.limitingFactor).toBe('incomplete-coverage');

    // 3. Missing trailing bucket inside expected sweep + malformed sample rejected
    const missingTrailingClient = createFixtureCloudWatchClient(async () => ({
      MetricDataResults: [
        {
          Id: 'lambda_requests',
          StatusCode: 'Complete',
          Timestamps: timestamps.slice(0, 2),
          Values: [50_000, 50_000],
        },
        {
          Id: 'lambda_duration',
          StatusCode: 'Complete',
          Timestamps: timestamps.slice(0, 2),
          Values: [150_000_000, 150_000_000],
        },
      ],
    }));
    const missingTrailing = await collectLambdaCloudWatchUsage({
      client: missingTrailingClient,
      target: WINTER_FEST_REHEARSAL_TARGET,
      queryWindow,
      collectedAtUtc: refUtc,
      isSynthetic: true,
    });
    expect(missingTrailing.coverage.meterCoverageStatus).toBe('partial');
    expect(missingTrailing.coverage.missingBuckets).toHaveLength(1);
    const missingTrailingDetector = evaluateLambdaSpikeScenario({
      observations: missingTrailing.observations,
      intent: buildRehearsalWorkloadIntent({ referenceUtc: refUtc }),
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
      collectionCoverage: missingTrailing.coverage,
    });
    expect(missingTrailingDetector.incident.status).toBe('insufficient-evidence');
    expect(missingTrailingDetector.proposal).toBeNull();

    const malformedClient = createFixtureCloudWatchClient(async () => ({
      MetricDataResults: [
        {
          Id: 'lambda_requests',
          StatusCode: 'Complete',
          Timestamps: [new Date('2026-12-18T22:00:00Z')],
          Values: [-5],
        },
        {
          Id: 'lambda_duration',
          StatusCode: 'Complete',
          Timestamps: [new Date('2026-12-18T22:00:00Z'), new Date('2026-12-18T22:05:00Z')],
          Values: [150_000_000],
        },
      ],
    }));
    const malformedCollected = await collectLambdaCloudWatchUsage({
      client: malformedClient,
      target: WINTER_FEST_REHEARSAL_TARGET,
      queryWindow,
      collectedAtUtc: refUtc,
      isSynthetic: true,
    });
    expect(malformedCollected.observations).toHaveLength(0);
    expect(malformedCollected.coverage.queryStatus).toBe('error');
    expect(malformedCollected.coverage.incompleteBuckets.length).toBeGreaterThanOrEqual(1);
  });

  it('blocks proposals and flags forecast coverage on structured collection status even when blockedReasons is empty', async () => {
    const refUtc = '2026-12-18T22:16:00Z';
    const completeCollected = await collectLambdaCloudWatchUsage({
      client: createPaginatedFixtureCloudWatchClient(
        buildPaginatedSpikeGetMetricDataPages({
          baseHourUtc: '2026-12-18T22:00:00Z',
          bucketCount: 3,
        }),
      ),
      target: WINTER_FEST_REHEARSAL_TARGET,
      queryWindow: {
        startUtc: '2026-12-18T22:00:00Z',
        endUtc: '2026-12-18T22:15:00Z',
      },
      collectedAtUtc: refUtc,
      isSynthetic: true,
    });

    const silentErrorCoverage = {
      ...completeCollected.coverage,
      queryStatus: 'error' as const,
      blockedReasons: [],
    };

    const detectorRes = evaluateLambdaSpikeScenario({
      observations: completeCollected.observations,
      intent: buildRehearsalWorkloadIntent({ referenceUtc: refUtc }),
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
      collectionCoverage: silentErrorCoverage,
    });

    expect(detectorRes.incident.status).toBe('insufficient-evidence');
    expect(detectorRes.proposal).toBeNull();
    expect(detectorRes.incident.blockedReasons).toContain("CloudWatch query status is 'error'.");
    expect(detectorRes.incident.explanation).toContain("CloudWatch query status is 'error'.");

    const freeForecast = computeFundingForecast({
      funding: buildFreeFundingExpiryEarlier(refUtc),
      observations: completeCollected.observations,
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
      horizon: { startUtc: refUtc, endUtc: '2026-12-19T10:16:00Z' },
      collectionCoverage: silentErrorCoverage,
    });
    expect(freeForecast.coverage.status).toBe('partial');
    expect(freeForecast.coverage.staleReasons).toContain("CloudWatch query status is 'error'.");
    expect(freeForecast.freeRunway?.runwayStatus).toBe('incomplete-coverage');
    expect(freeForecast.freeRunway?.limitingFactor).toBe('incomplete-coverage');

    const paidForecast = computeFundingForecast({
      funding: buildPaidFundingZeroCredit(),
      observations: completeCollected.observations,
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
      horizon: { startUtc: refUtc, endUtc: '2026-12-21T22:16:00Z' },
      collectionCoverage: silentErrorCoverage,
    });
    expect(paidForecast.coverage.status).toBe('partial');
    expect(paidForecast.coverage.staleReasons).toContain("CloudWatch query status is 'error'.");

    // Also block when incompleteBuckets is populated with an empty blockedReasons list
    const silentIncompleteBucketsCoverage = {
      ...completeCollected.coverage,
      incompleteBuckets: [
        {
          interval: {
            startUtc: '2026-12-18T22:10:00.000Z',
            endUtc: '2026-12-18T22:15:00.000Z',
          },
          meter: 'lambda-duration' as const,
          statusCode: 'PartialData' as const,
          reason: 'Late page truncated',
        },
      ],
      blockedReasons: [],
    };
    const bucketStatusDetector = evaluateLambdaSpikeScenario({
      observations: completeCollected.observations,
      intent: buildRehearsalWorkloadIntent({ referenceUtc: refUtc }),
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
      collectionCoverage: silentIncompleteBucketsCoverage,
    });
    expect(bucketStatusDetector.incident.status).toBe('insufficient-evidence');
    expect(bucketStatusDetector.proposal).toBeNull();
    expect(bucketStatusDetector.incident.explanation).toContain('incomplete bucket(s)');
  });

  it('rejects overlapping 1-minute diagnostic and 5-minute CloudWatch sweeps and reconciles partial-then-complete collector samples', async () => {
    const refUtc = '2026-12-18T22:06:00Z';
    const fiveMinSweep = await collectLambdaCloudWatchUsage({
      client: createPaginatedFixtureCloudWatchClient(
        buildPaginatedSpikeGetMetricDataPages({
          baseHourUtc: '2026-12-18T22:00:00Z',
          bucketCount: 1,
        }),
      ),
      target: WINTER_FEST_REHEARSAL_TARGET,
      queryWindow: {
        startUtc: '2026-12-18T22:00:00Z',
        endUtc: '2026-12-18T22:05:00Z',
      },
      collectedAtUtc: refUtc,
      periodSeconds: 300,
      isSynthetic: true,
    });

    const oneMinDiagnosticSweep = await collectLambdaCloudWatchUsage({
      client: createFixtureCloudWatchClient(async () => ({
        MetricDataResults: [
          {
            Id: 'lambda_requests',
            StatusCode: 'Complete',
            Timestamps: [new Date('2026-12-18T22:00:00Z')],
            Values: [10_000],
          },
          {
            Id: 'lambda_duration',
            StatusCode: 'Complete',
            Timestamps: [new Date('2026-12-18T22:00:00Z')],
            Values: [30_000_000],
          },
        ],
      })),
      target: WINTER_FEST_REHEARSAL_TARGET,
      queryWindow: {
        startUtc: '2026-12-18T22:00:00Z',
        endUtc: '2026-12-18T22:05:00Z',
      },
      collectedAtUtc: refUtc,
      periodSeconds: 60,
      isSynthetic: true,
    });

    expect(() =>
      evaluateLambdaSpikeScenario({
        observations: [...fiveMinSweep.observations, ...oneMinDiagnosticSweep.observations],
        intent: buildRehearsalWorkloadIntent({ referenceUtc: refUtc }),
        catalog: PRICE_CATALOG_V1,
        referenceUtc: refUtc,
      }),
    ).toThrow(ContractValidationError);

    // Partial sweep followed by complete sweep reconciles to complete in either order
    const partialSweep = await collectLambdaCloudWatchUsage({
      client: createFixtureCloudWatchClient(async () => ({
        MetricDataResults: [
          {
            Id: 'lambda_requests',
            StatusCode: 'PartialData',
            Timestamps: [new Date('2026-12-18T22:00:00Z')],
            Values: [50_000],
          },
          {
            Id: 'lambda_duration',
            StatusCode: 'Complete',
            Timestamps: [new Date('2026-12-18T22:00:00Z')],
            Values: [150_000_000],
          },
        ],
      })),
      target: WINTER_FEST_REHEARSAL_TARGET,
      queryWindow: {
        startUtc: '2026-12-18T22:00:00Z',
        endUtc: '2026-12-18T22:05:00Z',
      },
      collectedAtUtc: refUtc,
      isSynthetic: true,
    });

    const partialFirstEval = evaluateLambdaSpikeScenario({
      observations: [...partialSweep.incompleteObservations, ...fiveMinSweep.observations],
      intent: buildRehearsalWorkloadIntent({ referenceUtc: refUtc }),
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
    });
    const completeFirstEval = evaluateLambdaSpikeScenario({
      observations: [...fiveMinSweep.observations, ...partialSweep.incompleteObservations],
      intent: buildRehearsalWorkloadIntent({ referenceUtc: refUtc }),
      catalog: PRICE_CATALOG_V1,
      referenceUtc: refUtc,
    });

    expect(partialFirstEval.incident.status).toBe('awaiting-approval');
    expect(completeFirstEval.incident.status).toBe('awaiting-approval');
    expect(partialFirstEval.pricing.totalCostUsd.exactUsd).toBe('2.510005');
    expect(completeFirstEval.pricing.totalCostUsd.exactUsd).toBe('2.510005');
    expect(partialFirstEval.incident.meterCoverage?.status).toBe('complete');
    expect(completeFirstEval.incident.meterCoverage?.status).toBe('complete');
  });
});
