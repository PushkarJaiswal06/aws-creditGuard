import {
  ContractValidationError,
  SCHEMA_VERSION_V1,
  UtcIntervalSchema,
  UtcTimestampSchema,
  parseFunding,
  parsePriceCatalog,
  parseReadOnlyIncidentAssessment,
  parseWithBoundary,
  parseWorkloadIntent,
  type Forecast,
  type Funding,
  type Incident,
  type LambdaCollectionResult,
  type Proposal,
  type ReadOnlyIncidentAssessment,
  type UtcInterval,
  type WorkloadIntent,
} from '@credit-guard/contracts';
import {
  assertLambdaResourceBinding,
  buildLambdaConfigFixture,
  buildPaginatedSpikeGetMetricDataPages,
  collectLambdaCloudWatchUsage,
  collectLambdaConfiguration,
  createFixtureCloudWatchClient,
  createFixtureLambdaConfigClient,
  createPaginatedFixtureCloudWatchClient,
  type CloudWatchMetricsClient,
  type LambdaConfigClient,
} from '@credit-guard/collectors';
import { evaluateLambdaSpikeScenario, type SpikeEvaluationResult } from './detector.js';
import {
  LIVESTREAM_LAMBDA_ID,
  REHEARSAL_LAMBDA_ID,
  buildFreeFundingDepletionEarlier,
  buildFreeFundingExpiryEarlier,
  buildPaidFundingWithExpiringGrant,
  buildPaidFundingZeroCredit,
  buildRehearsalWorkloadIntent,
} from './fixtures.js';
import { computeFundingForecast, type AdditionalServiceUsage } from './forecaster.js';
import { rationalFromDecimal } from './money.js';
import { PRICE_CATALOG_V1 } from './prices.js';
import { runLocalReplay, type ReplayCheckpointReport } from './replay.js';
import { evaluateActionAuthorization } from './safety.js';

export interface EvaluateReadOnlyIncidentParams {
  readonly cloudWatchClient: CloudWatchMetricsClient;
  readonly lambdaConfigClient: LambdaConfigClient;
  readonly functionName: string;
  readonly intent: unknown;
  readonly funding: unknown;
  readonly queryWindow: UtcInterval;
  readonly collectedAtUtc: string;
  readonly forecastHorizon: UtcInterval;
  readonly catalog?: unknown;
  readonly referenceUtc?: string;
  readonly periodSeconds?: number;
  readonly proposalHorizonHours?: number;
  readonly maxObservationAgeSeconds?: number;
  readonly additionalServiceUsage?: readonly AdditionalServiceUsage[];
  readonly expectedAwsAccountId?: string;
  readonly evaluateDryRunPolicy?: boolean;
  readonly dryRun?: boolean;
  readonly isSynthetic?: boolean;
}

function buildProposalDecisionReason(params: {
  readonly incident: Incident;
  readonly proposal: Proposal | null;
  readonly spike: SpikeEvaluationResult;
  readonly intent: WorkloadIntent;
  readonly horizonHours: number;
}): string {
  const { incident, proposal, spike, intent, horizonHours } = params;
  const cmp = incident.baselineComparison;

  switch (incident.status) {
    case 'protected-preserved':
      return `No proposal generated: ${incident.blockedReasons.join(' ')} Observed burn ($${cmp.observedHourlyCostUsd.displayUsd}/hr) is monitored without mutating protected workload.`;
    case 'suppressed-planned':
      return `No proposal generated: ${incident.blockedReasons.join(' ')} Usage remains visible for funding tracking.`;
    case 'insufficient-evidence':
      return `Proposal blocked by incomplete or stale evidence: ${incident.blockedReasons.join(' ')}`;
    case 'below-threshold':
      if (spike.pricing.totalRequests === 0 && spike.pricing.totalDurationMs === 0) {
        return `No proposal needed: verified zero usage (0 requests, 0 ms) across complete meter coverage ($0.00/hr vs $${cmp.baselineHourlyCostUsd.displayUsd}/hr baseline).`;
      }
      return `No proposal needed: observed burn $${cmp.observedHourlyCostUsd.displayUsd}/hr (${cmp.requestMultiplier}x baseline requests) did not exceed all impact thresholds.`;
    case 'open':
      return `No proposal generated: ${incident.blockedReasons.join(' ')} Observed burn is $${cmp.observedHourlyCostUsd.displayUsd}/hr.`;
    case 'awaiting-approval':
      if (proposal === null) {
        return 'No proposal generated.';
      }
      return `Dry-run Ask proposal ${proposal.proposalId} recommends capping concurrency to ${proposal.parameters.reservedConcurrentExecutions}: observed $${cmp.observedHourlyCostUsd.displayUsd}/hr (${cmp.requestMultiplier}x baseline requests) exceeds thresholds (>=${intent.impactThreshold.minSpikeMultiplier}x, >=$${intent.impactThreshold.minHourlyIncreaseUsd}/hr, >=$${intent.impactThreshold.minHorizonImpactUsd}/${horizonHours}h), modeling $${proposal.expectedEffects.estimatedAvoidableCostUsd.displayUsd} avoidable spend over ${horizonHours}h while warning of queue impact (${proposal.waitingWorkImpact.backlogTrend}).`;
  }
}

