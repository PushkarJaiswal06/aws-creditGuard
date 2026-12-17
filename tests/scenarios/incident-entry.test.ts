import { describe, expect, it } from 'vitest';
import { ContractValidationError } from '@credit-guard/contracts';
import {
  WINTER_FEST_REHEARSAL_TARGET,
  adaptAwsSdkLambdaSenders,
  buildLambdaConfigFixture,
  buildPaginatedSpikeGetMetricDataPages,
  collectLambdaConfiguration,
  createFixtureCloudWatchClient,
  createFixtureLambdaConfigClient,
  createPaginatedFixtureCloudWatchClient,
} from '@credit-guard/collectors';
import {
  PRICE_CATALOG_V1,
  REHEARSAL_LAMBDA_ID,
  buildFreeFundingExpiryEarlier,
  buildPaidFundingZeroCredit,
  buildRehearsalWorkloadIntent,
  evaluateReadOnlyLambdaIncident,
  formatCollectorComparisonMarkdown,
  runCollectorIncidentComparison,
} from '@credit-guard/estimator';

describe('Read-only incident entry point with injectable CloudWatch and Lambda clients', () => {
  it('runs protected, complete, reported-zero, and missing-meter scenarios into Free and Paid forecasts matching synthetic replay', async () => {
    const report = await runCollectorIncidentComparison();

    // 1. Protected livestream spike -> preserved in both Free and Paid modes
    expect(report.protectedLivestreamFree.scope.resourceId).toBe(
      'lambda:winter-fest-livestream-router',
    );
    expect(report.protectedLivestreamFree.incident.status).toBe('protected-preserved');
    expect(report.protectedLivestreamFree.proposal).toBeNull();
    expect(report.protectedLivestreamFree.proposalDecisionReason).toContain('protected');
    expect(report.protectedLivestreamFree.forecast.accountMode).toBe('free');
    expect(report.protectedLivestreamPaid.incident.status).toBe('protected-preserved');
    expect(report.protectedLivestreamPaid.proposal).toBeNull();
    expect(report.protectedLivestreamPaid.forecast.accountMode).toBe('paid');

    // 2. Post-rehearsal complete spike -> dry-run Ask proposal + Free & Paid forecasts match synthetic replay
    const freeRehearsal = report.rehearsalCompleteFreeDepletionEarlier;
    expect(freeRehearsal.isSynthetic).toBe(true);
    expect(freeRehearsal.scope.architecture).toBe('x86_64');
    expect(freeRehearsal.scope.allocatedMemoryMb).toBe(1024);
    expect(freeRehearsal.sourceTimestamps.firstUsageBucketStartUtc).toBe('2026-12-18T22:00:00.000Z');
    expect(freeRehearsal.sourceTimestamps.lastUsageBucketEndUtc).toBe('2026-12-18T22:15:00.000Z');
    expect(freeRehearsal.sourceTimestamps.lambdaConfigObservedAtUtc).toBe('2026-12-18T22:16:00Z');
    expect(freeRehearsal.collection.pagesFetched).toBe(2);
    expect(freeRehearsal.collection.duplicateSamplesCollapsed).toBe(2);
    expect(freeRehearsal.missingCoverage.meterCoverageStatus).toBe('complete');
    expect(freeRehearsal.incident.status).toBe('awaiting-approval');
    expect(freeRehearsal.proposal).not.toBeNull();
    expect(freeRehearsal.proposal?.dryRun).toBe(true);
    expect(freeRehearsal.proposalDecisionReason).toContain('exceeds thresholds');
    expect(freeRehearsal.dryRunCheck?.outcome).toBe('dry-run-no-mutation');
    expect(freeRehearsal.dryRunCheck?.mutated).toBe(false);
    expect(freeRehearsal.forecast.freeRunway?.limitingFactor).toBe('credit-depletion');
    expect(freeRehearsal.cappedForecast?.scenario).toBe('proposed-cap');

    // Parity with existing synthetic replay
    const paidRehearsal = report.rehearsalCompletePaidZeroCredit;
    const replay = report.syntheticReplayComparison;
    expect(paidRehearsal.incident.baselineComparison.observedHourlyCostUsd.displayUsd).toBe(
      replay.run2PostRehearsal.incident.baselineComparison.observedHourlyCostUsd.displayUsd,
    );
    expect(paidRehearsal.proposal?.expectedEffects.estimatedAvoidableCostUsd.displayUsd).toBe(
      replay.run2PostRehearsal.proposal.expectedEffects.estimatedAvoidableCostUsd.displayUsd,
    );
    expect(paidRehearsal.forecast.paidExposure?.projectedNetCashExposureUsd.displayUsd).toBe(
      replay.paidZeroCreditBaseline.paidExposure?.projectedNetCashExposureUsd.displayUsd,
    );
    expect(paidRehearsal.cappedForecast?.modeledAvoidableSpendUsd?.displayUsd).toBe(
      replay.paidZeroCreditWithProposedCap.modeledAvoidableSpendUsd?.displayUsd,
    );
    expect(
      report.rehearsalCompletePaidExpiringGrant.forecast.paidExposure?.forfeitedExpiredGrantUsd
        .displayUsd,
    ).toBe('169.59');

    // 3. Reported-zero complete telemetry -> distinct from missing meter
    expect(report.reportedZeroFree.missingCoverage.meterCoverageStatus).toBe('complete');
    expect(report.reportedZeroFree.missingCoverage.missingMeters).toEqual([]);
    expect(report.reportedZeroFree.incident.status).toBe('below-threshold');
    expect(report.reportedZeroFree.proposal).toBeNull();
    expect(report.reportedZeroFree.proposalDecisionReason).toContain('verified zero usage');
    expect(report.reportedZeroFree.forecast.freeRunway?.runwayStatus).toBe(
      'bounded-by-expiry-zero-burn',
    );
    expect(report.reportedZeroFree.forecast.freeRunway?.limitingFactor).toBe('plan-expiry');

    // 4. Missing-meter partial coverage -> no proposal, explicit missing coverage in Free and Paid
    expect(report.missingMeterFree.missingCoverage.meterCoverageStatus).toBe('partial');
    expect(report.missingMeterFree.missingCoverage.missingMeters).toEqual(['lambda-duration']);
    expect(report.missingMeterFree.missingCoverage.partialMeterBuckets).toHaveLength(3);
    expect(report.missingMeterFree.incident.status).toBe('insufficient-evidence');
    expect(report.missingMeterFree.proposal).toBeNull();
    expect(report.missingMeterFree.proposalDecisionReason).toContain('incomplete or stale evidence');
    expect(report.missingMeterFree.forecast.freeRunway?.runwayStatus).toBe('incomplete-coverage');
    expect(report.missingMeterFree.forecast.freeRunway?.modeledDepletionAtUtc).toBeNull();

    expect(report.missingMeterPaid.incident.status).toBe('insufficient-evidence');
    expect(report.missingMeterPaid.proposal).toBeNull();
    expect(report.missingMeterPaid.forecast.coverage.status).toBe('partial');
    expect(report.missingMeterPaid.forecast.coverage.meterCoverageStatus).toBe('partial');

    const markdown = formatCollectorComparisonMarkdown(report);
    expect(markdown).toContain('Protected Livestream Spike');
    expect(markdown).toContain('Reported-Zero Complete Telemetry');
    expect(markdown).toContain('Missing Duration Meter');
    expect(markdown).toContain('Synthetic Replay Parity Check');
  });

  it('validates read-only Lambda configuration adapter, distinguishes absent vs zero concurrency, and enforces scope', async () => {
    const refUtc = '2026-12-18T22:16:00Z';
    const adaptedLambda = adaptAwsSdkLambdaSenders(
      {
        async send(cmd: { readonly kind: 'cfg' | 'conc'; readonly FunctionName: string }) {
          if (cmd.kind === 'cfg') {
            return {
              FunctionName: cmd.FunctionName,
              FunctionArn: `arn:aws:lambda:us-east-1:123456789012:function:${cmd.FunctionName}`,
              MemorySize: 512,
              Architectures: ['arm64'],
              RevisionId: 'cfg-rev-99',
              LastModified: '2026-12-18T22:00:00.000Z',
            };
          }
          return {
            ReservedConcurrentExecutions: 0,
          };
        },
      },
      {
        createGetFunctionConfigurationCommand: (input) => ({
          kind: 'cfg' as const,
          FunctionName: input.FunctionName,
        }),
        createGetFunctionConcurrencyCommand: (input) => ({
          kind: 'conc' as const,
          FunctionName: input.FunctionName,
        }),
      },
    );

    const cfg = await collectLambdaConfiguration({
      client: adaptedLambda,
      accountAlias: 'winter-fest-demo',
      region: 'us-east-1',
      functionName: WINTER_FEST_REHEARSAL_TARGET.functionName,
      resourceId: WINTER_FEST_REHEARSAL_TARGET.resourceId,
      collectedAtUtc: refUtc,
      isSynthetic: true,
    });
    expect(cfg.architecture).toBe('arm64');
    expect(cfg.allocatedMemoryMb).toBe(512);
    expect(cfg.reservedConcurrentExecutions).toBe(0);
    expect(cfg.configVersion).toBe('cfg-rev-99');

    // Absent concurrency returns null (distinct from 0)
    const absentClient = createFixtureLambdaConfigClient(buildLambdaConfigFixture());
    const unreservedCfg = await collectLambdaConfiguration({
      client: absentClient,
      accountAlias: 'winter-fest-demo',
      region: 'us-east-1',
      functionName: WINTER_FEST_REHEARSAL_TARGET.functionName,
      resourceId: WINTER_FEST_REHEARSAL_TARGET.resourceId,
      collectedAtUtc: refUtc,
      isSynthetic: true,
    });
    expect(unreservedCfg.reservedConcurrentExecutions).toBeNull();

    // ARN pointing to another region fails closed with ScopeMismatch
    const wrongRegionLambda = createFixtureLambdaConfigClient(
      buildLambdaConfigFixture({ region: 'eu-west-1' }),
    );
    await expect(
      evaluateReadOnlyLambdaIncident({
        cloudWatchClient: createFixtureCloudWatchClient(async () => ({ MetricDataResults: [] })),
        lambdaConfigClient: wrongRegionLambda,
        functionName: WINTER_FEST_REHEARSAL_TARGET.functionName,
        intent: buildRehearsalWorkloadIntent({ referenceUtc: refUtc }),
        funding: buildFreeFundingExpiryEarlier(refUtc),
        queryWindow: { startUtc: '2026-12-18T22:00:00Z', endUtc: '2026-12-18T22:15:00Z' },
        collectedAtUtc: refUtc,
        forecastHorizon: { startUtc: refUtc, endUtc: '2026-12-19T10:16:00Z' },
      }),
    ).rejects.toThrow(ContractValidationError);
  });

  it('rejects mismatched functionName and resourceId before calling either AWS client and validates runtime AWS account ID', async () => {
    const refUtc = '2026-12-18T22:16:00Z';
    let lambdaCalls = 0;
    let cwCalls = 0;

    const spyLambdaClient = {
      async getFunctionConfiguration() {
        lambdaCalls += 1;
        return buildLambdaConfigFixture({ functionName: 'winter-fest-livestream-router' })
          .configuration;
      },
      async getFunctionConcurrency() {
        lambdaCalls += 1;
        return {};
      },
    };
    const spyCwClient = createFixtureCloudWatchClient(async () => {
      cwCalls += 1;
      return { MetricDataResults: [] };
    });

    await expect(
      evaluateReadOnlyLambdaIncident({
        cloudWatchClient: spyCwClient,
        lambdaConfigClient: spyLambdaClient,
        functionName: 'winter-fest-livestream-router',
        intent: buildRehearsalWorkloadIntent({
          referenceUtc: refUtc,
          protectionStatus: 'opted-in',
          resourceId: REHEARSAL_LAMBDA_ID,
        }),
        funding: buildFreeFundingExpiryEarlier(refUtc),
        queryWindow: { startUtc: '2026-12-18T22:00:00Z', endUtc: '2026-12-18T22:15:00Z' },
        collectedAtUtc: refUtc,
        forecastHorizon: { startUtc: refUtc, endUtc: '2026-12-19T10:16:00Z' },
      }),
    ).rejects.toThrow(ContractValidationError);

    expect(lambdaCalls).toBe(0);
    expect(cwCalls).toBe(0);

    // Concrete AWS runtime boundary rejects account ID mismatch without leaking 12-digit IDs
    const accountMismatchClient = createFixtureLambdaConfigClient(
      buildLambdaConfigFixture({ accountId: '111122223333' }),
    );
    await expect(
      evaluateReadOnlyLambdaIncident({
        cloudWatchClient: spyCwClient,
        lambdaConfigClient: accountMismatchClient,
        functionName: WINTER_FEST_REHEARSAL_TARGET.functionName,
        expectedAwsAccountId: '999988887777',
        intent: buildRehearsalWorkloadIntent({ referenceUtc: refUtc }),
        funding: buildFreeFundingExpiryEarlier(refUtc),
        queryWindow: { startUtc: '2026-12-18T22:00:00Z', endUtc: '2026-12-18T22:15:00Z' },
        collectedAtUtc: refUtc,
        forecastHorizon: { startUtc: refUtc, endUtc: '2026-12-19T10:16:00Z' },
      }),
    ).rejects.toThrow(ContractValidationError);
  });

  it('proposes a cap only when current reserved concurrency is absent or above proposedCapConcurrency, preserving zero, below, and equal settings', async () => {
    const refUtc = '2026-12-18T22:16:00Z';
    const postPages = buildPaginatedSpikeGetMetricDataPages({
      baseHourUtc: '2026-12-18T22:00:00Z',
      bucketCount: 3,
    });
    const baseParams = {
      functionName: WINTER_FEST_REHEARSAL_TARGET.functionName,
      intent: buildRehearsalWorkloadIntent({ referenceUtc: refUtc, protectionStatus: 'opted-in' }),
      funding: buildPaidFundingZeroCredit(),
      catalog: PRICE_CATALOG_V1,
      queryWindow: { startUtc: '2026-12-18T22:00:00Z', endUtc: '2026-12-18T22:15:00Z' },
      collectedAtUtc: refUtc,
      forecastHorizon: { startUtc: refUtc, endUtc: '2026-12-21T22:16:00Z' },
    } as const;

    for (const allowedCurrent of [undefined, 5] as const) {
      const res = await evaluateReadOnlyLambdaIncident({
        ...baseParams,
        cloudWatchClient: createPaginatedFixtureCloudWatchClient(postPages),
        lambdaConfigClient: createFixtureLambdaConfigClient(
          buildLambdaConfigFixture({ reservedConcurrentExecutions: allowedCurrent }),
        ),
      });
      expect(res.incident.status).toBe('awaiting-approval');
      expect(res.proposal).not.toBeNull();
      expect(res.proposal?.parameters.reservedConcurrentExecutions).toBe(2);
      expect(res.proposal?.observedPreState.reservedConcurrentExecutions).toBe(
        allowedCurrent ?? null,
      );
      expect(res.cappedForecast).not.toBeNull();
    }

    for (const preservedCurrent of [0, 1, 2] as const) {
      const res = await evaluateReadOnlyLambdaIncident({
        ...baseParams,
        cloudWatchClient: createPaginatedFixtureCloudWatchClient(postPages),
        lambdaConfigClient: createFixtureLambdaConfigClient(
          buildLambdaConfigFixture({ reservedConcurrentExecutions: preservedCurrent }),
        ),
      });
      expect(res.incident.status).toBe('open');
      expect(res.proposal).toBeNull();
      expect(res.cappedForecast).toBeNull();
      expect(res.dryRunCheck).toBeNull();
      expect(res.incident.explanation).toContain(`(${preservedCurrent})`);
      expect(res.proposalDecisionReason).toContain(`(${preservedCurrent})`);
      expect(res.incident.blockedReasons.some((r) => r.includes('preserving existing setting'))).toBe(
        true,
      );
    }
  });

  it('marks historic meter pricing incomplete and withholds proposals when Lambda LastModified cannot establish the sweep window', async () => {
    const refUtc = '2026-12-18T22:16:00Z';
    const postPages = buildPaginatedSpikeGetMetricDataPages({
      baseHourUtc: '2026-12-18T22:00:00Z',
      bucketCount: 3,
    });

    // 1. Function modified AFTER the entire [22:00, 22:15) usage sweep (AWS +0000 format)
    const changedAfterFree = await evaluateReadOnlyLambdaIncident({
      cloudWatchClient: createPaginatedFixtureCloudWatchClient(postPages),
      lambdaConfigClient: createFixtureLambdaConfigClient(
        buildLambdaConfigFixture({ lastModified: '2026-12-18T22:15:30.000+0000' }),
      ),
      functionName: WINTER_FEST_REHEARSAL_TARGET.functionName,
      intent: buildRehearsalWorkloadIntent({ referenceUtc: refUtc }),
      funding: buildFreeFundingExpiryEarlier(refUtc),
      queryWindow: { startUtc: '2026-12-18T22:00:00Z', endUtc: '2026-12-18T22:15:00Z' },
      collectedAtUtc: refUtc,
      forecastHorizon: { startUtc: refUtc, endUtc: '2026-12-19T10:16:00Z' },
    });

    // Keep observation time separate from LastModified effective time
    expect(changedAfterFree.sourceTimestamps.lambdaConfigObservedAtUtc).toBe(refUtc);
    expect(changedAfterFree.sourceTimestamps.lambdaConfigLastModifiedUtc).toBe(
      '2026-12-18T22:15:30.000Z',
    );
    expect(changedAfterFree.missingCoverage.priceCoverageStatus).toBe('unknown');
    expect(changedAfterFree.incident.status).toBe('insufficient-evidence');
    expect(changedAfterFree.proposal).toBeNull();
    expect(changedAfterFree.cappedForecast).toBeNull();
    expect(changedAfterFree.forecast.coverage.status).toBe('unknown');
    expect(changedAfterFree.forecast.freeRunway?.runwayStatus).toBe('incomplete-coverage');
    expect(
      changedAfterFree.missingCoverage.staleReasons.some((r) =>
        r.includes('historic meter pricing is incomplete'),
      ),
    ).toBe(true);

    // 2. Changed mid-sweep -> partial pricing coverage, proposal withheld
    const changedMidSweepPaid = await evaluateReadOnlyLambdaIncident({
      cloudWatchClient: createPaginatedFixtureCloudWatchClient(postPages),
      lambdaConfigClient: createFixtureLambdaConfigClient(
        buildLambdaConfigFixture({ lastModified: '2026-12-18T22:07:00.000Z' }),
      ),
      functionName: WINTER_FEST_REHEARSAL_TARGET.functionName,
      intent: buildRehearsalWorkloadIntent({ referenceUtc: refUtc }),
      funding: buildPaidFundingZeroCredit(),
      queryWindow: { startUtc: '2026-12-18T22:00:00Z', endUtc: '2026-12-18T22:15:00Z' },
      collectedAtUtc: refUtc,
      forecastHorizon: { startUtc: refUtc, endUtc: '2026-12-21T22:16:00Z' },
    });
    expect(changedMidSweepPaid.missingCoverage.priceCoverageStatus).toBe('partial');
    expect(changedMidSweepPaid.incident.status).toBe('insufficient-evidence');
    expect(changedMidSweepPaid.proposal).toBeNull();
    expect(changedMidSweepPaid.cappedForecast).toBeNull();

    // 3. Missing LastModified -> configuration window cannot be established
    const missingLastModified = await evaluateReadOnlyLambdaIncident({
      cloudWatchClient: createPaginatedFixtureCloudWatchClient(postPages),
      lambdaConfigClient: createFixtureLambdaConfigClient(
        buildLambdaConfigFixture({ lastModified: null }),
      ),
      functionName: WINTER_FEST_REHEARSAL_TARGET.functionName,
      intent: buildRehearsalWorkloadIntent({ referenceUtc: refUtc }),
      funding: buildFreeFundingExpiryEarlier(refUtc),
      queryWindow: { startUtc: '2026-12-18T22:00:00Z', endUtc: '2026-12-18T22:15:00Z' },
      collectedAtUtc: refUtc,
      forecastHorizon: { startUtc: refUtc, endUtc: '2026-12-19T10:16:00Z' },
    });
    expect(missingLastModified.sourceTimestamps.lambdaConfigLastModifiedUtc).toBeNull();
    expect(missingLastModified.missingCoverage.priceCoverageStatus).toBe('unknown');
    expect(missingLastModified.incident.status).toBe('insufficient-evidence');
    expect(missingLastModified.proposal).toBeNull();
    expect(missingLastModified.forecast.freeRunway?.runwayStatus).toBe('incomplete-coverage');
  });
});