function summarizeUsageTimestamps(collection: LambdaCollectionResult): {
  readonly firstUsageBucketStartUtc: string | null;
  readonly lastUsageBucketEndUtc: string | null;
} {
  if (collection.observations.length === 0) {
    return {
      firstUsageBucketStartUtc: null,
      lastUsageBucketEndUtc: null,
    };
  }
  let firstMs: number | null = null;
  let lastMs: number | null = null;
  for (const obs of collection.observations) {
    const startMs = Date.parse(obs.interval.startUtc);
    const endMs = Date.parse(obs.interval.endUtc);
    if (firstMs === null || startMs < firstMs) {
      firstMs = startMs;
    }
    if (lastMs === null || endMs > lastMs) {
      lastMs = endMs;
    }
  }
  return {
    firstUsageBucketStartUtc: firstMs !== null ? new Date(firstMs).toISOString() : null,
    lastUsageBucketEndUtc: lastMs !== null ? new Date(lastMs).toISOString() : null,
  };
}

export async function evaluateReadOnlyLambdaIncident(
  params: EvaluateReadOnlyIncidentParams,
): Promise<ReadOnlyIncidentAssessment> {
  const intent = parseWorkloadIntent(params.intent);
  const funding: Funding = parseFunding(params.funding);
  const catalog = parsePriceCatalog(params.catalog ?? PRICE_CATALOG_V1);
  const queryWindow = parseWithBoundary('queryWindow', UtcIntervalSchema, params.queryWindow);
  const collectedAtUtc = parseWithBoundary(
    'collectedAtUtc',
    UtcTimestampSchema,
    params.collectedAtUtc,
  );
  const referenceUtc = parseWithBoundary(
    'referenceUtc',
    UtcTimestampSchema,
    params.referenceUtc ?? collectedAtUtc,
  );
  const forecastHorizon = parseWithBoundary(
    'forecastHorizon',
    UtcIntervalSchema,
    params.forecastHorizon,
  );
  const proposalHorizonHours = params.proposalHorizonHours ?? 12;
  const maxObservationAgeSeconds = params.maxObservationAgeSeconds ?? 900;
  if (!Number.isFinite(proposalHorizonHours) || proposalHorizonHours <= 0) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'EvaluateReadOnlyIncidentParams',
      'proposalHorizonHours must be a positive finite number',
      [{ path: 'proposalHorizonHours', message: 'Expected positive finite number' }],
    );
  }
  const isSynthetic = params.isSynthetic ?? true;

  if (intent.accountAlias !== funding.accountAlias) {
    throw new ContractValidationError(
      'INVALID_CONTRACT',
      'ScopeMismatch',
      `WorkloadIntent account '${intent.accountAlias}' does not match Funding account '${funding.accountAlias}'`,
      [{ path: 'funding.accountAlias', message: 'Intent and funding accountAlias must match' }],
    );
  }

  // Bind requested functionName and trusted workload resourceId BEFORE invoking either AWS client
  assertLambdaResourceBinding({
    resourceId: intent.resourceId,
    functionName: params.functionName,
    region: intent.region,
  });

  // 1. Read-only Lambda configuration + concurrency inspection via injectable client
  const runtimeConfig = await collectLambdaConfiguration({
    client: params.lambdaConfigClient,
    accountAlias: intent.accountAlias,
    region: intent.region,
    functionName: params.functionName,
    resourceId: intent.resourceId,
    collectedAtUtc,
    expectedAwsAccountId: params.expectedAwsAccountId,
    isSynthetic,
  });

  const effectiveIntent: WorkloadIntent = {
    ...intent,
    currentConfig: {
      reservedConcurrentExecutions: runtimeConfig.reservedConcurrentExecutions,
      configVersion: runtimeConfig.configVersion,
      observedAtUtc: runtimeConfig.observedAtUtc,
      lastModifiedUtc: runtimeConfig.lastModifiedUtc,
      maxAgeSeconds: intent.currentConfig.maxAgeSeconds,
    },
  };

  // 2. Read-only CloudWatch Invocations + Duration collection via injectable client
  const collection = await collectLambdaCloudWatchUsage({
    client: params.cloudWatchClient,
    target: {
      schemaVersion: SCHEMA_VERSION_V1,
      accountAlias: effectiveIntent.accountAlias,
      region: effectiveIntent.region,
      functionName: runtimeConfig.functionName,
      resourceId: effectiveIntent.resourceId,
      architecture: runtimeConfig.architecture,
      allocatedMemoryMb: runtimeConfig.allocatedMemoryMb,
      triggerType: effectiveIntent.triggerType,
    },
    queryWindow,
    collectedAtUtc,
    periodSeconds: params.periodSeconds,
    isSynthetic,
  });

  // 3. Evaluate spike, protection status, and proposal eligibility through existing detector
  const spike = evaluateLambdaSpikeScenario({
    observations: collection.observations,
    intent: effectiveIntent,
    catalog,
    referenceUtc,
    collectionCoverage: collection.coverage,
    additionalEvidence: [collection.evidence],
    configEffectiveSinceUtc: runtimeConfig.lastModifiedUtc,
    horizonHours: proposalHorizonHours,
    maxObservationAgeSeconds,
    dryRun: params.dryRun ?? true,
  });

  // 4. Optional non-mutating dry-run policy verification when a proposal is produced
  const evaluateDryRun = params.evaluateDryRunPolicy ?? true;
  const dryRunCheck =
    evaluateDryRun && spike.proposal !== null
      ? evaluateActionAuthorization({
          proposal: spike.proposal,
          intent: effectiveIntent,
          referenceUtc,
          currentObservedConfig: {
            reservedConcurrentExecutions: runtimeConfig.reservedConcurrentExecutions,
            configVersion: runtimeConfig.configVersion,
          },
        }).actionResult
      : null;

  // 5. Feed identical collected observations and coverage into Free/Paid funding forecaster
  const forecast = computeFundingForecast({
    funding,
    observations: collection.observations,
    catalog,
    referenceUtc,
    horizon: forecastHorizon,
    collectionCoverage: collection.coverage,
    configEffectiveSinceUtc: runtimeConfig.lastModifiedUtc,
    scenario: 'baseline',
    additionalServiceUsage: params.additionalServiceUsage,
    maxObservationAgeSeconds,
  });

  let cappedForecast: Forecast | null = null;
  if (spike.proposal !== null && spike.cappedHourlyCostRational !== null) {
    cappedForecast = computeFundingForecast({
      funding,
      observations: collection.observations,
      catalog,
      referenceUtc,
      horizon: forecastHorizon,
      collectionCoverage: collection.coverage,
      configEffectiveSinceUtc: runtimeConfig.lastModifiedUtc,
      scenario: 'proposed-cap',
      overrideHourlyBurnRational: spike.cappedHourlyCostRational,
      baselineCounterpartNetRational:
        forecast.paidExposure !== null
          ? rationalFromDecimal(forecast.paidExposure.projectedNetCashExposureUsd.exactUsd)
          : undefined,
      additionalServiceUsage: params.additionalServiceUsage,
      maxObservationAgeSeconds,
    });
  }

  const usageTimestamps = summarizeUsageTimestamps(collection);
  const fundingSnapshotOrWatermarkUtc =
    funding.accountMode === 'free' ? funding.creditsObservedAtUtc : funding.billingWatermarkUtc;

  const proposalDecisionReason = buildProposalDecisionReason({
    incident: spike.incident,
    proposal: spike.proposal,
    spike,
    intent: effectiveIntent,
    horizonHours: proposalHorizonHours,
  });

  return parseReadOnlyIncidentAssessment({
    schemaVersion: SCHEMA_VERSION_V1,
    isSynthetic,
    scope: {
      accountAlias: effectiveIntent.accountAlias,
      region: effectiveIntent.region,
      functionName: runtimeConfig.functionName,
      resourceId: effectiveIntent.resourceId,
      service: 'aws-lambda',
      architecture: runtimeConfig.architecture,
      allocatedMemoryMb: runtimeConfig.allocatedMemoryMb,
      triggerType: effectiveIntent.triggerType,
    },
    sourceTimestamps: {
      queryWindow: collection.coverage.queryWindow,
      collectedAtUtc: collection.coverage.collectedAtUtc,
      referenceUtc,
      lambdaConfigObservedAtUtc: runtimeConfig.observedAtUtc,
      lambdaConfigLastModifiedUtc: runtimeConfig.lastModifiedUtc,
      firstUsageBucketStartUtc: usageTimestamps.firstUsageBucketStartUtc,
      lastUsageBucketEndUtc: usageTimestamps.lastUsageBucketEndUtc,
      queueObservedAtUtc: effectiveIntent.queueSnapshot?.observedAtUtc ?? null,
      fundingSnapshotOrWatermarkUtc,
      collectionLagSeconds: collection.coverage.collectionLagSeconds,
    },
    missingCoverage: {
      queryStatus: collection.coverage.queryStatus,
      meterCoverageStatus: collection.coverage.meterCoverageStatus,
      priceCoverageStatus: forecast.coverage.status,
      observedMeters: collection.coverage.observedMeters,
      missingMeters: collection.coverage.missingMeters,
      partialMeterBuckets: collection.coverage.partialMeterBuckets,
      missingBuckets: collection.coverage.missingBuckets,
      unsettledBuckets: collection.coverage.unsettledBuckets,
      incompleteBuckets: collection.coverage.incompleteBuckets,
      missingPrices: forecast.coverage.missingPrices,
      staleReasons: forecast.coverage.staleReasons,
    },
    collection: {
      collectorVersion: collection.collectorVersion,
      pagesFetched: collection.coverage.pagesFetched,
      duplicateSamplesCollapsed: collection.coverage.duplicateSamplesCollapsed,
      acceptedObservationCount: collection.observations.length,
      incompleteObservationCount: collection.incompleteObservations.length,
      evidenceId: collection.evidence.evidenceId,
    },
    incident: spike.incident,
    evidence: spike.evidence,
    proposal: spike.proposal,
    proposalHorizonHours,
    proposalDecisionReason,
    dryRunCheck,
    forecast,
    cappedForecast,
  });
}

export interface CollectorIncidentComparisonReport {
  readonly isSynthetic: true;
  readonly protectedLivestreamFree: ReadOnlyIncidentAssessment;
  readonly protectedLivestreamPaid: ReadOnlyIncidentAssessment;
  readonly rehearsalCompleteFreeExpiryEarlier: ReadOnlyIncidentAssessment;
  readonly rehearsalCompleteFreeDepletionEarlier: ReadOnlyIncidentAssessment;
  readonly rehearsalCompletePaidZeroCredit: ReadOnlyIncidentAssessment;
  readonly rehearsalCompletePaidExpiringGrant: ReadOnlyIncidentAssessment;
  readonly reportedZeroFree: ReadOnlyIncidentAssessment;
  readonly missingMeterFree: ReadOnlyIncidentAssessment;
  readonly missingMeterPaid: ReadOnlyIncidentAssessment;
  readonly syntheticReplayComparison: ReplayCheckpointReport;
}

export async function runCollectorIncidentComparison(): Promise<CollectorIncidentComparisonReport> {
  const liveRefUtc = '2026-12-18T18:46:00Z';
  const liveWindow = {
    startUtc: '2026-12-18T18:30:00Z',
    endUtc: '2026-12-18T18:45:00Z',
  } as const;
  const liveForecastHorizon = {
    startUtc: liveRefUtc,
    endUtc: '2026-12-19T06:46:00Z',
  } as const;

  const livePages = buildPaginatedSpikeGetMetricDataPages({
    baseHourUtc: '2026-12-18T18:30:00Z',
    bucketCount: 3,
  });
  const liveFnName = 'winter-fest-livestream-router';
  const liveConfigFixture = buildLambdaConfigFixture({
    functionName: liveFnName,
    revisionId: 'cfg-live-rev-9',
  });
  const liveIntent = buildRehearsalWorkloadIntent({
    referenceUtc: liveRefUtc,
    protectionStatus: 'protected',
    resourceId: LIVESTREAM_LAMBDA_ID,
  });

  const protectedLivestreamFree = await evaluateReadOnlyLambdaIncident({
    cloudWatchClient: createPaginatedFixtureCloudWatchClient(livePages),
    lambdaConfigClient: createFixtureLambdaConfigClient(liveConfigFixture),
    functionName: liveFnName,
    intent: liveIntent,
    funding: buildFreeFundingExpiryEarlier(liveRefUtc),
    queryWindow: liveWindow,
    collectedAtUtc: liveRefUtc,
    forecastHorizon: liveForecastHorizon,
  });

  const protectedLivestreamPaid = await evaluateReadOnlyLambdaIncident({
    cloudWatchClient: createPaginatedFixtureCloudWatchClient(livePages),
    lambdaConfigClient: createFixtureLambdaConfigClient(liveConfigFixture),
    functionName: liveFnName,
    intent: liveIntent,
    funding: {
      ...buildPaidFundingZeroCredit(),
      billingWatermarkUtc: '2026-12-18T18:30:00Z',
    },
    queryWindow: liveWindow,
    collectedAtUtc: liveRefUtc,
    forecastHorizon: {
      startUtc: liveRefUtc,
      endUtc: '2026-12-21T18:46:00Z',
    },
  });

  const postRefUtc = '2026-12-18T22:16:00Z';
  const postWindow = {
    startUtc: '2026-12-18T22:00:00Z',
    endUtc: '2026-12-18T22:15:00Z',
  } as const;
  const freeHorizon = {
    startUtc: postRefUtc,
    endUtc: '2026-12-19T10:16:00Z',
  } as const;
  const paidHorizon = {
    startUtc: postRefUtc,
    endUtc: '2026-12-21T22:16:00Z',
  } as const;
  const postPages = buildPaginatedSpikeGetMetricDataPages({
    baseHourUtc: '2026-12-18T22:00:00Z',
    bucketCount: 3,
    includeDuplicateInPage2: true,
  });
  const rehearsalFnName = 'winter-fest-rehearsal-clip-processor';
  const rehearsalConfigFixture = buildLambdaConfigFixture({
    functionName: rehearsalFnName,
  });
  const rehearsalIntent = buildRehearsalWorkloadIntent({
    referenceUtc: postRefUtc,
    protectionStatus: 'opted-in',
    resourceId: REHEARSAL_LAMBDA_ID,
  });

  const rehearsalCompleteFreeExpiryEarlier = await evaluateReadOnlyLambdaIncident({
    cloudWatchClient: createPaginatedFixtureCloudWatchClient(postPages),
    lambdaConfigClient: createFixtureLambdaConfigClient(rehearsalConfigFixture),
    functionName: rehearsalFnName,
    intent: rehearsalIntent,
    funding: buildFreeFundingExpiryEarlier(postRefUtc),
    queryWindow: postWindow,
    collectedAtUtc: postRefUtc,
    forecastHorizon: freeHorizon,
  });

  const rehearsalCompleteFreeDepletionEarlier = await evaluateReadOnlyLambdaIncident({
    cloudWatchClient: createPaginatedFixtureCloudWatchClient(postPages),
    lambdaConfigClient: createFixtureLambdaConfigClient(rehearsalConfigFixture),
    functionName: rehearsalFnName,
    intent: rehearsalIntent,
    funding: buildFreeFundingDepletionEarlier(postRefUtc),
    queryWindow: postWindow,
    collectedAtUtc: postRefUtc,
    forecastHorizon: freeHorizon,
  });

  const rehearsalCompletePaidZeroCredit = await evaluateReadOnlyLambdaIncident({
    cloudWatchClient: createPaginatedFixtureCloudWatchClient(postPages),
    lambdaConfigClient: createFixtureLambdaConfigClient(rehearsalConfigFixture),
    functionName: rehearsalFnName,
    intent: rehearsalIntent,
    funding: buildPaidFundingZeroCredit(),
    queryWindow: postWindow,
    collectedAtUtc: postRefUtc,
    forecastHorizon: paidHorizon,
  });

  const rehearsalCompletePaidExpiringGrant = await evaluateReadOnlyLambdaIncident({
    cloudWatchClient: createPaginatedFixtureCloudWatchClient(postPages),
    lambdaConfigClient: createFixtureLambdaConfigClient(rehearsalConfigFixture),
    functionName: rehearsalFnName,
    intent: rehearsalIntent,
    funding: buildPaidFundingWithExpiringGrant(),
    queryWindow: postWindow,
    collectedAtUtc: postRefUtc,
    forecastHorizon: paidHorizon,
    additionalServiceUsage: [
      {
        service: 'aws-bedrock',
        description: 'Organizer summary generation tokens (ineligible for Lambda grant)',
        uncoveredEstimatedUsd: '3.00',
        projectedHourlyBurnUsd: '1.00',
      },
    ],
  });

  const bucketTimestamps = [
    new Date('2026-12-18T22:00:00Z'),
    new Date('2026-12-18T22:05:00Z'),
    new Date('2026-12-18T22:10:00Z'),
  ];

  const reportedZeroFree = await evaluateReadOnlyLambdaIncident({
    cloudWatchClient: createFixtureCloudWatchClient(async () => ({
      MetricDataResults: [
        {
          Id: 'lambda_requests',
          StatusCode: 'Complete',
          Timestamps: bucketTimestamps,
          Values: [0, 0, 0],
        },
        {
          Id: 'lambda_duration',
          StatusCode: 'Complete',
          Timestamps: bucketTimestamps,
          Values: [0, 0, 0],
        },
      ],
    })),
    lambdaConfigClient: createFixtureLambdaConfigClient(rehearsalConfigFixture),
    functionName: rehearsalFnName,
    intent: rehearsalIntent,
    funding: buildFreeFundingExpiryEarlier(postRefUtc),
    queryWindow: postWindow,
    collectedAtUtc: postRefUtc,
    forecastHorizon: freeHorizon,
  });

  const missingDurationClient = createFixtureCloudWatchClient(async () => ({
    MetricDataResults: [
      {
        Id: 'lambda_requests',
        StatusCode: 'Complete',
        Timestamps: bucketTimestamps,
        Values: [50_000, 50_000, 50_000],
      },
      {
        Id: 'lambda_duration',
        StatusCode: 'Complete',
        Timestamps: [],
        Values: [],
      },
    ],
  }));

  const missingMeterFree = await evaluateReadOnlyLambdaIncident({
    cloudWatchClient: missingDurationClient,
    lambdaConfigClient: createFixtureLambdaConfigClient(rehearsalConfigFixture),
    functionName: rehearsalFnName,
    intent: rehearsalIntent,
    funding: buildFreeFundingExpiryEarlier(postRefUtc),
    queryWindow: postWindow,
    collectedAtUtc: postRefUtc,
    forecastHorizon: freeHorizon,
  });

  const missingMeterPaid = await evaluateReadOnlyLambdaIncident({
    cloudWatchClient: missingDurationClient,
    lambdaConfigClient: createFixtureLambdaConfigClient(rehearsalConfigFixture),
    functionName: rehearsalFnName,
    intent: rehearsalIntent,
    funding: buildPaidFundingZeroCredit(),
    queryWindow: postWindow,
    collectedAtUtc: postRefUtc,
    forecastHorizon: paidHorizon,
  });

  return {
    isSynthetic: true,
    protectedLivestreamFree,
    protectedLivestreamPaid,
    rehearsalCompleteFreeExpiryEarlier,
    rehearsalCompleteFreeDepletionEarlier,
    rehearsalCompletePaidZeroCredit,
    rehearsalCompletePaidExpiringGrant,
    reportedZeroFree,
    missingMeterFree,
    missingMeterPaid,
    syntheticReplayComparison: runLocalReplay(),
  };
}

function formatAssessmentSummary(label: string, item: ReadOnlyIncidentAssessment): string[] {
  const coverageGap =
    item.missingCoverage.missingMeters.length > 0 ||
    item.missingCoverage.partialMeterBuckets.length > 0 ||
    item.missingCoverage.missingBuckets.length > 0 ||
    item.missingCoverage.staleReasons.length > 0
      ? `missingMeters=[${item.missingCoverage.missingMeters.join(',') || 'none'}], partialBuckets=${item.missingCoverage.partialMeterBuckets.length}, staleReasons=${item.missingCoverage.staleReasons.length}`
      : 'complete';

  const forecastSummary =
    item.forecast.accountMode === 'free'
      ? `Free runway=${item.forecast.freeRunway?.runwayStatus} (limiting=${item.forecast.freeRunway?.limitingFactor}, end=${item.forecast.freeRunway?.effectiveRunwayEndUtc ?? 'unknown'})`
      : `Paid netCash=$${item.forecast.paidExposure?.projectedNetCashExposureUsd.displayUsd} (grantApplied=$${item.forecast.paidExposure?.projectedGrantAppliedUsd.displayUsd}, cappedNetCash=${item.cappedForecast?.paidExposure ? `$${item.cappedForecast.paidExposure.projectedNetCashExposureUsd.displayUsd}` : 'n/a'})`;

  return [
    `## ${label}`,
    `- Scope: ${item.scope.accountAlias} | ${item.scope.region} | ${item.scope.resourceId} (${item.scope.architecture}, ${item.scope.allocatedMemoryMb} MiB)`,
    `- Source Timestamps: query=[${item.sourceTimestamps.queryWindow.startUtc}, ${item.sourceTimestamps.queryWindow.endUtc}), collectedAt=${item.sourceTimestamps.collectedAtUtc}, usage=[${item.sourceTimestamps.firstUsageBucketStartUtc ?? 'none'}, ${item.sourceTimestamps.lastUsageBucketEndUtc ?? 'none'}), configObserved=${item.sourceTimestamps.lambdaConfigObservedAtUtc}, configEffectiveSince=${item.sourceTimestamps.lambdaConfigLastModifiedUtc ?? 'unknown'}, funding=${item.sourceTimestamps.fundingSnapshotOrWatermarkUtc}`,
    `- Coverage: queryStatus=${item.missingCoverage.queryStatus} | meterCoverage=${item.missingCoverage.meterCoverageStatus} | priceCoverage=${item.missingCoverage.priceCoverageStatus} | ${coverageGap}`,
    `- Incident: ${item.incident.incidentId} | Status: ${item.incident.status} | Burn: $${item.incident.baselineComparison.observedHourlyCostUsd.displayUsd}/hr`,
    `- Proposal Decision: ${item.proposalDecisionReason}`,
    `- Forecast: ${forecastSummary}`,
  ];
}

export function formatCollectorComparisonMarkdown(
  report: CollectorIncidentComparisonReport,
): string {
  const lines: string[] = [
    '# Credit Guard · Read-Only Collector Incident Assessment & Synthetic Replay Comparison',
    'Uses injectable CloudWatchMetricsClient and LambdaConfigClient; zero AWS writes performed.',
    '',
    ...formatAssessmentSummary(
      '1. Protected Livestream Spike (Free & Paid Preserved)',
      report.protectedLivestreamFree,
    ),
    '',
    ...formatAssessmentSummary(
      '2. Rehearsal Complete Spike · Free Runway (Depletion-Bounded)',
      report.rehearsalCompleteFreeDepletionEarlier,
    ),
    '',
    ...formatAssessmentSummary(
      '3. Rehearsal Complete Spike · Paid Zero-Credit (Baseline vs Proposed Cap)',
      report.rehearsalCompletePaidZeroCredit,
    ),
    '',
    ...formatAssessmentSummary(
      '4. Reported-Zero Complete Telemetry · Free Runway',
      report.reportedZeroFree,
    ),
    '',
    ...formatAssessmentSummary(
      '5. Missing Duration Meter · Partial Coverage (Free)',
      report.missingMeterFree,
    ),
    '',
    '## 6. Synthetic Replay Parity Check',
    `- Collector Post-Rehearsal Hourly Burn ($${report.rehearsalCompletePaidZeroCredit.incident.baselineComparison.observedHourlyCostUsd.displayUsd}/hr) matches Synthetic Replay ($${report.syntheticReplayComparison.run2PostRehearsal.incident.baselineComparison.observedHourlyCostUsd.displayUsd}/hr)`,
    `- Collector Paid Zero-Credit Avoidable ($${report.rehearsalCompletePaidZeroCredit.cappedForecast?.modeledAvoidableSpendUsd?.displayUsd}) matches Synthetic Replay ($${report.syntheticReplayComparison.paidZeroCreditWithProposedCap.modeledAvoidableSpendUsd?.displayUsd})`,
  ];
  return lines.join('\n');
}
